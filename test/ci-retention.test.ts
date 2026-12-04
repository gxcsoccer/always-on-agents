import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import { BrainStore } from "../src/brain/store";
import { CiFollowup } from "../src/brain/ci-followup";
import { CI_EVIDENCE_MS as DAY, CI_RECOVERY_MS as WINDOW } from "../src/brain/ci-retention";
import { CiPush } from "../src/brain/ci-push";
import type { CiTask } from "../src/connectors/github-ci-approval";

const repo = "acme/retention";
const head = "a".repeat(40);
const signal = { repoId: 23, head, source: "status", object: 19, revision: "", attempt: 0, state: "failure", context: "test", hints: [] };

function within(tenant: string, test: (db: BrainStore, ci: CiFollowup) => Promise<void>) {
  return runInDurableObject(env.BRAIN.getByName(tenant + ":repo:" + repo), (_instance, state) => {
    const db = new BrainStore(state);
    const ci = new CiFollowup(db, { ...env, GITHUB_CI_FOLLOWUP: JSON.stringify([{ tenant, repo, id: 23, epoch: "one" }]) });
    return test(db, ci);
  });
}

function proposal(db: BrainStore, id: string, state: string, at: number) {
  db.sql.exec("INSERT INTO ci_proposals(id,task,held,repo_id,number,old_sha,patch,state,at,question) VALUES(?,?,'hold',23,1,?,'body',?,?,'question')", id, id, head, state, at);
}

it("keeps the full indexed SHA-256 head when a shorter ready event arrives", async () => {
  await within("ci-object-format", async (db, ci) => {
    const sha = "a".repeat(64), now = Date.now();
    ci.pull(23, 1, sha, true, now);
    ci.pull(23, 1, sha.slice(0, 40), true, now + 1);
    expect(db.rows("SELECT head FROM ci_pulls")).toEqual([{ head: sha }]);
    expect(db.rows("SELECT head FROM ci_reads")).toEqual([{ head: sha }]);
  });
});

it("a replay at the recovery boundary still dedupes after its payload is gone, without scheduling another read", async () => {
  await within("ci-replay", async (db, ci) => {
    const at = 10 * DAY;
    expect(ci.receive(signal, at)).toEqual({ accepted: true, duplicate: false });
    db.sql.exec("DELETE FROM ci_reads; DELETE FROM ci_sites");
    await ci.settle(at + DAY);
    expect(db.rows("SELECT signal FROM ci_signals")).toEqual([{ signal: "{}" }]);
    await ci.settle(at + WINDOW);
    // A later activation still recognizes the same delivery key.
    expect(ci.receive(signal, at + WINDOW)).toEqual({ accepted: true, duplicate: true });
    expect(db.rows("SELECT * FROM ci_reads")).toHaveLength(0);
    db.sql.exec("DELETE FROM ci_sites");
    await ci.settle(ci.nextWakeAt()!);
    expect(db.rows("SELECT id FROM ci_signals")).toHaveLength(0);
    expect(ci.nextWakeAt()).toBeNull();
    expect(ci.receive(signal, at + WINDOW + DAY)).toEqual({ accepted: true, duplicate: false });
  });
});

it("holds live questions, task bindings and consumed heads, and strips the bodies from closed proposals", async () => {
  await within("ci-references", async (db, ci) => {
    const at = 40 * DAY;
    for (const [id, status] of [["open", "needs_input"], ["ended", "succeeded"]]) {
      db.sql.exec("INSERT INTO tasks(id,op_id,worker,title,brief,session_key,status,created_at,updated_at) VALUES(?,?,'sandbox','CI','','pr:1',?,0,0)", id, id, status);
      db.setMeta("ci_task:" + id, "{}");
      proposal(db, id, "open", 1);
    }
    proposal(db, "consumed", "claimed", 1);
    db.sql.exec("INSERT INTO ci_rounds VALUES(23,'old',1,?,'failed','[]','[]',0,0,0,1)", head);
    for (const id of ["open", "ended", "consumed"]) {
      db.sql.exec("INSERT INTO ci_comments VALUES(?,'words','created','body',1)", id);
      db.sql.exec("INSERT INTO ci_objections VALUES(?,'msg','veto')", id);
    }
    await ci.settle(at);
    expect(db.rows("SELECT id,state,patch,question FROM ci_proposals ORDER BY id")).toEqual([
      { id: "consumed", state: "claimed", patch: "", question: null },
      { id: "ended", state: "void", patch: "", question: null },
      { id: "open", state: "open", patch: "body", question: "question" },
    ]);
    expect(db.rows("SELECT proposal FROM ci_comments")).toEqual([{ proposal: "open" }]);
    expect(db.rows("SELECT proposal FROM ci_objections")).toHaveLength(3);
    await ci.settle(at + 2 * WINDOW);
    expect(db.rows("SELECT id FROM ci_proposals")).toHaveLength(3);
    expect(db.rows("SELECT proposal FROM ci_objections")).toEqual([{ proposal: "open" }]);
    expect(db.meta("ci_task:ended")).toBe("{}");
    db.sql.exec("DELETE FROM tasks WHERE id='ended'; DELETE FROM ci_rounds");
    await ci.settle(at + 2 * WINDOW + DAY);
    expect(db.rows("SELECT id FROM ci_proposals")).toEqual([{ id: "open" }]);
    expect(db.meta("ci_task:ended")).toBeUndefined();
    expect(db.meta("ci_task:open")).toBe("{}");
  });
});

it("a busy repository drains its backlog over bounded alarms, including legacy orphan bodies and task bindings", async () => {
  await within("ci-busy", async (db, ci) => {
    const size = 380, at = 30 * DAY;
    for (let i = 0; i < size; i++) {
      const id = "old" + i;
      db.sql.exec("INSERT INTO ci_signals VALUES(?,23,'one',?,'payload',0)", id, head);
      db.setMeta("ci_task:" + id, "{}");
      proposal(db, id, "asking", 0);
      db.sql.exec("INSERT INTO ci_comments VALUES(?,'words','created','body',1)", id);
      db.sql.exec("INSERT INTO ci_objections VALUES(?,'msg','none')", id);
    }
    const remaining = () => db.rows(`SELECT
      (SELECT count(*) FROM ci_signals) signals, (SELECT count(*) FROM ci_proposals WHERE patch!='') bodies,
      (SELECT count(*) FROM meta WHERE key GLOB 'ci_task:*') bindings, (SELECT count(*) FROM ci_comments) comments`)[0];
    await ci.settle(at);
    for (const count of Object.values(remaining())) {
      expect(count).toBeGreaterThan(0);
      expect(count).toBeLessThan(size);
    }
    // Resume using only the deadline exposed to the Brain's ordinary alarm scheduler.
    for (let pages = 0; ci.nextWakeAt() !== null && ci.nextWakeAt()! < at + DAY && pages < 10; pages++)
      await ci.settle(ci.nextWakeAt()!);
    expect(remaining()).toEqual({ signals: 0, bodies: 0, bindings: 0, comments: 0 });
    expect(db.rows("SELECT count(*) n FROM ci_proposals")[0].n).toBe(size);
    let now = at + 2 * WINDOW;
    for (let pages = 0; ci.nextWakeAt() !== null && pages < 10; pages++) {
      await ci.settle(now);
      now = ci.nextWakeAt() ?? now;
    }
    expect(ci.nextWakeAt()).toBeNull();
    expect(db.rows("SELECT id FROM ci_proposals")).toHaveLength(0);
    expect(db.rows("SELECT message FROM ci_objections")).toHaveLength(0);
  });
});

it("an orphan binding cannot open another question during a partially collected backlog", async () => {
  await within("ci-no-orphan", async (db) => {
    const target: CiTask = { repo, repoId: 23, number: 1, head, epoch: "one", ref: "topic", fix: true, push: true, automatic: true };
    db.setMeta("ci_task:gone", JSON.stringify(target));
    db.sql.exec("INSERT INTO ci_rounds VALUES(23,'one',1,?,'failed','[]','[]',0,0,0,1)", head);
    const patch = { old: head, new: "b".repeat(40), ref: "refs/heads/topic", paths: ["src/fix.ts"], summary: "1 file changed" };
    expect((await new CiPush(db, env, async () => false).hold("gone", "held", target, patch)).state).toBe("deny");
    expect(db.rows("SELECT id FROM ci_proposals")).toEqual([]);
  });
});

it("continuing daily traffic settles at a rolling working set instead of growing with repository history", async () => {
  await within("ci-working-set", async (db, ci) => {
    const rate = 150;
    for (let day = 1; day <= 24; day++) {
      const at = day * DAY;
      // This daily cohort is larger than an alarm page. All proposals finish before their tasks are retired.
      const cohort = `WITH RECURSIVE arrivals(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM arrivals WHERE i<?)`;
      db.sql.exec(cohort + ` INSERT INTO ci_signals SELECT ?||':'||i,23,'one',?,'payload',? FROM arrivals`, rate, day, head, at);
      db.sql.exec(cohort + ` INSERT INTO ci_proposals(id,task,held,repo_id,number,old_sha,patch,state,at)
        SELECT ?||':'||i,'gone','held:'||?||':'||i,23,1,?,'patch','void',? FROM arrivals`, rate, day, day, head, at);
      db.sql.exec(cohort + ` INSERT INTO meta SELECT 'ci_task:'||?||':'||i,'binding' FROM arrivals`, rate, day);
      // Consume due alarms prior to the next day's arrivals; an idle backlog must make progress on its own.
      await ci.settle(at);
      for (let pages = 0; pages < 30 && ci.nextWakeAt() !== null && ci.nextWakeAt()! < at + DAY; pages++) await ci.settle(ci.nextWakeAt()!);
      const counts = db.rows(`SELECT (SELECT count(*) FROM ci_signals) signals,
        (SELECT count(*) FROM ci_proposals) receipts, (SELECT count(*) FROM ci_signals WHERE signal!='{}') bodies,
        (SELECT count(*) FROM meta WHERE key GLOB 'ci_task:*') bindings`)[0];
      expect(counts.bindings).toBe(0);
      expect(counts.bodies).toBeLessThanOrEqual(2 * rate);
      expect(counts.signals).toBeLessThanOrEqual(9 * rate);
      expect(counts.receipts).toBeLessThanOrEqual(10 * rate);
      if (day > 10) expect(counts.signals).toBeGreaterThanOrEqual(7 * rate);
    }
  });
});
