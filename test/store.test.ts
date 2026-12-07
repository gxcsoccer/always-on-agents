import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";

import { MIGRATIONS, migrate } from "../src/brain/schema";
import { BrainStore } from "../src/brain/store";

/**
 * The Brain's database, by itself: every part of the Brain works through this one object, so what
 * it promises is tested here without a model, a connector or a run. It is built on a real Brain's
 * storage, whose tables that Brain has already created.
 */
let scopes = 0;
function within<T>(use: (store: BrainStore, state: DurableObjectState) => T | Promise<T>, name = `acme:user:store-${++scopes}`): Promise<T> {
  return runInDurableObject(env.BRAIN.getByName(name), (_instance: unknown, state: DurableObjectState) => use(new BrainStore(state), state));
}

afterEach(() => vi.restoreAllMocks());

describe("the steps a Brain's database is brought up to date by", () => {
  it("releases existing terminal timer notices while preserving the status text for pending deliveries", async () => {
    await within((store,state) => {
      store.sql.exec("DROP TRIGGER clear_timer_status_notice");
      for (const status of ["pending","void","sent"]) {
        const idem="timer-read-paused:"+status;
        store.sql.exec("INSERT INTO outbox(idem,target,text,status,next_at,created_at) VALUES(?,'{}','',?,0,0)",idem,status);
        store.setMeta("timer_status_notice:"+idem,"fixture");
      }
      store.setMeta("schema_version","72");
      migrate(state.storage);
      const records=()=>store.rows("SELECT key FROM meta WHERE key GLOB 'timer_status_notice:*'");
      expect(records()).toEqual([{key:"timer_status_notice:timer-read-paused:pending"}]);
      store.sql.exec("UPDATE outbox SET status='void' WHERE idem='timer-read-paused:pending'");
      expect(records()).toEqual([]);
    });
  });

  it("scrubs legacy private system prompts while preserving live sends and approval state", async () => {
    await within((store, state) => {
      const live = ["pending", "draft", "reconciling"];
      const statuses = [...live, "sent", "dead", "unverified", "void", "withdrawn"];
      const prefixes = ["ask", "which", "asked_which", "ask-again", "which-other", "ASK", "unrelated"];
      // Running the appended migration directly also covers a completely empty outbox.
      const migration = MIGRATIONS.find(step => step.includes("idem GLOB 'which:*'"))!;
      store.sql.exec(migration);
      for (const prefix of prefixes) {
        for (const status of statuses) {
          store.sql.exec("INSERT INTO outbox (idem,target,text,status,next_at,created_at,error,ask,closed) VALUES (?, '{}','private example',?,0,0,'sensitive error',?,?)",
            prefix + ":" + status, status, prefix === "ask" ? '{"code":"A1"}' : null, prefix === "ask" ? '{"how":"answered"}' : null);
        }
      }
      store.sql.exec("INSERT INTO outbox(idem,target,text,status,started,uncertain,error,next_at,created_at) VALUES ('ask:stopped:1','{}','private example','unverified',1,1,'turn_stopped_after_claim',0,0)");
      store.setMeta("schema_version", String(MIGRATIONS.indexOf(migration)));
      migrate(state.storage);
      store.sql.exec(migration); // Explicit replay, including rows already scrubbed.
      expect(store.rows("SELECT private,text,error FROM outbox WHERE idem='ask:stopped:1'")).toEqual([
        { private: 1, text: "", error: "turn_stopped_after_claim" },
      ]);
      for (const prefix of prefixes) {
        const matches = prefix === "ask" || prefix === "which";
        for (const status of statuses) {
          const key = prefix + ":" + status;
          const [row] = store.rows("SELECT private,text,error,ask,closed FROM outbox WHERE idem=?", key);
          expect(row, key).toEqual({
            private: matches ? 1 : 0,
            text: !matches || live.includes(status) ? "private example" : "",
            error: matches ? "delivery failed; the details are not kept" : "sensitive error",
            ask: prefix === "ask" ? '{"code":"A1"}' : null,
            closed: prefix === "ask" ? '{"how":"answered"}' : null,
          });
        }
      }
    });
  });

  it("tells the original thread once when an upgrade withholds a finished reminder's answer", async () => {
    await within((store, state) => {
      const sql = store.sql;
      const original = JSON.stringify({ connector: "feishu", address: { app_id: "app", chat_id: "room", thread: "1", thread_id: "thread", message_id: "root" } });
      const elsewhere = JSON.stringify({ connector: "feishu", address: { app_id: "app", chat_id: "other" } });
      const guard = (timer: string) => JSON.stringify([{ connector: "brain", condition: `delegation|${timer}|123`, generation: 0 }]);
      const seed = (id: string, repeat: number | null, key = "thread:thread") => {
        sql.exec("INSERT INTO timers(id,due_at,every_s,session_key,note,status,created_at,delegation) VALUES (?,456,?,?,'Check the confidential project','done',124,?)", id, repeat, key, JSON.stringify({ created_at: 123 }));
        sql.exec("INSERT INTO timer_where(timer_id,target) VALUES (?,?)", id, original);
        sql.exec("INSERT INTO inbox(source,source_id,kind,session_key,principal,status,run_id,received_at) VALUES ('timer',?,'timer',?,?,'done',?,456)", id + ":456", key, JSON.stringify({ kind: "timer", id, explicit: false }), id);
      };
      const answer = (id: string, timer: string, status: string, attempted = 0, target = original, held = guard(timer)) =>
        sql.exec("INSERT INTO outbox(idem,run_id,target,text,guard,status,started,uncertain,next_at,created_at) VALUES (?,?,?,'confidential text',?,?,?,?,0,456)", id, timer, target, held, status, attempted, attempted);
      seed("one", null);
      seed("many", 86400);
      seed("private", null, "private:feishu:app");
      seed("historical", null);
      seed("misrouted", null);
      seed("current", null);
      seed("late", null);
      sql.exec("DROP TRIGGER withheld_one_shot_notice");
      store.setMeta("schema_version", "59");
      answer("one-draft", "one", "draft");
      answer("one-uncertain", "one", "pending", 1);
      answer("repeating", "many", "pending");
      answer("private", "private", "pending");
      answer("old-terminal", "historical", "void");
      answer("already-sent", "historical", "sent");
      answer("other-target", "misrouted", "pending", 0, elsewhere);
      const currentGuards = [...JSON.parse(guard("current")), { connector: "brain", condition: "basis|firing:current" }];
      answer("item-guard", "current", "pending", 0, original, JSON.stringify(currentGuards));
      migrate(state.storage);
      migrate(state.storage);
      const notices = () => store.rows("SELECT idem,target,text FROM outbox WHERE idem LIKE 'withheld:%' ORDER BY idem");
      expect(notices()).toEqual([{ idem: "withheld:one", target: original, text: "Delivery of this reminder’s answer could not be confirmed. Please ask again if needed." }]);
      expect(store.rows("SELECT text,status FROM outbox WHERE idem LIKE 'one-%' ORDER BY idem")).toEqual([{ text: "", status: "void" }, { text: "", status: "unverified" }]);
      expect(store.rows("SELECT status FROM outbox WHERE idem='item-guard'")).toEqual([{ status: "pending" }]);
      // An old Worker can leave another old-format row after rollback. Its actual redaction gets one notice too.
      answer("late-write", "late", "pending");
      sql.exec("UPDATE outbox SET status='void',text='' WHERE idem='late-write'");
      expect(notices()).toHaveLength(2);
      expect(notices()[0]).toEqual({ idem: "withheld:late", target: original, text: "This reminder’s answer was withheld." });
    }, "acme:chat:room");
  });

  it.each(["without the columns", "with a view made without one of them", "with the mark of earlier deliveries missing", "as it should be"])("make sure of what is kept beside what was said, in a database that ran that step in an earlier form: %s", async (how) => {
    await within((store, state) => {
      const target = JSON.stringify({ connector: "feishu", address: { chat_id: "room", message_id: "om_root" } });
      store.sql.exec("INSERT INTO sessions (id, session_key, target, created_at, updated_at) VALUES ('s', 'chat', ?, 1, 1)", target);
      store.sql.exec("INSERT INTO outbox (id, idem, target, text, status, next_at, created_at) VALUES (1, 'old', ?, '', 'sent', 1, 1)", target);
      if (how === "without the columns") {
        store.sql.exec("DROP VIEW group_answers; DROP INDEX said_parent; ALTER TABLE said DROP COLUMN in_reply_to; ALTER TABLE said DROP COLUMN target; ALTER TABLE said DROP COLUMN restricted; DELETE FROM meta WHERE key = 'legacy_delivery_through'");
        store.sql.exec("INSERT INTO said (outbox_id, session_id, text, sent_at) VALUES (1, 's', 'old words', 1)");
      } else {
        store.sql.exec("INSERT INTO said (outbox_id, session_id, text, sent_at, target, in_reply_to, restricted) VALUES (1, 's', 'old words', 1, ?, 'feishu:message:om_root', 0)", target);
        // (As the earlier form left it: the three columns, the view made without one of them, and no mark of what came before.)
        if (how === "with a view made without one of them") store.sql.exec("DROP VIEW group_answers; CREATE VIEW group_answers AS SELECT a.outbox_id, a.run_id, a.session_id, a.sent_at, a.text FROM said a");
        // (Either sign alone is enough. And a column that was made and never filled is filled.)
        if (how === "with the mark of earlier deliveries missing") store.sql.exec("DELETE FROM meta WHERE key = 'legacy_delivery_through'; UPDATE said SET target = NULL, in_reply_to = NULL");
      }
      // The view read as the code reads it fails on such a database, before the step.
      const read = () => store.rows<{ restricted: number | null; text: string }>("SELECT s.restricted, s.text, s.target, s.in_reply_to FROM group_answers s WHERE s.session_id = 's'");
      if (how === "with a view made without one of them") expect(read).toThrow(/no such column/);
      store.sql.exec("UPDATE meta SET value = '48' WHERE key = 'schema_version'");
      migrate(state.storage);
      expect(store.meta("schema_version")).toBe(String(MIGRATIONS.length));
      // What such a database kept of whether words may be given again is taken as not known; one that is whole keeps it.
      expect(read()).toEqual([how !== "as it should be" ? expect.objectContaining({ restricted: null, target, in_reply_to: "feishu:message:om_root", text: expect.stringContaining("An answer was delivered here") }) : { restricted: 0, text: "old words", target, in_reply_to: "feishu:message:om_root" }]);
      // (And the mark of what was delivered before stands at everything queued so far.)
      expect(store.meta("legacy_delivery_through")).toBe(how === "as it should be" ? "0" : "1");
      // Run again, it changes nothing.
      store.sql.exec("UPDATE meta SET value = '48' WHERE key = 'schema_version'");
      migrate(state.storage);
      expect(read()).toHaveLength(1);
    });
  });

  it("bring a database that ran an earlier form of step 52 (without guessed_at) up to date (#172)", async () => {
    await within((store, state) => {
      store.sql.exec("ALTER TABLE side_chat_members DROP COLUMN guessed_at");
      store.setMeta("schema_version", "52");
      migrate(state.storage);
      expect(store.rows("SELECT name FROM pragma_table_info('side_chat_members')").map((each: any) => each.name)).toContain("guessed_at");
      expect(store.meta("schema_version")).toBe(String(MIGRATIONS.length));
    });
  });

  it("bring a database at step 57 (a timer's delegation, #229) up to 58 (updates of watched repositories), keeping what it had", async () => {
    const stub = env.BRAIN.getByName("t:chat:upgrade-58");
    await runInDurableObject(stub, async (_instance, state) => {
      const store = new BrainStore(state);
      store.sql.exec("DROP TABLE watch_events; DROP TABLE watch_told; DROP TABLE watch_roots; DROP TABLE watch_budget; DROP TABLE watch_update_pending; DROP TABLE watch_counts");
      store.sql.exec("INSERT INTO watch_out (idem, kind, item, dest) VALUES ('watch:oc:1:issue:9', 'one', '{}', '{}')");
      store.setMeta("schema_version", "57");
      migrate(state.storage);
      expect(store.meta("schema_version")).toBe(String(MIGRATIONS.length));
      expect(store.rows("SELECT * FROM watch_events")).toEqual([]);
      expect(store.rows("SELECT idem FROM watch_out")).toEqual([{ idem: "watch:oc:1:issue:9" }]);
      expect(store.rows("SELECT name FROM pragma_table_info('timers') WHERE name = 'delegation'")).toEqual([{ name: "delegation" }]);
    });
  });

  it("starts existing GitHub jobs with no throttles and preserves their count when step 74 is replayed", async () => {
    await within((store, state) => {
      store.sql.exec("ALTER TABLE github_operation_jobs DROP COLUMN throttle_count");
      store.sql.exec("INSERT INTO github_operation_jobs(id, due) VALUES ('waiting', 1)");
      const count = () => store.rows("SELECT throttle_count FROM github_operation_jobs WHERE id = 'waiting'");
      store.setMeta("schema_version", "73");
      migrate(state.storage);
      expect(count()).toEqual([{ throttle_count: 0 }]);
      store.sql.exec("UPDATE github_operation_jobs SET throttle_count = 3 WHERE id = 'waiting'");
      store.setMeta("schema_version", "73");
      migrate(state.storage);
      expect(count()).toEqual([{ throttle_count: 3 }]);
    });
  });

  it("are only ever added at the end: a database that had the earlier ones gets the new one, and none again", async () => {
    // Where each of the latest sits, by number: a step put in before one that databases already ran is never run for them.
    const at = (table: string) => MIGRATIONS.findIndex((step) => step.includes(`CREATE TABLE IF NOT EXISTS ${table} `));
    expect([at("task_lends"), at("latest_states"), at("approvals_void")]).toEqual([41, 42, 43]);
    expect(MIGRATIONS).toHaveLength(75);
    expect(MIGRATIONS[74]).toContain('CREATE TABLE IF NOT EXISTS public_auth_cards');
    expect(MIGRATIONS[72]).toContain("CREATE TRIGGER IF NOT EXISTS clear_timer_status_notice");
    expect(MIGRATIONS[73]).toBe("SELECT 1;");
    expect(at("worker_reply_readings")).toBe(71);
    expect([at("timer_probes"), at("budget_controls")]).toEqual([69, 69]);
    expect(at("setup_disclosures")).toBe(68);
    expect(MIGRATIONS[67]).toContain("CREATE INDEX IF NOT EXISTS side_chat_by_written");
    expect(MIGRATIONS[66]).toContain("CREATE INDEX IF NOT EXISTS ci_signal_age");
    expect(MIGRATIONS[64]).toContain("CREATE TRIGGER IF NOT EXISTS withheld_one_shot_notice");
    expect([at("review_setup_waits"), at("setter_setup_kinds")]).toEqual([65, 65]);
    expect(at("setter_watches")).toBe(60);
    expect([at("ci_sites"), at("ci_cards"), at("ci_proposals")]).toEqual([61, 62, 63]);
    // (Step 59: what a reminder's run wrote before its items were kept, never sent (RFC #257 §24.5).)
    expect(MIGRATIONS[59]).toContain("UPDATE outbox SET status");
    // (A proposal the agent made, kept with the message that carries it: docs/design/writes-like-a-colleague.zh-CN.md.)
    expect(MIGRATIONS[58]).toContain("CREATE TABLE IF NOT EXISTS proposals ");
    expect(MIGRATIONS[56]).toContain("CREATE TABLE IF NOT EXISTS task_delegation ");
    expect(MIGRATIONS[57]).toContain("CREATE TABLE IF NOT EXISTS watch_events ");
    expect(MIGRATIONS[54]).toContain("CREATE TABLE IF NOT EXISTS watch_out ");
    expect(MIGRATIONS[55]).toContain("CREATE TABLE IF NOT EXISTS task_refusals ");
    expect(MIGRATIONS[53]).toContain("CREATE TABLE IF NOT EXISTS task_handed ");
    expect(MIGRATIONS[51]).toBe("SELECT 1;");
    expect(MIGRATIONS[50]).toContain("CREATE TABLE IF NOT EXISTS side_chat ");
    expect(MIGRATIONS[49]).toContain("CREATE TABLE IF NOT EXISTS task_run ");
    expect(MIGRATIONS[48]).toBe("SELECT 1;");
    expect(MIGRATIONS[47]).toContain("CREATE TABLE IF NOT EXISTS task_material ");
    expect(MIGRATIONS[46]).toContain("CREATE TABLE IF NOT EXISTS run_place ");
    expect(MIGRATIONS[44]).toContain("CREATE TABLE IF NOT EXISTS task_lends_shared ");
    // A database as the version before this one left it: brought up to date, it has the new table.
    await within((store, state) => {
      store.sql.exec("DROP VIEW group_answers; DROP INDEX said_parent; ALTER TABLE said DROP COLUMN in_reply_to; ALTER TABLE said DROP COLUMN target; ALTER TABLE said DROP COLUMN restricted");
      store.sql.exec("DROP TABLE approvals_void");
      const target = JSON.stringify({ connector: "feishu", address: { chat_id: "room", message_id: "om_root" } });
      store.sql.exec("INSERT INTO sessions (id, session_key, target, created_at, updated_at) VALUES ('s', 'chat', ?, 1, 1)", target);
      store.sql.exec("INSERT INTO said (outbox_id, session_id, text, sent_at) VALUES (1, 's', 'old words', 1), (2, 's', 'lost destination', 1)");
      store.sql.exec("INSERT INTO outbox (id, idem, target, text, status, next_at, created_at) VALUES (1, 'old', ?, '', 'sent', 1, 1), (3, 'waiting', ?, '', 'pending', 1, 1)", target, target);
      const legacyTopic = JSON.stringify({ connector: "feishu", address: { chat_id: "room", thread: "1", message_id: "om_topic" } });
      store.sql.exec("INSERT INTO sessions (id, session_key, target, created_at, updated_at) VALUES ('topic', 'thread:t1', ?, 1, 1)", legacyTopic);
      store.sql.exec("INSERT INTO said (outbox_id, session_id, text, sent_at) VALUES (4, 'topic', 'old topic words', 1)");
      store.sql.exec("INSERT INTO outbox (id, idem, target, text, status, next_at, created_at) VALUES (4, 'old_topic', ?, '', 'sent', 1, 1)", legacyTopic);
      store.setMeta("schema_version", "43");
      migrate(state.storage);
      expect(store.meta("schema_version")).toBe(String(MIGRATIONS.length));
      // What work was handed is kept from here on: work from before has nothing kept (and is gone on from as on nothing).
      expect(store.rows("SELECT task_id FROM task_handed")).toEqual([]);
      // What is heard where listening is on: a table of its own, empty in a database from before.
      expect(store.rows("SELECT * FROM side_chat")).toEqual([]);
      expect(store.rows("SELECT run_id FROM run_place UNION ALL SELECT task_id FROM task_where UNION ALL SELECT timer_id FROM timer_where")).toEqual([]);
      // What is attached to tasks is kept from here on: tasks from before have nothing kept, and are as they were.
      expect(store.rows("SELECT task_id FROM task_material")).toEqual([]);
      expect(store.meta("legacy_delivery_through")).toBe("4");
      store.sql.exec("UPDATE sessions SET target = json_set(target, '$.address.thread_id', 't1') WHERE id = 'topic'");
      store.sql.exec("DELETE FROM outbox");
      expect(store.rows("SELECT outbox_id, target, restricted, in_reply_to FROM said ORDER BY outbox_id")).toEqual([
        { outbox_id: 1, target, restricted: null, in_reply_to: "feishu:message:om_root" },
        { outbox_id: 2, target: null, restricted: null, in_reply_to: null },
        { outbox_id: 4, target: legacyTopic, restricted: null, in_reply_to: null },
      ]);
      expect(store.rows("SELECT outbox_id, text FROM group_answers")).toEqual([{ outbox_id: 1, text: expect.stringContaining("answer was delivered") }]);
      expect(store.rows("SELECT task_id FROM task_lends_shared")).toEqual([]);
      expect(store.rows("SELECT event_id FROM approvals_void")).toEqual([]);
      expect(store.rows("SELECT key FROM latest_states")).toEqual([]);
    });
  });
});

describe("the Brain's store", () => {
  it("reads rows with bound values, and an empty list when nothing matches", async () => {
    await within((store) => {
      store.sql.exec("INSERT INTO meta (key, value) VALUES ('a', '1'), ('b', '2')");
      expect(store.rows<{ key: string; value: string }>("SELECT key, value FROM meta WHERE key = ?", "b")).toEqual([{ key: "b", value: "2" }]);
      expect(store.rows("SELECT key FROM meta WHERE key = ?", "missing")).toEqual([]);
      expect(store.rows<{ n: number }>("SELECT COUNT(*) AS n FROM meta WHERE key IN (?, ?)", "a", "b")).toEqual([{ n: 2 }]);
    });
  });

  it("keeps one value per key, and has none for a key never set", async () => {
    await within((store) => {
      expect(store.meta("active_run")).toBeUndefined();
      store.setMeta("active_run", "r1");
      expect(store.meta("active_run")).toBe("r1");
      store.setMeta("active_run", "r2");
      expect(store.meta("active_run")).toBe("r2");
      expect(store.rows("SELECT key FROM meta WHERE key = 'active_run'")).toHaveLength(1);
    });
  });

  it("takes an event once per source and source id, and stores it as it was handed over", async () => {
    await within((store) => {
      const event = {
        source: "feishu",
        source_id: "om_1",
        kind: "message",
        session_key: "dm",
        principal: { kind: "human" as const, id: "ou_1", explicit: true },
        text: "hello",
        data: { message_id: "om_1", direct: true },
        reply_to: { connector: "feishu", address: { chat_id: "oc_1" } },
      };
      expect(store.insertEvent(event)).toBe(true);
      // The same event again, however it differs otherwise, is the one already held.
      expect(store.insertEvent({ ...event, text: "hello again" })).toBe(false);
      const [row] = store.rows<Record<string, unknown>>("SELECT * FROM inbox");
      expect(row).toMatchObject({ source: "feishu", source_id: "om_1", kind: "message", session_key: "dm", text: "hello", status: "pending" });
      expect(JSON.parse(row.principal as string)).toEqual(event.principal);
      expect(JSON.parse(row.data as string)).toEqual(event.data);
      expect(JSON.parse(row.reply_to as string)).toEqual(event.reply_to);
      expect(typeof row.received_at).toBe("number");
      // The same id from another source is another event.
      expect(store.insertEvent({ ...event, source: "github" })).toBe(true);
      expect(store.rows("SELECT id FROM inbox")).toHaveLength(2);
    });
  });

  it("keeps waiting only the latest of the events that say how one thing stands, and nothing of one that only ends them", async () => {
    await within((store) => {
      const pushed = (id: string, key: string, at: number, more: Record<string, unknown> = {}) => store.insertEvent({ source: "github", source_id: id, kind: "github.pull_request", session_key: "pr:7", principal: { kind: "human", id: "github:1", explicit: false }, text: id, data: { number: 7 }, supersedes: { key, at }, ...more });
      const how = () => Object.fromEntries(store.rows<{ source_id: string; status: string }>("SELECT source_id, status FROM inbox ORDER BY id").map((row) => [row.source_id, row.status]));
      // What a person wrote there, and something else that happened, are never touched by any of it.
      store.insertEvent({ source: "github", source_id: "comment:1", kind: "message", session_key: "pr:7", principal: { kind: "human", id: "github:1", explicit: true }, text: "please look" });
      store.insertEvent({ source: "github", source_id: "ci:1", kind: "github.ci_failed", session_key: "pr:7", principal: { kind: "automation", id: "ci", explicit: false } });
      expect(pushed("a", "pr:99", 100)).toBe(true);
      expect(pushed("b", "pr:99", 200)).toBe(true);
      // Another pull request's are its own.
      expect(pushed("other", "pr:55", 150)).toBe(true);
      expect(how()).toEqual({ "comment:1": "pending", "ci:1": "pending", a: "dropped", b: "pending", other: "pending" });
      // What it was superseded under is kept with it.
      expect(JSON.parse(store.rows<{ data: string }>("SELECT data FROM inbox WHERE source_id = 'b'")[0].data)).toEqual({ number: 7, supersedes: { key: "pr:99", at: 200 } });
      // The same one again is the one held: it supersedes nothing a second time.
      expect(pushed("a", "pr:99", 999)).toBe(false);
      expect(how().b).toBe("pending");
      // One that has been taken up is left alone, whatever comes after.
      store.sql.exec("UPDATE inbox SET status = 'claimed' WHERE source_id = 'b'");
      expect(pushed("c", "pr:99", 300)).toBe(true);
      expect(how()).toMatchObject({ b: "claimed", c: "pending" });
      // One that arrives after a later one was superseded before it came: kept, and not waiting.
      expect(pushed("old", "pr:99", 250)).toBe(true);
      expect(how()).toMatchObject({ old: "dropped", c: "pending" });
      // At the very same moment, the one that arrives later stands.
      expect(pushed("d", "pr:99", 300)).toBe(true);
      expect(how()).toMatchObject({ c: "dropped", d: "pending" });
      // One that only ends the others: they wait no longer, and neither does it. It is kept, so that it is not taken in twice.
      expect(pushed("closed", "pr:99", 400, { supersedes: { key: "pr:99", at: 400, void: true } })).toBe(true);
      expect(how()).toMatchObject({ d: "dropped", closed: "dropped", b: "claimed", other: "pending", "comment:1": "pending", "ci:1": "pending" });
      expect(pushed("closed", "pr:99", 400, { supersedes: { key: "pr:99", at: 400, void: true } })).toBe(false);
      // A push from before it was closed, arriving after: not waited on. Opened again later: that waits.
      expect(pushed("stale", "pr:99", 350)).toBe(true);
      expect(pushed("reopened", "pr:99", 500)).toBe(true);
      expect(how()).toMatchObject({ stale: "dropped", reopened: "pending" });
      // And an old word that it was closed, arriving after it was opened again, ends nothing.
      expect(pushed("closed-late", "pr:99", 450, { supersedes: { key: "pr:99", at: 450, void: true } })).toBe(true);
      expect(how()).toMatchObject({ "closed-late": "dropped", reopened: "pending" });
      // At the very same moment as one that only ends the others, that one stands, whichever of the two arrives first.
      expect(pushed("closed-2", "pr:99", 600, { supersedes: { key: "pr:99", at: 600, void: true } })).toBe(true);
      expect(pushed("same-moment-after", "pr:99", 600)).toBe(true);
      expect(how()).toMatchObject({ reopened: "dropped", "same-moment-after": "dropped" });
      expect(pushed("first", "pr:77", 600)).toBe(true);
      expect(pushed("then-closed", "pr:77", 600, { supersedes: { key: "pr:77", at: 600, void: true } })).toBe(true);
      expect(how()).toMatchObject({ first: "dropped", "then-closed": "dropped" });
      // Which state was the latest is kept apart from the events: it is still known when their words are gone.
      store.sql.exec("UPDATE inbox SET text = NULL, data = NULL");
      expect(pushed("long-after", "pr:99", 550)).toBe(true);
      expect(how()["long-after"]).toBe("dropped");
      expect(pushed("again-open", "pr:99", 700)).toBe(true);
      expect(how()["again-open"]).toBe("pending");
      expect(store.rows("SELECT key, at, void FROM latest_states WHERE source = 'github' ORDER BY key")).toEqual([{ key: "pr:55", at: 150, void: 0 }, { key: "pr:77", at: 600, void: 1 }, { key: "pr:99", at: 700, void: 0 }]);
      // Nothing an event happens to carry in its own data puts it under a key: only what was said of it as it was handed over.
      store.insertEvent({ source: "github", source_id: "comment:2", kind: "message", session_key: "pr:7", principal: { kind: "human", id: "github:1", explicit: true }, text: "look", data: { supersedes: { key: "pr:99", at: 1 }, number: 7 } });
      expect(JSON.parse(store.rows<{ data: string }>("SELECT data FROM inbox WHERE source_id = 'comment:2'")[0].data)).toEqual({ number: 7 });
      expect(pushed("closed-3", "pr:99", 800, { supersedes: { key: "pr:99", at: 800, void: true } })).toBe(true);
      expect(how()).toMatchObject({ "comment:2": "pending", "again-open": "dropped" });
      // The same key from another source is something else.
      expect(store.insertEvent({ source: "elsewhere", source_id: "x", kind: "note", session_key: "pr:7", principal: { kind: "automation", id: "x", explicit: false }, supersedes: { key: "pr:99", at: 900 } })).toBe(true);
      expect(how()).toMatchObject({ x: "pending" });
    });
  });

  it("stores what an event does not have as nothing, not as text", async () => {
    await within((store) => {
      store.insertEvent({ source: "timer", source_id: "t1", kind: "timer.fired", session_key: "dm", principal: { kind: "timer", id: "t1", explicit: false } });
      expect(store.rows("SELECT text, data, reply_to FROM inbox")).toEqual([{ text: null, data: null, reply_to: null }]);
    });
  });

  it("records who did what, with the detail as data", async () => {
    await within((store) => {
      const before = Date.now();
      store.audit("ou_1", "tool.used", { tool: "read", call: "c1" });
      const [row] = store.rows<{ at: number; actor: string; action: string; detail: string }>("SELECT at, actor, action, detail FROM audit");
      expect(row).toMatchObject({ actor: "ou_1", action: "tool.used" });
      expect(JSON.parse(row.detail)).toEqual({ tool: "read", call: "c1" });
      expect(row.at).toBeGreaterThanOrEqual(before);
    });
  });

  it("knows which scope it belongs to from the name the Brain is addressed by", async () => {
    await within((store) => {
      expect(store.scopeName()).toBe("acme:user:ou_store");
      expect(store.scope()).toEqual({ tenant: "acme", kind: "user", id: "ou_store" });
    }, "acme:user:ou_store");
  });

  it("logs one line of JSON that names the event and the scope", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: string) => void lines.push(line));
    await within((store) => store.log("run_abandoned", { run: "r1" }), "acme:user:ou_log");
    expect(lines.map((line) => JSON.parse(line))).toContainEqual({ event: "run_abandoned", scope: "acme:user:ou_log", run: "r1" });
  });

  it("commits everything a transaction did, and hands back what it returned", async () => {
    await within((store) => {
      const result = store.transaction(() => {
        store.setMeta("a", "1");
        store.audit("(system)", "x", {});
        return 7;
      });
      expect(result).toBe(7);
      expect(store.meta("a")).toBe("1");
      expect(store.rows("SELECT 1 FROM audit")).toHaveLength(1);
    });
  });

  it("undoes everything a transaction did when it throws, across tables", async () => {
    await within((store) => {
      store.setMeta("a", "before");
      expect(() =>
        store.transaction(() => {
          store.setMeta("a", "after");
          store.audit("(system)", "x", {});
          store.insertEvent({ source: "s", source_id: "1", kind: "message", session_key: "dm", principal: { kind: "human", id: "p", explicit: true } });
          throw new Error("stop");
        }),
      ).toThrow("stop");
      expect(store.meta("a")).toBe("before");
      expect(store.rows("SELECT 1 FROM audit")).toEqual([]);
      expect(store.rows("SELECT 1 FROM inbox")).toEqual([]);
    });
  });

  it("is the same database for every part built on the same storage", async () => {
    await within((store, state) => {
      const other = new BrainStore(state);
      store.setMeta("shared", "yes");
      expect(other.meta("shared")).toBe("yes");
      // One part's writes inside another's transaction are undone with it.
      expect(() =>
        store.transaction(() => {
          other.setMeta("shared", "no");
          throw new Error("stop");
        }),
      ).toThrow("stop");
      expect(other.meta("shared")).toBe("yes");
    });
  });
});
