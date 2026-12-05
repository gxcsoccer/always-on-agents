import type { BrainStore } from "./store";
import type { WorkflowDefinition } from "./team-workflows";

export type Confirmed = WorkflowDefinition & { active: NonNullable<WorkflowDefinition["active"]> };
type Row = { id: string; value: string };
export function has(store: BrainStore, table: string) {
  return !!store.rows("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", table).length;
}
export function definitions(s: BrainStore, id?: string, after = "", limit = 100) {
  if (!has(s, "team_workflows")) return [];
  return s.rows<Row>(
    `SELECT id,value FROM team_workflows WHERE tenant=? AND kind='definition' AND id>?
    AND (? IS NULL OR id=?) AND json_extract(value,'$.active.state') IS NOT NULL
    AND coalesce(json_extract(value,'$.deleted'),0)=0 ORDER BY id LIMIT ?`,
    s.scope().tenant,
    after,
    id ?? null,
    id ?? null,
    limit,
  );
}
export function workflowName(s: BrainStore, id: string) {
  return (
    (has(s, "workflow_chat_names") &&
      s.rows<{ name: string }>("SELECT name FROM workflow_chat_names WHERE id=?", id)[0]?.name) ||
    id
  );
}
