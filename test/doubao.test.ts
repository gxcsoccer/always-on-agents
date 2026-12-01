/**
 * Handing work to Doubao Work for a person, through the chat connector they write in: the whole
 * way, with the real Brain and stand-ins for the two outside services.
 */
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { doubaoConnector, grantName } from "../src/connectors/doubao";
import { challengeOf } from "../src/connectors/feishu-grant";
import { normalize } from "../src/connectors/feishu";
import { scopeName } from "../src/events";
import type { FeishuApp } from "../src/registry";
import { call, installFakeModel, model, modelCalls, say, wake } from "./helpers";

const TENANT = "work";
const CHAT_APP = "cli_chat";
const WORK_APP = "cli_work";
const ORG = "org_w";
const APP: FeishuApp = { app_id: CHAT_APP, tenant: TENANT, app_secret: "chat-secret", encrypt_key: null, verification_token: null, bot_open_id: "ou_bot", token: null, token_expires_at: null, transport: "long_connection", oauth_v2: 0, oauth_offline: 0 };
const SCOPE = "auth:user.id:read doubao:session.event:write doubao:session.message:read doubao:session:write";

/** Doubao Work and the chat service, as far as these tests need them. */
const world = {
  /** What the bot sent in the chat: cards and words. */
  sent: [] as { to: string; type: string; content: any }[],
  codes: new Map<string, { union_id: string; open_id: string; tenant_key: string; challenge: string; redirect: string }>(),
  tokens: new Map<string, { union_id: string; open_id: string; tenant_key: string; good: boolean }>(),
  /** Conversations in Doubao Work: whose, and the messages in each, oldest first. */
  sessions: new Map<string, { owner: string; messages: any[] }>(),
  /** Every write Doubao took, by its key. */
  taken: new Map<string, { body: string; answer: any }>(),
  /** Every write asked of Doubao, as made. */
  writes: [] as { path: string; body: any; bearer: string }[],
  /** How many of the next writes Doubao takes without the answer coming back. */
  dropAnswers: 0,
  /** How many of the next writes get no answer and are not taken either. */
  /** Cards replaced where they were shown. */
  closed: [] as any[],
  unreachable: 0,
  /** Doubao's account service gives no answer at all. */
  accountsDown: false,
  /** How many of the next writes Doubao takes and answers "ok" to, without saying what it made of them. */
  bareAnswers: 0,
  /** Runs while a write is being made, before Doubao takes it. */
  duringWrite: undefined as undefined | (() => unknown),
  /** How many messages Doubao lists at a time. */
  pageSize: 100,
  /** Every listing of messages asked of Doubao. */
  listings: [] as string[],
  /** Everything the person has allowed the Doubao app, here or elsewhere. */
  scope: SCOPE,
  /** Whether a token is issued for only what the exchange asks for, as Doubao does. */
  narrows: true,
  issued: 0,
};

function installWorld() {
  world.sent.length = 0;
  world.codes.clear();
  world.tokens.clear();
  world.sessions.clear();
  world.taken.clear();
  world.writes.length = 0;
  world.dropAnswers = 0;
  world.closed.length = 0;
  world.unreachable = 0;
  world.accountsDown = false;
  world.scope = SCOPE;
  world.narrows = true;
  world.bareAnswers = 0;
  world.duringWrite = undefined;
  world.pageSize = 100;
  world.listings.length = 0;
  const modelFetch = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.host === "model.test") return modelFetch(input, init);
    const bearer = String((init?.headers as Record<string, string> | undefined)?.authorization ?? "").replace(/^Bearer /, "");
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (url.host === "open.feishu.cn") {
      if (url.pathname.endsWith("/auth/v3/tenant_access_token/internal")) return Response.json({ code: 0, tenant_access_token: "t-app", expire: 7200 });
      if (url.pathname.endsWith("/im/v1/messages") || /\/im\/v1\/messages\/[^/]+\/reply$/.test(url.pathname)) {
        const content = JSON.parse(body.content);
        const words = body.msg_type === "text" || body.msg_type === "post";
        world.sent.push({ to: body.receive_id ?? `reply:${/\/messages\/([^/]+)\/reply$/.exec(url.pathname)?.[1] ?? ""}`, type: words ? "text" : body.msg_type, content: body.msg_type === "post" ? { text: content.zh_cn.content.flat().map((each: any) => each.text).join("") } : content });
        return Response.json({ code: 0, data: { message_id: `om_sent_${world.sent.length}` } });
      }
      // A card shown to one member of a chat, there (and taken away once it is over).
      if (url.pathname.endsWith("/ephemeral/v1/send")) {
        world.sent.push({ to: `only:${body.chat_id}:${body.open_id}`, type: body.msg_type, content: body.card });
        return Response.json({ code: 0, data: { message_id: `om_sent_${world.sent.length}` } });
      }
      if (url.pathname.endsWith("/ephemeral/v1/delete")) world.closed.push({ id: body.message_id });
      if (init?.method === "PATCH") world.closed.push(JSON.parse(body.content));
      // Reactions and the like: taken, and of no interest here.
      return Response.json({ code: 0, data: {} });
    }
    if (world.accountsDown && url.host === "accounts.doubao.com") throw new Error("network");
    if (url.host === "accounts.doubao.com" && url.pathname === "/oauth/v3/token") {
      const consent = world.codes.get(body.code);
      world.codes.delete(body.code);
      if (body.client_id !== WORK_APP || body.client_secret !== "work-secret") return Response.json({ code: 20002 }, { status: 400 });
      if (!consent || consent.redirect !== body.redirect_uri || (await challengeOf(String(body.code_verifier))) !== consent.challenge) return Response.json({ code: 20003 }, { status: 400 });
      const token = `d-${++world.issued}`;
      world.tokens.set(token, { ...consent, good: true });
      return Response.json({ code: 0, access_token: token, expires_in: 7200, token_type: "Bearer", scope: world.narrows && typeof body.scope === "string" ? body.scope.split(" ").filter((each: string) => world.scope.split(" ").includes(each)).join(" ") : world.scope });
    }
    const user = world.tokens.get(bearer);
    if (url.host === "accounts.doubao.com" && url.pathname === "/open-apis/authen/v1/user_info") return user?.good ? Response.json({ code: 0, data: { open_id: user.open_id, union_id: user.union_id, tenant_key: user.tenant_key } }) : Response.json({ code: 99991668 }, { status: 401 });
    if (url.host !== "open.doubao.com" || !url.pathname.startsWith("/open-apis/agent/v1/sessions")) throw new Error(`unexpected fetch to ${url.href}`);
    if (!user?.good) return Response.json({ code: 99991677 }, { status: 401 });
    const into = /\/sessions\/([^/]+)\/(events|messages)$/.exec(url.pathname);
    if (into?.[2] === "messages") {
      const session = world.sessions.get(into[1]);
      if (!session || session.owner !== user.union_id) return Response.json({ code: 3440004 }, { status: 404 });
      world.listings.push(url.search);
      const newestFirst = [...session.messages].reverse();
      const from = Number(url.searchParams.get("page_token") ?? 0);
      const more = from + world.pageSize < newestFirst.length;
      return Response.json({ code: 0, data: { messages: newestFirst.slice(from, from + world.pageSize), has_more: more, ...(more ? { page_token: String(from + world.pageSize) } : {}) } });
    }
    // A write. The same key with the same words is answered as it was the first time; with other words it is refused.
    world.writes.push({ path: url.pathname, body, bearer });
    await world.duringWrite?.();
    if (world.unreachable > 0) return (world.unreachable--, Promise.reject(new Error("network")));
    const before = world.taken.get(body.uuid);
    if (before) return before.body === JSON.stringify(body) ? Response.json(before.answer) : Response.json({ code: 3440009, msg: "request conflict" }, { status: 409 });
    const id = into ? into[1] : `sess_${world.sessions.size + 1}`;
    if (into && world.sessions.get(id)?.owner !== user.union_id) return Response.json({ code: 3440004 }, { status: 404 });
    const session = world.sessions.get(id) ?? { owner: user.union_id, messages: [] };
    world.sessions.set(id, session);
    const mine = { id: `msg_${id}_${session.messages.length + 1}`, session_id: id, role: "user", status: "completed", items: [{ type: "text", text: (body.initial_events ?? body.events)[0].contents[0].text }] };
    session.messages.push(mine);
    const answer = { code: 0, data: { ...(into ? {} : { id }), messages: [mine] } };
    world.taken.set(body.uuid, { body: JSON.stringify(body), answer });
    if (world.dropAnswers > 0) return (world.dropAnswers--, Promise.reject(new Error("network")));
    if (world.bareAnswers > 0) return (world.bareAnswers--, Response.json({ code: 0, data: {} }));
    return Response.json(answer);
  });
}

/** Doubao's reply to the newest thing asked in a conversation. */
function doubaoReplies(session: string, text: string, status = "completed", artifacts: any[] = [], to = -1) {
  const messages = world.sessions.get(session)!.messages;
  const asked = messages.filter((each) => each.role === "user").at(to);
  const at = messages.findIndex((each) => each.role === "assistant" && each.reply_id === asked.id);
  const reply = { id: `reply_${asked.id}`, session_id: session, role: "assistant", status, reply_id: asked.id, items: [{ type: "reasoning", text: "thinking" }, ...(text ? [{ type: "text", text }] : []), ...artifacts] };
  if (at >= 0) messages[at] = reply;
  else messages.push(reply);
}

let people = 0;
/** Each time that is made to have come is a different one. */
let ticks = 0;
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const rowsOf = (stub: any, query: string, ...args: unknown[]): Promise<any[]> => runInDurableObject(stub, (_i: unknown, state: DurableObjectState) => state.storage.sql.exec(query, ...(args as any[])).toArray());
const admin = (method: string, path: string, body?: unknown) => (exports as any).default.fetch(new Request(`https://agent.test/v1/admin/${path}`, { method, headers: { authorization: "Bearer test-admin", "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) })) as Promise<Response>;
const pair = (more: Record<string, unknown> = {}) => admin("POST", "doubao/apps", { for: { connector: "feishu", app_id: CHAT_APP }, app_id: WORK_APP, app_secret: "work-secret", ...more });

function someone() {
  const openId = `ou_w${++people}`;
  const unionId = `on_w${people}`;
  const stub = (env as any).BRAIN.getByName(scopeName({ tenant: TENANT, kind: "user", id: openId })) as any;
  let n = 0;
  const event = (text: string, union: string | undefined = unionId, replyingTo?: string) =>
    normalize(APP, {
      schema: "2.0",
      header: { event_type: "im.message.receive_v1", tenant_key: ORG, app_id: CHAT_APP },
      event: { sender: { sender_type: "user", tenant_key: ORG, sender_id: { open_id: openId, ...(union ? { union_id: union } : {}) } }, message: { message_id: `om_${openId}_${++n}`, chat_id: `oc_${openId}`, chat_type: "p2p", message_type: "text", content: JSON.stringify({ text }), ...(replyingTo ? { parent_id: replyingTo } : {}) } },
    })!.event;
  const quiet = async () => {
    const busy = () =>
      runInDurableObject(stub, (_i: unknown, state: DurableObjectState) => {
        const some = (query: string) => state.storage.sql.exec(query).toArray().length > 0;
        const run = state.storage.sql.exec("SELECT r.retry_at FROM runs r JOIN meta m ON m.value = r.id WHERE m.key = 'active_run'").toArray()[0] as { retry_at: number | null } | undefined;
        const next = state.storage.sql.exec("SELECT next_at FROM outbox WHERE status = 'pending' ORDER BY id LIMIT 1").toArray()[0] as { next_at: number } | undefined;
        return (run !== undefined && !(run.retry_at && run.retry_at > Date.now())) || some("SELECT 1 FROM inbox WHERE status = 'pending'") || (next !== undefined && next.next_at <= Date.now());
      });
    for (let i = 0; i < 300; i++) {
      await wake(stub);
      if (!(await busy())) return;
      await sleep(10);
    }
    throw new Error("the Brain did not come to rest");
  };
  const says = async (text: string, union?: string, replyingTo?: string) => {
    await stub.ingest(event(text, union, replyingTo));
    await quiet();
  };
  const grant = async () => (env as any).DOUBAO_GRANTS.getByName(await grantName({ chat_app_id: CHAT_APP, tenant_key: ORG, open_id: openId })) as any;
  /** Lets what is due happen: the grant telling the Brain, the Brain carrying on. */
  const settle = async () => {
    await runDurableObjectAlarm(await grant());
    await vi.waitFor(async () => expect((await runInDurableObject(await grant(), (_i: unknown, state: DurableObjectState) => state.storage.get<any>("grant")))?.owed).toBeUndefined(), { interval: 5 });
    await quiet();
  };
  /** As though the time to ask again about what is waited for had come. */
  const later = async () => {
    await rowsOf(stub, "UPDATE continuations SET check_at = ? WHERE status = 'waiting' AND check_at IS NOT NULL", ++ticks);
    await quiet();
  };
  /** The id the chat gave the bot's message that said exactly this. */
  const sentAs = (text: string) => `om_sent_${world.sent.findIndex((each) => each.type === "text" && each.content.text === text) + 1}`;
  const heard = () => world.sent.filter((each) => each.to === `oc_${openId}` && each.type === "text").map((each) => String(each.content.text));
  const cards = () => world.sent.filter((each) => each.to === `oc_${openId}` && each.type === "interactive").map((each) => each.content);
  const requests = (): Promise<{ status: string; why: string | null; condition: string }[]> => rowsOf(stub, "SELECT status, why, condition FROM continuations ORDER BY rowid");
  return { openId, unionId, stub, event, says, quiet, settle, later, heard, cards, requests, grant, sentAs };
}

type Person = ReturnType<typeof someone>;

/** A person writing to the agent in a chat several people share, and what that chat's own Brain does. */
function inGroup(chatId: string, person: Person) {
  const stub = (env as any).BRAIN.getByName(scopeName({ tenant: TENANT, kind: "chat", id: chatId })) as any;
  let n = 0;
  const event = (text: string) =>
    normalize(APP, {
      schema: "2.0",
      header: { event_type: "im.message.receive_v1", tenant_key: ORG, app_id: CHAT_APP },
      event: {
        sender: { sender_type: "user", tenant_key: ORG, sender_id: { open_id: person.openId, union_id: person.unionId } },
        message: { message_id: `om_${chatId}_${person.openId}_${++n}`, chat_id: chatId, chat_type: "group", message_type: "text", content: JSON.stringify({ text: `@_user_1 ${text}` }), mentions: [{ key: "@_user_1", id: { open_id: "ou_bot" }, name: "Agent", mentioned_type: "bot" }] },
      },
    })!.event;
  const quiet = async () => {
    const busy = () =>
      runInDurableObject(stub, (_i: unknown, state: DurableObjectState) => {
        const some = (query: string) => state.storage.sql.exec(query).toArray().length > 0;
        const run = state.storage.sql.exec("SELECT r.retry_at FROM runs r JOIN meta m ON m.value = r.id WHERE m.key = 'active_run'").toArray()[0] as { retry_at: number | null } | undefined;
        const next = state.storage.sql.exec("SELECT next_at FROM outbox WHERE status = 'pending' ORDER BY id LIMIT 1").toArray()[0] as { next_at: number } | undefined;
        return (run !== undefined && !(run.retry_at && run.retry_at > Date.now())) || some("SELECT 1 FROM inbox WHERE status = 'pending'") || (next !== undefined && next.next_at <= Date.now());
      });
    for (let i = 0; i < 300; i++) {
      await wake(stub);
      if (!(await busy())) return;
      await sleep(10);
    }
    throw new Error("the chat's Brain did not come to rest");
  };
  const says = async (text: string) => {
    await stub.ingest(event(text));
    await quiet();
  };
  /** Lets what is due happen: the grant telling every Brain it owes word, this one carrying on. */
  const settle = async () => {
    await runDurableObjectAlarm(await person.grant());
    await vi.waitFor(async () => expect((await runInDurableObject(await person.grant(), (_i: unknown, state: DurableObjectState) => state.storage.get<any>("grant")))?.owed).toBeUndefined(), { interval: 5 });
    await quiet();
  };
  const later = async () => {
    await rowsOf(stub, "UPDATE continuations SET check_at = ? WHERE status = 'waiting' AND check_at IS NOT NULL", ++ticks);
    await quiet();
  };
  /** What everyone in the chat was told in words; and the cards only this person was shown there. */
  const heard = () => world.sent.filter((each) => (each.to === chatId || each.to.startsWith(`reply:om_${chatId}_`)) && each.type === "text").map((each) => String(each.content.text));
  const everyone = () => world.sent.filter((each) => (each.to === chatId || each.to.startsWith(`reply:om_${chatId}_`)) && each.type === "interactive");
  return { stub, says, quiet, settle, later, heard, everyone };
}
const WAIT_OVER = "刚才要做的事一直在等你授权，已经超时，所以没有做。还需要的话，请再跟我说一遍。";
const linkOn = (card: any) => new URL(card.elements.find((e: any) => e.tag === "action").actions[0].url);
/** The person goes through Doubao's consent page as some account, and comes back. */
async function consent(authorize: URL, as: { unionId: string; openId?: string; org?: string }): Promise<Response> {
  const back = new URL(authorize.searchParams.get("redirect_uri")!);
  back.searchParams.set("state", authorize.searchParams.get("state")!);
  const code = `code${Math.random().toString(36).slice(2)}`;
  world.codes.set(code, { union_id: as.unionId, open_id: as.openId ?? "ou_under_the_other_app", tenant_key: as.org ?? ORG, challenge: authorize.searchParams.get("code_challenge")!, redirect: authorize.searchParams.get("redirect_uri")! });
  back.searchParams.set("code", code);
  return (exports as any).default.fetch(new Request(back));
}
const toolOutputs = (asked: any = modelCalls.at(-1)): any[] => {
  const input = asked.input as any[];
  return input.slice(input.map((each) => each.role).lastIndexOf("user") + 1).filter((each) => each.type === "function_call_output").map((each) => JSON.parse(each.output));
};
/** The workers a call to the model was offered, by name. */
const workersOffered = (asked: any): string[] => asked.tools.find((t: any) => t.name === "hand_over")?.parameters.properties.worker.enum ?? [];
/** Hands something to Doubao: something new, or going on with the piece of work of that id (`true`: going on, without saying with which). */
const asks = (text: string, from: string | boolean = false) => (typeof from === "string" ? call("hand_over", { worker: "doubao", title: "t", brief: text, continue_from: from, repository: null, replaces: null }) : call("doubao_ask", { text, carry_on: from }));
/** The id of the piece of work a person handed over last. */
const lastWork = async (person: Person): Promise<string> => (await rowsOf(person.stub, "SELECT id FROM work ORDER BY created_at DESC, rowid DESC LIMIT 1"))[0].id;
const UNDER_WAY = "已经交出去处理了，需要一些时间。完成后我会把结果发给你。";
/** Asks for something, authorises when invited, and is left with the work handed over. */
async function handsOver(person: Person, text = "调研一下向量数据库") {
  model.replies([asks(text)], [say("")]);
  await person.says(`让豆包${text}`);
  expect((await consent(linkOn(person.cards().at(-1)), person)).status).toBe(200);
  await person.settle();
  return [...world.sessions.keys()].at(-1)!;
}

beforeEach(async () => {
  installFakeModel();
  installWorld();
  const registry = (env as any).REGISTRY.getByName("global");
  await registry.createTenant(TENANT, TENANT);
  await registry.setFeishuApp(TENANT, { app_id: CHAT_APP, app_secret: "chat-secret", bot_open_id: "ou_bot", transport: "long_connection" });
  await admin("DELETE", `doubao/apps/${CHAT_APP}`);
});

describe("handing work to Doubao Work", () => {
  it("is not there at all until the operator pairs the chat app, and never names the secret back", async () => {
    const ann = someone();
    model.replies([say("好的")]);
    await ann.says("让豆包调研一下");
    expect(workersOffered(modelCalls[0])).not.toContain("doubao");

    const set = await pair();
    expect(set.status).toBe(200);
    expect(JSON.stringify(await set.json())).not.toContain("work-secret");
    expect(await (await admin("GET", `doubao/apps/${CHAT_APP}`)).text()).not.toContain("work-secret");
    model.replies([say("好的")]);
    await ann.says("让豆包调研一下");
    expect(workersOffered(modelCalls[1])).toContain("doubao");
    // Under the one tool for handing work over, and not under a name of its own.
    expect(modelCalls[1].tools.map((t: any) => t.name)).not.toContain("doubao_ask");
    // An unknown chat app cannot be paired; a person's id under one app is not who they are under another.
    expect((await admin("POST", "doubao/apps", { for: { connector: "feishu", app_id: "cli_unknown" }, app_id: WORK_APP, app_secret: "s" })).status).toBe(404);
    expect((await pair({ match: "open_id" })).status).toBe(400);

    expect((await admin("DELETE", `doubao/apps/${CHAT_APP}`)).status).toBe(200);
    model.replies([say("好的")]);
    await ann.says("让豆包调研一下");
    expect(workersOffered(modelCalls[2])).not.toContain("doubao");
  });

  it("asks the person to authorise, hands the work over once as them, says so, and brings the reply back when it is done", async () => {
    await pair();
    const bea = someone();
    model.replies([asks("调研一下向量数据库")], [say("")]);
    await bea.says("让豆包调研一下向量数据库");
    // Nothing was sent to Doubao; she is shown how to authorise, with the paired app and for these things only.
    expect(world.writes).toEqual([]);
    expect(toolOutputs()).toEqual([{ waiting: true, request: expect.any(String), note: expect.stringContaining("something has to happen first") }]);
    const authorize = linkOn(bea.cards()[0]);
    expect(authorize.origin + authorize.pathname).toBe("https://accounts.doubao.com/open-apis/authen/v1/authorize");
    expect(Object.fromEntries(authorize.searchParams)).toMatchObject({ client_id: WORK_APP, redirect_uri: "https://agent.test/v1/doubao/oauth/callback", scope: "doubao:session:write doubao:session.event:write doubao:session.message:read", code_challenge_method: "S256" });

    // She authorises (under the other app she has another open_id; it is the union_id that says it is her).
    const back = await consent(authorize, bea);
    expect(await back.text()).toContain("授权成功");
    await bea.settle();
    // Handed over once, as her, in her words as the model put them; and she is told so by the system.
    expect(world.writes.map((each) => [each.path, each.body.initial_events[0].contents[0].text])).toEqual([["/open-apis/agent/v1/sessions", "调研一下向量数据库"]]);
    expect(bea.heard()).toEqual([UNDER_WAY]);
    expect((await bea.requests()).map((each) => each.status)).toEqual(["waiting"]);

    // Doubao is still at it: asked again later, and nothing is said meanwhile.
    doubaoReplies("sess_1", "", "in_progress");
    await bea.later();
    expect(bea.heard()).toEqual([UNDER_WAY]);
    // Done: its words and what it made are put before the model, and her answer goes out.
    doubaoReplies("sess_1", "向量数据库有三类。", "completed", [{ type: "artifact", name: "调研报告", artifact_type: "doc", url: "https://example.doubao.com/docx/abc" }]);
    model.replies([call("send_message", { text: "豆包的结论：向量数据库有三类。" })], [say("")]);
    await bea.later();
    expect(toolOutputs(modelCalls.at(-2))).toEqual([{ text: "向量数据库有三类。", made: [{ name: "调研报告", kind: "doc", link: "https://example.doubao.com/docx/abc" }], note: expect.any(String) }]);
    expect(bea.heard()).toEqual([UNDER_WAY, "豆包的结论：向量数据库有三类。"]);
    expect(world.writes).toHaveLength(1);
    expect((await bea.requests()).map((each) => each.status)).toEqual(["done"]);
    expect(await (await bea.grant()).status()).toMatchObject({ authorised: true, work: { answered: 1 } });
  });

  it("with a standing authorisation hands over at once, and a follow-up goes into the same conversation", async () => {
    await pair();
    const cy = someone();
    const session = await handsOver(cy);
    doubaoReplies(session, "第一版。");
    model.replies([call("send_message", { text: "第一版。" })], [say("")]);
    await cy.later();

    model.replies([asks("再补充成本对比", await lastWork(cy))], [say("")]);
    await cy.says("让豆包再补充成本对比");
    expect(toolOutputs()).toEqual([{ waiting: true, request: expect.any(String), note: expect.stringContaining("handed over") }]);
    expect(world.writes.map((each) => each.path)).toEqual(["/open-apis/agent/v1/sessions", `/open-apis/agent/v1/sessions/${session}/events`]);
    expect(cy.cards()).toHaveLength(1);
    doubaoReplies(session, "成本对比如下。");
    model.replies([call("send_message", { text: "成本对比如下。" })], [say("")]);
    await cy.later();
    expect(cy.heard().at(-1)).toBe("成本对比如下。");
  });

  it("goes on with the piece of work that is named, whatever the person's last answer was, and with none that is not theirs here", async () => {
    await pair();
    const cy = someone();
    const a = await handsOver(cy, "调研 A");
    const idA = await lastWork(cy);
    doubaoReplies(a, "A 的结论。");
    model.replies([call("send_message", { text: "A 的结论。" })], [say("")]);
    await cy.later();
    // Something new, without Doubao being named: whether to hand it over is the agent's to judge, and it is handed over.
    model.replies([asks("调研 B")], [say("")]);
    await cy.says("调研 B");
    const b = [...world.sessions.keys()].at(-1)!;
    expect(b).not.toBe(a);
    doubaoReplies(b, "B 的结论。");
    model.replies([call("send_message", { text: "B 的结论。" })], [say("")]);
    await cy.later();

    // B's answer is the last they had. The agent names A: it is theirs, so it goes to A's conversation.
    const before = world.writes.length;
    model.replies([asks("A 再深入一点", idA)], [say("")]);
    await cy.says("A 那个再深入一点");
    expect(world.writes.slice(before).map((each) => each.path)).toEqual([`/open-apis/agent/v1/sessions/${a}/events`]);
    doubaoReplies(a, "更深入的 A。");
    model.replies([call("send_message", { text: "更深入的 A。" })], [say("")]);
    await cy.later();

    // Going on without saying with which is not guessed; nor is a piece that does not exist turned into something new, or into another.
    const then = world.writes.length;
    const sessions = world.sessions.size;
    model.replies([asks("再补充", true)], [say("")]);
    await cy.says("再补充");
    expect(JSON.stringify(toolOutputs())).toContain("was not said which piece of work");
    expect(JSON.stringify(toolOutputs())).not.toContain("something new");
    model.replies([asks("再补充", "call_nope")], [say("")]);
    await cy.says("再补充一下");
    expect(JSON.stringify(toolOutputs())).toContain("there is no piece of work");
    // Under the tool's own name, with the field a kept request is kept with: that is not a new call's to give, so no piece is named.
    model.replies([call("doubao_ask", { text: "再补充", carry_on: true, from: idA })], [say("")]);
    await cy.says("再补充一点");
    expect(JSON.stringify(toolOutputs())).toContain("is named in continue_from; nothing was sent");
    // The same without saying that it goes on with something: not handed over as something new in its place.
    const none = world.sessions.size;
    model.replies([call("doubao_ask", { text: "再补充", from: idA })], [say("")]);
    await cy.says("再补充一点点");
    expect(JSON.stringify(toolOutputs())).toContain("is named in continue_from; nothing was sent");
    expect(world.sessions.size).toBe(none);
    // A piece that was handed over and never answered within its time is not gone on with.
    model.replies([asks("调研 C")], [say("")]);
    await cy.says("让豆包调研 C");
    const idC = await lastWork(cy);
    const sent = world.writes.length;
    await runInDurableObject(await cy.grant(), async (_i: unknown, state: DurableObjectState) => {
      const stored = (await state.storage.get<any>("grant"))!;
      stored.ops[idC].deadline = Date.now() - 1;
      await state.storage.put("grant", stored);
    });
    model.replies([asks("C 接着做", idC)], [say("")]);
    await cy.says("C 接着做");
    expect(JSON.stringify(toolOutputs())).toContain("can no longer be gone on with");
    expect(JSON.stringify(toolOutputs())).toContain("only if they then ask for that");
    expect(world.writes).toHaveLength(sent);
    // One done under an authorisation that is no longer the one in force: said as that, and the agent is not told to start it anew.
    await runInDurableObject(await cy.grant(), async (_i: unknown, state: DurableObjectState) => {
      const stored = (await state.storage.get<any>("grant"))!;
      stored.ops[idA].generation = stored.ops[idA].generation + 1;
      await state.storage.put("grant", stored);
    });
    model.replies([asks("A 接着做", idA)], [say("")]);
    await cy.says("A 接着做");
    const told = JSON.stringify(toolOutputs());
    expect(told).toContain("it cannot be gone on with");
    expect(told).toContain("only if they then ask for that");
    expect(told).not.toContain("Hand this over as something new");
    expect(world.writes).toHaveLength(sent);
    const then2 = world.writes.length;
    // Somebody else names it: it is not theirs.
    const eve = someone();
    model.replies([asks("接着做", idA)], [say("")]);
    await eve.says("接着做");
    expect(JSON.stringify(toolOutputs())).toContain("there is no piece of work");
    expect(world.writes).toHaveLength(then2);
    expect(world.sessions.size).toBe(sessions + 1);
  });

  it("keeps one row in the index of work for each piece handed over, through authorising, waiting again and the answer; a follow-up is a row of its own", async () => {
    await pair();
    const cy = someone();
    const work = () => rowsOf(cy.stub, "SELECT id, worker, person, state, condition FROM work ORDER BY created_at, id");
    model.replies([asks("调研 A")], [say("")]);
    await cy.says("让豆包调研 A");
    // Waiting for their authorisation: already a piece of work, under the request's own id.
    const request = (await rowsOf(cy.stub, "SELECT id FROM continuations"))[0].id;
    expect(await work()).toMatchObject([{ id: request, worker: "doubao", person: cy.openId, state: "open", condition: expect.stringContaining("|auth|") }]);
    expect((await consent(linkOn(cy.cards()[0]), cy)).status).toBe(200);
    await cy.settle();
    // Handed over and waiting for the reply: the same row, waiting on something else.
    expect(await work()).toMatchObject([{ id: request, state: "open", condition: expect.stringContaining("|reply|") }]);
    expect(world.writes).toHaveLength(1);
    doubaoReplies([...world.sessions.keys()][0], "A 的结论。");
    model.replies([call("send_message", { text: "A 的结论。" })], [say("")]);
    await cy.later();
    expect(await work()).toMatchObject([{ id: request, state: "done" }]);

    model.replies([asks("再深入", request)], [say("")]);
    await cy.says("再深入");
    expect((await work()).map((each) => each.state)).toEqual(["done", "open"]);
  });

  it("is offered to nobody, and answers nothing of its own, while the deployment has it turned off", async () => {
    await pair();
    const eve = someone();
    (env as any).CONNECTORS_OFF = "github, doubao";
    try {
      model.replies([say("")]);
      await eve.says("让豆包调研 A");
      expect(workersOffered(modelCalls[0])).not.toContain("doubao");
      expect((await (exports as any).default.fetch(new Request("https://agent.test/v1/doubao/oauth/callback?state=x&code=y"))).status).toBe(404);
      // What a connector turned off brought in is not taken up.
      const { wanted } = await import("../src/connectors");
      expect(wanted(env as any, "github", "message")).toBe(false);
      expect(wanted(env as any, "feishu", "message")).toBe(true);
    } finally {
      delete (env as any).CONNECTORS_OFF;
    }
    // Turned on again: offered as before.
    model.replies([say("")]);
    await eve.says("让豆包调研 B");
    expect(workersOffered(modelCalls.at(-1))).toContain("doubao");
  });

  it("still brings back what was handed over before it was turned off, and gives it to the person", async () => {
    await pair();
    const gus = someone();
    const session = await handsOver(gus, "调研 C");
    (env as any).CONNECTORS_OFF = "doubao";
    try {
      doubaoReplies(session, "C 的结论。");
      model.replies([call("send_message", { text: "C 的结论。" })], [say("")]);
      await gus.later();
      expect(gus.heard().at(-1)).toBe("C 的结论。");
      expect(await rowsOf(gus.stub, "SELECT state FROM work")).toEqual([{ state: "done" }]);
    } finally {
      delete (env as any).CONNECTORS_OFF;
    }
  });

  it("is not offered, nor taken, for a message that came in while it was on and is taken up after it was turned off", async () => {
    await pair();
    const fay = someone();
    await fay.stub.ingest(fay.event("让豆包调研 A"));
    (env as any).CONNECTORS_OFF = "doubao";
    try {
      model.replies([call("hand_over", { worker: "doubao", title: "调研", brief: "调研 A", continue_from: null, repository: null, replaces: null })], [say("")]);
      await fay.quiet();
      expect(workersOffered(modelCalls[0])).not.toContain("doubao");
      expect(JSON.stringify(toolOutputs(modelCalls[1]))).toContain("no worker");
      expect(fay.cards()).toEqual([]);
      expect(await fay.requests()).toEqual([]);
    } finally {
      delete (env as any).CONNECTORS_OFF;
    }
  });

  it("is handed work through the one tool for all workers: something new, a follow-up by the id of the piece it follows, its standing and its end", async () => {
    await pair();
    const cy = someone();
    const hand = (brief: string, continue_from: string | null = null, more: Record<string, unknown> = {}) => call("hand_over", { worker: "doubao", title: "调研", brief, continue_from, repository: null, replaces: null, ...more });
    // What the model is told: the worker by name and what it is for, and the sandbox's own option as nobody else's.
    model.replies([hand("调研 A")], [say("")]);
    await cy.says("让豆包调研 A");
    const tool = modelCalls[0].tools.find((t: any) => t.name === "hand_over");
    expect(tool.parameters.properties.worker.enum).toEqual(["sandbox", "doubao"]);
    expect(tool.description).toContain("doubao (does things as the person");
    expect(tool.parameters.properties.repository.description).toContain('Only for the worker "sandbox"');
    expect(modelCalls[0].tools.map((t: any) => t.name)).toEqual(expect.arrayContaining(["work_status", "cancel_work"]));
    expect(modelCalls[0].tools.map((t: any) => t.name)).not.toEqual(expect.arrayContaining(["dispatch_task"]));
    const first = (await rowsOf(cy.stub, "SELECT id FROM continuations"))[0].id;
    expect(toolOutputs()).toEqual([{ waiting: true, request: first, note: expect.any(String) }]);
    expect((await consent(linkOn(cy.cards()[0]), cy)).status).toBe(200);
    await cy.settle();
    const session = [...world.sessions.keys()][0];
    expect(world.sessions.get(session)!.messages[0].items?.[0]?.text ?? JSON.stringify(world.writes[0].body)).toContain("调研 A");

    // While it is under way it is listed as work, with its id and its worker, and not among the requests that wait.
    model.replies([call("work_status", { work_id: first })], [say("")]);
    await cy.says("怎么样了");
    const told = modelCalls.at(-2).instructions as string;
    expect(told).toContain(`- ${first} [doubao]`);
    expect(told.split("Requests that are waiting")[1] ?? "").not.toContain(first);
    // How it stands, and nothing of what it brought back.
    expect(toolOutputs()).toEqual([{ work_id: first, worker: "doubao", state: expect.stringMatching(/^waiting_for_result/) }]);
    expect(told).toContain("waiting_for_result");

    doubaoReplies(session, "A 的结论。");
    model.replies([call("send_message", { text: "A 的结论。" })], [say("")]);
    await cy.later();
    // A follow-up, by the id of the piece it follows: into the same conversation, without the name.
    const before = world.writes.length;
    model.replies([hand("再深入一点", first)], [say("")]);
    await cy.says("再深入一点");
    expect((modelCalls.at(-2).instructions as string)).toContain(`- ${first} [doubao]`);
    expect(world.writes.slice(before).map((each) => each.path)).toEqual([`/open-apis/agent/v1/sessions/${session}/events`]);
    const second = (await rowsOf(cy.stub, "SELECT id FROM continuations ORDER BY rowid"))[1].id;

    // Stopped on the person's word: the request that carries it is called off.
    model.replies([call("cancel_work", { work_id: second })], [call("send_message", { text: "不等了" })], [say("")]);
    await cy.says("算了不用了");
    // Handed over already: only the waiting for it stops here, and the model is told to say that.
    expect(toolOutputs(modelCalls.at(-2))[0]).toMatchObject({ ok: true, cancelled: second, how: "no_longer_waited_for" });
    expect((await rowsOf(cy.stub, "SELECT state FROM work ORDER BY created_at, rowid")).map((each) => each.state)).toEqual(["done", "cancelled"]);

    // The agent has answered since, and they do not name Doubao: going on with the first piece is still the agent's to choose.
    model.replies([hand("补充成本", first)], [say("")]);
    await cy.says("补充成本");
    expect(world.writes.at(-1)!.path).toBe(`/open-apis/agent/v1/sessions/${session}/events`);
    // An option of another worker's, and a piece of work that is nobody's here.
    model.replies([hand("调研 B", null, { repository: "https://github.com/acme/app" })], [call("work_status", { work_id: "nope" })], [say("")]);
    await cy.says("让豆包调研 B");
    expect(JSON.stringify(toolOutputs(modelCalls.at(-2)))).toContain('has no option repository');
    expect(JSON.stringify(toolOutputs())).toContain("there is no piece of work nope here");
    expect(world.writes).toHaveLength(before + 2);
  });

  it("lists and tells of work by what is kept of it on either side, and stops what was not yet handed over as that", async () => {
    await pair();
    const cy = someone();
    const hand = (brief: string, continue_from: string | null = null, more: Record<string, unknown> = {}) => call("hand_over", { worker: "doubao", title: "调研", brief, continue_from, repository: null, replaces: null, ...more });
    // Waiting for their authorisation: said as that, and stopping it stops the work itself (nothing was handed over).
    model.replies([hand("调研 A")], [say("")]);
    await cy.says("让豆包调研 A");
    const first = (await rowsOf(cy.stub, "SELECT id FROM continuations"))[0].id;
    // As a request kept before there was an index: its row is gone, and it is found all the same.
    await rowsOf(cy.stub, "DELETE FROM work");
    model.replies([call("work_status", { work_id: first })], [call("cancel_work", { work_id: first })], [call("send_message", { text: "好的" })], [say("")]);
    await cy.says("怎么样了？算了不要了");
    expect((modelCalls.at(-4).instructions as string)).toMatch(new RegExp(`- ${first} \\[doubao\\] .*waiting_for_authorisation`));
    expect(toolOutputs(modelCalls.at(-3))[0]).toMatchObject({ work_id: first, state: expect.stringMatching(/^waiting_for_authorisation/) });
    expect(toolOutputs(modelCalls.at(-2))[1]).toMatchObject({ ok: true, cancelled: first, how: "stopped" });

    // Two pieces of work, both answered.
    const a = await handsOver(cy, "调研 A");
    doubaoReplies(a, "A 的结论。");
    model.replies([call("send_message", { text: "A 的结论。" })], [say("")]);
    await cy.later();
    model.replies([hand("调研 B")], [say("")]);
    await cy.says("让豆包调研 B");
    const b = [...world.sessions.keys()].at(-1)!;
    doubaoReplies(b, "B 的结论。");
    model.replies([call("send_message", { text: "B 的结论。" })], [say("")]);
    await cy.later();
    const ids = (await rowsOf(cy.stub, "SELECT id FROM work WHERE state = 'done' ORDER BY created_at, rowid")).map((each) => each.id);
    expect(ids).toHaveLength(2);
    // A piece that never had to wait and whose taking is not known: listed, and told of, by its row alone.
    world.unreachable = 2;
    model.replies([hand("调研 C")], [call("send_message", { text: "没能确认。" })], [say("")]);
    await cy.says("让豆包调研 C");
    const lost = (await rowsOf(cy.stub, "SELECT id FROM work WHERE state = 'unknown'"))[0].id;
    model.replies([call("work_status", { work_id: lost })], [say("")]);
    await cy.says("C 怎么样了");
    expect((modelCalls.at(-2).instructions as string)).toContain(`- ${lost} [doubao]`);
    expect(toolOutputs()).toEqual([{ work_id: lost, worker: "doubao", state: "unknown" }]);
    // Their authorisation is taken away: what was done under it is no longer listed, nor told of. (What never waited was kept under none, and stays.)
    expect((modelCalls.at(-2).instructions as string)).toContain(`- ${ids[0]} [doubao]`);
    expect((await admin("DELETE", `doubao/grants/${CHAT_APP}/${ORG}/${cy.openId}`)).status).toBe(200);
    model.replies([call("work_status", { work_id: ids[0] })], [say("")]);
    await cy.says("A 那个呢");
    expect((modelCalls.at(-2).instructions as string)).not.toContain(`- ${ids[0]} [doubao]`);
    expect((modelCalls.at(-2).instructions as string)).not.toContain(`- ${ids[1]} [doubao]`);
    expect(JSON.stringify(toolOutputs())).toContain("there is no piece of work");
    // Somebody else's run finds none of it.
    const eve = someone();
    model.replies([call("work_status", { work_id: lost })], [say("")]);
    await eve.says("让豆包看看");
    expect(JSON.stringify(toolOutputs())).toContain("there is no piece of work");
  });

  it("says a piece Doubao turned away outright for want of authorisation was not handed over, and stops it as that", async () => {
    await pair();
    const cy = someone();
    const first = await handsOver(cy, "调研 A");
    doubaoReplies(first, "A 的结论。");
    model.replies([call("send_message", { text: "A 的结论。" })], [say("")]);
    await cy.later();
    // Their token is no longer taken. A second piece is turned away with it: nothing of it was handed over.
    for (const token of world.tokens.values()) token.good = false;
    const sessions = world.sessions.size;
    model.replies([asks("调研 B")], [say("")]);
    await cy.says("让豆包调研 B");
    expect(world.sessions.size).toBe(sessions);
    const id = (await rowsOf(cy.stub, "SELECT id FROM continuations ORDER BY rowid"))[1].id;
    expect(await rowsOf(cy.stub, "SELECT handed FROM work WHERE id = ?", id)).toEqual([{ handed: 0 }]);
    model.replies([call("work_status", { work_id: id })], [call("cancel_work", { work_id: id })], [call("send_message", { text: "好的" })], [say("")]);
    await cy.says("怎么样了？算了");
    expect(toolOutputs(modelCalls.at(-3))[0].state).toMatch(/^waiting_for_authorisation \(not handed over yet/);
    expect(toolOutputs(modelCalls.at(-2))[1]).toMatchObject({ cancelled: id, how: "stopped" });
  });

  it("says that work already handed over may still be finished, when it is stopped while waiting for a new authorisation", async () => {
    await pair();
    const cy = someone();
    await handsOver(cy, "调研 A");
    const id = (await rowsOf(cy.stub, "SELECT id FROM continuations"))[0].id;
    // Their token stops being taken: the work waits on a new authorisation, and was handed over all the same.
    for (const token of world.tokens.values()) token.good = false;
    await cy.later();
    expect(cy.cards()).toHaveLength(2);
    // That it was handed over is what its own record says, kept with the work: not that the person happened to be told so here.
    await rowsOf(cy.stub, "DELETE FROM outbox WHERE idem LIKE 'underway:%'");
    expect(await rowsOf(cy.stub, "SELECT handed FROM work")).toEqual([{ handed: 1 }]);
    model.replies([call("work_status", { work_id: id })], [call("cancel_work", { work_id: id })], [call("send_message", { text: "不等了" })], [say("")]);
    await cy.says("怎么样了？算了");
    expect(toolOutputs(modelCalls.at(-3))[0].state).toMatch(/^waiting_for_authorisation \(it was handed over already/);
    expect(toolOutputs(modelCalls.at(-2))[1]).toMatchObject({ cancelled: id, how: "no_longer_waited_for" });

    // A piece from before this was kept with the work: known to have been handed over only by what the person was told.
    const old = someone();
    await handsOver(old, "调研 B");
    const was = (await rowsOf(old.stub, "SELECT id FROM continuations"))[0].id;
    await rowsOf(old.stub, "UPDATE work SET handed = 0");
    model.replies([call("cancel_work", { work_id: was })], [call("send_message", { text: "不等了" })], [say("")]);
    await old.says("算了");
    expect(toolOutputs(modelCalls.at(-2))[0]).toMatchObject({ cancelled: was, how: "no_longer_waited_for" });
    // It is kept from then on, so it is still said once the notice it was read from is gone.
    expect(await rowsOf(old.stub, "SELECT handed FROM work")).toEqual([{ handed: 1 }]);
    await rowsOf(old.stub, "DELETE FROM outbox WHERE idem LIKE 'underway:%'");
    model.replies([call("work_status", { work_id: was })], [call("cancel_work", { work_id: was })], [say("")]);
    await old.says("取消了吗");
    expect(toolOutputs(modelCalls.at(-2))[0].state).toMatch(/^cancelled \(no longer waited for here/);
    expect(JSON.stringify(toolOutputs(modelCalls.at(-1))[1])).toContain("the worker may still finish it over there");
  });

  it("says the same of work that is called off under the name for requests: that it may still be finished over there", async () => {
    await pair();
    const cy = someone();
    await handsOver(cy, "调研 A");
    const id = (await rowsOf(cy.stub, "SELECT id FROM continuations"))[0].id;
    for (const token of world.tokens.values()) token.good = false;
    await cy.later();
    // The model reaches for the tool that calls a request off: it is the same piece of work, and is told the same of it.
    model.replies([call("cancel_request", { request_id: id, ask: "你是说取消刚才的调研吗？" })], [call("send_message", { text: "不等了" })], [say("")]);
    await cy.says("算了");
    expect(toolOutputs(modelCalls.at(-2))[0]).toMatchObject({ cancelled: id, how: "no_longer_waited_for" });
    expect((await cy.requests()).map((each: any) => each.status)).toEqual(["cancelled"]);
    // Asked to call it off once more, or how it stands: still that it is only no longer waited for here.
    model.replies([call("cancel_request", { request_id: id, ask: "" })], [call("work_status", { work_id: id })], [say("")]);
    await cy.says("取消了吗");
    expect(JSON.stringify(toolOutputs(modelCalls.at(-2))[0])).toContain("the worker may still finish it over there");
    expect(toolOutputs(modelCalls.at(-1))[1].state).toMatch(/^cancelled \(no longer waited for here/);
  });

  it("is there where several people talk: for the one who asked and as them, with the way in shown to them alone and the answer said to all", async () => {
    await pair();
    const ann = someone();
    const bob = someone();
    const chat = "oc_team";
    const here = inGroup(chat, ann);
    const there = inGroup(chat, bob);
    model.replies([asks("调研 A")], [say("")]);
    await here.says("调研一下 A");
    // Offered, though the operator has not turned document reading on for chats: the two are not tied.
    expect(workersOffered(modelCalls[0])).toContain("doubao");
    expect(modelCalls[0].tools.map((t: any) => t.name)).not.toContain("feishu_read_document");
    // The way in is shown to her alone, in the chat (as every connector's is), never where the others see it: a card
    // that says which piece of work it is for. Nothing to her elsewhere, and nothing about it said in the chat.
    const direct = () => world.sent.filter((each) => each.to === `only:${chat}:${ann.openId}` && each.type === "interactive").map((each) => each.content);
    expect(direct()).toHaveLength(1);
    expect(world.sent.filter((each) => each.to === ann.openId)).toEqual([]);
    expect(here.everyone()).toEqual([]);
    // In her own words, not the agent's rendering of them.
    expect(JSON.stringify(direct()[0])).toContain("调研一下 A");
    expect(JSON.stringify(direct()[0])).toContain("其他正在等授权的交办也会一起继续");
    expect(here.heard()).toEqual([]);
    // With a mark of its own, so that she can tell which card goes with which request.
    expect(direct()[0].header.title.content).toMatch(/^需要你的授权 · [2-9A-Z]{4}$/);
    // While it waits for her it is hers to ask about and to stop there: listed for her runs (the chat was told of it), and for nobody else's.
    model.replies([call("work_status", { work_id: "x" })], [say("")]);
    await here.says("怎么样了");
    const waitingId = (await rowsOf(here.stub, "SELECT id FROM work"))[0].id;
    expect((modelCalls.at(-2).instructions as string)).toMatch(new RegExp(`- ${waitingId} \\[doubao\\] .*waiting_for_authorisation`));
    model.replies([say("")]);
    await there.says("在吗");
    expect((modelCalls.at(-1).instructions as string)).not.toContain(waitingId);
    // She authorises: the request in the chat's own Brain is carried on (it is told, as her own conversation is).
    expect((await consent(linkOn(direct()[0]), ann)).status).toBe(200);
    await here.settle();
    expect(world.writes).toHaveLength(1);
    expect(here.heard()).toContain(UNDER_WAY);
    const session = [...world.sessions.keys()][0];
    doubaoReplies(session, "A 的结论。");
    model.replies([call("send_message", { text: "A 的结论。" })], [say("")]);
    await here.later();
    // The answer is said in the chat.
    expect(here.heard().at(-1)).toBe("A 的结论。");
    const id = (await rowsOf(here.stub, "SELECT id FROM work"))[0].id;

    // Another member: the piece of work is not theirs to go on with, to ask about, or to see listed.
    const before = world.writes.length;
    model.replies([asks("接着做", id)], [say("")]);
    await there.says("接着 A 再做一点");
    // And nothing of hers is in what the agent is given for him: not the call, not the id of her piece of work. What was said in the chat is.
    const given = JSON.stringify(modelCalls.at(-2).input);
    expect(given).not.toContain(id);
    expect((modelCalls.at(-2).input as any[]).filter((each) => each.type === "function_call" || each.type === "function_call_output")).toEqual([]);
    expect(given).not.toContain("can now be carried on");
    expect(given).not.toContain("A 的结论。");
    expect((modelCalls.at(-2).instructions as string)).not.toContain(`- ${id} [doubao]`);
    expect(JSON.stringify(toolOutputs())).toContain("there is no piece of work");
    expect(world.writes).toHaveLength(before);
    model.replies([call("work_status", { work_id: id })], [say("")]);
    await there.says("A 那个怎么样了");
    expect(JSON.stringify(toolOutputs())).toContain("there is no piece of work");
    // She herself goes on with it there.
    model.replies([asks("再深入", id)], [say("")]);
    await here.says("A 再深入一点");
    expect((modelCalls.at(-2).instructions as string)).toContain(`- ${id} [doubao]`);
    expect(world.writes.at(-1)!.path).toBe(`/open-apis/agent/v1/sessions/${session}/events`);
    // What the chat remembers is everyone's: a run of hers there, with work of her own before it, writes none of that down.
    model.replies([call("memory_write", { path: "notes/a.md", content: "Ann 让豆包调研了 A" })], [say("")]);
    await here.says("记一下");
    expect(JSON.stringify(toolOutputs())).toContain("nothing is written to this conversation's shared memory");
    // In her private chat it is not there: it was handed over in the other conversation.
    model.replies([asks("再深入", id)], [say("")]);
    await ann.says("A 再深入一点");
    expect(JSON.stringify(toolOutputs())).toContain("there is no piece of work");
  });

  it("carries on each of a person's requests once, in its own place, when they authorise through one of several cards: their private chat and two chats at once", async () => {
    await pair();
    const ann = someone();
    const one = inGroup("oc_one", ann);
    const two = inGroup("oc_two", ann);
    const direct = () => world.sent.filter((each) => each.to === ann.openId && each.type === "interactive").map((each) => each.content);
    model.replies([asks("私聊里的事")], [say("")]);
    await ann.says("调研一下私聊里的事");
    // The same words in two chats are two pieces of work all the same.
    model.replies([asks("群里的事")], [say("")]);
    await one.says("调研一下群里的事");
    model.replies([asks("群里的事")], [say("")]);
    await two.says("调研一下群里的事");
    // A card for each piece of work, each saying which it is for: one in her private chat, one shown to her in each chat.
    const inChat = (id: string) => world.sent.filter((each) => each.to === `only:${id}:${ann.openId}` && each.type === "interactive").map((each) => each.content);
    const cards = [...ann.cards(), ...inChat("oc_one"), ...inChat("oc_two")];
    expect(cards).toHaveLength(3);
    expect(cards.map((each) => ["私聊里的事", "群里的事"].find((text) => JSON.stringify(each).includes(text)))).toEqual(["私聊里的事", "群里的事", "群里的事"]);
    expect(new Set(cards.map((each) => linkOn(each).searchParams.get("state"))).size).toBe(3);
    // And told apart by her: each has its own mark, the one said in the chat it was asked in.
    expect(new Set(cards.map((each) => each.header.title.content)).size).toBe(3);
    // She goes through one of them; the same link again changes nothing.
    const link = linkOn(inChat("oc_one")[0]);
    expect((await consent(link, ann)).status).toBe(200);
    expect((await consent(link, ann)).status).toBe(400);
    await ann.settle();
    await one.quiet();
    await two.quiet();
    // Each piece is handed over once, from its own conversation.
    expect(world.writes).toHaveLength(3);
    expect(world.sessions.size).toBe(3);
    for (const stub of [ann.stub, one.stub, two.stub]) expect((await rowsOf(stub, "SELECT status FROM continuations")).map((each) => each.status)).toEqual(["waiting"]);
    // Each answer is said where its request was made, once, and nowhere else.
    for (const id of world.sessions.keys()) doubaoReplies(id, "豆包的结论。");
    for (const place of [ann, one, two]) {
      model.replies([call("send_message", { text: "这是结果。" })], [say("")]);
      await place.later();
    }
    expect(ann.heard().filter((each) => each === "这是结果。")).toHaveLength(1);
    expect(one.heard().filter((each) => each === "这是结果。")).toHaveLength(1);
    expect(two.heard().filter((each) => each === "这是结果。")).toHaveLength(1);
    expect(world.writes).toHaveLength(3);
    // The cards she did not use are over too: there is nothing left to do through them.
    await vi.waitFor(() => expect(world.closed.length).toBeGreaterThanOrEqual(3), { interval: 5 });
  });

  it("still tells the person's own conversation when what waits was kept before it was written down where work comes from", async () => {
    await pair();
    const old = someone();
    model.replies([asks("调研 A")], [say("")]);
    await old.says("让豆包调研 A");
    // As a version before this one left it: no home, and nothing saying which conversation the work or the invitation came from.
    await runInDurableObject(await old.grant(), async (_i: unknown, state: DurableObjectState) => {
      const stored = (await state.storage.get<any>("grant"))!;
      delete stored.home;
      for (const each of Object.values<any>(stored.ops)) delete each.brain;
      for (const each of stored.pending) delete each.brain;
      await state.storage.put("grant", stored);
    });
    expect((await consent(linkOn(old.cards()[0]), old)).status).toBe(200);
    await old.settle();
    // Told, and carried on: handed over once.
    expect(world.writes).toHaveLength(1);
    expect(old.heard()).toContain(UNDER_WAY);
  });

  it("tells the chat a piece of work was handed over from when the person's authorisation is taken away, and says nothing there of what came back after", async () => {
    await pair();
    const ann = someone();
    const here = inGroup("oc_team2", ann);
    model.replies([asks("调研 A")], [say("")]);
    await here.says("调研一下 A");
    const direct = () => world.sent.filter((each) => each.to === `only:oc_team2:${ann.openId}` && each.type === "interactive").map((each) => each.content);
    expect((await consent(linkOn(direct()[0]), ann)).status).toBe(200);
    await here.settle();
    const session = [...world.sessions.keys()][0];
    // Doubao has its reply ready; before it is fetched and said, her authorisation is taken away.
    doubaoReplies(session, "A 的结论。");
    expect((await admin("DELETE", `doubao/grants/${CHAT_APP}/${ORG}/${ann.openId}`)).status).toBe(200);
    // The chat's own Brain is among those told (it had something of hers under way), and ends the request there.
    await here.settle();
    await here.later();
    expect((await rowsOf(here.stub, "SELECT status FROM continuations")).map((each) => each.status)).toEqual(["void"]);
    expect(here.heard()).not.toContain("A 的结论。");
    expect(here.heard().at(-1)).toContain("不再等了");
    expect(await rowsOf(here.stub, "SELECT state FROM work")).toEqual([{ state: "void" }]);
  });

  it("tells the person where they asked, once, that what waited on their authorisation ran out of time and was not done", async () => {
    await pair();
    const ann = someone();
    const here = inGroup("oc_team3", ann);
    model.replies([asks("review 下这个 issue")], [say("")]);
    await here.says("让豆包 review 下这个 issue");
    // Only she was shown the way in; nothing else was said in the chat.
    expect(world.sent.filter((each) => each.to === `only:oc_team3:${ann.openId}` && each.type === "interactive")).toHaveLength(1);
    expect(here.heard()).toEqual([]);
    // Its time runs out before she authorises.
    await rowsOf(here.stub, "UPDATE continuations SET until = ?, check_at = ? WHERE status = 'waiting'", Date.now() - 1, Date.now() - 1);
    await here.quiet();
    expect((await rowsOf(here.stub, "SELECT status FROM continuations")).map((each) => each.status)).toEqual(["expired"]);
    expect(here.heard()).toEqual([WAIT_OVER]);
    // Looked at again, nothing more is said.
    await rowsOf(here.stub, "UPDATE continuations SET check_at = ?", Date.now() - 1);
    await here.quiet();
    expect(here.heard()).toEqual([WAIT_OVER]);
  });

  it("says what it was waiting on: a confirmation, or something to be set up", async () => {
    await pair();
    for (const [on, line] of [["confirmation", "刚才要做的事一直在等你确认，已经超时，所以没有做。还需要的话，请再跟我说一遍。"], ["link", "刚才要做的事一直在等相关设置完成，已经超时，所以没有做。还需要的话，请再跟我说一遍。"]]) {
      const cy = someone();
      model.replies([asks("写周报")], [say("")]);
      await cy.says("让豆包写周报");
      await rowsOf(cy.stub, "UPDATE continuations SET events = json_set(events, '$.on', ?), until = ?, check_at = ? WHERE status = 'waiting'", on, Date.now() - 1, Date.now() - 1);
      await cy.quiet();
      expect(cy.heard()).toEqual([line]);
    }
  });

  it("says the same, in the person's own conversation, in the language they wrote in", async () => {
    await pair();
    const bo = someone();
    model.replies([asks("research A")], [say("")]);
    await bo.says("Ask Doubao to research A");
    await rowsOf(bo.stub, "UPDATE continuations SET until = ?, check_at = ? WHERE status = 'waiting'", Date.now() - 1, Date.now() - 1);
    await bo.quiet();
    expect(bo.heard()).toEqual(["What you just asked for was waiting for your authorisation and ran out of time, so it was not done. If you still want it, ask me again."]);
  });

  it("asks for a token for this work only, whatever else the person has allowed the app before", async () => {
    await pair();
    const dee = someone();
    world.scope = `${SCOPE} doubao:session:read doubao:session:delete`;
    model.replies([asks("写周报")], [say("")]);
    await dee.says("让豆包写周报");
    expect((await consent(linkOn(dee.cards()[0]), dee)).status).toBe(200);
    expect(await (await dee.grant()).status()).toMatchObject({ authorised: true });
  });

  it("ends the wait when the authorisation does not go through, says so once, and does the work once when asked again", async () => {
    await pair();
    const dee = someone();
    const NOT_DONE = "授权没有完成，你要我做的事还没有做。还需要的话，请再跟我说一遍。";
    // The token comes back reaching further than was asked: not kept.
    world.scope = `${SCOPE} doubao:session:read`;
    world.narrows = false;
    model.replies([asks("写周报")], [say("")]);
    await dee.says("让豆包写周报");
    const first = linkOn(dee.cards()[0]);
    expect((await consent(first, dee)).status).toBe(400);
    await dee.settle();
    expect(await dee.requests()).toMatchObject([{ status: "void" }]);
    expect(dee.heard().filter((each) => each === NOT_DONE)).toHaveLength(1);
    // The card that led nowhere no longer offers its way in.
    await vi.waitFor(() => expect(world.closed.map((each) => each.header.title.content)).toEqual(["授权入口已关闭"]), { interval: 5 });
    // The same link once more changes nothing and says nothing more.
    expect((await consent(first, dee)).status).toBe(400);
    await dee.quiet();
    expect(dee.heard().filter((each) => each === NOT_DONE)).toHaveLength(1);

    // Asked again in the same words: a new way in, and the work is handed over once.
    world.narrows = true;
    model.replies([asks("写周报")], [say("")]);
    await dee.says("让豆包写周报");
    expect(dee.cards()).toHaveLength(2);
    expect((await consent(linkOn(dee.cards()[1]), dee)).status).toBe(200);
    await dee.settle();
    expect(world.writes).toHaveLength(1);
    expect((await dee.requests()).map((each) => each.status)).toEqual(["void", "waiting"]);
  });

  it("ends the wait as well when Doubao cannot be reached while the authorisation is being checked", async () => {
    await pair();
    const dee = someone();
    model.replies([asks("写周报")], [say("")]);
    await dee.says("让豆包写周报");
    world.accountsDown = true;
    const link = linkOn(dee.cards()[0]);
    expect((await consent(link, dee)).status).toBe(400);
    world.accountsDown = false;
    await dee.settle();
    expect(await dee.requests()).toMatchObject([{ status: "void" }]);
    expect(dee.heard().filter((each) => each.startsWith("授权没有完成"))).toHaveLength(1);
    expect((await consent(link, dee)).status).toBe(400);
    expect(await (await dee.grant()).status()).toMatchObject({ authorised: false });
  });

  it("answers each request by its own invitation, however many came to nothing since", async () => {
    await pair();
    const dee = someone();
    const grant = await dee.grant();
    const who = { chat_app_id: CHAT_APP, tenant_key: ORG, open_id: dee.openId, union_id: dee.unionId };
    const app = await (env as any).REGISTRY.getByName("global").doubaoApp(CHAT_APP);
    world.scope = `${SCOPE} doubao:session:read`;
    world.narrows = false;
    const nonces: string[] = [];
    for (let i = 0; i < 25; i++) {
      const made = await grant.invite(who, "https://agent.test/v1/doubao/oauth/callback", app, 1);
      nonces.push(made.nonce);
      const card = await grant.card(await grantName(who), made.nonce);
      expect((await consent(new URL(card.action.url), dee)).status).toBe(400);
    }
    expect(new Set(nonces).size).toBe(25);
    // Then one works.
    world.narrows = true;
    const good = await grant.invite(who, "https://agent.test/v1/doubao/oauth/callback", app, 1);
    expect((await consent(new URL((await grant.card(await grantName(who), good.nonce)).action.url), dee)).status).toBe(200);
    const scope = { tenant: TENANT, kind: "user" as const, id: dee.openId };
    const on = async (nonce: string) => doubaoConnector.holds!(env as any, scope, `doubao|auth|${await grantName(who)}|${nonce}`, 1);
    expect(await on(nonces[0])).toEqual({ state: "gone", refused: true });
    expect(await on(nonces[24])).toEqual({ state: "gone", refused: true });
    expect(await on(good.nonce)).toMatchObject({ state: "holds" });
    // One nobody was ever shown is nobody's to wait on.
    expect(await on("never_made_never_made_never_made")).toEqual({ state: "gone" });
  });

  it("lets one of several invitations be gone through and ends the others, with every wait holding since that one authorisation", async () => {
    await pair();
    const dee = someone();
    const grant = await dee.grant();
    const who = { chat_app_id: CHAT_APP, tenant_key: ORG, open_id: dee.openId, union_id: dee.unionId };
    const app = await (env as any).REGISTRY.getByName("global").doubaoApp(CHAT_APP);
    const name = await grantName(who);
    const first = await grant.invite(who, "https://agent.test/v1/doubao/oauth/callback", app, 1);
    // The first is made to be near its end, so that a second one is made beside it.
    await runInDurableObject(grant, async (_i: unknown, state: DurableObjectState) => {
      const stored = (await state.storage.get<any>("grant"))!;
      stored.pending[0].expires_at = Date.now() + 60_000;
      await state.storage.put("grant", stored);
    });
    const second = await grant.invite(who, "https://agent.test/v1/doubao/oauth/callback", app, 1);
    expect(second.nonce).not.toBe(first.nonce);
    const firstCard = await grant.card(name, first.nonce);
    const secondCard = await grant.card(name, second.nonce);
    expect((await consent(new URL(firstCard.action.url), dee)).status).toBe(200);
    const scope = { tenant: TENANT, kind: "user" as const, id: dee.openId };
    const firstDone = ((await doubaoConnector.holds!(env as any, scope, `doubao|auth|${name}|${first.nonce}`, 1)) as any).since;
    await sleep(15);
    // The other link is over the moment they are authorised: it cannot be gone through, on the server's side too.
    expect((await consent(new URL(secondCard.action.url), dee)).status).toBe(400);
    expect(await grant.card(name, second.nonce)).toBeNull();
    // Both waits hold, each since the one authorisation there is: the first is not moved by the second link being tried.
    expect(await doubaoConnector.holds!(env as any, scope, `doubao|auth|${name}|${first.nonce}`, 1)).toEqual({ state: "holds", since: firstDone });
    expect(await doubaoConnector.holds!(env as any, scope, `doubao|auth|${name}|${second.nonce}`, 1)).toMatchObject({ state: "holds" });
  });

  it("says the work went out and may have stopped, and not to ask again, when a new authorisation runs out for work already handed over", async () => {
    await pair();
    const dee = someone();
    await handsOver(dee);
    for (const token of world.tokens.values()) token.good = false;
    await dee.later();
    // Its word that the work was under way is no longer kept; that it was handed over is.
    await rowsOf(dee.stub, "DELETE FROM outbox WHERE idem LIKE 'underway:%'");
    await rowsOf(dee.stub, "UPDATE continuations SET until = ?, check_at = ? WHERE status = 'waiting'", Date.now() - 1, Date.now() - 1);
    await dee.quiet();
    expect(dee.heard().at(-1)).toBe("之前交出去处理的那件事需要你重新授权，但授权已经超时，我不再等了。那件事可能已经停下，你可以直接去那边看看。");
    expect(world.writes).toHaveLength(1);
  });

  it("says that waiting has stopped, and not to ask again, when a new authorisation fails for work already handed over", async () => {
    await pair();
    const dee = someone();
    await handsOver(dee);
    for (const token of world.tokens.values()) token.good = false;
    await dee.later();
    world.scope = `${SCOPE} doubao:session:read`;
    world.narrows = false;
    expect((await consent(linkOn(dee.cards().at(-1)), dee)).status).toBe(400);
    await dee.settle();
    expect(dee.heard().at(-1)).toBe("重新授权没有完成，我不再等之前交出去处理的那件事了。它可能还在那边继续，你可以直接去那边看。");
    expect(world.writes).toHaveLength(1);
  });

  it("does not take up a request whose own way in failed, even after another one worked", async () => {
    await pair();
    const dee = someone();
    world.narrows = false;
    world.scope = `${SCOPE} doubao:session:read`;
    model.replies([asks("写周报")], [say("")]);
    await dee.says("让豆包写周报");
    const failed = (await dee.requests())[0].condition;
    expect((await consent(linkOn(dee.cards()[0]), dee)).status).toBe(400);
    // Before the Brain has heard of that, they authorise through another way in.
    world.narrows = true;
    const grant = await dee.grant();
    const held = await grant.held();
    const again = await grant.invite({ chat_app_id: CHAT_APP, tenant_key: ORG, open_id: dee.openId, union_id: dee.unionId }, "https://agent.test/v1/doubao/oauth/callback", await (env as any).REGISTRY.getByName("global").doubaoApp(CHAT_APP), held.generation);
    const card = await grant.card(failed.split("|")[2], again.nonce);
    expect((await consent(new URL(card.action.url), dee)).status).toBe(200);
    expect(await doubaoConnector.holds!(env as any, { tenant: TENANT, kind: "user", id: dee.openId }, failed, held.generation)).toEqual({ state: "gone", refused: true });
    await dee.settle();
    expect(await dee.requests()).toMatchObject([{ status: "void" }]);
    expect(world.writes).toEqual([]);
  });

  it("keeps nothing when another account completes the authorisation, or when more is granted than was asked", async () => {
    await pair();
    const dee = someone();
    model.replies([asks("写周报")], [say("")]);
    await dee.says("让豆包写周报");
    const other = await consent(linkOn(dee.cards()[0]), { unionId: "on_someone_else" });
    expect(other.status).toBe(403);
    expect(await (await dee.grant()).status()).toMatchObject({ authorised: false });
    expect(world.writes).toEqual([]);

    // Asked again: a new way in. This time the token reaches further than was asked for.
    model.replies([asks("写周报")], [say("")]);
    await dee.says("让豆包写周报");
    world.scope = `${SCOPE} doubao:session:read`;
    world.narrows = false;
    expect((await consent(linkOn(dee.cards().at(-1)), dee)).status).toBe(400);
    expect(await (await dee.grant()).status()).toMatchObject({ authorised: false });
    // And the right account in another organisation is not her either.
    world.scope = SCOPE;
    world.narrows = true;
    model.replies([asks("写周报")], [say("")]);
    await dee.says("让豆包写周报");
    expect((await consent(linkOn(dee.cards().at(-1)), { unionId: dee.unionId, org: "org_other" })).status).toBe(403);
    expect(world.writes).toEqual([]);
  });

  it("sends nothing where who the person is cannot be told", async () => {
    await pair();
    // Their message came without the id they are matched by.
    const fay = someone();
    model.replies([asks("调研一下竞品")], [say("不行")]);
    await fay.stub.ingest(fay.event("让豆包调研一下竞品", ""));
    await fay.quiet();
    expect(toolOutputs()[0].error).toContain("could not be told");
    expect(world.writes).toEqual([]);
  });

  it("does not hand the same work over twice when the answer to handing it over is lost", async () => {
    await pair();
    const gus = someone();
    world.dropAnswers = 1;
    const session = await handsOver(gus);
    // Taken the first time; asked again with the same key and words, Doubao named the same conversation.
    expect(world.writes).toHaveLength(2);
    expect(world.writes[0].body).toEqual(world.writes[1].body);
    expect(world.sessions.size).toBe(1);
    expect(world.sessions.get(session)!.messages).toHaveLength(1);
    expect(gus.heard()).toEqual([UNDER_WAY]);
  });

  it("says it cannot tell, and stops, when Doubao cannot be reached while handing over", async () => {
    await pair();
    const hal = someone();
    world.unreachable = 2;
    model.replies([asks("调研一下向量数据库")], [say("")]);
    await hal.says("让豆包调研一下向量数据库");
    model.replies([call("send_message", { text: "没能确认豆包是否收到。" })], [say("")]);
    expect((await consent(linkOn(hal.cards()[0]), hal)).status).toBe(200);
    await hal.settle();
    expect(world.writes).toHaveLength(2);
    expect(toolOutputs(modelCalls.at(-2))[0].error).toContain("could not be confirmed");
    expect(hal.heard()).toEqual(["没能确认豆包是否收到。"]);
    expect(await (await hal.grant()).status()).toMatchObject({ work: { lost: 1 } });
    // In the index of work: not known to have been taken, whatever the person was told and whether that reached them.
    expect(await rowsOf(hal.stub, "SELECT state FROM work")).toEqual([{ state: "unknown" }]);
  });

  it("keeps one row where the same thing is handed over twice in one go, and none for a call that came to nothing", async () => {
    await pair();
    const kay = someone();
    model.replies([asks("写周报"), asks("写周报")], [say("")]);
    await kay.says("让豆包写周报");
    expect(await rowsOf(kay.stub, "SELECT 1 FROM continuations")).toHaveLength(1);
    expect(await rowsOf(kay.stub, "SELECT state FROM work")).toEqual([{ state: "open" }]);
    // A call that hands nothing over (it says nothing to do) is not recorded.
    model.replies([asks(" ")], [say("")]);
    await kay.says("写月报");
    expect(await rowsOf(kay.stub, "SELECT state FROM work")).toEqual([{ state: "open" }]);
  });

  it("records what Doubao made of a piece of work, not that the person was told: a row also for one that never waited", async () => {
    await pair();
    const ivy = someone();
    const session = await handsOver(ivy, "调研 A");
    // Doubao says it failed. The person is told, and that reaches them: the work has still failed.
    doubaoReplies(session, "", "failed");
    model.replies([call("send_message", { text: "豆包没有做成。" })], [say("")]);
    await ivy.later();
    expect(ivy.heard().at(-1)).toBe("豆包没有做成。");
    expect(await rowsOf(ivy.stub, "SELECT state FROM work")).toEqual([{ state: "failed" }]);
    // Said from the record the call already had: where the record cannot be read again, the same.

    // With the authorisation standing, a new piece is taken by Doubao and its receipt is lost both times: it never waits, and is still a piece of work.
    world.unreachable = 2;
    model.replies([asks("调研 B")], [call("send_message", { text: "没能确认。" })], [say("")]);
    await ivy.says("让豆包调研 B");
    expect((await rowsOf(ivy.stub, "SELECT state FROM work ORDER BY created_at, rowid")).map((each) => each.state)).toEqual(["failed", "unknown"]);
    expect(await rowsOf(ivy.stub, "SELECT 1 FROM continuations")).toHaveLength(1);
  });

  it("does not use an authorisation given under a pairing the operator has since changed", async () => {
    await pair();
    const ida = someone();
    const session = await handsOver(ida);
    doubaoReplies(session, "好了。");
    model.replies([call("send_message", { text: "好了。" })], [say("")]);
    await ida.later();

    await pair();
    model.replies([asks("再来一份")], [say("")]);
    await ida.says("让豆包再来一份");
    // Not sent with the old token: she is asked to authorise under the pairing in force now.
    expect(world.writes).toHaveLength(1);
    expect(ida.cards()).toHaveLength(2);
  });

  it("gives the work up at its one deadline, whatever it was waiting on", async () => {
    await pair();
    const jo = someone();
    await handsOver(jo);
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61 * 60_000);
    try {
      await jo.quiet();
      await jo.later();
    } finally {
      clock.mockRestore();
    }
    expect((await jo.requests()).map((each) => each.status)).toEqual(["expired"]);
    expect(world.writes).toHaveLength(1);
    // She was told it was under way; she is told, once, that it is no longer waited for.
    await jo.quiet();
    expect(jo.heard()).toEqual([UNDER_WAY, expect.stringContaining("没有在时限内完成")]);
  });

  it("does not try a second time once its deadline has passed, and says it cannot tell", async () => {
    await pair();
    const lu = someone();
    model.replies([asks("调研一下向量数据库")], [say("")]);
    await lu.says("让豆包调研一下向量数据库");
    // The first try gets no answer, and by then its time is up.
    world.unreachable = 1;
    const real = Date.now;
    let clock: any;
    world.duringWrite = () => void (clock ??= vi.spyOn(Date, "now").mockImplementation(() => real() + 61 * 60_000));
    model.replies([call("send_message", { text: "没能确认。" })], [say("")]);
    try {
      expect((await consent(linkOn(lu.cards()[0]), lu)).status).toBe(200);
      await lu.settle();
    } finally {
      clock?.mockRestore();
    }
    expect(world.writes).toHaveLength(1);
    expect(await (await lu.grant()).status()).toMatchObject({ work: { lost: 1 } });
  });

  it("takes an answer that does not say what was made of it as not knowing, never as not done", async () => {
    await pair();
    const mo = someone();
    world.bareAnswers = 1;
    model.replies([asks("调研一下向量数据库")], [say("")]);
    await mo.says("让豆包调研一下向量数据库");
    model.replies([call("send_message", { text: "没能确认豆包是否收到。" })], [say("")]);
    expect((await consent(linkOn(mo.cards()[0]), mo)).status).toBe(200);
    await mo.settle();
    expect(toolOutputs(modelCalls.at(-2))[0].error).toContain("could not be confirmed");
    expect(await (await mo.grant()).status()).toMatchObject({ work: { lost: 1 } });
  });

  it("no longer hands on what Doubao brought back once the pairing it was asked under has changed", async () => {
    await pair();
    const oz = someone();
    const session = await handsOver(oz);
    const asked = world.listings.length;
    await pair();
    doubaoReplies(session, "做完了。");
    await oz.later();
    expect((await oz.requests()).map((each) => each.status)).toEqual(["void"]);
    await oz.quiet();
    expect(oz.heard()).toEqual([UNDER_WAY, expect.stringContaining("不再等了")]);
    // Doubao was not even asked: the old authorisation is not used under the new pairing.
    expect(world.listings).toHaveLength(asked);
  });

  it("goes on looking from where it stopped in a conversation longer than one look covers", async () => {
    await pair();
    const quin = someone();
    const session = await handsOver(quin);
    doubaoReplies(session, "找到了。");
    const messages = world.sessions.get(session)!.messages;
    for (let i = 0; i < 14; i++) messages.push({ id: `later_${i}`, session_id: session, role: i % 2 ? "assistant" : "user", status: "completed", reply_id: `later_${i - 1}`, items: [{ type: "text", text: "别的" }] });
    world.pageSize = 2;
    world.listings.length = 0;
    await quin.later();
    // Five pages, and not there yet.
    expect(world.listings.map((each) => new URLSearchParams(each).get("page_token"))).toEqual([null, "2", "4", "6", "8"]);
    model.replies([call("send_message", { text: "找到了。" })], [say("")]);
    await quin.later();
    expect(world.listings.slice(5).map((each) => new URLSearchParams(each).get("page_token"))[0]).toBe("10");
    expect(quin.heard().at(-1)).toBe("找到了。");
  });

  it("tells the person that waiting ended also when the last thing it waited on was their authorising again", async () => {
    await pair();
    const rae = someone();
    await handsOver(rae);
    for (const token of world.tokens.values()) token.good = false;
    await rae.later();
    expect(rae.cards()).toHaveLength(2);
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61 * 60_000);
    try {
      await rae.quiet();
    } finally {
      clock.mockRestore();
    }
    await rae.quiet();
    expect((await rae.requests()).map((each) => each.status)).toEqual(["expired"]);
    expect(rae.heard()).toEqual([UNDER_WAY, "之前交出去处理的那件事需要你重新授权，但授权已经超时，我不再等了。那件事可能已经停下，你可以直接去那边看看。"]);
  });

  it("still gives what Doubao brought back after the person's token has run out by itself, and not after it was taken away", async () => {
    await pair();
    const sam = someone();
    const session = await handsOver(sam);
    doubaoReplies(session, "好了。");
    model.replies([call("send_message", { text: "好了。" })], [say("")]);
    await sam.later();
    const condition = (await rowsOf(sam.stub, "SELECT condition FROM continuations"))[0].condition as string;
    const scope = { tenant: TENANT, kind: "user" as const, id: sam.openId };
    for (const token of world.tokens.values()) token.good = false;
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 3 * 60 * 60_000);
    try {
      expect(await doubaoConnector.holds!(env as any, scope, condition, 1)).toMatchObject({ state: "holds" });
    } finally {
      clock.mockRestore();
    }
    expect((await admin("DELETE", `doubao/grants/${CHAT_APP}/${ORG}/${sam.openId}`)).status).toBe(200);
    expect(await doubaoConnector.holds!(env as any, scope, condition, 1)).toEqual({ state: "gone" });
  });

  it("does not send a second time with an authorisation that was taken away between the tries", async () => {
    await pair();
    const tess = someone();
    model.replies([asks("调研一下向量数据库")], [say("")]);
    await tess.says("让豆包调研一下向量数据库");
    world.unreachable = 1;
    // Taken away while the first try is on its way, which then brings no answer.
    world.duringWrite = () => admin("DELETE", `doubao/grants/${CHAT_APP}/${ORG}/${tess.openId}`);
    model.replies([call("send_message", { text: "没能确认。" })], [say("")]);
    expect((await consent(linkOn(tess.cards()[0]), tess)).status).toBe(200);
    await tess.settle();
    expect(world.writes).toHaveLength(1);
  });

  it("finds the reply further back than the first page of a long conversation", async () => {
    await pair();
    const pat = someone();
    const session = await handsOver(pat);
    doubaoReplies(session, "第一份。");
    model.replies([call("send_message", { text: "第一份。" })], [say("")]);
    await pat.later();
    // A follow-up, and after it more talk in the same conversation (from Doubao Work itself, say).
    model.replies([asks("再补充", await lastWork(pat))], [say("")]);
    await pat.says("让豆包再补充");
    doubaoReplies(session, "补充好了。");
    const messages = world.sessions.get(session)!.messages;
    for (let i = 0; i < 5; i++) messages.push({ id: `later_${i}`, session_id: session, role: i % 2 ? "assistant" : "user", status: "completed", reply_id: `later_${i - 1}`, items: [{ type: "text", text: "别的" }] });
    world.pageSize = 2;
    model.replies([call("send_message", { text: "补充好了。" })], [say("")]);
    await pat.later();
    expect(pat.heard().at(-1)).toBe("补充好了。");
    expect(world.listings.length).toBeGreaterThan(1);
  });

  it("keeps the key of a piece of work that has not ended, however many come after it", async () => {
    const grant = (env as any).DOUBAO_GRANTS.getByName(await grantName({ chat_app_id: CHAT_APP, tenant_key: ORG, open_id: "ou_many" })) as any;
    const who = { chat_app_id: CHAT_APP, tenant_key: ORG, open_id: "ou_many", union_id: "on_many" };
    const first = await grant.begin(who, "call_first", "一", { carryOn: false }, "p1", 1);
    await grant.advance("call_first", "submitting");
    for (let i = 0; i < 49; i++) {
      await grant.begin(who, `call_${i}`, "x", { carryOn: false }, "p1", 1);
      await grant.advance(`call_${i}`, "submitting");
      await grant.advance(`call_${i}`, "failed");
    }
    // One that has ended stays as it ended.
    expect(await grant.advance("call_0", "submitted")).toMatchObject({ stage: "failed" });
    // No room is made while any of these calls could still be made again, ended or not: a new one is refused.
    expect(await grant.begin(who, "call_more", "x", { carryOn: false }, "p1", 1)).toBe("full");
    // Nor just past the deadline: the same call made again is the same piece of work, with the same key and the same deadline.
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61 * 60_000);
    try {
      expect(await grant.begin(who, "call_more", "x", { carryOn: false }, "p1", 1)).toBe("full");
      expect(await grant.begin(who, "call_first", "一", { carryOn: false }, "p1", 1)).toEqual({ ...first, stage: "submitting" });
      expect(await grant.begin(who, "call_0", "x", { carryOn: false }, "p1", 1)).toMatchObject({ stage: "failed" });
      // Long after, when nothing can ask about them again, they make room.
      clock.mockReturnValue(Date.now() + 4 * 60 * 60_000);
      expect(await grant.begin(who, "call_more", "x", { carryOn: false }, "p1", 1)).toMatchObject({ stage: "asked" });
    } finally {
      clock.mockRestore();
    }
  });

  it("asks for authorisation again, and for the same reply, when the authorisation ends while Doubao is at work", async () => {
    await pair();
    const kai = someone();
    const session = await handsOver(kai);
    for (const token of world.tokens.values()) token.good = false;
    await kai.later();
    // The same piece of work: nothing handed over again, a new way in shown.
    expect(world.writes).toHaveLength(1);
    expect(kai.cards()).toHaveLength(2);
    doubaoReplies(session, "做完了。");
    model.replies([call("send_message", { text: "做完了。" })], [say("")]);
    expect((await consent(linkOn(kai.cards().at(-1)), kai)).status).toBe(200);
    await kai.settle();
    await kai.later();
    expect(world.writes).toHaveLength(1);
    expect(kai.heard().at(-1)).toBe("做完了。");
  });
});
