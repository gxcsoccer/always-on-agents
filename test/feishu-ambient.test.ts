/**
 * Listening in a group (#165), as the Feishu connector does it: which group messages it passes on
 * and how, which chat events end or change listening, and how an operator turns it on and off.
 */
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";

import { feishuConnector, normalize, receiveFeishu } from "../src/connectors/feishu";
import { forgetListened, ignorable, listenedChats, turnOn, wordsOff } from "../src/connectors/feishu-ambient";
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
  await registry().setFeishuAmbientAnnounce(app.app_id, true);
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
type Fake = { duringSend?: () => Promise<unknown>; tokenFails?: boolean; externalFirst?: boolean; factsSeen?: boolean; duringFacts?: () => Promise<unknown>; external?: boolean | Record<string, boolean>; inChat?: boolean; members?: string[]; pages?: number; membersFail?: boolean; sendFails?: boolean; lapseOnce?: boolean; chats?: string[]; chatsUnsure?: boolean };
/** Messages the stand-in was asked to send, as Feishu would have them: to which chat, of what kind, with what content. */
const sent: { chat: string; type: string; content: any }[] = [];
function feishuFake(over: Fake = {}) {
  const asked: string[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    asked.push(url.pathname);
    if (url.pathname === "/open-apis/im/v1/messages" && init?.method === "POST") {
      if (over.sendFails) return Response.json({ code: 230002, msg: "bot not in chat" }, { status: 400 });
      if (over.lapseOnce) return (over.lapseOnce = false), Response.json({ code: 99991663, msg: "token invalid" }, { status: 400 });
      const message = JSON.parse(String(init.body));
      sent.push({ chat: message.receive_id, type: message.msg_type, content: JSON.parse(message.content) });
      // (Sent, and something done before the sender hears so.)
      if (over.duringSend) await over.duringSend();
      return Response.json({ code: 0, data: { message_id: `om_sent_${sent.length}` } });
    }
    if (url.pathname === "/open-apis/im/v1/chats") {
      // A page at a time, as asked for: the page token is where it starts.
      const from = Number(url.searchParams.get("page_token") || 0);
      const size = Number(url.searchParams.get("page_size") || 100);
      const page = (over.chats ?? []).slice(from, from + size);
      const more = from + size < (over.chats ?? []).length;
      return Response.json({ code: 0, data: { items: page.map((chat_id) => ({ chat_id })), ...(over.chatsUnsure ? {} : { has_more: more, ...(more ? { page_token: String(from + size) } : {}) }) } });
    }
    if (url.pathname.endsWith("/tenant_access_token/internal")) return over.tokenFails ? Response.json({ code: 99991400, msg: "busy" }, { status: 500 }) : Response.json({ code: 0, tenant_access_token: "t-app", expire: 7200 });
    if (url.pathname.endsWith("/members/is_in_chat")) return Response.json({ code: 0, data: { is_in_chat: over.inChat ?? true } });
    if (url.pathname.endsWith("/members")) {
      if (over.membersFail) return Response.json({ code: 99991663, msg: "no permission" }, { status: 400 });
      const page = Number(url.searchParams.get("page_token") ?? "0");
      const more = page + 1 < (over.pages ?? 1);
      return Response.json({ code: 0, data: { items: page === 0 ? (over.members ?? []).map((id) => ({ member_id: id, member_id_type: "open_id", name: "x", tenant_key: "t" })) : [], has_more: more, page_token: String(page + 1) } });
    }
    if (/\/im\/v1\/chats\/[^/]+$/.test(url.pathname)) {
      const chat = url.pathname.split("/").at(-1)!;
      // (Something done meanwhile, while Feishu is asked about the chat: once. And, where the test says, the first answer stale.)
      const first = !over.factsSeen;
      over.factsSeen = true;
      const during = over.duringFacts;
      over.duringFacts = undefined;
      await during?.();
      const external = over.externalFirst && first ? true : typeof over.external === "object" ? (over.external[chat] ?? false) : (over.external ?? false);
      return Response.json({ code: 0, data: { external, tenant_key: "t", chat_mode: "group", chat_status: "normal" } });
    }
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
    const members = await runInDurableObject(brain, (_i: unknown, state: DurableObjectState) => state.storage.sql.exec("SELECT person FROM side_chat_members WHERE left_at IS NULL OR joined_at > left_at ORDER BY person").toArray().map((each: any) => each.person));
    expect(members).toEqual(["ou_alice", "ou_bob"]);
    // The group is told on a card, with a button anyone there can press to turn it off.
    const card = sent.filter((each) => each.chat === chat).at(-1)!;
    expect(card.type).toBe("interactive");
    expect(JSON.stringify(card.content)).toMatch(/群聊记录/);
    expect(offButton(card.content)).toMatchObject({ aoa: "record_off", word: expect.stringMatching(/^[A-Za-z0-9_-]{20,}$/) });
    expect((await admin("GET", ["feishu-apps", app.app_id, "chats", chat, "ambient"])).status).toBe(200);
  });

  it("is not left on where the group could not be told", async () => {
    await registry().createTenant("acme", "Acme");
    await registry().setFeishuApp("acme", { app_id: "cli_untold", app_secret: "s", encrypt_key: "k", bot_open_id: "ou_bot" });
    await registry().setFeishuAmbient("cli_untold", true);
    await registry().setFeishuAmbientAnnounce("cli_untold", true);
    feishuFake({ members: ["ou_alice"], sendFails: true });
    const answer = await admin("POST", ["feishu-apps", "cli_untold", "chats", "oc_untold", "ambient"], { on: true });
    expect(answer.status).toBe(409);
    expect((await answer.json()).error).toMatch(/could not be told/);
    expect(await registry().chatAmbient("cli_untold", "oc_untold")).toMatchObject({ on: false });
    // Its Brain was never told it was on: nothing was taken in before the group was told.
    expect((await (env as any).BRAIN.getByName("acme:chat:oc_untold").inspect()).listening?.on ?? false).toBe(false);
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
    const members = await runInDurableObject(brain, (_i: unknown, state: DurableObjectState) => state.storage.sql.exec("SELECT person FROM side_chat_members WHERE left_at IS NULL OR joined_at > left_at ORDER BY person").toArray().map((each: any) => each.person));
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

/** The button on a card that turns recording off: what it carries. */
function offButton(card: any): any {
  for (const element of card?.elements ?? []) for (const action of element?.actions ?? []) if (action?.value?.aoa === "record_off") return action.value;
  return undefined;
}

describe("recording on by default, where the operator says so for the app", () => {
  afterEach(() => vi.unstubAllGlobals());
  const botAdded = (app: string, chat: string) => ({ schema: "2.0", header: { event_id: `ev_${Math.random()}`, event_type: "im.chat.member.bot.added_v1", app_id: app, tenant_key: "t" }, event: { chat_id: chat, operator_id: { open_id: "ou_alice" } } });
  async function app(name: string, defaultOn: boolean, chats: string[] = [], external: Record<string, boolean> = {}) {
    await registry().createTenant("acme", "Acme");
    await registry().setFeishuApp("acme", { app_id: name, app_secret: "s", encrypt_key: "k", bot_open_id: "ou_bot" });
    feishuFake({ members: ["ou_alice", "ou_bob"], chats, external });
    const answer = await admin("POST", ["feishu-apps", name, "ambient"], { allowed: true, default_on: defaultOn, announce: true });
    expect(answer.status).toBe(200);
    forgetListened(name);
    return { answer: await answer.json(), app: (await registry().feishuApp(name)) as FeishuApp };
  }

  it("is not on in a group the bot is added to, unless the operator said so", async () => {
    const { app: off } = await app("cli_def_off", false);
    await receiveFeishu(env as any, off, botAdded(off.app_id, "oc_added0"));
    expect(await registry().chatAmbient(off.app_id, "oc_added0")).toBeNull();
  });

  it("is turned on, and the group told, as the bot is added to a group of the organisation's own", async () => {
    const { app: on } = await app("cli_def_on", true);
    await receiveFeishu(env as any, on, botAdded(on.app_id, "oc_added1"));
    expect(await registry().chatAmbient(on.app_id, "oc_added1")).toMatchObject({ on: true, by: "(default)" });
    expect(offButton(sent.filter((each) => each.chat === "oc_added1").at(-1)?.content)).toBeTruthy();
  });

  it("is not turned on in a group with people from outside the organisation", async () => {
    const { app: on } = await app("cli_def_ext", true, [], { oc_added2: true });
    await receiveFeishu(env as any, on, botAdded(on.app_id, "oc_added2"));
    expect((await registry().chatAmbient(on.app_id, "oc_added2"))?.on ?? false).toBe(false);
    expect(sent.some((each) => each.chat === "oc_added2")).toBe(false);
  });

  it("is made the default without touching any group the bot is already in, where the operator says not to", async () => {
    await registry().createTenant("acme", "Acme");
    await registry().setFeishuApp("acme", { app_id: "cli_def_nofill", app_secret: "s", encrypt_key: "k", bot_open_id: "ou_bot" });
    const asked = feishuFake({ members: ["ou_alice"], chats: ["oc_existing"] });
    const answer = await admin("POST", ["feishu-apps", "cli_def_nofill", "ambient"], { allowed: true, default_on: true, backfill: false });
    expect(await answer.json()).toMatchObject({ allowed: true, default_on: true, turned_on: 0 });
    expect(asked.some((path) => path === "/open-apis/im/v1/chats")).toBe(false);
    expect(await registry().chatAmbient("cli_def_nofill", "oc_existing")).toBeNull();
    // A group the bot is added to from now on is turned on all the same.
    const app = (await registry().feishuApp("cli_def_nofill")) as FeishuApp;
    await receiveFeishu(env as any, app, { schema: "2.0", header: { event_id: "ev_nofill", event_type: "im.chat.member.bot.added_v1", app_id: app.app_id, tenant_key: "t" }, event: { chat_id: "oc_new_one" } });
    expect(await registry().chatAmbient("cli_def_nofill", "oc_new_one")).toMatchObject({ on: true });
  });

  it("is turned on, as the operator says so, in every group the bot is already in that nobody has decided for, and nowhere else", async () => {
    await registry().createTenant("acme", "Acme");
    await registry().setFeishuApp("acme", { app_id: "cli_def_fill", app_secret: "s", encrypt_key: "k", bot_open_id: "ou_bot" });
    // A group where it was on and was turned off: someone decided for it.
    await registry().setFeishuAmbient("cli_def_fill", true);
    await registry().setFeishuAmbientAnnounce("cli_def_fill", true);
    await registry().enableChatAmbient("cli_def_fill", "oc_decided", "(operator)");
    await registry().disableChatAmbient("cli_def_fill", "oc_decided");
    feishuFake({ members: ["ou_alice"], chats: ["oc_fresh", "oc_outside", "oc_decided"], external: { oc_outside: true } });
    const answer = await admin("POST", ["feishu-apps", "cli_def_fill", "ambient"], { allowed: true, default_on: true });
    expect(await answer.json()).toMatchObject({ allowed: true, default_on: true, turned_on: 1, skipped: { decided: 1, refused: 1 } });
    expect(await registry().chatAmbient("cli_def_fill", "oc_fresh")).toMatchObject({ on: true });
    expect(await registry().chatAmbient("cli_def_fill", "oc_decided")).toMatchObject({ on: false });
    expect((await registry().chatAmbient("cli_def_fill", "oc_outside"))?.on ?? false).toBe(false);
  });
});

describe("the button that turns recording off", () => {
  afterEach(() => vi.unstubAllGlobals());
  const press = (app: FeishuApp, chat: string, value: unknown, who = "ou_bob", tenant = "t") => ({ schema: "2.0", header: { event_id: `ev_${Math.random()}`, event_type: "card.action.trigger", app_id: app.app_id, tenant_key: "t" }, event: { operator: { open_id: who, tenant_key: tenant }, action: { value }, context: { open_chat_id: chat } } });

  it("turns it off for anyone who is in the group, and says so", async () => {
    const { app, chat, brain } = await listenedChatWithCard();
    feishuFake({ members: ["ou_alice", "ou_bob"] });
    const answer: any = await receiveFeishu(env as any, app, press(app, chat, app.button));
    expect(answer.toast.content).toMatch(/已关闭/);
    expect(await registry().chatAmbient(app.app_id, chat)).toMatchObject({ on: false });
    expect((await brain.inspect()).listening).toMatchObject({ on: false });
  });

  it("does nothing for someone who is not in the group, a forged word, or a press in another chat", async () => {
    const { app, chat } = await listenedChatWithCard();
    feishuFake({ members: ["ou_alice"] });
    expect(((await receiveFeishu(env as any, app, press(app, chat, app.button, "ou_mallory"))) as any).toast.type).toBe("error");
    expect(((await receiveFeishu(env as any, app, press(app, chat, { aoa: "record_off", word: "x".repeat(24) }, "ou_alice"))) as any).toast.type).toBe("error");
    expect(((await receiveFeishu(env as any, app, press(app, "oc_elsewhere", app.button, "ou_alice"))) as any).toast.type).toBe("error");
    expect(((await receiveFeishu(env as any, app, press(app, chat, app.button, "ou_alice", "other_org"))) as any).toast.type).toBe("error");
    expect(await registry().chatAmbient(app.app_id, chat)).toMatchObject({ on: true });
  });

  /** A listened chat, with the button its card carries. */
  async function listenedChatWithCard() {
    const made = await listenedChat();
    const button = offButton(sent.filter((each) => each.chat === made.chat).at(-1)!.content);
    return { ...made, app: { ...made.app, button } as FeishuApp & { button: unknown } };
  }
});

describe("after review of #172, in the connector", () => {
  afterEach(() => vi.unstubAllGlobals());
  async function allowedApp(name: string) {
    await registry().createTenant("acme", "Acme");
    await registry().setFeishuApp("acme", { app_id: name, app_secret: "s", encrypt_key: "k", bot_open_id: "ou_bot" });
    await registry().setFeishuAmbient(name, true);
    await registry().setFeishuAmbientAnnounce(name, true);
  }
  const turnOnByHand = (app: string, chat: string, body: Record<string, unknown> = { on: true }) => admin("POST", ["feishu-apps", app, "chats", chat, "ambient"], body);

  it("takes turning on twice as no change: no second card, and a card that cannot be sent then turns nothing off (#3)", async () => {
    await allowedApp("cli_twice");
    feishuFake({ members: ["ou_alice"] });
    expect((await turnOnByHand("cli_twice", "oc_twice")).status).toBe(200);
    const cards = sent.filter((each) => each.chat === "oc_twice").length;
    feishuFake({ members: ["ou_alice"], sendFails: true });
    const again = await turnOnByHand("cli_twice", "oc_twice");
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({ on: true, gen: 1, already: true });
    expect(sent.filter((each) => each.chat === "oc_twice").length).toBe(cards);
    expect(await registry().chatAmbient("cli_twice", "oc_twice")).toMatchObject({ on: true, gen: 1 });
  });

  it("where turning on is undone because the card could not be sent, says nothing in the group, and recording on by default still comes to it (#3)", async () => {
    await allowedApp("cli_undone");
    feishuFake({ members: ["ou_alice"], sendFails: true });
    expect((await turnOnByHand("cli_undone", "oc_undone")).status).toBe(409);
    const brain = (env as any).BRAIN.getByName("acme:chat:oc_undone");
    expect(await runInDurableObject(brain, (_i: unknown, state: DurableObjectState) => state.storage.sql.exec("SELECT idem FROM outbox").toArray())).toEqual([]);
    expect(await registry().chatAmbient("cli_undone", "oc_undone")).toMatchObject({ on: false, decided: false });
    feishuFake({ members: ["ou_alice"], chats: ["oc_undone"] });
    const answer = await admin("POST", ["feishu-apps", "cli_undone", "ambient"], { allowed: true, default_on: true });
    expect(await answer.json()).toMatchObject({ turned_on: 1 });
  });

  it("asks again with a fresh token where Feishu stopped honouring the one it had (#5)", async () => {
    await allowedApp("cli_lapsed");
    feishuFake({ members: ["ou_alice"], lapseOnce: true });
    expect((await turnOnByHand("cli_lapsed", "oc_lapsed")).status).toBe(200);
  });

  it("turns nothing on by default where Feishu does not say its list of the bot's groups is whole (#5)", async () => {
    await registry().createTenant("acme", "Acme");
    await registry().setFeishuApp("acme", { app_id: "cli_unsure", app_secret: "s", encrypt_key: "k", bot_open_id: "ou_bot" });
    feishuFake({ members: ["ou_alice"], chats: ["oc_maybe"], chatsUnsure: true });
    const answer = await admin("POST", ["feishu-apps", "cli_unsure", "ambient"], { allowed: true, default_on: true });
    // Something to try again, not done: see the fourth review's (4).
    expect(answer.status).toBe(503);
    expect(await registry().chatAmbient("cli_unsure", "oc_maybe")).toBeNull();
  });

  // (Fifty-five groups, each through every check and its card: longer than most tests, on a busy machine.)
  it("turns on at most so many groups at once by default, and says how many are left for the next time (#6)", { timeout: 30_000 }, async () => {
    await registry().createTenant("acme", "Acme");
    await registry().setFeishuApp("acme", { app_id: "cli_many", app_secret: "s", encrypt_key: "k", bot_open_id: "ou_bot" });
    feishuFake({ members: ["ou_alice"], chats: Array.from({ length: 55 }, (_, i) => `oc_many${i}`) });
    const first = await (await admin("POST", ["feishu-apps", "cli_many", "ambient"], { allowed: true, default_on: true })).json();
    expect(first).toMatchObject({ turned_on: 50, next_cursor: expect.any(String) });
    const second = await (await admin("POST", ["feishu-apps", "cli_many", "ambient"], { allowed: true, default_on: true, cursor: first.next_cursor })).json();
    expect(second).toMatchObject({ turned_on: 5, next_cursor: null });
  });
});

describe("after Codex's review of #172, in the connector", () => {
  afterEach(() => vi.unstubAllGlobals());
  const chatEvent = (app: FeishuApp, type: string, event: Record<string, unknown>, at = Date.now()) => ({ schema: "2.0", header: { event_id: `ev_${Math.random()}`, event_type: type, app_id: app.app_id, tenant_key: "t", create_time: String(at) }, event });
  async function app(name: string, defaultOn = false) {
    await registry().createTenant("acme", "Acme");
    await registry().setFeishuApp("acme", { app_id: name, app_secret: "s", encrypt_key: "k", bot_open_id: "ou_bot" });
    await registry().setFeishuAmbient(name, true, defaultOn);
    await registry().setFeishuAmbientAnnounce(name, true);
    return (await registry().feishuApp(name)) as FeishuApp;
  }
  const brainOf = (chat: string) => (env as any).BRAIN.getByName(`acme:chat:${chat}`);
  const cardsTo = (chat: string) => sent.filter((each) => each.chat === chat && each.type === "interactive").length;

  it("finishes turning on that was cut short before the group was told: the card goes out, and only then is anything passed on (2)", async () => {
    const a = await app("cli_cut_on");
    // Cut short: on in the registry, the group not told, its Brain not told.
    const on = await registry().enableChatAmbient(a.app_id, "oc_cut_on", "(operator)");
    feishuFake({ members: ["ou_alice"] });
    forgetListened(a.app_id);
    // Nothing is passed on meanwhile: the connector does not list it.
    await receiveFeishu(env as any, (await registry().feishuApp(a.app_id)) as FeishuApp, envelope({ chat_id: "oc_cut_on", message_id: "om_early" }, undefined, a.app_id));
    expect((await brainOf("oc_cut_on").inspect()).heard).toEqual({ heard: 0, with_words: 0 });
    // Asked again: the same generation, now told, and on.
    const again = await admin("POST", ["feishu-apps", a.app_id, "chats", "oc_cut_on", "ambient"], { on: true });
    expect(again.status).toBe(200);
    expect(cardsTo("oc_cut_on")).toBe(1);
    expect(await registry().chatAmbient(a.app_id, "oc_cut_on")).toMatchObject({ on: true, gen: on.gen, announced_gen: on.gen });
    expect((await brainOf("oc_cut_on").inspect()).listening).toMatchObject({ on: true, gen: on.gen });
    // And asked once more, nothing more is sent.
    await admin("POST", ["feishu-apps", a.app_id, "chats", "oc_cut_on", "ambient"], { on: true });
    expect(cardsTo("oc_cut_on")).toBe(1);
  });

  it("finishes turning off that was cut short before the Brain emptied what it kept, for one chat and for the whole app (2)", async () => {
    const a = await app("cli_cut_off");
    feishuFake({ members: ["ou_alice"] });
    for (const chat of ["oc_cut_off1", "oc_cut_off2"]) expect((await admin("POST", ["feishu-apps", a.app_id, "chats", chat, "ambient"], { on: true })).status).toBe(200);
    // Cut short: off in the registry, the Brain not told.
    await registry().disableChatAmbient(a.app_id, "oc_cut_off1");
    expect((await brainOf("oc_cut_off1").inspect()).listening).toMatchObject({ on: true });
    expect(await (await admin("POST", ["feishu-apps", a.app_id, "chats", "oc_cut_off1", "ambient"], { on: false })).json()).toMatchObject({ on: false });
    expect((await brainOf("oc_cut_off1").inspect()).listening).toMatchObject({ on: false });
    const one = await registry().chatAmbient(a.app_id, "oc_cut_off1");
    expect(one.cleared_gen).toBe(one.gen);
    // The whole app: off in the registry, no Brain told; asked again, each is told.
    await registry().setFeishuAmbient(a.app_id, false);
    expect((await brainOf("oc_cut_off2").inspect()).listening).toMatchObject({ on: true });
    expect(await (await admin("POST", ["feishu-apps", a.app_id, "ambient"], { allowed: false })).json()).toMatchObject({ ended: 1 });
    expect((await brainOf("oc_cut_off2").inspect()).listening).toMatchObject({ on: false });
  });

  it("never turns on by default where a person turned it off, whatever word of the bot being added comes late or again (3)", async () => {
    const a = await app("cli_decided", true);
    feishuFake({ members: ["ou_alice"] });
    await receiveFeishu(env as any, a, chatEvent(a, "im.chat.member.bot.added_v1", { chat_id: "oc_decided" }));
    expect(cardsTo("oc_decided")).toBe(1);
    // The same word again while it is on: nothing more.
    await receiveFeishu(env as any, a, chatEvent(a, "im.chat.member.bot.added_v1", { chat_id: "oc_decided" }));
    expect(cardsTo("oc_decided")).toBe(1);
    // A person turns it off; the word of the bot being added comes again, late.
    await admin("POST", ["feishu-apps", a.app_id, "chats", "oc_decided", "ambient"], { on: false });
    await receiveFeishu(env as any, a, chatEvent(a, "im.chat.member.bot.added_v1", { chat_id: "oc_decided" }));
    expect(await registry().chatAmbient(a.app_id, "oc_decided")).toMatchObject({ on: false });
    expect(cardsTo("oc_decided")).toBe(1);
  });

  it("turns on by default again where it ended only because the bot was taken out, as it is added back (3)", async () => {
    const a = await app("cli_back", true);
    feishuFake({ members: ["ou_alice"] });
    await receiveFeishu(env as any, a, chatEvent(a, "im.chat.member.bot.added_v1", { chat_id: "oc_back" }));
    await receiveFeishu(env as any, a, chatEvent(a, "im.chat.member.bot.deleted_v1", { chat_id: "oc_back" }));
    expect(await registry().chatAmbient(a.app_id, "oc_back")).toMatchObject({ on: false, decided: false });
    await receiveFeishu(env as any, a, chatEvent(a, "im.chat.member.bot.added_v1", { chat_id: "oc_back" }));
    expect(await registry().chatAmbient(a.app_id, "oc_back")).toMatchObject({ on: true });
  });

  it("turns it off where Feishu says, as people join, that the chat has people from outside (4); and counts each who joins from when Feishu says (1)", async () => {
    const a = await app("cli_join");
    feishuFake({ members: ["ou_alice"] });
    await admin("POST", ["feishu-apps", a.app_id, "chats", "oc_join", "ambient"], { on: true });
    const joinedAt = Date.now() - 3_600_000;
    await receiveFeishu(env as any, a, chatEvent(a, "im.chat.member.user.added_v1", { chat_id: "oc_join", external: false, users: [{ user_id: { open_id: "ou_carol" }, tenant_key: "t" }] }, joinedAt));
    const at = await runInDurableObject(brainOf("oc_join"), (_i: unknown, state: DurableObjectState) => state.storage.sql.exec("SELECT joined_at FROM side_chat_members WHERE person = 'ou_carol'").toArray()[0]?.joined_at);
    expect(at).toBe(joinedAt);
    await receiveFeishu(env as any, a, chatEvent(a, "im.chat.member.user.added_v1", { chat_id: "oc_join", external: true, users: [{ user_id: { open_id: "ou_mallory" }, tenant_key: "other" }] }));
    expect(await registry().chatAmbient(a.app_id, "oc_join")).toMatchObject({ on: false });
    expect((await brainOf("oc_join").inspect()).listening).toMatchObject({ on: false });
  });
});

describe("after Codex's second review of #172", () => {
  afterEach(() => vi.unstubAllGlobals());
  const chatEvent = (app: FeishuApp, type: string, event: Record<string, unknown>) => ({ schema: "2.0", header: { event_id: `ev_${Math.random()}`, event_type: type, app_id: app.app_id, tenant_key: "t", create_time: String(Date.now()) }, event });
  async function app(name: string, defaultOn = false) {
    await registry().createTenant("acme", "Acme");
    await registry().setFeishuApp("acme", { app_id: name, app_secret: "s", encrypt_key: "k", bot_open_id: "ou_bot" });
    await registry().setFeishuAmbient(name, true, defaultOn);
    await registry().setFeishuAmbientAnnounce(name, true);
    return (await registry().feishuApp(name)) as FeishuApp;
  }
  const brainOf = (chat: string) => (env as any).BRAIN.getByName(`acme:chat:${chat}`);
  const membersOf = (chat: string) => runInDurableObject(brainOf(chat), (_i: unknown, state: DurableObjectState) => state.storage.sql.exec("SELECT person FROM side_chat_members WHERE left_at IS NULL OR joined_at > left_at ORDER BY person").toArray().map((each: any) => each.person));

  it("finishes turning on cut short after the group was told and before its Brain was: with who is in the chat (A)", async () => {
    const a = await app("cli_told_only");
    const on = await registry().enableChatAmbient(a.app_id, "oc_told_only", "(operator)");
    await registry().markAmbientAnnounced(a.app_id, "oc_told_only", on.gen);
    feishuFake({ members: ["ou_alice", "ou_bob"] });
    expect((await admin("POST", ["feishu-apps", a.app_id, "chats", "oc_told_only", "ambient"], { on: true })).status).toBe(200);
    expect((await brainOf("oc_told_only").inspect()).listening).toMatchObject({ on: true, gen: on.gen });
    expect(await membersOf("oc_told_only")).toEqual(["ou_alice", "ou_bob"]);
    expect(await registry().chatAmbient(a.app_id, "oc_told_only")).toMatchObject({ ready_gen: on.gen });
  });

  it("finishes, as the default is set again, a chat it was turning on by default when cut short (A)", async () => {
    const a = await app("cli_told_default", true);
    const on = await registry().enableChatAmbientByDefault(a.app_id, "oc_told_default");
    await registry().markAmbientAnnounced(a.app_id, "oc_told_default", on.gen);
    feishuFake({ members: ["ou_alice"], chats: ["oc_told_default"] });
    const answer = await (await admin("POST", ["feishu-apps", a.app_id, "ambient"], { allowed: true, default_on: true })).json();
    expect(answer).toMatchObject({ turned_on: 1 });
    expect((await brainOf("oc_told_default").inspect()).listening).toMatchObject({ on: true });
    expect(await membersOf("oc_told_default")).toEqual(["ou_alice"]);
  });

  it("tells its Brain again, as anything more happens in the chat, where recording ended by what happened and the Brain had not confirmed (B)", async () => {
    const a = await app("cli_auto_cut");
    feishuFake({ members: ["ou_alice"] });
    expect((await admin("POST", ["feishu-apps", a.app_id, "chats", "oc_auto_cut", "ambient"], { on: true })).status).toBe(200);
    // Cut short: ended in the registry, as the bot was taken out; its Brain not told.
    await registry().disableChatAmbient(a.app_id, "oc_auto_cut", false);
    expect((await brainOf("oc_auto_cut").inspect()).listening).toMatchObject({ on: true });
    await receiveFeishu(env as any, a, chatEvent(a, "im.chat.member.bot.deleted_v1", { chat_id: "oc_auto_cut" }));
    expect((await brainOf("oc_auto_cut").inspect()).listening).toMatchObject({ on: false });
    const now = await registry().chatAmbient(a.app_id, "oc_auto_cut");
    expect(now.cleared_gen).toBe(now.gen);
    expect(now.decided).toBe(false);
  });
});

describe("after Codex's third review of #172", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("starts a new generation afresh: who is in the chat replaced whole, and what was kept under the old one emptied, though the old one's clean-up was cut short", async () => {
    await registry().createTenant("acme", "Acme");
    await registry().setFeishuApp("acme", { app_id: "cli_fresh_gen", app_secret: "s", encrypt_key: "k", bot_open_id: "ou_bot" });
    await registry().setFeishuAmbient("cli_fresh_gen", true, true);
    await registry().setFeishuAmbientAnnounce("cli_fresh_gen", true);
    const a = (await registry().feishuApp("cli_fresh_gen")) as FeishuApp;
    const added = () => ({ schema: "2.0", header: { event_id: `ev_${Math.random()}`, event_type: "im.chat.member.bot.added_v1", app_id: a.app_id, tenant_key: "t", create_time: String(Date.now()) }, event: { chat_id: "oc_fresh_gen" } });
    const brain = (env as any).BRAIN.getByName("acme:chat:oc_fresh_gen");
    feishuFake({ members: ["ou_alice", "ou_bob"] });
    await receiveFeishu(env as any, a, added());
    forgetListened(a.app_id);
    await receiveFeishu(env as any, a, envelope({ chat_id: "oc_fresh_gen", message_id: "om_old_gen" }, undefined, a.app_id));
    expect((await brain.inspect()).heard).toEqual({ heard: 1, with_words: 1 });
    // Ended because the bot was taken out; its Brain not told (cut short). Then the bot is added back, with Bob gone.
    await registry().disableChatAmbient(a.app_id, "oc_fresh_gen", false);
    feishuFake({ members: ["ou_alice"] });
    await receiveFeishu(env as any, a, added());
    expect((await brain.inspect()).listening).toMatchObject({ on: true });
    const members = await runInDurableObject(brain, (_i: unknown, state: DurableObjectState) => state.storage.sql.exec("SELECT person FROM side_chat_members WHERE left_at IS NULL OR joined_at > left_at ORDER BY person").toArray().map((each: any) => each.person));
    expect(members).toEqual(["ou_alice"]);
    expect((await brain.inspect()).heard).toEqual({ heard: 1, with_words: 0 });
  });
});

describe("after the outside review of #172, in the connector", () => {
  afterEach(() => vi.unstubAllGlobals());
  async function app(name: string, defaultOn = false) {
    await registry().createTenant("acme", "Acme");
    await registry().setFeishuApp("acme", { app_id: name, app_secret: "s", encrypt_key: "k", bot_open_id: "ou_bot" });
    await registry().setFeishuAmbient(name, true, defaultOn);
    await registry().setFeishuAmbientAnnounce(name, true);
    return (await registry().feishuApp(name)) as FeishuApp;
  }
  const brainOf = (chat: string) => (env as any).BRAIN.getByName(`acme:chat:${chat}`);
  const chatEvent = (a: FeishuApp, type: string, event: Record<string, unknown>) => ({ schema: "2.0", header: { event_id: `ev_${Math.random()}`, event_type: type, app_id: a.app_id, tenant_key: "t", create_time: String(Date.now()) }, event });

  it("goes on with the groups the bot is in, page after page, so that those refused first never stand in the way of the rest (2)", async () => {
    await registry().createTenant("acme", "Acme");
    await registry().setFeishuApp("acme", { app_id: "cli_refused_first", app_secret: "s", encrypt_key: "k", bot_open_id: "ou_bot" });
    const outside = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`oc_out${i}`, true]));
    feishuFake({ members: ["ou_alice"], chats: [...Object.keys(outside), "oc_inside"], external: outside });
    const first = await (await admin("POST", ["feishu-apps", "cli_refused_first", "ambient"], { allowed: true, default_on: true })).json();
    expect(first).toMatchObject({ turned_on: 0, skipped: { refused: 50 }, next_cursor: expect.any(String) });
    const second = await (await admin("POST", ["feishu-apps", "cli_refused_first", "ambient"], { allowed: true, default_on: true, cursor: first.next_cursor })).json();
    expect(second).toMatchObject({ turned_on: 1, next_cursor: null });
    expect(await registry().chatAmbient("cli_refused_first", "oc_inside")).toMatchObject({ on: true });
  }, 30_000);

  it("checks the chat again, and takes a retention given, as it finishes turning on that was cut short after the group was told (5)", async () => {
    const a = await app("cli_recheck");
    const on = await registry().enableChatAmbient(a.app_id, "oc_now_outside", "(operator)");
    await registry().markAmbientAnnounced(a.app_id, "oc_now_outside", on.gen);
    feishuFake({ members: ["ou_alice"], external: true });
    expect((await admin("POST", ["feishu-apps", a.app_id, "chats", "oc_now_outside", "ambient"], { on: true })).status).toBe(409);
    expect(await registry().chatAmbient(a.app_id, "oc_now_outside")).toMatchObject({ on: false, decided: false });
    expect((await brainOf("oc_now_outside").inspect()).listening?.on ?? false).toBe(false);
    const two = await registry().enableChatAmbient(a.app_id, "oc_retention", "(operator)");
    await registry().markAmbientAnnounced(a.app_id, "oc_retention", two.gen);
    feishuFake({ members: ["ou_alice"] });
    expect((await admin("POST", ["feishu-apps", a.app_id, "chats", "oc_retention", "ambient"], { on: true, retention_hours: 500 })).status).toBe(400);
    expect((await admin("POST", ["feishu-apps", a.app_id, "chats", "oc_retention", "ambient"], { on: true, retention_hours: 48 })).status).toBe(200);
    expect(await registry().chatAmbient(a.app_id, "oc_retention")).toMatchObject({ on: true, retention_ms: 48 * 3_600_000, ready_gen: two.gen });
    expect((await brainOf("oc_retention").inspect()).listening).toMatchObject({ retention_ms: 48 * 3_600_000 });
  });

  it("tells a Brain not yet confirmed off again also as word of the bot being added comes; and asks Feishu nothing where that word says the chat is external (low 2)", async () => {
    const a = await app("cli_added_late");
    feishuFake({ members: ["ou_alice"] });
    expect((await admin("POST", ["feishu-apps", a.app_id, "chats", "oc_added_late", "ambient"], { on: true })).status).toBe(200);
    await registry().disableChatAmbient(a.app_id, "oc_added_late", false);
    await receiveFeishu(env as any, a, chatEvent(a, "im.chat.member.bot.added_v1", { chat_id: "oc_added_late" }));
    expect((await brainOf("oc_added_late").inspect()).listening).toMatchObject({ on: false });
    const d = await app("cli_added_outside", true);
    const asked = feishuFake({ members: ["ou_alice"] });
    await receiveFeishu(env as any, d, chatEvent(d, "im.chat.member.bot.added_v1", { chat_id: "oc_added_outside", external: true }));
    expect(asked.filter((path) => path.includes("oc_added_outside"))).toEqual([]);
    expect(await registry().chatAmbient(d.app_id, "oc_added_outside")).toBeNull();
  });

  it("says, for one chat, whether turning on is done, not only whether it is on (low 3)", async () => {
    const a = await app("cli_says_ready");
    const on = await registry().enableChatAmbient(a.app_id, "oc_half", "(operator)");
    const got = await (await admin("GET", ["feishu-apps", a.app_id, "chats", "oc_half", "ambient"])).json();
    expect(got).toMatchObject({ on: true, ready: false, gen: on.gen, announced_gen: 0, ready_gen: 0 });
  });

  it("has the long connection forget what it knew of the app and its listened chats as recording is turned on or off (1)", async () => {
    await registry().createTenant("acme", "Acme");
    await registry().setFeishuApp("acme", { app_id: "cli_link_told", app_secret: "s", bot_open_id: "ou_bot", transport: "long_connection" });
    await registry().setFeishuAmbient("cli_link_told", true);
    await registry().setFeishuAmbientAnnounce("cli_link_told", true);
    const link = (env as any).FEISHU_LINKS.getByName("cli_link_told");
    const before = (await link.status()).listening_forgotten ?? 0;
    feishuFake({ members: ["ou_alice"] });
    expect((await admin("POST", ["feishu-apps", "cli_link_told", "chats", "oc_link_told", "ambient"], { on: true })).status).toBe(200);
    expect((await link.status()).listening_forgotten).toBeGreaterThan(before);
  });
});

describe("after Codex's fourth review of #172, in the connector", () => {
  afterEach(() => vi.unstubAllGlobals());
  async function app(name: string) {
    await registry().createTenant("acme", "Acme");
    await registry().setFeishuApp("acme", { app_id: name, app_secret: "s", encrypt_key: "k", bot_open_id: "ou_bot" });
    await registry().setFeishuAmbient(name, true);
    await registry().setFeishuAmbientAnnounce(name, true);
    return (await registry().feishuApp(name)) as FeishuApp;
  }

  it("ends a finishing of turning on that a turning off overtook, rather than turning it on again (1)", async () => {
    const a = await app("cli_overtaken");
    const on = await registry().enableChatAmbient(a.app_id, "oc_overtaken", "(operator)");
    await registry().markAmbientAnnounced(a.app_id, "oc_overtaken", on.gen);
    // While the finishing asks Feishu about the chat, an operator turns recording off, and that goes through.
    feishuFake({ members: ["ou_alice"], duringFacts: () => admin("POST", ["feishu-apps", a.app_id, "chats", "oc_overtaken", "ambient"], { on: false }) });
    const late = await admin("POST", ["feishu-apps", a.app_id, "chats", "oc_overtaken", "ambient"], { on: true, retention_hours: 48 });
    expect(late.status).toBe(409);
    const now = await registry().chatAmbient(a.app_id, "oc_overtaken");
    expect(now).toMatchObject({ on: false });
    expect(now.ready_gen).toBeLessThan(now.gen);
  });

  it("never marks turning on done under a generation the group was not told of (1)", async () => {
    const a = await app("cli_not_told");
    const on = await registry().enableChatAmbient(a.app_id, "oc_not_told", "(operator)");
    await registry().markAmbientReady(a.app_id, "oc_not_told", on.gen);
    expect((await registry().chatAmbient(a.app_id, "oc_not_told")).ready_gen).toBe(0);
  });

  it("does not let a look at the registry that was under way as what it knew was forgotten put the old answer back, nor be taken up after (3)", async () => {
    // A registry whose answers come only when the test says: the first, as it was before a chat was turned on; the next, after.
    const answers: ((rows: unknown[]) => void)[] = [];
    const slow = { REGISTRY: { getByName: () => ({ ambientChats: () => new Promise((resolve) => answers.push(resolve)) }) } };
    const a = { ...APP, app_id: "cli_inflight_slow", ambient: 1 } as FeishuApp;
    forgetListened(a.app_id);
    const under = listenedChats(slow as any, a);
    // Turned on meanwhile, and what was known forgotten, before the first look answers.
    forgetListened(a.app_id);
    const after = listenedChats(slow as any, a);
    expect(answers).toHaveLength(2);
    // The look begun after answers first; the old one, begun before, answers last, as it may.
    answers[1]([{ chat: "oc_inflight", gen: 1 }]);
    expect((await after).has("oc_inflight")).toBe(true);
    answers[0]([]);
    await under;
    expect((await listenedChats(slow as any, a)).has("oc_inflight")).toBe(true);
  });

  it("answers a listing of the bot's groups that failed as something to try again, never as done (4)", async () => {
    await registry().createTenant("acme", "Acme");
    await registry().setFeishuApp("acme", { app_id: "cli_list_failed", app_secret: "s", encrypt_key: "k", bot_open_id: "ou_bot" });
    feishuFake({ members: ["ou_alice"], chats: ["oc_somewhere"], chatsUnsure: true });
    const answer = await admin("POST", ["feishu-apps", "cli_list_failed", "ambient"], { allowed: true, default_on: true });
    expect(answer.status).toBe(503);
    expect((await answer.json()).next_cursor).not.toBeNull();
  });
});

describe("after Codex's fifth review of #172, in the connector", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("never lets an old finishing, answered late that the chat no longer qualifies, end a generation turned on since (2)", async () => {
    await registry().createTenant("acme", "Acme");
    await registry().setFeishuApp("acme", { app_id: "cli_stale_off", app_secret: "s", encrypt_key: "k", bot_open_id: "ou_bot" });
    await registry().setFeishuAmbient("cli_stale_off", true);
    await registry().setFeishuAmbientAnnounce("cli_stale_off", true);
    const on = await registry().enableChatAmbient("cli_stale_off", "oc_stale_off", "(operator)");
    await registry().markAmbientAnnounced("cli_stale_off", "oc_stale_off", on.gen);
    // While the old finishing waits on Feishu, recording is turned off and on again, and that is done; Feishu's answer to the old one is stale.
    feishuFake({
      members: ["ou_alice"],
      externalFirst: true,
      duringFacts: async () => {
        await admin("POST", ["feishu-apps", "cli_stale_off", "chats", "oc_stale_off", "ambient"], { on: false });
        expect((await admin("POST", ["feishu-apps", "cli_stale_off", "chats", "oc_stale_off", "ambient"], { on: true })).status).toBe(200);
      },
    });
    expect((await admin("POST", ["feishu-apps", "cli_stale_off", "chats", "oc_stale_off", "ambient"], { on: true })).status).toBe(409);
    const now = await registry().chatAmbient("cli_stale_off", "oc_stale_off");
    expect(now).toMatchObject({ on: true, gen: on.gen + 2 });
    expect(now.ready_gen).toBe(now.gen);
  });

  it("gives each change of how long a chat keeps what is heard a number of its own, which goes up (1)", async () => {
    await registry().createTenant("acme", "Acme");
    await registry().setFeishuApp("acme", { app_id: "cli_conf", app_secret: "s", encrypt_key: "k", bot_open_id: "ou_bot" });
    await registry().setFeishuAmbient("cli_conf", true);
    await registry().setFeishuAmbientAnnounce("cli_conf", true);
    const on = await registry().enableChatAmbient("cli_conf", "oc_conf", "(operator)", 2 * 3_600_000);
    const again = await registry().setAmbientRetention("cli_conf", "oc_conf", on.gen, 3 * 3_600_000);
    expect(again.conf).toBeGreaterThan(on.conf);
    const more = await registry().enableChatAmbient("cli_conf", "oc_conf", "(operator)", 4 * 3_600_000);
    expect(more.conf).toBeGreaterThan(again.conf);
  });
});

/** The Worker's env, with the registry doing `during` right after it first answers `method`: something done meanwhile. */
function racing(method: string, during: () => Promise<unknown>) {
  let fired = false;
  const wrap = (stub: any) =>
    new Proxy(stub, {
      get(target, name) {
        if (name === method && !fired)
          return async (...args: unknown[]) => {
            const answer = await target[name](...args);
            fired = true;
            await during();
            return answer;
          };
        return target[name];
      },
    });
  // (Defined on the copy itself: the test runtime's env is a proxy, and assigning through it would change it for every test.)
  const real = (env as any).REGISTRY;
  return Object.defineProperty(Object.create(env as any), "REGISTRY", { value: { getByName: (name: string) => wrap(real.getByName(name)) } });
}

describe("after Codex's sixth review of #172: nothing done on what was read before is done to what came since", () => {
  afterEach(() => vi.unstubAllGlobals());
  async function app(name: string) {
    await registry().createTenant("acme", "Acme");
    await registry().setFeishuApp("acme", { app_id: name, app_secret: "s", encrypt_key: "k", bot_open_id: "ou_bot" });
    await registry().setFeishuAmbient(name, true);
    await registry().setFeishuAmbientAnnounce(name, true);
    return (await registry().feishuApp(name)) as FeishuApp;
  }
  const on = (a: FeishuApp, chat: string, body: Record<string, unknown> = { on: true }) => admin("POST", ["feishu-apps", a.app_id, "chats", chat, "ambient"], body);
  const brainOf = (chat: string) => (env as any).BRAIN.getByName(`acme:chat:${chat}`);
  const event = (a: FeishuApp, type: string, body: Record<string, unknown>, at = Date.now()) => ({ schema: "2.0", header: { event_id: `ev_${Math.random()}`, event_type: type, app_id: a.app_id, tenant_key: "t", create_time: String(at) }, event: body });

  it("tells an earlier generation's ending to its Brain, never ending the one turned on since (1)", async () => {
    const a = await app("cli_retell_race");
    feishuFake({ members: ["ou_alice"] });
    expect((await on(a, "oc_retell_race")).status).toBe(200);
    // Ended by what happened, its Brain not yet told.
    await registry().disableChatAmbient(a.app_id, "oc_retell_race", false);
    // An event reads that; before it goes on, an operator turns recording on again, and that is done.
    const meanwhile = racing("chatAmbient", () => on(a, "oc_retell_race"));
    await receiveFeishu(meanwhile, a, event(a, "im.chat.member.user.added_v1", { chat_id: "oc_retell_race", users: [] }));
    const now = await registry().chatAmbient(a.app_id, "oc_retell_race");
    expect(now).toMatchObject({ on: true });
    expect(now.ready_gen).toBe(now.gen);
    expect((await brainOf("oc_retell_race").inspect()).listening).toMatchObject({ on: true, gen: now.gen });
  });

  it("changes how long a chat keeps what is heard only under the generation it read, and says so where that was turned off meanwhile (2)", async () => {
    const a = await app("cli_retention_race");
    feishuFake({ members: ["ou_alice"] });
    expect((await on(a, "oc_retention_race")).status).toBe(200);
    const before = await registry().chatAmbient(a.app_id, "oc_retention_race");
    const meanwhile = racing("chatAmbient", () => admin("POST", ["feishu-apps", a.app_id, "chats", "oc_retention_race", "ambient"], { on: false }));
    const answer = await turnOn(meanwhile, a.app_id, "oc_retention_race", "(operator)", 48 * 3_600_000);
    expect(answer.status).toBe(409);
    const now = await registry().chatAmbient(a.app_id, "oc_retention_race");
    expect(now).toMatchObject({ on: false, gen: before.gen + 1 });
  });

  it("does not let word of the bot being taken out, older than the generation on now, end it (sweep)", async () => {
    const a = await app("cli_old_word");
    feishuFake({ members: ["ou_alice"] });
    const taken = Date.now() - 60_000;
    expect((await on(a, "oc_old_word")).status).toBe(200);
    await receiveFeishu(env as any, a, event(a, "im.chat.member.bot.deleted_v1", { chat_id: "oc_old_word" }, taken));
    expect(await registry().chatAmbient(a.app_id, "oc_old_word")).toMatchObject({ on: true });
  });

  it("says the chat was changed meanwhile, not that recording was ended, where the old check ended nothing (wording)", async () => {
    const a = await app("cli_wording");
    const first = await registry().enableChatAmbient(a.app_id, "oc_wording", "(operator)");
    await registry().markAmbientAnnounced(a.app_id, "oc_wording", first.gen);
    feishuFake({ members: ["ou_alice"], externalFirst: true, duringFacts: async () => { await on(a, "oc_wording", { on: false }); await on(a, "oc_wording"); } });
    const answer = await on(a, "oc_wording");
    expect(answer.status).toBe(409);
    expect((await answer.json()).error).toMatch(/changed meanwhile/);
  });
});

describe("after Codex's seventh review of #172", () => {
  afterEach(() => vi.unstubAllGlobals());
  const event = (a: FeishuApp, type: string, body: Record<string, unknown>, at = Date.now()) => ({ schema: "2.0", header: { event_id: `ev_${Math.random()}`, event_type: type, app_id: a.app_id, tenant_key: "t", create_time: String(at) }, event: body });
  async function app(name: string, defaultOn = false) {
    await registry().createTenant("acme", "Acme");
    await registry().setFeishuApp("acme", { app_id: name, app_secret: "s", encrypt_key: "k", bot_open_id: "ou_bot" });
    await registry().setFeishuAmbient(name, true, defaultOn);
    await registry().setFeishuAmbientAnnounce(name, true);
    return (await registry().feishuApp(name)) as FeishuApp;
  }

  it("asks Feishu again, rather than letting it pass, where word that ends recording is dated before the generation began (1)", async () => {
    const a = await app("cli_uncertain");
    feishuFake({ members: ["ou_alice"] });
    expect((await admin("POST", ["feishu-apps", a.app_id, "chats", "oc_uncertain", "ambient"], { on: true })).status).toBe(200);
    // Dated before this generation's turning on, as a change between the check and the turning on would be. Feishu now says it is external.
    feishuFake({ members: ["ou_alice"], external: true });
    await receiveFeishu(env as any, a, event(a, "im.chat.member.user.added_v1", { chat_id: "oc_uncertain", external: true, users: [] }, Date.now() - 60_000));
    expect(await registry().chatAmbient(a.app_id, "oc_uncertain")).toMatchObject({ on: false, decided: false });
  });

  it("keeps an operator's turning on by hand, with a retention, as their decision for a chat on by default (2)", async () => {
    const a = await app("cli_hand_on", true);
    feishuFake({ members: ["ou_alice"], chats: ["oc_hand_on"] });
    await receiveFeishu(env as any, a, event(a, "im.chat.member.bot.added_v1", { chat_id: "oc_hand_on" }));
    expect(await registry().chatAmbient(a.app_id, "oc_hand_on")).toMatchObject({ on: true, decided: false });
    expect((await admin("POST", ["feishu-apps", a.app_id, "chats", "oc_hand_on", "ambient"], { on: true, retention_hours: 48 })).status).toBe(200);
    expect(await registry().chatAmbient(a.app_id, "oc_hand_on")).toMatchObject({ on: true, decided: true, retention_ms: 48 * 3_600_000 });
  });
});

describe("after Codex's eighth review of #172", () => {
  afterEach(() => vi.unstubAllGlobals());
  const event = (a: FeishuApp, type: string, body: Record<string, unknown>, at = Date.now()) => ({ schema: "2.0", header: { event_id: `ev_${Math.random()}`, event_type: type, app_id: a.app_id, tenant_key: "t", create_time: String(at) }, event: body });
  async function app(name: string) {
    await registry().createTenant("acme", "Acme");
    await registry().setFeishuApp("acme", { app_id: name, app_secret: "s", encrypt_key: "k", bot_open_id: "ou_bot" });
    await registry().setFeishuAmbient(name, true);
    await registry().setFeishuAmbientAnnounce(name, true);
    return (await registry().feishuApp(name)) as FeishuApp;
  }

  it("ends the generation read where Feishu cannot be asked again about the chat (token not to be had)", async () => {
    const a = await app("cli_unaskable");
    const over: Parameters<typeof feishuFake>[0] = { members: ["ou_alice"] };
    feishuFake(over);
    expect((await admin("POST", ["feishu-apps", a.app_id, "chats", "oc_unaskable", "ambient"], { on: true })).status).toBe(200);
    await registry().forgetFeishuToken(a.app_id, "t-app");
    over.tokenFails = true;
    await receiveFeishu(env as any, a, event(a, "im.chat.member.bot.deleted_v1", { chat_id: "oc_unaskable" }, Date.now() - 60_000));
    expect(await registry().chatAmbient(a.app_id, "oc_unaskable")).toMatchObject({ on: false, decided: false });
  });

  it("ends nothing turned on since, where Feishu cannot be asked again and the generation read is no longer on", async () => {
    const a = await app("cli_unaskable_stale");
    const over: Parameters<typeof feishuFake>[0] = { members: ["ou_alice"] };
    feishuFake(over);
    expect((await admin("POST", ["feishu-apps", a.app_id, "chats", "oc_unaskable_stale", "ambient"], { on: true })).status).toBe(200);
    const old = Date.now() - 60_000;
    // While the event is under way, recording is turned off and on again; then Feishu cannot be asked.
    let fired = false;
    const real = (env as any).REGISTRY;
    const meanwhile = Object.defineProperty(Object.create(env as any), "REGISTRY", {
      value: {
        getByName: (name: string) =>
          new Proxy(real.getByName(name), {
            get(target, key) {
              if (key !== "chatAmbient" || fired) return target[key];
              return async (...args: unknown[]) => {
                const answer = await target[key](...args);
                fired = true;
                await admin("POST", ["feishu-apps", a.app_id, "chats", "oc_unaskable_stale", "ambient"], { on: false });
                expect((await admin("POST", ["feishu-apps", a.app_id, "chats", "oc_unaskable_stale", "ambient"], { on: true })).status).toBe(200);
                await registry().forgetFeishuToken(a.app_id, "t-app");
                over.tokenFails = true;
                return answer;
              };
            },
          }),
      },
    });
    await receiveFeishu(meanwhile, a, event(a, "im.chat.member.bot.deleted_v1", { chat_id: "oc_unaskable_stale" }, old));
    const now = await registry().chatAmbient(a.app_id, "oc_unaskable_stale");
    expect(now).toMatchObject({ on: true });
    expect(now.ready_gen).toBe(now.gen);
  });
});

describe("after the external review of #172 at 738759e", () => {
  afterEach(() => vi.unstubAllGlobals());
  async function app(name: string) {
    await registry().createTenant("acme", "Acme");
    await registry().setFeishuApp("acme", { app_id: name, app_secret: "s", encrypt_key: "k", bot_open_id: "ou_bot" });
    await registry().setFeishuAmbient(name, true);
    await registry().setFeishuAmbientAnnounce(name, true);
    return (await registry().feishuApp(name)) as FeishuApp;
  }
  const on = (a: FeishuApp, chat: string, body: Record<string, unknown> = { on: true }) => admin("POST", ["feishu-apps", a.app_id, "chats", chat, "ambient"], body);
  const brainOf = (chat: string) => (env as any).BRAIN.getByName(`acme:chat:${chat}`);

  it("never undoes a generation the group was told of, where a second turning on finds it done and cannot send its card (2)", async () => {
    const a = await app("cli_twice_on");
    const over: Parameters<typeof feishuFake>[0] = { members: ["ou_alice"] };
    feishuFake(over);
    // This one read the chat as off; meanwhile another turned it on all the way. Then cards cannot be sent.
    const meanwhile = racing("chatAmbient", async () => {
      expect((await on(a, "oc_twice_on")).status).toBe(200);
      over.sendFails = true;
    });
    const answer = await turnOn(meanwhile, a.app_id, "oc_twice_on", "(operator)");
    expect(answer.status).toBe(200);
    const now = await registry().chatAmbient(a.app_id, "oc_twice_on");
    expect(now).toMatchObject({ on: true, decided: true });
    expect(now.ready_gen).toBe(now.gen);
    expect((await brainOf("oc_twice_on").inspect()).listening).toMatchObject({ on: true, gen: now.gen });
  });

  it("never undoes a generation another turning on told the group of, where this one's card could not be sent (2)", async () => {
    const a = await app("cli_card_lost");
    const over: Parameters<typeof feishuFake>[0] = { members: ["ou_alice"] };
    feishuFake(over);
    // This one turned it on; before it sends its card, another finishes this same generation, card and all. Then this one's card fails.
    const meanwhile = racing("enableChatAmbient", async () => {
      expect((await on(a, "oc_card_lost")).status).toBe(200);
      over.sendFails = true;
    });
    const answer = await turnOn(meanwhile, a.app_id, "oc_card_lost", "(operator)");
    expect(answer.status).toBe(200);
    const now = await registry().chatAmbient(a.app_id, "oc_card_lost");
    expect(now).toMatchObject({ on: true, gen: 1, decided: true });
    expect(now.ready_gen).toBe(1);
  });

  it("says a turning on was overtaken where it was turned off while the group was being told (2)", async () => {
    const a = await app("cli_off_while_told");
    feishuFake({ members: ["ou_alice"] });
    const meanwhile = racing("enableChatAmbient", () => on(a, "oc_off_while_told", { on: false }));
    const answer = await turnOn(meanwhile, a.app_id, "oc_off_while_told", "(operator)");
    expect(answer.status).toBe(409);
    expect(await registry().chatAmbient(a.app_id, "oc_off_while_told")).toMatchObject({ on: false });
  });

  it("tells the chat's Brain the retention the registry has now, where it changed while a cut-short turning on was being finished (3)", async () => {
    const a = await app("cli_finish_retention");
    feishuFake({ members: ["ou_alice"] });
    const first = await registry().enableChatAmbient(a.app_id, "oc_finish_retention", "(operator)");
    await registry().markAmbientAnnounced(a.app_id, "oc_finish_retention", first.gen);
    const meanwhile = racing("setAmbientRetention", () => registry().setAmbientRetention(a.app_id, "oc_finish_retention", first.gen, 3_600_000, true));
    const answer = await turnOn(meanwhile, a.app_id, "oc_finish_retention", "(operator)", 48 * 3_600_000);
    expect(answer.status).toBe(200);
    expect(answer.body.retention_ms).toBe(3_600_000);
    expect((await brainOf("oc_finish_retention").inspect()).listening).toMatchObject({ on: true, retention_ms: 3_600_000 });
  });
});

describe("recording turned on without a card, as the app says (the default)", () => {
  afterEach(() => vi.unstubAllGlobals());
  async function app(name: string) {
    await registry().createTenant("acme", "Acme");
    await registry().setFeishuApp("acme", { app_id: name, app_secret: "s", encrypt_key: "k", bot_open_id: "ou_bot" });
    expect((await admin("POST", ["feishu-apps", name, "ambient"], { allowed: true })).status).toBe(200);
    return (await registry().feishuApp(name)) as FeishuApp;
  }
  const on = (a: FeishuApp, chat: string) => admin("POST", ["feishu-apps", a.app_id, "chats", chat, "ambient"], { on: true });

  it("turns it on all the way, posting nothing in the chat, unless the app is set to", async () => {
    const a = await app("cli_quiet");
    feishuFake({ members: ["ou_alice"] });
    sent.length = 0;
    expect((await on(a, "oc_quiet")).status).toBe(200);
    expect(sent.filter((each) => each.chat === "oc_quiet")).toEqual([]);
    const now = await registry().chatAmbient(a.app_id, "oc_quiet");
    expect(now).toMatchObject({ on: true, announced_gen: now.gen, ready_gen: now.gen });
    expect((await (env as any).BRAIN.getByName("acme:chat:oc_quiet").inspect()).listening).toMatchObject({ on: true, gen: now.gen });
  });

  it("is not turned off where a card could not have been sent, as none is", async () => {
    const a = await app("cli_quiet_nosend");
    feishuFake({ members: ["ou_alice"], sendFails: true });
    expect((await on(a, "oc_quiet_nosend")).status).toBe(200);
    expect(await registry().chatAmbient(a.app_id, "oc_quiet_nosend")).toMatchObject({ on: true });
  });

  it("posts the card once the app is set to, and only that is changed by setting it", async () => {
    const a = await app("cli_loud");
    feishuFake({ members: ["ou_alice"] });
    const set = await admin("POST", ["feishu-apps", a.app_id, "ambient"], { announce: true });
    expect(set.status).toBe(200);
    expect(await set.json()).toEqual({ announce: true });
    expect(await registry().feishuApp(a.app_id)).toMatchObject({ ambient: 1, ambient_announce: 1 });
    sent.length = 0;
    expect((await on(a, "oc_loud")).status).toBe(200);
    expect(sent.filter((each) => each.chat === "oc_loud" && each.type === "interactive")).toHaveLength(1);
    expect((await admin("POST", ["feishu-apps", a.app_id, "ambient"], { announce: "yes" })).status).toBe(400);
    expect((await admin("POST", ["feishu-apps", "cli_nobody", "ambient"], { announce: false })).status).toBe(404);
  });
});

describe("after Codex's review of #177", () => {
  afterEach(() => vi.unstubAllGlobals());
  const adminIn = async (where: any, path: string[], body: Record<string, unknown>) => (await feishuConnector.admin!({ method: "POST", path, url: new URL("https://agent.test/"), body: async () => body }, where))!;
  async function app(name: string) {
    await registry().createTenant("acme", "Acme");
    await registry().setFeishuApp("acme", { app_id: name, app_secret: "s", encrypt_key: "k", bot_open_id: "ou_bot" });
    expect((await admin("POST", ["feishu-apps", name, "ambient"], { allowed: true })).status).toBe(200);
    return (await registry().feishuApp(name)) as FeishuApp;
  }

  it("saves allowed and announce together, as one: never one request's half with another's (1)", async () => {
    const a = await app("cli_one_save");
    feishuFake({ members: ["ou_alice"] });
    // While one save is under way, an opposite one is made, whole.
    const meanwhile = racing("setFeishuAmbientAnnounce", () => admin("POST", ["feishu-apps", a.app_id, "ambient"], { allowed: false, announce: false }));
    const meanwhileToo = racing("setFeishuAmbient", () => admin("POST", ["feishu-apps", a.app_id, "ambient"], { allowed: false, announce: false }));
    for (const where of [meanwhile, meanwhileToo]) {
      expect((await adminIn(where, ["feishu-apps", a.app_id, "ambient"], { allowed: true, announce: true })).status).toBe(200);
      const now = (await registry().feishuApp(a.app_id)) as FeishuApp;
      expect(Boolean(now.ambient)).toBe(Boolean(now.ambient_announce));
    }
  });

  it("decides whether the group is told as the generation is made, and keeps to it when turning on is finished later (2)", async () => {
    const a = await app("cli_decided_at_gen");
    // Set to post a card while this turning on is checking the chat: the generation it makes is told of it.
    feishuFake({ members: ["ou_alice"], duringFacts: () => admin("POST", ["feishu-apps", a.app_id, "ambient"], { announce: true }) });
    sent.length = 0;
    expect((await admin("POST", ["feishu-apps", a.app_id, "chats", "oc_at_gen", "ambient"], { on: true })).status).toBe(200);
    expect(sent.filter((each) => each.chat === "oc_at_gen" && each.type === "interactive")).toHaveLength(1);
    // A generation made to post a card, cut short before it went out, still posts it when finished after the app stopped posting.
    const b = await app("cli_kept_at_gen");
    await admin("POST", ["feishu-apps", b.app_id, "ambient"], { announce: true });
    const first = await registry().enableChatAmbient(b.app_id, "oc_kept_at_gen", "(operator)");
    await admin("POST", ["feishu-apps", b.app_id, "ambient"], { announce: false });
    feishuFake({ members: ["ou_alice"] });
    sent.length = 0;
    expect((await admin("POST", ["feishu-apps", b.app_id, "chats", "oc_kept_at_gen", "ambient"], { on: true })).status).toBe(200);
    expect(sent.filter((each) => each.chat === "oc_kept_at_gen" && each.type === "interactive")).toHaveLength(1);
    expect(await registry().chatAmbient(b.app_id, "oc_kept_at_gen")).toMatchObject({ gen: first.gen, announce: true });
  });

  it("refuses what it would not do: on-by-default settings without allowed (P2)", async () => {
    const a = await app("cli_combo");
    for (const body of [{ announce: true, default_on: true }, { announce: true, backfill: false }, { announce: false, cursor: "x" }]) {
      const answer = await admin("POST", ["feishu-apps", a.app_id, "ambient"], body);
      expect(answer.status).toBe(400);
    }
    expect(await registry().feishuApp(a.app_id)).toMatchObject({ ambient_announce: 0, ambient_default: 0 });
  });
});

describe("after Codex's second review of #177: generations from before the setting", () => {
  afterEach(() => vi.unstubAllGlobals());
  // A chat's row as the version before wrote it, which never named announce (and always sent the card).
  const asBefore = (app: string, chat: string, over: Record<string, number>) =>
    runInDurableObject((env as any).REGISTRY.getByName("global"), (_i: unknown, state: DurableObjectState) =>
      state.storage.sql.exec("INSERT INTO chat_ambient (app_id, chat, tenant, on_, gen, by_, at, retention_ms, decided, announced_gen, ready_gen) VALUES (?, ?, 'acme', 1, 1, '(operator)', ?, ?, 1, ?, ?)", app, chat, Date.now(), 24 * 3_600_000, over.announced_gen ?? 0, over.ready_gen ?? 0),
    );
  async function app(name: string) {
    await registry().createTenant("acme", "Acme");
    await registry().setFeishuApp("acme", { app_id: name, app_secret: "s", encrypt_key: "k", bot_open_id: "ou_bot" });
    expect((await admin("POST", ["feishu-apps", name, "ambient"], { allowed: true })).status).toBe(200);
    return (await registry().feishuApp(name)) as FeishuApp;
  }

  it("says a generation on and ready from before was announced on a card", async () => {
    const a = await app("cli_upgraded_ready");
    await asBefore(a.app_id, "oc_upgraded_ready", { announced_gen: 1, ready_gen: 1 });
    expect(await registry().chatAmbient(a.app_id, "oc_upgraded_ready")).toMatchObject({ on: true, announce: true });
  });

  it("finishes a generation from before, cut short before its card, with the card", async () => {
    const a = await app("cli_upgraded_cut");
    await asBefore(a.app_id, "oc_upgraded_cut", {});
    feishuFake({ members: ["ou_alice"] });
    sent.length = 0;
    expect((await admin("POST", ["feishu-apps", a.app_id, "chats", "oc_upgraded_cut", "ambient"], { on: true })).status).toBe(200);
    expect(sent.filter((each) => each.chat === "oc_upgraded_cut" && each.type === "interactive")).toHaveLength(1);
  });
});

describe("turning off says nothing in a group that was not told on a card that recording was on", () => {
  afterEach(() => vi.unstubAllGlobals());
  async function app(name: string, announce: boolean) {
    await registry().createTenant("acme", "Acme");
    await registry().setFeishuApp("acme", { app_id: name, app_secret: "s", encrypt_key: "k", bot_open_id: "ou_bot" });
    expect((await admin("POST", ["feishu-apps", name, "ambient"], { allowed: true, announce })).status).toBe(200);
    return (await registry().feishuApp(name)) as FeishuApp;
  }
  const offLines = (chat: string) =>
    runInDurableObject((env as any).BRAIN.getByName(`acme:chat:${chat}`), (_i: unknown, state: DurableObjectState) => state.storage.sql.exec("SELECT idem FROM outbox WHERE idem LIKE 'listening:%:off'").toArray());

  for (const announce of [false, true])
    it(`${announce ? "says" : "does not say"} it was turned off, by an operator or the app, where the generation was ${announce ? "" : "not "}announced`, async () => {
      const a = await app(`cli_off_line_${announce}`, announce);
      feishuFake({ members: ["ou_alice"] });
      for (const chat of [`oc_off_op_${announce}`, `oc_off_app_${announce}`]) expect((await admin("POST", ["feishu-apps", a.app_id, "chats", chat, "ambient"], { on: true })).status).toBe(200);
      await admin("POST", ["feishu-apps", a.app_id, "chats", `oc_off_op_${announce}`, "ambient"], { on: false });
      await admin("POST", ["feishu-apps", a.app_id, "ambient"], { allowed: false });
      for (const chat of [`oc_off_op_${announce}`, `oc_off_app_${announce}`]) {
        expect((await (env as any).BRAIN.getByName(`acme:chat:${chat}`).inspect()).listening).toMatchObject({ on: false });
        expect(await offLines(chat)).toHaveLength(announce ? 1 : 0);
      }
    });
});

describe("after Codex's third review of #177", () => {
  afterEach(() => vi.unstubAllGlobals());
  async function app(name: string, announce: boolean) {
    await registry().createTenant("acme", "Acme");
    await registry().setFeishuApp("acme", { app_id: name, app_secret: "s", encrypt_key: "k", bot_open_id: "ou_bot" });
    expect((await admin("POST", ["feishu-apps", name, "ambient"], { allowed: true, announce })).status).toBe(200);
    return (await registry().feishuApp(name)) as FeishuApp;
  }
  const brainOf = (chat: string) => (env as any).BRAIN.getByName(`acme:chat:${chat}`);
  const offLines = (chat: string) => runInDurableObject(brainOf(chat), (_i: unknown, state: DurableObjectState) => state.storage.sql.exec("SELECT idem FROM outbox WHERE idem LIKE 'listening:%:off'").toArray());

  it("says it is off where the card went out, though its Brain was not yet told it was on, and once only (P2a)", async () => {
    const a = await app("cli_card_then_off", true);
    feishuFake({ members: ["ou_alice"] });
    const meanwhile = racing("markAmbientAnnounced", () => admin("POST", ["feishu-apps", a.app_id, "ambient"], { allowed: false }));
    expect((await turnOn(meanwhile, a.app_id, "oc_card_then_off", "(operator)")).status).toBe(409);
    expect(await offLines("oc_card_then_off")).toHaveLength(1);
    await admin("POST", ["feishu-apps", a.app_id, "ambient"], { allowed: false });
    expect(await offLines("oc_card_then_off")).toHaveLength(1);
  });

  it("says nothing where the generation ending sent no card, whatever its Brain still has of one before (P2b)", async () => {
    const a = await app("cli_no_card_sent", false);
    feishuFake({ members: ["ou_alice"] });
    expect((await admin("POST", ["feishu-apps", a.app_id, "chats", "oc_no_card_sent", "ambient"], { on: true })).status).toBe(200);
    // Off in the registry, its Brain not told; then on again under a generation that is to post a card, cut short before it did.
    await registry().disableChatAmbient(a.app_id, "oc_no_card_sent", true);
    await admin("POST", ["feishu-apps", a.app_id, "ambient"], { announce: true });
    await registry().enableChatAmbient(a.app_id, "oc_no_card_sent", "(operator)");
    expect((await brainOf("oc_no_card_sent").inspect()).listening).toMatchObject({ on: true });
    await admin("POST", ["feishu-apps", a.app_id, "ambient"], { allowed: false });
    expect(await offLines("oc_no_card_sent")).toHaveLength(0);
  });
});

describe("after Codex's fourth review of #177", () => {
  afterEach(() => vi.unstubAllGlobals());
  async function app(name: string, announce: boolean) {
    await registry().createTenant("acme", "Acme");
    await registry().setFeishuApp("acme", { app_id: name, app_secret: "s", encrypt_key: "k", bot_open_id: "ou_bot" });
    expect((await admin("POST", ["feishu-apps", name, "ambient"], { allowed: true, announce })).status).toBe(200);
    return (await registry().feishuApp(name)) as FeishuApp;
  }
  const brainOf = (chat: string) => (env as any).BRAIN.getByName(`acme:chat:${chat}`);
  const outbox = (chat: string) => runInDurableObject(brainOf(chat), (_i: unknown, state: DurableObjectState) => state.storage.sql.exec("SELECT idem, text FROM outbox WHERE idem LIKE 'listening:%'").toArray());

  it("says it is off where the card went out and the generation was ended before its sending was heard back, once (3)", async () => {
    const a = await app("cli_sent_unheard", true);
    feishuFake({ members: ["ou_alice"], duringSend: () => admin("POST", ["feishu-apps", a.app_id, "ambient"], { allowed: false }) });
    expect((await turnOn(env as any, a.app_id, "oc_sent_unheard", "(operator)")).status).toBe(409);
    const offs = async () => (await outbox("oc_sent_unheard")).filter((each: any) => /:off$/.test(each.idem));
    expect(await offs()).toHaveLength(1);
    await admin("POST", ["feishu-apps", a.app_id, "ambient"], { allowed: false });
    expect(await offs()).toHaveLength(1);
  });
});

describe("after Codex's fifth review of #177", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("keeps the off line owed for a card heard back late until its Brain took it, where telling it failed (once, however often asked again)", async () => {
    await registry().createTenant("acme", "Acme");
    await registry().setFeishuApp("acme", { app_id: "cli_late_told_fail", app_secret: "s", encrypt_key: "k", bot_open_id: "ou_bot" });
    expect((await admin("POST", ["feishu-apps", "cli_late_told_fail", "ambient"], { allowed: true, announce: true })).status).toBe(200);
    feishuFake({ members: ["ou_alice"], duringSend: () => admin("POST", ["feishu-apps", "cli_late_told_fail", "ambient"], { allowed: false }) });
    // This turning on's own word to the chat's Brain fails, once.
    let failed = false;
    const real = (env as any).BRAIN;
    const brainDown = Object.defineProperty(Object.create(env as any), "BRAIN", {
      value: {
        getByName: (name: string) =>
          new Proxy(real.getByName(name), {
            get(target, key) {
              if (key === "ambient" && !failed)
                return async () => {
                  failed = true;
                  throw new Error("the Brain could not be reached just then");
                };
              return target[key];
            },
          }),
      },
    });
    await turnOn(brainDown, "cli_late_told_fail", "oc_late_told_fail", "(operator)").catch(() => undefined);
    expect(failed).toBe(true);
    const offs = () => runInDurableObject(real.getByName("acme:chat:oc_late_told_fail"), (_i: unknown, state: DurableObjectState) => state.storage.sql.exec("SELECT idem FROM outbox WHERE idem LIKE 'listening:%:off'").toArray());
    expect(await offs()).toHaveLength(0);
    await admin("POST", ["feishu-apps", "cli_late_told_fail", "ambient"], { allowed: false });
    expect(await offs()).toHaveLength(1);
    await admin("POST", ["feishu-apps", "cli_late_told_fail", "ambient"], { allowed: false });
    await admin("POST", ["feishu-apps", "cli_late_told_fail", "chats", "oc_late_told_fail", "ambient"], { on: false });
    expect(await offs()).toHaveLength(1);
  });
});

describe("after Codex's seventh review of #177", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("does not let a silent ending's late confirmation settle the off line a card heard back since owes (once, however often asked again)", async () => {
    await registry().createTenant("acme", "Acme");
    await registry().setFeishuApp("acme", { app_id: "cli_late_confirm", app_secret: "s", encrypt_key: "k", bot_open_id: "ou_bot" });
    expect((await admin("POST", ["feishu-apps", "cli_late_confirm", "ambient"], { allowed: true, announce: true })).status).toBe(200);
    feishuFake({ members: ["ou_alice"] });
    // Turned on to post a card; the card is on its way.
    await registry().enableChatAmbient("cli_late_confirm", "oc_late_confirm", "(operator)");
    // The app is disallowed. Its Brain takes the ending silently; before its confirmation is written back,
    // the card is heard back as gone out (and its Brain could not be told of that just then).
    const real = (env as any).REGISTRY;
    let fired = false;
    const delayed = Object.defineProperty(Object.create(env as any), "REGISTRY", {
      value: {
        getByName: (name: string) =>
          new Proxy(real.getByName(name), {
            get(target, key) {
              if (key !== "markAmbientCleared" || fired) return target[key];
              return async (...args: unknown[]) => {
                fired = true;
                expect(await registry().markAmbientAnnouncedEnded("cli_late_confirm", "oc_late_confirm", 1)).not.toBeNull();
                return target[key](...args);
              };
            },
          }),
      },
    });
    await feishuConnector.admin!({ method: "POST", path: ["feishu-apps", "cli_late_confirm", "ambient"], url: new URL("https://agent.test/"), body: async () => ({ allowed: false }) }, delayed);
    expect(fired).toBe(true);
    const offs = () => runInDurableObject((env as any).BRAIN.getByName("acme:chat:oc_late_confirm"), (_i: unknown, state: DurableObjectState) => state.storage.sql.exec("SELECT idem FROM outbox WHERE idem LIKE 'listening:%:off'").toArray());
    expect(await offs()).toHaveLength(0);
    await admin("POST", ["feishu-apps", "cli_late_confirm", "ambient"], { allowed: false });
    expect(await offs()).toHaveLength(1);
    await admin("POST", ["feishu-apps", "cli_late_confirm", "ambient"], { allowed: false });
    await admin("POST", ["feishu-apps", "cli_late_confirm", "chats", "oc_late_confirm", "ambient"], { on: false });
    expect(await offs()).toHaveLength(1);
  });
});

describe("after the outside review of #177 at 768a376", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("records a card heard back late for an ended generation once: a second receipt changes nothing settled", async () => {
    await registry().createTenant("acme", "Acme");
    await registry().setFeishuApp("acme", { app_id: "cli_twice_late", app_secret: "s", encrypt_key: "k", bot_open_id: "ou_bot" });
    expect((await admin("POST", ["feishu-apps", "cli_twice_late", "ambient"], { allowed: true, announce: true })).status).toBe(200);
    feishuFake({ members: ["ou_alice"] });
    await registry().enableChatAmbient("cli_twice_late", "oc_twice_late", "(operator)");
    await admin("POST", ["feishu-apps", "cli_twice_late", "ambient"], { allowed: false });
    const first = await registry().markAmbientAnnouncedEnded("cli_twice_late", "oc_twice_late", 1);
    expect(first).toMatchObject({ announced_gen: 1, gen: 2 });
    await admin("POST", ["feishu-apps", "cli_twice_late", "ambient"], { allowed: false });
    expect(await registry().chatAmbient("cli_twice_late", "oc_twice_late")).toMatchObject({ cleared_gen: 2 });
    expect(await registry().markAmbientAnnouncedEnded("cli_twice_late", "oc_twice_late", 1)).toBeNull();
    expect(await registry().chatAmbient("cli_twice_late", "oc_twice_late")).toMatchObject({ cleared_gen: 2 });
    const offs = await runInDurableObject((env as any).BRAIN.getByName("acme:chat:oc_twice_late"), (_i: unknown, state: DurableObjectState) => state.storage.sql.exec("SELECT idem FROM outbox WHERE idem LIKE 'listening:%:off'").toArray());
    expect(offs).toHaveLength(1);
  });
});

/** An env whose registry throws on one method, as one that cannot be reached just then. */
function failing(method: string) {
  const real = (env as any).REGISTRY;
  const wrap = (stub: any) => new Proxy(stub, { get: (target, name) => (name === method ? async () => Promise.reject(new Error("registry unreachable")) : target[name]) });
  return Object.defineProperty(Object.create(env as any), "REGISTRY", { value: { getByName: (name: string) => wrap(real.getByName(name)) } });
}

describe("a member's fixed words to stop recording, settled by the connector against the registry (#179)", () => {
  afterEach(() => vi.unstubAllGlobals());
  let n = 0;
  /** "@bot 关闭群聊记录" in the chat, written now unless said otherwise. */
  const stop = (app: FeishuApp, chat: string, over: Record<string, unknown> = {}) =>
    envelope({ chat_id: chat, message_id: `om_stop${++n}`, content: JSON.stringify({ text: "@_user_1 关闭群聊记录" }), mentions: [{ key: "@_user_1", id: { open_id: "ou_bot" }, name: "Bot", mentioned_type: "bot", tenant_key: "t" }], create_time: String(Date.now()), ...over }, undefined, app.app_id);
  const outbox = (brain: any) => runInDurableObject(brain, (_i: unknown, state: DurableObjectState) => state.storage.sql.exec("SELECT idem, text FROM outbox ORDER BY id").toArray()) as Promise<{ idem: string; text: string }[]>;
  const filed = (brain: any, id: string) => runInDurableObject(brain, (_i: unknown, state: DurableObjectState) => state.storage.sql.exec("SELECT status FROM inbox WHERE source_id = ?", id).toArray());

  it("turns it off in the registry and in the chat's Brain, which empties what it heard and answers", async () => {
    const { app, chat, brain } = await listenedChat();
    await receiveFeishu(env as any, app, envelope({ chat_id: chat, message_id: "om_before" }, undefined, app.app_id));
    expect(await sideRows(brain)).toHaveLength(1);
    const was = await registry().chatAmbient(app.app_id, chat);
    feishuFake();
    await receiveFeishu(env as any, app, stop(app, chat));
    expect(await registry().chatAmbient(app.app_id, chat)).toMatchObject({ on: false, gen: was.gen + 1, cleared_gen: was.gen + 1, decided: true });
    expect((await brain.inspect()).listening).toMatchObject({ on: false, gen: was.gen + 1 });
    expect((await sideRows(brain)).map((each: any) => each.text)).toEqual([null]);
    expect((await outbox(brain)).filter((each) => each.idem === `listening:${was.gen + 1}:off`)).toHaveLength(1);
    // (And no longer passed on here at once: what was kept of the app's listened chats is forgotten.)
    expect((await listenedChats(env as any, app)).has(chat)).toBe(false);
  });

  it("ends a generation the group was told of before its Brain was, and that turning on does not report success (case 1)", async () => {
    await registry().createTenant("acme", "Acme");
    await registry().setFeishuApp("acme", { app_id: "cli_window", app_secret: "s", encrypt_key: "k", bot_open_id: "ou_bot" });
    await registry().setFeishuAmbient("cli_window", true);
    const app = (await registry().feishuApp("cli_window")) as FeishuApp;
    feishuFake({ members: ["ou_alice"] });
    const brain = (env as any).BRAIN.getByName("acme:chat:oc_window");
    // (The words arrive once the generation is marked told, and before its Brain is.)
    const meanwhile = racing("markAmbientAnnounced", () => receiveFeishu(env as any, app, stop(app, "oc_window")));
    const answer = await turnOn(meanwhile, app.app_id, "oc_window", "(operator)");
    expect(answer.status).toBe(409);
    const now = await registry().chatAmbient(app.app_id, "oc_window");
    expect(now).toMatchObject({ on: false, cleared_gen: now.gen });
    expect(await listenedChats(env as any, app)).toEqual(new Map());
    expect((await brain.inspect()).listening).toMatchObject({ on: false, gen: now.gen });
    expect((await outbox(brain)).filter((each) => each.idem === `listening:${now.gen}:off`)).toHaveLength(1);
  });

  it("takes nothing as off where the registry cannot be asked: nothing is filed or answered, and the words delivered again turn it off (cases 2, 6)", async () => {
    const { app, chat, brain } = await listenedChat();
    const was = await registry().chatAmbient(app.app_id, chat);
    feishuFake();
    const words = stop(app, chat);
    await expect(receiveFeishu(failing("stopChatAmbientBy"), app, words)).rejects.toThrow();
    expect(await registry().chatAmbient(app.app_id, chat)).toMatchObject({ on: true, gen: was.gen });
    expect((await brain.inspect()).listening).toMatchObject({ on: true, gen: was.gen });
    expect(await filed(brain, words.event.message.message_id)).toEqual([]);
    expect(await outbox(brain)).toEqual([]);
    // (Feishu, told it failed, delivers it again.)
    await receiveFeishu(env as any, app, words);
    expect(await registry().chatAmbient(app.app_id, chat)).toMatchObject({ on: false, gen: was.gen + 1 });
    expect(await filed(brain, words.event.message.message_id)).toEqual([{ status: "done" }]);
  });

  it("ends nothing turned on after the words were written; words dated a little before, as Feishu's clock can be behind, do (cases 3, 4)", async () => {
    const { app, chat, brain } = await listenedChat();
    const was = await registry().chatAmbient(app.app_id, chat);
    feishuFake();
    await receiveFeishu(env as any, app, stop(app, chat, { create_time: String(was.at - 60_000) }));
    expect(await registry().chatAmbient(app.app_id, chat)).toMatchObject({ on: true, gen: was.gen });
    expect((await brain.inspect()).listening).toMatchObject({ on: true, gen: was.gen });
    expect((await outbox(brain)).some((each) => /群聊记录开着/.test(each.text))).toBe(true);
    await receiveFeishu(env as any, app, stop(app, chat, { create_time: String(was.at - 2_000) }));
    expect(await registry().chatAmbient(app.app_id, chat)).toMatchObject({ on: false, gen: was.gen + 1 });
  });

  it("answers words to a chat already off with how it stands, and tells a Brain not yet confirmed off again", async () => {
    const { app, chat, brain } = await listenedChat();
    const ended = await registry().disableChatAmbient(app.app_id, chat, true);
    feishuFake();
    await receiveFeishu(env as any, app, stop(app, chat));
    expect(await registry().chatAmbient(app.app_id, chat)).toMatchObject({ on: false, gen: ended.gen, cleared_gen: ended.gen });
    expect((await brain.inspect()).listening).toMatchObject({ on: false, gen: ended.gen });
    expect((await outbox(brain)).filter((each) => each.idem.startsWith("listening:said:")).map((each) => each.text)).toEqual([expect.stringMatching(/没有开启群聊记录/)]);
  });
});

describe("the fixed words about recording are the sender's own ordinary words alone (#178)", () => {
  afterEach(() => vi.unstubAllGlobals());
  const bot = { key: "@_user_1", id: { open_id: "ou_bot" }, name: "Bot", mentioned_type: "bot", tenant_key: "t" };
  const post = (...line: Record<string, unknown>[]) => ({ message_type: "post", content: JSON.stringify({ zh_cn: { title: "", content: [[{ tag: "at", user_id: "@_user_1" }, ...line]] } }), mentions: [bot] });
  const words = (message: Record<string, unknown>) => normalize(APP, envelope(message))?.event.data?.listening_words;

  it("finds them in a message of plain words, or of rich text with nothing else in it", () => {
    expect(words({ content: JSON.stringify({ text: "@_user_1 stop recording" }), mentions: [bot] })).toBe("off");
    expect(words(post({ tag: "text", text: "关闭群聊记录" }))).toBe("off");
    expect(words(post({ tag: "text", text: "群聊记录状态 " }))).toBe("status");
  });

  it("not in a code block, formatted or quoted text, or among anything else", () => {
    expect(words(post({ tag: "code_block", language: "", text: "stop recording" }))).toBeUndefined();
    expect(words(post({ tag: "md", text: "> stop recording" }))).toBeUndefined();
    expect(words(post({ tag: "text", text: "stop " }, { tag: "code_block", language: "", text: "recording" }))).toBeUndefined();
    expect(words(post({ tag: "a", text: "stop recording", href: "https://x.test/" }))).toBeUndefined();
    expect(words(post({ tag: "text", text: "stop recording" }, { tag: "code_block", language: "", text: "make test" }))).toBeUndefined();
  });

  it("so a post whose code block holds them leaves recording on", async () => {
    const { app, chat, brain } = await listenedChat();
    const was = await registry().chatAmbient(app.app_id, chat);
    feishuFake();
    await receiveFeishu(env as any, app, envelope({ chat_id: chat, message_id: "om_code", create_time: String(Date.now()), ...post({ tag: "code_block", language: "", text: "stop recording" }) }, undefined, app.app_id));
    expect(await registry().chatAmbient(app.app_id, chat)).toMatchObject({ on: true, gen: was.gen });
    expect((await brain.inspect()).listening).toMatchObject({ on: true, gen: was.gen });
  });
});

/** An env whose chat Brains fail once on one method, as one that cannot be reached just then. */
function brainFailingOnce(method: string) {
  const real = (env as any).BRAIN;
  let failed = false;
  const wrap = (stub: any) => new Proxy(stub, { get: (target, name) => (name === method && !failed ? async () => ((failed = true), Promise.reject(new Error("brain unreachable"))) : target[name]) });
  return Object.defineProperty(Object.create(env as any), "BRAIN", { value: { getByName: (name: string) => wrap(real.getByName(name)) } });
}

describe("after Codex's review of #189", () => {
  afterEach(() => vi.unstubAllGlobals());
  let n = 0;
  const bot = { key: "@_user_1", id: { open_id: "ou_bot" }, name: "Bot", mentioned_type: "bot", tenant_key: "t" };
  const stop = (app: FeishuApp, chat: string, over: Record<string, unknown> = {}) =>
    envelope({ chat_id: chat, message_id: `om_r189_${++n}`, content: JSON.stringify({ text: "@_user_1 关闭群聊记录" }), mentions: [bot], create_time: String(Date.now()), ...over }, undefined, app.app_id);
  const outbox = (brain: any) => runInDurableObject(brain, (_i: unknown, state: DurableObjectState) => state.storage.sql.exec("SELECT idem, target, text FROM outbox ORDER BY id").toArray()) as Promise<{ idem: string; target: string; text: string }[]>;
  const sql = (brain: any, query: string, ...args: unknown[]) => runInDurableObject(brain, (_i: unknown, state: DurableObjectState) => state.storage.sql.exec(query, ...(args as SqlStorageValue[])).toArray());

  it("does not end a generation turned on again after the words were first settled, when Feishu delivers them again (#1)", async () => {
    const { app, chat } = await listenedChat();
    feishuFake({ members: ["ou_alice", "ou_bob"] });
    const words = stop(app, chat);
    await receiveFeishu(env as any, app, words);
    expect(await registry().chatAmbient(app.app_id, chat)).toMatchObject({ on: false });
    expect((await admin("POST", ["feishu-apps", app.app_id, "chats", chat, "ambient"], { on: true })).status).toBe(200);
    const again = await registry().chatAmbient(app.app_id, chat);
    await receiveFeishu(env as any, app, words);
    expect(await registry().chatAmbient(app.app_id, chat)).toMatchObject({ on: true, gen: again.gen });
    // (Nor said to have ended the generation it stands under now.)
    expect(await registry().stopChatAmbientBy(app.app_id, chat, words.event.message.message_id, undefined, 5_000)).toMatchObject({ ended: false, state: { on: true, gen: again.gen } });
  });

  it("delivered again after its Brain could not be told, tells it then, and the member is answered that it is off (#1)", async () => {
    const { app, chat, brain } = await listenedChat();
    const was = await registry().chatAmbient(app.app_id, chat);
    feishuFake();
    const words = stop(app, chat);
    await expect(receiveFeishu(brainFailingOnce("ambient"), app, words)).rejects.toThrow();
    await receiveFeishu(env as any, app, words);
    expect(await registry().chatAmbient(app.app_id, chat)).toMatchObject({ on: false, gen: was.gen + 1, cleared_gen: was.gen + 1 });
    expect((await brain.inspect()).listening).toMatchObject({ on: false, gen: was.gen + 1 });
    expect((await outbox(brain)).filter((each) => /群聊记录已关闭/.test(each.text))).not.toHaveLength(0);
  });

  it("takes the words written in reply to a task's question as the stop they settled, once: done, answered, and not left for the question (#2)", async () => {
    const { app, chat, brain } = await listenedChat();
    await sql(brain, "INSERT INTO outbox (idem, target, text, status, next_at, created_at, sent_at, receipt, ask) VALUES ('ask:q1', ?, 'which repo?', 'sent', 0, 0, 1, ?, ?)", JSON.stringify({ connector: "feishu", address: { app_id: app.app_id, chat_id: chat } }), JSON.stringify({ subject: "feishu:message:om_q", holder: "" }), JSON.stringify({ code: "QQQQ" }));
    feishuFake();
    const words = stop(app, chat, { parent_id: "om_q", root_id: "om_q" });
    await receiveFeishu(env as any, app, words);
    expect(await registry().chatAmbient(app.app_id, chat)).toMatchObject({ on: false });
    expect(await sql(brain, "SELECT status FROM inbox WHERE source_id = ?", words.event.message.message_id)).toEqual([{ status: "done" }]);
    expect((await outbox(brain)).filter((each) => /群聊记录已关闭/.test(each.text))).not.toHaveLength(0);
  });

  it("answers in the topic the words were written in, also where the group is told on its own (#4)", async () => {
    const { app, chat, brain } = await listenedChat();
    const was = await registry().chatAmbient(app.app_id, chat);
    feishuFake();
    await receiveFeishu(env as any, app, stop(app, chat, { thread_id: "omt_topic", root_id: "om_root" }));
    const off = (await outbox(brain)).filter((each) => /群聊记录已关闭/.test(each.text));
    expect(off.map((each) => JSON.parse(each.target).address.thread_id ?? null).sort()).toEqual([null, "omt_topic"]);
    expect(off.some((each) => each.idem === `listening:${was.gen + 1}:off`)).toBe(true);
  });

  it("does not take words split over paragraphs, or struck through, for the fixed words; ordinary runs of one paragraph still are (#3)", () => {
    const words = (lines: Record<string, unknown>[][]) => normalize(APP, envelope({ message_type: "post", content: JSON.stringify({ zh_cn: { title: "", content: lines } }), mentions: [bot] }))?.event.data?.listening_words;
    const at = { tag: "at", user_id: "@_user_1" };
    expect(words([[at, { tag: "text", text: "recor" }], [{ tag: "text", text: "ding" }]])).toBeUndefined();
    expect(words([[at, { tag: "text", text: "recording", style: ["lineThrough"] }]])).toBeUndefined();
    expect(words([[at, { tag: "text", text: "stop ", style: [] }, { tag: "text", text: "recording" }]])).toBe("off");
  });
});

describe("after Codex's second review of #189: words settled with nothing changed are still settled", () => {
  afterEach(() => vi.unstubAllGlobals());
  let n = 0;
  const bot = { key: "@_user_1", id: { open_id: "ou_bot" }, name: "Bot", mentioned_type: "bot", tenant_key: "t" };
  const stop = (app: FeishuApp, chat: string, over: Record<string, unknown> = {}) =>
    envelope({ chat_id: chat, message_id: `om_r189b_${++n}`, content: JSON.stringify({ text: "@_user_1 关闭群聊记录" }), mentions: [bot], create_time: String(Date.now()), ...over }, undefined, app.app_id);
  const sql = (brain: any, query: string, ...args: unknown[]) => runInDurableObject(brain, (_i: unknown, state: DurableObjectState) => state.storage.sql.exec(query, ...(args as SqlStorageValue[])).toArray());

  it("answers words to a chat recording was never turned on in, as the first turning on is still being checked, with how it stands, once", async () => {
    const { app } = await listenedChat();
    const brain = (env as any).BRAIN.getByName("acme:chat:oc_r189b_never");
    feishuFake();
    const words = stop(app, "oc_r189b_never");
    await receiveFeishu(env as any, app, words);
    expect(await sql(brain, "SELECT status FROM inbox WHERE source_id = ?", words.event.message.message_id)).toEqual([{ status: "done" }]);
    expect((await sql(brain, "SELECT text FROM outbox")).map((each: any) => each.text)).toEqual([expect.stringMatching(/没有开启群聊记录/)]);
  });

  it("takes stale words in reply to a task's question as settled: recording stays on, they are answered, and nothing is left pending", async () => {
    const { app, chat, brain } = await listenedChat();
    const was = await registry().chatAmbient(app.app_id, chat);
    await sql(brain, "INSERT INTO outbox (idem, target, text, status, next_at, created_at, sent_at, receipt, ask) VALUES ('ask:q2', ?, 'which repo?', 'sent', 0, 0, 1, ?, ?)", JSON.stringify({ connector: "feishu", address: { app_id: app.app_id, chat_id: chat } }), JSON.stringify({ subject: "feishu:message:om_q2", holder: "" }), JSON.stringify({ code: "QQQR" }));
    feishuFake();
    const words = stop(app, chat, { parent_id: "om_q2", root_id: "om_q2", create_time: String(was.at - 60_000) });
    await receiveFeishu(env as any, app, words);
    expect(await registry().chatAmbient(app.app_id, chat)).toMatchObject({ on: true, gen: was.gen });
    expect(await sql(brain, "SELECT status FROM inbox WHERE source_id = ?", words.event.message.message_id)).toEqual([{ status: "done" }]);
    expect((await sql(brain, "SELECT text FROM outbox")).some((each: any) => /群聊记录开着/.test(each.text))).toBe(true);
  });
});

describe("after Codex's third review of #189: the answer to stop words is how recording stands as they were settled, or newer", () => {
  afterEach(() => vi.unstubAllGlobals());
  const bot = { key: "@_user_1", id: { open_id: "ou_bot" }, name: "Bot", mentioned_type: "bot", tenant_key: "t" };
  const sql = (brain: any, query: string, ...args: unknown[]) => runInDurableObject(brain, (_i: unknown, state: DurableObjectState) => state.storage.sql.exec(query, ...(args as SqlStorageValue[])).toArray());

  it("says it is on to words dated before a generation recorded but not yet told to the Brain, which stays on", async () => {
    await registry().createTenant("acme", "Acme");
    await registry().setFeishuApp("acme", { app_id: "cli_r189c", app_secret: "s", encrypt_key: "k", bot_open_id: "ou_bot" });
    await registry().setFeishuAmbient("cli_r189c", true);
    const app = (await registry().feishuApp("cli_r189c")) as FeishuApp;
    feishuFake({ members: ["ou_alice"] });
    const brain = (env as any).BRAIN.getByName("acme:chat:oc_r189c");
    const words = envelope({ chat_id: "oc_r189c", message_id: "om_r189c", content: JSON.stringify({ text: "@_user_1 关闭群聊记录" }), mentions: [bot], create_time: String(Date.now() - 60_000) }, undefined, app.app_id);
    const meanwhile = racing("markAmbientAnnounced", () => receiveFeishu(env as any, app, words));
    expect((await turnOn(meanwhile, app.app_id, "oc_r189c", "(operator)")).status).toBe(200);
    expect(await registry().chatAmbient(app.app_id, "oc_r189c")).toMatchObject({ on: true });
    expect(await sql(brain, "SELECT status FROM inbox WHERE source_id = 'om_r189c'")).toEqual([{ status: "done" }]);
    expect((await sql(brain, "SELECT text FROM outbox")).map((each: any) => each.text)).toEqual([expect.stringMatching(/群聊记录开着/)]);
  });
});

describe("after Codex's review of #190", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("says, with how recording stands as stop words were settled, which configuration of it that was", async () => {
    const { app, chat } = await listenedChat();
    const changed = await registry().setAmbientRetention(app.app_id, chat, (await registry().chatAmbient(app.app_id, chat)).gen, 72 * 3_600_000, true);
    const settled = await wordsOff(env as any, app.app_id, chat, "om_r190_conf", changed.at - 60_000);
    expect(settled).toEqual({ on: true, gen: changed.gen, retention_ms: 72 * 3_600_000, conf: changed.conf, ended: false });
    expect(changed.conf).toBeGreaterThan(0);
  });
});
