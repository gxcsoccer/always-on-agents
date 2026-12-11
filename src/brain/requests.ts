import { githubPublicAuthorization } from "../connectors/github-public-authorization";
import { PublicAuthorization } from "./public-authorization";
import { publicAuthWords } from "../public-authorization";
import { queueLowQuestion, sameLowScope } from "./github-low-approvals";
/**
 * Requests that wait and are carried on, and what a run read under (guards). One part of the Brain, in a file of its own: it works on the same database, in the
 * same transactions, through the shared store and what else the Brain hands it (RequestsHost). Nothing here is reachable
 * from outside the Brain.
 */
import { type Holds, type Outcome, type Receipt, type Waiting, holds, markOf } from "../connectors";
import type { ReminderGrant } from "../connectors/types";
import type { Env } from "../env";
import { type Target, isPrivateSession } from "../events";
import type { Item } from "../model/openai";
import type { Said } from "./runner";
import type { NoticeKey, Outbox } from "./outbox";
import { type WorkEnd, workIs } from "./work";
import { anchorsStand, delegationOf, delegationStands, firingOf, operationExpiryNoticePrefix, writesStand } from "./delegation";
import { firingLive } from "./reminder-confirm";
import { firingBasisOf } from "./basis";
import { type PlatformStanding, UNVERIFIABLE_REQUEST, freeze, requestsHold, requireHeld, resolveBasis, sameBasis } from "./basis";

/** The guards the Brain answers for itself (see Requests.over). */
const BRAIN_GUARD = "brain";
import type { BrainStore, InboxRow, Row, RunRow, Wakes } from "./store";

/**
 * How long a request that was carried on has, from the moment it was taken up, to read and to
 * hand its answer to the channel. Past it nothing more is read and an unsent answer is not sent.
 */
export const HANDLING_LIMIT_MS = 60 * 60_000;

export const WAITING_NOTE =
  "This cannot be done yet: something has to happen first. The system itself shows the person what that is, in this conversation, and keeps it up to date as things change; do not name or guess what it is, do not repeat or paraphrase it, and do not ask them to send their request again. The request is kept under the id given here and is carried on by itself once they have done it: its answer is sent to them then. There is nothing more for you to do about this one request in this run, and nothing to say about it. This ends only this request, not your turn: if the person asked for anything else as well (another request, say), do that now, each with its own call, with the tools you are given. And whatever you have found or decided about the rest of what they asked (something already there, so skipped; something that cannot be done), say it now, with send_message (what you write as your last words here is not sent while a request waits): the run that carries this request on later is told only what this one call did, not what you read here.";

export const UNDER_WAY_NOTE =
  "This has been handed over and is being worked on elsewhere; it takes a while and nobody has to do anything meanwhile. The system itself has told the person so; do not repeat or paraphrase that. The request is kept under the id given here and is carried on by itself when the work is done: its result is sent to them then. There is nothing more for you to do about this one request in this run, and nothing to say about it. This ends only this request, not your turn: if the person asked for anything else as well (another request, say), do that now, each with its own call, with the tools you are given. And whatever you have found or decided about the rest of what they asked (something already there, so skipped; something that cannot be done), say it now, with send_message (what you write as your last words here is not sent while a request waits): the run that carries this request on later is told only what this one call did, not what you read here.";

/**
 * The one placement of something for one person's eyes only, the same for every connector and for everything so shown
 * (a way in to authorise, a push to approve): where they asked, shown to them alone where the channel says it can show
 * it so there (`aside`), and directly to them otherwise (`direct`). Never where the others would see it: `aside` is
 * undefined where it can be had neither way. In their own conversation the caller shows it where they asked instead.
 */
export function forAskerAlone(host: Pick<RequestsHost, "aside" | "direct">, connector: string, origin: Record<string, string>, person: string, from: string | undefined): { here?: Target; directly?: Target; aside?: Target } {
  const here = from ? host.aside(connector, origin, person, JSON.parse(from) as Target) : undefined;
  const directly = host.direct(connector, origin, person);
  return { ...(here ? { here } : {}), ...(directly ? { directly } : {}), ...((here ?? directly) ? { aside: here ?? directly } : {}) };
}

/** A request that waits, or is being carried on: see the `continuations` table. */
export interface Continuation {
  id: string;
  /** Whose request it is. Null only for one kept before this was recorded. */
  person?: string | null;
  session_id: string;
  events: string;
  connector: string;
  tool: string;
  args: string;
  target: string;
  subject: string;
  condition: string;
  generation: number;
  interaction: string;
  /** Whether its way in was put before the person directly, elsewhere than the request was made. */
  direct?: number;
  until: number;
  status: string;
  run_id: string | null;
  call_id: string | null;
  claimed_at: number | null;
  why?: string | null;
}

/** Why a request the person called off ended, naming the call that did it so that a replay of that call is recognised. */
export const calledOff = (by: string) => `the person called it off (${by})`;

/** One thing a run read for the person: which tool, with what, and what it was read under. */
export interface Source {
  connector: string;
  tool: string;
  args: string;
  /** The very thing that was read, as the outside system resolved it. */
  identity: string;
  /** What the read was made under, for asking its owner later whether that still holds. */
  condition?: string;
  generation?: number;
}

/** What a message written after reading may go out under. */
export type Guard = { connector: string; condition: string; generation: number; retired?: true };

/** Every piece of text in a value, however nested. */
export function textsIn(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(textsIn);
  return typeof value === "object" && value !== null ? Object.values(value).flatMap(textsIn) : [];
}

/** The names a message goes by when another message is a reply to it. */
export function subjectsOfEvent(event: InboxRow): string[] {
  const data = JSON.parse(event.data ?? "{}") as { subject?: unknown; message_id?: unknown };
  return [...(typeof data.subject === "string" ? [data.subject] : []), ...(typeof data.message_id === "string" ? [`${event.source}:message:${data.message_id}`] : [])];
}
/** Besides the shared store, the few things of the Brain's own that this part calls. */
export interface RequestsHost {
  env: Env;
  /** Settles with the registry which messages this conversation holds, as far as it can now (see basisHolds). */
  settleHolders(): Promise<void>;
  /** Whether the messages requests that waited rest on stand on their platform now (see BrainAgent). */
  platformStands(ids: string[]): Promise<PlatformStanding>;
  /** Whether a person is still in this chat, and it the organisation's own (as the chat connector says now). */
  standsFor(connector: string, origin: Record<string, string>, person: string): Promise<"yes" | "gone" | "outside" | "unknown">;
  /** Calls under way whose result is outside text not yet recorded as such. */
  outside: Set<string>;
  wakeBy(at: number): Promise<void>;
  append(sessionId: string, runId: string, item: Item, outside?: boolean): void;
  actingFor(runId: string): Acting | undefined;
  actingOn(events: InboxRow[], kept?: number[], anchors?: Acting["anchors"]): Acting | undefined;
  enqueueMessage: Outbox["enqueue"];
  notice(which: NoticeKey, sessionId: string): string;
  /** Whether a text is that fixed notice, in any of the languages it is said in. */
  noticeIs(which: NoticeKey, text: unknown): boolean;
  /** Where a person is reached directly through a connector, from a verified origin; undefined where they cannot be. */
  direct(connector: string, origin: Record<string, string>, person: string): Target | undefined;
  /** An address in the conversation `from` points into at which only this person sees what is sent, if the connector has one. */
  aside(connector: string, origin: Record<string, string>, person: string, from: Target): Target | undefined;
  /** The worker a connector's tool hands work to, if it is such a tool. */
  handsTo(connector: string, tool: string): string | undefined;
  /** Shows a delivered invitation as over where it was shown. Never holds anything up. */
  closeInvitation(target: Target, receipt: Receipt, interaction: string, how: "used" | "over"): Promise<boolean>;
  /** Tells whoever made a way in that it is before nobody any more (see Connector.unshown). */
  unshown(interaction: string): Promise<void>;
  waitUntil(promise: Promise<unknown>): void;
  /**
   * What making a kept request's call again would come to now, under the code and the facts as they are, without making
   * it: the tool's own look at it (for a hand-over, its worker's). Undefined where the tool has none to give.
   */
  prepareAgain(record: Continuation, acting: Acting, basis: InboxRow[]): Promise<{ waits: string } | { goes: true } | undefined>;
  // (`waits`: the subject of what it would wait on. Asked only by a look that sends and keeps nothing.)
}

/** The one person a run acts for, and their own messages it rests on. */
/** `shared` is set where the conversation is one several people share: only tools that say they may be used there are. */
export type Acting = {
  connector: string;
  person: string;
  origin: Record<string, string>;
  shared?: true;
  said: Said[];
  recent: Said[];
  recentIds: number[];
  /**
   * The repositories the person wrote out here themselves within the last thirty days, each with the messages that did
   * (RFC #236): only candidates, taken as meant this time only by the judgement made apart (see repo-intent.ts). None
   * for a request carried on from what was kept, or one acting by a timer's delegation.
   */
  candidates?: { repo: string; ids: number[] }[];
  /** For a request carried on, or what follows a task: the repositories it was found to rest on, as found then (RFC #236). */
  anchors?: { repo: string; ref: number; marks: { subject: string; revision: number; holder: string }[] }[];
  /** Set where the run acts by what a timer was given to do in the person's name (RFC #228, see delegation.ts). */
  delegated?: { timer: string; made: number; names: string[]; /** Item by item (RFC #257 §24.5); none: set before these were kept. */ grants?: ReminderGrant[]; legacy?: true; tools: string[]; /** The writes it may still make (RFC #243), by action. */ acts?: string[] };
};

/** The name a hand-over that waits is kept under: the tool that is called again to make it (see Prepared's "waiting"). */
export const HAND_OVER = "hand_over";

/** The worker a kept hand-over is for, by what it was kept with; nothing for any other kept request. */
export function handedOverTo(record: { tool: string; args: string }): string | undefined {
  if (record.tool !== HAND_OVER) return undefined;
  try {
    const worker = (JSON.parse(record.args) as { worker?: unknown }).worker;
    return typeof worker === "string" && worker !== "" ? worker : undefined;
  } catch {
    return undefined;
  }
}

/** Notes of ways in that may be before nobody (see `Requests.#mayBeUnshown`): kept under this, each with when it is next looked at. */
const UNSHOWN = "unshown:";
/** What follows work, put off until a time, by name (see Requests.againAt). */
const AGAIN = "again_at:";
const UNSHOWN_AGAIN_MS = 30_000;
const UNSHOWN_FOR_MS = 60 * 60_000;
const unshownAt = (value: string): { next: number; until: number } => {
  const [next, until] = value.split("|").map(Number);
  return { next: next || 0, until: until || 0 };
};

export class Requests implements Wakes {
  readonly #s: BrainStore;
  readonly #b: RequestsHost;
  readonly publicAuth: PublicAuthorization;
  /** Looks under way at whether a delivered invitation is over, by its outbox row. */
  readonly #closing = new Map<number, Promise<void>>();

  constructor(store: BrainStore, host: RequestsHost) {
    this.#s = store;
    this.#b = host;
    this.publicAuth = new PublicAuthorization(store, host, githubPublicAuthorization);
  }

  // ------------------------------------------------------------------ requests that wait
  //
  // A tool can answer "not yet": something has to happen first that is not the agent's to do.
  // The request is then kept, the run that made it ends as usual, and when the condition holds a
  // run of its own carries out that one call again and answers. Who says the condition holds is
  // the connector the tool belongs to, asked afresh each time; a report that it may hold is only
  // ever a reason to ask. See docs/design/agent-core-step0.md.

  publicCardFailed(entry: string, rejected: boolean, outside: boolean) {
    const row = this.#s.rows<{ request: string; interaction: string }>(
      "SELECT request,interaction FROM public_auth_cards WHERE entry=? AND receipt IS NULL",
      entry,
    )[0];
    const wait = row && this.record(row.request);
    if (!wait || wait.status !== "waiting" || wait.interaction !== row.interaction) return;
    this.endRequest(wait.id, rejected ? "failed" : "unverified", "public authorization card delivery unconfirmed");
    const text = rejected ? (outside ? publicAuthWords.outside : publicAuthWords.refused) : this.#b.notice("inviteUnknownHere", wait.session_id);
    this.#b.enqueueMessage("public-auth-notice:" + entry + ":delivery", wait.session_id, null, text, undefined, undefined, { target: wait.target });
  }

  publicCardSent(entry: string, subject: string) {
    const row = this.#s.rows<{ request: string }>(
      "UPDATE public_auth_cards SET receipt=? WHERE entry=? AND receipt IS NULL RETURNING request",
      subject,
      entry,
    )[0];
    const wait = row && this.record(row.request);
    if (wait?.status === "waiting") {
      this.#s.sql.exec("UPDATE continuations SET events=json_set(events,'$.told',1) WHERE id=?", wait.id);
      this.#recordShownWait(wait);
    }
  }

  async settlePublicClaims() {
    await this.publicAuth.settle((card, result, reason) => {
      this.#s.sql.exec("UPDATE continuations SET status='waiting',until=MAX(until,?) WHERE id=? AND status='granting'", Date.now() + 60_000, card.id);
      if (result === "resume") this.hint(this.record(card.id)!, "public-grant:" + card.id);
      else this.endRequest(card.id, result === "cancel" ? "cancelled" : "void", reason);
    });
  }

  /** The earliest of the waits' deadlines and next checks. */
  nextWakeAt(now: number): number | null {
    const nextClaim = this.publicAuth.nextWakeAt();
    const candidates: number[] = nextClaim === null ? [] : [nextClaim];
    // Each wait by itself, without holding back the others: at its deadline and at its scheduled
    // re-ask, whichever comes first. One with a look whose time has passed is looked at again in a
    // minute (until its owner has been asked), but not after a look still to come.
    for (const wait of this.#s.rows<{ until: number; check_at: number | null }>("SELECT until, check_at FROM continuations WHERE status = 'waiting'")) {
      const looks = [wait.until, wait.check_at].filter((at): at is number => at != null);
      const ahead = looks.filter((at) => at > now);
      candidates.push(ahead.length === looks.length ? Math.min(...ahead) : Math.min(now + 60_000, ...ahead));
    }
    // And what follows work put off until a time (see `againAt`).
    for (const kept of this.#s.rows<{ value: string }>("SELECT value FROM meta WHERE key >= ? AND key < ?", AGAIN, `${AGAIN}\uffff`)) candidates.push(Math.max(now, (JSON.parse(kept.value) as { at: number }).at));
    // And soon, where going to someone directly is still to be written down (see `deadlines`).
    if (this.#unredirected(now).length > 0) candidates.push(now + 2_000);
    // And where whoever made a way in is still to be told that it is before nobody.
    for (const noted of this.#s.rows<{ value: string }>("SELECT value FROM meta WHERE key >= ? AND key < ?", UNSHOWN, `${UNSHOWN}\uffff`)) candidates.push(Math.max(now + 2_000, unshownAt(noted.value).next));
    return candidates.length > 0 ? Math.min(...candidates) : null;
  }

  /** The request this run carries on, whatever has become of it since. */
  continuationOf(runId: string): Continuation | undefined {
    return this.#s.rows<Continuation>("SELECT * FROM continuations WHERE run_id = ?", runId)[0];
  }

  /** The request this run is carrying on now. */
  resumed(runId: string): Continuation | undefined {
    const found = this.continuationOf(runId);
    return found?.status === "resuming" ? found : undefined;
  }

  /**
   * The events a run rests on: what started it, or, for a run that carries a request on, the
   * person's own messages that made the request, as they were stored. If any of those is gone
   * there is nothing to rest on.
   */
  basis(runId: string): InboxRow[] {
    const resumed = this.resumed(runId);
    return resumed ? this.#basisOf(resumed) : this.#s.rows<InboxRow>("SELECT * FROM inbox WHERE run_id = ? ORDER BY id", runId);
  }

  /** The person's own messages a kept request was made in, as stored; none if any is gone. */
  #basisOf(record: Continuation): InboxRow[] {
    const ids = (JSON.parse(record.events) as { said: number[] }).said;
    const rows = ids.length > 0 ? this.#s.rows<InboxRow>(`SELECT * FROM inbox WHERE id IN (${ids.map(() => "?").join(",")}) ORDER BY id`, ...ids) : [];
    return rows.length === ids.length && rows.every((each) => each.text !== null) ? rows : [];
  }

  /**
   * A request that waits goes by its acting basis (RFC #257 §24.4, basis.ts), kept under its own id (the call that
   * first acted): frozen now if it was not yet (its own messages: those the call said it rests on, else those it was
   * made in; a second wait keeps the first), and held with the registry from now on.
   */
  #keepRequest(_run: RunRow, events: { said: number[]; recent: number[]; bound?: number[] }, id: string, made?: InboxRow[]): void {
    const own = (events.bound ?? []).filter((each) => events.said.includes(each) || events.recent.includes(each));
    const ids = own.length > 0 ? own : made ? made.map((each) => each.id) : events.said;
    const rows = ids.length > 0 ? this.#s.rows<InboxRow>(`SELECT * FROM inbox WHERE id IN (${ids.map(() => "?").join(",")}) ORDER BY id`, ...ids) : [];
    // (By the one id its basis is kept under: one carried on, or what follows work, never makes a basis of its own.)
    const canonical = resolveBasis(this.#s, id);
    sameBasis(this.#s, id, canonical);
    freeze(this.#s, canonical, rows);
    requireHeld(this.#s, canonical);
  }

  /** One request by its id, whatever has become of it. */
  record(id: string): Continuation | undefined {
    return this.#s.rows<Continuation>("SELECT * FROM continuations WHERE id = ?", id)[0];
  }

  /** The person's own words that made a request, for telling requests apart. */
  askedFor(record: Continuation): string {
    // The messages it is tied to, where the tool named them: two requests made in one batch are
    // then told apart by their own words.
    const on = JSON.parse(record.events) as { said: number[]; bound?: number[] };
    const ids = on.bound?.length ? on.bound : on.said;
    return this.#s.rows<{ text: string | null }>(`SELECT text FROM inbox WHERE id IN (${ids.map(() => "?").join(",")}) ORDER BY id`, ...ids).map((each) => each.text ?? "").join(" ").slice(0, 200);
  }

  /** The person's words for each request; where two read the same (one message asked for both), also what each asks for. */
  #labels(records: Continuation[]): string[] {
    const words = records.map((each) => this.askedFor(each));
    return words.map((each, index) => (words.filter((other) => other === each).length > 1 ? `${each} → ${textsIn(JSON.parse(records[index].args)).join(" ")}` : each));
  }

  /** Read only the question still assigned to this person in this conversation. */
  activeChoice(question: string, session: string, person: string): string | undefined {
    const which = this.#s.meta(askedWhich(session, person));
    if (!which) return;
    const choice = JSON.parse(which) as { ids: string[]; question: string; chose?: number };
    if (choice.question !== question || choice.chose !== undefined) return;
    const open = new Map(this.cancellable(session, person).filter(record => record.status !== "waiting" || record.until > Date.now()).map(record => [record.id, record]));
    const candidates = choice.ids.map(id => open.get(id));
    if (!candidates.length || !candidates.every((record): record is Continuation => !!record)) return;
    return this.#choiceText(this.#b.notice("which", session), candidates);
  }

  /** The tenant reads a console group at its original broadcast address. A private or
   * directed question, or one with two competing recipients, has no group projection. */
  groupConsoleChoice(question: string, target: string): string | undefined {
    const address = (JSON.parse(target) as Target).address;
    if (!address || typeof address !== "object" || Array.isArray(address) || Object.keys(address).length !== 0) return;
    const bindings = this.#s.rows<{session:string; session_key:string; target:string|null; person:string}>(`
      SELECT s.id AS session, s.session_key,s.target, substr(m.key,length('asked_which:'||s.id||':')+1) AS person
      FROM meta m JOIN sessions s ON substr(m.key,1,length('asked_which:'||s.id||':'))='asked_which:'||s.id||':'
      WHERE m.key GLOB 'asked_which:*' AND json_extract(CASE WHEN json_valid(m.value) THEN m.value END,'$.question')=?
        AND json_extract(CASE WHEN json_valid(m.value) THEN m.value END,'$.chose') IS NULL LIMIT 2`,question);
    if (bindings.length !== 1) return;
    const binding = bindings[0];
    if (!binding.person || binding.target !== target || (binding.session_key !== "chat" && !binding.session_key.startsWith("thread:"))) return;
    return this.activeChoice(question, binding.session, binding.person);
  }

  #choiceText(intro: string, candidates: Continuation[]): string {
    return intro + "\n" + this.#labels(candidates).map((label, index) => `${index + 1}. "${label}"`).join("\n");
  }

  /**
   * Keeps a request a tool could not carry out yet, and puts what the person has to do in front
   * of them. One step: the record, and the message that shows the way in, exist together or not
   * at all, so nothing can be acted on before there is a request to carry on.
   */
  wait(run: RunRow, acting: { connector: string; person: string; origin: Record<string, string>; events: { said: number[]; recent: number[]; bound?: number[]; anchors?: Acting["anchors"]; writes?: unknown } }, id: string, tool: string, asked: Waiting["waiting"], replacing?: { record: Continuation; by: string; choosing?: number }, made?: InboxRow[]): unknown {
    // Where there is nothing for the person to do (what is waited for happens by itself),
    // nothing is put before them: the request is kept, and asked about as any other.
    const shows = asked.interaction !== undefined;
    const waiting = { ...asked, interaction: asked.interaction ?? "" };
    // The same messages asking for the same thing through the same way in, a second time (the
    // model called the tool twice): that is the request already kept, and it is answered once.
    const twice = this.#s.rows("SELECT 1 FROM continuations WHERE id = ?", id).length > 0
      ? undefined
      : this.#s
          .rows<Continuation>("SELECT * FROM continuations WHERE status = 'waiting' AND session_id = ? AND person = ? AND connector = ? AND tool = ? AND interaction = ? AND args = ?", run.session_id, acting.person, acting.connector, tool, waiting.interaction, JSON.stringify(waiting.request))
          .find((each) => sameLowScope(this.#s, waiting.condition, each.condition) && JSON.stringify([...(JSON.parse(each.events) as { said: number[] }).said].sort()) === JSON.stringify([...acting.events.said].sort()));
    if (twice && !replacing) {
      // Which request this call was answered with, kept: made again after an interruption it has
      // the same answer, whatever has become of that request since (see RunTools.connectorTool).
      this.#s.setMeta(`waited:${id}`, JSON.stringify({ request: twice.id, run: run.id }));
      return { waiting: true, request: twice.id, note: shows ? WAITING_NOTE : UNDER_WAY_NOTE };
    }
    if (this.#s.stops.fenced("run",run.id)) throw new Error("The turn was stopped.");
    this.#keeping(waiting.interaction, () => {
      // A way in meant for the person alone goes to them directly: where that is, the connector
      // says from where the request verifiably came and who made it. The tool names no address.
      const existing = this.#s.rows<Continuation>("SELECT * FROM continuations WHERE id = ?", id)[0];
      // One placement for every connector's. In the asker's own conversation (this scope is theirs: nobody else is in
      // it), where they asked. Elsewhere, only somewhere only they see: where they asked, shown to them alone, where the
      // channel says it can show it so there (not in a topic, say, nor where it cannot tell), and directly to them
      // otherwise. Never where the others would see it, and never an address taken for theirs by its shape.
      // (`made`: the person's messages a request was made in, where the run that keeps it is not the one they started.)
      const scope = this.#s.scope();
      const alone = waiting.privately === true && !(scope.kind === "user" && scope.id === acting.person);
      const from = existing?.target ?? this.#anchor(made ?? this.basis(run.id), acting.events.bound ?? []).target;
      // Where they are reached directly: used at once where it cannot be shown where they asked,
      // and kept beside the request for the one case that it could, and then certainly was not.
      const { here, directly, aside } = alone ? forAskerAlone(this.#b, acting.connector, acting.origin, acting.person, from) : {};
      if (alone && !aside) throw new Error("the person cannot be reached directly through this connector, so the way in was not sent and nothing waits");
      // 1: put before them somewhere else than they asked. 2: where they asked, for them alone.
      const where = here ? 2 : aside ? 1 : 0;
      if (existing && existing.status !== "resuming") throw new Error("that request has ended");
      if (existing) {
        // Carried on and told to wait once more: the same request, waiting on what it needs now.
        // (And what kind of thing it waits on now, for the words it is spoken of in: see `#line`.)
        // (And where they are reached directly, kept only for a way in shown where they asked: this one may be shown
        // otherwise than the one before it was.)
        const { directly: _before, here: _was, ...kept } = JSON.parse(existing.events) as Record<string, unknown>;
        const events = JSON.stringify({ ...kept, ...(waiting.githubLowApproval ? { githubLowApproval: true } : {}), ...(here && directly ? { directly } : {}), ...(here ? { here: JSON.stringify(here) } : {}), on: waiting.on });
        this.#s.sql.exec("UPDATE continuations SET status = 'waiting', subject = ?, condition = ?, generation = ?, interaction = ?, until = ?, direct = ?, claimed_at = NULL, check_at = NULL, events = ? WHERE id = ?", waiting.subject, waiting.condition, waiting.generation, waiting.interaction, waiting.until, where, events, id);
      } else {
        const basis = made ?? this.basis(run.id);
        // Its answer goes back where the person's own message came from, as that message said:
        // not to wherever the conversation, or the scope, happens to point later.
        const target = this.#anchor(basis, acting.events.bound ?? []).target;
        if (!target) throw new Error("there is nowhere to send a message in this conversation");
        this.#s.sql.exec(
          "INSERT INTO continuations (direct, person, id, session_id, events, connector, tool, args, target, subject, condition, generation, interaction, until, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'waiting', ?)",
          where,
          acting.person,
          id,
          run.session_id,
          JSON.stringify({ ...acting.events, ...(waiting.githubLowApproval ? { githubLowApproval: true } : {}), ...(waiting.githubOperation ? { githubOperation: waiting.githubOperation } : {}), ...(here && directly ? { directly } : {}), ...(here ? { here: JSON.stringify(here) } : {}), on: waiting.on }),
          acting.connector,
          tool,
          // What to call again, as the tool itself put it: never what the model wrote.
          JSON.stringify(waiting.request),
          target,
          waiting.subject,
          waiting.condition,
          waiting.generation,
          waiting.interaction,
          waiting.until,
          Date.now(),
        );
        this.#s.audit("(system)", "request.waiting", { request: id, on: waiting.on });
      }
      this.#s.turns?.link("request",id,this.#s.turns.from("run",run.id));
      if (from) queueLowQuestion(this.#s, waiting.condition, from);
      // What a tool that hands work to a worker keeps waiting is a piece of work, under the request's own id.
      // Handed over where the tool says so, and wherever nothing is put before the person: what is waited for is then the worker's.
      this.#work(id, "open", waiting.handed === true || !shows);
      if (replacing) this.cancel(replacing.record, replacing.by, replacing.choosing);
      const now = this.#s.rows<Continuation>("SELECT * FROM continuations WHERE id = ?", id)[0];
      if (!shows) {
        // Said once for each thing it waits on, by the system: also when the request was carried
        // on to get here, where what the run writes is the request's one answer and is not sent yet.
        this.#b.enqueueMessage(`underway:${id}:${waiting.condition}`, now.session_id, null, this.#b.notice("underWay", now.session_id), undefined, undefined, { target: now.target });
        // Asked about at once, and anew each time it comes to wait: on another thing, or on the
        // same thing again after being carried on (told apart by when it was last taken up).
        return void this.hint(now, `asked:${id}:${waiting.condition}:${existing?.claimed_at ?? 0}`);
      }
      // One message per way in, whoever is waiting on it: two requests can share an invitation.
      this.#b.enqueueMessage(`invite:${waiting.interaction}`, now.session_id, null, this.#b.notice(this.#line(now, "invite"), now.session_id), undefined, undefined, { interaction: waiting.interaction, target: aside ? JSON.stringify(aside) : now.target });
      // One set aside because nobody waited on it any more is wanted again, and so is one that
      // was given up, now that the person asks afresh: as long as it is certain that it never
      // arrived. One that may have (kept as unverified) is not sent a second time. A time it
      // was told not to be sent before still holds.
      // (Not one that has since gone to the person directly: that one stands for it from then on.)
      const moved = this.#s.rows<{ status: string; target: string }>("SELECT status, target FROM outbox WHERE idem = ?", `invite:${waiting.interaction}:direct`)[0];
      if (moved && aside) this.#s.sql.exec("UPDATE continuations SET direct = 1 WHERE id = ?", id);
      const again = !moved && this.#s.rows("UPDATE outbox SET status = 'pending', attempts = 0, next_at = MAX(next_at, ?), error = NULL WHERE idem = ? AND status IN ('void', 'dead') AND uncertain = 0 RETURNING id", Date.now(), `invite:${waiting.interaction}`).length > 0;
      // It is being tried again: word of how the earlier try went is no longer true, and is
      // not sent (again). Where it has certainly not reached anyone, it is set aside and what
      // comes of this try is said in its place; where an attempt may have arrived, it is kept
      // as that, and nothing more is said to that request.
      if (again) this.#s.sql.exec("UPDATE outbox SET status = CASE WHEN uncertain = 0 THEN 'void' ELSE 'unverified' END WHERE idem LIKE 'invited:%' AND status = 'pending' AND json_valid(substr(idem, 9)) AND json_extract(substr(idem, 9), '$[0]') = ?", waiting.interaction);
      // The way in may be one already sent for an earlier request: how that went is known, and is said now.
      if (!aside && this.#s.turns && this.#s.rows("SELECT 1 FROM outbox WHERE idem=? AND status='sent'",`invite:${waiting.interaction}`).length) this.#recordShownWait(now);
      if (aside) {
        const sent = moved ?? this.#s.rows<{ status: string; target: string }>("SELECT status, target FROM outbox WHERE idem = ?", `invite:${waiting.interaction}`)[0];
        if (moved) now.direct = 1;
        if (sent?.status === "sent") this.#tell(now, "reached", sent.target);
        else if (sent?.status === "dead") this.#tell(now, "failed", sent.target);
        else if (sent?.status === "unverified") this.#tell(now, "unknown", sent.target);
      }
      // The condition may already hold (the person used an earlier invitation a moment ago): ask.
      this.hint(now, `asked:${waiting.interaction}`);
    });
    this.#keepRequest(run, acting.events, id, made);
    return { waiting: true, request: id, note: shows ? WAITING_NOTE : UNDER_WAY_NOTE };
  }

  /**
   * The one answer of a request that is being carried on, as a draft: written, and replaced if
   * written again, but not a message anything will send until the run that wrote it ends (see
   * #finish). So a run interrupted after writing it cannot have it sent, or thrown away, early.
   */
  /** `authored`: written by the model, as against the system's fixed words in place of an answer. */
  draft(carried: Continuation, run: RunRow, text: string, authored = false): { ok: true } {
    this.#b.enqueueMessage(`answer:${carried.id}`, run.session_id, run.id, text, undefined, undefined, { continuation: carried, authored });
    // Whom an earlier draft was to remind goes with its words: what is written in their place
    // (by the model again, or by the system, as a notice) reminds whom it says itself, or nobody.
    this.#s.sql.exec("DELETE FROM outbox_reminds WHERE idem = ? AND mention IS NULL", `answer:${carried.id}`);
    this.#s.sql.exec("UPDATE outbox SET status = 'draft', text = ?, reads = ?, authored = ? WHERE idem = ? AND status IN ('pending', 'draft') AND started = 0", text, JSON.stringify(this.readsOf(run.id)), authored ? 1 : 0, `answer:${carried.id}`);
    return { ok: true };
  }

  /**
   * How a way in fared, from the outbox: it reached the person, it did not, or there is no
   * telling. Where it was put before the person directly, somewhere else than the request was
   * made (see `Waiting.privately`), each request still waiting on it has its own conversation
   * told so: once, in fixed words, without the way in itself, as a reply to the message that
   * asked. Said only when the outcome is known, and sent only while that request still waits.
   */
  shown(row: Row, how: "reached" | "failed" | "unknown"): void {
    if (typeof row.interaction !== "string") return;
    // It has only now arrived, and nothing waits on it any more: what became of it meanwhile is shown on it.
    if (how === "reached" && this.#s.rows("SELECT 1 FROM continuations WHERE interaction = ? AND status = 'waiting' LIMIT 1", row.interaction).length === 0) this.#wayInOver(row.interaction);
    // Shown where they asked, for them alone, and certainly not arrived: it goes to them
    // directly instead. Once: from then on it is a way in sent somewhere else, and how that
    // goes is said as for any such. The one that failed is left as it is.
    if (how === "reached" && this.#s.turns) {
      for (const waiting of this.#s.rows<Continuation>("SELECT * FROM continuations WHERE interaction=? AND status='waiting' AND direct=0",row.interaction)) this.#recordShownWait(waiting);
    }
    const original = String(row.idem) === `invite:${row.interaction}`;
    const directly = (waiting: Continuation) => (JSON.parse(waiting.events) as { directly?: Target }).directly !== undefined;
    for (const waiting of this.#s.rows<Continuation>("SELECT * FROM continuations WHERE interaction = ? AND status = 'waiting' AND direct IN (1, 2)", row.interaction)) {
      // One with somewhere to go directly is on its way there, now or at the next look: what
      // became of the first try is not said. What is said is how the second one fares.
      if (how === "failed" && waiting.direct === 2 && directly(waiting)) {
        this.#redirect(waiting);
        continue;
      }
      if (original && waiting.direct === 1 && directly(waiting)) continue;
      this.#tell(waiting, how, String(row.target));
    }
    // It may now be before nobody at all (certainly not arrived, and on its way to them nowhere else): looked at.
    if (how === "failed") this.#b.waitUntil(this.#mayBeUnshown(row.interaction));
  }

  /**
   * Keeps a wait in one step. Where the step cannot be kept, nothing waits on the way in the tool
   * made for it and nothing shows it: it may be before nobody, and is looked at as that, so that
   * what its maker keeps of it does not stand in the way of the same thing asked again.
   */
  #keeping(interaction: string, step: () => void): void {
    try {
      this.#s.transaction(step);
    } catch (err) {
      try {
        this.#b.waitUntil(this.#mayBeUnshown(interaction));
      } catch {
        // Not even noted: the way in runs out at its own time.
      }
      throw err;
    }
  }

  /**
   * Whether a way in is before nobody, by what is kept now. Either nothing waits on it and nothing
   * took it up; or what waits on it cannot have it: every sending of it certainly reached no one
   * (none still to go out, none that may have arrived), and none is still to be sent to the person
   * directly in its place (see `#unredirected`: written down or not yet).
   */
  #beforeNobody(interaction: string): boolean {
    const on = this.#s.rows<Continuation>("SELECT * FROM continuations WHERE interaction = ? AND status IN ('waiting', 'resuming', 'answering', 'done')", interaction);
    if (this.#s.rows("SELECT 1 FROM public_auth_cards p JOIN continuations c ON p.request=c.id AND p.interaction=c.interaction WHERE p.interaction=? AND c.status IN ('waiting','granting') LIMIT 1", interaction).length) return false;
    if (on.length === 0) return true;
    if (on.some((each) => each.status !== "waiting")) return false;
    if (this.#s.rows("SELECT 1 FROM outbox WHERE interaction = ? AND (status NOT IN ('dead', 'void') OR uncertain != 0) LIMIT 1", interaction).length > 0) return false;
    const redirected = this.#s.rows("SELECT 1 FROM outbox WHERE idem = ?", `invite:${interaction}:direct`).length > 0;
    return redirected || !on.some((each) => each.direct === 2 && each.until > Date.now() && (JSON.parse(each.events) as { directly?: Target }).directly !== undefined);
  }

  /**
   * A way in may have come to be before nobody (see Connector.unshown): noted beside whatever
   * brought that about, in the same step, so that a step that is undone leaves no note; and looked
   * at once that step is over. Whoever made it is told only if it is so by what is kept then, and
   * until they have been told the note stays and is looked at again (see `deadlines`).
   */
  #mayBeUnshown(interaction: string): Promise<void> {
    // (Kept as: when it is next looked at, and until when at all. No way in outlasts that, told of or not.)
    this.#s.setMeta(`${UNSHOWN}${interaction}`, `0|${Date.now() + UNSHOWN_FOR_MS}`);
    return Promise.resolve().then(() => this.#tellUnshown(Date.now()));
  }

  #telling = new Map<string, Promise<void>>();

  /**
   * Tells now whatever makers of ways in are still owed to be told (see `#mayBeUnshown`), whenever
   * each was next to be looked at. Before a connector's tool is called: what it keeps of a way in
   * is then what is so here, also where telling it failed a moment ago. Never holds a call up for
   * a telling that fails again.
   */
  owed(): Promise<void> {
    return this.#tellUnshown(Infinity);
  }

  /** Looks at every way in noted as perhaps before nobody whose time to be looked at has come: one that is not so is no longer noted; of one that is, its maker is told, and the note goes once they have been. */
  async #tellUnshown(now: number): Promise<void> {
    const noted = this.#s.rows<{ key: string; value: string }>("SELECT key, value FROM meta WHERE key >= ? AND key < ?", UNSHOWN, `${UNSHOWN}\uffff`);
    await Promise.all(
      noted
        .filter((each) => unshownAt(each.value).next <= now)
        .map((each) => {
          const interaction = each.key.slice(UNSHOWN.length);
          const before = this.#telling.get(interaction);
          if (before) return before;
          const forget = () => void this.#s.sql.exec("DELETE FROM meta WHERE key = ?", each.key);
          if (!this.#beforeNobody(interaction)) return forget();
          const { until } = unshownAt(each.value);
          if (Date.now() >= until) return (this.#s.log("way_in_never_told_unshown", {}), forget());
          const telling = this.#b
            .unshown(interaction)
            .then(
              () => {
                forget();
                // Told at a later try than the first: where it is shown, it is shown as over now.
                this.#close(interaction, Promise.resolve());
              },
              (err) => {
                // Not told: asked again shortly, for as long as it stays so.
                const next = Date.now() + UNSHOWN_AGAIN_MS;
                this.#s.sql.exec("UPDATE meta SET value = ? WHERE key = ?", `${next}|${until}`, each.key);
                this.#s.log("way_in_not_told_unshown", { error: String(err).slice(0, 300) });
                return this.#b.wakeBy(next).catch(() => undefined);
              },
            )
            .finally(() => void this.#telling.delete(interaction));
          this.#telling.set(interaction, telling);
          return telling;
        }),
    );
  }

  /** Requests still waiting, in time, whose way in was certainly not shown where they asked and has not yet been sent to them directly although it can be. */
  #unredirected(now: number): Continuation[] {
    return this.#s
      .rows<Continuation>(
        "SELECT c.* FROM continuations c JOIN outbox o ON o.idem = 'invite:' || c.interaction WHERE c.status = 'waiting' AND c.direct = 2 AND c.until > ? AND o.status = 'dead' AND o.uncertain = 0 AND NOT EXISTS (SELECT 1 FROM outbox d WHERE d.idem = 'invite:' || c.interaction || ':direct')",
        now,
      )
      .filter((each) => (JSON.parse(each.events) as { directly?: Target }).directly !== undefined);
  }

  /**
   * Sends a way in that was certainly not shown where the person asked to them directly, where
   * that is known: the request becomes one whose way in was sent somewhere else, and the new
   * message exists, in one step. If that step cannot be kept just now it is made up for at the
   * next look (see `deadlines`); the same key each time, so there is one such message at most.
   */
  #redirect(waiting: Continuation): boolean {
    const directly = (JSON.parse(waiting.events) as { directly?: Target }).directly;
    if (!directly) return false;
    try {
      this.#s.transaction(() => {
        this.#s.sql.exec("UPDATE continuations SET direct = 1 WHERE id = ? AND direct = 2", waiting.id);
        this.#b.enqueueMessage(`invite:${waiting.interaction}:direct`, waiting.session_id, null, this.#b.notice(this.#line(waiting, "invite"), waiting.session_id), undefined, undefined, { interaction: waiting.interaction, target: JSON.stringify(directly) });
      });
      return true;
    } catch {
      // Looked at again shortly (see nextWakeAt).
      return false;
    }
  }

  /**
   * Which of the system's lines about a way in is said for this request: the one about
   * authorising, or, where what the request waits on is the person's confirmation of something
   * (the tool said so, in `Waiting.on`, as it was kept), the one about confirming. Fixed words
   * either way; nothing of the tool's own is said.
   */
  #line(waiting: Continuation, which: "invite" | "invitedElsewhere" | "inviteNotSent" | "inviteNotShown" | "inviteUnknownHere" | "inviteUnknown"): NoticeKey {
    if (this.#on(waiting) !== "confirmation") return which;
    return ({ invite: "confirm", invitedElsewhere: "confirmElsewhere", inviteNotSent: "confirmNotSent", inviteNotShown: "confirmNotShown", inviteUnknownHere: "confirmUnknownHere", inviteUnknown: "confirmUnknown" } as const)[which];
  }

  /** What a request waits on, as the tool said in `Waiting.on` and it was kept: none where that cannot be told. */
  #on(waiting: Continuation): unknown {
    try {
      return (JSON.parse(waiting.events) as { on?: unknown }).on;
    } catch {
      return undefined;
    }
  }

  #recordShownWait(waiting: Continuation) {
    if (this.#s.turns && waiting.status === "waiting") {
      const evidence = JSON.parse(waiting.events);
      const turn = this.#s.turns.from("request",waiting.id);
      const person = this.#s.turns.waitEntry(turn,waiting.person);
      if (evidence.githubLowApproval || evidence.githubOperation || evidence.on === "approval")
        this.#s.turns.decide(turn,"waiting_confirmation","question_shown",person,waiting.until);
      else if (evidence.on === "authorisation") this.#s.turns.decide(turn,"waiting_grant","grant_requested",person,waiting.until);
    }
  }

  #tell(waiting: Continuation, how: "reached" | "failed" | "unknown", target: string): void {
    if (how === "reached") this.#recordShownWait(waiting);
    // A way in that arrived where this request is shown, to its person in its place (as it was placed: see wait): that
    // conversation has told them of it, and stays having told them, whatever it comes to wait on next (see told).
    if (how === "reached" && waiting.direct === 2 && (JSON.parse(waiting.events) as { here?: string }).here === target) {
      this.#s.sql.exec("UPDATE continuations SET events = json_set(events, '$.told', 1) WHERE id = ?", waiting.id);
    }
    // Put under the message that asked, where that can be told; under a guess, not at all.
    const on = JSON.parse(waiting.events) as { said: number[]; bound?: number[] };
    const said = on.said.length === 0 ? [] : this.#s.rows<InboxRow>(`SELECT * FROM inbox WHERE id IN (${on.said.map(() => "?").join(",")}) ORDER BY id`, ...on.said);
    if (!this.#anchor(said, on.bound ?? []).sure) return;
    if (how === "failed" && this.publicAuth.offer(waiting, said)) return;
    // Shown where they asked: it is in front of them, and there is nothing to add.
    const here = waiting.direct === 2;
    if (here && how === "reached") return;
    try {
      const which = here ? (how === "failed" ? "inviteNotShown" : "inviteUnknownHere") : how === "reached" ? "invitedElsewhere" : how === "failed" ? "inviteNotSent" : "inviteUnknown";
      // Sent to them somewhere else: with the mark that is on it there, so that they can tell which it is.
      const refusal = how === "failed" && this.#b.env.PUBLIC_AUTH_CARD === "on" && this.#s.rows<{public_refusal:string|null}>("SELECT public_refusal FROM outbox WHERE interaction=? AND target=? AND status='dead' ORDER BY id DESC LIMIT 1",waiting.interaction,target)[0]?.public_refusal;
      const text = refusal ? (refusal === "outside" ? publicAuthWords.outside : publicAuthWords.refused) : `${this.#b.notice(this.#line(waiting, which), waiting.session_id)}${which === "invitedElsewhere" ? ` (${markOf(waiting.interaction)})` : ""}`;
      this.#b.enqueueMessage(told(waiting), waiting.session_id, null, text, undefined, undefined, { target: waiting.target });
      // One line per request. While it has certainly not reached anyone, it says how things
      // stand now; once it has gone out, or may have, it is not said again in other words.
      this.#s.sql.exec("UPDATE outbox SET status = 'pending', text = ?, next_at = MAX(next_at, ?) WHERE idem = ? AND status IN ('pending', 'void') AND uncertain = 0", text, Date.now(), told(waiting));
    } catch {
      // Nowhere to say it: nothing depends on it.
    }
  }

  /**
   * Where what is said about a request goes: back to the message that asked for it. Where the
   * tool tied the request to exactly one of the run's messages, that one. Otherwise wherever the
   * run's messages are answered, which is one place unless they were asked in several (each
   * message of a group is replied to where it stands); then the latest, as before, and it is not
   * sure which was meant. Messages from earlier than this run are never where an answer goes.
   */
  #anchor(basis: InboxRow[], bound: number[]): { target: string | undefined; sure: boolean } {
    const tied = basis.filter((each) => bound.includes(each.id) && each.reply_to);
    if (tied.length === 1) return { target: tied[0].reply_to as string, sure: true };
    const places = [...new Set(basis.flatMap((each) => (each.reply_to ? [each.reply_to as string] : [])))];
    return { target: places.at(-1), sure: places.length === 1 };
  }

  /**
   * Puts a request that was being carried on back to waiting as it was, to be taken up again:
   * what it was to do is put off (the person has said something that comes first), not given up.
   * Nothing of it is changed but that it waits again: where its way in was shown, what it waits
   * on and how long, all stay; nothing is said to anyone. It is said to be ready at once, and is
   * taken up when its turn comes, after their words.
   */
  putOff(id: string, by: string, at?: number): void {
    const record = this.#s.rows<Continuation>("SELECT * FROM continuations WHERE id = ? AND status = 'resuming'", id)[0];
    if (!record) return;
    // (Which run was carrying it on stays written on it, as when it is told to wait again: that
    // run is still this request's and nothing else until it ends, and can say and do nothing
    // more. The next to take it up writes itself there.)
    // Put off until a given time (RFC #257 §4.3: what it rests on could not be confirmed just now): looked at again then,
    // by its next check, not at once.
    this.#s.sql.exec("UPDATE continuations SET status = 'waiting', claimed_at = NULL, check_at = ? WHERE id = ?", at ?? null, id);
    if (at === undefined) this.hint(record, `put_off:${by}`);
  }

  /**
   * What follows work, put off until `at` (RFC #257 §4.3): its task's result brought again then, not before. Kept once
   * by its name; brought by the wake-up that comes for it.
   */
  againAt(name: string, event: Parameters<BrainStore["insertEvent"]>[0], at: number): void {
    this.#s.sql.exec("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", `${AGAIN}${name}`, JSON.stringify({ at, event }));
  }

  /** A reason to ask a waiting request's condition again. Never more than that. */
  hint(record: Continuation, event: string): void {
    const session = this.#s.rows<{ session_key: string }>("SELECT session_key FROM sessions WHERE id = ?", record.session_id)[0];
    if (!session) return;
    this.#s.insertEvent({ source: "request", source_id: `${record.id}:${event}`, kind: "request.ready", session_key: session.session_key, principal: { kind: "automation", id: "request", explicit: false }, data: { request: record.id } });
  }

  /**
   * Called by a connector when something changed for one of its subjects (a person authorised,
   * say). It carries no authority and names no request: every request of this scope that waits
   * on that subject has its own condition asked again.
   */
  async conditionReported(connector: string, subject: string, event: string): Promise<{ ok: true }> {
    const waiting = this.#s.rows<Continuation>("SELECT * FROM continuations WHERE status = 'waiting' AND connector = ? AND subject = ?", connector, subject);
    if (connector === "feishu" && event.startsWith("dropped:")) {
      const resumed = this.#s.rows<Continuation & {entry:string}>(`SELECT c.*,p.entry FROM continuations c JOIN public_auth_cards p ON p.request=c.id AND p.interaction=c.interaction WHERE c.subject=? AND c.status IN ('resuming','answering') AND p.installed=1`,subject);
      for (const card of resumed) if (!await this.publicAuth.generationStands(card)) {
        this.#b.enqueueMessage("public-auth-notice:" + card.entry + ":revoked",card.session_id,null,publicAuthWords.stopped(this.publicAuth.service),undefined,undefined,{target:card.target});
        await this.#b.wakeBy(Date.now());
      }
    }
    // A connector can notify several conversations. A scope with no matching wait owes no work.
    if (!waiting.length) return { ok: true };
    for (const request of waiting) this.hint(request, `reported:${event}`);
    await this.#b.wakeBy(Date.now() + 50);
    return { ok: true };
  }

  /**
   * A wait whose time is up is asked about once more, and ends there if the answer is still no.
   * One whose owner could not be asked is asked again when its re-ask is due. Each look is its own
   * reason, named by its time: the same look given again is kept once, and a re-ask and the
   * deadline never stand in for each other, whichever comes first.
   */
  deadlines(now: number): void {
    // What follows work, put off until now: brought again.
    for (const kept of this.#s.rows<{ key: string; value: string }>("SELECT key, value FROM meta WHERE key >= ? AND key < ?", AGAIN, `${AGAIN}\uffff`)) {
      const { at, event } = JSON.parse(kept.value) as { at: number; event: Parameters<BrainStore["insertEvent"]>[0] };
      if (at > now) continue;
      this.#s.transaction(() => {
        this.#s.insertEvent(event);
        this.#s.sql.exec("DELETE FROM meta WHERE key = ?", kept.key);
      });
    }
    // A way in certainly not shown where the person asked, whose going to them directly instead
    // was not written down when that was found out: done now, for requests still waiting in time.
    for (const waiting of this.#unredirected(now)) this.#redirect(waiting);
    // Ways in noted as perhaps before nobody, whose makers have not been told yet.
    this.#b.waitUntil(this.#tellUnshown(now));
    for (const waiting of this.#s.rows<Continuation & { check_at: number | null }>("SELECT * FROM continuations WHERE status = 'waiting' AND (until <= ? OR check_at <= ?)", now, now)) {
      if (waiting.check_at != null && waiting.check_at <= now) {
        this.#s.sql.exec("UPDATE continuations SET check_at = NULL WHERE id = ?", waiting.id);
        this.hint(waiting, `check:${waiting.check_at}`);
      }
      // The deadline of the request as it now stands: one waiting again on something else has its own.
      if (waiting.until <= now) this.hint(waiting, `deadline:${waiting.until}:${waiting.condition}:${waiting.generation}`);
    }
  }

  /**
   * Acts on one reason to look at a waiting request. The condition's owner is asked whether what
   * this request needs holds, and since when. Only a yes that was true before the deadline takes
   * the request up; anything else leaves the request exactly as it is, except that a wait whose
   * time is up, or whose condition can no longer come about, ends.
   *
   * Taking it up is one step: the request must still be the one that was asked about (it may
   * have been carried on and told to wait again meanwhile), and what the person asked must still
   * be on record and still theirs to ask. Then a run starts that makes the one call again.
   */
  async resume(event: InboxRow): Promise<string | undefined> {
    const drop = () => void this.#s.sql.exec("UPDATE inbox SET status = 'done' WHERE id = ? AND status = 'pending'", event.id);
    const id = String((JSON.parse(event.data ?? "{}") as { request?: string }).request ?? "");
    const before = this.#s.rows<Continuation>("SELECT * FROM continuations WHERE id = ?", id)[0];
    if (!before || before.status !== "waiting") return drop();
    const card = this.#s.rows<{entry:string; installed:number}>("SELECT entry,installed FROM public_auth_cards WHERE request=? AND interaction=?",before.id,before.interaction)[0];
    if (card && !card.installed) {
      if (before.until <= Date.now()) this.endRequest(id,"expired","public authorization expired");
      return drop();
    }
    const operation = before.tool === "github_api" && !!JSON.parse(before.events).githubOperation;
    if (operation && before.until <= Date.now()) {
      return this.#s.transaction(() => {
        this.#expireOperation(before);
        return drop();
      });
    }
    let answer: Holds;
    try {
      answer = await holds(this.#b.env, before.connector, this.#s.scope(), before.condition, before.generation);
    } catch {
      // Could not be asked. It is asked again in a minute, and for as long as the wait lasts.
      this.#s.sql.exec("UPDATE continuations SET check_at = ? WHERE id = ? AND status = 'waiting'", Date.now() + 60_000, id);
      return drop();
    }
    // What it waits on is the tool's word about it as it was made, and the tool may say otherwise now (other code, other
    // facts). So where it is still only not yet so, in its time, the tool is asked too, by a look that changes nothing:
    // waiting on something else, going ahead, or refused, it is taken up, and the call made again settles it as any call
    // is settled (anything that sends or asks for something is done then, by the call). Turned down, taken away, or out
    // of time: that is its end, whatever the tool would say.
    const pending = answer.state === "not_yet" && Date.now() < before.until;
    const basis = pending ? this.#basisOf(before) : [];
    const kept = JSON.parse(before.events) as { recent?: number[]; anchors?: Acting["anchors"] };
    const acting = basis.length > 0 ? this.#b.actingOn(basis, kept.recent, kept.anchors) : undefined;
    const looked = acting && (before.person == null || acting.person === before.person) ? await this.#b.prepareAgain(before, acting, basis).catch(() => undefined) : undefined;
    const changed = looked !== undefined && !("waits" in looked && looked.waits === before.subject);
    if (card && !await this.publicAuth.generationStands(before)) answer = {state:"gone"};
    return this.#s.transaction(() => {
      const now = this.#s.rows<Continuation>("SELECT * FROM continuations WHERE id = ?", id)[0];
      // The answer was about the request as it stood when asked. If that has changed, it is not used.
      if (!card && this.#s.rows("SELECT 1 FROM public_auth_cards WHERE request=? AND interaction=?", id,before.interaction).length) return drop();
      if (!now || now.status !== "waiting" || now.condition !== before.condition || now.generation !== before.generation || now.until !== before.until) return drop();
      // Someone who was told that a thing was under way hears once that it is no longer waited for: whatever it was waiting on last.
      const promised = () => this.promised(id);
      const say = (which: NoticeKey) => void this.#b.enqueueMessage(`over:${id}`, now.session_id, null, this.#b.notice(which, now.session_id), undefined, undefined, { target: now.target });
      const tell = (which: "underWayOver" | "underWayGone" | "underWayRefused") => void (promised() && say(which));
      if (operation && now.until <= Date.now()) {
        this.#expireOperation(now);
        return drop();
      }
      if (card && answer.state === "gone") {
        this.endRequest(id,"void","authorization revoked before continuing");
        this.#b.enqueueMessage("public-auth-notice:" + card.entry + ":revoked",now.session_id,null,publicAuthWords.revoked,undefined,undefined,{target:now.target});
        return drop();
      }
      if (answer.state === "gone") {
        this.endRequest(id, "void", "what it waited for was taken away");
        tell(answer.refused ? "underWayRefused" : "underWayGone");
        if (operation && !answer.refused && !promised()) say("operationAuthChanged");
        // The way in they were shown did not work: said once for that way in, however many requests waited on it.
        if (answer.refused && now.interaction && !promised()) this.#b.enqueueMessage(`refused:${now.interaction}`, now.session_id, null, this.#b.notice(operation && answer.anotherAccount ? "operationWrongAccount" : "notAuthorised", now.session_id), undefined, undefined, { target: now.target });
        return drop();
      }
      // (Taken up on the tool's look only while it is still in time as it is taken up: the look may have taken a while.)
      const going = changed && Date.now() < now.until;
      if (!going && (answer.state !== "holds" || !(answer.since < now.until))) {
        if (Date.now() >= now.until) {
          // Out of time, either way it is said, once, where it was asked: of what was handed over (as the index of work
          // keeps it, whatever is still kept of what was said), that it is no longer waited for, and not to ask again;
          // of what was never begun (it waited on the person, or on something to be set up), that it was not done.
          const on = this.#on(now);
          const handed = promised() || this.#s.rows("SELECT 1 FROM work WHERE id = ? AND handed = 1", id).length > 0;
          this.endRequest(id, "expired", "it was not done in time");
          say(handed ? (on === "authorisation" ? "underWayAuthOver" : "underWayOver") : on === "authorisation" ? "waitOver" : on === "confirmation" ? "confirmOver" : "setupOver");
        }
        // Nobody will come and say when this holds: asked again when its owner says it is worth it, within bounds.
        else if (answer.state === "not_yet" && typeof answer.again_in_ms === "number" && Number.isFinite(answer.again_in_ms)) {
          this.#s.sql.exec("UPDATE continuations SET check_at = ? WHERE id = ? AND status = 'waiting'", Math.min(now.until, Date.now() + Math.min(600_000, Math.max(2_000, answer.again_in_ms))), id);
        }
        return drop();
      }
      const runId = crypto.randomUUID();
      const callId = `resume_${runId.replace(/-/g, "")}`;
      // (Taken up on the tool's word now rather than on what it waited for: that no longer stands for it, and nothing is
      // held to it from here on. The call made again is settled by the tool, as any call is.)
      this.#s.sql.exec("UPDATE continuations SET status = 'resuming', run_id = ?, call_id = ?, claimed_at = ?, condition = CASE WHEN ? THEN '' ELSE condition END WHERE id = ?", runId, callId, Date.now(), going ? 1 : 0, id);
      // Whose request it is, worked out again from what they wrote, not remembered.
      const basis = this.basis(runId);
      // And it has to be the person it was kept for.
      const acting = basis.length === 0 ? undefined : this.#b.actingFor(runId);
      if (!acting || (now.person != null && now.person !== acting.person)) {
        this.endRequest(id, "void", "what the person asked is no longer on record, or no longer theirs to ask here");
        return drop();
      }
      if (card) this.#b.enqueueMessage("public-auth-notice:" + card.entry + ":resumed",now.session_id,null,publicAuthWords.success,undefined,undefined,{target:now.target});
      if (now.tool === "team_workflow" && now.target) {
        this.#b.enqueueMessage(
          "workflow-link-resumed:" + id,
          now.session_id,
          null,
          this.#b.notice("workflowLinkResumed", now.session_id),
          undefined,
          undefined,
          { target: now.target },
        );
      }
      this.#s.sql.exec("UPDATE inbox SET status = 'claimed', run_id = ? WHERE id = ?", runId, event.id);
      this.#s.sql.exec("INSERT INTO runs (id, session_id, status, started_at) VALUES (?, ?, 'running', ?)", runId, now.session_id, Date.now());
      if (this.#s.turns) {
        const turn = this.#s.turns.from("request",id);
        this.#s.turns.link("run",runId,turn);
        this.#s.turns.decide(turn,"deciding","wait_resumed");
      }
      // (The run's place is the request's: where it came from, as it was then.)
      if (now.target) this.#s.sql.exec("INSERT OR REPLACE INTO run_place (run_id, target) VALUES (?, ?)", runId, now.target);
      const asked = basis.map((each) => each.text ?? "").join("\n");
      this.#b.append(now.session_id, runId, {
        role: "user",
        content: `[${new Date().toISOString()}] system: A request that was waiting can now be carried on. What the person asked, in their own words:\n${asked}\nThe tool ${now.tool} has been called again for it and its result follows. Answer only what this one call did (done, or not done and why), in one send_message, as you would have if it had worked the first time. Their message may ask for more than this one call: answer none of the rest here. If the result says it has to wait again, send nothing.`,
        // The system's own word to the run that carries the request on, not something anyone wrote in the conversation.
        _carried: true,
      } as Item);
      this.#b.append(now.session_id, runId, { type: "function_call", call_id: callId, name: now.tool, arguments: now.args } as Item);
      this.#s.setMeta("active_run", runId);
      this.#s.audit("(system)", "request.resumed", { request: id, run: runId });
      if (now.interaction) this.#wayInOver(now.interaction);
      return runId;
    });
  }

  /**
   * Why what a carried-on request has read may not go any further, if it may not: to the model,
   * or to the channel. The request has to be the one still under way, within its time, and the
   * condition's owner has to say, now, that it still holds. If the owner cannot be asked, the
   * answer is "not now".
   */
  async mayNotDisclose(record: Continuation): Promise<string | undefined> {
    if (Date.now() - (record.claimed_at ?? 0) > HANDLING_LIMIT_MS) return "it was not finished in time";
    // (Taken up on the tool's own word, not on a condition: nothing to ask. See resume.)
    if (record.condition === "") return undefined;
    const answer = await holds(this.#b.env, record.connector, this.#s.scope(), record.condition, record.generation);
    if (answer.state !== "holds") return "what it waited for no longer holds";
    // Time went by while the owner was asked.
    return Date.now() - (record.claimed_at ?? 0) > HANDLING_LIMIT_MS ? "it was not finished in time" : undefined;
  }

  /** Called in the transaction that consumes the wake. Keep the expiry and its single notice together. */
  #expireOperation(record: Continuation): void {
    this.endRequest(record.id, "expired", "the operation authorisation wait expired");
    if (this.#b.env.RUN_OUTCOMES === "record" && record.target) {
      this.#b.enqueueMessage(operationExpiryNoticePrefix + record.id, record.session_id, null,
        this.#b.notice("operationExpired", record.session_id), undefined, undefined, { target: record.target });
    }
  }

  async #expiryNoticeGate(row: Row): Promise<"send" | "void" | "unasked"> {
    const id = String(row.idem).slice(operationExpiryNoticePrefix.length);
    const record = this.#s.rows<Continuation>("SELECT * FROM continuations WHERE id=? AND status='expired' AND target=?", id, row.target)[0];
    if (!record?.person || !this.#b.noticeIs("operationExpired", row.text)) return "void";
    const kept = JSON.parse(record.events);
    if (record.tool !== "github_api" || !kept.githubOperation) return "void";
    const basis = this.#basisOf(record);
    const anchor = this.#anchor(basis, kept.bound ?? []);
    const acting = this.#b.actingOn(basis, kept.recent, kept.anchors);
    if (!anchor.sure || anchor.target !== row.target || !acting || acting.person !== record.person) return "void";
    const scope = this.#s.scope();
    if (scope.kind === "chat") {
      const member = await this.#b.standsFor(acting.connector, acting.origin, acting.person);
      if (member !== "yes") return member === "unknown" ? "unasked" : "void";
    } else if (scope.kind !== "user" || scope.id !== acting.person) return "void";
    const platform = await this.#b.platformStands([id]);
    if (platform !== "yes") return platform === "later" ? "unasked" : "void";
    const held = await requestsHold(this.#s, [id], () => this.#b.settleHolders());
    return held === "yes" ? "send" : held === "later" ? "unasked" : "void";
  }

  /** Whether the person was ever told that what this request asked for is under way: it was handed over, whatever it waits on now. */
  /** Whether a request waits on this way in, or is being carried on from it. */
  waitsOn(interaction: string): boolean {
    return this.#s.rows("SELECT 1 FROM continuations WHERE interaction = ? AND status IN ('waiting', 'resuming', 'answering') LIMIT 1", interaction).length > 0;
  }

  promised(id: string): boolean {
    return this.#s.rows("SELECT 1 FROM outbox WHERE idem >= ? AND idem < ? LIMIT 1", `underway:${id}:`, `underway:${id};`).length > 0;
  }

  /**
   * Whether the conversation was in fact told of what this request asked for: the word that the
   * person was sent a way in, that it is under way, or its answer, was sent there and arrived.
   * Kept to be sent is not sent.
   */
  told(id: string): boolean {
    // Also the word that the person was sent a way in for it: said there while it still waits for them.
    return (
      this.#s.rows("SELECT 1 FROM outbox WHERE status = 'sent' AND ((idem >= ? AND idem < ?) OR idem = ?) LIMIT 1", `underway:${id}:`, `underway:${id};`, `answer:${id}`).length > 0 ||
      this.#s.rows("SELECT 1 FROM outbox WHERE status = 'sent' AND idem LIKE 'invited:%' AND json_valid(substr(idem, 9)) AND json_extract(substr(idem, 9), '$[1]') = ? LIMIT 1", id).length > 0 ||
      // Or a way in shown there to them alone, seen to arrive: that is the conversation telling them (see shown).
      this.#s.rows("SELECT 1 FROM continuations WHERE id = ? AND json_extract(events, '$.told') = 1", id).length > 0
    );
  }

  /** Makes sure a request that is a piece of work and is still under way has its row in the index of work (one kept before there was an index has none). */
  indexed(id: string): void {
    if (this.#s.rows("SELECT 1 FROM continuations WHERE id = ? AND status IN ('waiting', 'resuming', 'answering')", id).length > 0) this.#work(id, "open");
  }

  /** A request kept for a tool that hands work to a worker is a piece of work, under the request's own id. */
  #work(id: string, as: "open" | WorkEnd, handed = false): void {
    const record = this.#s.rows<Continuation & { session_key: string | null }>("SELECT c.*, s.session_key FROM continuations c LEFT JOIN sessions s ON s.id = c.session_id WHERE c.id = ?", id)[0];
    const worker = record && (this.#b.handsTo(record.connector, record.tool) ?? handedOverTo(record));
    if (worker) workIs(this.#s, { id, worker, sessionKey: record.session_key ?? "", person: record.person ?? null, under: { condition: record.condition, generation: record.generation }, handed }, as);
  }

  /** A resumed request that exhausted its evidence wait gets one plain answer at its original destination. */
  originalUnverified(id: string): void {
    const request = this.#s.rows<Continuation>("SELECT * FROM continuations WHERE id = ? AND status = 'resuming'", id)[0];
    if (!request) return;
    this.#s.transaction(() => {
      this.endRequest(request.id, "unverified", "the original message could not be verified");
      this.#s.sql.exec("UPDATE runs SET closed = 'settled' WHERE id = ?", request.run_id);
      this.#b.enqueueMessage(`unverified_message:${request.id}`, request.session_id, null, this.#b.notice("originalUnverified", request.session_id), undefined, undefined, { target: request.target });
    });
  }

  /** Ends a request, once. What ended it is kept; nothing ended is ever reopened. */
  endRequest(id: string, status: "done" | "failed" | "cancelled" | "expired" | "void" | "unverified", why: string): void {
    if (status === "cancelled" && this.#s.rows("UPDATE public_auth_cards SET cancel_after=1 WHERE request=? AND claim IS NOT NULL AND retry_at IS NOT NULL RETURNING entry",id).length) return;
    const before = this.#s.rows<{ interaction: string; status: string }>("SELECT interaction,status FROM continuations WHERE id = ?", id)[0];
    const ended = this.#s.rows("UPDATE continuations SET status = ?, ended_at = ?, why = ? WHERE id = ? AND status IN ('waiting', 'resuming', 'answering') RETURNING id", status, Date.now(), why, id);
    if (ended.length && status === "expired") this.#s.turns?.decide(this.#s.turns.from("request",id),"expired","wait_deadline");
    if (ended.length && ["void","failed","cancelled","unverified"].includes(status)) this.#s.turns?.childClosed("request",id);
    if (ended.length && status === "cancelled" && before?.status === "waiting") {
      const card = this.#s.rows<{entry:string; session_id:string; target:string}>(
        "SELECT p.entry,c.session_id,c.target FROM public_auth_cards p JOIN continuations c ON p.request=c.id AND p.interaction=c.interaction WHERE p.request=? AND p.installed=1", id,
      )[0];
      if (card) this.#b.enqueueMessage("public-auth-notice:" + card.entry + ":settled",card.session_id,null,publicAuthWords.cancelled,undefined,undefined,{target:card.target});
    }
    if (ended.length > 0) this.publicAuth.close(id);
    if (ended.length > 0) this.#s.audit("(system)", "request.ended", { request: id, as: status, why });
    // If whoever carried the work out has not said how it ended, the request's end says it only
    // where that is about the work itself: called off, out of time, no longer standing. That its
    // answer was sent, or could not be, says nothing of what the worker made of it: not known.
    if (ended.length > 0) this.#work(id, status === "cancelled" || status === "expired" || status === "void" ? status : "unknown");
    if (ended.length > 0 && before?.interaction) this.#wayInOver(before.interaction);
  }

  /**
   * A delivered way in is shown as over wherever it was shown, if whoever made it says it can no
   * longer be used: it was used, ran out, or came to nothing. One that still works stays as it
   * is, whoever waits on it or does not (the next request may be shown the same one). Shown as
   * over once. Whether it is shown as used is told when the look is made, not when it was asked
   * for: a request has been taken up through it, or none has.
   */
  #wayInOver(interaction: string): void {
    // Nothing waits on it and nothing took it up: whoever made it is told first, so that what it says of the way
    // in from now on is that. (One that serves whoever asks next stays as it is: that is its maker's to say.)
    // (Looked at once this step is over, by what is kept then: a step undone ends nothing.)
    const told = this.#mayBeUnshown(interaction);
    this.#b.waitUntil(told);
    this.#close(interaction, told);
  }

  /** Looks, after `after`, at each delivered card of a way in that is not yet shown as over, and shows it so unless its maker says it can still be used. */
  #close(interaction: string, after: Promise<void>): void {
    const told = after;
    for (const row of this.#s.rows<{ id: number; target: string; receipt: string }>("SELECT id, target, receipt FROM outbox WHERE idem IN (?, ?) AND receipt IS NOT NULL AND closed IS NULL", `invite:${interaction}`, `invite:${interaction}:direct`)) {
      // One look at a time for each card, each after the one before: a later reason to look (it
      // has since been used, say) is not lost to an earlier look that is still out.
      const look = (this.#closing.get(row.id) ?? Promise.resolve())
        .then(() => told)
        .then(async () => {
          if (this.#s.rows("SELECT 1 FROM outbox WHERE id = ? AND closed IS NULL", row.id).length === 0) return;
          const how = this.#s.rows("SELECT 1 FROM continuations WHERE interaction = ? AND status IN ('resuming', 'answering', 'done') LIMIT 1", interaction).length > 0 ? "used" : "over";
          if (await this.#b.closeInvitation(JSON.parse(row.target) as Target, JSON.parse(row.receipt) as Receipt, interaction, how)) this.#s.sql.exec("UPDATE outbox SET closed = ? WHERE id = ? AND closed IS NULL", how, row.id);
        })
        .catch((err) => this.#s.log("invitation_not_closed", { error: String(err).slice(0, 300) }))
        .finally(() => void (this.#closing.get(row.id) === look && this.#closing.delete(row.id)));
      this.#closing.set(row.id, look);
      this.#b.waitUntil(look);
    }
  }

  /**
   * Whether a message may be handed to its channel now. Asked before every attempt.
   *   - What shows a way in goes out only while some request still waits on it, in time.
   *   - A request's answer goes out only while the request stands (not cancelled, not past its
   *     time, its condition still holding by its owner's word), and never ahead of something the
   *     person has written here that has not been handled yet: they may be calling it off.
   */
  async gate(row: Row): Promise<"send" | "hold" | "wait" | "void" | "unasked"> {
    if (String(row.idem).startsWith(operationExpiryNoticePrefix)) return this.#expiryNoticeGate(row).catch(() => "unasked");
    if (row.interaction) return this.#s.rows("SELECT 1 FROM continuations WHERE interaction = ? AND status = 'waiting' AND until > ? LIMIT 1", row.interaction, Date.now()).length > 0 ? "send" : "void";
    // Word of how a way in fared is for a request that still waits on it, and for no other.
    const about = toldOf(String(row.idem));
    // (And one more: the word that the way in did not arrive, for a request whose wait ended because what it waited
    // for was taken away. That is why it ended, and the word is still owed. Told by the line itself, which is one of
    // the system's fixed lines for that and nothing else, in whichever language it was written in when it was kept:
    // not by what is, or is no longer, kept of the sendings, nor by what language the conversation is in by now.)
    if (about) {
      const of = this.#s.rows<Continuation>("SELECT * FROM continuations WHERE id = ? AND interaction = ? AND direct IN (1, 2)", about.request, about.interaction)[0];
      if (!of) return "void";
      if (of.status === "waiting" && of.until > Date.now()) return "send";
      const didNotArrive = () => (["inviteNotSent", "inviteNotShown", "confirmNotSent", "confirmNotShown"] as const).some((which) => this.#b.noticeIs(which, row.text));
      const mayHaveArrived = () => this.#s.rows("SELECT 1 FROM outbox WHERE interaction = ? AND (status NOT IN ('dead', 'void') OR uncertain != 0) LIMIT 1", about.interaction).length > 0;
      return of.status === "void" && didNotArrive() && !mayHaveArrived() ? "send" : "void";
    }
    // Written after reading under a condition: not handed over once that is over. Asked last,
    // after everything else that is waited for, so nothing comes between its answer and the send.
    const guarded = async (): Promise<"send" | "void" | "unasked"> => {
      if (!row.guard) return "send";
      try {
        return (await this.over(JSON.parse(row.guard) as Guard[])) ? "void" : "send";
      } catch {
        return "unasked";
      }
    };
    if (!row.continuation) return guarded();
    const record = () => this.#s.rows<Continuation>("SELECT * FROM continuations WHERE id = ?", row.continuation)[0];
    // The person's own words, that is: where others share the conversation, theirs say nothing about this request.
    const unheard = (of: Continuation): "pending" | "claimed" | undefined =>
      this.#s.rows<{ status: "pending" | "claimed" }>(
        "SELECT status FROM inbox WHERE status IN ('pending', 'claimed') AND kind = 'message' AND session_key = (SELECT session_key FROM sessions WHERE id = ?) AND (? IS NULL OR (json_extract(principal, '$.kind') = 'human' AND json_extract(principal, '$.id') = ?)) ORDER BY status DESC LIMIT 1",
        of.session_id,
        of.person ?? null,
        of.person ?? null,
      )[0]?.status;
    // Words still to be handled in this wake-up are waited for briefly; ones a paused run holds, longer.
    const held = (status: "pending" | "claimed") => (status === "pending" ? "hold" : "wait");
    const before = record();
    if (!before || before.status !== "answering") return "void";
    // The time it had comes first: an answer is not kept waiting past it for anything.
    if (Date.now() - (before.claimed_at ?? 0) > HANDLING_LIMIT_MS) return "void";
    const words = unheard(before);
    if (words) return held(words);
    let why: string | undefined;
    try {
      why = await this.mayNotDisclose(before);
    } catch {
      return "wait";
    }
    if (why) return "void";
    // Something may have arrived, or the request ended, while the owner was being asked.
    const after = record();
    if (!after || after.status !== "answering") return "void";
    const since = unheard(after);
    if (since) return held(since);
    const last = await guarded();
    if (last !== "send") return last;
    // And once more, without waiting for anything: its time, its request, the person's words.
    const final = record();
    if (!final || final.status !== "answering" || Date.now() - (final.claimed_at ?? 0) > HANDLING_LIMIT_MS) return "void";
    const now = unheard(final);
    return now ? held(now) : "send";
  }

  /**
   * The requests in a conversation that can still be called off: nothing of theirs has been
   * handed to the channel. With a person named, that person's only (and any kept before it was
   * recorded whose they are): where several people share a conversation, nobody is shown, or
   * can call off, another's.
   */
  /** Whether a request of this conversation still waits, or is being carried on: not called off, ended or run out. */
  isWaiting(sessionId: string, id: string): boolean {
    return this.#s.rows("SELECT 1 FROM continuations WHERE id = ? AND session_id = ? AND status IN ('waiting', 'resuming')", id, sessionId).length > 0;
  }

  cancellable(sessionId: string, person?: string): Continuation[] {
    // One kept before its person was recorded is taken as theirs only in a private conversation, which has one person.
    const legacy = isPrivateSession(this.#s.rows<{ session_key: string }>("SELECT session_key FROM sessions WHERE id = ?", sessionId)[0]?.session_key ?? "") ? 1 : 0;
    return this.#s.rows<Continuation>("SELECT * FROM continuations WHERE session_id = ? AND status IN ('waiting', 'granting', 'resuming', 'answering') AND (? IS NULL OR person = ? OR (? = 1 AND person IS NULL)) ORDER BY created_at", sessionId, person ?? null, person ?? null, legacy).filter(
      (each) => each.status !== "answering" || this.#s.rows("SELECT 1 FROM outbox WHERE idem = ? AND status = 'pending' AND started = 0", `answer:${each.id}`).length > 0,
    );
  }

  /**
   * Whether a request may be called off, or replaced, because the person said so. The model
   * proposes which; this decides whether that can be what they meant, and throws if not.
   *
   * Only in a run that rests on nothing but the person's own messages in their private
   * conversation. If a message of theirs is a reply to something, the request has to be one that
   * thing belongs to: its answer, the invitation it waits on, or the message that asked for it.
   * If more than one request could be meant, none is cancelled and the model asks. The first
   * message the person writes after that question has reached them may pick one of those
   * requests, once: a message that came before the question was delivered is not an answer to
   * it, a reply to something else is judged by what it replies to, and the message that picks
   * one cannot go on to pick another.
   *
   * `by` names the call: a call that already ended the request is let through when replayed.
   */
  /**
   * Whether a request may be replaced by a call made after the run has read text from outside. Only one that waits for
   * the person to authorise (what is to be done in their name, not yet begun: no answer of another's is held back by
   * ending it), and only where their own words single it out (it is their one such request here, or the one their
   * message replies to, and the call names that very one): ending it only narrows what is done in their name, and
   * which one it is was decided by them, not by anything read. No question is put, and nothing else is called off.
   * The same call made again (its answer was not kept) finds it replaced, as calling one off does.
   */
  mayReplaceAfterRead(run: RunRow, requestId: string, by: string): { record: Continuation; choosing?: number } {
    const acting = this.continuationOf(run.id) ? undefined : this.#b.actingFor(run.id);
    if (!acting) throw new Error("a request can only be replaced when the person themselves asks for that");
    const done = this.#s.rows<Continuation>("SELECT * FROM continuations WHERE id = ? AND session_id = ? AND status = 'cancelled' AND why = ? AND (person IS NULL OR person = ?)", requestId, run.session_id, calledOff(by), acting.person)[0];
    if (done) return { record: done };
    const repliedTo = this.basis(run.id).map((each) => (JSON.parse(each.data ?? "{}") as { replies_to?: unknown }).replies_to).filter((each): each is string => typeof each === "string");
    const authorising = (each: Continuation) => {
      try {
        return (JSON.parse(each.events) as { on?: unknown }).on === "authorisation";
      } catch {
        return false;
      }
    };
    const open = this.cancellable(run.session_id, acting.person).filter((each) => each.status === "waiting" && authorising(each));
    const candidates = repliedTo.length === 0 ? open : open.filter((each) => repliedTo.every((subject) => this.#belongsTo(each, subject)));
    if (candidates.length !== 1 || candidates[0].id !== requestId) {
      throw new Error("this run has read text from outside, and what the person said here does not single out that request as the one this takes the place of (it is not their one request waiting here, nor the one they replied to); nothing was done. Do what they asked without taking that request's place, or ask them to call it off themselves");
    }
    return { record: candidates[0] };
  }

  mayCancel(run: RunRow, requestId: string, by: string, ask = ""): { record: Continuation; choosing?: number } {
    const acting = this.continuationOf(run.id) ? undefined : this.#b.actingFor(run.id);
    if (!acting) throw new Error("a request can only be cancelled when the person themselves asks for that, in their own private conversation");
    const done = this.#s.rows<Continuation>("SELECT * FROM continuations WHERE id = ? AND session_id = ? AND status = 'cancelled' AND why = ? AND (person IS NULL OR person = ?)", requestId, run.session_id, calledOff(by), acting.person)[0];
    if (done) return { record: done };
    const events = this.basis(run.id);
    const repliedTo = events.map((each) => (JSON.parse(each.data ?? "{}") as { replies_to?: unknown }).replies_to).filter((each): each is string => typeof each === "string");
    const open = this.cancellable(run.session_id, acting.person);
    const which = askedWhich(run.session_id, acting.person);
    const asked = JSON.parse(this.#s.meta(which) ?? "null") as { ids: string[]; question: string; chose?: number } | null;
    const question = asked ? this.#s.rows<{ status: string; receipt: string | null; sent_at: number | null }>("SELECT status, receipt, sent_at FROM outbox WHERE idem = ?", asked.question)[0] : undefined;
    // A reply to the system's own "which one?" is an answer to it, not a reply to something else.
    const toQuestion = repliedTo.length > 0 && question?.receipt != null && repliedTo.every((subject) => subject === (JSON.parse(question.receipt as string) as Receipt).subject);
    const candidates = repliedTo.length === 0 ? open : toQuestion ? open.filter((each) => asked!.ids.includes(each.id)) : open.filter((each) => repliedTo.every((subject) => this.#belongsTo(each, subject)));
    const describe = (records: Continuation[]) => this.#labels(records).map((label, index) => `${records[index].id}: "${label}"`).join("; ");
    const chosen = candidates.find((each) => each.id === requestId);
    if (!chosen) throw new Error(candidates.length === 0 ? "there is no request that this could be about" : `that is not a request this could be about. It could be about: ${describe(candidates)}`);

    // A message that has already picked one does not get to pick again, by any route.
    if (asked?.chose !== undefined && events.some((each) => each.id === asked.chose)) throw new Error("this message has already been taken as choosing one request; another needs the person to say so again");
    // The answer to "which one?" is the first message here after that very question reached the
    // person, by its own receipt, and it has to stand alone: batched with another message, there
    // is no telling which of them chose.
    const delivered = question?.status === "sent" && question.receipt && question.sent_at != null ? question.sent_at : undefined;
    const first = delivered === undefined ? undefined : this.#s.rows<InboxRow>("SELECT * FROM inbox WHERE kind = 'message' AND received_at >= ? AND session_key = (SELECT session_key FROM sessions WHERE id = ?) AND source = ? AND json_extract(principal, '$.kind') = 'human' AND json_extract(principal, '$.id') = ? ORDER BY id LIMIT 1", delivered, run.session_id, acting.connector, acting.person)[0];
    if (asked && asked.chose === undefined && (repliedTo.length === 0 || toQuestion) && first !== undefined && events.length === 1 && first.id === events[0].id && asked.ids.includes(requestId)) return { record: chosen, choosing: first.id };
    // A reply to that question which is not its one answer (it has been answered, or this is not
    // the first message since) decides nothing, however few requests are still open.
    if (toQuestion && candidates.length === 1) throw new Error("that question has already been answered, or this is not the first message since it was asked, so it does not say which request is meant. Ask the person to say plainly which one");
    if (candidates.length === 1) return { record: chosen };
    // The question is put by this code, like an approval question: it is then known exactly
    // which message asked, about which requests, and when it reached the person. Its opening
    // words are the model's, so that it is in the person's language; the list is their own words.
    const key = `which:${by}`;
    this.#b.enqueueMessage(key, run.session_id, null, this.#choiceText(ask.trim() || this.#b.notice("which", run.session_id), candidates), undefined, undefined, { run: run.id, private: true });
    this.#s.setMeta(which, JSON.stringify({ ids: candidates.map((each) => each.id), question: key }));
    throw new Error(`more than one request could be meant, so none was cancelled. The person has been asked which one, by the system itself; do not ask again. They could mean: ${describe(candidates)}`);
  }

  /**
   * Ends a request the person called off. An answer written and not yet handed over is not sent,
   * and what it said is removed. If this used up the one choice after a question, that is
   * recorded in the same step, not before: an interruption on the way here leaves the choice open.
   */
  cancel(chosen: Continuation, by: string, choosing?: number): void {
    this.#s.transaction(() => {
      this.endRequest(chosen.id, "cancelled", calledOff(by));
      this.#s.sql.exec("UPDATE outbox SET status = 'void', text = '', review = NULL, error = NULL WHERE idem = ? AND status IN ('pending', 'draft') AND started = 0", `answer:${chosen.id}`);
      if (choosing !== undefined) {
        // Under the person who chose: the writer of the message that did, where the request itself was kept before its person was recorded.
        const chooser = this.#s.rows<{ id: string | null }>("SELECT json_extract(principal, '$.id') AS id FROM inbox WHERE id = ?", choosing)[0]?.id;
        const which = askedWhich(chosen.session_id, chosen.person ?? chooser);
        const asked = JSON.parse(this.#s.meta(which) ?? "null") as Record<string, unknown> | null;
        if (asked) this.#s.setMeta(which, JSON.stringify({ ...asked, chose: choosing }));
      }
    });
  }

  /** Whether a message someone replied to belongs to this request: its answer, its way in, or what asked for it. */
  #belongsTo(record: Continuation, subject: string): boolean {
    if (this.#s.rows("SELECT 1 FROM public_auth_cards WHERE request=? AND interaction=? AND receipt=?",record.id,record.interaction,subject).length) return true;
    if (this.#s.rows("SELECT 1 FROM outbox WHERE json_extract(receipt, '$.subject') = ? AND (continuation = ? OR interaction = ? OR idem = ?) LIMIT 1", subject, record.id, record.interaction, told(record)).length > 0) return true;
    // Only the messages the request was tied to by the tool that took it. Where none were named,
    // no message is taken to be about it: a reply then says nothing about which request is meant.
    const ids = (JSON.parse(record.events) as { bound?: number[] }).bound ?? [];
    if (ids.length === 0) return false;
    return this.#s.rows<InboxRow>(`SELECT * FROM inbox WHERE id IN (${ids.map(() => "?").join(",")})`, ...ids).some((each) => subjectsOfEvent(each).includes(subject));
  }

  // ---- what a run read under

  /**
   * Notes something a run has read: which thing, and, where it was read under a condition, that
   * condition, so that what the run goes on to write is tied to it from now on. Nothing of what
   * was read is in the note.
   */
  noteSource(runId: string, source: Source | Guard): void {
    const noted = JSON.parse(this.#s.meta(`sources:${runId}`) ?? "[]") as Source[];
    this.#s.setMeta(`sources:${runId}`, JSON.stringify([...noted, source]));
    this.stampGuards(runId);
  }

  /** The conversation a run belongs to, by its key. */
  sessionKeyOf(_target: string, runId: string | null): string {
    return this.#s.rows<{ session_key: string }>("SELECT s.session_key FROM runs r JOIN sessions s ON s.id = r.session_id WHERE r.id = ?", runId ?? "")[0]?.session_key ?? "";
  }

  /** What this run has read so far, each thing once: its connector, tool, canonical call and identity. */
  readsOf(runId: string): { connector: string; tool: string; args: string; identity: string }[] {
    const noted = JSON.parse(this.#s.meta(`sources:${runId}`) ?? "[]") as Partial<Source>[];
    const whole = noted.filter((each): each is Source => typeof each.tool === "string" && typeof each.args === "string" && typeof each.identity === "string");
    return [...new Map(whole.map((each) => [each.identity, { connector: each.connector, tool: each.tool, args: each.args, identity: each.identity }])).values()];
  }

  /** What this run's reads were made under. */
  guards(runId: string): Guard[] {
    const noted = JSON.parse(this.#s.meta(`sources:${runId}`) ?? "[]") as (Source & { until?: unknown })[];
    // A read noted by an earlier version, to reopen an answer kept for follow-ups (it carried
    // until when that answer was kept), rests on something that is retired: what it read goes no further.
    // (A run that acts by what a timer was given to do in someone's name: everything it says goes out only while that stands.)
    const timer = firingOf(this.basis(runId));
    const delegated = timer && this.#s.meta(`delegated:${runId}`) === "ok" ? delegationOf(this.#s, timer) : undefined;
    // (One that started reading by none of it, only writing (RFC #243): by what it writes by.)
    const writing = this.#s.meta(`delegated_reads:${runId}`) === "0";
    const by: Guard[] = timer && delegated ? [{ connector: BRAIN_GUARD, condition: `${writing ? "delegation_w" : "delegation"}|${timer}|${delegated.created_at}`, generation: 0 }] : [];
    // (And the firing's own acting basis (RFC #257 §24.5): the items it went by, each still as granted.)
    if (timer && delegated) by.push({ connector: BRAIN_GUARD, condition: `basis|firing:${runId}`, generation: 0 });
    // (A run that went by repositories taken as someone's (RFC #236): what it says goes out only while that stands.)
    if (this.#s.meta(`anchors:${runId}`) !== undefined) by.push({ connector: BRAIN_GUARD, condition: `anchors|anchors:${runId}`, generation: 0 });
    const guards: Guard[] = [...by, ...noted.flatMap((each) => (each.condition !== undefined && each.generation !== undefined ? [{ connector: each.connector, condition: each.condition, generation: each.generation, ...(each.until !== undefined ? { retired: true as const } : {}) }] : []))];
    return [...new Map(guards.map((each) => [JSON.stringify(each), each])).values()];
  }

  /** Ties every message this run has written and not yet handed over to what the run read under. */
  stampGuards(runId: string): void {
    const guards = this.guards(runId);
    if (guards.length > 0) this.#s.sql.exec("UPDATE outbox SET guard = ? WHERE run_id = ? AND status IN ('pending', 'draft')", JSON.stringify(guards), runId);
  }

  /** Why what was read under these may go no further, if so: asked of each condition's owner, now. Throws if one cannot be asked. */
  async over(guards: Guard[]): Promise<string | undefined> {
    if (guards.some((each) => each.retired)) return "it rested on an answer kept for follow-ups, which are retired";
    // (Held to a reminder as a whole, with nothing of the items it went by: written before those were kept (RFC #257
    // §24.5). Goes no further, at any attempt.)
    if (guards.some((each) => each.connector === BRAIN_GUARD && each.condition.startsWith("delegation|")) && !guards.some((each) => each.connector === BRAIN_GUARD && each.condition.startsWith("basis|"))) return "it was held only to a reminder as a whole, before what that reminder reads was kept item by item";
    for (const each of guards) {
      // (The Brain's own: what a timer was given to do in someone's name, asked here, of what is kept.)
      if (each.connector === BRAIN_GUARD) {
        // (What was gone by, by repositories taken as someone's (RFC #236): every message it rests on, as taken.)
        // (Work lent a person's own authorisation: every request it rests on, as frozen (RFC #257 §24.4). None kept any
        // more under the key it names: not taken as standing.)
        const lentOn = /^request\|(task_requests:.+)$/.exec(each.condition);
        if (lentOn) {
          const raw = this.#s.meta(lentOn[1]);
          if (raw === undefined) return "what it was lent on, a person's request, is no longer kept";
          const ids = JSON.parse(raw) as string[];
          const held = await requestsHold(this.#s, ids, () => this.#b.settleHolders());
          // (And as they stand on their platform now, asked afresh before what it came to goes out.)
          const now = held === "yes" ? await this.#b.platformStands(ids) : held;
          if (now === "later") throw new Error("whether the request it was lent on still stands could not be found out just now");
          if (now === "unverifiable") return UNVERIFIABLE_REQUEST;
          if (now === "no") return "the request it was lent on was taken back or changed";
          // (An edit found just now is recorded: read again as it stands, with nothing waited on after.)
          if ((await requestsHold(this.#s, ids, async () => undefined)) !== "yes") return "the request it was lent on was taken back or changed";
          continue;
        }
        const kept = /^anchors\|((?:anchors|task_anchors):.+)$/.exec(each.condition);
        if (kept) {
          if (!anchorsStand(this.#s, kept[1], "gone")) return "what it went by, a repository taken as someone's, no longer stands";
          continue;
        }
        // (A reminder's firing's acting basis: every item it went by still as granted; and, where what it shows was read
        // under the chat's link or with the setter's own, the setter still in the chat, the chat the organisation's own.)
        // (Work a reminder handed over on no repository, from before plans were kept: still on none.)
        const free = /^basis\|free:(.+)$/.exec(each.condition);
        if (free) {
          if (this.#s.rows("SELECT 1 FROM task_on WHERE task_id = ?", free[1]).length > 0) return "what it went by was work on a repository, with nothing it is to be held to kept";
          continue;
        }
        const fired = /^basis\|((?:firing|task):.+)$/.exec(each.condition);
        if (fired) {
          // (A task's own plan, named and gone: not standing. A firing's with nothing gone by yet: nothing to hold.)
          if (fired[1].startsWith("task:") && !firingBasisOf(this.#s, fired[1])) return "what it went by, the work's own plan, is no longer kept";
          if (!firingLive(this.#s, fired[1])) return "what it went by, an item of a reminder, no longer stands as it was granted";
          const basis = firingBasisOf(this.#s, fired[1]);
          const d = basis ? delegationOf(this.#s, basis.timer) : undefined;
          if (basis && d && this.#s.scope().kind === "chat" && basis.items.some((item) => item.kind !== "anonymous")) {
            const there = await this.#b.standsFor(d.connector, d.origin, d.person);
            if (there === "unknown") throw new Error("whether whoever set the reminder is still in this chat could not be found out just now");
            if (there !== "yes") return "whoever set the reminder is no longer in this chat, or it is no longer the organisation's own";
          }
          continue;
        }
        const writes = /^delegation_w\|(.+)\|(\d+)$/.exec(each.condition);
        if (writes) {
          if (writesStand(this.#s, writes[1], Number(writes[2])).length === 0) return "what it was done by, in the name of whoever set a reminder, no longer stands";
          continue;
        }
        const named = /^delegation\|(.+)\|(\d+)$/.exec(each.condition);
        if (!named || delegationStands(this.#s, named[1], Number(named[2])) !== "live") return "what it was done by, in the name of whoever set a reminder, no longer stands";
        continue;
      }
      if ((await holds(this.#b.env, each.connector, this.#s.scope(), each.condition, each.generation)).state !== "holds") return "what it was read under no longer holds";
    }
    return undefined;
  }


  /**
   * Everything this scope is waiting on, in one shape, whatever keeps it: requests that wait for
   * a condition, and questions put to people for approval. Read only: approvals are kept where
   * they always were, and this looks at them.
   */
  waits(): { kind: "request" | "approval"; id: string; state: string; shown: boolean; since: number }[] {
    const shown = (idem: string) => this.#s.rows("SELECT 1 FROM outbox WHERE idem = ? AND status = 'sent'", idem).length > 0;
    const requests = this.#s.rows<Continuation & { created_at: number }>("SELECT * FROM continuations ORDER BY created_at DESC LIMIT 20").map((each) => ({
      kind: "request" as const,
      id: each.id,
      state: ({ resuming: "continuing", answering: "answer to be sent", done: "done", failed: "failed", cancelled: "withdrawn", expired: "withdrawn", void: "withdrawn", unverified: "cannot be verified" } as Record<string, string>)[each.status] ?? "waiting",
      shown: shown(`invite:${each.interaction}`) || shown(`invite:${each.interaction}:direct`),
      since: each.created_at,
    }));
    const approvals = this.#s.rows<{ idem: string; closed: string | null; created_at: number; status: string }>("SELECT idem, closed, created_at, status FROM outbox WHERE ask IS NOT NULL ORDER BY id DESC LIMIT 20").map((each) => {
      const settling = this.#s.rows("SELECT 1 FROM unsettled WHERE ask = ?", each.idem).length > 0;
      const ended = each.closed ? ({ approved: "done", refused: "refused", withdrawn: "withdrawn", unknown: "cannot be verified" } as Record<string, string>)[(JSON.parse(each.closed) as Outcome).state] : undefined;
      return { kind: "approval" as const, id: each.idem, state: ended ?? (settling ? "reconciling" : "waiting"), shown: each.status === "sent", since: each.created_at };
    });
    return [...requests, ...approvals];
  }
}

/** Where it is kept that a person was asked which of their requests they mean: one question per person and conversation. */
function askedWhich(sessionId: string, person: string | null | undefined): string {
  return `asked_which:${sessionId}:${person ?? ""}`;
}

/** The name of the message that tells a request's conversation how its way in fared. Both parts are written out as data, so neither can be read as the other whatever it holds. */
function told(waiting: Continuation): string {
  return `invited:${JSON.stringify([waiting.interaction, waiting.id])}`;
}

/** Which request and way in such a message is about, from its name. */
export function toldOf(idem: string): { interaction: string; request: string } | undefined {
  if (!idem.startsWith("invited:")) return undefined;
  try {
    const [interaction, request] = JSON.parse(idem.slice("invited:".length)) as unknown[];
    return typeof interaction === "string" && typeof request === "string" ? { interaction, request } : undefined;
  } catch {
    return undefined;
  }
}
