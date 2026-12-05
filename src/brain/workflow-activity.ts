import type { WorkflowTurn as Turn } from "../workflow-types";
import type { BrainStore } from "./store";
import { canonicalTurnIdSql } from "./turn-runs";
import { has } from "./workflow-records";

export function activity(
  s: BrainStore,
  id: string,
  generation: number,
  limit: number,
  record: boolean,
) {
  const now = Date.now(),
    start = Math.floor(now / 86400000) * 86400000;
  const usageToday = { tokens: 0, turns: 0 };
  const recorded = record && !!s.turns;
  type HistoryRow = Turn & { turn_id?: string | null };
  const withRun = ({ turn_id, ...turn }: HistoryRow): Turn =>
    turn_id === undefined
      ? turn
      : { ...turn, run: turn_id ? { turn_id, scope: s.scopeName() } : null };
  const lifecycle = recorded
    ? s
        .rows<HistoryRow>(
          `SELECT r.decided AS at,'authorization' AS trigger,r.outcome,
    r.id AS turn_id,NULL AS workId,0 AS tokens FROM turn_origins o JOIN turn_runs r ON r.id=o.turn
    WHERE o.kind='workflow_lifecycle' AND json_extract(o.source,'$[0]')=? GROUP BY r.id ORDER BY r.decided DESC,r.rowid DESC LIMIT ?`,
          id,
          limit,
        )
        .map(withRun)
    : [];
  if (!has(s, "workflow_batches"))
    return {
      recentTurns: lifecycle,
      usageToday,
      parked: undefined as { at: number | null } | undefined,
    };
  const args = [s.scope().tenant, id] as const;
  const marks = "FROM workflow_marks WHERE tenant=? AND binding=?";
  usageToday.tokens = Number(
    s.rows<{ value: string }>(
      "SELECT value " + marks + " AND kind='usage' AND key=?",
      ...args,
      new Date(now).toISOString().slice(0, 10),
    )[0]?.value ?? 0,
  );
  // For completed pre-journal batches, release('done') stored completion + 30s in due.
  const evidence = `LEFT JOIN workflow_marks t ON t.tenant=b.tenant AND t.binding=b.binding AND t.kind='turn' AND t.key=b.id
    WHERE b.tenant=? AND b.binding=? AND (t.key IS NOT NULL OR b.state IN ('done','running','parked') OR b.steps>0 OR b.delivery IS NOT NULL)`;
  const at =
    "coalesce(json_extract(t.value,'$.at'), CASE WHEN b.state='done' THEN b.due-30000 END)";
  usageToday.turns = s.rows<{ n: number }>(
    "SELECT count(*) AS n FROM workflow_batches b " +
      evidence +
      " AND " +
      at +
      ">=? AND " +
      at +
      "<?",
    ...args,
    start,
    start + 86400000,
  )[0].n;
  const runJoin = s.turns
    ? "LEFT JOIN turn_runs r ON r.id=" + canonicalTurnIdSql("workflow", "b.id")
    : "";
  const recentTurns = s
    .rows<HistoryRow>(
      `SELECT ${at} AS at,${s.turns ? "r.id AS turn_id," : ""}
      coalesce(${recorded ? "r.outcome," : ""}(SELECT CASE json_extract(m.value,'$.state') WHEN 'delivered' THEN 'delivered' WHEN 'refused' THEN 'send_failed' WHEN 'unknown' THEN CASE WHEN EXISTS(SELECT 1 FROM outbox WHERE idem=b.delivery AND uncertain=1) THEN 'delivery_unconfirmed' END END FROM workflow_marks m WHERE m.tenant=b.tenant AND m.binding=b.binding AND m.kind='delivery' AND m.key=b.id AND json_extract(m.value,'$.state') IN ('delivered','refused','unknown')),
       CASE WHEN b.state='parked' THEN 'paused' WHEN b.state='running' AND b.until_at>? THEN 'executing' ELSE 'unknown' END) AS outcome,
      coalesce((SELECT CASE WHEN count(DISTINCT json_extract(value,'$.source'))>1 THEN 'mixed' ELSE min(json_extract(value,'$.source')) END FROM workflow_envelopes WHERE batch=b.id),'unknown') AS trigger,
      coalesce((SELECT id FROM work WHERE id=b.id OR id=b.delivery ORDER BY id LIMIT 1),
       (SELECT w.id FROM github_operation_origins o JOIN work w ON w.id=o.id
        WHERE CASE WHEN json_valid(json_extract(o.proposal,'$.origin.call')) THEN json_extract(json_extract(o.proposal,'$.origin.call'),'$[0]') END=b.id ORDER BY w.created_at DESC,w.id LIMIT 1)) AS workId,
      (SELECT cast(value AS INTEGER) FROM workflow_marks m WHERE m.tenant=b.tenant AND m.binding=b.binding AND kind='turnTokens' AND key=b.id) AS tokens
    FROM workflow_batches b ${runJoin} ${evidence} ORDER BY at DESC,b.rowid DESC LIMIT ?`,
      now,
      ...args,
      limit,
    )
    .map(withRun);
  const parked = parkedWorkflow(s, id, generation);
  const history = [...lifecycle, ...recentTurns]
    .sort((a, b) => (b.at ?? -Infinity) - (a.at ?? -Infinity))
    .slice(0, limit);
  return { usageToday, recentTurns: history, parked };
}

export function parkedWorkflow(s: BrainStore, id: string, generation: number) {
  return s.rows<{ at: number | null }>(
    `SELECT cast(m.value AS INTEGER) AS at FROM workflow_batches b
    LEFT JOIN workflow_marks m ON m.tenant=b.tenant AND m.binding=b.binding AND m.key=b.id AND m.kind='parkedAt'
    WHERE b.tenant=? AND b.binding=? AND b.generation=? AND b.state='parked' LIMIT 1`,
    s.scope().tenant,
    id,
    generation,
  )[0];
}
