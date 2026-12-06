import type { PlaceVisibility } from "./github-viewer";
import { appendImpact, type Affects, type GrantImpact, type RevokedGrant } from "../workflow-types";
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
export async function hasQueuedRevocation(storage: DurableObjectStorage, version: string) {
  return (await storage.get<Intent>(prefix + version)) !== undefined;
}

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

export async function deliveredImpact(
  storage: DurableObjectStorage, version: string, visible?: (scope: string) => Promise<PlaceVisibility>,
) {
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
      appendImpact(affects, found, !visible || (await visible(scope.slice(results.length))) === true);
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

type GrantResume = {
  tenant: string;
  name: string;
  account: string;
  generation: number;
  mark?: string;
  after: string;
  pending?: boolean;
};
type GrantHead = { generation: number; bound?: number; grant?: { mark?: string } };
function matchesGrant(live: GrantHead | undefined, job: GrantResume) {
  return !!live?.grant && live.generation === job.generation && String(live.bound) === job.account &&
    (!job.mark || job.mark === live.grant.mark);
}
const resumePrefix = "console-resume:";

export function queueGrantResume(
  storage: DurableObjectStorage,
  tenant: string,
  name: string,
  account: string,
  generation: number,
  mark: string,
) {
  return storage.put(resumePrefix + JSON.stringify([account, generation, mark]), {
    tenant,
    name,
    account,
    generation,
    mark,
    after: "",
  } satisfies GrantResume);
}
export async function resumeGrantDependents(env: Env, storage: DurableObjectStorage) {
  const jobs = await storage.list<GrantResume>({ prefix: resumePrefix });
  let retry = false;
  for (const [key, job] of jobs) {
    try {
      // An unchanged old job cannot act on a grant since replaced or revoked.
      const live = await storage.get<GrantHead>("grant");
      if (!matchesGrant(live, job)) {
        await storage.delete(key);
        continue;
      }
      // Revocation already backfilled the index. Query only this grant's places
      // on reauthorization, including records created before workflows could resume.
      for (;;) {
        const rows = await registry(env).workflowPlaces(job.tenant, {
          grant: job.name,
          after: job.after,
        });
        for (const { scope } of rows) {
          const pending = await env.BRAIN.getByName(scope).resumeAuthorizationDependents(
            job.tenant,
            job.name,
            job.account,
            job.generation,
            job.mark ?? live?.grant?.mark,
          );
          job.pending ||= pending;
          job.after = scope;
          await storage.put(key, job);
        }
        if (rows.length < 64) break;
      }
      await storage.transaction(async tx => {
        if (matchesGrant(await tx.get<GrantHead>("grant"), job)) {
          await tx.put("workflow-legacy-recovery-scanned", true);
          if (job.pending) await tx.put("workflow-grant-revoked", true);
          else await tx.delete("workflow-grant-revoked");
        }
        await tx.delete(key);
      });
    } catch {
      retry = true;
    }
  }
  return retry;
}
