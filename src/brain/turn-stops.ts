import { ownedBy, type ViewerIdentity, type ViewerAttribution } from "../person-identity";
import { openOutcome, type TurnAuthority } from "../run-panel";
import type { BrainStore } from "./store";

/** Tenant agent admins may stop any admitted turn, including non-workflow webhook events, which are admin-only. */
export function mayStopTurn(viewer: ViewerIdentity, inputs: TurnAuthority[], member: boolean, admin: boolean, workflowControl: boolean) {
  if (!inputs.length) return false;
  if (admin) return true;
  return member && inputs.every(input => {
    if (input.kind === "workflow") return workflowControl && (!viewer.linked || ownedBy(viewer,input.entry));
    return (input.kind === "chat" || input.kind === "timer") && ownedBy(viewer, input.entry);
  });
}

/** Native admission closes in the same transaction as the first actor and the worker cancellation obligations. */
export class TurnStops {
  constructor(private store: BrainStore) {}

  private hasStops?: boolean;
  private get installed() {
    return this.hasStops ??= this.store.rows("SELECT 1 FROM sqlite_master WHERE name='turn_stops' AND type='table'").length > 0;
  }

  inputs(turn: string): TurnAuthority[] {
    return this.store.rows<{authority:string; input_ref:number|null}>("SELECT authority,input_ref FROM turn_runs WHERE id=? OR merged_into=? ORDER BY id", turn, turn)
      .map(row => this.store.turns!.authority(row,this.store.scope()));
  }

  fenced(kind: string, source: string | null | undefined): boolean {
    return !!source && this.installed && this.store.rows(
      "SELECT 1 FROM turn_origins o JOIN turn_stops s ON o.turn=s.turn WHERE o.kind=? AND o.source=?", kind, source).length > 0;
  }

  stop(id: string, revision: number, attribution: ViewerAttribution, closeRequest: (id: string) => void, closeTaskQuestion: (task: string) => void): "stopped" | "stale" | "closed" {
    const store = this.store;
    const result = store.transaction(() => {
      const turns = store.turns!;
      const record = turns.get(id)!;
      if (record.outcome === "stopped") return "stopped";
      if (!openOutcome(record.outcome)) return "closed";
      if (record.revision !== revision) return "stale";
      const now = Date.now();
      store.sql.exec("CREATE TABLE IF NOT EXISTS turn_stops(turn TEXT PRIMARY KEY REFERENCES turn_runs(id) ON DELETE CASCADE, actor TEXT NOT NULL, expected INTEGER NOT NULL, at INTEGER NOT NULL)");
      store.sql.exec("CREATE TABLE IF NOT EXISTS turn_stop_tasks(task TEXT PRIMARY KEY, session TEXT NOT NULL, next_at INTEGER NOT NULL)");
      store.sql.exec("INSERT INTO turn_stops VALUES(?,?,?,?)", id, JSON.stringify(attribution.actor), revision, now);
      turns.decide(id,"stopped","authorized_stop",attribution.actor);
      const sources = (kind: string) => store.rows<{source:string}>("SELECT source FROM turn_origins WHERE kind=? AND turn=?",kind,id).map(row => row.source);
      for (const input of sources("inbound")) store.sql.exec("UPDATE inbox SET status='dropped' WHERE id=? AND status='pending'",input);
      for (const run of sources("run")) {
        store.sql.exec("UPDATE inbox SET status='done' WHERE run_id=? AND status='claimed'",run);
        if (store.sql.exec("UPDATE runs SET status='done',ended_at=?,closed='settled',retry_at=NULL WHERE id=? AND status='running'",now,run).rowsWritten) {
          // Stopped before its own cleanup: what its steps kept is not shown from the trace.
          store.turns?.withhold(run,"unsettled");
          store.sql.exec("DELETE FROM items WHERE run_id=? AND is_user=0",run);
          store.sql.exec("DELETE FROM meta WHERE key='active_run' AND value=?",run);
          store.sql.exec("DELETE FROM meta WHERE key=?", "parked:"+run);
        }
      }
      for (const request of sources("request")) closeRequest(request);
      for (const batch of sources("workflow")) {
        store.sql.exec("UPDATE workflow_batches SET state='done',lease=NULL,until_at=0 WHERE id=?",batch);
        turns.link("outbox","workflow:"+batch,id);
      }
      for (const task of sources("task")) {
        closeTaskQuestion(task);
        store.sql.exec("INSERT OR IGNORE INTO turn_stop_tasks SELECT id,session_key,? FROM tasks WHERE id=?",now,task);
        store.sql.exec("UPDATE task_then SET withdrawn=1 WHERE task_id=?",task);
      }
      const owned = `(run_id IN (SELECT source FROM turn_origins WHERE turn=? AND kind='run') OR idem IN (SELECT source FROM turn_origins WHERE turn=? AND kind='outbox') OR continuation IN (SELECT source FROM turn_origins WHERE turn=? AND kind='request'))`;
      store.sql.exec(`UPDATE outbox SET status=CASE WHEN uncertain=1 THEN 'unverified' ELSE 'withdrawn' END,text='',ask=CASE WHEN uncertain=1 THEN ask END,error=CASE WHEN uncertain=1 THEN 'turn_stopped_after_claim' ELSE NULL END
        WHERE status IN ('pending','draft') AND ${owned}`,id,id,id);
      store.audit("(system)", "turn.stopped", {turn:id, revision, ...attribution});
      return "stopped";
    });
    if (result === "stopped") this.hasStops = true;
    return result;
  }

  nextWakeAt(): number | null {
    if (!this.installed) return null;
    return this.store.rows<{at: number|null}>("SELECT MIN(next_at) AS at FROM turn_stop_tasks")[0].at;
  }

  async settle(cancel: (session: string, task: string) => Promise<unknown>) {
    if (!this.installed) return;
    const now = Date.now();
    for (const row of this.store.rows<{task:string;session:string}>("SELECT task,session FROM turn_stop_tasks WHERE next_at<=? ORDER BY next_at LIMIT 8",now)) {
      if (!this.store.sql.exec("UPDATE turn_stop_tasks SET next_at=? WHERE task=? AND next_at<=?",now+60000,row.task,now).rowsWritten) continue;
      try {
        await cancel(row.session,row.task);
        this.store.sql.exec("DELETE FROM turn_stop_tasks WHERE task=?",row.task);
      } catch { /* An unconfirmed cancellation stays owed to the worker after a restart. */ }
    }
  }
}
