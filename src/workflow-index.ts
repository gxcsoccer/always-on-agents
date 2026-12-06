import type { Env } from "./env";
import { registry } from "./registry";

// Old Brains already announce themselves to the scope directory. Read each one's
// legacy bindings once. New bindings register their location before they can commit.
export async function backfillWorkflowIndex(env: Env, tenant: string) {
  while (await backfillWorkflowPage(env, tenant)) { /* drain legacy rows for mutations */ }
}
/** A detail read advances at most one persisted batch of legacy owners. */
export async function backfillWorkflowPage(env: Env, tenant: string) {
  const db = registry(env);
  const scopes = await db.unindexedWorkflowPlaces(tenant);
  await Promise.all(scopes.map(async ({ name }) => {
    const { ids, grants } = await env.BRAIN.getByName(name).legacyWorkflowIndex();
    await db.indexWorkflowPlace(name, ids, grants, true);
  }));
  return scopes.length > 0 && (await db.unindexedWorkflowPlaces(tenant)).length > 0;
}

type PlaceFilter = { id?: string; grant?: string; from?: string };
export async function* workflowPlaces(env: Env, tenant: string, filter: PlaceFilter) {
  await backfillWorkflowIndex(env, tenant);
  yield* indexedWorkflowPlaces(env, tenant, filter);
}

export async function* indexedWorkflowPlaces(env: Env, tenant: string, filter: PlaceFilter) {
  let after = filter.from;
  let inclusive = !!after;
  for (;;) {
    const page = await registry(env).workflowPlaces(tenant, {
      id: filter.id,
      grant: filter.grant,
      after,
      inclusive,
    });
    for (const row of page) yield row.scope;
    if (page.length < 64 || filter.id) return;
    after = page[page.length - 1].scope;
    inclusive = false;
  }
}
