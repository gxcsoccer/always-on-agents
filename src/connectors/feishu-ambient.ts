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
import { botChatsPage, chatFactsFor, chatMembers, personInChat, sendCardToChat } from "./feishu-api";
import { LISTENING_ZH, listeningLine } from "../brain/side-chat";

/** How long what the registry said of which chats are listened to is gone by, in one isolate. */
const LISTENED_FOR_MS = 60_000;
const listened = new Map<string, { at: number; chats: Map<string, number> }>();
/** A refresh under way, per app: asked of the registry once, however many messages wait for it. */
const refreshing = new Map<string, Promise<Map<string, number>>>();
/** How often what was known of an app's listened chats was forgotten: a refresh begun before, answering after, keeps nothing. */
const forgotten = new Map<string, number>();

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
  let under = refreshing.get(app.app_id);
  if (!under) {
    const asOf = forgotten.get(app.app_id) ?? 0;
    const made: Promise<Map<string, number>> = registry(env)
      .ambientChats(app.app_id)
      .then((rows) => {
        const chats = new Map(rows.map((each) => [each.chat, each.gen] as const));
        if ((forgotten.get(app.app_id) ?? 0) === asOf) listened.set(app.app_id, { at: Date.now(), chats });
        return chats;
      })
      .finally(() => {
        if (refreshing.get(app.app_id) === made) refreshing.delete(app.app_id);
      });
    under = made;
    refreshing.set(app.app_id, made);
  }
  return under;
}

/** Forgets what was said of an app's listened chats, after a change made here. */
export function forgetListened(appId: string): void {
  listened.delete(appId);
  // (And a refresh under way is neither taken up after this, nor lets what it finds be kept.)
  refreshing.delete(appId);
  forgotten.set(appId, (forgotten.get(appId) ?? 0) + 1);
}

/**
 * Forgets, after a change, what was said of an app's listened chats: here, and in the object that holds
 * its long connection (an object of its own, which keeps its own for a minute otherwise), so that a chat
 * turned on is heard at once and one turned off is let go at once. Best effort: a minute at most if not.
 */
async function forgetEverywhere(env: Env, appId: string): Promise<void> {
  forgetListened(appId);
  const app = await registry(env).feishuApp(appId).catch(() => null);
  if (app?.transport === "long_connection") await env.FEISHU_LINKS.getByName(appId).forgetAmbient().catch(() => undefined);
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
  // (Ending said in the chat only where the generation ending was told of there, on a card that went out:
  // it was made to post one, and was marked told, which is only once the card went out.)
  const told = !state.on && state.announce && state.announced_gen === state.gen - 1;
  await env.BRAIN.getByName(scopeName(scope)).ambient({ on: state.on, gen: state.gen, retention_ms: state.retention_ms, conf: state.conf, place: placeOf(state.app_id, state.chat) }, members, { told });
}

export type Answer = { status: number; body: Record<string, unknown> };

/**
 * Turns listening on in one chat, for an operator: only for an app they have let listen, in a chat
 * Feishu says is the organisation's own and has the bot in it, and whose members could all be
 * listed (each is counted as there from now; anyone else only from when they are seen to come in).
 */
export async function turnOn(env: Env, appId: string, chat: string, by: string, retentionMs?: number, byDefault = false): Promise<Answer> {
  const app = await registry(env).feishuApp(appId);
  if (!app) return { status: 404, body: { error: "unknown app" } };
  if (!app.ambient) return { status: 409, body: { error: "listening is not allowed for this app: allow it first (POST /v1/admin/feishu-apps/:app/ambient)" } };
  // On already, and the group told (an event delivered twice, an operator asking again): not a change.
  // Nothing is asked of Feishu, no second card is sent, and nothing that fails now can turn it off. A
  // retention given is taken, and the chat's Brain told it. (On but not yet told: turning on was cut
  // short, and is finished below, under the same generation.)
  const was = await registry(env).chatAmbient(appId, chat);
  if (was?.on && was.ready_gen === was.gen) {
    // (A retention given is taken only under the generation read, still on: where it was turned off meanwhile,
    // that is said, and nothing is turned on again here; turning on again is the whole way, card and all.)
    // (Asked by hand, it is also the person's decision for the chat, kept with it, under the same generation.)
    const still = byDefault ? was : await registry(env).setAmbientRetention(appId, chat, was.gen, retentionMs, true);
    if (still === "bad_retention") return { status: 400, body: { error: "retention_hours must be between 1 and 168" } };
    if (!still) return { status: 409, body: { error: "recording in this chat was changed meanwhile; ask again to turn it on" } };
    await tellBrain(env, still);
    return { status: 200, body: { on: true, gen: still.gen, retention_ms: still.retention_ms, already: true } };
  }
  // Cut short after the group was told and before its Brain was: its Brain is told now, with who is in the chat now
  // (they all were when the group was told), and it is done. No second card.
  if (was?.on && was.announced_gen === was.gen) {
    // (Asked again of Feishu as on turning on: the chat may have been opened to people from outside, or the bot taken
    // out, meanwhile. Where it is no longer the organisation's own, with the bot in it, it is ended, as by what happened.)
    const now = await chatFactsFor(env, appId, chat);
    if (now.info.external !== false || now.member.is_in_chat !== true) {
      // (Only the generation this set out to finish: what Feishu said may be older than a turning on since.)
      const ended = await turnOff(env, appId, chat, false, was.gen);
      if (!ended) return { status: 409, body: { error: "recording in this chat was changed meanwhile; ask again to turn it on" } };
      return { status: 409, body: { error: "the chat is no longer the organisation's own with the bot in it, or that could not be told; recording was ended" } };
    }
    // (A retention given is taken, as on any turning on: but only under the generation this set out to finish,
    // still on. Turned off or on again meanwhile, this is over: nothing it does may undo what was done since.)
    const kept = byDefault ? was : await registry(env).setAmbientRetention(appId, chat, was.gen, retentionMs, true);
    if (kept === "bad_retention") return { status: 400, body: { error: "retention_hours must be between 1 and 168" } };
    const overtaken = { status: 409, body: { error: "recording in this chat was changed meanwhile; ask again to turn it on" } };
    if (!kept) return overtaken;
    const members = await chatMembers(env, appId, chat);
    if (members === "unknown") return { status: 409, body: { error: "the chat's members could not all be listed; asking again finishes turning on" } };
    // (Its Brain is told the chat as it is now, a retention set meanwhile and all, not as first read.)
    const still = await registry(env).chatAmbient(appId, chat);
    if (!still?.on || still.gen !== kept.gen) return overtaken;
    await tellBrain(env, still, members);
    if (!(await registry(env).markAmbientReady(appId, chat, still.gen))) return overtaken;
    await forgetEverywhere(env, appId);
    return { status: 200, body: { on: true, gen: still.gen, retention_ms: still.retention_ms, members: members.length } };
  }
  // By default, only where nobody decided (asked first here, so that nothing is asked of Feishu where it would not be turned on).
  if (byDefault && was && !was.on && was.decided) return { status: 409, body: { error: "someone decided for this chat; recording on by default does not turn it on again" } };
  const facts = await chatFactsFor(env, appId, chat);
  if (facts.info.external === true) return { status: 409, body: { error: "the chat includes people from outside the organisation" } };
  if (facts.info.external !== false) return { status: 409, body: { error: "it could not be told whether the chat is the organisation's own", facts: facts.info } };
  if (facts.member.is_in_chat !== true) return { status: 409, body: { error: "the bot is not in the chat, or that could not be told" } };
  const members = await chatMembers(env, appId, chat);
  if (members === "unknown") return { status: 409, body: { error: "the chat's members could not all be listed" } };
  const state = byDefault ? await registry(env).enableChatAmbientByDefault(appId, chat) : await registry(env).enableChatAmbient(appId, chat, by, retentionMs);
  if (state === "decided") return { status: 409, body: { error: "someone decided for this chat; recording on by default does not turn it on again" } };
  if (state === "not_allowed") return { status: 409, body: { error: "listening is not allowed for this app" } };
  if (state === "bad_retention") return { status: 400, body: { error: "retention_hours must be between 1 and 168" } };
  if (!state) return { status: 404, body: { error: "unknown app" } };
  const overtaken = { status: 409, body: { error: "recording in this chat was changed meanwhile; ask again to turn it on" } };
  // Turned on all the way by another meanwhile (both read it as off): done, and nothing of it is undone here.
  if (!state.fresh && state.ready_gen === state.gen) {
    await tellBrain(env, state);
    return { status: 200, body: { on: true, gen: state.gen, retention_ms: state.retention_ms, already: true } };
  }
  // The group is told first, on a card that says what is read, for how long, with a button anyone there
  // can press to turn it off; only once it went out is anything passed on, or kept by the chat's Brain.
  // The card is the same message for the same generation (Feishu drops a repeat within an hour), so
  // finishing a turning on that was cut short does not show it twice. Where it cannot be sent, turning
  // on is undone, as though it never was: the chat stays one nobody decided for.
  // (Told already, by another turning on of this generation: not told again, and never undone here.)
  // (Without a card where the generation was made so, as the app was set then: it is taken as told all the same, and turning on goes on as one path.)
  let carded = false;
  if (state.announced_gen !== state.gen && state.announce) {
    try {
      await announce(env, appId, chat, state);
      carded = true;
    } catch {
      // (Not undone where the group was told meanwhile by another turning on, or it was turned off: as that left it.)
      if (await registry(env).undoChatAmbient(appId, chat, state.gen)) {
        forgetListened(appId);
        return { status: 409, body: { error: "the group could not be told, so recording was not left on" } };
      }
    }
  }
  // (Turned off meanwhile: this generation is over, and so is this turning on.)
  if (!(await registry(env).markAmbientAnnounced(appId, chat, state.gen))) {
    // (The card went out for a generation ended before that was heard back: recorded, and its ending said in the chat, as for any told.)
    const ended = carded ? await registry(env).markAmbientAnnouncedEnded(appId, chat, state.gen) : null;
    if (ended) await retellOff(env, ended);
    return overtaken;
  }
  await tellBrain(env, state, members);
  if (!(await registry(env).markAmbientReady(appId, chat, state.gen))) return overtaken;
  await forgetEverywhere(env, appId);
  return { status: 200, body: { on: true, gen: state.gen, retention_ms: state.retention_ms, members: members.length } };
}

/** The card that says recording is on in a chat, with its off button: once per generation. */
async function announce(env: Env, appId: string, chat: string, state: ChatAmbient): Promise<void> {
  const word = [...crypto.getRandomValues(new Uint8Array(18))].map((b) => b.toString(36).padStart(2, "0")).join("").slice(0, 32);
  // (A card's button turns off recording in its chat whenever it is pressed, also after it was turned
  // on again since: off is never the wrong way to go, and the card says what it does.)
  await registry(env).keepAmbientOffWord(word, appId, chat);
  const plain = (content: string) => ({ tag: "plain_text", content });
  const card = {
    config: { wide_screen_mode: true },
    header: { template: "orange", title: plain(`${LISTENING_ZH}已开启 · Recording is on`) },
    elements: [
      { tag: "div", text: plain(listeningLine("on", undefined, state.retention_ms)) },
      // (Its word names this chat to whoever presses it, and nothing else; who pressed is Feishu's to say.)
      { tag: "action", actions: [{ tag: "button", text: plain(`关闭${LISTENING_ZH} · Stop recording`), type: "danger", value: { aoa: "record_off", word } }] },
    ],
  };
  await sendCardToChat(env, appId, chat, `ambient-on:${appId}:${chat}:${state.gen}`, card);
}

/**
 * A press of a card's off button, as Feishu's signed callback says: by someone of the app's own
 * organisation who is in the very chat the card was for, now. Off for them, whoever turned it on.
 */
export async function offPressed(env: Env, app: FeishuApp, body: any): Promise<{ type: "info" | "error"; content: string }> {
  const refused = { type: "error" as const, content: "这个按钮已经失效，或者你不在这个群里" };
  const { operator, action, context } = body.event ?? {};
  if (!operator?.tenant_key || operator.tenant_key !== body.header?.tenant_key) return refused;
  const person = operator.open_id;
  const word = action?.value?.word;
  const chat = context?.open_chat_id;
  if (typeof person !== "string" || !/^[A-Za-z0-9_-]{1,100}$/.test(person) || typeof word !== "string" || !/^[A-Za-z0-9_-]{20,64}$/.test(word)) return refused;
  const meant = await registry(env).ambientOffWord(word);
  if (!meant || meant.app_id !== app.app_id || meant.chat !== chat) return refused;
  if ((await personInChat(env, app.app_id, meant.chat, person)) !== true) return refused;
  const ended = await turnOff(env, app.app_id, meant.chat);
  return { type: "info", content: ended ? `已关闭${LISTENING_ZH}，之前存下的群消息已清除。` : `${LISTENING_ZH}已经是关着的。` };
}

/**
 * Turns listening off in one chat: in the registry, and in the chat's Brain, which empties what it
 * heard; then the registry is told it did. Where an earlier turning off was cut short before the Brain
 * confirmed, asking again tells it again. `decided`: see Registry.disableChatAmbient.
 */
/**
 * Tells a chat's Brain again of an ending it has not yet confirmed: that very ending, of that generation,
 * as read; then records its confirmation for that generation. Nothing in the registry is changed: a
 * generation turned on since is left as it is (its Brain takes word of an older one as late).
 */
async function retellOff(env: Env, state: ChatAmbient): Promise<void> {
  await tellBrain(env, state);
  await registry(env).markAmbientCleared(state.app_id, state.chat, state.gen, state.announced_gen);
}

export async function turnOff(env: Env, appId: string, chat: string, decided = true, gen?: number): Promise<ChatAmbient | null> {
  let state = await registry(env).disableChatAmbient(appId, chat, decided, gen);
  await forgetEverywhere(env, appId);
  // (Ending only a given generation that is no longer on, there is nothing of it to tell.)
  if (!state && gen !== undefined) return null;
  if (!state) {
    const was = await registry(env).chatAmbient(appId, chat);
    if (was && !was.on && was.cleared_gen < was.gen) state = was;
  }
  if (state) {
    await tellBrain(env, state);
    await registry(env).markAmbientCleared(appId, chat, state.gen, state.announced_gen);
  }
  return state;
}

/** How far Feishu's clock may be behind the registry's: words dated this little before a turning on may still have been written after it. */
const FEISHU_CLOCK_LAG_MS = 5_000;

/**
 * A member's fixed words to stop recording, written to the agent in a group: settled here, against the
 * registry, which owns the generation, before the chat's Brain hears of them (#179). Off under the very
 * generation on when they arrived, whether or not its Brain was told of it yet; a turning on still under
 * way then ends as overtaken. Not where they are dated before that generation was turned on (delivered
 * late, or again): they were for an earlier one, over already. What it found, for the Brain to answer
 * with: the generation it is off under, and whether these words ended it; undefined where it is on and
 * stays on, or was never turned on. Where the registry cannot be asked, that is thrown: nothing is taken
 * as off, and Feishu delivers the words again.
 */
export async function wordsOff(env: Env, appId: string, chat: string, writtenAt?: number): Promise<{ gen: number; ended: boolean } | undefined> {
  const state = await registry(env).chatAmbient(appId, chat);
  if (!state) return undefined;
  if (!state.on) {
    if (state.cleared_gen < state.gen) await retellOff(env, state);
    return { gen: state.gen, ended: false };
  }
  if (writtenAt !== undefined && state.at !== null && writtenAt < state.at - FEISHU_CLOCK_LAG_MS) return undefined;
  const ended = await turnOff(env, appId, chat, true, state.gen);
  if (ended) return { gen: ended.gen, ended: true };
  // (Changed meanwhile: off by another, said as it is; on again since, that is newer than these words.)
  const now = await registry(env).chatAmbient(appId, chat);
  return now && !now.on ? { gen: now.gen, ended: false } : undefined;
}

/**
 * Whether an app may record, and whether it does so by itself (`defaultOn`) in a group of the
 * organisation's own as the bot is added to it. Turned off, recording ends in every chat of the app,
 * each Brain told. Made the default, it is turned on, each group told, in every group the bot is in
 * already that nobody has decided for (where it was never on, nor turned off): never in one where
 * someone turned it off, and never without the checks and the card of turning it on by hand. With
 * `backfill` false, only in groups the bot is added to from now on.
 */
export async function allowListening(env: Env, appId: string, allowed: boolean, defaultOn = false, backfill = true, cursor?: string, announce?: boolean): Promise<Answer> {
  const changed = await registry(env).setFeishuAmbient(appId, allowed, defaultOn, announce);
  if (!changed) return { status: 404, body: { error: "unknown app" } };
  await forgetEverywhere(env, appId);
  // Each chat's Brain told on its own: one that cannot be reached just now does not keep the others
  // from being told. (Its connector stops passing anything on at once; what it kept goes when its
  // retention runs out, or when it is next told.)
  let unreached = 0;
  for (const state of changed.ended)
    await tellBrain(env, state).then(
      () => registry(env).markAmbientCleared(state.app_id, state.chat, state.gen, state.announced_gen),
      () => (unreached += 1),
    );
  if (!changed.default_on) return { status: 200, body: { allowed, default_on: false, ended: changed.ended.length, ...(unreached ? { unreached } : {}) } };
  // (Only for groups the bot is added to from now on, where the operator says so: none it is in already is touched.)
  if (!backfill) return { status: 200, body: { allowed, default_on: true, ended: 0, turned_on: 0 } };
  // One page of the groups the bot is in at a time (each takes several calls to Feishu): what is left
  // is gone on with by the same request again, from `next_cursor`. A page is gone through whatever
  // came of the one before, so a group refused never stands in the way of those after it.
  const page = await botChatsPage(env, appId, cursor, BACKFILL_AT_ONCE);
  // (Not listed: something to try again, from the same cursor. `next_cursor` is said only where a page was gone through, and null only after the last.)
  if (page === "unknown") return { status: 503, body: { error: "the groups the bot is in could not be listed just now; ask again with the same cursor", cursor: cursor ?? null } };
  const states = new Map((await registry(env).chatAmbients(appId, page.chats)).map((each) => [each.chat, each] as const));
  let turnedOn = 0;
  const skipped = { decided: 0, refused: 0 };
  for (const chat of page.chats) {
    const state = states.get(chat);
    if ((state?.on && state.ready_gen === state.gen) || (state && !state.on && state.decided)) {
      skipped.decided += 1;
      continue;
    }
    const answer = await turnOn(env, appId, chat, "(default)", undefined, true).catch(() => undefined);
    if (answer?.status === 200) turnedOn += 1;
    else skipped.refused += 1;
  }
  return { status: 200, body: { allowed, default_on: true, ended: 0, turned_on: turnedOn, skipped, next_cursor: page.next } };
}

/** How many groups recording on by default is turned on in by one request: the rest wait for the same request again. */
const BACKFILL_AT_ONCE = 50;

const CHAT_EVENTS = new Set(["im.chat.member.bot.added_v1", "im.message.recalled_v1", "im.chat.member.user.added_v1", "im.chat.member.user.deleted_v1", "im.chat.member.user.withdrawn_v1", "im.chat.member.bot.deleted_v1", "im.chat.disbanded_v1", "im.chat.updated_v1"]);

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
  // The bot was added to a group: recording is turned on there, where the app does it by default
  // (with every check and the card of turning it on by hand), and only where nobody decided. A Brain
  // not yet confirmed off is told again first; and where Feishu says here the chat has people from
  // outside, nothing is asked of it.
  if (type === "im.chat.member.bot.added_v1") {
    if (state && !state.on && state.cleared_gen < state.gen) await retellOff(env, state);
    if (event.external === true || !app.ambient || !app.ambient_default || !/^oc_/.test(chat)) return { ignored: true };
    const answer = await turnOn(env, app.app_id, chat, "(default)", undefined, true);
    return answer.status === 200 ? { ok: true } : { ignored: true };
  }
  if (!state?.on) {
    // Ended, and its Brain has not yet confirmed it emptied what it kept (cut short): told again, whatever came now.
    if (state && state.cleared_gen < state.gen) await retellOff(env, state);
    return { ignored: true };
  }
  const brain = env.BRAIN.getByName(scopeName({ tenant: state.tenant, kind: "chat", id: chat }));
  // Word that ends recording (the bot taken out, the chat disbanded, Feishu saying it has people from outside)
  // ends only the generation read, and only where it is not older than that generation's turning on: word
  // from before (delivered late, or again) ends nothing turned on since.
  const said = Number(body.header?.create_time);
  // Where it is dated before this generation was turned on, which of the two came first cannot be told (the
  // chat was checked a little before the turning on was written down): Feishu is asked again how the chat is
  // now, and recording ended only where it no longer qualifies.
  const ends = async () => {
    if (Number.isFinite(said) && said > 0 && state.at !== null && said < state.at) {
      // (Kept only where Feishu confirms it qualifies: where it cannot be asked at all, a token not to be had
      // say, that is not confirmed, and the generation read is ended like any other.)
      const now = await chatFactsFor(env, app.app_id, chat).catch(() => undefined);
      if (now?.info.external === false && now.member.is_in_chat === true) return;
    }
    await turnOff(env, app.app_id, chat, false, state.gen);
  };
  // Feishu's own word that the chat has people from outside, on any of these events: off first, and nothing else done.
  if (event.external === true && type !== "im.message.recalled_v1") {
    await ends();
    return { ok: true };
  }
  const people = (): string[] => (Array.isArray(event.users) ? event.users : []).map((each: any) => each?.user_id?.open_id).filter((id: unknown): id is string => typeof id === "string" && /^[A-Za-z0-9_-]{1,100}$/.test(id));
  if (type === "im.message.recalled_v1") {
    if (typeof event.message_id === "string") await brain.heardRecalled("feishu", event.message_id);
  } else if (type === "im.chat.member.user.added_v1") {
    // (From when Feishu says they joined: what was written before that is not theirs to have read back.)
    const at = Number(body.header?.create_time);
    await brain.heardMembers({ joined: people(), ...(Number.isFinite(at) && at > 0 ? { at } : {}) });
  } else if (type === "im.chat.member.user.deleted_v1" || type === "im.chat.member.user.withdrawn_v1") {
    const at = Number(body.header?.create_time);
    await brain.heardMembers({ left: people(), ...(Number.isFinite(at) && at > 0 ? { at } : {}) });
  } else if (type === "im.chat.member.bot.deleted_v1" || type === "im.chat.disbanded_v1") {
    // (Ended by what happened, not by anyone's choice: added back, recording on by default comes back to it.)
    await ends();
  }
  return { ok: true };
}
