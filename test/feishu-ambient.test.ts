/**
 * Listening in a group (#165), as the Feishu connector does it: which group messages it passes on
 * and how, which chat events end or change listening, and how an operator turns it on and off.
 */
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";

import { feishuConnector, normalize, receiveFeishu } from "../src/connectors/feishu";
import { forgetListened, ignorable } from "../src/connectors/feishu-ambient";
import type { FeishuApp } from "../src/registry";

const APP: FeishuApp = { app_id: "cli_test", tenant: "acme", app_secret: "s", encrypt_key: "k", verification_token: "v", bot_open_id: "ou_bot", token: null, token_expires_at: null, transport: "webhook", oauth_v2: 0, oauth_offline: 0 };
const LISTENED = new Map([["oc_room", 3]]);

const envelope = (message: Record<string, unknown>, sender: Record<string, unknown> = { sender_type: "user", tenant_key: "t", sender_id: { open_id: "ou_alice" } }, app = APP.app_id) => ({
  schema: "2.0",
  header: { event_id: `ev_${Math.random()}`, event_type: "im.message.receive_v1", app_id: app, tenant_key: "t", token: "v" },
  event: { sender, message: { message_id: "om_1", chat_id: "oc_room", chat_type: "group", message_type: "text", content: JSON.stringify({ text: "the doc is https://x.feishu.cn/docx/DocAmbient000000000001 see @_user_1" }), mentions: [{ key: "@_user_1", id: { open_id: "ou_carol" }, name: "Carol", mentioned_type: "user", tenant_key: "t" }], create_time: "1764500000000", ...message } },
});

describe("which group messages the connector passes on, and how", () => {
  it("passes on one that does not mention the agent only where listening is on, as not addressed and under the chat's generation", () => {
    const result = normalize(APP, envelope({}), LISTENED);
    expect(result?.hear).toBe(true);
    expect(result?.scope).toEqual({ tenant: "acme", kind: "chat", id: "oc_room" });
    expect(result?.event.principal).toEqual({ kind: "human", id: "ou_alice", explicit: false });
    expect(result?.event.session_key).toBe("chat");
    const data = result!.event.data!;
    expect(data).toMatchObject({ ambient: true, ambient_gen: 3, group: true, origin: { app_id: "cli_test", tenant_key: "t" }, written_at: 1764500000000 });
    // Nothing is kept with it of what it links, shows or names: none of that is anyone's request.
    for (const key of ["documents", "pictures", "handles", "mentioned", "route_by_code", "shared", "replies_to"]) expect(data[key]).toBeUndefined();
    // Not where listening is off, nor anywhere for a connector told of no listening at all.
    expect(normalize(APP, envelope({ chat_id: "oc_other" }), LISTENED)).toBeUndefined();
    expect(normalize(APP, envelope({}))).toBeUndefined();
  });

  it("keeps beside it, for the chat's Brain alone, everything it would have been as an addressed message", () => {
    const data = normalize(APP, envelope({ parent_id: "om_answer", root_id: "om_answer" }), LISTENED)!.event.data!;
    expect(data.parent_subject).toBe("feishu:message:om_answer");
    expect(data.if_addressed).toMatchObject({ group: true, documents: [expect.objectContaining({ token: "DocAmbient000000000001" })], replies_to: "feishu:message:om_answer", replied_directly: true, mentioned: [{ id: "ou_carol", name: "@Carol" }] });
  });

  it("never names what a message in a topic replies to: there every message points at the topic's first", () => {
    const data = normalize(APP, envelope({ thread_id: "omt_1", parent_id: "om_answer", root_id: "om_answer" }), LISTENED)!.event.data!;
    expect(data.parent_subject).toBeUndefined();
    expect(normalize(APP, envelope({ thread_id: "omt_1" }), LISTENED)!.event.session_key).toBe("thread:omt_1");
  });

  it("addresses a message that mentions the agent as ever, wherever listening is on", () => {
    const result = normalize(APP, envelope({ mentions: [{ key: "@_user_1", id: { open_id: "ou_bot" }, name: "Agent", mentioned_type: "bot" }], content: JSON.stringify({ text: "@_user_1 hi" }) }), LISTENED);
    expect(result?.hear).toBeUndefined();
    expect(result?.event.principal.explicit).toBe(true);
  });

  it("still passes on nothing of other bots or of people from another organisation", () => {
    expect(normalize(APP, envelope({}, { sender_type: "app", tenant_key: "t", sender_id: { open_id: "ou_x" } }), LISTENED)).toBeUndefined();
    expect(normalize(APP, envelope({}, { sender_type: "user", tenant_key: "other", sender_id: { open_id: "ou_x" } }), LISTENED)).toBeUndefined();
  });

  it("can be told, before anything is handled, that a frame is a group message nobody here listens to", () => {
    expect(ignorable(APP, envelope({ chat_id: "oc_other" }), LISTENED)).toBe(true);
    expect(ignorable(APP, envelope({}), LISTENED)).toBe(false);
    expect(ignorable(APP, envelope({ chat_id: "oc_other", mentions: [{ key: "@_user_1", id: { open_id: "ou_bot" } }] }), LISTENED)).toBe(false);
    expect(ignorable(APP, envelope({ chat_type: "p2p", chat_id: "oc_other" }), LISTENED)).toBe(false);
    expect(ignorable(APP, { header: { event_type: "card.action.trigger" } }, LISTENED)).toBe(false);
  });
});

const registry = () => (env as any).REGISTRY.getByName("global");
let made = 0;

/** An app whose chat is listened to: in the registry, and as the chat's Brain was told by an operator turning it on. */
async function listenedChat() {
  const n = ++made;
  const app: FeishuApp = { ...APP, app_id: `cli_lis${n}` };
  const chat = `oc_lis${n}`;
  await registry().createTenant("acme", "Acme");
  await registry().setFeishuApp("acme", { app_id: app.app_id, app_secret: "s", encrypt_key: "k", bot_open_id: "ou_bot" });
  await registry().setFeishuAmbient(app.app_id, true);
  feishuFake({ members: ["ou_alice", "ou_bob"] });
  const answer = await admin("POST", ["feishu-apps", app.app_id, "chats", chat, "ambient"], { on: true });
  expect(answer.status).toBe(200);
  vi.unstubAllGlobals();
  forgetListened(app.app_id);
  // The app as the registry keeps it, as the connector is handed it for every event.
  return { app: (await registry().feishuApp(app.app_id)) as FeishuApp, chat, brain: (env as any).BRAIN.getByName(`acme:chat:${chat}`) };
}

const admin = async (method: string, path: string[], body: Record<string, unknown> = {}) => (await feishuConnector.admin!({ method, path, url: new URL("https://agent.test/"), body: async () => body }, env as any))!;

/** Feishu, as far as turning listening on asks of it: the app's token, the chat, whether the bot is in it, and its members page by page. */
function feishuFake(over: { external?: boolean; inChat?: boolean; members?: string[]; pages?: number; membersFail?: boolean } = {}) {
  const asked: string[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    asked.push(url.pathname);
    if (url.pathname.endsWith("/tenant_access_token/internal")) return Response.json({ code: 0, tenant_access_token: "t-app", expire: 7200 });
    if (url.pathname.endsWith("/members/is_in_chat")) return Response.json({ code: 0, data: { is_in_chat: over.inChat ?? true } });
    if (url.pathname.endsWith("/members")) {
      if (over.membersFail) return Response.json({ code: 99991663, msg: "no permission" }, { status: 400 });
      const page = Number(url.searchParams.get("page_token") ?? "0");
      const more = page + 1 < (over.pages ?? 1);
      return Response.json({ code: 0, data: { items: page === 0 ? (over.members ?? []).map((id) => ({ member_id: id, member_id_type: "open_id", name: "x", tenant_key: "t" })) : [], has_more: more, page_token: String(page + 1) } });
    }
    if (/\/im\/v1\/chats\/[^/]+$/.test(url.pathname)) return Response.json({ code: 0, data: { external: over.external ?? false, tenant_key: "t", chat_mode: "group", chat_status: "normal" } });
    throw new Error(`unexpected fetch to ${url}`);
  });
  return asked;
}

const sideRows = (brain: any) => runInDurableObject(brain, (_i: unknown, state: DurableObjectState) => state.storage.sql.exec("SELECT source_id, text, recalled FROM side_chat ORDER BY id").toArray());

describe("turning listening on and off, as an operator", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("is not possible for an app the operator has not let listen", async () => {
    await registry().createTenant("acme", "Acme");
    await registry().setFeishuApp("acme", { app_id: "cli_never", app_secret: "s", encrypt_key: "k", bot_open_id: "ou_bot" });
    feishuFake();
    const answer = await admin("POST", ["feishu-apps", "cli_never", "chats", "oc_x", "ambient"], { on: true });
    expect(answer.status).toBe(409);
    expect(await answer.json()).toMatchObject({ error: expect.stringMatching(/not allowed/) });
  });

  it("is turned on only in a chat that is the organisation's own, with the bot in it, whose members could all be found", async () => {
    await registry().createTenant("acme", "Acme");
    await registry().setFeishuApp("acme", { app_id: "cli_checks", app_secret: "s", encrypt_key: "k", bot_open_id: "ou_bot" });
    expect((await admin("POST", ["feishu-apps", "cli_checks", "ambient"], { allowed: true })).status).toBe(200);
    for (const [over, why] of [
      [{ external: true }, /outside the organisation/],
      [{ inChat: false }, /not in the chat/],
      [{ membersFail: true }, /members/],
      [{ pages: 60 }, /members/],
    ] as const) {
      feishuFake(over);
      const answer = await admin("POST", ["feishu-apps", "cli_checks", "chats", "oc_checked", "ambient"], { on: true });
      expect(answer.status).toBe(409);
      expect((await answer.json()).error).toMatch(why);
      expect(await registry().chatAmbient("cli_checks", "oc_checked")).toBeNull();
    }
  });

  it("tells the chat's Brain, with who is in the chat, and the chat is told in fixed words", async () => {
    const { app, chat, brain } = await listenedChat();
    expect(await registry().chatAmbient(app.app_id, chat)).toMatchObject({ on: true, gen: 1, by: "(operator)" });
    expect((await brain.inspect()).listening).toMatchObject({ on: true, gen: 1 });
    const members = await runInDurableObject(brain, (_i: unknown, state: DurableObjectState) => state.storage.sql.exec("SELECT person FROM side_chat_members ORDER BY person").toArray().map((each: any) => each.person));
    expect(members).toEqual(["ou_alice", "ou_bob"]);
    const said = await runInDurableObject(brain, (_i: unknown, state: DurableObjectState) => state.storage.sql.exec("SELECT target, text FROM outbox").toArray());
    expect(JSON.parse(String(said[0].target))).toEqual({ connector: "feishu", address: { app_id: app.app_id, chat_id: chat } });
    expect((await admin("GET", ["feishu-apps", app.app_id, "chats", chat, "ambient"])).status).toBe(200);
  });

  it("is turned off by the operator: in the registry, and in the chat's Brain with what was heard emptied", async () => {
    const { app, chat, brain } = await listenedChat();
    await receiveFeishu(env as any, app, envelope({ chat_id: chat }, undefined, app.app_id));
    expect(await sideRows(brain)).toHaveLength(1);
    const answer = await admin("POST", ["feishu-apps", app.app_id, "chats", chat, "ambient"], { on: false });
    expect(await answer.json()).toMatchObject({ on: false, gen: 2 });
    expect((await sideRows(brain))[0].text).toBeNull();
    expect((await brain.inspect()).listening).toMatchObject({ on: false, gen: 2 });
  });

  it("ends in every chat of an app the operator no longer lets listen", async () => {
    const { app, brain } = await listenedChat();
    expect((await admin("POST", ["feishu-apps", app.app_id, "ambient"], { allowed: false })).status).toBe(200);
    expect((await brain.inspect()).listening).toMatchObject({ on: false });
  });
});

describe("what Feishu says happened in a listened chat", () => {
  afterEach(() => vi.unstubAllGlobals());
  const chatEvent = (app: FeishuApp, type: string, event: Record<string, unknown>) => ({ schema: "2.0", header: { event_id: `ev_${Math.random()}`, event_type: type, app_id: app.app_id, tenant_key: "t" }, event });

  it("hands a message that does not mention the agent to the chat's Brain, which keeps it apart", async () => {
    const { app, chat, brain } = await listenedChat();
    await receiveFeishu(env as any, app, envelope({ chat_id: chat, message_id: "om_heard" }, undefined, app.app_id));
    expect(await sideRows(brain)).toEqual([expect.objectContaining({ source_id: "om_heard" })]);
    expect((await brain.inspect()).inbox).toMatchObject({ pending: 0 });
  });

  it("empties a message that was taken back", async () => {
    const { app, chat, brain } = await listenedChat();
    await receiveFeishu(env as any, app, envelope({ chat_id: chat, message_id: "om_oops" }, undefined, app.app_id));
    await receiveFeishu(env as any, app, chatEvent(app, "im.message.recalled_v1", { message_id: "om_oops", chat_id: chat, recall_time: "1", recall_type: "message_owner" }));
    expect(await sideRows(brain)).toEqual([{ source_id: "om_oops", text: null, recalled: 1 }]);
  });

  it("keeps who comes into the chat and who leaves it", async () => {
    const { app, chat, brain } = await listenedChat();
    await receiveFeishu(env as any, app, chatEvent(app, "im.chat.member.user.added_v1", { chat_id: chat, users: [{ user_id: { open_id: "ou_carol" }, tenant_key: "t" }] }));
    await receiveFeishu(env as any, app, chatEvent(app, "im.chat.member.user.deleted_v1", { chat_id: chat, users: [{ user_id: { open_id: "ou_alice" }, tenant_key: "t" }] }));
    const members = await runInDurableObject(brain, (_i: unknown, state: DurableObjectState) => state.storage.sql.exec("SELECT person FROM side_chat_members ORDER BY person").toArray().map((each: any) => each.person));
    expect(members).toEqual(["ou_bob", "ou_carol"]);
  });

  it("ends listening when the bot is taken out of the chat, the chat is disbanded, or it comes to include people from outside", async () => {
    for (const [type, extra] of [["im.chat.member.bot.deleted_v1", {}], ["im.chat.disbanded_v1", {}], ["im.chat.updated_v1", { external: true }]] as const) {
      const { app, chat, brain } = await listenedChat();
      await receiveFeishu(env as any, app, chatEvent(app, type, { chat_id: chat, ...extra }));
      expect(await registry().chatAmbient(app.app_id, chat)).toMatchObject({ on: false });
      expect((await brain.inspect()).listening).toMatchObject({ on: false });
    }
  });

  it("does nothing for such events of a chat nobody listens to", async () => {
    const { app } = await listenedChat();
    const answer: any = await receiveFeishu(env as any, app, chatEvent(app, "im.chat.member.bot.deleted_v1", { chat_id: "oc_unlistened" }));
    expect(answer).toEqual({ ignored: true });
    expect(await registry().chatAmbient(app.app_id, "oc_unlistened")).toBeNull();
  });
});
