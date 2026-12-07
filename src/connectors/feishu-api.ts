/**
 * Calls to Feishu that more than one part of the connector makes: the app's own token, and a
 * message from the bot straight to one person.
 */
import type { Env } from "../env";
import { registry } from "../registry";

export const API = "https://open.feishu.cn/open-apis";

/** Feishu's token endpoint. It checks the PKCE verifier against the challenge sent at authorisation. */
export const TOKEN_V3 = "https://accounts.feishu.cn/oauth/v3/token";
/**
 * Feishu's older token endpoint, used only for an app the operator has switched to it (see
 * `oauth_v2` in the registry). Feishu's authorisation page says to pair PKCE with this one for
 * now; its notes also say this one does not refuse a verifier when no challenge is held for the
 * code. So on this endpoint a successful exchange does not show that the verifier was checked.
 * Request and response are the same.
 */
export const TOKEN_V2 = "https://open.feishu.cn/open-apis/authen/v2/oauth/token";

/** Forgets a tenant_access_token Feishu no longer takes, so that the next one asked for is fresh. A newer one is kept. */
export async function forgetTenantAccessToken(env: Env, appId: string, token: string): Promise<void> {
  await registry(env).forgetFeishuToken(appId, token);
}

/** Shared by all membership calls in one pilot read, including token refresh. */
export interface MembershipBudget {
  reserve(kind: "read" | "token"): Promise<void>;
  throttled(): void;
  largeGroup(): void;
  botAbsent(): void;
  /** Given each whole member list a membership check read, for a caller that names members from it. */
  roster?(items: { member_id?: unknown; member_id_type?: unknown; name?: unknown; tenant_key?: unknown }[]): void;
}

/** The app's tenant_access_token, cached in the registry until shortly before it expires. `signal` stops a request for a new one. */
export async function tenantAccessToken(env: Env, appId: string, signal?: AbortSignal, budget?: MembershipBudget): Promise<string> {
  const app = await registry(env).feishuApp(appId);
  if (!app) throw new Error("unknown Feishu app");
  if (app.token && app.token_expires_at && app.token_expires_at - Date.now() > 5 * 60_000) return app.token;
  if (budget) await budget.reserve("token");
  const response = await fetch(`${API}/auth/v3/tenant_access_token/internal`, {
    method: "POST",
    headers: { "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify({ app_id: app.app_id, app_secret: app.app_secret }),
    // Given up when whoever asked no longer waits for it.
    ...(signal ? { signal } : {}),
  });
  if (response.status === 429) budget?.throttled();
  const result = (await response.json().catch(() => ({}))) as { code?: number; msg?: string; tenant_access_token?: string; expire?: number };
  if (!response.ok || result.code !== 0 || !result.tenant_access_token) throw new Error(`Feishu token request failed: ${response.status} code ${result.code} ${String(result.msg).slice(0, 200)}`);
  await registry(env).saveFeishuToken(appId, result.tenant_access_token, Date.now() + (result.expire ?? 0) * 1_000);
  return result.tenant_access_token;
}

/**
 * Sends one message from the bot to one person, in their direct chat with it. `idem` names the
 * message: Feishu drops a repeat of the same one within an hour, so this is safe to call twice.
 */
export async function sendToPerson(env: Env, appId: string, openId: string, idem: string, message: { text: string } | { card: unknown }): Promise<void> {
  const token = await tenantAccessToken(env, appId);
  const response = await fetch(`${API}/im/v1/messages?receive_id_type=open_id`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify({
      receive_id: openId,
      msg_type: "card" in message ? "interactive" : "text",
      content: JSON.stringify("card" in message ? message.card : { text: message.text }),
      uuid: (await hex(idem)).slice(0, 40),
    }),
  });
  const result = (await response.json().catch(() => ({}))) as { code?: number; msg?: string };
  if (!response.ok || result.code !== 0) throw new Error(`Feishu returned ${response.status} code ${result.code}: ${String(result.msg).slice(0, 200)}`);
}

/**
 * Sends a card from the bot to one person, in their direct chat with it, as sendToPerson does: and says the message's id,
 * by which the card is written over later (see updateCard).
 */
export async function sendCardToPerson(env: Env, appId: string, openId: string, idem: string, card: unknown): Promise<string> {
  const token = await tenantAccessToken(env, appId);
  const response = await fetch(`${API}/im/v1/messages?receive_id_type=open_id`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify({ receive_id: openId, msg_type: "interactive", content: JSON.stringify(card), uuid: (await hex(idem)).slice(0, 40) }),
  });
  const result = (await response.json().catch(() => ({}))) as { code?: number; msg?: string; data?: { message_id?: unknown } };
  if (!response.ok || result.code !== 0 || typeof result.data?.message_id !== "string") throw new Error(`Feishu returned ${response.status} code ${result.code}: ${String(result.msg).slice(0, 200)}`);
  return result.data.message_id;
}

/** Writes a card the bot sent over with another. */
export async function updateCard(env: Env, appId: string, messageId: string, card: unknown): Promise<void> {
  const token = await tenantAccessToken(env, appId);
  const response = await fetch(`${API}/im/v1/messages/${encodeURIComponent(messageId)}`, {
    method: "PATCH",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify({ content: JSON.stringify(card) }),
  });
  const result = (await response.json().catch(() => ({}))) as { code?: number; msg?: string };
  if (!response.ok || result.code !== 0) throw new Error(`Feishu returned ${response.status} code ${result.code}: ${String(result.msg).slice(0, 200)}`);
}

export async function hex(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** What Feishu said about one chat: how each of the two questions was answered, and the few fields read from it. */
export interface ChatFacts {
  info: { status: number; code?: number; external?: boolean; tenant_key?: string; chat_mode?: string; chat_status?: string; missing: string[] };
  member: { status: number; code?: number; is_in_chat?: boolean };
}

/**
 * Asks Feishu, as the app, what kind of chat this is and whether the app's bot is in it. Only
 * these fields are taken from the answers, each only if it is of the kind Feishu documents; the
 * chat's name, owner and everything else are left behind. A call that could not be made is status 0.
 */
export async function chatFacts(bearer: string, chatId: string, signal?: AbortSignal, named?: { name?: string }, budget?: MembershipBudget): Promise<ChatFacts> {
  const ask = async (path: string): Promise<{ status: number; code?: number; data: Record<string, unknown> }> => {
    try {
      if (budget) await budget.reserve("read");
      const response = await fetch(`${API}/im/v1/chats/${encodeURIComponent(chatId)}${path}`, { headers: { authorization: `Bearer ${bearer}` }, ...(signal ? { signal } : {}) });
      if (response.status === 429) budget?.throttled();
      const body = ((await response.json().catch(() => null)) ?? {}) as { code?: unknown; data?: unknown };
      const data = body.data && typeof body.data === "object" ? (body.data as Record<string, unknown>) : {};
      return { status: response.status, ...(typeof body.code === "number" && Number.isInteger(body.code) ? { code: body.code } : {}), data };
    } catch {
      return { status: 0, data: {} };
    }
  };
  const [info, member] = await Promise.all([ask(""), ask("/members/is_in_chat")]);
  // The chat's name is no part of the facts: handed only to a caller that asks for it, to show the person who asked there.
  if (named && typeof info.data.name === "string") named.name = info.data.name.slice(0, 60);
  const text = (name: string) => (typeof info.data[name] === "string" && info.data[name] !== "" ? { [name]: String(info.data[name]).slice(0, 100) } : {});
  const read = { ...(typeof info.data.external === "boolean" ? { external: info.data.external } : {}), ...text("tenant_key"), ...text("chat_mode"), ...text("chat_status") };
  return {
    info: { status: info.status, ...(info.code === undefined ? {} : { code: info.code }), ...read, missing: ["external", "tenant_key", "chat_mode", "chat_status"].filter((name) => !(name in read)) },
    member: { status: member.status, ...(member.code === undefined ? {} : { code: member.code }), ...(typeof member.data.is_in_chat === "boolean" ? { is_in_chat: member.data.is_in_chat } : {}) },
  };
}

/**
 * The same, with the app's own token. One Feishu says has lapsed before its time is forgotten
 * and a fresh one asked with, once: a stale token is not taken for an answer about the chat.
 */
export async function chatFactsFor(env: Env, appId: string, chatId: string, named?: { name?: string }, budget?: MembershipBudget): Promise<ChatFacts> {
  const LAPSED = 99991663;
  const token = await tenantAccessToken(env, appId, undefined, budget);
  const first = await chatFacts(token, chatId, undefined, named, budget);
  if (first.info.code !== LAPSED && first.member.code !== LAPSED) return first;
  await forgetTenantAccessToken(env, appId, token);
  return chatFacts(await tenantAccessToken(env, appId, undefined, budget), chatId, undefined, named, budget);
}

/**
 * Whether a person (by open_id) is in a chat now, as Feishu lists the chat's members to the app.
 * "unknown" where that could not be found out (Feishu did not answer whole, or the list is longer
 * than is looked through): never taken for either answer.
 */
export function personInChat(env: Env, appId: string, chatId: string, openId: string, again = true, budget?: MembershipBudget, firstPageOnly = !!budget): Promise<boolean | "unknown"> {
  return checkMemberPages(env, appId, chatId, items => items.some(each => each.member_id === openId), again, budget, firstPageOnly);
}

/** Resolve both labels from live platform data before the browser can consent. */
export async function feishuPublicNames(env: Env, app: string, chat: string, org: string, person: string) {
  const label: { name?: string } = {};
  const facts = await chatFactsFor(env, app, chat, label);
  if (
    facts.info.code !== 0 ||
    facts.info.external !== false ||
    facts.info.tenant_key !== org ||
    facts.member.code !== 0 ||
    facts.member.is_in_chat !== true ||
    !label.name
  )
    return;
  let name: string | undefined;
  const member = await checkMemberPages(
    env,
    app,
    chat,
    (items) =>
      items.some((item) => {
        if (item.member_id !== person || (item.tenant_key && item.tenant_key !== org) || typeof item.name !== "string") return false;
        name = item.name.trim().slice(0, 100);
        return !!name;
      }),
    true,
    undefined,
    false,
  );
  if (member === true && name) return { person: name, chat: label.name };
}

/** An admin directory read needs proof the entire group fits on one page, regardless of who is in it. */
export function groupFitsDirectoryPage(env: Env, appId: string, chatId: string, budget: MembershipBudget) {
  return checkMemberPages(env, appId, chatId, () => true, true, budget, true);
}

async function checkMemberPages(
  env: Env, appId: string, chatId: string, matches: (items: { member_id?: unknown; name?: unknown; tenant_key?: unknown }[]) => boolean,
  again: boolean, budget: MembershipBudget | undefined, firstPageOnly: boolean,
): Promise<boolean | "unknown"> {
  const LAPSED = 99991663;
  try {
    const token = await tenantAccessToken(env, appId, undefined, budget);
    let page = "";
    for (let pages = 0; pages < (firstPageOnly ? 1 : 50); pages++) {
      if (budget) await budget.reserve("read");
      const response = await fetch(`${API}/im/v1/chats/${encodeURIComponent(chatId)}/members?${new URLSearchParams({ member_id_type: "open_id", page_size: "100", ...(page ? { page_token: page } : {}) })}`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000) });
      const body = (await response.json().catch(() => null)) as { code?: unknown; data?: { items?: { member_id?: unknown }[]; has_more?: unknown; page_token?: unknown } } | null;
      if (response.status === 429) budget?.throttled();
      // A token Feishu says has lapsed before its time: forgotten, and asked once more with a fresh one.
      if (body?.code === LAPSED && again) return (await forgetTenantAccessToken(env, appId, token), checkMemberPages(env, appId, chatId, matches, false, budget, firstPageOnly));
      if (!response.ok || body?.code !== 0 || !Array.isArray(body.data?.items)) return "unknown";
      if (firstPageOnly && (body.data.has_more === true || body.data.items.length > 100)) {
        budget?.largeGroup();
        return "unknown";
      }
      if (firstPageOnly && body.data.has_more !== false) return "unknown";
      if (firstPageOnly) budget?.roster?.(body.data.items);
      if (matches(body.data.items)) return true;
      // (Only a list said to be whole is whole: one that does not say is not known.)
      if (body.data.has_more === false) return false;
      if (body.data.has_more !== true) return "unknown";
      if (typeof body.data.page_token !== "string" || body.data.page_token === "") return "unknown";
      page = body.data.page_token;
    }
    return "unknown";
  } catch {
    return "unknown";
  }
}

/**
 * Everyone in a chat (by open_id), as Feishu lists the chat's members to the app: for counting each
 * of them as there from the moment listening is turned on (see SideChat). "unknown" where the whole
 * list could not be had (Feishu did not answer whole, or it is longer than is looked through): then
 * listening is not turned on, since nobody could be told apart from someone who came in later.
 */
export async function chatMembers(env: Env, appId: string, chatId: string, again = true): Promise<string[] | "unknown"> {
  const LAPSED = 99991663;
  try {
    const token = await tenantAccessToken(env, appId);
    const people: string[] = [];
    let page = "";
    for (let pages = 0; pages < 50; pages++) {
      const response = await fetch(`${API}/im/v1/chats/${encodeURIComponent(chatId)}/members?${new URLSearchParams({ member_id_type: "open_id", page_size: "100", ...(page ? { page_token: page } : {}) })}`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000) });
      const body = (await response.json().catch(() => null)) as { code?: unknown; data?: { items?: { member_id?: unknown }[]; has_more?: unknown; page_token?: unknown } } | null;
      if (body?.code === LAPSED && again) return (await forgetTenantAccessToken(env, appId, token), chatMembers(env, appId, chatId, false));
      if (!response.ok || body?.code !== 0 || !Array.isArray(body.data?.items)) return "unknown";
      for (const each of body.data.items) if (typeof each.member_id === "string" && /^[A-Za-z0-9_-]{1,100}$/.test(each.member_id)) people.push(each.member_id);
      if (body.data.has_more === false) return people;
      if (body.data.has_more !== true || typeof body.data.page_token !== "string" || body.data.page_token === "") return "unknown";
      page = body.data.page_token;
    }
    return "unknown";
  } catch {
    return "unknown";
  }
}

/**
 * Sends one card from the bot to a chat. `idem` names the message: Feishu drops a repeat of the same
 * one within an hour, so this is safe to call twice. Throws where it was not sent.
 */
export async function sendCardToChat(env: Env, appId: string, chatId: string, idem: string, card: unknown, again = true): Promise<void> {
  const LAPSED = 99991663;
  const token = await tenantAccessToken(env, appId);
  const response = await fetch(`${API}/im/v1/messages?receive_id_type=chat_id`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify({ receive_id: chatId, msg_type: "interactive", content: JSON.stringify(card), uuid: (await hex(idem)).slice(0, 40) }),
    signal: AbortSignal.timeout(10_000),
  });
  const result = (await response.json().catch(() => ({}))) as { code?: number };
  // A token Feishu says has lapsed before its time: forgotten, and sent once more with a fresh one (the same uuid: never twice).
  if (result.code === LAPSED && again) return (await forgetTenantAccessToken(env, appId, token), sendCardToChat(env, appId, chatId, idem, card, false));
  if (!response.ok || result.code !== 0) throw new Error(`Feishu returned ${response.status} code ${result.code}`);
}

/**
 * One page of the groups the app's bot is in, as Feishu lists them to the app, from `cursor` (Feishu's
 * own page token; none for the first page): its chats, and where the next page starts (null where this
 * was the last). "unknown" where Feishu did not answer whole.
 */
export async function botChatsPage(env: Env, appId: string, cursor: string | undefined, size = 50, again = true): Promise<{ chats: string[]; next: string | null } | "unknown"> {
  const LAPSED = 99991663;
  try {
    const token = await tenantAccessToken(env, appId);
    const response = await fetch(`${API}/im/v1/chats?${new URLSearchParams({ page_size: String(size), ...(cursor ? { page_token: cursor } : {}) })}`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000) });
    const body = (await response.json().catch(() => null)) as { code?: unknown; data?: { items?: { chat_id?: unknown }[]; has_more?: unknown; page_token?: unknown } } | null;
    if (body?.code === LAPSED && again) return (await forgetTenantAccessToken(env, appId, token), botChatsPage(env, appId, cursor, size, false));
    if (!response.ok || body?.code !== 0 || !Array.isArray(body.data?.items)) return "unknown";
    const chats = body.data.items.flatMap((each) => (typeof each.chat_id === "string" && /^oc_[A-Za-z0-9_-]{1,100}$/.test(each.chat_id) ? [each.chat_id] : []));
    // (Only a list said to be whole, or to go on from a page token, is taken: one that does not say is not known.)
    if (body.data.has_more === false) return { chats, next: null };
    if (body.data.has_more !== true || typeof body.data.page_token !== "string" || body.data.page_token === "") return "unknown";
    return { chats, next: body.data.page_token };
  } catch {
    return "unknown";
  }
}
