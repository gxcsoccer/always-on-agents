import type { Affects, GrantImpact, RevokedGrant } from "../workflow-types";
import type { Env } from "../env";
import { backfillWorkflowIndex } from "../workflow-index";
import { registry } from "../registry";

type Intent = {
  tenant: string;
  grant: GrantImpact;
  revoked: RevokedGrant;
  after: string;
  binding?: string;
  generation: number;
};
const prefix = "console-pause:";
export async function queueRevocation(
  tx: DurableObjectTransaction,
  tenant: string,
  grant: GrantImpact,
  revoked: RevokedGrant,
  generation: number,
  binding?: string,
) {
  await tx.put(prefix + revoked.version, {
    tenant,
    grant,
    revoked,
    after: "",
    generation,
    binding,
  } satisfies Intent);
}

// The immutable authorization version identifies one revocation. Each Brain
// commits its pause and local receipt before the grant advances the directory cursor.
export async function deliverRevocation(env: Env, storage: DurableObjectStorage, version: string) {
  const key = prefix + version,
    results = "console-impact:" + version + ":";
  let intent = await storage.get<Intent>(key);
  if (intent) {
    await registry(env).releaseGithubPerson(
      intent.grant.name,
      intent.grant.account,
      intent.binding,
      intent.generation,
    );
    await backfillWorkflowIndex(env, intent.tenant);
  }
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
}

export async function deliveredImpact(storage: DurableObjectStorage, version: string) {
  const results = "console-impact:" + version + ":";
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

type TimerResume = {
  tenant: string;
  name: string;
  account: string;
  generation: number;
  after: string;
};
const resumePrefix = "console-resume:";

// Only accounts with a committed console revoke need a resume notification.
export async function needsTimerResume(storage: DurableObjectStorage, account: string) {
  return !!(await storage.get("console-paused-account:" + account));
}
export function queueTimerResume(
  storage: DurableObjectStorage,
  tenant: string,
  name: string,
  account: string,
  generation: number,
) {
  return storage.put(resumePrefix + JSON.stringify([account, generation]), {
    tenant,
    name,
    account,
    generation,
    after: "",
  } satisfies TimerResume);
}
export async function resumeTimers(env: Env, storage: DurableObjectStorage) {
  const jobs = await storage.list<TimerResume>({ prefix: resumePrefix });
  let retry = false;
  for (const [key, job] of jobs) {
    try {
      await backfillWorkflowIndex(env, job.tenant);
      for (;;) {
        const rows = await registry(env).workflowPlaces(job.tenant, {
          grant: job.name,
          after: job.after,
        });
        for (const { scope } of rows) {
          await env.BRAIN.getByName(scope).resumeAuthorizationTimers(
            job.tenant,
            job.name,
            job.account,
            job.generation,
          );
          job.after = scope;
          await storage.put(key, job);
        }
        if (rows.length < 64) break;
      }
      await storage.transaction(async (tx) => {
        await tx.delete(key);
        const accountKey = "console-paused-account:" + job.account;
        const revoked = await tx.get<number>(accountKey);
        if (revoked !== undefined && revoked < job.generation) await tx.delete(accountKey);
      });
    } catch {
      retry = true;
    }
  }
  return retry;
}
