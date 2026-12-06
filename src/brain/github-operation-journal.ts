import type { SendAttempt } from "../connectors/github-approved-write";
import type { OperationJournal, OperationRow } from "./durable-operations";
import type { BrainStore } from "./store";

export interface StoredOperation extends OperationRow {
  id: string;
  github_question: string | null;
  question_started: number;
}

// These are the existing §27 rows. Old and new workers see the same proposal, lock and first receipt.
export function githubOperationJournal(store: BrainStore): OperationJournal<StoredOperation> {
  return {
    transaction: step => store.transaction(step),
    row: id => store.rows<StoredOperation>("SELECT * FROM github_operations WHERE id=?", id)[0],
    transition(id, phase, winner) {
      if (phase === "approved")
        store.sql.exec("UPDATE github_operations SET phase='approved', winner=?, revision=revision+1 WHERE id=?", winner!, id);
      else store.sql.exec("UPDATE github_operations SET phase='refused', revision=revision+1 WHERE id=?", id);
    },
    checking: id => store.rows("SELECT 1 FROM github_operation_inputs WHERE request=? AND state IN ('checking','clarify') LIMIT 1", id).length > 0,
    consume: (id, revision) => store.rows(
      "UPDATE github_operations SET phase='claimed' WHERE id=? AND revision=? AND phase='approved' AND expires>? AND NOT EXISTS(SELECT 1 FROM github_operation_inputs WHERE request=? AND state IN ('checking','clarify')) RETURNING id",
      id, revision, Date.now(), id,
    ).length > 0,
    unclaim: id => { store.sql.exec("UPDATE github_operations SET phase='approved' WHERE id=?", id); },
    withdraw(id, bump) {
      store.sql.exec("UPDATE github_operations SET phase='withdrawn', revision=revision+? WHERE id=? AND phase IN ('pending','approved')",
        Number(bump), id);
    },
    book(id, nonce, lease) {
      store.sql.exec("DELETE FROM github_operation_locks WHERE target=? AND expires<=?", lease.target, Date.now());
      const locked = store.rows(
        "INSERT OR IGNORE INTO github_operation_locks(target,request,expires) SELECT ?,?,? WHERE EXISTS(SELECT 1 FROM github_operation_jobs WHERE id=?) RETURNING target",
        lease.target, id, lease.expires, id,
      );
      if (!locked.length) return false;
      store.sql.exec("UPDATE github_operation_jobs SET nonce=?,ticket=?,due=? WHERE id=?", nonce, lease.encodedTicket, lease.due, id);
      return true;
    },
    claimState(id, nonce) {
      const row = store.rows<{ result: string | null }>(
        "SELECT j.result FROM github_operation_jobs j JOIN github_operations o USING(id) WHERE o.id=? AND j.nonce=? AND o.phase='claimed'",
        id, nonce,
      )[0];
      if (row) return row.result === null ? "active" : "settled";
    },
    save(id, outcome, encoded) {
      store.sql.exec("UPDATE github_operation_jobs SET result=?,due=? WHERE id=? AND result IS NULL", encoded, Date.now(), id);
      if (outcome === "refused")
        store.sql.exec("UPDATE github_operations SET phase='withdrawn' WHERE id=? AND phase IN ('approved','pending')", id);
      if (outcome !== "unknown") store.sql.exec("DELETE FROM github_operation_locks WHERE request=?", id);
    },
  };
}


/** Only the nonce that owns the outstanding claim can release it. A later attempt must win a fresh claim. */
export function releaseUnsentClaim(store: BrainStore, id: string, nonce: string,
  attempt: Extract<SendAttempt, {state: "not_sent"}>, expires: number) {
  store.transaction(() => {
    const row = store.rows<{throttle_count:number}>(
      `SELECT j.throttle_count FROM github_operation_jobs j JOIN github_operations o USING(id)
       WHERE j.id=? AND j.nonce=? AND j.result IS NULL AND o.phase='claimed'`, id, nonce,
    )[0];
    if (!row) return;
    const limited = attempt.retryAt !== undefined && (attempt.status === 429 || attempt.status === 403);
    const count = row.throttle_count + Number(limited);
    const now = Date.now();
    const due = Math.max(attempt.retryAt ?? now, limited ? now + 30_000 : now);
    let refusal = attempt.retryAt === undefined ? attempt.why : undefined;
    let throttleEnded = false;
    if (limited && (count >= 5 || due >= expires)) {
      refusal = "GitHub throttling exhausted the approved attempts or deadline";
      throttleEnded = true;
    }
    if (!refusal && store.rows("SELECT 1 FROM github_operation_inputs WHERE request=? AND state='after_claim' LIMIT 1", id).length)
      refusal = "new caller input arrived before the retry";
    const result = refusal ? JSON.stringify({state: "refused", why: refusal, status: attempt.status, ...(throttleEnded && {throttleEnded})}) : null;
    store.sql.exec("UPDATE github_operation_jobs SET result=?, due=?, throttle_count=?, nonce=NULL, ticket=NULL WHERE id=?",
      result, result ? now : Math.min(due, expires), count, id);
    store.sql.exec("DELETE FROM github_operation_locks WHERE request=?", id);
    store.sql.exec("UPDATE github_operations SET phase=?, revision=revision+1 WHERE id=?", result ? "withdrawn" : "approved", id);
  });
}
