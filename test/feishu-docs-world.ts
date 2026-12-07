import { reset, runInDurableObject } from "cloudflare:test";
import { alarmRPC, storageRPC } from "./do-timing";
import { env, exports } from "cloudflare:workers";
import { expect, vi } from "vitest";
import { challengeOf, grantOf } from "../src/connectors/feishu-grant";
import { normalize } from "../src/connectors/feishu";
import { scopeName } from "../src/events";
import type { FeishuApp } from "../src/registry";
import { call, installFakeModel, model, modelCalls, say, wake } from "./helpers";

export const TENANT = "docs";
export const APP_ID = "cli_docs";
export const ORG = "org_1";
export const APP: FeishuApp = { app_id: APP_ID, tenant: TENANT, app_secret: "app-secret", encrypt_key: null, verification_token: null, bot_open_id: "ou_bot", token: null, token_expires_at: null, transport: "long_connection", oauth_v2: 0, oauth_offline: 0 };

/** Feishu, as far as these tests need it. */
export const feishu = {
  /** Documents: who may open each, and what it says. */
  docs: new Map<string, { readers: string[]; text: string; blocks?: number[] }>(),
  /** Cards replaced where they were shown. */
  closed: [] as { message: string; card: any }[],
  /** Look-ups of what a document is made of (not reads of its content). */
  looks: [] as { path: string; bearer: string }[],
  /** Whether those look-ups fail. */
  blocksFail: false,
  /** Whether those look-ups get no answer at all. */
  blocksThrow: false,
  wiki: new Map<string, { obj_type: string; obj_token: string }>(),
  /** User tokens Feishu has issued, and whether each is still good. */
  tokens: new Map<string, { open_id: string; tenant_key: string; good: boolean; scope: string }>(),
  /** What each person has ever allowed this app, for other purposes too. Consent is cumulative. */
  consented: new Map<string, string[]>(),
  /** How many of the bot's next cards Feishu fails to take. */
  failSends: 0,
  rejectPrivateCards: false,
  /** How many of the bot's next messages in words Feishu fails on, without saying whether it took them. */
  failTexts: 0,
  /** How many of the bot's next messages in words Feishu refuses outright: nothing is posted. */
  rejectTexts: 0,
  /** What Feishu answers the next words with, each once, in order: its own numbers for why it will not take them. */
  refusals: [] as number[],
  /** Runs while the model is being asked, with what it was asked. What it returns, if anything, is the model's answer. */
  duringModel: undefined as undefined | ((asked: any) => Promise<unknown>),
  /** Tokens for renewing that Feishu has issued: whose, for what, and whether each can still be used. */
  refreshTokens: new Map<string, { open_id: string; tenant_key: string; scope: string; endpoint: string; state: "good" | "used" | "revoked" }>(),
  /** Every renewal asked of Feishu. */
  renewals: [] as { endpoint: string; scope: unknown; outcome: string }[],
  /** What Feishu does with the next renewal, instead of answering it properly. */
  renewalFault: undefined as undefined | "no_answer" | "garbage" | "wider" | "null" | "no_lifetime" | "twice",
  /** Runs while a code is being exchanged. */
  duringExchange: undefined as undefined | (() => Promise<void>),
  /** What the question "whose token is this" is answered with, once, in place of the truth. */
  identityAnswer: undefined as undefined | (() => Response),
  /** Runs while a renewal is being answered. */
  duringRenewal: undefined as undefined | (() => Promise<void>),
  /** Every token exchange: which endpoint, for which app. */
  exchanges: [] as { endpoint: string; app: string }[],
  /** How often the bot tried to send a card. */
  sendAttempts: 0,
  /** Feishu says the token does not cover looking up wiki pages. */
  wikiNotCovered: false,
  /** Runs while a document request is being answered. */
  duringRead: undefined as undefined | (() => Promise<void>),
  /** Consents waiting to be exchanged, by code. */
  codes: new Map<string, { open_id: string; tenant_key: string; challenge: string; redirect: string }>(),
  /** The reactions the bot put on people's messages (ever: one taken off again stays listed here). */
  reactions: [] as { message: string; emoji: string; bearer: string }[],
  /** The reactions the bot took off again: on which message, which one. */
  unreacted: [] as { message: string; reaction: string }[],
  /** How many of the bot's next attempts to take a reaction off Feishu fails, without saying what became of it. */
  failUnreacts: 0,
  /** What Feishu answers the bot's next attempts to take a reaction off with, in order, instead of taking it off. */
  unreactAnswers: [] as { status: number; code: number }[],
  /** Every attempt to take a reaction off: on which message, which one. */
  unreactAttempts: [] as { message: string; reaction: string }[],
  /** Runs while a reaction is being put on, before Feishu answers. */
  duringReaction: undefined as undefined | (() => Promise<void>),
  /** How often the bot tried to put a reaction on a message. */
  reactionAttempts: 0,
  /** Feishu fails every reaction. */
  failReactions: false,
  /** Feishu answers every reaction with HTTP 200 and an error code inside. */
  refuseReactions: false,
  /** Runs while the app's own token is being issued. */
  duringAppToken: undefined as undefined | (() => Promise<void>),
  /** How many of the bot's next messages in words Feishu takes and then fails to confirm. */
  loseTexts: 0,
  /** What the bot sent to people. A message in words is recorded as text, whichever form it went in (`format`). */
  sent: [] as { to: string; type: string; content: any; uuid: string; format?: string }[],
  /** Every request to send a message, as it was made: where to, and its body. */
  bodies: [] as { path: string; body: any }[],
  /** Every document request, with the token it was made with. */
  reads: [] as { path: string; bearer: string }[],
  issued: 0,
};

function installFakeFeishu() {
  feishu.docs.clear();
  feishu.wiki.clear();
  feishu.tokens.clear();
  feishu.codes.clear();
  feishu.sent.length = 0;
  feishu.bodies.length = 0;
  feishu.closed.length = 0;
  feishu.reads.length = 0;
  feishu.looks.length = 0;
  feishu.blocksFail = false;
  feishu.blocksThrow = false;
  feishu.consented.clear();
  feishu.failSends = 0;
  feishu.failTexts = 0;
  feishu.rejectTexts = 0;
  feishu.rejectPrivateCards = false;
  feishu.refusals = [];
  feishu.reactions.length = 0;
  feishu.unreacted.length = 0;
  feishu.failUnreacts = 0;
  feishu.unreactAnswers.length = 0;
  feishu.unreactAttempts.length = 0;
  feishu.duringReaction = undefined;
  feishu.failReactions = false;
  feishu.reactionAttempts = 0;
  feishu.refuseReactions = false;
  feishu.duringAppToken = undefined;
  feishu.loseTexts = 0;
  feishu.duringModel = undefined;
  feishu.exchanges.length = 0;
  feishu.refreshTokens.clear();
  feishu.renewals.length = 0;
  feishu.renewalFault = undefined;
  feishu.duringRenewal = undefined;
  feishu.duringExchange = undefined;
  feishu.identityAnswer = undefined;
  feishu.sendAttempts = 0;
  feishu.wikiNotCovered = false;
  feishu.duringRead = undefined;
  const modelFetch = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.host === "model.test") {
      const instead = await feishu.duringModel?.(JSON.parse(String(init?.body)));
      return instead instanceof Response ? instead : modelFetch(input, init);
    }
    const bearer = String((init?.headers as Record<string, string> | undefined)?.authorization ?? "").replace(/^Bearer /, "");
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (url.host === "open.feishu.cn" && url.pathname.endsWith("/auth/v3/tenant_access_token/internal")) {
      await feishu.duringAppToken?.();
      return Response.json({ code: 0, tenant_access_token: "t-app", expire: 7200 });
    }
    const fetched = url.host === "open.feishu.cn" && (init?.method ?? "GET") === "GET" ? /\/im\/v1\/messages\/([^/]+)$/.exec(url.pathname)?.[1] : undefined;
    if (fetched) {
      const found = quotable.get(fetched);
      return found ? Response.json({ code: 0, data: { items: [{ message_id: fetched, chat_id: found.chat_id, msg_type: "text", sender: { sender_type: "user", id: found.open_id, tenant_key: ORG }, body: { content: JSON.stringify({ text: found.text }) }, create_time: String(found.at ?? Date.now()), ...(found.parent ? { parent_id: found.parent } : {}) }] } }) : Response.json({ code: 230110 }, { status: 404 });
    }
    // What Feishu says of a chat, and a card shown to one member of it.
    const aboutChat = url.host === "open.feishu.cn" ? /\/im\/v1\/chats\/([^/]+)(\/members\/is_in_chat)?$/.exec(url.pathname) : undefined;
    if (aboutChat) {
      const chat = chats.get(aboutChat[1]);
      if (chat?.limited) return Response.json({ code: 99991400, msg: "too many" }, { status: 429 });
      // The app's token lapsed before its time: said once for each of the two questions, then a fresh one works.
      if (chat?.lapsedOnce && (chat as any).lapsed !== 2) return (((chat as any).lapsed = ((chat as any).lapsed ?? 0) + 1), Response.json({ code: 99991663, msg: "token" }, { status: 400 }));
      if (!chat || chat.fails) return Response.json({ code: 99991400, msg: "busy" }, { status: 500 });
      return aboutChat[2] ? Response.json({ code: 0, data: { is_in_chat: chat.botIn !== false } }) : Response.json({ code: 0, data: { name: "a chat's name", external: chat.external, tenant_key: chat.org ?? ORG, chat_mode: chat.mode ?? "group", chat_status: "normal" } });
    }
    if (url.host === "open.feishu.cn" && url.pathname.endsWith("/ephemeral/v1/send")) {
      if (feishu.rejectPrivateCards) return Response.json({ code: 230013 }, { status: 400 });
      feishu.sent.push({ to: `only:${body.chat_id}:${body.open_id}`, type: "interactive", content: body.card, uuid: `eph${feishu.sent.length}`, format: "interactive" });
      return Response.json({ code: 0, data: { message_id: `om_eph_${feishu.sent.length}` } });
    }
    // A card replaced where it was shown: an invitation that is over.
    if (url.host === "open.feishu.cn" && init?.method === "PATCH" && /\/im\/v1\/messages\/[^/]+$/.test(url.pathname)) {
      // One shown to a single member of a chat cannot be replaced, as with Feishu itself.
      if (url.pathname.split("/").at(-1)!.startsWith("om_eph_")) return Response.json({ code: 230001, msg: "not a message that can be updated" }, { status: 400 });
      feishu.closed.push({ message: url.pathname.split("/").at(-1)!, card: JSON.parse(body.content) });
      return Response.json({ code: 0, data: {} });
    }
    if (url.host === "open.feishu.cn" && url.pathname.endsWith("/ephemeral/v1/delete")) {
      feishu.closed.push({ message: String(body.message_id), card: null });
      return Response.json({ code: 0, data: {} });
    }
    const replyingTo = url.host === "open.feishu.cn" ? /\/im\/v1\/messages\/([^/]+)\/reply$/.exec(url.pathname)?.[1] : undefined;
    if (url.host === "open.feishu.cn" && (url.pathname.endsWith("/im/v1/messages") || replyingTo)) {
      if (bearer !== "t-app") return Response.json({ code: 99991663 }, { status: 401 });
      feishu.bodies.push({ path: url.pathname, body });
      // Words, in either form Feishu takes them.
      const words = body.msg_type === "text" || body.msg_type === "post";
      if (body.msg_type === "interactive") feishu.sendAttempts++;
      if (body.msg_type === "interactive" && feishu.rejectPrivateCards && !replyingTo) return Response.json({ code: 230013 }, { status: 400 });
      if (body.msg_type === "interactive" && feishu.failSends > 0) return (feishu.failSends--, Response.json({ code: 230001, msg: "busy" }, { status: 500 }));
      if (words && feishu.failTexts > 0) return (feishu.failTexts--, Response.json({ code: 230001, msg: "busy" }, { status: 500 }));
      if (words && feishu.rejectTexts > 0) return (feishu.rejectTexts--, Response.json({ code: 230002, msg: "refused" }, { status: 400 }));
      if (words && feishu.refusals.length > 0) return Response.json({ code: feishu.refusals.shift(), msg: "refused" }, { status: 400 });
      const lost = words && feishu.loseTexts > 0 && feishu.loseTexts-- > 0;
      const content = JSON.parse(body.content);
      // A post is recorded by its words, as a text would be.
      const said = body.msg_type === "post" ? { text: content.zh_cn.content.flat().map((each: any) => each.text).join("") } : content;
      // Feishu drops a repeat of the same uuid.
      if (!feishu.sent.some((each) => each.uuid === body.uuid)) feishu.sent.push({ to: body.receive_id ?? `reply:${replyingTo}`, type: words ? "text" : body.msg_type, content: said, uuid: body.uuid, format: body.msg_type });
      if (lost) return Response.json({ code: 230001, msg: "busy" }, { status: 500 });
      return Response.json({ code: 0, data: { message_id: `om_sent_${body.uuid}` } });
    }
    // "Got it" on a message the person wrote. Nothing is said, and no document is asked for.
    const unreacting = url.host === "open.feishu.cn" && init?.method === "DELETE" ? /\/im\/v1\/messages\/([^/]+)\/reactions\/([^/]+)$/.exec(url.pathname) : undefined;
    if (unreacting) {
      feishu.unreactAttempts.push({ message: unreacting[1], reaction: unreacting[2] });
      if (bearer !== "t-app") return Response.json({ code: 99991663, msg: "invalid access token" }, { status: 400 });
      if (feishu.failUnreacts > 0) return (feishu.failUnreacts--, Response.json({ code: 230001, msg: "busy" }, { status: 500 }));
      const answer = feishu.unreactAnswers.shift();
      if (answer) return Response.json({ code: answer.code, msg: "not now" }, { status: answer.status });
      feishu.unreacted.push({ message: unreacting[1], reaction: unreacting[2] });
      return Response.json({ code: 0, data: {} });
    }
    const reactedTo = url.host === "open.feishu.cn" ? /\/im\/v1\/messages\/([^/]+)\/reactions$/.exec(url.pathname)?.[1] : undefined;
    if (reactedTo) {
      feishu.reactionAttempts++;
      if (feishu.failReactions) return Response.json({ code: 230001, msg: "busy" }, { status: 500 });
      if (feishu.refuseReactions) return Response.json({ code: 231003, msg: "not allowed" });
      feishu.reactions.push({ message: reactedTo, emoji: body.reaction_type?.emoji_type, bearer });
      await feishu.duringReaction?.();
      return Response.json({ code: 0, data: { reaction_id: `ZCaCIjUBVVWSrm5L-3ZTw${feishu.reactions.length}`, operator: { operator_id: "cli_x", operator_type: "app" }, action_time: String(Date.now()), reaction_type: { emoji_type: body.reaction_type?.emoji_type } } });
    }
    const tokenEndpoint = url.host === "accounts.feishu.cn" && url.pathname === "/oauth/v3/token" ? "v3" : url.host === "open.feishu.cn" && url.pathname === "/open-apis/authen/v2/oauth/token" ? "v2" : undefined;
    if (tokenEndpoint) {
      const pair = (owner: { open_id: string; tenant_key: string }, scope: string[]) => {
        const token = `u-${++feishu.issued}`;
        feishu.tokens.set(token, { ...owner, good: true, scope: scope.join(" ") });
        const lasting = scope.includes("offline_access");
        const refresh = `r-${feishu.issued}`;
        if (lasting) feishu.refreshTokens.set(refresh, { ...owner, scope: scope.join(" "), endpoint: tokenEndpoint, state: "good" });
        return Response.json({ code: 0, access_token: token, expires_in: 7200, token_type: "Bearer", scope: scope.join(" "), ...(lasting ? { refresh_token: refresh, refresh_token_expires_in: 604800 } : {}) });
      };
      if (body.grant_type === "refresh_token") {
        const held = feishu.refreshTokens.get(body.refresh_token);
        const note = (outcome: string) => void feishu.renewals.push({ endpoint: tokenEndpoint, scope: body.scope, outcome });
        await feishu.duringRenewal?.();
        if (feishu.renewalFault === "no_answer") return (note("no_answer"), Promise.reject(new Error("network")));
        if (feishu.renewalFault === "garbage") return (note("garbage"), new Response("<html>", { status: 502 }));
        if (feishu.renewalFault === "null") return (note("null"), new Response("null", { headers: { "content-type": "application/json" } }));
        if (body.client_id !== APP_ID || body.client_secret !== "app-secret") return (note("bad_client"), Response.json({ code: 20002 }, { status: 400 }));
        // The older endpoint renews only what it issued itself.
        if (!held || (tokenEndpoint === "v2" && held.endpoint !== "v2")) return (note("invalid"), Response.json({ code: 20026 }, { status: 400 }));
        if (held.state !== "good") return (note(held.state), Response.json({ code: held.state === "used" ? 20073 : 20064 }, { status: 400 }));
        held.state = "used";
        note("ok");
        const scope = typeof body.scope === "string" ? body.scope.split(" ") : [...(feishu.consented.get(held.open_id) ?? []), "im:message"];
        if (feishu.renewalFault === "no_lifetime") return Response.json({ code: 0, access_token: "u-dead", expires_in: 0, refresh_token: "r-dead", refresh_token_expires_in: 604800, scope: scope.join(" ") });
        // One permission named twice in place of another: as many names, not the same set.
        if (feishu.renewalFault === "twice") return Response.json({ code: 0, access_token: "u-twice", expires_in: 7200, refresh_token: "r-twice", refresh_token_expires_in: 604800, scope: [scope[0], ...scope.slice(0, -1)].join(" ") });
        return pair(held, feishu.renewalFault === "wider" ? [...scope, "im:message"] : scope);
      }
      feishu.exchanges.push({ endpoint: tokenEndpoint, app: body.client_id });
      await feishu.duringExchange?.();
      const consent = feishu.codes.get(body.code);
      // A code can be offered once, whatever comes of it.
      feishu.codes.delete(body.code);
      if (body.client_id !== APP_ID || body.client_secret !== "app-secret") return Response.json({ code: 20002, error: "invalid_client" }, { status: 400 });
      if (!consent || consent.redirect !== body.redirect_uri) return Response.json({ code: 20003, error: "invalid_grant" }, { status: 400 });
      if ((await challengeOf(String(body.code_verifier))) !== consent.challenge) return Response.json({ code: 20049, error: "invalid_grant" }, { status: 400 });
      // Everything the person ever allowed, unless the exchange asks for less. Asking for something
      // they did not allow is an error.
      const allowed = feishu.consented.get(consent.open_id) ?? ["docx:document:readonly", "wiki:node:read", "offline_access", "im:message", "approval:task:write"];
      const wanted = typeof body.scope === "string" ? body.scope.split(" ") : allowed;
      if (wanted.some((each: string) => !allowed.includes(each))) return Response.json({ code: 20068, error: "invalid_scope" }, { status: 400 });
      return pair(consent, wanted);
    }
    if (url.host !== "open.feishu.cn") throw new Error(`unexpected fetch to ${url.href}`);
    const user = feishu.tokens.get(bearer);
    if (url.pathname.endsWith("/authen/v1/user_info") && feishu.identityAnswer) {
      const answer = feishu.identityAnswer;
      feishu.identityAnswer = undefined;
      return answer();
    }
    if (url.pathname.endsWith("/authen/v1/user_info")) return user?.good ? Response.json({ code: 0, data: { open_id: user.open_id, tenant_key: user.tenant_key } }) : Response.json({ code: 99991668 }, { status: 401 });
    // What a document is made of, looked up when it holds little text. Not a read of its content,
    // so it is counted apart; the same person's token and the same access apply.
    const looked = /\/docx\/v1\/documents\/([^/]+)\/blocks$/.exec(url.pathname)?.[1];
    if (looked) {
      feishu.looks.push({ path: url.pathname, bearer });
      if (feishu.blocksThrow) throw new Error("network");
      const doc = feishu.docs.get(looked);
      if (!user?.good || !doc || !doc.readers.includes(user.open_id) || feishu.blocksFail) return Response.json({ code: 1770032 }, { status: 403 });
      return Response.json({ code: 0, data: { items: [{ block_type: 1 }, ...(doc.blocks ?? [2]).map((block_type) => ({ block_type }))], has_more: false } });
    }
    feishu.reads.push({ path: url.pathname, bearer });
    await feishu.duringRead?.();
    // Documents are read as a person. The app's own token opens nothing here.
    if (!user) return Response.json({ code: 99991663 }, { status: 400 });
    if (!user.good) return Response.json({ code: 99991677, msg: "token expire" }, { status: 401 });
    if (url.pathname.endsWith("/wiki/v2/spaces/get_node")) {
      if (feishu.wikiNotCovered || !user.scope.split(" ").includes("wiki:node:read")) return Response.json({ code: 99991679, msg: "Unauthorized" }, { status: 400 });
      const node = feishu.wiki.get(url.searchParams.get("token") ?? "");
      return node ? Response.json({ code: 0, data: { node } }) : Response.json({ code: 131005 }, { status: 404 });
    }
    const id = /\/docx\/v1\/documents\/([^/]+)\/raw_content$/.exec(url.pathname)?.[1];
    const doc = id ? feishu.docs.get(id) : undefined;
    if (!doc) return Response.json({ code: 1770002 }, { status: 404 });
    if (!doc.readers.includes(user.open_id)) return Response.json({ code: 1770032, msg: "forbidden" }, { status: 403 });
    return Response.json({ code: 0, data: { content: doc.text } });
  });
}

export let people = 0;
export const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
/** Rows of a Brain's own records, for looking at what it kept. */
export const rowsOf = (stub: any, query: string, ...args: unknown[]): Promise<any[]> => storageRPC(stub, (_i: unknown, state: DurableObjectState) => state.storage.sql.exec(query, ...(args as any[])).toArray());
/** A person, their scope's Brain, and their direct chat with the bot. */
/** Messages the bot was never sent, which Feishu hands over when asked for one by its id. */
export const quotable = new Map<string, { chat_id: string; open_id: string; text: string; parent?: string; at?: number }>();
/** The chats Feishu knows of in these tests, and what it says of each. */
export const chats = new Map<string, { external: boolean; org?: string; botIn?: boolean; mode?: string; fails?: boolean; limited?: boolean; lapsedOnce?: boolean }>();

/** A person writing to the bot in a chat several people share, through an app whose operator turned reading there on. */
export function inGroup(chatId: string, person: ReturnType<typeof someone>) {
  const stub = (env as any).BRAIN.getByName(scopeName({ tenant: TENANT, kind: "chat", id: chatId })) as any;
  let n = 0;
  const ids: string[] = [];
  const event = (text: string, replyingTo?: string, stamped = true) =>
    normalize({ ...APP, group_documents: stamped ? 1 : 0 }, {
      schema: "2.0",
      header: { event_type: "im.message.receive_v1", tenant_key: ORG, app_id: APP_ID },
      event: {
        sender: { sender_type: "user", tenant_key: ORG, sender_id: { open_id: person.openId } },
        message: { message_id: (ids.push(`om_${chatId}_${person.openId}_${++n}`), ids.at(-1)), chat_id: chatId, chat_type: "group", message_type: "text", content: JSON.stringify({ text: `@_user_1 ${text}` }), mentions: [{ key: "@_user_1", id: { open_id: "ou_bot" }, name: "bot" }], ...(replyingTo ? { parent_id: replyingTo } : {}) },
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
  const says = async (text: string, replyingTo?: string, stamped = true) => {
    await stub.ingest(event(text, replyingTo, stamped));
    await quiet();
  };
  /** What the bot said in the chat for everyone, in words; and the cards only this person was shown there. */
  const heard = () => feishu.sent.filter((each) => (each.to === chatId || ids.some((id) => each.to === `reply:${id}`)) && each.type === "text").map((each) => String(each.content.text));
  const shown = () => feishu.sent.filter((each) => each.to === `only:${chatId}:${person.openId}`);
  const everyone = () => feishu.sent.filter((each) => (each.to === chatId || ids.some((id) => each.to === `reply:${id}`)) && each.type === "interactive");
  const requests = (): Promise<{ id: string; status: string; why: string | null; direct: number }[]> => rowsOf(stub, "SELECT id, status, why, direct FROM continuations ORDER BY rowid");
  /** Everything that follows from the person's grant changing: both Brains are told, and this one does what it then does. */
  const settle = async () => {
    await person.settle();
    await quiet();
  };
  return { stub, says, quiet, heard, shown, everyone, requests, settle, ids };
}

export function someone() {
  const openId = `ou_p${++people}`;
  const stub = (env as any).BRAIN.getByName(scopeName({ tenant: TENANT, kind: "user", id: openId })) as any;
  const who = { app_id: APP_ID, tenant_key: ORG, open_id: openId };
  const grant = () => grantOf(env as any, who);
  let n = 0;
  /** A direct message as Feishu reports it, in the form the connector takes every event in. */
  const event = (text: string, mentions?: unknown[], replyingTo?: string) =>
    normalize(APP, {
      schema: "2.0",
      header: { event_type: "im.message.receive_v1", tenant_key: ORG, app_id: APP_ID },
      event: {
        sender: { sender_type: "user", tenant_key: ORG, sender_id: { open_id: openId } },
        message: { message_id: `om_${openId}_${++n}`, chat_id: `oc_${openId}`, chat_type: "p2p", message_type: "text", content: JSON.stringify({ text }), ...(mentions ? { mentions } : {}), ...(replyingTo ? { parent_id: replyingTo } : {}) },
      },
    })!.event;
  /**
   * Waits until the Brain has nothing left that is due: no run under way, nothing taken in and
   * not looked at, nothing to send now. Alarms also go off by themselves here, so "the wake-up
   * returned" does not by itself mean the work is over.
   */
  const quiet = async () => {
    const busy = () =>
      runInDurableObject(stub, (_i: unknown, state: DurableObjectState) => {
        const some = (query: string, ...args: unknown[]) => state.storage.sql.exec(query, ...(args as any[])).toArray().length > 0;
        const run = state.storage.sql.exec("SELECT r.retry_at FROM runs r JOIN meta m ON m.value = r.id WHERE m.key = 'active_run'").toArray()[0] as { retry_at: number | null } | undefined;
        // A run that was put off to a later time (a failed model call, a usage limit) is not under
        // way now; and messages go out in order, so only the first one can be due.
        const next = state.storage.sql.exec("SELECT next_at FROM outbox WHERE status = 'pending' ORDER BY id LIMIT 1").toArray()[0] as { next_at: number } | undefined;
        return (run !== undefined && !(run.retry_at && run.retry_at > Date.now())) || some("SELECT 1 FROM inbox WHERE status = 'pending'") || (next !== undefined && next.next_at <= Date.now());
      });
    for (let i = 0; i < 300; i++) {
      await wake(stub);
      if (!(await busy())) return;
      await sleep(10);
    }
    throw new Error(`the Brain did not come to rest: ${JSON.stringify(await rowsOf(stub, "SELECT id, status, retry_at, error FROM runs WHERE status = 'running'"))}`);
  };
  /**
   * The message is taken in and nothing more: the Brain has not looked at it yet. (Through a
   * handle made where it is used, so that it can also arrive while the Brain is at work.)
   */
  const sends = (text: string, replyingTo?: string) => (env as any).BRAIN.getByName(scopeName({ tenant: TENANT, kind: "user", id: openId })).ingest(event(text, undefined, replyingTo));
  const says = async (text: string, mentions?: unknown[], replyingTo?: string) => {
    await stub.ingest(event(text, mentions, replyingTo));
    await quiet();
  };
  let cut = false;
  /**
   * Makes the Brain unreachable for the grant (or reachable again), as when it cannot be called
   * just then: what the grant owes it stays owed, and the grant's alarm keeps trying. There is no
   * entry point for that, so the grant object's own handle on the Brain is replaced here.
   */
  const cutOff = async (off = true) => {
    cut = off;
    await runInDurableObject(await grant(), (instance: any) => {
      instance.reachable ??= instance.env;
      instance.env = off ? { ...instance.reachable, BRAIN: { getByName: () => ({ conditionReported: () => Promise.reject(new Error("the Brain cannot be reached")) }) } } : instance.reachable;
    });
  };
  /** What the grant still owes the Brain: word of a token it has not yet been told of. */
  const owed = async () => (await storageRPC(await grant(), (_i: unknown, state: DurableObjectState) => state.storage.get<any>("grant")))?.owed?.[0] as { event: string; attempts: number } | undefined;
  /** Lets everything that is due happen: the grant telling the Brain, the Brain carrying on and sending. */
  const settle = async () => {
    await alarmRPC(await grant());
    // The alarm may have gone off by itself a moment ago and still be on its way to the Brain.
    if (!cut) await vi.waitFor(async () => expect(await owed()).toBeUndefined(), { interval: 5 });
    await quiet();
  };
  /** The requests of theirs that the Brain keeps, oldest first. */
  const requests = (): Promise<{ id: string; status: string; why: string | null; interaction: string; until: number; run_id: string | null }[]> => rowsOf(stub, "SELECT id, status, why, interaction, until, run_id FROM continuations ORDER BY rowid");
  /** What the bot said to them in words, in the order Feishu took it. Each is one distinct message key. */
  const heard = () => feishu.sent.filter((each) => each.to === `oc_${openId}` && each.type === "text").map((each) => String(each.content.text));
  const cards = () => feishu.sent.filter((each) => each.to === `oc_${openId}` && each.type === "interactive");
  const audit = async (action: string) => (await rowsOf(stub, "SELECT detail FROM audit WHERE action = ? ORDER BY id", action)).map((each) => JSON.parse(each.detail));
  /** As though the time to try again had come for whatever the Brain has still to send. */
  const due = () => rowsOf(stub, "UPDATE outbox SET next_at = 0 WHERE status = 'pending'");
  return { openId, stub, event, says, sends, who, settle, quiet, cutOff, owed, requests, heard, cards, audit, due, grant };
}

/** What a person is told when the card they were shown did not go through. */
export const NOT_AUTHORISED = "授权没有完成，你要我做的事还没有做。还需要的话，请再跟我说一遍。";
export const link = (token: string, kind = "docx") => `https://example.feishu.cn/${kind}/${token}`;
/** What the tools answered in the run a model call belongs to: everything after the last thing that was said to it. */
export const outputsIn = (asked: any): any[] => {
  const input = asked.input as any[];
  const from = input.map((each) => each.role).lastIndexOf("user");
  return input.slice(from + 1).filter((each) => each.type === "function_call_output").map((each) => JSON.parse(each.output));
};
export const toolOutputs = () => outputsIn(modelCalls.at(-1));
/** The link on a card. */
export const linkOn = (card: any) => new URL(card.elements.find((e: any) => e.tag === "action").actions[0].url);
/** The link on the newest invitation card sent to this person. */
export const invitation = (openId: string) => linkOn(feishu.sent.filter((each) => each.to === `oc_${openId}` && each.type === "interactive").at(-1)!.content);
/** The link of an invitation the tool named, for where no conversation shows its card: made the way the channel makes it when sending. */
export const invitationOf = async (who: { app_id: string; tenant_key: string; open_id: string }, named: { nonce: string } | { interaction: string }) => linkOn(await (await grantOf(env as any, who)).card("nonce" in named ? named.nonce : named.interaction.split(".")[1]));
/** The person (or someone else) consents in Feishu, and their browser is sent back to us. */
export async function consent(authorize: URL, as: { openId: string; org?: string }, outcome: "allow" | "deny" = "allow"): Promise<Response> {
  const back = new URL(authorize.searchParams.get("redirect_uri")!);
  back.searchParams.set("state", authorize.searchParams.get("state")!);
  if (outcome === "deny") back.searchParams.set("error", "access_denied");
  else {
    const code = `code${feishu.codes.size + 1}x${Math.random().toString(36).slice(2)}`;
    feishu.codes.set(code, { open_id: as.openId, tenant_key: as.org ?? ORG, challenge: authorize.searchParams.get("code_challenge")!, redirect: authorize.searchParams.get("redirect_uri")! });
    back.searchParams.set("code", code);
  }
  return (exports as any).default.fetch(new Request(back));
}
/** The id Feishu gave the newest message of the person's that says exactly this: what a reply to it names. */
export const messageId = async (person: ReturnType<typeof someone>, text: string): Promise<string> => String((await rowsOf(person.stub, "SELECT json_extract(data, '$.message_id') AS id FROM inbox WHERE text = ? ORDER BY id DESC LIMIT 1", text))[0].id);
export const readCall = (doc: string, kind = "docx", id?: string) => call("feishu_read_document", { document: link(doc, kind) }, id);
/** Scripts the model for requests that are carried on: each is answered in one message and the run ends. */
export const carriesOn = (...answers: string[]) => {
  for (const text of answers) model.replies([call("send_message", { text })], [say("")]);
};
/**
 * The person completes an invitation (the newest card, unless another is given), and everything
 * that follows from it happens. Whatever is carried on has to be scripted before this: it starts
 * by itself.
 */
export async function authorises(person: ReturnType<typeof someone>, card = invitation(person.openId)) {
  expect((await consent(card, person)).status).toBe(200);
  await person.settle();
}
/** Asks for a document, and authorises when invited. Leaves the person with a standing grant. */
export async function authorised(person: ReturnType<typeof someone>, doc: string, kind = "docx") {
  model.replies([readCall(doc, kind)], [say("")]);
  await person.says(`读一下 ${link(doc, kind)}`);
  // Every request of theirs that was waiting is carried on by itself, with nothing more said:
  // each is read (or found unreadable) and answered.
  carriesOn(...(await person.requests()).filter((each) => each.status === "waiting").map(() => "读好了"));
  await authorises(person);
  expect(model.remaining()).toBe(0);
  feishu.reads.length = 0;
}

export async function setupFeishuDocs() {
  await reset(); // Each example starts with its own grants, invitations and delivered messages.
  installFakeModel();
  installFakeFeishu();
  const registry = (env as any).REGISTRY.getByName("global");
  await registry.createTenant(TENANT, TENANT);
  await registry.setFeishuApp(TENANT, { app_id: APP_ID, app_secret: "app-secret", bot_open_id: "ou_bot", transport: "long_connection" });
}
