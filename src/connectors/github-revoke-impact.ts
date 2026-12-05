import type { Affects, GrantImpact, RevokedGrant } from "../workflow-types";
import type { Env } from "../env";
import { backfillWorkflowIndex } from "../workflow-index";
import { registry } from "../registry";

type Intent = { tenant: string; grant: GrantImpact; revoked: RevokedGrant; after: string };
const prefix = "console-pause:";
export async function queueRevocation(
  tx: DurableObjectTransaction,
  tenant: string,
  grant: GrantImpact,
  revoked: RevokedGrant,
) {
  await tx.put(prefix + revoked.version, { tenant, grant, revoked, after: "" } satisfies Intent);
}

// The immutable authorization version identifies one revocation. Each Brain
// commits its pause and local receipt before the grant advances the directory cursor.
export async function deliverRevocation(env: Env, storage: DurableObjectStorage, version: string) {
  const key = prefix + version,
    results = "console-impact:" + version + ":";
  let intent = await storage.get<Intent>(key);
  if (intent) await backfillWorkflowIndex(env, intent.tenant);
  while (intent) {
    const { tenant, grant, revoked, after } = intent;
    const page = await registry(env).workflowPlaces(tenant, { grant: grant.name, after });
    let cursor = after;
    for (const { scope: name } of page) {
      const changed = await env.BRAIN.getByName(name).pauseRevokedGrant(tenant, grant, revoked);
      await storage.transaction(async (tx) => {
        const current = await tx.get<Intent>(key);
        if (!current || current.after !== cursor) return;
        if (changed.timers.length || changed.workflows.length)
          await tx.put(results + name, changed);
        await tx.put(key, { ...current, after: name });
      });
      cursor = name;
    }
    if (page.length < 64)
      await storage.transaction(async (tx) => {
        if ((await tx.get<Intent>(key))?.after === cursor) await tx.delete(key);
      });
    intent = await storage.get<Intent>(key);
  }
  const affects: Affects = { timers: [], workflows: [] };
  let startAfter: string | undefined;
  for (;;) {
    const rows: Map<string, Affects> = await storage.list<Affects>({
      prefix: results,
      startAfter,
      limit: 64,
    });
    for (const [scope, found] of rows) {
      startAfter = scope;
      affects.workflows.push(...found.workflows);
      affects.timers.push(...found.timers);
    }
    if (rows.size < 64) return affects;
  }
}

export async function retryRevocations(env: Env, storage: DurableObjectStorage) {
  let startAfter: string | undefined;
  let retry = false;
  for (;;) {
    const pending: Map<string, Intent> = await storage.list<Intent>({
      prefix,
      startAfter,
      limit: 8,
    });
    for (const [key, intent] of pending) {
      startAfter = key;
      try {
        await deliverRevocation(env, storage, intent.revoked.version);
      } catch {
        retry = true;
      }
    }
    if (pending.size < 8) return retry;
  }
}
