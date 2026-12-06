import { digest } from "./connectors/declarations/content";
import type { Env } from "./env";
import { registry } from "./registry";

export const timerDetailRef = (scope: string, id: string) => digest(["console-timer", scope, id]);

/** Old scopes publish identifiers only. The owning Brain still decides every read and action. */
export async function prepareTimerIndex(env: Env, tenant: string) {
  const db = registry(env);
  for (;;) {
    const scopes = await db.unindexedTimerScopes(tenant);
    if (!scopes.length) return;
    for (const scope of scopes) {
      const brain = env.BRAIN.getByName(scope);
      let after = "";
      for (;;) {
        const ids = await brain.consoleTimerIds(after);
        await db.indexConsoleTimers(scope, ids, ids.length < 64);
        if (ids.length < 64) break;
        after = ids[ids.length - 1];
      }
    }
  }
}
