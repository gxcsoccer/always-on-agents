/**
 * Listening in a group (#165), as the chat's Brain does it: what is heard is kept apart and starts
 * nothing; a reply to one of the agent's answers is taken as addressed; the fixed words that turn it
 * off work without the model; and what was heard is read back only through `read_side_chat`, after
 * which the run is one that has read text from outside.
 */
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";

import type { InboundEvent, Target } from "../src/events";
import { AMBIENT_RETENTION_MS } from "../src/registry";
import { call, installFakeModel, message, model, modelCalls, say, wake } from "./helpers";

beforeEach(() => installFakeModel());

const CONSOLE: Target = { connector: "console", address: {} };
const registry = () => (env as any).REGISTRY.getByName("global");
let made = 0;

/** A chat where listening is on: in the registry, and as its Brain was told. */
async function listening(members = ["ou_ann", "ou_bob"]) {
  const n = ++made;
  const app = `cli_amb_brain${n}`;
  const chat = `oc_room${n}`;
  await registry().createTenant("acme", "Acme");
  await registry().setFeishuApp("acme", { app_id: app, app_secret: "s", encrypt_key: "k", bot_open_id: "ou_bot" });
  await registry().setFeishuAmbient(app, true);
  const on = await registry().enableChatAmbient(app, chat, "(operator)");
  const stub = (env as any).BRAIN.getByName(`acme:chat:${chat}`);
  expect(await stub.ambient({ on: true, gen: on.gen, retention_ms: AMBIENT_RETENTION_MS, place: CONSOLE }, members)).toBe("changed");
  return { stub, app, chat, gen: on.gen as number };
}

/** A message heard in the chat: written there by a person to the others, not to the agent. */
const heard = (id: string, text: string, gen: number, over: { by?: string; data?: Record<string, unknown>; session_key?: string } = {}): InboundEvent => ({
  source: "console",
  source_id: id,
  kind: "message",
  session_key: over.session_key ?? "chat",
  principal: { kind: "human", id: over.by ?? "ou_bob", explicit: false },
  text,
  // (When it was written, as the connector gives it.)
  data: { ambient: true, ambient_gen: gen, group: true, written_at: Date.now(), ...over.data },
  reply_to: CONSOLE,
});

const rows = (stub: any, query: string, ...args: unknown[]) => runInDurableObject(stub, (_i: unknown, state: DurableObjectState) => state.storage.sql.exec(query, ...(args as SqlStorageValue[])).toArray());

describe("listening in a group, in the chat's Brain", () => {
  it("says in the chat, in fixed words, that it was turned off, where the connector says the group was told it was on; turning on is announced by the connector", async () => {
    const { stub, gen } = await listening();
    expect(await rows(stub, "SELECT 1 FROM outbox WHERE idem = ?", `listening:${gen}:on`)).toEqual([]);
    expect(await stub.ambient({ on: false, gen: gen + 1, retention_ms: AMBIENT_RETENTION_MS }, [], { told: true })).toBe("changed");
    const [off] = await rows(stub, "SELECT text FROM outbox WHERE idem = ?", `listening:${gen + 1}:off`);
    expect(String(off.text)).toMatch(/群聊记录已关闭/);
    expect(String(off.text)).toMatch(/Recording is off/);
    // Word of the same state again, or of an earlier one, says nothing more.
    expect(await stub.ambient({ on: false, gen: gen + 1, retention_ms: AMBIENT_RETENTION_MS }, [])).toBe("same");
    expect(await stub.ambient({ on: true, gen, retention_ms: AMBIENT_RETENTION_MS }, [])).toBe("late");
  });

  it("keeps what it hears apart from the inbox, and starts no run for it", async () => {
    const { stub, gen } = await listening();
    expect(await stub.hear(heard("om_1", "the release slips to Friday", gen))).toEqual({ heard: true });
    await wake(stub);
    expect(modelCalls).toHaveLength(0);
    expect(await rows(stub, "SELECT * FROM inbox")).toEqual([]);
    expect((await stub.inspect()).heard).toEqual({ heard: 1, with_words: 1 });
  });

  it("takes nothing heard under another generation, nor anything while it is off", async () => {
    const { stub, gen } = await listening();
    expect(await stub.hear(heard("om_1", "from before", gen - 1))).toEqual({ heard: false });
    await stub.ambient({ on: false, gen: gen + 1, retention_ms: AMBIENT_RETENTION_MS }, []);
    expect(await stub.hear(heard("om_2", "after", gen + 1))).toEqual({ heard: false });
    expect((await stub.inspect()).heard).toEqual({ heard: 0, with_words: 0 });
  });

  it("takes a reply to one of its own answers as addressed, with what the connector found of it as such, but never by a question's code", async () => {
    const { stub, gen } = await listening();
    await rows(stub, "INSERT INTO sessions (id, session_key, created_at, updated_at) VALUES ('s_chat', 'chat', 1, 1)");
    await rows(stub, "INSERT INTO said (outbox_id, run_id, session_id, text, sent_at, reads, receipt_subject) VALUES (900, 'earlier', 's_chat', 'Friday works', 1, '[]', 'console:message:om_answer')");
    model.replies([call("send_message", { text: "noted" })], [say("")]);
    const reply = heard("om_2", "and the notes?", gen, { by: "ou_ann", data: { parent_subject: "console:message:om_answer", if_addressed: { group: true, route_by_code: true, replies_to: "console:message:om_answer", replied_directly: true, origin: { app_id: "x" } } } });
    expect(await stub.hear(reply)).toMatchObject({ addressed: true, accepted: true, duplicate: false });
    const [row] = await rows(stub, "SELECT principal, data FROM inbox WHERE source_id = 'om_2'");
    expect(JSON.parse(String(row.principal))).toMatchObject({ id: "ou_ann", explicit: true });
    const data = JSON.parse(String(row.data));
    expect(data).toMatchObject({ replied_to_agent: true, replies_to: "console:message:om_answer", group: true });
    expect(data.route_by_code).toBeUndefined();
    expect(data.ambient).toBeUndefined();
    await wake(stub);
    expect(modelCalls).toHaveLength(2);
    expect((await stub.inspect()).heard).toEqual({ heard: 0, with_words: 0 });
  });

  it("does not take a reply to a question card, or to anything that is not one of its answers here, as addressed", async () => {
    const { stub, gen } = await listening();
    await rows(stub, "INSERT INTO outbox (idem, run_id, target, text, status, next_at, created_at, ask, receipt) VALUES ('ask:q1', NULL, ?, 'approve?', 'sent', 1, 1, '{}', ?)", JSON.stringify(CONSOLE), JSON.stringify({ subject: "console:message:om_card", holder: "h" }));
    // Even where what was delivered is on record as said here: a question card is not an answer to reply to.
    await rows(stub, "INSERT INTO sessions (id, session_key, created_at, updated_at) VALUES ('s_chat', 'chat', 1, 1)");
    await rows(stub, "INSERT INTO said (outbox_id, run_id, session_id, text, sent_at, reads, receipt_subject) VALUES (901, 'earlier', 's_chat', 'approve?', 1, '[]', 'console:message:om_card')");
    expect(await stub.hear(heard("om_3", "ok", gen, { data: { parent_subject: "console:message:om_card", if_addressed: { group: true } } }))).toEqual({ heard: true });
    expect(await stub.hear(heard("om_4", "agreed", gen, { data: { parent_subject: "console:message:om_someone", if_addressed: { group: true } } }))).toEqual({ heard: true });
    expect(await rows(stub, "SELECT * FROM inbox")).toEqual([]);
  });

  it("empties what was heard when a message is taken back, and keeps who comes and goes", async () => {
    const { stub, gen } = await listening(["ou_ann"]);
    await stub.hear(heard("om_1", "oops", gen));
    expect(await stub.heardRecalled("console", "om_1")).toBe(true);
    expect((await stub.inspect()).heard).toEqual({ heard: 1, with_words: 0 });
    await stub.heardMembers({ joined: ["ou_carol"], left: ["ou_ann"] });
    expect((await rows(stub, "SELECT person FROM side_chat_members WHERE left_at IS NULL OR joined_at > left_at ORDER BY person")).map((each: any) => each.person)).toEqual(["ou_carol"]);
  });

  it("answers a member's fixed words to stop as its connector settled them, without the model, and empties what was heard", async () => {
    const { stub, app, chat, gen } = await listening();
    await stub.hear(heard("om_1", "something said", gen));
    // (The connector turned it off in the registry and told this Brain, before passing the words on: see wordsOff.)
    const ended = await registry().disableChatAmbient(app, chat, true, gen);
    await stub.ambient({ on: false, gen: ended.gen, retention_ms: AMBIENT_RETENTION_MS }, []);
    const off = message("关闭群聊记录", { session_key: "chat", user: "ou_bob", data: { group: true, origin: { app_id: app, tenant_key: "t" }, listening_words: "off", listening_stop: { on: false, gen: gen + 1, retention_ms: AMBIENT_RETENTION_MS, ended: true } } });
    await stub.ingest(off);
    await wake(stub);
    expect(modelCalls).toHaveLength(0);
    expect((await stub.inspect()).heard).toEqual({ heard: 1, with_words: 0 });
    const [said] = await rows(stub, "SELECT text FROM outbox WHERE idem = ?", `listening:${gen + 1}:off`);
    expect(String(said.text)).toMatch(/群聊记录已关闭/);
    expect((await rows(stub, "SELECT status FROM inbox WHERE source_id = ?", off.source_id))[0].status).toBe("done");
  });

  it("answers stop words with how recording stands under the later generation: its own, or the one they were settled under", async () => {
    const { stub, app, gen } = await listening();
    const stop = (id: string, settled: Record<string, unknown>) => message("关闭群聊记录", { source_id: id, session_key: "chat", user: "ou_bob", data: { group: true, origin: { app_id: app, tenant_key: "t" }, listening_words: "off", listening_stop: { retention_ms: AMBIENT_RETENTION_MS, ...settled } } });
    // (Told of a later generation than the words were settled under: that one stands, and it is on.)
    await stub.ingest(stop("om_old", { on: false, gen: gen - 1, ended: true }));
    // (Settled under a later generation than it was told of, on and not ended: that one stands.)
    await stub.ambient({ on: false, gen: gen + 1, retention_ms: AMBIENT_RETENTION_MS }, []);
    await stub.ingest(stop("om_new", { on: true, gen: gen + 2, ended: false }));
    await wake(stub);
    expect(modelCalls).toHaveLength(0);
    const said = await rows(stub, "SELECT idem, text FROM outbox WHERE idem LIKE 'listening:said:%' ORDER BY id");
    expect(said.map((each: any) => String(each.text))).toEqual([expect.stringMatching(/群聊记录开着/), expect.stringMatching(/群聊记录开着/)]);
    expect(await rows(stub, "SELECT idem FROM outbox WHERE idem LIKE 'listening:%:off%'")).toEqual([]);
  });

  describe("stop words are answered with how recording stands by one rule: the later generation, then off over on, then the later configuration", () => {
    const H = 3_600_000;
    const stop = (app: string, settled: Record<string, unknown>) => message("关闭群聊记录", { session_key: "chat", user: "ou_bob", data: { group: true, origin: { app_id: app, tenant_key: "t" }, listening_words: "off", listening_stop: { ended: false, ...settled } } });
    const said = async (stub: any) => (await rows(stub, "SELECT text FROM outbox WHERE idem LIKE 'listening:said:%'")).map((each: any) => String(each.text));

    it("the connector's, of a configuration changed since this Brain was told", async () => {
      const { stub, app, gen } = await listening();
      await stub.ingest(stop(app, { on: true, gen, conf: 1, retention_ms: 72 * H }));
      await wake(stub);
      expect(await said(stub)).toEqual([expect.stringMatching(/保留 72 小时/)]);
    });

    it("this Brain's, told of a configuration changed since the connector read it", async () => {
      const { stub, app, gen } = await listening();
      await stub.ambient({ on: true, gen, conf: 2, retention_ms: 72 * H }, []);
      await stub.ingest(stop(app, { on: true, gen, conf: 1, retention_ms: 24 * H }));
      await wake(stub);
      expect(await said(stub)).toEqual([expect.stringMatching(/保留 72 小时/)]);
    });

    it("off, of the same generation, whichever says so: this Brain turned off by itself before #179 while the registry kept it", async () => {
      const { stub, app, gen } = await listening();
      await stub.ambient({ on: false, gen, retention_ms: 24 * H }, []);
      await stub.ingest(stop(app, { on: true, gen, conf: 5, retention_ms: 24 * H }));
      await wake(stub);
      expect(await said(stub)).toEqual([expect.stringMatching(/没有开启群聊记录/)]);
    });

    it("this Brain's, over a snapshot from before configurations were said, of the same generation", async () => {
      const { stub, app, gen } = await listening();
      await stub.ingest(stop(app, { on: true, gen, retention_ms: 72 * H }));
      await wake(stub);
      expect(await said(stub)).toEqual([expect.stringMatching(/保留 24 小时/)]);
    });
  });

  it("does not turn itself off on the words alone: the connector, going by the registry, decides that (#179)", async () => {
    const { stub, app, chat, gen } = await listening();
    await stub.ingest(message("关闭群聊记录", { session_key: "chat", user: "ou_bob", data: { group: true, origin: { app_id: app, tenant_key: "t" }, listening_words: "off" } }));
    await wake(stub);
    expect(modelCalls).toHaveLength(0);
    expect((await stub.inspect()).listening).toMatchObject({ on: true, gen });
    expect(await registry().chatAmbient(app, chat)).toMatchObject({ on: true, gen });
    expect((await stub.inspect()).outbox.some((each: any) => /群聊记录开着/.test(each.text))).toBe(true);
  });

  it("takes the fixed words only as its connector found them, not from the text it was given (#178)", async () => {
    const { stub, gen } = await listening();
    model.replies([say("")]);
    await stub.ingest(message("stop recording", { session_key: "chat", user: "ou_bob", data: { group: true } }));
    await wake(stub);
    expect(modelCalls).toHaveLength(1);
    expect((await stub.inspect()).listening).toMatchObject({ on: true, gen });
  });

  it("answers its fixed words for how it stands, without the model", async () => {
    const { stub } = await listening();
    await stub.ingest(message("群聊记录状态", { session_key: "chat", user: "ou_bob", data: { group: true, listening_words: "status" } }));
    await wake(stub);
    expect(modelCalls).toHaveLength(0);
    expect((await stub.inspect()).outbox.some((each: any) => /群聊记录开着/.test(each.text))).toBe(true);
  });

  it("reads back what was heard only through read_side_chat, to the one person who asked, and from then on the run has read text from outside", async () => {
    const { stub, gen } = await listening(["ou_ann", "ou_bob"]);
    await stub.hear(heard("om_1", "let's move the review to Thursday", gen));
    model.replies([call("read_side_chat", { query: null, before: null, limit: null })], [call("memory_write", { path: "notes/review.md", content: "Thursday" })], [call("send_message", { text: "Thursday" })], [say("")]);
    await stub.ingest(message("刚才说的评审改到哪天了？", { session_key: "chat", user: "ou_ann", data: { group: true } }));
    await wake(stub);
    expect(modelCalls[0].tools.some((tool: any) => tool.name === "read_side_chat")).toBe(true);
    const outputs = modelCalls[2].input.filter((item: any) => item.type === "function_call_output").map((item: any) => JSON.parse(item.output));
    expect(outputs[0].messages).toEqual([expect.objectContaining({ by: "ou_bob", text: "let's move the review to Thursday" })]);
    expect(outputs[1].error).toMatch(/read text from outside/);
    // What it gave is not kept once the run is over.
    expect(JSON.stringify(await rows(stub, "SELECT item FROM items"))).not.toContain("move the review");
  });

  it("does not offer read_side_chat where listening is off", async () => {
    const { stub, gen } = await listening();
    await stub.ambient({ on: false, gen: gen + 1, retention_ms: AMBIENT_RETENTION_MS }, []);
    model.replies([say("")]);
    await stub.ingest(message("hello", { session_key: "chat", user: "ou_ann", data: { group: true } }));
    await wake(stub);
    expect(modelCalls[0].tools.some((tool: any) => tool.name === "read_side_chat")).toBe(false);
  });
});

describe("after review of #172, in the chat's Brain", () => {
  it("lets a run read what was heard more than once in it: with other words, or on from where it stopped (#1)", async () => {
    const { stub, gen } = await listening(["ou_ann", "ou_bob"]);
    await stub.hear(heard("om_1", "older: the venue is room 3", gen));
    await stub.hear(heard("om_2", "newer: the time is Thursday", gen));
    model.replies([call("read_side_chat", { query: null, before: null, limit: 1 })], [call("read_side_chat", { query: "venue", before: null, limit: null })], [say("")]);
    await stub.ingest(message("刚才定了什么？", { session_key: "chat", user: "ou_ann", data: { group: true } }));
    await wake(stub);
    expect(modelCalls[1].tools.some((tool: any) => tool.name === "read_side_chat")).toBe(true);
    const outputs = modelCalls[2].input.filter((item: any) => item.type === "function_call_output").map((item: any) => JSON.parse(item.output));
    expect(outputs[0].earlier).toMatch(/^c\d+\.\d+$/);
    expect(outputs[1].error).toBeUndefined();
    expect(outputs[1].messages.map((each: any) => each.text)).toEqual(["older: the venue is room 3"]);
  });

  it("does not take a reply to its answer, without a mention, as the fixed words about recording (#7)", async () => {
    const { stub, gen } = await listening();
    await rows(stub, "INSERT INTO sessions (id, session_key, created_at, updated_at) VALUES ('s_chat', 'chat', 1, 1)");
    await rows(stub, "INSERT INTO said (outbox_id, run_id, session_id, text, sent_at, reads, receipt_subject) VALUES (902, 'earlier', 's_chat', 'Done', 1, '[]', 'console:message:om_done')");
    model.replies([say("")]);
    await stub.hear(heard("om_status", "listening", gen, { by: "ou_ann", data: { parent_subject: "console:message:om_done", if_addressed: { group: true } } }));
    await wake(stub);
    expect(modelCalls).toHaveLength(1);
  });

  it("says nothing in the chat where turning on is undone because the group could not be told (#3)", async () => {
    const { stub, gen } = await listening();
    expect(await stub.ambient({ on: false, gen: gen + 1, retention_ms: AMBIENT_RETENTION_MS }, [])).toBe("changed");
    expect(await rows(stub, "SELECT 1 FROM outbox WHERE idem LIKE 'listening:%'")).toEqual([]);
  });

  it("brings the registry round to off where a member turned it off and the registry could not be told then (#4)", async () => {
    const { stub, app, chat, gen } = await listening();
    // Off here, under the same generation, as when the registry could not be reached.
    await stub.ambient({ on: false, gen, retention_ms: AMBIENT_RETENTION_MS }, []);
    expect(await registry().chatAmbient(app, chat)).toMatchObject({ on: true, gen });
    // The connector, going by the registry, still passes on what it hears: that is the sign.
    expect(await stub.hear(heard("om_x", "still coming", gen, { data: { origin: { app_id: app, tenant_key: "t" } } }))).toEqual({ heard: false });
    expect(await registry().chatAmbient(app, chat)).toMatchObject({ on: false, gen: gen + 1 });
  });
});

describe("after Codex's fifth review of #172, in the chat's Brain", () => {
  it("takes how long to keep what is heard only from word at least as new as what it has, within one generation (1)", async () => {
    const { stub, gen } = await listening();
    expect(await stub.ambient({ on: true, gen, retention_ms: 3_600_000, conf: 3 }, [])).toBe("same");
    // Older word of the same generation, come late: kept as it was.
    await stub.ambient({ on: true, gen, retention_ms: 48 * 3_600_000, conf: 2 }, []);
    expect((await stub.inspect()).listening).toMatchObject({ retention_ms: 3_600_000 });
  });
});

describe("after the external review of #172 at 738759e", () => {
  it("brings its clearing forward where how long it keeps what is heard is shortened (4)", async () => {
    const { stub, gen } = await listening();
    await stub.hear(heard("om_short", "kept a week", gen));
    const week = await runInDurableObject(stub, (_i: unknown, state: DurableObjectState) => state.storage.getAlarm());
    await runInDurableObject(stub, (_i: unknown, state: DurableObjectState) => state.storage.setAlarm(Date.now() + 7 * 24 * 3_600_000));
    expect(await stub.ambient({ on: true, gen, retention_ms: 3_600_000, conf: 5 })).toBe("same");
    const alarm = await runInDurableObject(stub, (_i: unknown, state: DurableObjectState) => state.storage.getAlarm());
    expect(week).not.toBeNull();
    expect(alarm).toBeLessThanOrEqual(Date.now() + 3_600_000);
  });
});
