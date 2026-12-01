/**
 * Listening in a group (#165): what is heard where listening is on, kept apart from the inbox, and
 * who may have it read back; and the registry's word on where listening is on, under which generation.
 */
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import { MAX_HEARD_TEXT, MAX_SIDE_READ, SideChat, listeningLine } from "../src/brain/side-chat";
import { BrainStore } from "../src/brain/store";
import type { InboundEvent } from "../src/events";
import { AMBIENT_RETENTION_MS } from "../src/registry";

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 10, 30, 12);
let scopes = 0;

const heard = (id: string, text: string, by = "ou_ann", over: Partial<InboundEvent> = {}): InboundEvent => ({
  source: "feishu",
  source_id: id,
  kind: "message",
  session_key: "chat",
  principal: { kind: "human", id: by, explicit: false },
  text,
  data: { ambient: true },
  ...over,
});

/** As the connector hands messages over: each with when it was written, here when it arrived unless a test says otherwise (or that it is not known). */
class Heard extends SideChat {
  keep(event: InboundEvent, gen: number, at = Date.now()): boolean {
    const data = event.data ?? {};
    return super.keep(data.unknownTime ? event : { ...event, data: { ...data, written_at: data.written_at ?? at } }, gen, at);
  }
}

const within = <T>(use: (side: SideChat, store: BrainStore) => T | Promise<T>): Promise<T> =>
  runInDurableObject((env as any).BRAIN.getByName(`side${++scopes}:chat:oc_room`), (_i: unknown, state: DurableObjectState) => {
    const store = new BrainStore(state);
    return use(new Heard(store), store);
  });

const ON = (gen = 1, retention_ms = AMBIENT_RETENTION_MS) => ({ on: true, gen, retention_ms });

describe("what is heard where listening is on", () => {
  it("is kept only while listening is on, and under the generation it is on under", () =>
    within((side) => {
      expect(side.listening()).toBe(false);
      side.set(ON(2), ["ou_ann"], NOW - HOUR);
      expect(side.listening()).toBe(true);
      expect(side.listening(2)).toBe(true);
      // A message the connector took under an earlier generation is not this one's.
      expect(side.listening(1)).toBe(false);
    }));

  it("goes by generations only forwards: word of an earlier one changes nothing", () =>
    within((side) => {
      side.set(ON(3));
      expect(side.set({ on: false, gen: 2, retention_ms: AMBIENT_RETENTION_MS })).toBe("late");
      expect(side.listening(3)).toBe(true);
      expect(side.set(ON(3))).toBe("same");
    }));

  it("empties every word kept, and forgets who was here since when, the moment it is turned off", () =>
    within((side, store) => {
      side.set(ON(1), ["ou_ann"], NOW - HOUR);
      side.keep(heard("om_1", "the release slips to Friday"), 1, NOW - 30 * 60_000);
      side.keep(heard("om_2", "ok"), 1, NOW - 20 * 60_000);
      expect(side.counts()).toEqual({ heard: 2, with_words: 2 });
      side.set({ on: false, gen: 2, retention_ms: AMBIENT_RETENTION_MS });
      expect(side.counts()).toEqual({ heard: 2, with_words: 0 });
      expect(store.rows("SELECT * FROM side_chat_members")).toEqual([]);
      // And nothing can be read while it is off.
      expect(() => side.read("ou_ann", "chat", {}, NOW)).toThrow(/not on/);
    }));

  it("never enters the inbox", () =>
    within((side, store) => {
      side.set(ON());
      side.keep(heard("om_1", "hello"), 1, NOW);
      expect(store.rows("SELECT * FROM inbox")).toEqual([]);
    }));

  it("keeps a message once, cut to what is kept of one", () =>
    within((side) => {
      side.set(ON());
      expect(side.keep(heard("om_1", "x".repeat(MAX_HEARD_TEXT + 500)), 1, NOW)).toBe(true);
      expect(side.keep(heard("om_1", "again"), 1, NOW)).toBe(false);
    }));
});

describe("reading back what was heard", () => {
  it("gives what was said in this conversation, oldest first, with who and when, and says it is material and not requests", () =>
    within((side) => {
      side.set(ON(), ["ou_ann", "ou_bob"], NOW - 2 * HOUR);
      side.keep(heard("om_1", "shall we move the review?", "ou_bob"), 1, NOW - 50 * 60_000);
      side.keep(heard("om_2", "yes, to Thursday"), 1, NOW - 40 * 60_000);
      side.keep(heard("om_3", "in a topic", "ou_bob", { session_key: "thread:omt_1" }), 1, NOW - 30 * 60_000);
      const read = side.read("ou_ann", "chat", {}, NOW);
      expect(read.messages.map((each) => [each.by, each.text])).toEqual([
        ["ou_bob", "shall we move the review?"],
        ["ou_ann", "yes, to Thursday"],
      ]);
      expect(read.note).toMatch(/not requests/);
    }));

  it("gives nothing said before the person was in the chat, and counts one who came back from coming back", () =>
    within((side) => {
      side.set(ON(), ["ou_ann"], NOW - 3 * HOUR);
      side.keep(heard("om_1", "before carol came"), 1, NOW - 2 * HOUR);
      side.joined(["ou_carol"], NOW - HOUR);
      side.keep(heard("om_2", "after carol came"), 1, NOW - 30 * 60_000);
      expect(side.read("ou_carol", "chat", {}, NOW).messages.map((each) => each.text)).toEqual(["after carol came"]);
      // Ann left and came back: what was said while she was away is not hers to have read back.
      // (Every time here is the test's own, never the clock's: what is compared with NOW is said against NOW.)
      side.left(["ou_ann"], NOW - 20 * 60_000);
      side.joined(["ou_ann"], NOW - 10 * 60_000);
      side.keep(heard("om_3", "after ann came back"), 1, NOW - 5 * 60_000);
      expect(side.read("ou_ann", "chat", {}, NOW).messages.map((each) => each.text)).toEqual(["after ann came back"]);
    }));

  it("counts someone whose coming was missed from now, and gives them nothing earlier", () =>
    within((side) => {
      side.set(ON(), [], NOW - 3 * HOUR);
      side.keep(heard("om_1", "said an hour ago"), 1, NOW - HOUR);
      const first = side.read("ou_dan", "chat", {}, NOW);
      expect(first.messages).toEqual([]);
      expect(first.note).toMatch(/not known since when/);
      side.keep(heard("om_2", "said just now"), 1, NOW + 60_000);
      expect(side.read("ou_dan", "chat", {}, NOW + 120_000).messages.map((each) => each.text)).toEqual(["said just now"]);
    }));

  it("gives nothing older than the chat's retention, even before it has been emptied", () =>
    within((side) => {
      side.set(ON(1, 2 * HOUR), ["ou_ann"], NOW - 10 * HOUR);
      side.keep(heard("om_1", "three hours ago"), 1, NOW - 3 * HOUR);
      side.keep(heard("om_2", "one hour ago"), 1, NOW - HOUR);
      expect(side.read("ou_ann", "chat", {}, NOW).messages.map((each) => each.text)).toEqual(["one hour ago"]);
      expect(side.nextWakeAt()).toBe(NOW - 3 * HOUR + 2 * HOUR);
      side.purge(NOW);
      expect(side.counts()).toEqual({ heard: 2, with_words: 1 });
    }));

  it("gives nothing taken back, and nothing heard under another generation", () =>
    within((side) => {
      side.set(ON(1), ["ou_ann"], NOW - 2 * HOUR);
      side.keep(heard("om_1", "taken back later"), 1, NOW - HOUR);
      side.keep(heard("om_2", "stays"), 1, NOW - 50 * 60_000);
      expect(side.recalled("feishu", "om_1")).toBe(true);
      expect(side.recalled("feishu", "om_unknown")).toBe(false);
      expect(side.read("ou_ann", "chat", {}, NOW).messages.map((each) => each.text)).toEqual(["stays"]);
    }));

  it("finds by words, gives at most so many, and says where to go on from", () =>
    within((side) => {
      side.set(ON(), ["ou_ann"], NOW - 5 * HOUR);
      for (let i = 0; i < MAX_SIDE_READ + 5; i++) side.keep(heard(`om_${i}`, i % 2 === 0 ? `Release note ${i}` : `lunch ${i}`), 1, NOW - 4 * HOUR + i * 60_000);
      expect(side.read("ou_ann", "chat", { query: "release" }, NOW).messages.every((each) => each.text.startsWith("Release"))).toBe(true);
      const page = side.read("ou_ann", "chat", { limit: 5 }, NOW);
      expect(page.messages).toHaveLength(5);
      expect(page.earlier).toBeTruthy();
      const before = side.read("ou_ann", "chat", { limit: 5, before: page.earlier }, NOW);
      expect(before.messages.at(-1)!.text).not.toBe(page.messages[0].text);
      expect(side.read("ou_ann", "chat", { limit: 500 }, NOW).messages).toHaveLength(MAX_SIDE_READ);
      expect(() => side.read("ou_ann", "chat", { before: "yesterday-ish" }, NOW)).toThrow(/before must be a time/);
    }));
});

describe("the registry's word on where listening is on", () => {
  const registry = () => (env as any).REGISTRY.getByName("global");
  let apps = 0;
  const app = async () => {
    const id = `cli_amb${++apps}`;
    await registry().createTenant("acme", "Acme");
    await registry().setFeishuApp("acme", { app_id: id, app_secret: "s", encrypt_key: "k", bot_open_id: "ou_bot" });
    return id;
  };

  it("cannot be turned on in a chat of an app the operator has not let listen", async () => {
    const id = await app();
    expect(await registry().enableChatAmbient(id, "oc_room", "(operator)")).toBe("not_allowed");
    expect(await registry().enableChatAmbient("cli_nobody", "oc_room", "(operator)")).toBeNull();
  });

  it("goes up a generation with every turning on and off, and asking twice is not a change", async () => {
    const id = await app();
    await registry().setFeishuAmbient(id, true);
    const on = await registry().enableChatAmbient(id, "oc_room", "(operator)");
    expect(on).toMatchObject({ on: true, gen: 1, tenant: "acme", retention_ms: AMBIENT_RETENTION_MS });
    expect((await registry().enableChatAmbient(id, "oc_room", "ou_other")).gen).toBe(1);
    // Listed to the connector only once the group has been told.
    expect(await registry().ambientChats(id)).toEqual([]);
    await registry().markAmbientAnnounced(id, "oc_room", 1);
    await registry().markAmbientReady(id, "oc_room", 1);
    expect(await registry().ambientChats(id)).toEqual([{ chat: "oc_room", gen: 1 }]);
    expect(await registry().disableChatAmbient(id, "oc_room")).toMatchObject({ on: false, gen: 2 });
    expect(await registry().disableChatAmbient(id, "oc_room")).toBeNull();
    expect(await registry().ambientChats(id)).toEqual([]);
    // On again: never under a generation it had before.
    expect((await registry().enableChatAmbient(id, "oc_room", "(operator)")).gen).toBe(3);
  });

  it("ends listening in every chat of the app when the app may no longer listen", async () => {
    const id = await app();
    await registry().setFeishuAmbient(id, true);
    await registry().enableChatAmbient(id, "oc_a", "(operator)");
    await registry().enableChatAmbient(id, "oc_b", "(operator)");
    const off = await registry().setFeishuAmbient(id, false);
    expect(off.ended.map((each: { chat: string; gen: number }) => [each.chat, each.gen]).sort()).toEqual([["oc_a", 2], ["oc_b", 2]]);
    expect(await registry().ambientChats(id)).toEqual([]);
  });

  it("keeps what is heard between one hour and seven days, and nothing else", async () => {
    const id = await app();
    await registry().setFeishuAmbient(id, true);
    expect(await registry().enableChatAmbient(id, "oc_room", "(operator)", 60_000)).toBe("bad_retention");
    expect(await registry().enableChatAmbient(id, "oc_room", "(operator)", 8 * 24 * HOUR)).toBe("bad_retention");
    expect((await registry().enableChatAmbient(id, "oc_room", "(operator)", 2 * HOUR)).retention_ms).toBe(2 * HOUR);
  });
});

describe("the system's own lines about recording", () => {
  it("are said in both languages where the chat's is not yet known, and count hours right", () => {
    const both = listeningLine("on", undefined, HOUR);
    expect(both).toMatch(/群聊记录/);
    expect(both).toMatch(/ask an admin/);
    expect(both).toMatch(/kept for 1 hour\b/);
    expect(both).not.toMatch(/1 hours/);
    expect(listeningLine("isOn", false, 24 * HOUR)).toMatch(/kept for 24 hours/);
  });
});

describe("after review of #172", () => {
  it("never turns on again under a generation it was turned off under (#4)", () =>
    within((side) => {
      side.set(ON(4));
      side.set({ on: false, gen: 4, retention_ms: AMBIENT_RETENTION_MS });
      expect(side.set(ON(4))).toBe("late");
      expect(side.listening()).toBe(false);
      expect(side.set(ON(5))).toBe("changed");
    }));

  it("keeps a message taken back before it arrived from ever being kept (low 1)", () =>
    within((side) => {
      side.set(ON(1), ["ou_ann"], NOW - HOUR);
      expect(side.recalled("feishu", "om_early")).toBe(false);
      side.keep(heard("om_early", "should never be kept"), 1, NOW);
      expect(side.counts()).toEqual({ heard: 1, with_words: 0 });
    }));

  it("pages through messages kept in the same millisecond without skipping one (low 2)", () =>
    within((side) => {
      side.set(ON(1), ["ou_ann"], NOW - HOUR);
      side.keep(heard("om_a", "first"), 1, NOW - 60_000);
      side.keep(heard("om_b", "second"), 1, NOW - 60_000);
      side.keep(heard("om_c", "third"), 1, NOW - 60_000);
      const seen: string[] = [];
      let before: string | undefined;
      for (let i = 0; i < 5; i++) {
        const page = side.read("ou_ann", "chat", { limit: 1, ...(before ? { before } : {}) }, NOW);
        seen.unshift(...page.messages.map((each) => each.text));
        if (!page.earlier) break;
        before = page.earlier;
      }
      expect(seen).toEqual(["first", "second", "third"]);
    }));

  it("keeps a chat's retention when it is turned on again without one (#3)", async () => {
    const registry = (env as any).REGISTRY.getByName("global");
    await registry.createTenant("acme", "Acme");
    await registry.setFeishuApp("acme", { app_id: "cli_keep_ret", app_secret: "s", encrypt_key: "k", bot_open_id: "ou_bot" });
    await registry.setFeishuAmbient("cli_keep_ret", true);
    expect((await registry.enableChatAmbient("cli_keep_ret", "oc_r", "(operator)", 72 * HOUR)).retention_ms).toBe(72 * HOUR);
    const again = await registry.enableChatAmbient("cli_keep_ret", "oc_r", "(operator)");
    expect(again).toMatchObject({ retention_ms: 72 * HOUR, fresh: false });
    await registry.disableChatAmbient("cli_keep_ret", "oc_r");
    expect(await registry.enableChatAmbient("cli_keep_ret", "oc_r", "(operator)")).toMatchObject({ retention_ms: AMBIENT_RETENTION_MS, fresh: true });
  });
});

describe("after Codex's review of #172", () => {
  it("reads back to someone only what was written after they came in, by when it was written, however late it arrived (1)", () =>
    within((side) => {
      side.set(ON(1), [], NOW - 5 * HOUR);
      side.joined(["ou_carol"], NOW - 2 * HOUR);
      // Written before she came in, delivered to the bot after: not hers to have read back.
      side.keep(heard("om_late", "written before carol came", "ou_bob", { data: { written_at: NOW - 3 * HOUR } }), 1, NOW - HOUR);
      side.keep(heard("om_after", "written after carol came", "ou_bob", { data: { written_at: NOW - 30 * 60_000 } }), 1, NOW - 29 * 60_000);
      // A message whose writing time is not known is not shown to be after anyone came in.
      side.keep(heard("om_unknown", "no time known", "ou_bob", { data: { unknownTime: true } }), 1, NOW - 20 * 60_000);
      expect(side.read("ou_carol", "chat", {}, NOW).messages.map((each) => each.text)).toEqual(["written after carol came"]);
      // Left and came back: what was written while she was away is not hers either, though it arrived after.
      side.left(["ou_carol"], NOW - 20 * 60_000);
      side.joined(["ou_carol"], NOW - 10 * 60_000);
      side.keep(heard("om_away", "written while she was away", "ou_bob", { data: { written_at: NOW - 15 * 60_000 } }), 1, NOW - 5 * 60_000);
      side.keep(heard("om_rejoined", "written after she came back", "ou_bob", { data: { written_at: NOW - 4 * 60_000 } }), 1, NOW - 3 * 60_000);
      // (She is here again, from coming back: what was written since is hers; what was written while away is not.)
      expect(side.read("ou_carol", "chat", {}, NOW).messages.map((each) => each.text)).toEqual(["written after she came back"]);
    }));

  it("lists to the connector only chats whose group has been told, and turns on by default only where nobody decided (3)", async () => {
    const registry = (env as any).REGISTRY.getByName("global");
    await registry.createTenant("acme", "Acme");
    await registry.setFeishuApp("acme", { app_id: "cli_codex", app_secret: "s", encrypt_key: "k", bot_open_id: "ou_bot" });
    await registry.setFeishuAmbient("cli_codex", true, true);
    const on = await registry.enableChatAmbient("cli_codex", "oc_c1", "(operator)");
    expect(await registry.ambientChats("cli_codex")).toEqual([]);
    await registry.markAmbientAnnounced("cli_codex", "oc_c1", on.gen);
    await registry.markAmbientReady("cli_codex", "oc_c1", on.gen);
    expect(await registry.ambientChats("cli_codex")).toEqual([{ chat: "oc_c1", gen: on.gen }]);
    // Turned off by a person: decided. By default it never comes back.
    await registry.disableChatAmbient("cli_codex", "oc_c1", true);
    expect(await registry.enableChatAmbientByDefault("cli_codex", "oc_c1")).toBe("decided");
    // Turned off by something that happened (the bot taken out): not decided. By default it comes back.
    const two = await registry.enableChatAmbient("cli_codex", "oc_c2", "(operator)");
    await registry.disableChatAmbient("cli_codex", "oc_c2", false);
    expect(await registry.enableChatAmbientByDefault("cli_codex", "oc_c2")).toMatchObject({ on: true, gen: two.gen + 2, by: "(default)", fresh: true });
  });
});

describe("after the outside review of #172", () => {
  it("gives nothing at the very time asked to go back before, when asked by a time (3)", () =>
    within((side) => {
      side.set(ON(1), ["ou_ann"], NOW - HOUR);
      side.keep(heard("om_at", "said at the very moment"), 1, NOW - 30 * 60_000);
      expect(side.read("ou_ann", "chat", { before: new Date(NOW - 30 * 60_000).toISOString() }, NOW).messages).toEqual([]);
    }));

  it("does not let word of someone coming in, arriving after word of them leaving, count them in from before they left (4)", () =>
    within((side) => {
      side.set(ON(1), [], NOW - 5 * HOUR);
      side.left(["ou_dan"], NOW - HOUR);
      // Their coming in at T0, told late, after their leaving at T1.
      side.joined(["ou_dan"], NOW - 2 * HOUR);
      side.keep(heard("om_gone", "said while dan was away", "ou_bob", { data: { written_at: NOW - 30 * 60_000 } }), 1, NOW - 29 * 60_000);
      expect(side.read("ou_dan", "chat", {}, NOW).messages).toEqual([]);
      // Coming back after they left counts from then.
      side.joined(["ou_dan"], NOW - 10 * 60_000);
      side.keep(heard("om_back", "said after dan came back", "ou_bob", { data: { written_at: NOW - 5 * 60_000 } }), 1, NOW - 4 * 60_000);
      expect(side.read("ou_dan", "chat", {}, NOW).messages.map((each) => each.text)).toEqual(["said after dan came back"]);
    }));

  it("empties what is as old as the retention at the very moment it falls due (low 4)", () =>
    within((side) => {
      side.set(ON(1, 2 * HOUR), ["ou_ann"], NOW - 10 * HOUR);
      side.keep(heard("om_due", "due now"), 1, NOW - 2 * HOUR);
      side.purge(side.nextWakeAt()!);
      expect(side.counts()).toEqual({ heard: 1, with_words: 0 });
    }));

  it("leaves each chat's decision as it was when the app may no longer record, so the default comes back where nobody decided (6)", async () => {
    const registry = (env as any).REGISTRY.getByName("global");
    await registry.createTenant("acme", "Acme");
    await registry.setFeishuApp("acme", { app_id: "cli_app_off", app_secret: "s", encrypt_key: "k", bot_open_id: "ou_bot" });
    await registry.setFeishuAmbient("cli_app_off", true, true);
    await registry.enableChatAmbientByDefault("cli_app_off", "oc_by_default");
    await registry.enableChatAmbient("cli_app_off", "oc_by_hand", "(operator)");
    await registry.setFeishuAmbient("cli_app_off", false);
    expect(await registry.chatAmbient("cli_app_off", "oc_by_default")).toMatchObject({ on: false, decided: false });
    expect(await registry.chatAmbient("cli_app_off", "oc_by_hand")).toMatchObject({ on: false, decided: true });
    await registry.setFeishuAmbient("cli_app_off", true, true);
    expect(await registry.enableChatAmbientByDefault("cli_app_off", "oc_by_default")).toMatchObject({ on: true, fresh: true });
  });
});

describe("after Codex's fourth review of #172", () => {
  it("moves when someone came in and when they left only forwards, each on its own, whatever order word of them comes in (2)", () =>
    within((side, store) => {
      const T = NOW - 10 * HOUR;
      side.set(ON(1), [], T);
      // In at 100, out at 200; in again at 500. Word of a coming in at 300 and of a leaving at 400 (between those) comes late.
      side.joined(["ou_eve"], T + 100);
      side.left(["ou_eve"], T + 200);
      side.joined(["ou_eve"], T + 500);
      side.joined(["ou_eve"], T + 300);
      side.left(["ou_eve"], T + 400);
      expect(store.rows("SELECT joined_at, left_at FROM side_chat_members WHERE person = 'ou_eve'")).toEqual([{ joined_at: T + 500, left_at: T + 400 }]);
      side.keep(heard("om_away", "while she was away", "ou_bob", { data: { written_at: T + 450 } }), 1, T + 450);
      side.keep(heard("om_back", "after she came back", "ou_bob", { data: { written_at: T + 550 } }), 1, T + 550);
      expect(side.read("ou_eve", "chat", {}, NOW).messages.map((each) => each.text)).toEqual(["after she came back"]);
    }));
});

describe("the system's own lines about recording, now that it is stopped only by an admin", () => {
  it("tell members to ask an admin, never to say words to stop it", async () => {
    const { listeningLine } = await import("../src/brain/side-chat");
    for (const which of ["on", "isOn"] as const) {
      const line = listeningLine(which, undefined, 24 * 3_600_000);
      expect(line).not.toMatch(/关闭群聊记录|stop recording/);
      expect(line).toMatch(/管理员/);
      expect(line).toMatch(/admin/);
    }
  });
});
