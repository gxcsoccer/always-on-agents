import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import { DeliveryDeferred, DeliveryGone, DeliveryRejected, DeliveryVoid, type OutboundMessage, type Receipt } from "../src/connectors";
import type { Target } from "../src/events";
import { Outbox, type OutboxHost } from "../src/brain/outbox";
import type { Continuation } from "../src/brain/requests";
import { BrainStore } from "../src/brain/store";

/**
 * The outbox by itself, on a real Brain's storage: messages are kept, delivered in order and
 * ended in one of a few ways. What hands a message to a channel, and the part that knows about
 * requests that wait, are stand-ins. No model, no connector, no run, no alarm.
 */
const SESSION = "s1";
/** A channel that drops a repeat for an hour, and one that makes no such promise. */
const TARGET = JSON.stringify({ connector: "feishu", address: { chat_id: "oc_1" } });
const PLAIN = JSON.stringify({ connector: "plain", address: { to: "x" } });
const RECEIPT: Receipt = { subject: "feishu:message:om_out", holder: "bot" };

let scopes = 0;
function within<T>(use: (bench: ReturnType<typeof bench>) => T | Promise<T>, kind = "user"): Promise<T> {
  return runInDurableObject(env.BRAIN.getByName(`acme:${kind}:outbox-${++scopes}`), (_instance: unknown, state: DurableObjectState) => use(bench(state)));
}

function bench(state: DurableObjectState, recording?: string) {
  const store = new BrainStore(state, recording);
  const delivered: { target: Target; message: OutboundMessage }[] = [];
  /** What the requests part was told about a way in: which message, and whether it reached the person. */
  const shown: [string, string][] = [];
  const stamped: string[] = [];
  const ended: { id: string; status: string; why: string }[] = [];
  const closed: string[] = [];
  /** Questions whose cards were given up on, and how certainly not delivered. */
  const undelivered: [string, string][] = [];
  const outside = new Set<string>();
  /** What the channel does with a message, by its key: the default is to take it. */
  const channel: Record<string, (message: OutboundMessage) => Promise<Receipt | void> | Receipt | void> = {};
  /** What the requests part says of a message before each attempt, by its key. */
  const gates: Record<string, "send" | "hold" | "wait" | "void" | "unasked"> = {};
  const settings = { sessionKey: 'private:feishu:[["app_id","cli_1"]]', reads: {} as Record<string, unknown[]>, acted: [] as string[] };
  const host: OutboxHost = {
    publicAuthorizationEnabled: () => false,
    deliver: async (target, message) => {
      delivered.push({ target, message });
      return (channel[message.idem] ?? (() => RECEIPT))(message);
    },
    sawOutside: (runId) => outside.has(runId),
    showClosed: (ask) => void closed.push(ask),
    actedFor: (runId) => (settings.acted.includes(runId) ? "ou_1" : undefined),
    // How each question's card that has left the queue undelivered is kept, as the hook finds it (once each).
    questionsEnded: () => {
      for (const each of store.rows<{ idem: string; uncertain: number }>("SELECT idem, uncertain FROM outbox WHERE ask IS NOT NULL AND status IN ('void', 'dead', 'unverified') ORDER BY id")) {
        if (!undelivered.some(([idem]) => idem === each.idem)) undelivered.push([each.idem, each.uncertain ? "perhaps" : "certainly"]);
      }
    },
    requests: {
      stampGuards: (runId) => void stamped.push(runId),
      gate: async (row) => gates[row.idem as string] ?? "send",
      endRequest: (id, status, why) => void ended.push({ id, status, why }),
      sessionKeyOf: () => settings.sessionKey,
      readsOf: (runId) => settings.reads[runId] ?? [],
      shown: (row, how) => void shown.push([row.idem as string, how]),
    },
  };
  const outbox = new Outbox(store, host);
  store.sql.exec("INSERT INTO sessions (id, session_key, target, created_at, updated_at) VALUES (?, 'dm', ?, 1, 1)", SESSION, TARGET);

  const run = (id: string, session = SESSION) => void store.sql.exec("INSERT INTO runs (id, session_id, status, started_at) VALUES (?, ?, 'running', ?)", id, session, Date.now());
  /** A row as it is kept. */
  const row = (idem: string) => store.rows<Record<string, any>>("SELECT * FROM outbox WHERE idem = ?", idem)[0];
  /** Changes a kept row directly: what an earlier wake-up, or another part, left on it. */
  const set = (idem: string, fields: Record<string, unknown>) => {
    for (const [name, value] of Object.entries(fields)) store.sql.exec(`UPDATE outbox SET ${name} = ? WHERE idem = ?`, value, idem);
  };
  const sent = () => delivered.map((each) => each.message.idem);
  const said = (text: string) => void store.sql.exec("INSERT INTO inbox (source, source_id, kind, session_key, principal, text, status, received_at) VALUES ('feishu', ?, 'message', 'dm', '{}', ?, 'done', 1)", `om_${text}`, text);
  /** What was recorded as said to the person, in order. */
  const kept = () => store.rows<Record<string, any>>("SELECT outbox_id, run_id, session_id, text, sent_at, receipt_subject, reads, person FROM said ORDER BY outbox_id").map(({ sent_at, ...rest }) => ({ ...rest, reads: JSON.parse(rest.reads) }));
  return { store, host, outbox, delivered, shown, stamped, ended, closed, undelivered, outside, channel, gates, settings, run, row, set, sent, said, kept };
}

const fails = (err: Error) => () => {
  throw err;
};

describe("the outbox, by itself", () => {
  it.each(["deliver", "withdraw", "hold"])("checks the queued GitHub message immediately before posting: %s", async mode => {
    await within(async ({ outbox, channel, row, gates }) => {
      outbox.enqueue("comment", SESSION, null, "reply", undefined, undefined, {
        target: JSON.stringify({ connector: "github", address: { repo: "acme/demo", number: "7" } }),
      });
      let writes = 0;
      channel.comment = async message => {
        expect(row("comment").started).toBe(0);
        if (mode === "withdraw") gates.comment = "void";
        if (mode === "hold") gates.comment = "wait";
        await message.claimGithubDelivery!();
        expect(row("comment").started).toBe(1);
        writes++;
        return { subject: "github:comment:42", holder: "bot" };
      };
      await Promise.all([outbox.flush(), outbox.flush()]);
      expect(writes).toBe(mode === "deliver" ? 1 : 0);
      expect(row("comment").status).toBe(mode === "deliver" ? "sent" : mode === "withdraw" ? "void" : "pending");
      if (mode === "deliver") expect(JSON.parse(row("comment").receipt).subject).toBe("github:comment:42");
    });
  });

  it.each([["a".repeat(64), true], ["0".repeat(64), false], ["a".repeat(63), false]] as const)("checks the stored review commit at the GitHub claim: %s", async (commit, valid) => {
    await within(async ({ outbox, channel, row }) => {
      outbox.enqueue("review", SESSION, null, "review", undefined, { summary: "review", commit, comments: [] },
        { target: JSON.stringify({ connector: "github", address: { repo: "acme/demo", number: "7" } }) });
      let writes = 0;
      channel.review = async message => {
        await message.claimGithubDelivery!();
        writes++;
        return { subject: "github:review:42", holder: "bot" };
      };
      await outbox.flush();
      expect(writes).toBe(valid ? 1 : 0);
      expect(row("review").status).toBe(valid ? "sent" : "void");
    });
  });

  describe("keeping a message", () => {
    it("addresses it to where the conversation is answered, once per key", async () => {
      await within(({ outbox, row, store }) => {
        expect(outbox.enqueue("m1", SESSION, null, "hello")).toEqual({ ok: true });
        outbox.enqueue("m1", SESSION, null, "hello again");
        expect(store.rows("SELECT 1 FROM outbox")).toHaveLength(1);
        expect(row("m1")).toMatchObject({ target: TARGET, text: "hello", status: "pending", run_id: null, attempts: 0, private: 0, ask: null, review: null, continuation: null, interaction: null });
        expect(row("m1").next_at).toBeLessThanOrEqual(Date.now());
      });
    });

    it("sends a waiting request's answer where the request came from, then where it is told, then the conversation, then the scope's default", async () => {
      await within(({ outbox, row, store }) => {
        const continuation = { id: "r1", target: PLAIN } as Continuation;
        outbox.enqueue("a", SESSION, null, "t", undefined, undefined, { continuation, interaction: "int:r1", target: "elsewhere" });
        expect(row("a")).toMatchObject({ target: PLAIN, continuation: "r1", interaction: "int:r1" });
        outbox.enqueue("b", SESSION, null, "t", undefined, undefined, { target: PLAIN });
        expect(row("b").target).toBe(PLAIN);
        store.sql.exec("INSERT INTO sessions (id, session_key, target, created_at, updated_at) VALUES ('s2', 'ci', NULL, 1, 1)");
        expect(() => outbox.enqueue("c", "s2", null, "t")).toThrow("there is nowhere to send a message in this conversation");
        store.setMeta("default_target", PLAIN);
        outbox.enqueue("c", "s2", null, "t");
        expect(row("c").target).toBe(PLAIN);
      });
    });

    it("settles whom a message reminds once where it goes is known, keeps that with it, and reminds nobody where the scope's last known place stands in", async () => {
      await within(({ outbox, store }) => {
        const asked: string[] = [];
        const mention = (target: string) => (asked.push(target), ["ou_1", "ou_2"]);
        outbox.enqueue("m1", SESSION, null, "done", undefined, undefined, { authored: true, mention });
        expect(asked).toEqual([TARGET]);
        expect(store.rows("SELECT idem, mention FROM outbox_reminds")).toEqual([{ idem: "m1", mention: JSON.stringify(["ou_1", "ou_2"]) }]);
        // The same message kept again is the one already kept: nobody is asked for a second time.
        outbox.enqueue("m1", SESSION, null, "done", undefined, undefined, { authored: true, mention });
        expect(asked).toHaveLength(1);
        // Nobody to remind: nothing is kept beside it.
        outbox.enqueue("m2", SESSION, null, "done", undefined, undefined, { authored: true, mention: () => [] });
        expect(store.rows("SELECT 1 FROM outbox_reminds WHERE idem = 'm2'")).toEqual([]);
        // A conversation with no place of its own, sent to the scope's last known one: that is not known to be this conversation's.
        store.sql.exec("INSERT INTO sessions (id, session_key, target, created_at, updated_at) VALUES ('s2', 'ci', NULL, 1, 1)");
        store.setMeta("default_target", PLAIN);
        outbox.enqueue("m3", "s2", null, "done", undefined, undefined, { authored: true, mention });
        expect(asked).toHaveLength(1);
        expect(store.rows("SELECT 1 FROM outbox_reminds WHERE idem = 'm3'")).toEqual([]);
      });
    });

    it("sends a message with the same people to remind at every attempt", async () => {
      await within(async ({ outbox, delivered, channel, store }) => {
        outbox.enqueue("m1", SESSION, null, "done", undefined, undefined, { authored: true, mention: () => ["ou_1", "ou_2"] });
        // The first attempt fails; the next is the same message, to the same people.
        let attempts = 0;
        channel.m1 = () => {
          if (++attempts === 1) throw new Error("not this time");
        };
        await outbox.flush();
        store.sql.exec("UPDATE outbox SET next_at = 0 WHERE idem = 'm1'");
        await outbox.flush();
        expect(delivered.map((each) => each.message.mention)).toEqual([["ou_1", "ou_2"], ["ou_1", "ou_2"]]);
        // With the names the one who asked wrote for them, where there are any: kept with it, the same at every attempt.
        outbox.enqueue("m4", SESSION, null, "@Carol done", undefined, undefined, { authored: true, mention: () => ["ou_1", "ou_2"], names: () => ({ ou_2: "@Carol" }) });
        await outbox.flush();
        expect(delivered.at(-1)!.message).toMatchObject({ mention: ["ou_1", "ou_2"], mention_names: { ou_2: "@Carol" } });
        expect(delivered.filter((each) => each.message.idem === "m1").every((each) => each.message.mention_names === undefined)).toBe(true);
        // One that reminds nobody says nothing of it.
        outbox.enqueue("m2", SESSION, null, "plain");
        await outbox.flush();
        expect(delivered.at(-1)!.message.mention).toBeUndefined();
      });
    });

    it("keeps an approval question and a review as data beside the words", async () => {
      await within(({ outbox, row }) => {
        const ask = { code: "A1" } as never;
        const review = { summary: "fine", comments: [] } as never;
        outbox.enqueue("q", SESSION, null, "may I?", ask);
        outbox.enqueue("r", SESSION, null, "review", undefined, review);
        expect(JSON.parse(row("q").ask)).toEqual({ code: "A1" });
        expect(JSON.parse(row("r").review)).toEqual({ summary: "fine", comments: [] });
      });
    });

    it("marks a message private when its run has read outside text, and has the run's guards stamped on it", async () => {
      await within(({ outbox, row, outside, stamped }) => {
        outside.add("run_out");
        outbox.enqueue("m1", SESSION, "run_out", "from outside");
        outbox.enqueue("m2", SESSION, "run_in", "from inside");
        outbox.enqueue("m3", SESSION, null, "from the system");
        expect([row("m1").private, row("m2").private, row("m3").private]).toEqual([1, 0, 0]);
        // Asked for every message a run writes, and for none that no run wrote.
        expect(stamped).toEqual(["run_out", "run_in"]);
      });
    });
  });

  describe("the system's own notices", () => {
    it("are said in the language the person last wrote in here", async () => {
      await within(({ outbox, said }) => {
        const english = outbox.notice("notAnswered", SESSION);
        expect(english).toMatch(/^I could not finish/);
        said("帮我看一下");
        const chinese = outbox.notice("notAnswered", SESSION);
        expect(chinese).toMatch(/[一-鿿]/);
        said("thanks");
        expect(outbox.notice("notAnswered", SESSION)).toBe(english);
        expect(outbox.notice("which", SESSION)).not.toBe(english);
      });
    });

    it("never fail the caller for having nowhere to go", async () => {
      await within(({ outbox, store, row }) => {
        store.sql.exec("INSERT INTO sessions (id, session_key, target, created_at, updated_at) VALUES ('s2', 'ci', NULL, 1, 1)");
        expect(() => outbox.notify("n1", "s2", null, "nobody hears this")).not.toThrow();
        expect(row("n1")).toBeUndefined();
        outbox.notify("n2", SESSION, null, "someone does", { id: "r1", target: PLAIN } as Continuation);
        expect(row("n2")).toMatchObject({ text: "someone does", target: PLAIN, continuation: "r1" });
      });
    });
  });

  describe("delivering", () => {
    it("hands messages over in the order they were written, and records each as sent with its receipt", async () => {
      await within(async ({ outbox, row, delivered, sent }) => {
        outbox.enqueue("m1", SESSION, null, "one");
        outbox.enqueue("m2", SESSION, null, "two");
        const before = Date.now();
        await outbox.flush();
        expect(sent()).toEqual(["m1", "m2"]);
        expect(delivered[0]).toMatchObject({ target: JSON.parse(TARGET), message: { id: row("m1").id, idem: "m1", text: "one", created_at: row("m1").created_at } });
        expect(delivered[0].message).not.toHaveProperty("ask");
        expect(row("m1")).toMatchObject({ status: "sent", error: null, started: 1 });
        expect(JSON.parse(row("m1").receipt)).toEqual(RECEIPT);
        expect(row("m1").sent_at).toBeGreaterThanOrEqual(before);
        // Nothing is left to do: a second pass sends nothing again.
        await outbox.flush();
        expect(sent()).toEqual(["m1", "m2"]);
      });
    });

    it("says of a question's card given up on whether it was certainly not delivered or perhaps was (review of e2db1fa, 1)", async () => {
      await within(async ({ outbox, channel, undelivered }) => {
        outbox.enqueue("q1", SESSION, null, "may I?", { code: "A1" } as never);
        channel.q1 = fails(new DeliveryGone("the chat is gone"));
        await outbox.flush();
        expect(undelivered).toEqual([["q1", "certainly"]]);
      });
    });

    it("says the same of a question's card that ends before it is sent: its right lapsed (a), or its owner could not be asked in the end (b) (review of 297277e)", async () => {
      // (a) The right it was tied to (a group's link, say) is gone before it is sent: it is certainly not delivered.
      await within(async ({ outbox, gates, undelivered, row, sent }) => {
        outbox.enqueue("q1", SESSION, null, "may I?", { code: "A1" } as never);
        gates.q1 = "void";
        await outbox.flush();
        expect(row("q1")).toMatchObject({ status: "void", started: 0, uncertain: 0 });
        expect(sent()).toEqual([]);
        expect(undelivered).toEqual([["q1", "certainly"]]);
      });
      // (b) Whether it may go out could never be found out (a check that keeps timing out): the same, once the re-checks run out.
      await within(async ({ outbox, gates, undelivered, row, set }) => {
        outbox.enqueue("q1", SESSION, null, "may I?", { code: "A1" } as never);
        gates.q1 = "unasked";
        await outbox.flush();
        expect(undelivered).toEqual([]);
        set("q1", { unasked: 8, next_at: 0 });
        await outbox.flush();
        expect(row("q1")).toMatchObject({ status: "void", started: 0 });
        expect(undelivered).toEqual([["q1", "certainly"]]);
      });
    });

    it("says of a question's card that ends after an attempt that may have reached the person only that it perhaps was not delivered (review of 297277e)", async () => {
      await within(async ({ outbox, gates, undelivered, set }) => {
        outbox.enqueue("q1", SESSION, null, "may I?", { code: "A1" } as never);
        // An attempt was begun and never heard of (the process stopped in between, say); then its right lapses.
        set("q1", { started: 1, uncertain: 1 });
        gates.q1 = "void";
        await outbox.flush();
        expect(undelivered).toEqual([["q1", "perhaps"]]);
      });
      await within(async ({ outbox, channel, undelivered, row, set }) => {
        outbox.enqueue("q1", SESSION, null, "may I?", { code: "A1" } as never);
        // Sent, and nothing heard back, till it is given up: perhaps it arrived.
        channel.q1 = fails(new Error("socket hang up"));
        for (let i = 0; i < 20 && row("q1").status === "pending"; i++) {
          set("q1", { next_at: 0 });
          await outbox.flush();
        }
        expect(row("q1").status).not.toBe("pending");
        expect(undelivered).toEqual([["q1", "perhaps"]]);
      });
    });

    it("passes on the question, the review and the interaction a message carries", async () => {
      await within(async ({ outbox, delivered }) => {
        outbox.enqueue("q", SESSION, null, "may I?", { code: "A1" } as never);
        outbox.enqueue("r", SESSION, null, "review", undefined, { summary: "fine", comments: [] } as never);
        outbox.enqueue("i", SESSION, null, "authorise", undefined, undefined, { interaction: "int:1" });
        await outbox.flush();
        expect(delivered.map((each) => each.message)).toMatchObject([{ ask: { code: "A1" } }, { review: { summary: "fine" } }, { interaction: "int:1" }]);
      });
    });

    it("tells the requests part how a way in fared: that it reached the person, or that it was given up", async () => {
      await within(async ({ outbox, channel, set, shown, row }) => {
        outbox.enqueue("plain", SESSION, null, "hello");
        outbox.enqueue("i1", SESSION, null, "authorise", undefined, undefined, { interaction: "int:1" });
        outbox.enqueue("i2", SESSION, null, "authorise", undefined, undefined, { interaction: "int:2" });
        outbox.enqueue("i3", SESSION, null, "authorise", undefined, undefined, { interaction: "int:3" });
        outbox.enqueue("after", SESSION, null, "next in line");
        // A way in is not kept at the head of the queue: refused once, it is given up (it did not
        // get there); with no answer, it is tried briefly and then given up (there is no telling).
        channel.i2 = fails(new DeliveryRejected("no"));
        channel.i3 = fails(new Error("timeout"));
        await outbox.flush();
        expect(row("i2")).toMatchObject({ status: "dead", attempts: 1 });
        for (let tries = 0; tries < 3; tries++) {
          set("i3", { next_at: 0 });
          await outbox.flush();
        }
        expect(row("i3")).toMatchObject({ status: "unverified", attempts: 3 });
        expect(row("after").status).toBe("sent");
        expect(shown).toEqual([["i1", "reached"], ["i2", "failed"], ["i3", "unknown"]]);
        // Told to come back later is not a refusal: it goes when it may.
        let asked = 0;
        channel.i4 = () => {
          if (asked++ === 0) throw new DeliveryDeferred("limited", Date.now() + 1);
          return { subject: "s:i4", holder: "" };
        };
        outbox.enqueue("i4", SESSION, null, "authorise", undefined, undefined, { interaction: "int:4" });
        await outbox.flush();
        expect(row("i4")).toMatchObject({ status: "pending", attempts: 1 });
        set("i4", { next_at: 0 });
        await outbox.flush();
        expect(row("i4").status).toBe("sent");
        expect(shown.at(-1)).toEqual(["i4", "reached"]);
      });
    });

    it("does not keep the queue waiting behind a way in that is backing off once nobody waits on it", async () => {
      await within(async ({ outbox, row, set, gates }) => {
        outbox.enqueue("i", SESSION, null, "authorise", undefined, undefined, { interaction: "int:1" });
        outbox.enqueue("after", SESSION, null, "next in line");
        // Said of it (that it went, or did not): kept behind it.
        outbox.enqueue(`invited:${JSON.stringify(["int:1", "r1"])}`, SESSION, null, "it was sent to you");
        // Told to come back in ten minutes; while someone still waits on it, that is kept, and it steps aside meanwhile:
        // what has nothing to do with it goes out; what is said of it waits behind it.
        set("i", { started: 1, attempts: 1, next_at: Date.now() + 600_000 });
        await outbox.flush();
        expect(row("i").status).toBe("pending");
        expect(row("after").status).toBe("sent");
        expect(row(`invited:${JSON.stringify(["int:1", "r1"])}`).status).toBe("pending");
        // The last one waiting on it has gone: it is set aside for good.
        gates.i = "void";
        await outbox.flush();
        expect(row("i").status).toBe("void");
      });
    });

    describe("to an address that takes a message at most once", () => {
      // Feishu says so of an address that names the one person who may see what is sent there.
      const ONCE = JSON.stringify({ connector: "feishu", address: { app_id: "cli_1", chat_id: "oc_1", visible_to: "ou_1" } });

      it("is not tried again after an attempt whose outcome is not known, and is recorded as that", async () => {
        await within(async ({ outbox, row, channel, delivered, shown }) => {
          outbox.enqueue("i", SESSION, null, "authorise", undefined, undefined, { interaction: "int:1", target: ONCE });
          outbox.enqueue("after", SESSION, null, "next in line");
          channel.i = fails(new Error("connection lost"));
          await outbox.flush();
          await outbox.flush();
          expect(delivered.filter((each) => each.message.idem === "i")).toHaveLength(1);
          expect(row("i")).toMatchObject({ status: "unverified" });
          expect(shown).toEqual([["i", "unknown"]]);
          expect(row("after").status).toBe("sent");
        });
      });

      it("is not sent at all when an earlier attempt was begun and never heard of, as after a restart", async () => {
        await within(async ({ outbox, row, set, delivered, shown }) => {
          outbox.enqueue("i", SESSION, null, "authorise", undefined, undefined, { interaction: "int:1", target: ONCE });
          set("i", { started: 1, uncertain: 1, first_attempt_at: Date.now() });
          await outbox.flush();
          expect(delivered).toEqual([]);
          expect(row("i")).toMatchObject({ status: "unverified" });
          expect(shown).toEqual([["i", "unknown"]]);
        });
      });

      it("steps aside the moment it is put off, so that one flush (an alarm, with nobody writing) sends what does not concern it", async () => {
        await within(async ({ outbox, row, channel }) => {
          const told = `invited:${JSON.stringify(["int:1", "r1"])}`;
          outbox.enqueue("i", SESSION, null, "confirm", undefined, undefined, { interaction: "int:1", target: ONCE });
          outbox.enqueue(told, SESSION, null, "it was sent to you");
          outbox.enqueue("notice", SESSION, null, "an announcement");
          const later = Date.now() + 60_000;
          channel.i = fails(new DeliveryDeferred("not yet", later, true));
          await outbox.flush();
          expect(row("i")).toMatchObject({ status: "pending", attempts: 0 });
          expect(row("notice").status).toBe("sent");
          expect(row(told).status).toBe("pending");
          // Woken next for the card, not at once for what waits behind it.
          expect(outbox.nextWakeAt(Date.now())).toBe(later);
        });
      });

      it("is tried again when it was told to come back later, and is given up as not sent when it is refused", async () => {
        await within(async ({ outbox, row, set, channel, delivered, shown }) => {
          outbox.enqueue("i", SESSION, null, "authorise", undefined, undefined, { interaction: "int:1", target: ONCE });
          channel.i = fails(new DeliveryDeferred("busy", Date.now()));
          await outbox.flush();
          expect(row("i")).toMatchObject({ status: "pending", uncertain: 0 });
          set("i", { next_at: 0 });
          channel.i = fails(new DeliveryRejected("no"));
          await outbox.flush();
          expect(delivered).toHaveLength(2);
          expect(row("i")).toMatchObject({ status: "dead" });
          expect(shown).toEqual([["i", "failed"]]);
        });
      });
    });

    it("takes the time a message was really posted from the receipt, when an earlier attempt had landed", async () => {
      await within(async ({ outbox, row, channel }) => {
        outbox.enqueue("m1", SESSION, null, "one");
        channel.m1 = () => ({ ...RECEIPT, posted_at: 1234 });
        await outbox.flush();
        expect(row("m1").sent_at).toBe(1234);
      });
    });

    it("keeps everything behind the oldest message waiting while that one backs off", async () => {
      await within(async ({ outbox, set, sent }) => {
        outbox.enqueue("m1", SESSION, null, "one");
        outbox.enqueue("m2", SESSION, null, "two");
        set("m1", { next_at: Date.now() + 60_000 });
        await outbox.flush();
        expect(sent()).toEqual([]);
      });
    });

    it("tries a failed message again later, counting the attempt, and holds the queue meanwhile", async () => {
      await within(async ({ outbox, row, set, channel, sent }) => {
        outbox.enqueue("m1", SESSION, null, "one");
        outbox.enqueue("m2", SESSION, null, "two");
        channel.m1 = fails(new Error("the network went away"));
        const before = Date.now();
        await outbox.flush();
        expect(sent()).toEqual(["m1"]);
        // It may have arrived: nothing said it had not.
        expect(row("m1")).toMatchObject({ status: "pending", attempts: 1, started: 1, uncertain: 1, error: "Error: the network went away" });
        expect(row("m1").next_at).toBeGreaterThanOrEqual(before + 2_000);
        expect(row("m1").first_attempt_at).toBeGreaterThanOrEqual(before);
        // The second failure waits longer than the first.
        set("m1", { next_at: 0 });
        await outbox.flush();
        expect(row("m1").attempts).toBe(2);
        expect(row("m1").next_at).toBeGreaterThanOrEqual(before + 10_000);
        // Once it goes through, the one behind it follows.
        delete channel.m1;
        set("m1", { next_at: 0 });
        await outbox.flush();
        expect(sent()).toEqual(["m1", "m1", "m1", "m2"]);
        expect(row("m1").status).toBe("sent");
      });
    });

    it("says one fixed line to the chat itself when the message an ordinary answer replied to is gone, sends the answer nowhere else, and says nothing for anything that was not plain to the whole chat", async () => {
      await within(async ({ outbox, row, channel, store, outside }) => {
        const chat = store.scope().id;
        const at = (address: Record<string, string>) => JSON.stringify({ connector: "feishu", address: { app_id: "cli_1", chat_id: chat, ...address } });
        const reply = at({ message_id: "om_q" });
        store.sql.exec("INSERT INTO sessions (id, session_key, target, created_at, updated_at) VALUES ('s_chat', 'chat', ?, 1, 1)", reply);
        for (const run of ["r1", "r2", "r3", "r4", "r5", "r6", "r7"]) store.sql.exec("INSERT INTO runs (id, session_id, status, started_at) VALUES (?, 's_chat', 'done', 1)", run);
        // The message answered: received here, as an ordinary message of the chat's own conversation.
        const received = (id: string, data: Record<string, unknown>) => store.sql.exec("INSERT INTO inbox (source, source_id, kind, session_key, principal, text, data, status, received_at) VALUES ('feishu', ?, 'message', 'chat', '{}', 'q', ?, 'done', 1)", id, JSON.stringify(data));
        received("om_q", { group: true });
        received("om_card", { group: true, card: true });
        const lost = async (idem: string, run: string, bound: Record<string, unknown>, how: Error = new DeliveryGone("gone")) => {
          outbox.enqueue(idem, "s_chat", run, "the answer", undefined, undefined, bound as never);
          channel[idem] = fails(how);
          await outbox.flush();
        };
        // An ordinary answer, as a reply to a message of the chat's own conversation: given up at once, and the chat is told once.
        await lost("msg:c1", "r1", { target: reply });
        await lost("msg:c2", "r1", { target: reply });
        expect(row("msg:c1")).toMatchObject({ status: "dead", attempts: 1 });
        await outbox.flush();
        const told = store.rows<{ idem: string; target: string; text: string; status: string }>("SELECT idem, target, text, status FROM outbox WHERE idem LIKE 'undelivered:%'");
        expect(told).toEqual([{ idem: "undelivered:r1", target: at({}), text: outbox.notice("undelivered", "s_chat"), status: "sent" }]);
        expect(told[0].text).not.toContain("the answer");
        expect(store.rows("SELECT run_id FROM answers_lost")).toEqual([{ run_id: "r1" }]);
        // Not for: one written after reading under a condition or outside text; a request's answer; one in a thread; one
        // refused for another reason, or that may have arrived; a place that is not this chat.
        outside.add("r2");
        await lost("msg:c3", "r2", { target: reply });
        await lost("msg:c4", "r3", { target: reply, continuation: { id: "req", target: reply } });
        await lost("msg:c5", "r3", { target: at({ message_id: "om_t", thread: "1", thread_id: "t1" }) });
        await lost("msg:c6", "r4", { target: reply }, new DeliveryRejected("not allowed"));
        await lost("msg:c7", "r5", { target: JSON.stringify({ connector: "feishu", address: { app_id: "cli_1", chat_id: "oc_other", message_id: "om_x" } }) });
        // Nor where the message answered is not one received here as an ordinary message of the chat's (only its address
        // says it is of this chat), or was a button pressed: that anything was asked was then not plainly the chat's to see.
        await lost("msg:c8", "r6", { target: at({ message_id: "om_never_received" }) });
        await lost("msg:c9", "r6", { target: at({ message_id: "om_card" }) });
        // Nor where an earlier attempt may have arrived: it is not certain that it reached nobody.
        outbox.enqueue("msg:c10", "s_chat", "r7", "the answer", undefined, undefined, { target: reply } as never);
        channel["msg:c10"] = fails(new Error("timeout"));
        await outbox.flush();
        channel["msg:c10"] = fails(new DeliveryGone("gone"));
        store.sql.exec("UPDATE outbox SET next_at = 0 WHERE idem = 'msg:c10'");
        await outbox.flush();
        for (let n = 0; n < 4; n++) await outbox.flush();
        expect(store.rows("SELECT idem FROM outbox WHERE idem LIKE 'undelivered:%'")).toEqual([{ idem: "undelivered:r1" }]);
        expect(row("msg:c10").status).not.toBe("sent");
        expect(store.rows("SELECT run_id FROM answers_lost WHERE run_id = 'r7'")).toEqual([]);
        expect(row("msg:c6")).toMatchObject({ status: "pending", attempts: 1 });
      }, "chat");
      // (And not where the scope is a person's: there is no chat to tell.)
      await within(async ({ outbox, channel, store }) => {
        const target = JSON.stringify({ connector: "feishu", address: { app_id: "cli_1", chat_id: "oc_p2p", message_id: "om_q" } });
        store.sql.exec("INSERT INTO runs (id, session_id, status, started_at) VALUES ('r1', ?, 'done', 1)", SESSION);
        outbox.enqueue("msg:p1", SESSION, "r1", "the answer", undefined, undefined, { target });
        channel["msg:p1"] = fails(new DeliveryGone("gone"));
        await outbox.flush();
        expect(store.rows("SELECT idem FROM outbox WHERE idem LIKE 'undelivered:%'")).toEqual([]);
      });
    });

    it("knows a refusal from the outside system reached nobody", async () => {
      await within(async ({ outbox, row, channel }) => {
        outbox.enqueue("m1", SESSION, null, "one");
        channel.m1 = fails(new DeliveryRejected("no"));
        await outbox.flush();
        expect(row("m1")).toMatchObject({ status: "pending", attempts: 1, uncertain: 0 });
      });
    });

    it("gives a message up after its last retry: as failed when it reached nobody, as unverified when it may have", async () => {
      await within(async ({ outbox, row, set, channel, sent, ended, store }) => {
        outbox.enqueue("refused", SESSION, null, "one", undefined, undefined, { continuation: { id: "r1", target: TARGET } as Continuation });
        outbox.enqueue("lost", SESSION, null, "two", undefined, undefined, { continuation: { id: "r2", target: TARGET } as Continuation });
        outbox.enqueue("lost-plain", SESSION, null, "three", undefined, undefined, { target: PLAIN });
        outbox.enqueue("after", SESSION, null, "four");
        channel.refused = fails(new DeliveryRejected("no"));
        channel.lost = fails(new Error("timeout"));
        channel["lost-plain"] = fails(new Error("timeout"));
        for (const idem of ["refused", "lost", "lost-plain"]) set(idem, { attempts: 5 });
        await outbox.flush();
        expect(row("refused")).toMatchObject({ status: "dead", attempts: 6 });
        // Only where the channel has a horizon for repeats can "may have arrived" be told from "failed".
        expect(row("lost")).toMatchObject({ status: "unverified", attempts: 6 });
        expect(row("lost-plain")).toMatchObject({ status: "dead", attempts: 6 });
        expect(ended).toEqual([
          { id: "r1", status: "failed", why: "its answer could not be delivered" },
          { id: "r2", status: "unverified", why: "its answer could not be delivered" },
        ]);
        // None of them keeps the message behind it waiting.
        expect(sent()).toEqual(["refused", "lost", "lost-plain", "after"]);
        expect(store.rows("SELECT 1 FROM outbox WHERE status = 'pending'")).toEqual([]);
      });
    });

    it("waits exactly as long as the outside system asks, and gives up on a wait too long to hold the queue for", async () => {
      await within(async ({ outbox, row, channel, sent }) => {
        const soon = Date.now() + 30 * 60_000;
        outbox.enqueue("m1", SESSION, null, "one");
        channel.m1 = fails(new DeliveryDeferred("slow down", soon));
        await outbox.flush();
        expect(row("m1")).toMatchObject({ status: "pending", next_at: soon, uncertain: 0 });

        // Until then it is not tried again, and nothing behind it goes first.
        outbox.enqueue("m2", SESSION, null, "two");
        await outbox.flush();
        expect(sent()).toEqual(["m1"]);
      });
      await within(async ({ outbox, row, channel, sent }) => {
        outbox.enqueue("m1", SESSION, null, "one");
        outbox.enqueue("m2", SESSION, null, "two");
        channel.m1 = fails(new DeliveryDeferred("come back next week", Date.now() + 7 * 86_400_000));
        await outbox.flush();
        expect(row("m1").status).toBe("dead");
        expect(row("m1").error).toMatch(/^asked to wait longer than a message is held for; /);
        expect(sent()).toEqual(["m1", "m2"]);
      });
    });

    it("ends a message the channel found nothing left to send of, without trying again", async () => {
      await within(async ({ outbox, row, set, channel, sent, ended }) => {
        outbox.enqueue("fresh", SESSION, null, "invite", undefined, undefined, { continuation: { id: "r1", target: TARGET } as Continuation, interaction: "int:r1" });
        outbox.enqueue("tried", SESSION, null, "invite", undefined, undefined, { continuation: { id: "r2", target: TARGET } as Continuation, interaction: "int:r2" });
        outbox.enqueue("after", SESSION, null, "next");
        channel.fresh = channel.tried = fails(new DeliveryVoid("the invitation can no longer be used"));
        // An earlier attempt of this one was never heard of.
        set("tried", { uncertain: 1, started: 1, first_attempt_at: Date.now() });
        await outbox.flush();
        expect(row("fresh")).toMatchObject({ status: "void", text: "", uncertain: 0, attempts: 0 });
        expect(row("tried")).toMatchObject({ status: "unverified", text: "", uncertain: 1 });
        expect(ended).toEqual([
          { id: "r1", status: "void", why: "there was nothing left to send" },
          { id: "r2", status: "unverified", why: "its answer may have been delivered; that could not be verified" },
        ]);
        expect(sent()).toEqual(["fresh", "tried", "after"]);
      });
    });

    it("keeps the error of a private message as the fact only, and empties the message once it will not be sent again", async () => {
      await within(async ({ outbox, row, set, channel, outside }) => {
        outside.add("run_out");
        outbox.enqueue("secret", SESSION, "run_out", "what the document said");
        channel.secret = fails(new Error("could not send: what the document said"));
        await outbox.flush();
        expect(row("secret")).toMatchObject({ status: "pending", text: "what the document said", error: "delivery failed; the details are not kept" });
        delete channel.secret;
        set("secret", { next_at: 0 });
        await outbox.flush();
        expect(row("secret")).toMatchObject({ status: "sent", text: "", error: null });
        // One that is not private keeps its words.
        outbox.enqueue("open", SESSION, null, "hello");
        await outbox.flush();
        expect(row("open")).toMatchObject({ status: "sent", text: "hello" });
      });
    });

    it("reports an answered request as done, and only once its answer is handed over", async () => {
      await within(async ({ outbox, ended, channel, set }) => {
        outbox.enqueue("answer:r1", SESSION, null, "the answer", undefined, undefined, { continuation: { id: "r1", target: TARGET } as Continuation });
        channel["answer:r1"] = fails(new Error("timeout"));
        await outbox.flush();
        expect(ended).toEqual([]);
        delete channel["answer:r1"];
        set("answer:r1", { next_at: 0 });
        await outbox.flush();
        expect(ended).toEqual([{ id: "r1", status: "done", why: "answered" }]);
      });
    });
  });

  describe("what the requests part says before each attempt", () => {
    it("holds a message back for a short or a long while, and nothing behind it goes first", async () => {
      await within(async ({ outbox, row, gates, sent }) => {
        outbox.enqueue("m1", SESSION, null, "one");
        outbox.enqueue("m2", SESSION, null, "two");
        gates.m1 = "hold";
        const before = Date.now();
        await outbox.flush();
        expect(sent()).toEqual([]);
        expect(row("m1").next_at).toBeGreaterThanOrEqual(before + 3_000);
        expect(row("m1").next_at).toBeLessThan(before + 60_000);
        expect(row("m1").attempts).toBe(0);
      });
      await within(async ({ outbox, row, gates, sent }) => {
        outbox.enqueue("m1", SESSION, null, "one");
        gates.m1 = "wait";
        const before = Date.now();
        await outbox.flush();
        expect(sent()).toEqual([]);
        expect(row("m1").next_at).toBeGreaterThanOrEqual(before + 60_000);
      });
    });

    it("asks again before every attempt, not only the first", async () => {
      await within(async ({ outbox, row, set, gates, channel, sent }) => {
        outbox.enqueue("m1", SESSION, null, "one");
        channel.m1 = fails(new DeliveryRejected("no"));
        await outbox.flush();
        gates.m1 = "void";
        delete channel.m1;
        set("m1", { next_at: 0 });
        await outbox.flush();
        expect(sent()).toEqual(["m1"]);
        expect(row("m1")).toMatchObject({ status: "void", text: "" });
      });
    });

    it("does not send a message that no longer stands, removes its words, and tells the person in fixed words", async () => {
      await within(async ({ outbox, row, set, run, gates, sent, ended, store }) => {
        run("run_1");
        outbox.enqueue("m1", SESSION, "run_1", "written from a document");
        set("m1", { guard: "[]", review: "{}" });
        outbox.enqueue("m2", SESSION, null, "next");
        gates.m1 = "void";
        await outbox.flush();
        expect(row("m1")).toMatchObject({ status: "void", text: "", review: null, guard: null });
        expect(row("withheld:run_1")).toMatchObject({ status: "sent", run_id: null });
        expect(row("withheld:run_1").text).toBe(outbox.notice("notSent", SESSION));
        expect(sent()).toEqual(["m2", "withheld:run_1"]);
        expect(ended).toEqual([]);
        expect(store.rows("SELECT 1 FROM outbox")).toHaveLength(3);
      });
    });

    it("ends the request a voided answer belonged to, and says nothing when the person called it off or it was only an invitation", async () => {
      await within(async ({ outbox, row, run, gates, ended, store }) => {
        run("run_1");
        const request = (id: string, status: string) =>
          void store.sql.exec("INSERT INTO continuations (id, session_id, events, connector, tool, args, target, subject, condition, generation, interaction, until, status, created_at) VALUES (?, ?, '{}', 'feishu', 't', '{}', ?, 'g', 'c', 1, 'i', 0, ?, 0)", id, SESSION, TARGET, status);
        request("r1", "resuming");
        outbox.enqueue("answer:r1", SESSION, "run_1", "an answer", undefined, undefined, { continuation: { id: "r1", target: TARGET } as Continuation });
        gates["answer:r1"] = "void";
        await outbox.flush();
        expect(ended).toEqual([{ id: "r1", status: "void", why: "it no longer stood when its answer was to be sent" }]);
        expect(row("withheld:run_1").text).toBe(outbox.notice("notSent", SESSION));
      });
      await within(async ({ outbox, row, run, gates, ended, store }) => {
        run("run_1");
        store.sql.exec("INSERT INTO continuations (id, session_id, events, connector, tool, args, target, subject, condition, generation, interaction, until, status, created_at) VALUES ('r2', ?, '{}', 'feishu', 't', '{}', ?, 'g', 'c', 1, 'i', 0, 'cancelled', 0)", SESSION, TARGET);
        outbox.enqueue("answer:r2", SESSION, "run_1", "an answer", undefined, undefined, { continuation: { id: "r2", target: TARGET } as Continuation });
        outbox.enqueue("invite:int:r3", SESSION, "run_1", "authorise", undefined, undefined, { continuation: { id: "r3", target: TARGET } as Continuation, interaction: "int:r3" });
        gates["answer:r2"] = gates["invite:int:r3"] = "void";
        await outbox.flush();
        expect(ended.map((each) => each.id)).toEqual(["r2", "r3"]);
        expect(row("withheld:run_1")).toBeUndefined();
      });
    });

    it("records a voided message that an earlier attempt may have delivered as unverified, and says nothing", async () => {
      await within(async ({ outbox, row, set, run, gates, ended }) => {
        run("run_1");
        outbox.enqueue("answer:r1", SESSION, "run_1", "an answer", undefined, undefined, { continuation: { id: "r1", target: TARGET } as Continuation });
        set("answer:r1", { uncertain: 1, started: 1, first_attempt_at: Date.now() });
        gates["answer:r1"] = "void";
        await outbox.flush();
        expect(row("answer:r1")).toMatchObject({ status: "unverified", text: "" });
        expect(ended).toEqual([{ id: "r1", status: "unverified", why: "its answer may have been delivered; that could not be verified" }]);
        expect(row("withheld:run_1")).toBeUndefined();
      });
    });

    it("puts off a message whose condition's owner could not be asked a bounded number of times, then gives it up and says so", async () => {
      await within(async ({ outbox, row, set, run, gates, sent }) => {
        run("run_1");
        outbox.enqueue("m1", SESSION, "run_1", "written from a document");
        set("m1", { guard: "[]" });
        gates.m1 = "unasked";
        const before = Date.now();
        for (let i = 1; i <= 8; i++) {
          await outbox.flush();
          expect(row("m1")).toMatchObject({ status: "pending", unasked: i, attempts: 0 });
          expect(row("m1").next_at).toBeGreaterThanOrEqual(before + 60_000);
          set("m1", { next_at: 0 });
        }
        await outbox.flush();
        expect(row("m1")).toMatchObject({ status: "void", text: "" });
        expect(row("withheld:run_1").text).toBe(outbox.notice("unchecked", SESSION));
        expect(sent()).toEqual(["withheld:run_1"]);
      });
    });

    it("starts the count of postponements afresh once the owner could be asked again", async () => {
      await within(async ({ outbox, row, set, gates, channel }) => {
        outbox.enqueue("m1", SESSION, null, "one");
        gates.m1 = "unasked";
        await outbox.flush();
        expect(row("m1").unasked).toBe(1);
        gates.m1 = "send";
        channel.m1 = fails(new DeliveryRejected("no"));
        set("m1", { next_at: 0 });
        await outbox.flush();
        expect(row("m1")).toMatchObject({ unasked: 0, attempts: 1, status: "pending" });
      });
    });
  });

  it("does not send a second copy once the channel would no longer drop a repeat of an attempt never heard of", async () => {
    await within(async ({ outbox, row, set, sent }) => {
      outbox.enqueue("old", SESSION, null, "one");
      outbox.enqueue("recent", SESSION, null, "two");
      outbox.enqueue("plain", SESSION, null, "three", undefined, undefined, { target: PLAIN });
      set("old", { uncertain: 1, started: 1, first_attempt_at: Date.now() - 61 * 60_000 });
      set("recent", { uncertain: 1, started: 1, first_attempt_at: Date.now() - 59 * 60_000 });
      set("plain", { uncertain: 1, started: 1, first_attempt_at: Date.now() - 61 * 60_000 });
      await outbox.flush();
      expect(row("old")).toMatchObject({ status: "unverified", text: "" });
      // Within the hour the repeat is dropped by the channel; a channel with no such horizon is simply tried.
      expect(sent()).toEqual(["recent", "plain"]);
    });
  });

  it("keeps the time of a message's first attempt through every retry: the channel's horizon for repeats is counted from it", async () => {
    await within(async ({ outbox, row, set, channel }) => {
      const first = Date.now() - 59 * 60_000;
      outbox.enqueue("m1", SESSION, null, "one");
      set("m1", { uncertain: 1, started: 1, first_attempt_at: first });
      channel.m1 = fails(new Error("timeout"));
      await outbox.flush();
      expect(row("m1")).toMatchObject({ status: "pending", attempts: 1, first_attempt_at: first });
    });
  });

  it("publishes the task's own verified waiter only after its approval is delivered", () =>
    runInDurableObject(env.BRAIN.getByName("acme:user:" + crypto.randomUUID()), async (_, state) => {
      const { store, outbox } = bench(state, "record");
      const turns = store.turns!;
      const person = { issuer: "fixture", realm: "room", subject: "alice" };
      const key = "ask:job:1";
      const id = turns.admit("task", "job", {kind:"chat",entry:person}, 10, "deciding");
      store.sql.exec(`INSERT INTO tasks(id,op_id,worker,title,brief,session_key,status,requested_by,pending,created_at,updated_at)
        VALUES ('job','op','fixture','example','','room','needs_input','alice',?,1,1)`, JSON.stringify({ask:key}));
      turns.link("outbox", key, id);
      outbox.enqueue(key, SESSION, null, "Please decide", {code:"ABCD"} as never);
      expect(turns.get(id)?.outcome).toBe("deciding");
      await outbox.flush();
      expect(turns.panel(turns.get(id)!,true,true,{entry:person})).toMatchObject({
        outcome:"waiting_confirmation", wait:{on:{ref:"self"},deadline_at:null},
      });
    }));

  describe("an approval question that was closed", () => {
    it("holds the queue for the rest of the wake-up when it was closed while an attempt that failed was on its way, and leaves it at the next", async () => {
      await within(async ({ outbox, row, set, channel, sent }) => {
        outbox.enqueue("q", SESSION, null, "may I?", { code: "A1" } as never);
        outbox.enqueue("m2", SESSION, null, "next");
        // Answered elsewhere while the channel is being waited on; then the channel is not heard from.
        channel.q = () => {
          set("q", { closed: '{"how":"answered"}' });
          throw new Error("timeout");
        };
        await outbox.flush();
        expect(sent()).toEqual(["q"]);
        expect([row("q").status, row("m2").status]).toEqual(["pending", "pending"]);
        // The next wake-up takes it out of the queue, lets the message behind it through, and
        // does not look for the question before its back-off is over.
        await outbox.flush();
        expect(sent()).toEqual(["q", "m2"]);
        expect(row("q")).toMatchObject({ status: "reconciling", attempts: 1 });
      });
    });

    it("is not sent at all if no attempt was ever begun, whatever back-off it is in", async () => {
      await within(async ({ outbox, row, set, sent }) => {
        outbox.enqueue("q", SESSION, null, "may I?", { code: "A1" } as never, undefined, { private: true });
        outbox.enqueue("m2", SESSION, null, "next");
        set("q", { closed: '{"how":"answered"}', next_at: Date.now() + 600_000 });
        await outbox.flush();
        expect(row("q")).toMatchObject({ status: "withdrawn", text: "", ask: JSON.stringify({ code: "A1" }) });
        expect(sent()).toEqual(["m2"]);
      });
    });

    it("is found again under its own key if an attempt was begun, outside the queue, and then shown as closed", async () => {
      await within(async ({ outbox, row, set, channel, sent, closed }) => {
        outbox.enqueue("q", SESSION, null, "may I?", { code: "A1" } as never, undefined, { private: true });
        outbox.enqueue("m2", SESSION, null, "next");
        set("q", { closed: '{"how":"answered"}', started: 1, next_at: 0 });
        channel.q = fails(new Error("timeout"));
        await outbox.flush();
        // It holds nothing up, and its failing leaves it to be tried again by itself.
        expect(sent()).toEqual(["m2", "q"]);
        expect(row("q")).toMatchObject({ status: "reconciling", attempts: 1, text: "may I?", error: "delivery failed; the details are not kept" });
        expect(closed).toEqual([]);
        delete channel.q;
        set("q", { next_at: 0 });
        await outbox.flush();
        expect(row("q")).toMatchObject({ status: "sent", text: "", ask: JSON.stringify({ code: "A1" }), closed: JSON.stringify({ how: "answered" }) });
        expect(closed).toEqual(["q"]);
      });
    });

    it("is shown as closed on delivery in any case: it may have been closed on its way", async () => {
      await within(async ({ outbox, closed }) => {
        outbox.enqueue("q", SESSION, null, "may I?", { code: "A1" } as never);
        outbox.enqueue("m", SESSION, null, "plain");
        await outbox.flush();
        expect(closed).toEqual(["q"]);
      });
    });
  });

  it("leaves nothing that ties a message to what was read on a row that has ended, however it ended", async () => {
    await within(async ({ outbox, row, store }) => {
      for (const status of ["pending", "draft", "sent", "void", "dead", "unverified", "withdrawn"]) {
        store.sql.exec("INSERT INTO outbox (idem, target, text, status, next_at, created_at, source, guard, reads) VALUES (?, ?, 't', ?, ?, 0, '{}', '[]', '[]')", status, TARGET, status, Date.now() + 600_000);
      }
      await outbox.flush();
      const tied = store.rows<{ idem: string }>("SELECT idem FROM outbox WHERE source IS NOT NULL OR guard IS NOT NULL OR reads IS NOT NULL ORDER BY id").map((each) => each.idem);
      expect(tied).toEqual(["pending", "draft"]);
      expect(row("pending").status).toBe("pending");
    });
  });

  describe("emptying what a run wrote", () => {
    it("removes the words of the run's private messages that will not be sent again, and of no others", async () => {
      await within(({ outbox, row, store }) => {
        const put = (idem: string, runId: string, status: string, isPrivate: number, error: string | null = null) =>
          void store.sql.exec("INSERT INTO outbox (idem, run_id, target, text, status, next_at, created_at, private, review, error) VALUES (?, ?, ?, 'words', ?, 0, 0, ?, '{}', ?)", idem, runId, TARGET, status, isPrivate, error);
        put("sent", "run_1", "sent", 1);
        put("dead", "run_1", "dead", 1, "it quoted the words");
        put("unverified", "run_1", "unverified", 1);
        put("pending", "run_1", "pending", 1);
        put("reconciling", "run_1", "reconciling", 1);
        put("open", "run_1", "sent", 0);
        put("other", "run_2", "sent", 1);
        outbox.scrub("run_id = ?", "run_1");
        expect(row("sent")).toMatchObject({ text: "", review: null, error: null });
        expect(row("dead")).toMatchObject({ text: "", review: null, error: "delivery failed; the details are not kept" });
        expect(row("unverified").text).toBe("");
        for (const idem of ["pending", "reconciling", "open", "other"]) expect(row(idem)).toMatchObject({ text: "words", review: "{}" });
        outbox.scrub("id = ?", row("other").id);
        expect(row("other").text).toBe("");
      });
    });
  });

  describe("when it next has something to do", () => {
    it("is when the oldest undelivered message is due, even if a later one is due sooner", async () => {
      await within(({ outbox, set }) => {
        expect(outbox.nextWakeAt(0)).toBeNull();
        outbox.enqueue("m1", SESSION, null, "one");
        outbox.enqueue("m2", SESSION, null, "two");
        set("m1", { next_at: 9_000 });
        set("m2", { next_at: 1_000 });
        expect(outbox.nextWakeAt(0)).toBe(9_000);
      });
    });

    it("goes by what can go out: a way in counts by its own time, and what is said of it waits with it", async () => {
      await within(({ outbox, set }) => {
        outbox.enqueue("i", SESSION, null, "confirm", undefined, undefined, { interaction: "int:1" });
        outbox.enqueue(`invited:${JSON.stringify(["int:1", "r1"])}`, SESSION, null, "told");
        outbox.enqueue("m1", SESSION, null, "one");
        outbox.enqueue("m2", SESSION, null, "two");
        set("i", { next_at: 9_000 });
        set(`invited:${JSON.stringify(["int:1", "r1"])}`, { next_at: 0 });
        set("m1", { next_at: 4_000 });
        set("m2", { next_at: 1_000 });
        expect(outbox.nextWakeAt(0)).toBe(4_000);
      });
    });

    it("is the earliest of that and of the closed questions still being looked for", async () => {
      await within(({ outbox, set, store }) => {
        outbox.enqueue("m1", SESSION, null, "one");
        set("m1", { next_at: 9_000 });
        for (const [idem, at] of [["q1", 7_000], ["q2", 5_000]] as const) store.sql.exec("INSERT INTO outbox (idem, target, text, status, next_at, created_at) VALUES (?, ?, 't', 'reconciling', ?, 0)", idem, TARGET, at);
        expect(outbox.nextWakeAt(0)).toBe(5_000);
        set("m1", { next_at: 2_000 });
        expect(outbox.nextWakeAt(0)).toBe(2_000);
      });
    });

    it("is never, for messages that have ended or are only drafts", async () => {
      await within(({ outbox, store }) => {
        for (const status of ["draft", "sent", "void", "dead", "unverified", "withdrawn"]) store.sql.exec("INSERT INTO outbox (idem, target, text, status, next_at, created_at) VALUES (?, ?, 't', ?, 1, 0)", status, TARGET, status);
        expect(outbox.nextWakeAt(0)).toBeNull();
      });
    });
  });

  describe("what was said", () => {
    const READ_A = { connector: "feishu", tool: "feishu_read_document", args: JSON.stringify({ document: "https://x.feishu.cn/docx/AAAAAAAAAA" }), identity: "docx:AAAAAAAAAA" };

    it("keeps the words the person was actually sent, once, with what had been read when they were written", async () => {
      await within(async ({ outbox, run, row, settings, outside, kept }) => {
        run("r1");
        outside.add("r1");
        settings.reads.r1 = [READ_A];
        outbox.enqueue("msg:c1", SESSION, "r1", "A has three items", undefined, undefined, { authored: true });
        // Read later in the same run: not what the first message was written from.
        settings.reads.r1 = [READ_A, { ...READ_A, identity: "docx:BBBBBBBBBB" }];
        outbox.enqueue("msg:c2", SESSION, "r1", "B has two", undefined, undefined, { authored: true });
        await outbox.flush();
        await outbox.flush();
        expect(kept()).toEqual([
          { outbox_id: row("msg:c1").id, run_id: "r1", session_id: SESSION, text: "A has three items", receipt_subject: RECEIPT.subject, reads: [READ_A], person: null },
          { outbox_id: row("msg:c2").id, run_id: "r1", session_id: SESSION, text: "B has two", receipt_subject: RECEIPT.subject, reads: [READ_A, { ...READ_A, identity: "docx:BBBBBBBBBB" }], person: null },
        ]);
        // The outbox's own copy of a private message is still emptied once it has gone out.
        expect(row("msg:c1")).toMatchObject({ status: "sent", text: "" });
      });
    });

    it("records ordinary and restricted group deliveries with their actual parent, independently of the outbox", async () => {
      await within(async ({ outbox, run, settings, kept, store }) => {
        settings.sessionKey = "chat";
        const target = JSON.stringify({ connector: "feishu", address: { chat_id: "oc_1", message_id: "om_original" } });
        store.sql.exec("UPDATE sessions SET session_key = 'chat', target = ? WHERE id = ?", target, SESSION);
        run("r1");
        run("r2");
        settings.acted = ["r2"];
        settings.reads.r2 = [READ_A];
        outbox.enqueue("msg:c1", SESSION, "r1", "an ordinary answer", undefined, undefined, { authored: true });
        outbox.enqueue("msg:c2", SESSION, "r2", "the document says three things", undefined, undefined, { authored: true });
        outbox.notify("settled:r2", SESSION, null, "a fixed line");
        await outbox.flush();
        await outbox.flush();
        await outbox.flush();
        store.sql.exec("DELETE FROM outbox");
        expect(kept().map((each) => [each.text, each.person])).toEqual([["an ordinary answer", null], ["the document says three things", "ou_1"]]);
        expect(store.rows("SELECT target, in_reply_to, restricted FROM said ORDER BY outbox_id")).toEqual([
          { target, in_reply_to: "feishu:message:om_original", restricted: 0 },
          { target, in_reply_to: "feishu:message:om_original", restricted: 1 },
        ]);
        expect(store.rows("SELECT text FROM group_answers ORDER BY outbox_id")).toEqual([{ text: "an ordinary answer" }, { text: expect.stringContaining("answer was delivered") }]);
      }, "chat");
    });

    it("archives a group reply marked private during delivery even without a guard or identified source", async () => {
      await within(async ({ outbox, run, set, store, channel }) => {
        store.sql.exec("UPDATE sessions SET session_key = 'chat' WHERE id = ?", SESSION);
        run("r1");
        outbox.enqueue("msg:private", SESSION, "r1", "personal work", undefined, undefined, { authored: true });
        channel["msg:private"] = () => {
          set("msg:private", { private: 1 });
          return RECEIPT;
        };
        await outbox.flush();
        expect(store.rows("SELECT reads, restricted FROM said")).toEqual([{ reads: "[]", restricted: 1 }]);
        expect(store.rows("SELECT text FROM group_answers")).toEqual([{ text: expect.stringContaining("An answer was delivered here") }]);
      }, "chat");
    });

    it("keeps there the answer of a request that was carried on for the person who made it, although the run acts for nobody by then", async () => {
      await within(async ({ outbox, run, settings, kept, store }) => {
        settings.sessionKey = "chat";
        run("r1");
        store.sql.exec("INSERT INTO continuations (id, person, session_id, events, connector, tool, args, target, subject, condition, generation, interaction, until, status, run_id, created_at) VALUES ('q1', 'ou_1', ?, '{}', 'feishu', 't', '{}', ?, 'g', 'c', 1, 'i', ?, 'answering', 'r1', 0)", SESSION, TARGET, Date.now() + 60_000);
        outbox.enqueue("answer:q1", SESSION, "r1", "after you authorised: three things", undefined, undefined, { continuation: { id: "q1", target: TARGET } as Continuation, authored: true });
        await outbox.flush();
        expect(kept().map((each) => [each.text, each.person])).toEqual([["after you authorised: three things", "ou_1"]]);
      });
    });

    it("keeps the words as they finally went out, not as first written", async () => {
      await within(async ({ outbox, run, set, kept }) => {
        run("r1");
        outbox.enqueue("answer:q1", SESSION, "r1", "first draft", undefined, undefined, { authored: true });
        set("answer:q1", { text: "final words" });
        await outbox.flush();
        expect(kept().map((each) => each.text)).toEqual(["final words"]);
      });
    });

    it("keeps nothing that did not reach the person, nothing that was not the agent's own message, and nothing outside a private conversation", async () => {
      await within(async ({ outbox, run, set, channel, gates, settings, kept }) => {
        run("r1");
        // The system's own words in place of an answer, under the answer's key: not the agent's.
        outbox.enqueue("answer:q2", SESSION, "r1", "你之前让我做的事我没能完成，请再问一次。");
        outbox.enqueue("msg:void", SESSION, "r1", "withheld", undefined, undefined, { authored: true });
        gates["msg:void"] = "void";
        outbox.enqueue("msg:dead", SESSION, "r1", "refused", undefined, undefined, { authored: true });
        channel["msg:dead"] = fails(new DeliveryRejected("no"));
        set("msg:dead", { attempts: 5 });
        outbox.enqueue("msg:gone", SESSION, "r1", "nothing to send", undefined, undefined, { authored: true });
        channel["msg:gone"] = fails(new DeliveryVoid());
        outbox.enqueue("ask:q1", SESSION, "r1", "may I?", { code: "A1" } as never);
        outbox.notify("budget:r1", SESSION, "r1", "paused until tomorrow");
        await outbox.flush();
        expect(kept()).toEqual([]);
        settings.sessionKey = "chat:oc_9";
        outbox.enqueue("msg:group", SESSION, "r1", "in a group", undefined, undefined, { authored: true });
        await outbox.flush();
        expect(kept()).toEqual([]);
      });
    });
  });
  describe("the encoding a message is sent with", () => {
    it("is fixed at its first attempt, and is the earlier version's for one whose sending began before there was a choice", async () => {
      await within(async ({ outbox, row, set, delivered }) => {
        outbox.enqueue("msg:new", SESSION, null, "new", undefined, undefined, { authored: true });
        outbox.enqueue("msg:old", SESSION, null, "old", undefined, undefined, { authored: true });
        // Begun under the earlier version: attempted, with no word back, and no encoding on record.
        set("msg:old", { started: 1, uncertain: 1, wire: null });
        await outbox.flush();
        expect(delivered.map((each) => [each.message.idem, each.message.encoding])).toEqual([["msg:new", 4], ["msg:old", 0]]);
        expect(row("msg:new").wire).toBe(4);
        expect(row("msg:old").wire).toBe(0);
      });
    });

    it("keeps a message begun under the third encoding at the third, every attempt, while a new one is sent under the fourth", async () => {
      await within(async ({ outbox, row, set, delivered, store }) => {
        outbox.enqueue("msg:third", SESSION, null, "已建好 <at user_id=\"all\"></at>", undefined, undefined, {});
        set("msg:third", { started: 1, uncertain: 1, wire: 3 });
        await outbox.flush();
        store.sql.exec("UPDATE outbox SET status = 'pending', next_at = 0 WHERE idem = 'msg:third'");
        await outbox.flush();
        outbox.enqueue("msg:fourth", SESSION, null, "已建好 <at user_id=\"all\"></at>", undefined, undefined, {});
        await outbox.flush();
        expect(delivered.map((each) => [each.message.idem, each.message.encoding])).toEqual([["msg:third", 3], ["msg:third", 3], ["msg:fourth", 4]]);
        expect(row("msg:third").wire).toBe(3);
      });
    });

    it("stays what it was for a message whose first attempt went out under the one before, at every attempt after", async () => {
      await within(async ({ outbox, row, set, delivered, store }) => {
        outbox.enqueue("msg:mid", SESSION, null, "**标题：**正文", undefined, undefined, { authored: true });
        set("msg:mid", { started: 1, uncertain: 1, wire: 1 });
        await outbox.flush();
        store.sql.exec("UPDATE outbox SET status = 'pending', next_at = 0 WHERE idem = 'msg:mid'");
        await outbox.flush();
        expect(delivered.map((each) => each.message.encoding)).toEqual([1, 1]);
        expect(row("msg:mid").wire).toBe(1);
      });
    });
  });
});
