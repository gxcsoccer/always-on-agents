/**
 * Listening in a Feishu group (#165): the connector's part. Which chats are listened to (asked of
 * the registry at most once a minute per app, and never per message), turning listening on and off
 * for an operator, and what Feishu says happens in a listened chat: a message taken back, people
 * coming and going, the bot taken out, the chat disbanded or opened to people from outside.
 *
 * A group message that does not mention the agent, in a chat that is not listened to, is let go as
 * early as it can be told (see `ignorable`): nothing is asked of anyone for it, nothing is kept and
 * nothing of it is logged.
 */
import type { Env } from "../env";
import { type Scope, type Target, scopeName } from "../events";
import { type ChatAmbient, type FeishuApp, registry } from "../registry";
import { chatFacts, chatMembers, tenantAccessToken } from "./feishu-api";

/** How long what the registry said of which chats are listened to is gone by, in one isolate. */
const LISTENED_FOR_MS = 60_000;
const listened = new Map<string, { at: number; chats: Map<string, number> }>();

/**
 * The chats of one app that are listened to, each with its generation, as the registry said within
 * the last minute: none for an app that may not listen, without asking. Turning listening off may
 * therefore be seen here up to a minute late; the chat's Brain goes by the generation it was told
 * at once, and takes nothing heard under any other.
 */
export async function listenedChats(env: Env, app: FeishuApp): Promise<ReadonlyMap<string, number>> {
  if (!app.ambient) return new Map();
  const kept = listened.get(app.app_id);
  if (kept && Date.now() - kept.at < LISTENED_FOR_MS) return kept.chats;
  const chats = new Map((await registry(env).ambientChats(app.app_id)).map((each) => [each.chat, each.gen] as const));
  listened.set(app.app_id, { at: Date.now(), chats });
  return chats;
}

/** Forgets what was said of an app's listened chats, after a change made here. */
export function forgetListened(appId: string): void {
  listened.delete(appId);
}

/**
 * Whether an event is a group message that is for nobody here: it does not mention this bot, and
 * the chat is not listened to. Told from the event alone and what is known of listened chats, before
 * anything else is done with it.
 */
export function ignorable(app: FeishuApp, body: any, chats: ReadonlyMap<string, number>): boolean {
  if (body?.header?.event_type !== "im.message.receive_v1") return false;
  const message = body.event?.message;
  if (message?.chat_type !== "group") return false;
  if (!app.bot_open_id) return true;
  const mentions: any[] = Array.isArray(message.mentions) ? message.mentions : [];
  if (mentions.some((each) => each?.id?.open_id === app.bot_open_id)) return false;
  return !chats.has(String(message.chat_id));
}

/** Where a chat itself is answered: for the system's own lines about listening. */
const placeOf = (app: string, chat: string): Target => ({ connector: "feishu", address: { app_id: app, chat_id: chat } });

/** Tells a chat's Brain how listening stands there, with who is in the chat where it was just turned on. */
async function tellBrain(env: Env, state: ChatAmbient, members: string[] = []): Promise<void> {
  const scope: Scope = { tenant: state.tenant, kind: "chat", id: state.chat };
  await env.BRAIN.getByName(scopeName(scope)).ambient({ on: state.on, gen: state.gen, retention_ms: state.retention_ms, place: placeOf(state.app_id, state.chat) }, members);
}

export type Answer = { status: number; body: Record<string, unknown> };

/**
 * Turns listening on in one chat, for an operator: only for an app they have let listen, in a chat
 * Feishu says is the organisation's own and has the bot in it, and whose members could all be
 * listed (each is counted as there from now; anyone else only from when they are seen to come in).
 */
export async function turnOn(env: Env, appId: string, chat: string, by: string, retentionMs?: number): Promise<Answer> {
  const app = await registry(env).feishuApp(appId);
  if (!app) return { status: 404, body: { error: "unknown app" } };
  if (!app.ambient) return { status: 409, body: { error: "listening is not allowed for this app: allow it first (POST /v1/admin/feishu-apps/:app/ambient)" } };
  const facts = await chatFacts(await tenantAccessToken(env, appId), chat);
  if (facts.info.external === true) return { status: 409, body: { error: "the chat includes people from outside the organisation" } };
  if (facts.info.external !== false) return { status: 409, body: { error: "it could not be told whether the chat is the organisation's own", facts: facts.info } };
  if (facts.member.is_in_chat !== true) return { status: 409, body: { error: "the bot is not in the chat, or that could not be told" } };
  const members = await chatMembers(env, appId, chat);
  if (members === "unknown") return { status: 409, body: { error: "the chat's members could not all be listed" } };
  const state = await registry(env).enableChatAmbient(appId, chat, by, retentionMs);
  if (state === "not_allowed") return { status: 409, body: { error: "listening is not allowed for this app" } };
  if (state === "bad_retention") return { status: 400, body: { error: "retention_hours must be between 1 and 168" } };
  if (!state) return { status: 404, body: { error: "unknown app" } };
  await tellBrain(env, state, members);
  forgetListened(appId);
  return { status: 200, body: { on: true, gen: state.gen, retention_ms: state.retention_ms, members: members.length } };
}

/** Turns listening off in one chat: in the registry, and in the chat's Brain, which empties what it heard. */
export async function turnOff(env: Env, appId: string, chat: string): Promise<ChatAmbient | null> {
  const state = await registry(env).disableChatAmbient(appId, chat);
  forgetListened(appId);
  if (state) await tellBrain(env, state);
  return state;
}

/** Whether an app may listen; turned off, listening ends in every chat of it, each Brain told. */
export async function allowListening(env: Env, appId: string, allowed: boolean): Promise<Answer> {
  const changed = await registry(env).setFeishuAmbient(appId, allowed);
  if (!changed) return { status: 404, body: { error: "unknown app" } };
  forgetListened(appId);
  for (const state of changed.ended) await tellBrain(env, state);
  return { status: 200, body: { allowed, ended: changed.ended.length } };
}

const CHAT_EVENTS = new Set(["im.message.recalled_v1", "im.chat.member.user.added_v1", "im.chat.member.user.deleted_v1", "im.chat.member.user.withdrawn_v1", "im.chat.member.bot.deleted_v1", "im.chat.disbanded_v1", "im.chat.updated_v1"]);

/**
 * What Feishu says happened in a chat, where that bears on listening there. Undefined for an event
 * that is not one of these; `{ ignored: true }` for one of a chat that is not listened to.
 */
export async function chatEvent(env: Env, app: FeishuApp, body: any): Promise<unknown> {
  const type = body?.header?.event_type;
  if (!CHAT_EVENTS.has(type)) return undefined;
  const event = body.event ?? {};
  const chat = event.chat_id;
  if (typeof chat !== "string" || !/^[A-Za-z0-9_-]{1,100}$/.test(chat)) return { ignored: true };
  const state = await registry(env).chatAmbient(app.app_id, chat);
  if (!state?.on) return { ignored: true };
  const brain = env.BRAIN.getByName(scopeName({ tenant: state.tenant, kind: "chat", id: chat }));
  const people = (): string[] => (Array.isArray(event.users) ? event.users : []).map((each: any) => each?.user_id?.open_id).filter((id: unknown): id is string => typeof id === "string" && /^[A-Za-z0-9_-]{1,100}$/.test(id));
  if (type === "im.message.recalled_v1") {
    if (typeof event.message_id === "string") await brain.heardRecalled("feishu", event.message_id);
  } else if (type === "im.chat.member.user.added_v1") {
    await brain.heardMembers({ joined: people() });
  } else if (type === "im.chat.member.user.deleted_v1" || type === "im.chat.member.user.withdrawn_v1") {
    await brain.heardMembers({ left: people() });
  } else if (type === "im.chat.member.bot.deleted_v1" || type === "im.chat.disbanded_v1") {
    await turnOff(env, app.app_id, chat);
  } else if (type === "im.chat.updated_v1" && event.external === true) {
    // (Only on Feishu's own word that the chat is now one with people from outside: a chat that is
    // changed in any other way is left listened to.)
    await turnOff(env, app.app_id, chat);
  }
  return { ok: true };
}
