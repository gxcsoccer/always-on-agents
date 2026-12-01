/**
 * The scope of proactive replies, changed in the group by a member who mentions the agent (#165 step 2,
 * docs/design/proactive-reply.zh-CN.md §2.2): only from this run's own request, by the one who made it, with
 * a real mention the connector verified; worked out by a call that sees only the scope in force and their own words.
 */
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { normalize } from "../src/connectors/feishu";
import type { InboundEvent, Target } from "../src/events";
import { AMBIENT_RETENTION_MS, type FeishuApp } from "../src/registry";
import { call, installFakeModel, message, model, modelCalls, say, wake } from "./helpers";

beforeEach(() => installFakeModel());

const CONSOLE: Target = { connector: "console", address: {} };
const registry = () => (env as any).REGISTRY.getByName("global");
const rows = (stub: any, query: string, ...args: unknown[]) => runInDurableObject(stub, (_i: unknown, state: DurableObjectState) => state.storage.sql.exec(query, ...(args as SqlStorageValue[])).toArray());
let made = 0;

/** A chat where recording is on, in the registry and as its Brain was told. */
async function recorded() {
  const n = ++made;
  const app = `cli_scope${n}`;
  const chat = `oc_scope${n}`;
  await registry().createTenant("acme", "Acme");
  await registry().setFeishuApp("acme", { app_id: app, app_secret: "s", encrypt_key: "k", bot_open_id: "ou_bot" });
  await registry().setFeishuAmbient(app, true);
  const on = await registry().enableChatAmbient(app, chat, "(operator)");
  const stub = (env as any).BRAIN.getByName(`acme:chat:${chat}`);
  await stub.ambient({ on: true, gen: on.gen, retention_ms: AMBIENT_RETENTION_MS, place: CONSOLE }, ["ou_ann", "ou_bob"]);
  return { app, chat, stub };
}

/** A member's message to the agent in the group, mentioning it, as the connector marks one. */
const mention = (app: string, text: string, over: { user?: string; id?: string; data?: Record<string, unknown> } = {}): InboundEvent =>
  message(text, { user: over.user ?? "ou_ann", session_key: "chat", ...(over.id ? { source_id: over.id } : {}), data: { group: true, origin: { app_id: app, tenant_key: "t" }, mentioned_agent: true, own_text: text, ...over.data } });

const offered = (at = 0) => (modelCalls[at].tools as { name: string }[]).map((each) => each.name);
const outputs = () => modelCalls.flatMap((each: any) => each.input.filter((item: any) => item.type === "function_call_output").map((item: any) => JSON.parse(item.output)));

describe("the scope of proactive replies, changed in the group", () => {
  it("is changed by the member who asks, from their own words, and the group is told in fixed words", async () => {
    const { app, chat, stub } = await recorded();
    model.replies([call("reply_scope_set", {})], [say(JSON.stringify({ action: "set", goal: "只在有人问部署的事时插话" }))], [say("")]);
    await stub.ingest(mention(app, "以后只在有人问部署的事时插话"));
    await wake(stub);
    expect(offered()).toContain("reply_scope_set");
    expect(await registry().ambientConfig(app, chat)).toMatchObject({ goal: "只在有人问部署的事时插话" });
    // The call that worked it out saw the scope in force and their own words, and nothing of the conversation.
    const isolated = JSON.stringify(modelCalls[1]);
    expect(isolated).toContain("以后只在有人问部署的事时插话");
    expect(modelCalls[1].tools ?? []).toEqual([]);
    const told = (await rows(stub, "SELECT text FROM outbox WHERE idem LIKE 'reply-scope:%'")).map((each: any) => String(each.text));
    expect(told).toEqual([expect.stringMatching(/只在有人问部署的事时插话/)]);
    expect(outputs().at(-1)).toMatchObject({ ok: true, scope: "只在有人问部署的事时插话" });
  });

  it("is kept as it is where they did not ask for a change, whatever was quoted or said before", async () => {
    const { app, chat, stub } = await recorded();
    await registry().setFeishuAmbientSpeak(app, { goal: "运维定的范围" });
    model.replies([call("reply_scope_set", {})], [say(JSON.stringify({ action: "keep", goal: null }))], [say("")]);
    await stub.ingest(mention(app, "现在主动回复的范围是什么？", { data: { replies_to: "feishu:message:om_old_proposal" } }));
    await wake(stub);
    expect(await registry().ambientConfig(app, chat)).toMatchObject({ goal: "运维定的范围" });
    expect((await rows(stub, "SELECT text FROM outbox WHERE idem LIKE 'reply-scope:%'")).map((each: any) => String(each.text))).toEqual([expect.stringMatching(/运维定的范围/)]);
  });

  it("goes back to the app's own where they ask for that", async () => {
    const { app, chat, stub } = await recorded();
    await registry().setFeishuAmbientSpeak(app, { goal: "应用的范围" });
    model.replies([call("reply_scope_set", {})], [say(JSON.stringify({ action: "set", goal: "本群的范围" }))], [say("")]);
    await stub.ingest(mention(app, "以后只回答本群的范围"));
    await wake(stub);
    expect(await registry().ambientConfig(app, chat)).toMatchObject({ goal: "本群的范围" });
    model.replies([call("reply_scope_set", {})], [say(JSON.stringify({ action: "default", goal: null }))], [say("")]);
    await stub.ingest(mention(app, "恢复默认范围"));
    await wake(stub);
    expect(await registry().ambientConfig(app, chat)).toMatchObject({ goal: "应用的范围" });
  });

  it("is not offered to a run whose messages did not mention the agent, nor to one of several people", async () => {
    const { app, stub } = await recorded();
    model.replies([say("")]);
    await stub.ingest(message("以后只在有人问部署的事时插话", { user: "ou_ann", session_key: "chat", data: { group: true, origin: { app_id: app, tenant_key: "t" }, replied_to_agent: true, own_text: "以后只在有人问部署的事时插话" } }));
    await wake(stub);
    expect(offered()).not.toContain("reply_scope_set");
    model.replies([say("")]);
    await stub.ingest(mention(app, "改一下范围", { user: "ou_ann" }));
    await stub.ingest(mention(app, "我也同意", { user: "ou_bob" }));
    await wake(stub);
    expect(offered(1)).not.toContain("reply_scope_set");
  });

  it("is changed once for one request, however often it is asked for in it", async () => {
    const { app, chat, stub } = await recorded();
    model.replies([call("reply_scope_set", {})], [say(JSON.stringify({ action: "set", goal: "第一次" }))], [call("reply_scope_set", {})], [say("")]);
    await stub.ingest(mention(app, "以后只回答第一次的事", { id: "om_once" }));
    await wake(stub);
    expect(await registry().ambientConfig(app, chat)).toMatchObject({ goal: "第一次" });
    // (The second call is answered with what the first did; the model was not asked again.)
    expect(modelCalls).toHaveLength(4);
    expect(outputs().at(-1)).toMatchObject({ ok: true, scope: "第一次", again: true });
  });

  it("is not changed in a run that has read what was heard here: what others said cannot move it", async () => {
    const { app, chat, stub } = await recorded();
    model.replies([call("read_side_chat", { query: null, before: null, limit: null })], [call("reply_scope_set", {})], [say("")]);
    await stub.ingest(mention(app, "看看刚才大家说了什么，按那个改一下范围"));
    await wake(stub);
    expect(await registry().ambientConfig(app, chat)).toMatchObject({ goal: null });
    expect(outputs().at(-1).error).toBeDefined();
  });

  it("refuses a worked-out scope that is not one, and changes nothing", async () => {
    const { app, chat, stub } = await recorded();
    model.replies([call("reply_scope_set", {})], [say("not json")], [say("")]);
    await stub.ingest(mention(app, "以后少说话"));
    await wake(stub);
    expect(await registry().ambientConfig(app, chat)).toMatchObject({ goal: null });
    expect(outputs().at(-1).error).toBeDefined();
  });
});

describe("the connector's word that a message mentioned the agent, with the sender's own words", () => {
  const APP: FeishuApp = { app_id: "cli_marks", tenant: "acme", app_secret: "s", encrypt_key: "k", verification_token: "v", bot_open_id: "ou_bot", token: null, token_expires_at: null, transport: "webhook", oauth_v2: 0, oauth_offline: 0 };
  const bot = { key: "@_user_1", id: { open_id: "ou_bot" }, name: "Bot", mentioned_type: "bot", tenant_key: "t" };
  const envelope = (message: Record<string, unknown>) => ({
    schema: "2.0",
    header: { event_id: "ev_marks", event_type: "im.message.receive_v1", app_id: APP.app_id, tenant_key: "t", token: "v" },
    event: { sender: { sender_type: "user", tenant_key: "t", sender_id: { open_id: "ou_ann" } }, message: { message_id: "om_marks", chat_id: "oc_marks", chat_type: "group", message_type: "text", create_time: "1764500000000", ...message } },
  });

  it("is given only where the message mentions this bot", () => {
    const addressed = normalize(APP, envelope({ content: JSON.stringify({ text: "@_user_1 以后只在有人问部署的事时插话" }), mentions: [bot] }));
    expect(addressed?.event.data).toMatchObject({ mentioned_agent: true, own_text: "以后只在有人问部署的事时插话" });
    // A reply to one of its answers, without mentioning it, is heard (and, where it is taken as addressed, without the mark).
    const heard = normalize(APP, envelope({ content: JSON.stringify({ text: "以后只在有人问部署的事时插话" }), mentions: [], parent_id: "om_answer" }), new Map([["oc_marks", 1]]));
    expect(heard?.event.data?.mentioned_agent).toBeUndefined();
    expect((heard?.event.data?.if_addressed as Record<string, unknown> | undefined)?.mentioned_agent).toBeUndefined();
  });

  it("carries no own words from a post with anything but plain words in it", () => {
    const post = normalize(APP, envelope({ message_type: "post", content: JSON.stringify({ zh_cn: { title: "", content: [[{ tag: "at", user_id: "@_user_1" }, { tag: "code_block", language: "", text: "以后只回答部署的事" }]] } }), mentions: [bot] }));
    expect(post?.event.data?.mentioned_agent).toBe(true);
    expect(post?.event.data?.own_text).toBeUndefined();
  });
});

describe("after Codex's review of #199", () => {
  /** The isolated call, as the model answers it, with something done just before it answers. */
  function meanwhile(during: () => Promise<unknown>) {
    const real = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if (JSON.parse(String(init?.body ?? "{}")).text?.format) await during();
      return real(input, init);
    });
  }

  it("does not write a scope worked out against what changed meanwhile: recording turned off, or on again, or the app's scope", async () => {
    for (const change of ["off", "again", "app"] as const) {
      const { app, chat, stub } = await recorded();
      meanwhile(async () => {
        if (change === "app") return registry().setFeishuAmbientSpeak(app, { goal: "应用新定的范围" });
        await registry().disableChatAmbient(app, chat);
        if (change === "again") await registry().enableChatAmbient(app, chat, "(operator)");
      });
      model.replies([call("reply_scope_set", {})], [say(JSON.stringify({ action: "set", goal: "过时的范围" }))], [say("")]);
      await stub.ingest(mention(app, "以后只回答过时的事"));
      await wake(stub);
      expect((await registry().ambientConfig(app, chat))?.goal ?? null, change).not.toBe("过时的范围");
      expect(outputs().at(-1), change).toMatchObject({ ok: false, changed: false });
      installFakeModel();
    }
  });

  it("answers the same request again from what was decided the first time, without asking the model, also a decision to keep it", async () => {
    const { app, chat, stub } = await recorded();
    model.replies([call("reply_scope_set", {})], [say(JSON.stringify({ action: "keep", goal: null }))], [call("reply_scope_set", {})], [say("")]);
    await stub.ingest(mention(app, "现在范围是什么", { id: "om_keep_twice" }));
    await wake(stub);
    expect(modelCalls).toHaveLength(4);
    expect(await registry().ambientConfig(app, chat)).toMatchObject({ goal: null });
  });

  it("tells the group from what was decided, where a request comes back after it was written and before it was told", async () => {
    const { app, chat, stub } = await recorded();
    const now = await registry().ambientConfig(app, chat);
    // (Decided and written, as before the Brain went away.)
    await registry().decideChatGoal(app, chat, "om_after_recovery", { action: "set", goal: "恢复前定下的范围" }, now, "ou_ann");
    model.replies([call("reply_scope_set", {})], [say("")]);
    await stub.ingest(mention(app, "以后只回答恢复前定下的范围", { id: "om_after_recovery" }));
    await wake(stub);
    expect(modelCalls).toHaveLength(2);
    expect((await rows(stub, "SELECT text FROM outbox WHERE idem LIKE 'reply-scope:%'")).map((each: any) => String(each.text))).toEqual([expect.stringMatching(/恢复前定下的范围/)]);
  });

  it("does not ask the model where today's allowance here is spent", async () => {
    const { app, chat, stub } = await recorded();
    // (Spent by this run's own call: 15 tokens over what was left.)
    await runInDurableObject(stub, (_i: unknown, state: DurableObjectState) => state.storage.sql.exec("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", `tokens:${new Date().toISOString().slice(0, 10)}`, String(2_000_000 - 10)));
    model.replies([call("reply_scope_set", {})], [say("")]);
    await stub.ingest(mention(app, "以后只回答部署的事"));
    await wake(stub);
    expect(modelCalls).toHaveLength(1);
    expect(await registry().ambientConfig(app, chat)).toMatchObject({ goal: null });
  });
});

describe("after Codex's review of #199, in the connector", () => {
  const APP: FeishuApp = { app_id: "cli_marks2", tenant: "acme", app_secret: "s", encrypt_key: "k", verification_token: "v", bot_open_id: "ou_bot", token: null, token_expires_at: null, transport: "webhook", oauth_v2: 0, oauth_offline: 0 };
  const bot = { key: "@_user_1", id: { open_id: "ou_bot" }, name: "Bot", mentioned_type: "bot", tenant_key: "t" };
  const carol = { key: "@_user_2", id: { open_id: "ou_carol" }, name: "Carol", mentioned_type: "user", tenant_key: "t" };
  const envelope = (message: Record<string, unknown>) => ({
    schema: "2.0",
    header: { event_id: "ev_marks2", event_type: "im.message.receive_v1", app_id: APP.app_id, tenant_key: "t", token: "v" },
    event: { sender: { sender_type: "user", tenant_key: "t", sender_id: { open_id: "ou_ann" } }, message: { message_id: "om_marks2", chat_id: "oc_marks2", chat_type: "group", message_type: "text", create_time: "1764500000000", ...message } },
  });

  it("takes no own words from plain text that mentions anyone but the agent, as from a post", () => {
    const got = normalize(APP, envelope({ content: JSON.stringify({ text: "@_user_1 按 @_user_2 说的改范围" }), mentions: [bot, carol] }));
    expect(got?.event.data).toMatchObject({ mentioned_agent: true });
    expect(got?.event.data?.own_text).toBeUndefined();
  });

  it("takes no own words that would have to be cut short", () => {
    const got = normalize(APP, envelope({ content: JSON.stringify({ text: `@_user_1 ${"范".repeat(2_001)}` }), mentions: [bot] }));
    expect(got?.event.data?.own_text).toBeUndefined();
  });
});

describe("after Codex's second review of #199: the decision on record is what every answer comes from", () => {
  const audits = (stub: any) => rows(stub, "SELECT action FROM audit WHERE action = 'reply_scope.changed'");
  const receipts = async (stub: any) => (await rows(stub, "SELECT text FROM outbox WHERE idem LIKE 'reply-scope:%'")).map((each: any) => String(each.text));

  it("is not offered where any message of theirs in the run that mentions the agent does not carry all they wrote", async () => {
    const { app, stub } = await recorded();
    model.replies([say("")]);
    await stub.ingest(mention(app, "以后只回答部署的事"));
    await stub.ingest(message("（很长的一段，最后改口说不用改了）", { user: "ou_ann", session_key: "chat", data: { group: true, origin: { app_id: app, tenant_key: "t" }, mentioned_agent: true } }));
    await wake(stub);
    expect(offered()).not.toContain("reply_scope_set");
  });

  it("tells the group, once, from what was decided, with the scope as it was decided, also where recording was turned off since or the scope changed again", async () => {
    const { app, chat, stub } = await recorded();
    const now = await registry().ambientConfig(app, chat);
    await registry().decideChatGoal(app, chat, "om_decided", { action: "set", goal: "只聊日程" }, now, "ou_ann");
    await registry().decideChatGoal(app, chat, "om_later", { action: "set", goal: "只聊设备" }, await registry().ambientConfig(app, chat), "ou_bob");
    await registry().disableChatAmbient(app, chat);
    model.replies([call("reply_scope_set", {})], [call("reply_scope_set", {})], [say("")]);
    await stub.ingest(mention(app, "以后只聊日程", { id: "om_decided" }));
    await wake(stub);
    expect(modelCalls).toHaveLength(3);
    expect(await receipts(stub)).toEqual([expect.stringMatching(/只聊日程/)]);
    expect(await audits(stub)).toHaveLength(1);
  });

  it("answers nothing from a decision on record that someone else's message made", async () => {
    const { app, chat, stub } = await recorded();
    await registry().decideChatGoal(app, chat, "om_theirs", { action: "set", goal: "别人定的" }, await registry().ambientConfig(app, chat), "ou_bob");
    model.replies([call("reply_scope_set", {})], [say("")]);
    await stub.ingest(mention(app, "以后只回答别人定的", { id: "om_theirs", user: "ou_ann" }));
    await wake(stub);
    expect(outputs().at(-1).error).toBeDefined();
    expect(await receipts(stub)).toEqual([]);
  });

  it("counts what the call spent also where what it answered is refused here", async () => {
    const { app, chat, stub } = await recorded();
    model.replies([call("reply_scope_set", {})], [say(JSON.stringify({ action: "set", goal: "长".repeat(501) }))], [say("")]);
    await stub.ingest(mention(app, "以后范围写长一点"));
    await wake(stub);
    expect(await registry().ambientConfig(app, chat)).toMatchObject({ goal: null });
    const spent = (await rows(stub, "SELECT value FROM meta WHERE key = ?", `tokens:${new Date().toISOString().slice(0, 10)}`))[0]?.value;
    // (Three calls of 15 each: the run's two and the one that worked it out.)
    expect(Number(spent)).toBe(45);
  });
});

describe("after Codex's third review of #199", () => {
  const audits = (stub: any) => rows(stub, "SELECT action FROM audit WHERE action = 'reply_scope.changed'");
  const receipts = async (stub: any) => (await rows(stub, "SELECT text FROM outbox WHERE idem LIKE 'reply-scope:%'")).map((each: any) => String(each.text));

  it("answers a decision on record also where this Brain was told since that recording is off", async () => {
    const { app, chat, stub } = await recorded();
    const now = await registry().ambientConfig(app, chat);
    await registry().decideChatGoal(app, chat, "om_decided_off", { action: "set", goal: "只聊排期" }, now, "ou_ann");
    const ended = await registry().disableChatAmbient(app, chat);
    await stub.ambient({ on: false, gen: ended.gen, retention_ms: AMBIENT_RETENTION_MS }, []);
    model.replies([call("reply_scope_set", {})], [say("")]);
    await stub.ingest(mention(app, "以后只聊排期", { id: "om_decided_off" }));
    await wake(stub);
    expect(await receipts(stub)).toEqual([expect.stringMatching(/只聊排期/)]);
    expect(await audits(stub)).toHaveLength(1);
  });

  it("does not say it was done, nor record it, where the group could not be told", async () => {
    const { app, stub } = await recorded();
    model.replies([call("reply_scope_set", {})], [say(JSON.stringify({ action: "set", goal: "只聊部署" }))], [say("")]);
    // (A message with nowhere to answer: telling the group cannot be put in the outbox.)
    await stub.ingest({ ...mention(app, "以后只聊部署"), reply_to: undefined });
    await wake(stub);
    expect(outputs().at(-1).error).toBeDefined();
    expect(await audits(stub)).toHaveLength(0);
  });

  it("counts what a call spent also where its answer did not come whole", async () => {
    const { app, chat, stub } = await recorded();
    model.replies([call("reply_scope_set", {})]);
    model.fails(200, JSON.stringify({ status: "incomplete", output: [], usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } }));
    model.replies([say("")]);
    await stub.ingest(mention(app, "以后只聊部署"));
    await wake(stub);
    expect(await registry().ambientConfig(app, chat)).toMatchObject({ goal: null });
    const spent = (await rows(stub, "SELECT value FROM meta WHERE key = ?", `tokens:${new Date().toISOString().slice(0, 10)}`))[0]?.value;
    expect(Number(spent)).toBe(45);
  });
});
