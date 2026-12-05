import type { BrainStore } from "./store";

export const CI_EVIDENCE_MS = 86_400_000;
export const CI_RECOVERY_MS = 7 * CI_EVIDENCE_MS;
const PAGE = 128;
const NEXT_PAGE_MS = 2_000;
const CLOCK = "ci_retention";
type Position = number | string | null;
type Sweep = { at: number; before?: Record<string, Position> };

/** Keep the alarm alive after an activation ends, until its last page has been collected. */
export function ciRetentionWake(db: BrainStore): number | null {
  const saved = db.meta(CLOCK);
  return saved ? (JSON.parse(saved) as Sweep).at : null;
}

function hasRecords(db: BrainStore) {
  return db.rows(`SELECT 1 WHERE EXISTS (SELECT 1 FROM ci_signals) OR EXISTS (SELECT 1 FROM ci_proposals)
    OR EXISTS (SELECT 1 FROM ci_comments) OR EXISTS (SELECT 1 FROM ci_objections)
    OR EXISTS (SELECT 1 FROM meta WHERE key GLOB 'ci_task:*')`).length > 0;
}

export function collectCiState(db: BrainStore, now: number): void {
  if (db.scope().kind !== "repo") return;
  const saved = db.meta(CLOCK);
  const sweep: Sweep = saved ? JSON.parse(saved) : { at: now };
  if (sweep.at > now || (!saved && !hasRecords(db))) return;
  db.transaction(() => {
    // The reader only consults the last day. Its signed delivery key still covers the whole follow-up window.
    const removed = db.sql.exec(`DELETE FROM ci_signals WHERE rowid IN
      (SELECT rowid FROM ci_signals WHERE received_at < ? ORDER BY received_at LIMIT ?)`, now - CI_RECOVERY_MS, PAGE).rowsWritten;
    const emptied = db.sql.exec(`UPDATE ci_signals SET signal='{}' WHERE rowid IN
      (SELECT rowid FROM ci_signals WHERE signal!='{}' AND received_at <= ? ORDER BY received_at LIMIT ?)`, now - CI_EVIDENCE_MS, PAGE).rowsWritten;
    let more = removed >= PAGE || emptied >= PAGE;
    const before = sweep.before ?? {};
    // Descending keyset pages bound reads as well as writes, even if all the oldest rows are still
    // live. New rows above the cursor belong to the next daily pass. Checkpoints commit with the page.
    function page(table: "ci_proposals" | "ci_comments" | "ci_objections" | "meta", apply: (low: string | number, high: string | number) => void) {
      const cursor = before[table];
      if (cursor === null) return;
      const key = table === "meta" ? "key" : "rowid";
      // The semicolon sorts immediately after the colon in SQLite's binary text ordering.
      const filter = table === "meta" ? "key >= 'ci_task:' AND key < ?" : cursor === undefined ? "1" : "rowid < ?";
      const bindings = table === "meta" ? [cursor ?? "ci_task;"] : cursor === undefined ? [] : [cursor];
      const rows = db.rows<{ k: string | number }>(
        `SELECT ${key} k FROM ${table} WHERE ${filter} ORDER BY ${key} DESC LIMIT ?`,
        ...bindings, PAGE + 1,
      );
      if (rows.length) apply(rows[Math.min(PAGE, rows.length) - 1].k, rows[0].k);
      before[table] = rows.length > PAGE ? rows[PAGE - 1].k : null;
      if (before[table] !== null) more = true;
    }
    page("ci_proposals", (low, high) => {
      // A task can disappear without a final push callback. No one can answer its abandoned question.
      db.sql.exec(`UPDATE ci_proposals SET state='void',rev=rev+1 WHERE rowid BETWEEN ? AND ? AND state IN ('open','asking')
        AND NOT EXISTS (SELECT 1 FROM tasks WHERE id=ci_proposals.task AND status NOT IN ('succeeded','failed','lost','cancelled'))`, low, high);
      // Measure replay protection from retirement, even if the question was open for months.
      db.sql.exec(`UPDATE ci_proposals SET patch='',question=NULL,at=? WHERE rowid BETWEEN ? AND ?
        AND state IN ('void','veto','claimed') AND (patch!='' OR question IS NOT NULL)`, now, low, high);
      // The task/held pair prevents a second question. A consumed head also excludes other tasks
      // on that PR, across epochs, for as long as the round could be consulted by the push gate.
      db.sql.exec(`DELETE FROM ci_proposals WHERE rowid BETWEEN ? AND ? AND state IN ('void','veto','claimed')
        AND at < ? AND NOT EXISTS (SELECT 1 FROM tasks WHERE id=ci_proposals.task)
        AND (state!='claimed' OR NOT EXISTS (SELECT 1 FROM ci_rounds r WHERE r.repo_id=ci_proposals.repo_id
          AND r.number=ci_proposals.number AND r.head=ci_proposals.old_sha))`, low, high, now - CI_RECOVERY_MS);
    });
    page("ci_comments", (low, high) => {
      // Both the dedupe key and the comment contain the original words.
      db.sql.exec(`DELETE FROM ci_comments WHERE rowid BETWEEN ? AND ? AND NOT EXISTS
        (SELECT 1 FROM ci_proposals p WHERE p.id=ci_comments.proposal AND p.state IN ('asking','open'))`, low, high);
    });
    page("ci_objections", (low, high) => {
      // A veto reply stays replayable while open and throughout the recovery window.
      db.sql.exec(`DELETE FROM ci_objections WHERE rowid BETWEEN ? AND ? AND NOT EXISTS
        (SELECT 1 FROM ci_proposals p WHERE p.id=ci_objections.proposal AND (p.state IN ('asking','open') OR p.patch!='' OR p.at>=?))`, low, high, now - CI_RECOVERY_MS);
    });
    page("meta", (low, high) => {
      // Kept even for a finished task: a continuation must still be refused fresh CI authority.
      db.sql.exec(`DELETE FROM meta WHERE key BETWEEN ? AND ?
        AND NOT EXISTS (SELECT 1 FROM tasks WHERE id=substr(meta.key,9))`, low, high);
    });
    if (more) db.setMeta(CLOCK, JSON.stringify({ at: now + NEXT_PAGE_MS, before }));
    else if (hasRecords(db)) db.setMeta(CLOCK, JSON.stringify({ at: now + CI_EVIDENCE_MS }));
    else db.sql.exec("DELETE FROM meta WHERE key=?", CLOCK);
  });
}
