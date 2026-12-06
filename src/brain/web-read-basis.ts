import type { Env } from "../env";
import { githubDispatchModes } from "../connectors/github-dispatch-modes";
import { webSessionKey } from "../web/history";
import type { BrainStore } from "./store";

export function webPublicReadsEnabled(env: Env): boolean {
  return githubDispatchModes(env.CONNECTOR_DECLARATIONS).webPublicRead === true;
}

/** All the inbox rows must be the member's original web messages, including after a run is resumed. */
export function webReadTurn(env: Env, store: BrainStore, run: string): boolean {
  if (
    !webPublicReadsEnabled(env) ||
    store.scope().kind !== "user" ||
    store.stops.fenced("run", run)
  )
    return false;
  if (!store.rows("SELECT 1 FROM sqlite_master WHERE type='table' AND name='web_member_messages'").length) return false;
  return (
    store.rows(
      `SELECT 1 FROM runs r JOIN sessions s ON s.id=r.session_id JOIN inbox i ON i.run_id=r.id
    LEFT JOIN web_member_messages m ON m.event=i.id
    WHERE r.id=? AND r.status='running' AND r.closed IS NULL AND s.session_key=?
    GROUP BY r.id HAVING count(*)=count(m.event) AND count(*)=count(i.text)`,
      run,
      webSessionKey,
    ).length === 1
  );
}
