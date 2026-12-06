/**
 * Tasks: work handed to worker agents, and the approval questions they raise.
 *
 * A task is written before its worker is started, reports back by numbered events, and ends once.
 * When a worker asks for approval, the question is put to people by this code, under a code of
 * its own, and a decision is passed on only if a person's message actually says it (see `answer`).
 * The Brain builds this part on its own database; what it needs from the rest of the Brain, and
 * from the systems outside it, it is handed (TasksHost).
 */
import { ciRepairRollout } from "../connectors/github-ci-config";
import { interpretReply, type CiTask } from "../connectors/github-ci-approval";
import { repositoryNamed } from "../connectors/github-app";
import { reposOf } from "../connectors/github-lend";
import { reviewLayout, notSteered, postCheckedReview, recordReviewItem, reviewBatchKey, reviewItems, reviewRefusalKey, taskReview, type ReviewOutcome } from "./pr-review";
import { reviewExecutorName } from "../connectors/github-review-executor";
import { guidanceEnabled } from "../connectors/github-capabilities";
import { freezeReview, reviewInput, ReviewRefusal, type ReviewBinding, type ReviewInput } from "../connectors/github-review-access";
import { firingLive } from "./reminder-confirm";
import { firingBasisOf, firingItemOf } from "./basis";
import type { ItemChange } from "../connectors/github-scheduled-authority";
import type { ReminderGrant } from "../connectors/types";
import { anchorsStand, delegationOf, delegationStands, keptAnchorsHold, type Mark, usedWell } from "./delegation";
import { type PlatformStanding, UNVERIFIABLE_REQUEST, basisHolds, basisOf, freeze, pinBasis, referThen, requestsHold, requireHeld, resolveBasis, taskRequests } from "./basis";
import { type ApprovalQuestion, type Outcome, type Receipt, type Standing, isWaiting } from "../connectors";
import type { Env } from "../env";
import type { Principal, Target, WorkerEventKind } from "../events";
import type { registry } from "../registry";
import { type QuestionFate, clipResult } from "../workers/result";
import type { Started, Worker } from "../workers";
import { pinnedReview, type Actor, type Handed, type Prepared } from "../workers/types";
import { ATTACHED_GONE, Attached, LEFT_GONE } from "./attached";
import { History } from "./history";
import { noticeFor, type Outbox } from "./outbox";
import { type WorkEnd, workIs } from "./work";
import { structured } from "../model/openai";
import { decidingReply, quotes, readTiedDecision, speaksAgainst } from "./approval";
import { placeOf } from "./reminders";
import { forAskerAlone } from "./requests";
import { saidAt, type Revisions } from "./revisions";
import { DEFAULT_LIMITS, type Limits, limitsFrom } from "../limits";
import { type BrainStore, type InboxRow, type Row, type RunRow, TERMINAL_TASK, type Wakes } from "./store";

// (How many tasks a scope may have under way is the tenant's limit: see ../limits. It is read
// from what the registry last said, kept by the run loop before every call to the model.)
/** How long after a task may have ended at the latest its watchdog says that it has not reported. */
const TASK_WATCHDOG_GRACE_S = 10 * 60;
/** How many times the worker is asked how a set-aside question ended before giving up on knowing. */
const SETTLE_ATTEMPTS = 12;
/** Leave space in the turn for the assistant to report a decision or ask for a direct reply. */
const MAX_WORKER_REPLY_CALLS = 4;
/** How often a task whose start was not answered is asked about before it is given up as lost: about a quarter of an hour in all. */
const CONFIRM_ATTEMPTS = 6;
/** How long after a start that was not answered the worker is first asked whether it has the task. */
const CONFIRM_FIRST_MS = 15_000;

/** How long one call to a worker is waited for when a start is being found out about. */
const CONFIRM_CALL_MS = 10_000;
/**
 * How long the hand-over waits for the worker to answer a start, both tries together. A start
 * answers once the sandbox is up and the repository cloned, which the sandbox itself gives five
 * minutes; past this the call is not waited for any more and the task is found out about.
 */
export const START_WAIT_MS = 6 * 60_000;
/** How long after a task was first written its worker may still take it for the first time. */
export const ACCEPT_WITHIN_MS = 15 * 60_000;

/** How many pieces of work may wait in a conversation behind others that have not ended. */
const MAX_QUEUED = 5;
/** How soon a waiting piece is looked at again when there was no place for it, or its start was not answered. */
const QUEUED_AGAIN_MS = 15_000;
/** How long after the latest moment the one before it could still be running a waiting piece gives up. */
const QUEUED_PAST_MS = 5 * 60_000;
/** How long a waiting piece whose turn has come goes on asking for a place. */
const QUEUED_PLACE_MS = 60 * 60_000;
/** How long one pass of bringing waiting pieces on may take in all: the Brain's conversations wait behind it. */
const ADVANCE_BUDGET_MS = 8_000;
/** What is said of a piece of work that waits for another to end. */
const queuedNote = (after: string) => `This waits for ${after} to end. It starts by itself, from what that one leaves, when that has ended well; if that does not end well it is not started, and you are told. Tell the person it comes after that piece; do not hand it over again.`;

/** A call that is given up, as unanswered, once it has taken that long. What it answers later is not used. */
function within<T>(call: Promise<T>, ms = CONFIRM_CALL_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([call, new Promise<never>((_resolve, reject) => (timer = setTimeout(() => reject(new Error("not answered in time")), ms)))]).finally(() => clearTimeout(timer));
}

/** Why a task whose worker could never be asked is ended. */
const NOT_KNOWN = "its worker could not be reached after the start was requested: it is not known whether it began, or what became of it";

/** Said of work an answer about which was lost: fixed words, and nothing of the answer or of why beyond that. */
const ANSWER_LOST_NOTE = "an answer about this work was written and could not be delivered: the message it was a reply to is no longer there. It was sent nowhere else. What the work came to is as given here";
/** What is said of a task whose start was not answered, wherever its standing is told. */
export const UNCONFIRMED_NOTE = "It is not known yet whether this began: the worker did not answer when it was started. It is being checked, and you will be told how it ends. Do not hand the same work over again; if the person asks, tell them it may or may not have started.";

/** What tasks need from the Brain they are part of, and from the systems outside it. */
const WITHDRAWN_BEFORE_START = "the message this work was asked in was taken back or changed since, so it was not started";

export interface TasksHost {
  readonly env: Env;
  /** Settles with the registry which messages this conversation holds, as far as it can now (see basisHolds). */
  settleHolders(): Promise<void>;
  /** Whether the messages requests that waited rest on stand on their platform now (see BrainAgent). */
  platformStands(ids: string[], cacheMs?: number): Promise<PlatformStanding>;
  /** Where something can be shown to one person alone, as their connector's channel says (see forAskerAlone). */
  aside(connector: string, origin: Record<string, string>, person: string, from: Target): Target | undefined;
  direct(connector: string, origin: Record<string, string>, person: string): Target | undefined;
  /** The worker listed under a name in this deployment, if it is: only such a one is given something new. */
  workerNamed(name: string): Worker | undefined;
  /** The worker a task was written for, listed or not: what was taken is carried through and can be stopped. */
  workerOf(name: string): Worker;
  /** Every worker this deployment offers for new work. */
  workers(): Worker[];
  /** The worker the tool from before there were several was for, if the deployment says which and still offers it. */
  firstWorker(): Worker | undefined;
  pauseItem(run: Pick<RunRow, "id" | "session_id">, timer: string, change: ItemChange): Promise<string>;
  /** A lapsed setter grant is announced once where the timer was set. */
  lapsed(sessionKey: string, timer: string): void;
  /** That work a timer handed over before what it reads was kept item by item no longer stands: said once where it was set (in fixed words: set it again). */
  unbound(sessionKey: string, timer: string): void;
  /** Where the tenant's places for tasks and its usage are kept. */
  registry(): Pick<ReturnType<typeof registry>, "acquireTaskSlot" | "releaseTaskSlot" | "recordUsage">;
  /** The people whose word counts in this run. */
  deciders(runId: string): Principal[];
  /** Who asked, whom they named and where, of the messages a run rests on (see Reminders): none where the run is not one person's alone. */
  askedIn(runId: string): { by: string; named: { id: string; name: string }[]; place: string } | undefined;
  /** Whether this person's word counts here. */
  isDecider(principal: Principal, source: string): boolean;
  /** Whether this source can say what one of its messages says now. */
  canRevisit(source: string): boolean;
  /**
   * Whether whoever wrote a message may write to a repository, as the service that keeps it says
   * now (see Connector.writes). Nothing where no connector has such a word to say of messages
   * from that source.
   */
  writes(event: InboxRow, principal: Principal, repo: string): Promise<"yes" | "no" | "unconnected" | "unknown"> | undefined;
  /** Whether that can be asked at all of messages from a source. */
  saysWhoWrites(source: string): boolean;
  /** Whether whoever wrote a message, known as a person only by something they connected themselves, is still that person in the same way (see Connector.stillIs). */
  stillIs(event: InboxRow, principal: Principal): Promise<boolean | "unknown">;
  /** What a revisable message says at its source now. Throws if the source cannot be asked. */
  standingOf(source: string, subject: string): Promise<Standing | undefined>;
  /** Keeps a message to deliver: see Outbox.enqueue. */
  enqueue: Outbox["enqueue"];
  /** Marks a delivered question as closed where it is shown. */
  amend(target: Target, receipt: Receipt, ask: ApprovalQuestion, outcome: Outcome): Promise<void>;
  /** Why what was said under these conditions may be said no longer, if so (see Requests.over). Throws where one cannot be asked. */
  over(guards: { connector: string; condition: string; generation: number }[]): Promise<string | undefined>;
  /** Lets something finish after the current invocation has answered. */
  waitUntil(promise: Promise<unknown>): void;
  wakeBy(at: number): Promise<void>;
  /** Counts tokens against this scope's daily budget, at once: the same count the Brain's own calls go to. */
  spend(tokens: number): void;
  charged<T>(call: () => Promise<{ value: T; tokens: number }>): Promise<T | "spent">;
}

/** For how long finished work of a worker that can go on from it is listed as such: a little under the day its worker keeps what it left. */
const GOES_ON_FOR_MS = 23 * 60 * 60_000;
/** How many pieces of finished work are listed that way: the latest. */
const MAX_FINISHED_LISTED = 5;

/** What a task's last status is, as a piece of work. */
export const taskEnd = (status: string): WorkEnd => ({ succeeded: "done", failed: "failed", cancelled: "cancelled" } as Record<string, WorkEnd>)[status] ?? "unknown";

/** Said where no task may be had in a place at all: there is none to wait for. */
const NONE_HERE = "tasks cannot be handed to a worker here at present: the limit set for this place is none. Tell the person so; waiting or trying again will not change it";

/**
 * What a worker's host counted of the work's reads, with each search named by a number in place
 * of what was searched for (the host keys them by the query itself): how many, how each fared and
 * which pages were read is all that is held against, and all that is kept.
 */
function countsOnly(reads: Record<string, unknown>): Record<string, unknown> {
  const search = reads.search;
  if (!search || typeof search !== "object") return reads;
  const each = (search as { each?: unknown }).each;
  if (!each || typeof each !== "object") return reads;
  return { ...reads, search: { ...(search as object), each: Object.fromEntries(Object.values(each as object).map((group, index) => [`s${index + 1}`, group])) } };
}

/** Why a push is refused that could be put before nobody alone: said to the work, and, in words, where it was asked. */
const NOT_SHOWN_REASON = "this push cannot be shown to the person who asked, for them alone, here or directly; it is not pushed";
const NOT_SHOWN_PUSH = "A push of this work could not be shown to the person who asked for them alone to approve (here, or directly), so it was not pushed.";

/** Of what a call gave, the options that are this worker's own. */
/** The verified origin a target was reached through, as far as the target says it: the app it is of. */
const originOf = (target: Target): Record<string, string> => (typeof target.address.app_id === "string" ? { app_id: target.address.app_id } : {});

const own = (worker: Worker, options: Record<string, unknown>): Record<string, unknown> => Object.fromEntries(Object.entries(options).filter(([key]) => key in (worker.options ?? {})));

export class Tasks implements Wakes {
  readonly #s: BrainStore;
  readonly #r: Revisions;
  readonly #b: TasksHost;
  /** Messages of the conversation attached to work: see Attached. */
  readonly #a: Attached;

  constructor(store: BrainStore, revisions: Revisions, host: TasksHost) {
    this.#s = store;
    this.#r = revisions;
    this.#b = host;
    // What may be attached is what may be read back, by the one judgement of that (see History.named).
    this.#a = new Attached(store, new History(store, { stillStands: (event) => revisions.stillStands(event) }));
  }

  /**
   * Whether everything attached to a task, and to the work it goes on from, still stands as it was
   * attached: asked by its worker before it brings back anything it kept of the task (see Work.material).
   */
  materialAvailable(taskId: string): boolean {
    return this.#a.mayStart(taskId);
  }

  materialStands(taskId: string): "holds" | "gone" {
    return this.#a.stands(taskId) ? "holds" : "gone";
  }

  /**
   * What a worker is given with a task, of what is attached, as it is asked to start it: read
   * from the record at that moment, and noted as given from then on (the worker may have it,
   * whatever is heard back). Undefined where what is attached no longer stands: it is then not asked.
   */
  #material(taskId: string): { material?: { text?: string } } | undefined {
    const given = this.#a.given(taskId);
    if ("gone" in given) return undefined;
    if (!given.carries) return {};
    this.#a.sent(taskId);
    return { material: given.text !== undefined ? { text: given.text } : {} };
  }

  /** Why a task whose attached messages no longer stand is not started: by whether they are its own, or in what it goes on from. */
  #materialGone(taskId: string): string {
    return this.#a.ownStand(taskId) ? LEFT_GONE : ATTACHED_GONE;
  }

  /**
   * How far a task may go, as kept with it. One from before that was kept goes by what held for
   * every task then (the defaults): its place with the tenant was taken for that long, whatever
   * the limits have become since.
   */
  #boundsOf(task: Row): { lifetime_ms: number; model_calls: number } {
    let kept: { lifetime_ms?: unknown; model_calls?: unknown } = {};
    try {
      kept = JSON.parse(this.#s.rows<{ bounds: string }>("SELECT bounds FROM task_bounds WHERE task_id = ?", task.id)[0]?.bounds ?? "{}") ?? {};
    } catch {
      kept = {};
    }
    const whole = (figure: unknown, otherwise: number) => (typeof figure === "number" && Number.isInteger(figure) && figure > 0 ? figure : otherwise);
    return { lifetime_ms: whole(kept.lifetime_ms, DEFAULT_LIMITS.task_minutes * 60_000), model_calls: whole(kept.model_calls, DEFAULT_LIMITS.task_model_calls) };
  }

  /** The tenant's limits as the registry last gave them to this scope; the defaults before it ever did. */
  #limits(): Limits {
    try {
      return limitsFrom(JSON.parse(this.#s.meta("limits") ?? "null"));
    } catch {
      return limitsFrom(null);
    }
  }

  /** When the earliest set-aside question, or task whose start was not answered, is to be asked about again. */
  nextWakeAt(_now: number): number | null {
    const pending = this.#s.rows<{next_at:number|null}>("SELECT MIN(next_at) AS next_at FROM (SELECT next_at FROM task_refusals UNION ALL SELECT next_at FROM unsettled UNION ALL SELECT next_at FROM unconfirmed UNION ALL SELECT next_at FROM task_queued UNION ALL SELECT next_at FROM task_releases)")[0]?.next_at;
    const review = this.#s.rows<{at:number|null}>("SELECT MIN(next_at) AS at FROM review_setup_waits")[0]?.at;
    return pending == null ? review ?? null : review == null ? pending : Math.min(pending,review);
  }

  /**
   * Work that ended well in this conversation in the last day, asked for by the one person this
   * run is for, of a worker that can go on from it: the latest few, oldest first. It is theirs
   * alone to go on from, so it is listed for nobody else.
   */
  leftToGoOnFrom(runId: string, sessionKey: string): { id: string; worker: string; title: string }[] {
    const people = [...new Set(this.#b.deciders(runId).map((p) => p.id))];
    // Only of workers that go on, chosen before the latest few are taken: other workers' finished work does not crowd these out.
    const names = this.#b.workers().filter((worker) => worker.goes_on === true).map((worker) => worker.name);
    if (people.length !== 1 || names.length === 0) return [];
    return this.#s
      .rows<{ id: string; worker: string; title: string }>(`SELECT id, worker, title FROM tasks WHERE status = 'succeeded' AND session_key = ? AND requested_by = ? AND updated_at > ? AND worker IN (${names.map(() => "?").join(", ")}) ORDER BY updated_at DESC LIMIT ?`, sessionKey, people[0], Date.now() - GOES_ON_FOR_MS, ...names, MAX_FINISHED_LISTED)
      .reverse();
  }

  /**
   * The earlier piece of work a new one is to go on from, if it may: this conversation's, this
   * worker's, the one asker's own, and not one that ended badly. Throws, in words for the model,
   * where it may not. Looked at before a worker is asked anything about the new work (nothing of
   * an earlier piece that is not the asker's is said to it), and again as the task is written.
   */
  /**
   * What was kept of a piece of work as it was handed over, and what it was bound to: from the Brain's own record, so the
   * same whether or not it has started (see Handed). Work from before this was kept gives nothing of the first.
   */
  #handed(from: string): Handed {
    const kept = this.#s.rows<{ handed: string }>("SELECT handed FROM task_handed WHERE task_id = ?", from)[0];
    const lend = this.#s.rows<{ record: string }>("SELECT record FROM task_lends WHERE task_id = ?", from)[0];
    return { ...(kept ? { handed: JSON.parse(kept.handed) as unknown } : {}), ...(lend ? { lend: JSON.parse(lend.record) as unknown } : {}) };
  }

  /**
   * The worker's own look at a hand-over that was kept waiting, as it would look at it if it were made now: with what was
   * kept of the call, for the one person it was kept for, on the messages it was made in. Nothing is written or started:
   * this says only what making it again would come to (see Requests.resume). Undefined where there is nothing to ask
   * (no such worker any more, or one that does not look).
   */
  async prepareAgain(sessionKey: string, call: { key: string; args: Record<string, unknown> }, actor: Actor): Promise<Prepared | Error | undefined> {
    const offered = this.#b.workerNamed(String(call.args.worker ?? ""));
    if (!offered?.start || !offered.prepareStart) return undefined;
    const from = typeof call.args.continue_from === "string" ? call.args.continue_from : null;
    // (A look that may consult a person's own authorisation: only while the request stands as frozen, and what a
    // request kept from before went by still stands as taken (RFC #257 §24.4). Otherwise no look.)
    // (Asked as things are recorded here, settling nothing: a look changes nothing, its own checks included. Anything
    // short of standing and confirmed held, of the request, of what it carries from before, and of the requests of the
    // work it goes on from: no look now, and it is looked at again later.)
    const nothing = async () => undefined;
    if ((await basisHolds(this.#s, call.key, nothing).catch(() => "later" as const)) !== "yes") return undefined;
    if ((await keptAnchorsHold(this.#s, (actor.anchors ?? []) as { marks?: Mark[] }[], nothing).catch(() => "later" as const)) !== "yes") return undefined;
    const inherited = from !== null ? taskRequests(this.#s, from) : undefined;
    if (inherited !== undefined && (await requestsHold(this.#s, inherited, nothing).catch(() => "later" as const)) !== "yes") return undefined;
    try {
      const mine = own(offered, call.args);
      offered.accepts?.(mine, this.#s.scope());
      return await offered.prepareStart(this.#b.env, { scope: this.#s.scope(), sessionKey, by: actor.person, options: mine, continueFrom: from, ...(from !== null ? { earlier: this.#handed(from) } : {}), actor, call: call.key, look: true });
    } catch (err) {
      return err instanceof Error ? err : new Error(String(err));
    }
  }

  #goesOnFrom(run: RunRow, sessionKey: string, offered: Worker | undefined, name: string | null, from: string, people: string[]): Row {
    const earlier = this.#s.rows<Row>("SELECT worker, session_key, status, requested_by FROM tasks WHERE id = ?", from)[0];
    // Whose it was: the one person who asked for it, and it is theirs alone to go on from. Being in the same conversation is not enough.
    // (Whose call this is, as dispatch has it: the run's own people, or, made again after a wait, the one it was kept for.)
    const asker = people.length === 1 ? people[0] : null;
    if (!offered?.goes_on) throw new Error(`the worker "${offered?.name ?? name}" cannot go on with an earlier piece of work; hand this over as something new, and say in the brief what it follows`);
    // (Work nobody in particular asked for, or a run that is not one person's, has nobody whose it is: it is not gone on from.)
    // Said as what it is where this run is not one person's own (it was started by a worker's report, say, or several people spoke):
    // the work may well be there, and theirs; it is this run that cannot ask for it.
    if (asker === null && earlier && earlier.session_key === sessionKey) throw new Error("going on from earlier work can only be asked for in answer to the one person whose work it was, and this step was not started by a message of theirs alone; nothing was started. Tell them how things stand; it is gone on from when they ask again");
    if (!earlier || asker === null || earlier.session_key !== sessionKey || earlier.worker !== offered.name || earlier.requested_by !== asker) throw new Error(`there is no piece of work ${JSON.stringify(from)} of this worker's to go on with here; nothing was started`);
    if (TERMINAL_TASK.has(String(earlier.status)) && earlier.status !== "succeeded") throw new Error("that piece of work did not end well, so there is nothing of it to go on from; hand this over as something new");
    return earlier;
  }

  /**
   * Under what a piece of work's words may be read and said, as its worker says (see Worker.guard).
   * Nothing for work that needs no such thing. Throws where the worker cannot say just now.
   */
  async guardOf(taskId: string): Promise<{ connector: string; condition: string } | undefined> {
    return (await this.guardsOf(taskId))[0];
  }

  /**
   * Everything a piece of work's words may be read and said only under: its worker's (see guardOf), and, for work handed
   * over by what a timer was given to do in someone's name, that delegation (a guard the Brain answers itself: see
   * Requests.over). Held to all of them, as the words are read and each time they go out.
   */
  /**
   * Work on a repository a timer handed over before its plan was kept with it (RFC #257 §24.5): no item, source or
   * number to hold it to, so it does not stand, anywhere (its start, what is lent it, its result, what is said of it).
   * Said once where the timer was set. Work a timer handed over on no repository is not this.
   */
  #unbound(taskId: string): boolean {
    if (this.#s.meta(`task_basis:${taskId}`) !== undefined) return false;
    const by = this.#s.rows<{ timer_id: string }>("SELECT timer_id FROM task_delegation WHERE task_id = ?", taskId)[0];
    if (!by || this.#s.rows("SELECT 1 FROM task_on WHERE task_id = ?", taskId).length === 0) return false;
    const key = this.#s.rows<{ session_key: string }>("SELECT session_key FROM tasks WHERE id = ?", taskId)[0]?.session_key;
    if (key) this.#b.unbound(key, by.timer_id);
    return true;
  }

  async guardsOf(taskId: string): Promise<{ connector: string; condition: string }[]> {
    const by = this.#s.rows<{ timer_id: string; made: number }>("SELECT timer_id, made FROM task_delegation WHERE task_id = ?", taskId)[0];
    const delegated = by ? [{ connector: "brain", condition: `delegation|${by.timer_id}|${by.made}` }] : [];
    const basis = this.#s.meta(`task_basis:${taskId}`);
    if (basis) delegated.push({ connector: "brain", condition: `basis|${basis}` });
    // (Repository work from before plans were kept: held to a plan that is not there, so nothing of it goes out.)
    else if (this.#unbound(taskId)) delegated.push({ connector: "brain", condition: `basis|task:${taskId}` });
    // (Work on no repository from before plans were kept: nothing of a repository to hold it to; it goes by the
    // reminder as a whole, as it always did, and is said so in what it is held to.)
    else if (by) delegated.push({ connector: "brain", condition: `basis|free:${taskId}` });
    // (And what it goes by, by repositories taken as the person's (RFC #236): a guard the Brain answers itself too.)
    const anchored = this.#s.meta(`task_anchors:${taskId}`) !== undefined ? [{ connector: "brain", condition: `anchors|task_anchors:${taskId}` }] : [];
    // (And, lent a person's own authorisation, the requests it rests on, by their ids (RFC #257 §24.4).)
    if (taskRequests(this.#s, taskId) !== undefined) anchored.push({ connector: "brain", condition: `request|task_requests:${taskId}` });
    const own = await this.#workerGuard(taskId);
    return [...(own ? [own] : []), ...delegated, ...anchored];
  }

  async #workerGuard(taskId: string): Promise<{ connector: string; condition: string } | undefined> {
    const name = this.#s.rows<{ worker: string }>("SELECT worker FROM tasks WHERE id = ?", taskId)[0]?.worker;
    if (name === undefined) return undefined;
    let worker: Worker;
    try {
      worker = this.#b.workerOf(name);
    } catch {
      return undefined;
    }
    return worker.guard?.(this.#b.env, this.#lendOf(taskId).lend, { id: taskId });
  }

  /** Whether what a piece of work was allowed under stands now, as its worker says. Throws where that cannot be found out, or the worker is not known. */
  async stands(taskId: string): Promise<"holds" | "gone"> {
    // (And the delegation it was handed over by, where it was; and the requests it was lent a person's own on.)
    const live = await this.liveNow(taskId);
    if (live === "later") throw new Error("whether the request this work was lent on still stands could not be found out just now");
    if (live === "no") return "gone";
    const worker = this.#b.workerOf(String(this.#s.rows<{ worker: string }>("SELECT worker FROM tasks WHERE id = ?", taskId)[0]?.worker ?? ""));
    return worker.holds ? worker.holds(this.#b.env, this.#lendOf(taskId).lend, { id: taskId }) : "holds";
  }

  /**
   * Why a worker did not start a piece of work, as it is said in the conversation: the worker's own
   * words, but for work that was bound to something, whose worker may say in them something of
   * what the work is on (what came back from where it reads, say). Of such work only that it did
   * not start is said; the worker's words stay with the work.
   */
  #whyNot(taskId: string, error: unknown): string {
    return this.#lendOf(taskId).lend === undefined ? String(error) : "it could not be started (how it stands, and why, is read with work_status)";
  }

  /** What a task's worker bound it to before it was written, as kept with it: handed back each time the task is started. */
  /** Pins with the request every number a preparation found or would lend by; false where one now means another repository. */
  #pinPrepared(callId: string, prepared: unknown): boolean {
    const found: [string, number][] = [];
    const pins = (prepared as { pins?: unknown } | null)?.pins;
    if (pins && typeof pins === "object") for (const [repo, id] of Object.entries(pins as Record<string, unknown>)) if (typeof id === "number") found.push([repo, id]);
    const record = (prepared as { record?: { repo?: unknown; repo_id?: unknown; others?: { repo?: unknown; repo_id?: unknown }[] } } | null)?.record;
    if (record && typeof record.repo === "string" && typeof record.repo_id === "number") found.push([record.repo, record.repo_id]);
    for (const each of record?.others ?? []) if (typeof each.repo === "string" && typeof each.repo_id === "number") found.push([each.repo, each.repo_id]);
    return found.every(([repo, id]) => pinBasis(this.#s, callId, repo, id) === "ok");
  }

  // A worker can discover a change after preparation. A later confirmation or replacement
  // of this item must not be undone by a response to its old start.
  async #pauseChangedItem(taskId: string, change: ItemChange): Promise<string | undefined> {
    const basisId = this.#s.meta(`task_basis:${taskId}`);
    if (!basisId) return;
    const plan = firingBasisOf(this.#s, basisId);
    const frozen = plan?.items.find((each) => each.repo === change.repo && !each.disclosure);
    if (!plan || !frozen || delegationStands(this.#s, plan.timer, plan.made) !== "live") return;
    const grant = delegationOf(this.#s, plan.timer)?.grants?.find((each) => each.repo === change.repo);
    if (!grant) return;
    const current = firingItemOf(grant);
    if (current.repo_id !== frozen.repo_id || current.kind !== frozen.kind || current.under !== frozen.under || current.account !== frozen.account) return;
    const confirmation = current.confirmed_by;
    if (confirmation?.subject !== frozen.confirmed_by?.subject || confirmation?.revision !== frozen.confirmed_by?.revision || confirmation?.holder !== frozen.confirmed_by?.holder) return;
    const run = this.#s.rows<Pick<RunRow, "id" | "session_id">>(
      "SELECT t.run_id AS id, s.id AS session_id FROM task_run t JOIN tasks w ON w.id = t.task_id JOIN sessions s ON s.session_key = w.session_key WHERE t.task_id = ?", taskId
    )[0];
    if (run) return this.#b.pauseItem(run, plan.timer, change);
  }

  #lendOf(taskId: string): { ci?: CiTask; review?: ReviewInput; lend?: unknown; delegation?: { names: string[]; live: boolean; items?: { repo: string; repo_id: number; kind: "anonymous" | "chat-bound" | "personal"; under?: string }[] } } {
    const kept = this.#s.rows<{ record: string }>("SELECT record FROM task_lends WHERE task_id = ?", taskId)[0]?.record;
    // (Handed over by what a timer was given to do: the bounds of that, and whether it still stands, as of this start.)
    const by = this.#s.rows<{ timer_id: string; made: number }>("SELECT timer_id, made FROM task_delegation WHERE task_id = ?", taskId)[0];
    const d = by ? delegationOf(this.#s, by.timer_id) : undefined;
    // (Its names: the repositories of its own plan, where it has one, never the reminder's list or a union worked out
    // again; and it stands only while that plan does. One with a plan named and its record gone: not standing.)
    const basis = this.#s.meta(`task_basis:${taskId}`);
    const plan = basis ? firingBasisOf(this.#s, basis) : undefined;
    // (What it is to be run on: the plan's own items, not those kept with it for what may be said of it alone.)
    const runs = plan?.items.filter((each) => !each.disclosure);
    const unbound = this.#unbound(taskId);
    const delegation = by ? { names: runs ? runs.map((each) => each.repo) : basis || unbound ? [] : d?.repos ?? [], ...(runs ? { items: runs.map((each) => ({ repo: each.repo, repo_id: each.repo_id, kind: each.kind, ...(each.under !== undefined ? { under: each.under } : {}) })) } : {}), live: !unbound && delegationStands(this.#s, by.timer_id, by.made) === "live" && (basis === undefined || (plan !== undefined && firingLive(this.#s, basis))) } : undefined;
    const review = this.#s.meta(`pr_review:${taskId}`);
    const ci=this.#s.meta("ci_task:"+taskId);
    return { ...(ci?{ci:JSON.parse(ci) as CiTask}:{}), ...(review ? { review: reviewInput(JSON.parse(review) as ReviewBinding) } : {}), ...(kept === undefined ? {} : { lend: JSON.parse(kept) as unknown }), ...(delegation ? { delegation } : {}) };
  }

  /**
   * Whether the delegation work was handed over by (see delegation.ts) still stands: true for work that goes by none.
   * Asked by what was lent under a delegation it names (`expected`): only that very one, and nothing where the work goes
   * by none, or by another.
   */
  /**
   * Whether work may go on being lent what it was lent, now: the delegation it was handed over by (delegationLive), and,
   * lent a person's own authorisation, every request it rests on, as it was frozen (RFC #257 §24.4). "later": not known
   * just now (nothing is lent meanwhile).
   */
  /**
   * That a worker is being asked to start a piece of work: kept before the asking goes out, whatever is attached, so that
   * an answer lost on the way is never taken for "never asked" (it is found out about instead, with its place kept).
   */
  #startSent(taskId: string): void {
    this.#s.sql.exec("INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)", `start_sent:${taskId}`, String(Date.now()));
  }

  /** Whether a worker may have been asked to start it: by this record, or by what was attached being given. */
  #asked(taskId: string): boolean {
    return this.#s.meta(`start_sent:${taskId}`) !== undefined || this.#a.wasSent(taskId);
  }

  /**
   * The one check of the requests work lent a person's own rests on (RFC #257 §24.4): liveNow, and then each request's
   * messages as they stand on their platform now. At a start, as its result comes in and before it goes out, asked
   * afresh; where what was lent is used, a short-lived answer will do (`cacheMs`). "later": withhold.
   */
  async requestsHoldNow(taskId: string, options: { expected?: { timer: string; made: number }; cacheMs?: number } = {}): Promise<PlatformStanding> {
    const live = await this.liveNow(taskId, options.expected);
    if (live !== "yes") return live;
    const requests = taskRequests(this.#s, taskId);
    if (requests === undefined) return "yes";
    const platform = await this.#b.platformStands(requests, options.cacheMs).catch(() => "later" as const);
    if (platform !== "yes") return platform;
    // (An edit found just now is recorded: read again as it stands.)
    return this.liveNow(taskId, options.expected);
  }

  /** liveNow, for a start: only work lent a person's own is asked (any other: "yes"); not to be had: "later". */
  async #liveForStart(taskId: string, worker?: Worker): Promise<PlatformStanding> {
    // An already-written start may be retried after its adapter lost a capability.
    if (worker && !pinnedReview(worker) && taskReview(this.#s, taskId)) return "unverifiable";
    if (taskRequests(this.#s, taskId) === undefined) return "yes";
    return this.requestsHoldNow(taskId).catch(() => "later" as const);
  }

  async liveNow(taskId: string, expected?: { timer: string; made: number }): Promise<"yes" | "no" | "later"> {
    if (!this.delegationLive(taskId, expected)) return "no";
    const requests = taskRequests(this.#s, taskId);
    return requests === undefined ? "yes" : requestsHold(this.#s, requests, () => this.#b.settleHolders());
  }

  delegationLive(taskId: string, expected?: { timer: string; made: number }): boolean {
    const by = this.#s.rows<{ timer_id: string; made: number }>("SELECT timer_id, made FROM task_delegation WHERE task_id = ?", taskId)[0];
    if (expected && (!by || by.timer_id !== expected.timer || by.made !== expected.made)) return false;
    // (And what it goes by, by repositories taken as the person's (RFC #236): every message that rests on, as taken.)
    if (!anchorsStand(this.#s, `task_anchors:${taskId}`)) return false;
    // (And the firing's acting basis it goes by: every item still as granted.)
    const basis = this.#s.meta(`task_basis:${taskId}`);
    if (basis !== undefined && (!firingBasisOf(this.#s, basis) || !firingLive(this.#s, basis))) return false;
    if (basis === undefined && this.#unbound(taskId)) return false;
    return !by || delegationStands(this.#s, by.timer_id, by.made) === "live";
  }

  /**
   * Hands a piece of work to a worker the Brain starts, and says how it then stands. `name` is
   * the worker it is for; null where the call does not say (a tool call from before there was
   * more than one): then the worker the deployment names for that tool (`firstWorker`), while it is offered. `options`
   * are that worker's own, and it is the worker that says whether they will do.
   * `attach`: messages of this conversation, by their refs, whose words the worker is to be given
   * beside the brief (see Attached). They are looked at for something new only: work already
   * written is given what was kept with it then, however the call is made again.
   */
  async dispatch(run: RunRow, sessionKey: string, callId: string, name: string | null, title: string, brief: string, options: Record<string, unknown>, from: string | null = null, then?: { tools: string[]; events: { said: number[]; recent: number[]; anchors?: { repo: string; ref: number; marks: { subject: string; revision: number; holder: string }[] }[] } }, actor?: Actor, asker?: string, stillWaited?: () => Promise<boolean | "later" | "no" | "none">, attach: string[] = []): Promise<unknown> {
    const scope = this.#s.scope();
    // Whose call this is: the people whose word counts in the run it is made in; or, where the run
    // is one that makes a kept hand-over again for a person (see Prepared's "waiting"), that person,
    // as whoever makes it again established from what they wrote.
    // (By what a timer was given to do in someone's name: that person, as the delegation has it; see delegation.ts.)
    const asked = () => (asker !== undefined ? [asker] : actor?.delegated ? [actor.person] : [...new Set(this.#b.deciders(run.id).map((p) => p.id))]);

    // The row is written before anything is started. A retry of this tool call finds it by op_id
    // and continues with the same task id, so a lost response can never start a second task.
    let task = this.#s.rows<Row>("SELECT * FROM tasks WHERE op_id = ?", callId)[0];
    // The same call made again: an earlier attempt at it may have got as far as starting the worker.
    const replayed = task !== undefined;
    // One that was written and has got past being started is told as it stands, before anything else is
    // looked at: also where its worker has since been taken out of the deployment altogether.
    // (A call is the call it was only in the conversation it was made in: looked at before anything is told or taken.)
    if (task && task.session_key !== sessionKey) throw new Error("this call was first made in another conversation; nothing further was started");
    // One that goes on from earlier work is, besides, only the call of the one person it was made for.
    // And what it goes on from is what was written with it when that was found to be allowed: a call that says otherwise is not this call.
    const wrote = task ? (this.#s.rows<{ from_id: string }>("SELECT from_id FROM task_follows WHERE task_id = ?", task.id)[0]?.from_id ?? null) : null;
    if (task && from !== wrote) throw new Error("this call was first made for something else; nothing further was started");
    // (So with one that was bound to something for the one who asked: how it stands is theirs to be told, and nobody else's.)
    // (One bound to something of the conversation's is not anyone's in particular.)
    if (task && (wrote !== null || this.#s.rows("SELECT 1 FROM task_lends WHERE task_id = ? AND task_id NOT IN (SELECT task_id FROM task_lends_shared)", task.id).length > 0)) {
      const people = asked();
      if (people.length !== 1 || people[0] !== task.requested_by) throw new Error("this call was first made for someone else; nothing further was started");
    }
    if (task && task.status !== "dispatching") return this.#told(task);
    // One that was put after another piece is started by settle and by nothing else: the call that made it, made again, is told how it stands.
    if (task && this.#s.rows("SELECT 1 FROM task_queued WHERE task_id = ?", task.id).length > 0) return this.#told(task);
    // What is asked of it is the worker's to look at, before anything is written or started. A call
    // that names no worker is the tool from before there were several: it goes to the worker the
    // deployment says that tool was for, if it still offers that one, and to no other.
    const offered = task ? undefined : name !== null ? this.#b.workerNamed(name) : this.#b.firstWorker();
    // Messages to be attached are looked at before anyone is asked anything, so that what cannot be
    // attached is said at once: only a worker that gives its agent such words apart from the brief
    // takes any, and every one named has to be attachable here now. (Looked at again as the task is written.)
    if (!task && options.review_pr != null && !pinnedReview(offered)) throw new ReviewRefusal("这个执行器无法提供可核验的只读审阅。");
    if (!task && pinnedReview(offered)) {
      if (options.review_pr == null) {
        const repos = reposOf(options);
        const refused = reviewItems(this.#s, run.id).find(item => item.reason && (!item.repo || !repos.length || repos.includes(item.repo)));
        if (refused) throw new Error(refused.reason + " Do not silently retry this request with review_pr: null.");
        const notices = this.#s.rows<{ idem: string; text: string }>(
          "SELECT idem, text FROM outbox WHERE run_id = ? AND idem GLOB ?", run.id, reviewRefusalKey(run.id, "*"),
        );
        const refusal = notices.find(row => !repos.length || repos.some(repo => row.idem === reviewRefusalKey(run.id, repo)));
        if (refusal) throw new Error(refusal.text + " Do not silently retry this request with review_pr: null.");
      } else if (attach.length) {
        // These references are discarded. Only the requester's words in the verified request form the brief.
        const owned = actor?.connector === "feishu" && !actor.delegated && this.#s.rows<{ n: number }>(
          `SELECT count(*) n FROM inbox WHERE source='feishu' AND kind='message' AND session_key=?
           AND json_extract(principal,'$.id')=? AND ('m' || id) IN (SELECT value FROM json_each(?))`,
          sessionKey, actor.person, JSON.stringify(attach),
        )[0].n === new Set(attach).size;
        if (!owned) throw new ReviewRefusal("发到 PR 的审阅不能附带其他人的消息或来源无法确认的附件，这次没有发表审阅。");
        attach = [];
      }
    }
    if (!task && attach.length > 0) {
      if (!offered?.start || !offered.takes_material) throw new Error(`messages cannot be attached to work handed to "${offered?.name ?? name}"; nothing was handed over. Put what the work needs in the brief`);
      this.#a.look(run, sessionKey, attach);
    }
    // The worker's own look at a new piece of work, before anything is written, taken or started
    // (see Worker.prepareStart). It may ask others, which takes time: so it comes first, and
    // everything that is looked at here afterwards (what it goes on from, who waits, how many
    // run) is looked at once it is back, with nothing awaited before the task is written.
    let bound: { record: string; by: string | null; shared: boolean; options: Record<string, unknown> } | undefined;
    // (Work a reminder hands over: its one plan, as the look found it; written with it, if it is written.)
    let reminderPlan: ReminderGrant[] | undefined;
    /** What the worker said of it for the model, as it looked at it: told with how it stands. */
    let said: string | undefined;
    /** What the worker said to keep of it as it looked at it, for work that goes on from it (see #handed). */
    let handed: string | undefined;
    const ciSignal = this.#s.rows(
      "SELECT json_extract(data,'$.ci_target') target FROM inbox WHERE run_id=? AND source='github' AND kind='github.ci_failed' AND json_extract(data,'$.ci_round')=1",
      run.id,
    );
    const ci: CiTask | undefined = ciSignal.length ? JSON.parse(ciSignal[0].target) : undefined;
    if (
      ci &&
      (ciSignal.length !== 1 ||
        scope.kind !== "repo" ||
        scope.id !== ci.repo ||
        sessionKey !== "pr:" + ci.number ||
        name !== "sandbox" ||
        from ||
        attach.length ||
        options.review_pr ||
        options.link_chat ||
        (Array.isArray(options.repositories) && options.repositories.length) ||
        (Array.isArray(options.publish) && options.publish.length))
    )
      throw new Error("CI work is bound to one fresh task on the verified PR head.");
    if (ciSignal.length && (!ci?.fix || ciRepairRollout(this.#b.env, scope.tenant, scope.id, ci.repoId)?.epoch !== ci.epoch)) {
      throw new Error("CI repair is disabled for this diagnosis.");
    }
    if (ci) {
      const repository = options.repository;
      if (repository !== undefined && repository !== null && repositoryNamed(String(repository)) !== ci.repo)
        throw new Error("A CI task reads its own repository.");
      options = { ...options, repository: "https://github.com/" + ci.repo + ".git" };
    }
    if (from && this.#s.meta("ci_task:" + from)) throw new Error("Start a fresh CI task on the current PR head.");
    let review: ReviewBinding | undefined;
    const answer = (row: Row) => (said ? { ...this.#told(row), note: said } : this.#told(row));
    if (!task && offered?.start && offered.prepareStart) {
      const mine = own(offered, options);
      offered.accepts?.(mine, scope);
      // What can be told at once is told before the worker is asked anything: where no task may be
      // had here at all, and what this is to go on from, which has to be the asker's own before a
      // word of it reaches the worker. (Both are looked at again as the task is written.)
      if (this.#limits().scope_active_tasks === 0) throw new Error(NONE_HERE);
      if (from !== null) this.#goesOnFrom(run, sessionKey, offered, name, from, asked());
      // (Going on from work that went by repositories taken as the person's (RFC #236): only while that stands; and what
      // is gone on with goes by it too, kept with the new work below.)
      if (from !== null && !anchorsStand(this.#s, `task_anchors:${from}`)) throw new Error("what the earlier work rested on was taken back or changed since; nothing was handed over. Ask them to say which repository again");
      // (And the requests the earlier work was lent a person's own on, which what goes on from it inherits: before anything
      // of the person's own is asked for or looked at for it (RFC #257 §24.4). Not known just now: not started now.)
      const inherited = from !== null ? taskRequests(this.#s, from) : undefined;
      if (inherited !== undefined) {
        const now = await requestsHold(this.#s, inherited, () => this.#b.settleHolders()).catch(() => "later" as const);
        if (now === "no") throw new Error("the message the earlier work was asked in was taken back or changed since; nothing was handed over. If the person still wants it, it is handed over anew");
        if (now === "later") {
          if (stillWaited) throw new NotKnownYet("whether what the earlier work rested on still stands could not be found out just now");
          throw new Error("it could not be confirmed just now that what the earlier work rested on still stands; nothing was handed over. The person can ask again in a little while");
        }
      }
      if (mine.review_pr != null) {
        if (!Number.isSafeInteger(mine.review_pr) || Number(mine.review_pr) < 1 || typeof mine.repository !== "string" || from || then?.tools.length || mine.link_chat || (Array.isArray(mine.repositories) && mine.repositories.length) || (Array.isArray(mine.publish) && mine.publish.length)) throw new ReviewRefusal("发表审阅需要单独的只读任务，只能指定一个仓库和一个 PR。");
        const repo = mine.repository.replace(/^https:\/\/github\.com\//, "").replace(/\.git$/, "").toLowerCase();
        review = { ...await freezeReview(this.#b.env, scope, actor, repo, Number(mine.review_pr)), requestRun: run.id };
        if (pinBasis(this.#s, callId, repo, review.target.repoId) !== "ok")
          throw new ReviewRefusal(repo + "#" + review.target.number + " 的仓库编号已变化，请重新确认要审阅的 PR 链接。");
        const original = actor!.said[0]!.text;
        if (!brief.includes(original)) brief = original + "\n\n" + brief;
      }
      const who = asked();
      const by = who.length === 1 ? who[0] : null;
      let prepared: Prepared | Error;
      try {
        prepared = await offered.prepareStart(this.#b.env, { scope, sessionKey, by, options: mine, ...(review ? { review: reviewInput(review) } : {}), continueFrom: from, ...(from !== null ? { earlier: this.#handed(from) } : {}), ...(actor ? { actor } : {}), call: callId });
      } catch (err) {
        prepared = err instanceof Error ? err : new Error(String(err));
      }
      // The same call may have been written meanwhile, by another making of it: then it is that
      // task, with what was kept for it, whatever this look came to, also where it failed.
      if (this.#s.rows("SELECT 1 FROM tasks WHERE op_id = ?", callId).length > 0) return this.dispatch(run, sessionKey, callId, name, title, brief, options, from, then, actor, asker, stillWaited);
      // Made again for a kept hand-over that waited: what it waited for has to hold still, as it
      // was waited for (the same authorisation, not one given anew meanwhile), asked now that the
      // worker has looked, whatever the worker said: also where it says to wait again, which the
      // request does only for something that follows what it waited for, not in place of it.
      // Asking takes time: whether this very call has been written meanwhile is looked at first,
      // and only where it has not is it said that nothing was started.
      // (Where that cannot be found out just now, and the worker for its part says to wait: it waits again, as it was.)
      const waitedFor = stillWaited ? await stillWaited().catch(() => "unknown" as const) : true;
      if (stillWaited && this.#s.rows("SELECT 1 FROM tasks WHERE op_id = ?", callId).length > 0) return this.dispatch(run, sessionKey, callId, name, title, brief, options, from, then, actor, asker, stillWaited);
      // (The request's own basis, kept apart (RFC #257 §24.4): its hold not confirmed yet is not known yet; a message taken
      // back or edited, and one from before bases were kept, are each said as what they are.)
      if (waitedFor === "no") throw new Error("the message this was asked in was taken back or changed since; nothing was started. If the person still wants it, they can ask again");
      if (waitedFor === "none") throw new Error("this request was kept from before what it rests on was kept with it, so it is not gone on with; nothing was started. The person can ask again");
      if ((waitedFor === "unknown" || waitedFor === "later") && !(prepared instanceof Error) && (prepared as { kind?: unknown } | null)?.kind !== "waiting") throw new NotKnownYet("whether what this was waiting for still holds could not be found out just now; nothing was started. It can be handed over again in a little while");
      if (waitedFor === false) throw new Error("what this was waiting for no longer holds as it was waited for; nothing was started. If the person still wants it, it is handed over anew");
      if (prepared instanceof Error) throw prepared;
      // Every number the look found (and what it would lend, by number), pinned with the request in one place, before
      // anything is written down or waited on (RFC #257 §24.4): one that now means another repository starts nothing.
      if (!this.#pinPrepared(callId, prepared)) throw new Error("a repository name in this request now means a different repository than it did earlier in it, so no work was handed over. Ask the person which repository they mean");
      // Anything but one of the three answers is no answer: never taken for work as ever.
      const UNSAID = "the worker could not say what this work is allowed; nothing was started";
      const kind = (prepared as { kind?: unknown } | null)?.kind;
      reminderPlan = (prepared as { reminderPlan?: ReminderGrant[] } | null)?.reminderPlan;
      if (kind === "refused" && (prepared as { paused?: { repo: string; why: string } }).paused) throw new ItemPaused((prepared as { reason: string }).reason, (prepared as { paused: { repo: string; why: string } }).paused);
      if (kind === "refused") throw new Error(typeof (prepared as { reason?: unknown }).reason === "string" && (prepared as { reason: string }).reason !== "" ? (prepared as { reason: string }).reason : UNSAID);
      // Not yet: nothing is written or started, and whoever handed it over keeps it to make again.
      if (kind === "waiting") {
        const waiting = (prepared as { waiting?: unknown }).waiting;
        if (!isWaiting({ waiting: { ...(waiting as object), request: {} } })) throw new Error(UNSAID);
        return { waiting };
      }
      if (kind !== "ordinary" && kind !== "bound") throw new Error(UNSAID);

      if (typeof (prepared as { note?: unknown }).note === "string") said = (prepared as { note: string }).note;
      if ((prepared as { handed?: unknown }).handed !== undefined) handed = JSON.stringify((prepared as { handed: unknown }).handed);

      if (prepared.kind === "bound") {
        // (Something may be named to follow work that is bound, as any other: it is done by the run that brings the
        // work's result, which reads that result only while what the work was bound to still stands.)
        // What it is bound to has to be something that can be kept and read again as it was given:
        // settled here, before anything is written, and kept as it is written out now.
        const record = prepared.record as unknown;
        let kept: string | undefined;
        try {
          kept = record !== null && typeof record === "object" && !Array.isArray(record) ? JSON.stringify(record) : undefined;
        } catch {
          kept = undefined;
        }
        if (typeof kept !== "string" || !kept.startsWith("{")) throw new Error(UNSAID);
        // And it was bound for the one who asked when it was looked at: whoever that is now has to be the same.
        // (Not where it is bound to something of the conversation's: that is whoever's, or nobody's, a timer's run.)
        const now = asked();
        const shared = prepared.shared === true;
        if (!shared && (by === null || now.length !== 1 || now[0] !== by || (actor !== undefined && actor.person !== by))) throw new Error("who asked for this changed while it was being looked at; nothing was started. They can ask again");
        bound = { record: kept, by, shared, options: mine };
      }
      // Work that goes on from work bound to something of the conversation's is bound to the same, as it was kept with
      // that work: lent under it and no other, and what it says is said only while it stands.
      if (prepared.kind === "ordinary" && from !== null) {
        const earlier = this.#s.rows<{ record: string }>("SELECT record FROM task_lends WHERE task_id = ? AND task_id IN (SELECT task_id FROM task_lends_shared)", from)[0];
        if (earlier) bound = { record: earlier.record, by, shared: true, options: mine };
      }
    }
    /** Whether this is put after a piece of work that has not ended, to wait for it. */
    let waits = false;
    // Going on from an earlier piece of work: it has to be this conversation's, this worker's, and
    // one that ended well; and the worker has to be one that goes on at all. Whoever asks, and
    // whatever was approved then, are this new piece's own: nothing of the earlier one's is carried.
    if (!task && from !== null) {
      const earlier = this.#goesOnFrom(run, sessionKey, offered, name, from, asked());
      // Not ended yet: this is put after it, to be started when it has ended well. One line, with no branches: a piece
      // of work has one waiting behind it, and the next goes behind that one. (Looked at and written with nothing awaited between.)
      if (!TERMINAL_TASK.has(String(earlier.status))) {
        let tail = from;
        for (let next: string | undefined = tail; next; ) {
          next = this.#s.rows<{ id: string }>("SELECT t.id FROM task_follows f JOIN tasks t ON t.id = f.task_id WHERE f.from_id = ? AND t.status NOT IN ('succeeded', 'failed', 'lost', 'cancelled') LIMIT 1", tail)[0]?.id;
          if (next) tail = next;
        }
        if (tail !== from) throw new Error(`something already waits behind that piece of work; to have this done after it too, put it at the end of the line (continue_from: ${JSON.stringify(tail)}). Nothing was written`);
        // (Counted with those whose turn has come but which have not been let through yet: they still wait.)
        if (this.#s.rows<{ n: number }>("SELECT COUNT(*) AS n FROM task_queued q JOIN tasks t ON t.id = q.task_id WHERE q.started_at IS NULL AND t.status IN ('queued', 'dispatching') AND t.session_key = ?", sessionKey)[0].n >= MAX_QUEUED) throw new Error(`${MAX_QUEUED} pieces of work are already waiting here behind others; wait for one to begin, or call one off`);
        waits = true;
      }
    }
    if (!task) {
      // Something new is taken only by a worker this deployment lists, and one that is started from here. Nothing is written for any other.
      if (!offered?.start) throw new Error("this deployment has no worker to hand this to");
      // Only its own options are its business, and part of its record: the same on the first call and on every repeat.
      options = own(offered, options);
      // (Only for something new: one already written was taken, and is not turned away by a check made again.)
      offered.accepts?.(options, scope);
      // A repeated selection reuses the same task. Each distinct pull selected in one message has its own operation.
      const requestKey = review && actor ? "pr_review_request:" + actor.said[0]!.ref : undefined;
      const reviewRequest = review && requestKey ? requestKey + ":" + review.target.repoId + ":" + review.target.pullId : undefined;
      if (review && requestKey && reviewRequest) {
        const legacy = this.#s.meta(requestKey);
        const prior = legacy ? taskReview(this.#s, legacy)?.target : undefined;
        const existing = this.#s.meta(reviewRequest) ?? (prior?.repoId === review.target.repoId && prior.pullId === review.target.pullId ? legacy : undefined);
        if (legacy && !prior) throw new Error("The earlier review for this message could not be verified. Ask again to start a new review.");
        if (existing) {
          const previous = this.#s.rows<Row>("SELECT * FROM tasks WHERE id = ? AND session_key = ?", existing, sessionKey)[0];
          if (previous) return this.#told(previous);
          throw new Error("This message already requested a review. Ask again to start a new one.");
        }
      }
      const WORKER = offered.name;
      const most = this.#limits().scope_active_tasks;
      // (One that waits is not one that is at it: it is counted when its turn comes.)
      if (most === 0 || (!waits && this.#active() >= most)) {
        // Said as what it is where no task may be had here at all: there is none to wait for.
        if (most === 0) throw new Error(NONE_HERE);
        throw new Error(`there are already ${most} tasks running here; wait for one to finish or cancel one`);
      }
      const now = Date.now();
      // A task has a requester only when exactly one person asked. With several speakers in the
      // batch there is no telling whose request it was, so nobody is credited (and nobody can approve).
      const askers = asked();
      const requestedBy = askers.length === 1 ? askers[0] : null;
      // Made again for a kept hand-over that waited: only while that request is still being carried
      // on, by this very run. One called off, out of time, or taken up by another run meanwhile is
      // not started: looked at here, in the step that writes the task, so that calling it off and
      // starting it cannot both happen.
      if (asker !== undefined) {
        const kept = this.#s.rows<{ status: string; run_id: string | null; person: string | null }>("SELECT status, run_id, person FROM continuations WHERE id = ?", callId)[0];
        if (!kept || kept.status !== "resuming" || kept.run_id !== run.id || kept.person !== asker) throw new Error("what this was waiting as has ended, or is no longer this run's to carry on; nothing was started");
      }
      const id = crypto.randomUUID();
      // What is attached, as it stands now that everyone has been asked: with nothing awaited from here to the task being written.
      const looked = attach.length > 0 ? this.#a.look(run, sessionKey, attach) : undefined;
      // The task and its row in the index of work exist together or not at all.
      this.#s.transaction(() => {
        if (this.#s.stops.fenced("run",run.id)) throw new Error("The turn was stopped.");
        this.#s.sql.exec(
          "INSERT INTO tasks (id, op_id, worker, title, brief, session_key, requested_by, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          id,
          callId,
          WORKER,
          title,
          brief,
          sessionKey,
          requestedBy,
          waits ? "queued" : "dispatching",
          now,
          now,
        );
        if (ci) this.#s.setMeta("ci_task:" + id, JSON.stringify(ci));
        // Where it was asked for: the place of the run that hands it over (for one made again for a request that
        // waited, that is where the request came from). What comes of it is said there, wherever the conversation
        // has gone by then: its end, its questions, a word that it is overdue.
        // (Of a run that has no place of its own kept, where its messages go: where its conversation is answered. Of one that has none at all, none.)
        this.#s.sql.exec("INSERT OR IGNORE INTO task_where (task_id, target) SELECT ?1, place FROM (SELECT COALESCE((SELECT target FROM run_place WHERE run_id = ?2), CASE WHEN NOT EXISTS (SELECT 1 FROM run_place WHERE run_id = ?2) THEN (SELECT target FROM sessions WHERE id = ?3) END) AS place) WHERE place IS NOT NULL", id, run.id, run.session_id);
        // (And which run handed it over: see Runner.owed.)
        this.#s.sql.exec("INSERT OR IGNORE INTO task_run (task_id, run_id) VALUES (?, ?)", id, run.id);
        this.#s.turns?.link("task",id,this.#s.turns.from("run",run.id));
        // What its worker is to be given is kept with one that waits: it is started later, by settle, with nobody calling.
        if (waits) this.#s.sql.exec("INSERT INTO task_queued (task_id, options, next_at) VALUES (?, ?, ?)", id, JSON.stringify(options), this.#queuedUntil(String(from)) ?? now + QUEUED_PLACE_MS);
        // (And what its worker said to keep of it, for work that may go on from it: see #handed.)
        if (handed !== undefined) this.#s.sql.exec("INSERT OR IGNORE INTO task_handed (task_id, handed) VALUES (?, ?)", id, handed);
        // How far it may go, by the tenant's limits as they stand at this moment: fixed here, for good.
        if (from !== null) this.#s.sql.exec("INSERT OR IGNORE INTO task_follows (task_id, from_id) VALUES (?, ?)", id, from);
        // The messages attached to it, and whether what it goes on from was given any: kept with it, and
        // every one of them standing as this is written, or the task is not written at all.
        this.#a.write(id, looked, from);
        this.#s.sql.exec("INSERT OR IGNORE INTO task_bounds (task_id, bounds) VALUES (?, ?)", id, JSON.stringify({ lifetime_ms: this.#limits().task_minutes * 60_000, model_calls: this.#limits().task_model_calls }));
        workIs(this.#s, { id, worker: WORKER, sessionKey, person: requestedBy }, "open");
        // Handed over by what a timer was given to do: which delegation it goes by, asked of at every start of it and at
        // every use of what was lent it (see #lendOf, delegationLive).
        if (actor?.delegated) this.#s.sql.exec("INSERT OR IGNORE INTO task_delegation (task_id, timer_id, made) VALUES (?, ?, ?)", id, actor.delegated.timer, actor.delegated.made);
        // (And what it goes by, by what a timer was given to do (RFC #257 §24.5): its own acting basis, its one plan,
        // each repository it is on, named or carried on, by its item as granted; written with it, in this same step,
        // only as it is written. Its start, what is lent it, its result and what is said of it all go by this, by id.)
        const plan = reminderPlan;
        if (actor?.delegated && plan) {
          // (And what the firing read before it handed this over, which what the work says may draw on: kept with it to be
          // held to, for what is said of it alone; no access is given by it.)
          const read = (firingBasisOf(this.#s, `firing:${run.id}`)?.items ?? []).filter((each) => !plan.some((item) => item.repo === each.repo)).map((each) => ({ ...each, disclosure: true as const }));
          this.#s.sql.exec("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", `firing_basis:task:${id}`, JSON.stringify({ timer: actor.delegated.timer, made: actor.delegated.made, items: [...plan.map(firingItemOf), ...read] }));
          this.#s.sql.exec("INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)", `task_basis:${id}`, `task:${id}`);
        }
        // Who asked for it, whom they named in asking, and where: they may be reminded there when it has ended.
        // (Kept apart from who the task is credited to. Handed over in a run a person's words started, it is that
        // person's or nobody's. Handed over in a run that a timer's firing or a task's end started, nobody wrote and it is
        // credited to nobody, as before; who is told at its end is still whoever asked for the thing it is a step of.)
        const asked = askers.length <= 1 ? this.#b.askedIn(run.id) : undefined;
        if (asked && (askers.length === 0 || asked.by === requestedBy)) this.#s.sql.exec("INSERT OR IGNORE INTO task_asked (task_id, asked) VALUES (?, ?)", id, JSON.stringify(asked));
        // What the person's request said was to be done for them after it, and the messages it
        // was made in: kept with the task from the start, under the run that hands it over.
        // What it works on: what it was given, or, going on from another, what that one worked on.
        const on = typeof options.repository === "string" && options.repository !== "" ? options.repository : from !== null ? (this.#s.rows<{ repository: string }>("SELECT repository FROM task_on WHERE task_id = ?", from)[0]?.repository ?? null) : null;
        if (on !== null) this.#s.sql.exec("INSERT OR IGNORE INTO task_on (task_id, repository) VALUES (?, ?)", id, on);
        // What its worker bound it to, as the worker gave it: its own to read when the work is started, and nobody else's.
        // (With what it was asked with then: one that is bound is started with that, however the call is made again.)
        if (bound !== undefined) {
          if (!bound.shared && bound.by !== requestedBy) throw new Error("who asked for this changed while it was being looked at; nothing was started. They can ask again");
          this.#s.sql.exec("INSERT INTO task_lends (task_id, record, options) VALUES (?, ?, ?)", id, bound.record, JSON.stringify(bound.options));
          if (bound.shared) this.#s.sql.exec("INSERT OR IGNORE INTO task_lends_shared (task_id) VALUES (?)", id);
          // (What it rests on by repositories taken as the person's (RFC #236): kept with it, gone by only while it stands;
          // and what the work it goes on from went by. Only for what is lent the person's own: work under a chat's link,
          // or as anyone, goes by none of it.)
          const own = (JSON.parse(bound.record) as { kind?: unknown }).kind === "github-person";
          // (Lent the person's own: the request it was handed over in, by its id, frozen and held from now on, and those of
          // the work it goes on from. Every use of what was lent, what it comes to and what is said of it go by them.)
          const request = (actor as { basis?: unknown; delegated?: unknown } | undefined)?.basis;
          if (own && typeof request === "string" && !(actor as { delegated?: unknown }).delegated) {
            const id0 = resolveBasis(this.#s, request);
            // (Held from now on; one held already, as a request that waited is, is not settled again.)
            if (!basisOf(this.#s, id0).held) requireHeld(this.#s, id0);
            this.#s.setMeta(`task_requests:${id}`, JSON.stringify([...new Set([id0, ...(from !== null ? (taskRequests(this.#s, from) ?? []) : [])])]));
          }
          const anchors = [...((actor as { anchors?: { repo: string; ref: number; marks?: unknown[] }[] } | undefined)?.anchors?.filter((each) => Array.isArray(each.marks)) ?? []), ...(from !== null ? (JSON.parse(this.#s.meta(`task_anchors:${from}`) ?? "[]") as unknown[]) : [])];
          if (own && anchors.length > 0) this.#s.setMeta(`task_anchors:${id}`, JSON.stringify(anchors));
        }
        if (review && actor && reviewRequest) {
          recordReviewItem(this.#s, (...args) => this.#b.enqueue(...args), run, { repo: review.target.repo, number: review.target.number, task: id, layout: reviewLayout(actor.said.map(m => m.text).join("\n")) });
          this.#s.setMeta(reviewRequest, id);
          const basis = resolveBasis(this.#s, review.basis);
          requireHeld(this.#s, basis);
          this.#s.setMeta(`task_requests:${id}`, JSON.stringify([basis]));
          this.#s.setMeta(`pr_review:${id}`, JSON.stringify(review));
          this.#s.setMeta(`pr_review_after:${id}`, String(Math.max(...actor.said.map((m) => m.ref))));
        }
        if (then && then.tools.length > 0 && requestedBy !== null) this.#s.sql.exec("INSERT OR IGNORE INTO task_then (task_id, request, tools, events, repository) VALUES (?, ?, ?, ?, ?)", id, run.id, JSON.stringify(then.tools), JSON.stringify(then.events), on);
        // (What follows the work goes by the hand-over call's acting basis (RFC #257 §24.4): frozen if it was not, and
        // held while the work runs and what follows it waits.)
        if (then && then.tools.length > 0 && requestedBy !== null) {
          const ids = (then.events as { said?: number[] }).said ?? [];
          const rows = ids.length > 0 ? this.#s.rows<InboxRow>(`SELECT * FROM inbox WHERE id IN (${ids.map(() => "?").join(",")}) ORDER BY id`, ...ids) : [];
          freeze(this.#s, callId, rows);
          requireHeld(this.#s, callId);
          referThen(this.#s, run.id, callId);
        }
      });
      // (One that waits is watched from when it is let through to be started, not while it waits.)
      if (!waits) this.#watch(id, sessionKey, title, now, this.#limits().task_minutes * 60_000);
      // (Which messages were attached, by their refs: never their words.)
      this.#s.audit(requestedBy ?? "(automation)", "task.dispatched", { ...options, task_id: id, title, ...(from !== null ? { continue_from: from } : {}), ...(waits ? { queued: true } : {}), ...(looked ? { attached: looked.kept.map((each) => each.ref) } : {}) });
      task = this.#s.rows<Row>("SELECT * FROM tasks WHERE id = ?", id)[0];
      if (waits) return answer(task);
    }
    // One that was written is one that was taken: it is carried through by the worker it was
    // written for, whether or not the deployment still lists that worker for new work.
    let worker: Worker;
    try {
      worker = this.#b.workerOf(String(task.worker));
    } catch {
      // Written for a worker the deployment no longer has at all. Whether an earlier attempt at this
      // call started it is not known and cannot be asked from here: it is kept as exactly that, and
      // given up in its time (see settle), rather than left as it is for ever holding a place here.
      this.#unconfirmed(task.id);
      await this.#b.wakeBy(Date.now() + CONFIRM_FIRST_MS);
      return answer(this.#s.rows<Row>("SELECT * FROM tasks WHERE id = ?", task.id)[0]);
    }
    options = own(worker, options);
    // One that was bound is the work it was when it was bound: what it was asked with then, for
    // the one who asked then, whatever this making of the call says.
    const lent = this.#s.rows<{ options: string }>("SELECT options FROM task_lends WHERE task_id = ?", task.id)[0];
    if (lent) {
      // (Unless it is bound to something of the conversation's, which is nobody's in particular.)
      const people = asked();
      const shared = this.#s.rows("SELECT 1 FROM task_lends_shared WHERE task_id = ?", task.id).length > 0;
      if (!shared && (people.length !== 1 || people[0] !== task.requested_by)) throw new Error("this call was first made for someone else; nothing further was started");
      options = JSON.parse(lent.options) as Record<string, unknown>;
      brief = String(task.brief);
    }
    // How far this task may go, as it was fixed when it was written (one written before that was
    // kept: as every task could then). Its worker, its place and its watchdog go by the same figures.
    const bounds = this.#boundsOf(task);
    // Known here, before anything is asked of anyone: not something to find out about later.
    if (!worker.start) {
      this.#set(task.id, "failed", { result: JSON.stringify({ error: "this worker is not started by the Brain" }) });
      throw new Error("this worker cannot be started from here");
    }

    let slot: boolean | Error;
    try {
      slot = await this.#b.registry().acquireTaskSlot(scope.tenant, task.id, bounds.lifetime_ms);
    } catch (err) {
      slot = err instanceof Error ? err : new Error(String(err));
    }
    // The same call made again, for a task an earlier attempt may already have started. Read again
    // after the wait, whatever the registry said: what the worker reported meanwhile is what
    // happened, and nothing more is asked of it.
    if (replayed) {
      const now = this.#s.rows<Row>("SELECT * FROM tasks WHERE id = ?", task.id)[0];
      if (now.status !== "dispatching") {
        // A place just taken for one that has ended is given straight back: also where the registry
        // did not answer, since it may have taken one all the same.
        if (slot !== false && TERMINAL_TASK.has(String(now.status))) await this.#b.registry().releaseTaskSlot(task.id).catch(() => undefined);
        return answer(now);
      }
      if (this.#s.rows("SELECT 1 FROM task_events WHERE task_id = ? LIMIT 1", task.id).length > 0) {
        this.#s.sql.exec("UPDATE tasks SET status = 'running', updated_at = ? WHERE id = ? AND status = 'dispatching'", Date.now(), task.id);
        this.#s.turns?.task(task.id,"executing","task_accepted");
        return answer(this.#s.rows<Row>("SELECT * FROM tasks WHERE id = ?", task.id)[0]);
      }
      // No place, and no word of it: whether it started is not known, and is found out rather than guessed.
      if (slot !== true) {
        this.#unconfirmed(task.id);
        await this.#b.wakeBy(Date.now() + CONFIRM_FIRST_MS);
        return answer(this.#s.rows<Row>("SELECT * FROM tasks WHERE id = ?", task.id)[0]);
      }
    }
    if (slot !== true) {
      if (slot === false) {
        this.#set(task.id, "failed", { result: JSON.stringify({ error: "the tenant's limit of tasks at once is reached" }) });
        throw new Error("too many tasks are running for this tenant right now; try again later");
      }
      // The reservation may have been made even though its reply was lost; give it back.
      await this.#b.registry().releaseTaskSlot(task.id).catch(() => undefined);
      // The task must not be left "dispatching": nothing would ever pick it up again.
      this.#set(task.id, "failed", { result: JSON.stringify({ error: `the registry could not be reached: ${String(slot).slice(0, 300)}` }) });
      throw new Error("the worker could not be started; try again");
    }
    // The same start, made again, is the same piece of work (it is named by the id written before
    // anything was sent): so a start whose answer was lost is asked for once more, and is found.
    // The waiting has an end of its own, for both tries together: a call that neither answers nor
    // fails would otherwise leave the task as it is for ever. Past it the task is found out about.
    // (What it goes on from: as written with it, see above. One written before this was kept goes on from nothing.)
    const follows = this.#s.rows<{ from_id: string }>("SELECT from_id FROM task_follows WHERE task_id = ?", task.id)[0]?.from_id ?? null;
    // The worker may first take it only so long after it was first written, however often this is repeated.
    const until = Date.now() + START_WAIT_MS;
    // What is attached is read from the record as the worker is asked, each time it is asked: also for a
    // start made again, however long after the first. Where it no longer stands the worker is not asked.
    let withheld = false;
    let basisNow: Exclude<PlatformStanding, "yes"> | undefined;
    const start = async (): Promise<Started | undefined> => {
      // (Lent a person's own authorisation: the requests it rests on, as frozen, before each asking (RFC #257 §24.4).)
      const live = await this.#liveForStart(String(task.id), worker);
      if (live !== "yes") return (basisNow = live), undefined;
      const given = this.#material(String(task.id));
      if (!given) return (withheld = true), Promise.resolve(undefined);
      if (this.#s.stops.fenced("task",String(task.id))) return undefined;
      this.#startSent(String(task.id));
      return within(worker.start!(this.#b.env, { id: task.id, brief, title: String(task.title ?? ""), options, brain: this.#s.scopeName(), ...(typeof task.requested_by === "string" ? { by: task.requested_by } : {}), ...this.#lendOf(String(task.id)), accept_by: Number(task.created_at) + ACCEPT_WITHIN_MS, bounds, ...(follows !== null ? { continue_from: follows } : {}), ...given }), Math.max(1, until - Date.now())).catch(() => undefined);
    };
    const heard = () => this.#s.rows<Row>("SELECT * FROM tasks WHERE id = ?", task.id)[0].status !== "dispatching" || this.#s.rows("SELECT 1 FROM task_events WHERE task_id = ? LIMIT 1", task.id).length > 0;
    let started: Started | undefined = await start();
    // Asked once more only if nothing was heard meanwhile, and there is time left to wait.
    if (!started && !withheld && !basisNow && !heard() && Date.now() < until) started = await start();
    // Read again after the wait: the worker may have reported meanwhile, and what it reported is
    // what happened, whatever became of the answer to the call.
    const now = this.#s.rows<Row>("SELECT * FROM tasks WHERE id = ?", task.id)[0];
    if (now.status !== "dispatching") return answer(now);
    // Not asked, because what is attached no longer stands, and never asked with it before (by this
    // making of the call or an earlier one): it is certain that nothing began. Ended as that, its
    // place given back. (Where the worker was asked once and not heard from, it may hold what was
    // attached and be at work: that is found out below, as for any start that was not answered.)
    if (withheld && !started && !this.#asked(String(task.id)) && this.#s.rows("SELECT 1 FROM task_events WHERE task_id = ? LIMIT 1", task.id).length === 0) {
      const why = this.#materialGone(String(task.id));
      this.#set(task.id, "failed", { result: JSON.stringify({ error: why }) });
      await this.#b.registry().releaseTaskSlot(task.id).catch(() => undefined);
      throw new Error(why);
    }
    // Not asked, because a request it rests on no longer stands or cannot be told to just now, and never asked before:
    // nothing began. Ended as that, its place given back.
    if (basisNow && !started && !this.#asked(String(task.id)) && this.#s.rows("SELECT 1 FROM task_events WHERE task_id = ? LIMIT 1", task.id).length === 0) {
      const why = basisNow === "unverifiable" ? UNVERIFIABLE_REQUEST : basisNow === "no" ? WITHDRAWN_BEFORE_START : "it could not be confirmed just now that the request this work was asked in still stands, so it was not started; the person can ask again in a little while";
      this.#set(task.id, "failed", { result: JSON.stringify({ error: why }) });
      await this.#b.registry().releaseTaskSlot(task.id).catch(() => undefined);
      throw new Error(why);
    }
    if (started?.state === "refused") {
      this.#set(task.id, "failed", { result: JSON.stringify({ error: started.error }) });
      const paused = started.itemChange && await this.#pauseChangedItem(task.id, started.itemChange);
      await this.#b.registry().releaseTaskSlot(task.id);
      if (paused && started.itemChange) throw new ItemPaused(started.error, started.itemChange, paused);
      throw new Error(`the worker did not start: ${this.#whyNot(task.id, started.error)}`);
    }
    // Answered, or heard from in the meantime: it began.
    if (started || this.#s.rows("SELECT 1 FROM task_events WHERE task_id = ? LIMIT 1", task.id).length > 0) {
      this.#s.sql.exec("UPDATE tasks SET status = 'running', updated_at = ? WHERE id = ? AND status = 'dispatching'", Date.now(), task.id);
      this.#s.turns?.task(task.id,"executing","task_accepted");
      return answer(this.#s.rows<Row>("SELECT * FROM tasks WHERE id = ?", task.id)[0]);
    }
    // Not answered, twice: whether the worker took it is not known. It is kept as exactly that,
    // with its place, and found out by asking the worker (see settle); nothing is stopped or
    // given back on a guess, and the model is not told to try again.
    this.#unconfirmed(task.id);
    await this.#b.wakeBy(Date.now() + CONFIRM_FIRST_MS);
    return answer(this.#s.rows<Row>("SELECT * FROM tasks WHERE id = ?", task.id)[0]);
  }

  /** How many tasks are at it here, or being started: what the limit of tasks at once is of. */
  #active(): number {
    return this.#s.rows<{ n: number }>("SELECT COUNT(*) AS n FROM tasks WHERE status IN ('dispatching', 'unconfirmed', 'running', 'needs_input')")[0].n;
  }

  /** Sets the watchdog of a task: for after the latest moment it may still be running, taken as late as it may be and run for as long as it may. */
  #watch(id: string, sessionKey: string, title: string, from: number, lifetimeMs: number): void {
    this.#s.sql.exec(
      "INSERT OR IGNORE INTO timers (id, due_at, session_key, note, data, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      `watch_${id}`,
      from + ACCEPT_WITHIN_MS + lifetimeMs + TASK_WATCHDOG_GRACE_S * 1_000,
      sessionKey,
      `Task ${id} "${title}" has not reported a result in time.`,
      JSON.stringify({ task_id: id }),
      from,
    );
  }

  /**
   * Until when a piece of work goes on waiting for the one before it: a while past the latest
   * moment that one could still be running. Nothing while that one is itself still waiting (each
   * in a line waits for the one before it, from when that one began).
   */
  #queuedUntil(before: string): number | undefined {
    const watched = this.#s.rows<{ due_at: number }>("SELECT due_at FROM timers WHERE id = ?", `watch_${before}`)[0];
    return watched ? Number(watched.due_at) + QUEUED_PAST_MS : undefined;
  }

  /**
   * Brings on the pieces of work that wait behind others. Each goes by how the one before it has
   * lastingly ended, not by whether a report of that was heard: ended well, it is started from what
   * that left; ended any other way, it is not started and its person is told.
   *
   * Starting one does not hold the Brain up: its worker is asked once, briefly. Not answered, it
   * stays as being started and is asked again with the same id (the same start is the same piece of
   * work), until it may no longer be taken; then it is found out about as any unanswered start.
   * These tasks are in no run: nothing but this brings them on, and nothing else has to.
   */
  async #advance(): Promise<void> {
    const scope = this.#s.scope();
    // One pass has a time of its own for everything it waits on: what is not got to is looked at on the next.
    const until = Date.now() + ADVANCE_BUDGET_MS;
    const left = () => Math.max(0, until - Date.now());
    // Giving a place back is written down first and then tried, for no longer than this pass has left;
    // one not known to have been given back is tried again by its id on a later pass.
    // (Written down with nothing awaited before it, wherever a place may have been taken and will not be used:
    // so that the owing of it outlives this pass, whatever happens to the pass.)
    const owe = (taskId: string) => this.#owe(taskId);
    const owed = (taskId: string) => this.#s.rows("SELECT 1 FROM task_releases WHERE task_id = ?", taskId).length > 0;
    const giveBack = async (taskId: string) => {
      owe(taskId);
      if (left() === 0) {
        // Not got to in this pass: due again a little later, not in the past.
        this.#s.sql.exec("UPDATE task_releases SET next_at = ? WHERE task_id = ? AND next_at <= ?", Date.now() + 1_000, taskId, Date.now());
        return;
      }
      try {
        const lease = this.#s.rows<{ lease: string | null }>("SELECT lease FROM task_releases WHERE task_id = ?", taskId)[0]?.lease ?? undefined;
        await within(this.#b.registry().releaseTaskSlot(taskId, lease), Math.min(left(), CONFIRM_CALL_MS));
        this.#s.sql.exec("DELETE FROM task_releases WHERE task_id = ?", taskId);
      } catch {
        // Tried again later: at a time that is set afresh, so that one that keeps failing is not come back to at once, over and over.
        this.#s.sql.exec("UPDATE task_releases SET next_at = ? WHERE task_id = ?", Date.now() + QUEUED_AGAIN_MS, taskId);
      }
    };
    for (const owed of this.#s.rows<{ task_id: string }>("SELECT task_id FROM task_releases WHERE next_at <= ? LIMIT 20", Date.now())) await giveBack(owed.task_id);
    // (Oldest first, so that what ends here is seen by what waits behind it in the same pass.)
    const waiting = this.#s.rows<{ task_id: string; options: string }>("SELECT q.task_id, q.options FROM task_queued q JOIN tasks t ON t.id = q.task_id WHERE q.next_at <= ? ORDER BY t.created_at LIMIT 20", Date.now());
    for (const row of waiting) {
      const read = () => this.#s.rows<Row>("SELECT * FROM tasks WHERE id = ?", row.task_id)[0];
      const let_through = () => this.#s.rows<{ started_at: number | null }>("SELECT started_at FROM task_queued WHERE task_id = ?", row.task_id)[0]?.started_at ?? null;
      const done = () => this.#s.sql.exec("DELETE FROM task_queued WHERE task_id = ?", row.task_id);
      const later = (ms: number) => this.#s.sql.exec("UPDATE task_queued SET attempts = attempts + 1, next_at = ? WHERE task_id = ?", Date.now() + ms, row.task_id);
      let task = read();
      if (!task || (task.status !== "queued" && task.status !== "dispatching")) {
        // Ended, or called off, with an asking for a place perhaps still on its way (it was never let through): that taking is owed back.
        if (let_through() === null && this.#s.rows<{ lease: string | null }>("SELECT lease FROM task_queued WHERE task_id = ?", row.task_id)[0]?.lease) owe(row.task_id);
        done();
        if (owed(row.task_id)) await giveBack(row.task_id);
        continue;
      }
      const from = String(this.#s.rows<{ from_id: string }>("SELECT from_id FROM task_follows WHERE task_id = ?", row.task_id)[0]?.from_id ?? "");
      const before = this.#s.rows<Row>("SELECT status, updated_at FROM tasks WHERE id = ?", from)[0];
      // Whether one whose turn has come may be let through now: looked at the same way before it is
      // taken out of waiting, before a place is asked for, and again when the answer about the place
      // is back (also after the Brain was replaced in between). Itself is not counted among those at it.
      const turn = (): "go" | "wait" | { not: string } => {
        const most = this.#limits().scope_active_tasks;
        if (most === 0 || this.#limits().tenant_sandboxes === 0) return { not: "tasks cannot be handed to a worker here at present: the limit set for this place is none" };
        if (before && Date.now() - Number(before.updated_at) > QUEUED_PLACE_MS) return { not: "its turn came, and no place came free for it in an hour; this was not started" };
        const others = this.#s.rows<{ n: number }>("SELECT COUNT(*) AS n FROM tasks WHERE status IN ('dispatching', 'unconfirmed', 'running', 'needs_input') AND id != ?", row.task_id)[0].n;
        return others >= most ? "wait" : "go";
      };
      if (task.status === "queued") {
        if (!before || (TERMINAL_TASK.has(String(before.status)) && before.status !== "succeeded")) {
          done();
          await this.#ended(task, "failed", `the piece of work it was to go on from (${from}) ${before ? `did not end well (${before.status})` : "is not there any more"}, so this was not started`, false);
          continue;
        }
        if (before.status !== "succeeded") {
          const limit = this.#queuedUntil(from);
          if (limit !== undefined && Date.now() > limit) {
            done();
            await this.#ended(task, "failed", `it waited for ${from} to end, and that has not ended in the longest time it could have run; this was not started`, false);
          } else this.#s.sql.exec("UPDATE task_queued SET next_at = ? WHERE task_id = ?", limit ?? Date.now() + QUEUED_PLACE_MS, row.task_id);
          continue;
        }
        // Its turn. What was attached to it, or to the work it goes on from (whose words are in what that left), has
        // to stand still, as its turn comes: before a place is asked for, and again as its worker is asked (below).
        if (!this.#a.mayStart(row.task_id)) {
          done();
          await this.#ended(task, "failed", this.#materialGone(row.task_id), false);
          continue;
        }
        // Whether there is room is looked at now, not when it was written.
        const may = turn();
        if (typeof may === "object") {
          done();
          await this.#ended(task, "failed", may.not, false);
          continue;
        }
        if (may === "wait") {
          later(QUEUED_AGAIN_MS);
          continue;
        }
        // Taken out of waiting before anything is asked of anyone: if that does not take, it was called off meanwhile.
        this.#s.sql.exec("UPDATE tasks SET status = 'dispatching', updated_at = ? WHERE id = ? AND status = 'queued'", Date.now(), row.task_id);
        task = read();
        if (task?.status !== "dispatching") continue;
      }
      // Out of waiting, and not yet let through: whether it has a place is not known from anything
      // kept here (the Brain may have been replaced while a place was being asked for). Asked for, by
      // its own id, as often as it takes: a place already taken for it is simply found.
      if (let_through() === null) {
        // (It may have been taken out of waiting by an earlier pass, or before the Brain was replaced: what held then is looked at again.)
        const first = turn();
        // (A place may have been taken for it by an asking whose answer never came: owed back before anything else, in either case.)
        if (typeof first === "object") {
          owe(row.task_id);
          done();
          await this.#ended(task, "failed", first.not, false);
          await giveBack(row.task_id);
          continue;
        }
        if (first === "wait") {
          owe(row.task_id);
          this.#s.sql.exec("UPDATE tasks SET status = 'queued', updated_at = ? WHERE id = ? AND status = 'dispatching'", Date.now(), row.task_id);
          later(QUEUED_AGAIN_MS);
          await giveBack(row.task_id);
          continue;
        }
        // A place of its own that is still owed back is given back first: it is not let through on a place that is on its way out.
        if (owed(row.task_id)) {
          await giveBack(row.task_id);
          if (owed(row.task_id)) {
            later(QUEUED_AGAIN_MS);
            continue;
          }
        }
        if (left() === 0) break;
        const bounds = this.#boundsOf(task);
        // The lease of this taking: kept before the asking, and the same for every asking again until it is given back.
        let lease = this.#s.rows<{ lease: string | null }>("SELECT lease FROM task_queued WHERE task_id = ?", row.task_id)[0]?.lease ?? null;
        if (lease === null) {
          lease = crypto.randomUUID();
          this.#s.sql.exec("UPDATE task_queued SET lease = ? WHERE task_id = ?", lease, row.task_id);
        }
        let place: boolean | undefined;
        try {
          place = await within(this.#b.registry().acquireTaskSlot(scope.tenant, row.task_id, bounds.lifetime_ms, lease), Math.min(left(), CONFIRM_CALL_MS));
        } catch {
          // Not known whether one was taken: asked for again, by the same id, on a later pass.
          place = undefined;
        }
        task = read();
        if (!task || task.status !== "dispatching") {
          // Called off, or ended, while the place was being asked for: the place is given back, and nothing is started.
          if (place !== false) owe(row.task_id);
          done();
          if (place !== false) await giveBack(row.task_id);
          continue;
        }
        // Asked again now that the answer is back: the limits may have changed, or its hour run out, meanwhile.
        const still = turn();
        if (typeof still === "object") {
          if (place !== false) owe(row.task_id);
          done();
          await this.#ended(task, "failed", still.not, false);
          if (place !== false) await giveBack(row.task_id);
          continue;
        }
        if (still === "wait") {
          // No room here after all: back to waiting, and a place that was got (or may have been) is given back.
          if (place !== false) owe(row.task_id);
          this.#s.sql.exec("UPDATE tasks SET status = 'queued', updated_at = ? WHERE id = ? AND status = 'dispatching'", Date.now(), row.task_id);
          later(QUEUED_AGAIN_MS);
          if (place !== false) await giveBack(row.task_id);
          continue;
        }
        if (place !== true) {
          // No place just now (it was promised: back to waiting), or no answer (as it is, and asked again).
          if (place === false) this.#s.sql.exec("UPDATE tasks SET status = 'queued', updated_at = ? WHERE id = ? AND status = 'dispatching'", Date.now(), row.task_id);
          later(QUEUED_AGAIN_MS);
          continue;
        }
        // (Lent a person's own authorisation: only while every request it rests on stands as frozen (RFC #257 §24.4).
        // Not known just now: back to waiting, its place given back, and looked at again; taken back: ended, never asked.)
        const live = await this.#liveForStart(row.task_id);
        if (live === "later") {
          owe(row.task_id);
          this.#s.sql.exec("UPDATE tasks SET status = 'queued', updated_at = ? WHERE id = ? AND status = 'dispatching'", Date.now(), row.task_id);
          later(QUEUED_AGAIN_MS);
          await giveBack(row.task_id);
          continue;
        }
        if (live === "no" || live === "unverifiable") {
          owe(row.task_id);
          done();
          await this.#ended(task, "failed", live === "unverifiable" ? UNVERIFIABLE_REQUEST : WITHDRAWN_BEFORE_START, false);
          await giveBack(row.task_id);
          continue;
        }
        // Let through: from this moment, once, runs the time by which its worker may take it, and its watchdog;
        // and what waits behind it now has an end to its waiting, and looks at it.
        this.#s.transaction(() => {
          const now = Date.now();
          this.#s.sql.exec("UPDATE task_queued SET started_at = ? WHERE task_id = ? AND started_at IS NULL", now, row.task_id);
          this.#watch(row.task_id, String(task!.session_key), String(task!.title), now, bounds.lifetime_ms);
          this.#behind(row.task_id);
        });
      }
      // Being started (now, or by an earlier pass whose asking was not answered, or which the Brain did not live to see answered).
      const started = Number(let_through());
      const heard = () => this.#s.rows("SELECT 1 FROM task_events WHERE task_id = ? LIMIT 1", row.task_id).length > 0;
      let worker: Worker | undefined;
      try {
        worker = this.#b.workerOf(String(task.worker));
      } catch {
        worker = undefined;
      }
      if (!worker?.start || Date.now() > started + ACCEPT_WITHIN_MS) {
        // It may no longer be taken for the first time (or there is nobody to ask): whether an earlier asking took is found out.
        done();
        this.#unconfirmed(row.task_id);
        await this.#b.wakeBy(Date.now() + CONFIRM_FIRST_MS);
        continue;
      }
      if (left() === 0) break;
      // What is attached, read from the record as its worker is asked, on this pass and on every later one.
      // No longer standing, the worker is not asked. Never asked with it before: it is certain that nothing
      // began, and it ends as that, its place given back. Asked before, by a pass that was not answered: it
      // may have been taken then, and is found out about as any start that was not answered.
      // (Asked again for one let through before: the requests it rests on, first, before anything is read or noted as given.
      // Not known just now: looked at again later, as it is. Taken back: as for what is attached no longer standing.)
      const live = await this.#liveForStart(row.task_id, worker);
      if (live === "later") {
        later(QUEUED_AGAIN_MS);
        continue;
      }
      const asked = this.#asked(row.task_id);
      if (live === "no" || live === "unverifiable") {
        if (asked) {
          done();
          this.#unconfirmed(row.task_id);
          await this.#b.wakeBy(Date.now() + CONFIRM_FIRST_MS);
          continue;
        }
        owe(row.task_id);
        done();
        await this.#ended(task, "failed", live === "unverifiable" ? UNVERIFIABLE_REQUEST : WITHDRAWN_BEFORE_START, false);
        await giveBack(row.task_id);
        continue;
      }
      const given = this.#material(row.task_id);
      if (!given) {
        if (asked) {
          done();
          this.#unconfirmed(row.task_id);
          await this.#b.wakeBy(Date.now() + CONFIRM_FIRST_MS);
          continue;
        }
        owe(row.task_id);
        done();
        await this.#ended(task, "failed", this.#materialGone(row.task_id), false);
        await giveBack(row.task_id);
        continue;
      }
      let answer: Started | undefined;
      try {
        if (this.#s.stops.fenced("task",row.task_id)) continue;
        this.#startSent(row.task_id);
        answer = await within(worker.start(this.#b.env, { id: row.task_id, brief: String(task.brief), title: String(task.title ?? ""), options: own(worker, JSON.parse(row.options) as Record<string, unknown>), brain: this.#s.scopeName(), ...(typeof task.requested_by === "string" ? { by: task.requested_by } : {}), ...this.#lendOf(row.task_id), accept_by: started + ACCEPT_WITHIN_MS, bounds: this.#boundsOf(task), ...(from ? { continue_from: from } : {}), ...given }), Math.min(left(), CONFIRM_CALL_MS));
      } catch {
        answer = undefined;
      }
      task = read();
      if (!task || task.status !== "dispatching") {
        done();
        continue;
      }
      if (answer?.state === "refused") {
        const feedback = answer.itemChange && await this.#pauseChangedItem(row.task_id, answer.itemChange);
        owe(row.task_id);
        done();
        await this.#ended(task, "failed", feedback ?? `the worker did not start: ${this.#whyNot(String(task.id), answer.error)}`, false, `the worker did not start: ${answer.error}`);
        await giveBack(row.task_id);
      } else if (answer || heard()) {
        this.#s.sql.exec("UPDATE tasks SET status = 'running', updated_at = ? WHERE id = ? AND status = 'dispatching'", Date.now(), row.task_id);
        this.#s.turns?.task(row.task_id,"executing","task_accepted");
        done();
      } else later(QUEUED_AGAIN_MS);
    }
    // What this pass did not get to is due still: looked at again soon, after the conversations have had their turn.
    if (left() === 0 && this.#s.rows("SELECT 1 FROM task_queued WHERE next_at <= ? LIMIT 1", Date.now()).length > 0) await this.#b.wakeBy(Date.now() + 1_000);
    const next = this.#s.rows<{ next_at: number }>("SELECT MIN(next_at) AS next_at FROM task_releases")[0]?.next_at;
    if (next) await this.#b.wakeBy(Number(next));
  }

  /** Keeps a task as one whose start was not answered, to be asked about. */
  #unconfirmed(taskId: string): void {
    this.#s.transaction(() => {
      this.#s.sql.exec("UPDATE tasks SET status = 'unconfirmed', updated_at = ? WHERE id = ? AND status = 'dispatching'", Date.now(), taskId);
      if (this.#s.rows("SELECT 1 FROM tasks WHERE id = ? AND status = 'unconfirmed'", taskId).length > 0) this.#s.sql.exec("INSERT OR IGNORE INTO unconfirmed (task_id, attempts, next_at) VALUES (?, 0, ?)", taskId, Date.now() + CONFIRM_FIRST_MS);
    });
  }

  /** How a task stands, as a call that made it (or made it again) is told. */
  #told(task: Row): { task_id: string; status: string; note?: string; attached?: string[] } {
    const after = task.status === "queued" ? this.#s.rows<{ from_id: string }>("SELECT from_id FROM task_follows WHERE task_id = ?", task.id)[0]?.from_id : undefined;
    // (Which messages were attached to it, by their refs: so that whoever handed it over knows what its worker was given.)
    const attached = this.#a.refsOf(String(task.id));
    return { task_id: String(task.id), status: String(task.status), ...(task.status === "unconfirmed" ? { note: UNCONFIRMED_NOTE } : {}), ...(after ? { note: queuedNote(after) } : {}), ...(attached.length > 0 ? { attached } : {}) };
  }

  /**
   * Tells a piece of work under way something more its person says. Only theirs to do, in a step
   * that is theirs alone, in the conversation it was handed over in: the same as going on from it.
   * That is a check of who is speaking; it gives the work nothing it could not do before.
   *
   * The worker is asked by the id of this call, and answers the same if asked again: so a call
   * made again is told what became of it the first time, whatever has become of the work since.
   */
  async tell(run: RunRow, sessionKey: string, callId: string, taskId: string, message: string): Promise<unknown> {
    const people = [...new Set(this.#b.deciders(run.id).map((p) => p.id))];
    return this.tellFor(people.length === 1 ? people[0] : null, sessionKey, callId, taskId, message);
  }

  /** Both a Brain run and the authenticated work page use the same worker receipt and ownership checks. */
  async tellFor(asker: string | null, sessionKey: string, callId: string, taskId: string, message: string): Promise<unknown> {
    const task = this.#s.rows<Row>("SELECT * FROM tasks WHERE id = ?", taskId)[0];
    if (task && task.session_key === sessionKey && asker === null) throw new Error("something can be added to work under way only in answer to the one person whose work it is, and this step was not started by a message of theirs alone; nothing was added");
    if (!task || task.session_key !== sessionKey || task.requested_by !== asker) throw new Error(`there is no piece of work ${JSON.stringify(taskId)} of this person's here to add anything to; nothing was added`);
    // (What can be done instead depends on how it stands: only work that ended well can be gone on from.)
    const closedAs = (status: unknown) => ({
      ok: false,
      work_id: taskId,
      state: "closed",
      note:
        TERMINAL_TASK.has(String(status)) && status !== "succeeded"
          ? "It takes nothing more: it has ended, and not well, so there is nothing of it to go on from either. Nothing was added. Tell the person so; whether to have this done as something new is theirs to say."
          : "It takes nothing more now: it has ended, or is about to. Nothing was added. If they still want this, put it after that piece (hand it over to go on from it), and tell them that is what you did.",
    });
    const stands = () => this.#s.rows<Row>("SELECT status FROM tasks WHERE id = ?", taskId)[0]?.status;
    // What became of this very call, if it was made before: known here, whatever has become of the work or its worker since.
    const kept = this.#s.rows<{ task_id: string; state: string }>("SELECT task_id, state FROM task_notes WHERE call_id = ?", callId)[0];
    if (kept && kept.task_id !== taskId) throw new Error("this call was first made for another piece of work; nothing was added");
    const settle = (state: "taken" | "closed") => {
      this.#s.transaction(() => {
        this.#s.sql.exec("UPDATE task_notes SET state = ? WHERE call_id = ?", state, callId);
        if (state === "taken" && this.#s.rows("SELECT 1 FROM audit WHERE action = 'task.told' AND json_extract(detail, '$.call') = ?", callId).length === 0) this.#s.audit(asker ?? "(automation)", "task.told", { task_id: taskId, call: callId, length: message.length });
      });
    };
    if (kept?.state === "closed") return closedAs(stands());
    if (kept?.state !== "taken") {
      if (!kept) {
        // Something new is added only to work that is at it.
        if (task.status === "queued") throw new Error("that piece of work has not begun yet (it waits for another to end), so there is nothing at work to tell. If what they want of it has changed, call it off and hand it over again as they now want it");
        if (task.status === "dispatching" || task.status === "unconfirmed") throw new Error("it is not known yet that this piece of work has begun, so nothing can be added to it at this moment; try again shortly");
        if (TERMINAL_TASK.has(String(task.status))) return closedAs(stands());
      }
      let worker: Worker;
      try {
        worker = this.#b.workerOf(String(task.worker));
      } catch {
        throw new Error(kept ? "this was sent to the work once and the answer never came; its worker is no longer part of this deployment, so whether it was taken cannot be found out. Tell the person that it may or may not have been taken into account; do not hand it over again on a guess" : "the worker of this piece of work is no longer part of this deployment, so nothing can be added to it");
      }
      const ended = TERMINAL_TASK.has(String(this.#s.rows<Row>("SELECT status FROM tasks WHERE id = ?", taskId)[0]?.status));
      if (kept && ended) {
        // Sent once, the answer lost, and the work has ended since: nothing is given now. What became of it is asked.
        let fate: "taken" | "closed" | "none";
        try {
          if (!worker.told) throw new Error("no way to ask");
          fate = await within(worker.told(this.#b.env, taskId, callId));
        } catch {
          throw new Error("this was sent to the work once and the answer never came; the work has ended, and whether it was taken cannot be found out just now. Tell the person that it may or may not have been taken into account; do not hand it over again on a guess");
        }
        settle(fate === "taken" ? "taken" : "closed");
        if (fate !== "taken") return closedAs(stands());
      } else {
        if (!worker.tell) throw new Error(`the worker "${worker.name}" cannot be told anything more once it is at work; put this after it instead (hand it over to go on from that piece)`);
        // Written down before it is sent: an answer that is lost leaves this, and the call made again goes by it.
        if (!kept) this.#s.sql.exec("INSERT INTO task_notes (call_id, task_id, state, at) VALUES (?, ?, 'sent', ?)", callId, taskId, Date.now());
        let answer: { state: "taken" } | { state: "closed" } | { state: "refused"; error: string };
        try {
          answer = await within(worker.tell(this.#b.env, taskId, { id: callId, text: message }));
        } catch {
          // Sent, and no answer: it may have been taken. Said as exactly that; the record stays as sent, and this same call made again finds out.
          throw new Error("this was sent to the work and no answer came back: it may or may not have been taken. Do not send it again as something new, and do not hand it over as another piece of work, on a guess. Tell the person that you tried to pass it on and could not confirm that it arrived");
        }
        if (answer.state === "refused") {
          // Not taken, for a reason of its own: nothing is owed an answer later.
          this.#s.sql.exec("DELETE FROM task_notes WHERE call_id = ? AND state = 'sent'", callId);
          throw new Error(`nothing was added: ${answer.error}`);
        }
        settle(answer.state);
        if (answer.state === "closed") return closedAs(stands());
      }
    }
    // Read again after the wait.
    const now = this.#s.rows<Row>("SELECT status FROM tasks WHERE id = ?", taskId)[0];
    return {
      ok: true,
      work_id: taskId,
      state: "taken",
      note: `It has this and will see it when the step it is on is done; it is not read yet. Tell the person it was passed on, not that it was done. If it ends without having read it, you will be told.${now?.status === "needs_input" ? " It is waiting for an approval just now: this does not take back what it is waiting to do. If they want that not done, the approval is to be refused, or the work called off." : ""}`,
    };
  }

  async status(taskId: string, sessionKey?: string): Promise<unknown> {
    const task = this.#s.rows<Row>("SELECT id, title, status, pending, last_progress, result, created_at, updated_at, session_key FROM tasks WHERE id = ?", taskId)[0];
    // (A task is its conversation's: asked about from another, it is as if it were not there. Said the same either way.)
    if (!task || (sessionKey !== undefined && task.session_key !== sessionKey)) throw new Error(`there is no piece of work ${taskId} here`);
    delete task.session_key;
    const after = task.status === "queued" ? this.#s.rows<{ from_id: string }>("SELECT from_id FROM task_follows WHERE task_id = ?", taskId)[0]?.from_id : undefined;
    // An answer that a run wrote on taking up what this work brought, and that certainly reached nobody because the
    // message it replied to was gone: said so, to whoever may ask how this work stands, with nothing of the answer.
    const lost = this.#s.rows("SELECT 1 FROM answers_lost l JOIN inbox i ON i.run_id = l.run_id WHERE i.source = 'worker' AND json_extract(i.principal, '$.id') = ? LIMIT 1", taskId).length > 0;
    return {
      ...task,
      ...(lost ? { answer_not_delivered: ANSWER_LOST_NOTE } : {}),
      ...(task.status === "unconfirmed" ? { note: UNCONFIRMED_NOTE } : {}),
      ...(after ? { queued_after: after, note: queuedNote(after) } : {}),
      pending: task.pending ? JSON.parse(task.pending) : null,
      result: task.result ? JSON.parse(task.result) : null,
      created_at: new Date(task.created_at).toISOString(),
      updated_at: new Date(task.updated_at).toISOString(),
    };
  }

  /** Resolve a member's own words against questions actually delivered before they spoke. */
  #workerBinding(event: InboxRow, session: string, requester: string | null, ask: string, code: string, shown: Row) {
    if (event.kind !== "message" || event.session_key !== session || !event.text || saidAt(event) <= shown.sent_at ||
        quotes(event.text, code) || /^(?:approve(?: all)?|deny|批准|同意|拒绝)[ :：]+[A-Z0-9]{4}[.!。！]?$/i.test(event.text.trim()) || !this.#r.stillStands(event)) return;
    const principal = JSON.parse(event.principal) as Principal;
    const data = JSON.parse(event.data ?? "{}");
    if (!this.#b.isDecider(principal, event.source) || data.card || data.github_discussion || data.replied_to_agent || data.consumed) return;
    if (data.question !== undefined) return data.question === ask ? "direct" : undefined;
    const place = placeOf(shown.target);
    if (!place || placeOf(event.reply_to) !== place || data.replies_to || data.reply_only || data.about_question || data.routed_from) return;

    // The requester can answer their own single open question. Another member can veto
    // an unaddressed question only when there is just one it could refer to at that place.
    const open = this.#s.rows<{ idem: string; target: string }>(
      `SELECT o.idem, o.target FROM tasks t JOIN outbox o ON o.idem=json_extract(t.pending,'$.ask')
       WHERE t.session_key=? AND t.status='needs_input' AND o.status='sent' AND o.closed IS NULL
         AND (? IS NULL OR t.requested_by=?)`, session, principal.id === requester ? requester : null, requester)
      .filter(row => placeOf(row.target) === place);
    if (!open.some(row => row.idem === ask)) return;
    if (open.length !== 1) return "multiple";
    // Even a now-closed question may have been the later one the person saw.
    const later = this.#s.rows<{target: string}>(
      `SELECT o.target FROM outbox o JOIN tasks t ON o.idem LIKE 'ask:' || t.id || ':%'
       WHERE t.session_key=? AND o.ask IS NOT NULL AND o.status='sent' AND o.idem!=?
         AND (o.sent_at>? OR (o.sent_at=? AND o.id>?)) AND o.sent_at<=?`,
      session, ask, shown.sent_at, shown.sent_at, shown.id, saidAt(event));
    return later.some(row => placeOf(row.target) === place) ? "multiple" : "open";
  }

  /** Record one eligible decision before calling the worker, so a retry reconciles the same question. */
  async answer(run: RunRow, sessionKey: string, callId: string, taskId: string, decision: "allow" | "deny", reason: string): Promise<unknown> {
    let task = this.#s.rows<Row>("SELECT * FROM tasks WHERE id = ?", taskId)[0];
    if (!task) throw new Error(`no task ${taskId} in this conversation's scope`);
    if (task.session_key !== sessionKey) throw new Error("that task belongs to a different conversation and has to be answered there");

    const requireOpenTurn = () => {
      if (this.#s.stops.fenced("task", taskId)) throw new Error("This turn was stopped. Its approval is closed.");
    };
    requireOpenTurn();

    type Intent = { call_id: string; pending_id: string; decision: "allow" | "deny"; reason: string; decided_by: string; deciding_event: number; ask?: string; standing?: boolean; before?: { decision: "allow" | "deny"; decided_by: string } };
    let intent = task.answering ? (JSON.parse(task.answering) as Intent) : undefined;
    // An approval is about to be acted on: look again at where the replies it could rest on were
    // read from. From here to the worker call nothing else can interleave.
    // The question whose posted text was confirmed unchanged, if it was posted somewhere editable.
    let confirmedAsk: string | undefined;
    // Known before anything is written: an answer nobody can be given is not recorded as given.
    const asking = this.#b.workerOf(String(task.worker));
    if (!asking.answer) throw new Error("the worker of this task takes no answers");
    // An approval of a push on record for the question still shown as open, where several people
    // talk, whose word never came back from the work: before anything else is looked at, the work
    // is asked whether it has it. One it took stands as it was given, by whom it was given,
    // whatever has been said, changed or lost since: this call only finds that out and says so.
    // One it has not is looked at below as a new one would be. A question the work no longer has
    // open, with no answer on its record, has ended without one.
    let taken = false;
    let waiting = false;
    // (So with an approval on record, of any question, given by someone known as a person only by
    // an account they connected themselves: whether they are that person still is asked before it
    // is sent again, and only where the work has not had it.)
    let byConnected = false;
    {
      const openAt = task.status === "needs_input" && task.pending ? (JSON.parse(task.pending) as { id: string; source?: string; ask?: string }) : undefined;
      const sharedPush = this.#s.scope().kind !== "user" && openAt?.source === "proxy";
      const gave = intent?.decision === "allow" ? this.#s.rows<{ principal: string }>("SELECT principal FROM inbox WHERE id = ?", intent.deciding_event)[0] : undefined;
      byConnected = gave !== undefined && (JSON.parse(gave.principal) as Principal).self_connected === true;
      // (Whatever is proposed now, an approval or a refusal: what became of the one on record is found out first.)
      if (intent?.decision === "allow" && openAt && intent.pending_id === openAt.id && (sharedPush || byConnected)) {
        // (A worker that keeps no record of its questions cannot say.)
        const fate: QuestionFate = asking.decisionOn ? await asking.decisionOn(this.#b.env, taskId, intent.pending_id).catch(() => ({ state: "unknown" as const })) : { state: "unknown" };
        if (fate.state === "unknown") throw new Error("it could not be found out just now whether the approval given earlier reached the work; nothing more was sent. Call this tool again in a little while");
        const now = this.#s.rows<Row>("SELECT * FROM tasks WHERE id = ?", taskId)[0];
        if (!now || now.status !== task.status || now.pending !== task.pending || now.answering !== task.answering) throw new Error("something here changed while the work was being asked; call this tool again");
        if (fate.state === "decided") taken = true;
        else if (fate.state === "pending") waiting = true;
        else {
          // The work's record is whole and holds no answer to it, and it waits on it no longer: the question is over.
          this.#s.transaction(() => {
            this.#resumeQuestion(taskId,openAt.id,true);
            if (openAt.ask) this.#closeQuestion(openAt.ask, { state: "withdrawn" });
          });
          throw new Error("that question is over: the work no longer waits on it, and no answer to it took effect. Nothing was sent. If the work needs this again it will ask again, as a new question");
        }
      }
    }
    if (decision === "allow" && !taken) {
      // Everything in this conversation that could bear on it, handled or still waiting.
      const candidates = this.#s.rows<InboxRow>("SELECT * FROM inbox WHERE session_key = ? AND received_at > ?", sessionKey, task.created_at ?? 0);
      await this.#r.refreshStanding(candidates);
      // The question itself is a comment others may be able to edit. People approve what they
      // read, so it has to still say what the agent wrote.
      const ask = task.pending ? (JSON.parse(task.pending) as { ask?: string }).ask : undefined;
      const shown = ask ? this.#s.rows<{ target: string; receipt: string | null; status: string }>("SELECT target, receipt, status FROM outbox WHERE idem = ?", ask)[0] : undefined;
      const where = shown ? (JSON.parse(shown.target) as Target).connector : "";
      const receipt = shown?.receipt;
      // Posted somewhere others can change it, with nothing to say which posted message it is:
      // there is then no way to know that what people read is what the agent wrote.
      if (shown?.status === "sent" && !receipt && this.#b.canRevisit(where)) {
        throw new Error("the question was posted where it can be changed and cannot be identified there, so nobody can be taken to have approved this action; it can only be refused");
      }
      if (ask && receipt) {
        const posted = JSON.parse(receipt) as { subject: string; holder: string };
        // Asked of the system the question was posted in. One where nobody else can change the
        // agent's messages has nothing to say here.
        const now = await this.#b.standingOf(where, posted.subject);
        // A system where the question can be changed has to recognise the question it was shown in.
        if (!now && this.#b.canRevisit(where)) throw new Error("the question as it was posted cannot be found where it was shown, so nobody can be taken to have approved this action; it can only be refused");
        // Edited at any time, even if put back since: someone may have read and answered the other wording.
        const touched = this.#s.rows("SELECT 1 FROM revisions WHERE subject = ?", posted.subject).length > 0;
        if (touched || (now && (now.deleted || now.edited || now.holder !== posted.holder))) {
          throw new Error("the question as it was posted has since been changed or removed, so nobody can be taken to have approved this action; it can only be refused");
        }
        confirmedAsk = ask;
      }
      // Other events may have arrived while GitHub was being asked; read the task again.
      task = this.#s.rows<Row>("SELECT * FROM tasks WHERE id = ?", taskId)[0];
      intent = task.answering ? (JSON.parse(task.answering) as Intent) : undefined;
    }
    // An answer already given to this question that may have reached the worker.
    let before: Intent["before"];
    // The message an approval of this question rested on, if that approval has just been set aside.
    let setAside: number | undefined;
    // A question gets one decision. If one is already on record for the question still shown as
    // pending (its delivery to the worker was not confirmed), this call delivers that same decision
    // again; it does not get to make a new one.
    const open = task.status === "needs_input" && task.pending ? (JSON.parse(task.pending) as { id: string }).id : undefined;
    if (intent && intent.pending_id !== open && intent.call_id !== callId) intent = undefined;
    // An approval on record but not yet confirmed by the worker does not outrank a change of mind:
    // a refusal proposed now is judged afresh, and an approval is only re-sent if nothing that has
    // arrived since speaks against it.
    // Whether the question, as it was posted somewhere it can be changed, has been edited or
    // deleted by what is known here now: looked at again after anything that took time.
    const QUESTION_CHANGED = "the question as it was posted has since been changed or removed, so nobody can be taken to have approved this action; it can only be refused";
    const CHANGED = "something here changed while the decision was being checked; call this tool again";
    const questionTouched = () => {
      const ask = task.pending ? (JSON.parse(task.pending) as { ask?: string }).ask : undefined;
      const receipt = ask ? this.#s.rows<{ receipt: string | null }>("SELECT receipt FROM outbox WHERE idem = ?", ask)[0]?.receipt : undefined;
      return Boolean(receipt) && this.#s.rows("SELECT 1 FROM revisions WHERE subject = ?", (JSON.parse(receipt!) as { subject: string }).subject).length > 0;
    };
    const unchanged = () => {
      const now = this.#s.rows<Row>("SELECT status, pending, answering FROM tasks WHERE id = ?", taskId)[0];
      return now !== undefined && now.status === task.status && now.pending === task.pending && now.answering === task.answering;
    };
    const pending = task.pending ? JSON.parse(task.pending) as { id: string; code: string; ask?: string; truncated?: boolean; source?: string } : undefined;
    const asked = pending?.ask ? this.#s.rows<Row>(
      "SELECT id, status, sent_at, receipt, target, ask, guard, closed FROM outbox WHERE idem=?", pending.ask)[0] : undefined;
    const bindingOf = (event: InboxRow) => pending?.ask && asked
      ? this.#workerBinding(event, sessionKey, task.requested_by, pending.ask, pending.code, asked) : undefined;
    type Reading = Awaited<ReturnType<typeof interpretReply>>;
    const readings = new Map<number, Reading>(pending?.ask ? this.#s.rows<{ event: number; verdict: Reading }>(
      "SELECT event, verdict FROM worker_reply_readings WHERE ask=?", pending.ask).map(row => [row.event, row.verdict]) : []);
    const remaining = () => MAX_WORKER_REPLY_CALLS - Number(this.#s.rows<Row>("SELECT worker_reply_calls FROM runs WHERE id=?", run.id)[0]?.worker_reply_calls ?? 0);
    let backlog = false;
    let outOfBudget = false;
    const readWords = async (event: InboxRow, bound: "open" | "direct") => {
      const words = event.text!;
      if (asked?.guard && await this.#b.over(JSON.parse(asked.guard)).then(over => over !== undefined, () => true)) {
        throw new Error("The approval question is no longer available to read.");
      }
      const stillOpen = () => {
        requireOpenTurn();
        if (!unchanged() || questionTouched() || bindingOf(event) !== bound || !this.#s.rows(
          "SELECT 1 FROM outbox WHERE idem=? AND status='sent' AND closed IS NULL", pending?.ask ?? "").length) throw new Error(CHANGED);
      };
      stillOpen();
      const cached = readings.get(event.id);
      if (cached) return cached;
      const value = await interpretReply(this.#b.env, approvalPrompt(JSON.parse(asked!.ask)), [], words, "worker", async request => {
        const result = await this.#b.charged(async () => {
          // Tenant admission may have waited. Claim one real call before giving the provider
          // any data; a failed call still consumed a turn step. Deterministic reads cost none.
          stillOpen();
          const reserved = this.#s.sql.exec(
            "UPDATE runs SET steps=steps+1, worker_reply_calls=worker_reply_calls+1 WHERE id=? AND status='running' AND steps<? AND worker_reply_calls<?",
            run.id, this.#limits().run_steps, MAX_WORKER_REPLY_CALLS).rowsWritten;
          if (!reserved) return { value: undefined, tokens: 0 };
          const response = await structured(request);
          const { input_tokens, output_tokens, total_tokens } = response.usage;
          this.#s.sql.exec("UPDATE runs SET input_tokens=input_tokens+?, output_tokens=output_tokens+? WHERE id=?", input_tokens, output_tokens, run.id);
          return { value: response, tokens: total_tokens };
        });
        if (!result || result === "spent") {
          outOfBudget = true;
          throw new Error("Worker reply reading budget exhausted");
        }
        return result;
      }).catch(() => "unreadable" as const);
      stillOpen();
      if (value !== "unreadable") {
        this.#s.sql.exec("INSERT OR IGNORE INTO worker_reply_readings(ask,event,verdict) VALUES(?,?,?)", pending!.ask!, event.id, value);
        const recorded = this.#s.rows<{ verdict: Reading }>("SELECT verdict FROM worker_reply_readings WHERE ask=? AND event=?", pending!.ask!, event.id)[0].verdict;
        readings.set(event.id, recorded);
        return recorded;
      }
      readings.set(event.id, value);
      return value;
    };
    // Read unthreaded remarks against the actual action. A recognized affirmative can
    // skip this veto check; the separate approval path still verifies the requester.
    const readOpenReplies = async () => {
      if (!pending || !asked?.ask || asked.closed) return;
      const { events } = this.#r.reconcile(this.#s.rows<InboxRow>(
        "SELECT * FROM inbox WHERE session_key=? AND kind='message' AND received_at>? ORDER BY id", sessionKey, asked.sent_at));
      const unseen = events.filter(event => !readings.has(event.id) && bindingOf(event) === "open" && readTiedDecision(event.text!, pending.code) !== "allow");
      const available = Math.max(0, remaining());
      if (unseen.length > available) {
        backlog = true;
        // Only a new direct reply from the requester asks to inspect another batch. An
        // incidental message or a retry of an older run cannot keep draining chat history.
        const direct = this.#s.rows<InboxRow>(
          "SELECT * FROM inbox WHERE run_id=? AND kind='message' AND json_extract(data,'$.question')=? AND json_extract(principal,'$.id')=?",
          run.id, pending.ask, task.requested_by).some(event => bindingOf(event) === "direct");
        if (!direct) return;
      }
      for (const event of unseen.slice(0, available)) {
        if (outOfBudget) break;
        if (bindingOf(event) === "open") await readWords(event, "open");
      }
    };
    let unread = false;
    const workerVeto = (event: InboxRow) => {
      const bound = bindingOf(event);
      if (!pending || (bound !== "open" && bound !== "direct")) return false;
      const literal = readTiedDecision(event.text!, pending.code);
      if (bound === "direct") return literal === "deny";
      if (literal === "allow") return false;
      const reading = readings.get(event.id);
      if (!reading || reading === "unreadable") unread = true;
      return reading === "veto";
    };
    const reportLimit = () => {
      if (!asked || (!backlog && !outOfBudget)) return;
      const key = backlog ? "workerBacklog" : "workerBudget";
      const words = this.#s.rows<Row>("SELECT text FROM inbox WHERE run_id=? AND kind='message' ORDER BY id DESC LIMIT 1", run.id)[0]?.text ?? "";
      this.#b.enqueue(`worker-read-limit:${pending?.ask}:${run.id}`, run.session_id, null, noticeFor(key, words), undefined, undefined, { target: asked.target });
      throw new Error("The worker approval is pending. The requester was asked to reply directly to the original question to continue checking unread replies.");
    };
    const requireReadVetoes = () => {
      if (unread) reportLimit();
      if (unread) throw new Error("An eligible reply could not be checked against the worker question. Keep the approval pending and retry.");
    };
    // Whether an approval on record no longer holds, by what is stored now: a refusal is proposed,
    // something speaks against it, or the message it rests on is gone or no longer says so.
    const stale = (held: Intent) => {
      const approver = this.#s.rows<InboxRow>("SELECT * FROM inbox WHERE id = ?", held.deciding_event)[0];
      const onRecord = JSON.parse(task.pending) as { code: string; ask?: string };
      // Everything else members have said in this conversation since the task began, whenever it
      // arrived: a later word from the approver, or anything about this question that is not an approval.
      const later = this.#r.reconcile(
        this.#s.rows<InboxRow>("SELECT * FROM inbox WHERE session_key = ? AND received_at > ? AND id != ?", sessionKey, task.created_at ?? 0, held.deciding_event).filter((event) => this.#b.isDecider(JSON.parse(event.principal) as Principal, event.source)),
      );
      unread = false;
      const against =
        speaksAgainst(later, onRecord, approver, held.decided_by, workerVeto) ||
        // And anything the approver has said since in the place the approval was typed, if it was moved here.
        (approver !== undefined && this.#r.saidSinceWhereTyped(approver, task.created_at ?? 0));
      if (decision === "deny" || against || !approver || !this.#r.stillStands(approver)) return true;
      requireReadVetoes();
      return false;
    };
    if (!taken && intent?.decision === "allow" && intent.pending_id === open) {
      await readOpenReplies();
      requireOpenTurn();
      if (!unchanged()) throw new Error(CHANGED);
      if (stale(intent)) {
        before = { decision: intent.decision, decided_by: intent.decided_by };
        setAside = intent.deciding_event;
        intent = undefined;
      }
    }
    // One the work still waits on is looked at as a new one would be: whoever gave it is asked
    // about again, and who may no longer write there has not approved (that approval is void,
    // and is on record no more).
    if (waiting && intent?.decision === "allow" && intent.pending_id === open) {
      const held = intent;
      {
        const approver = this.#s.rows<InboxRow>("SELECT * FROM inbox WHERE id = ?", held.deciding_event)[0];
        // Still the person they were known as, where they were known only by their own connecting.
        const still = !byConnected ? true : approver ? await this.#b.stillIs(approver, JSON.parse(approver.principal) as Principal).catch(() => "unknown" as const) : false;
        if (still === "unknown") throw new Error("it could not be found out just now whether whoever approved is still connected here as they were; nothing more was sent. Call this tool again in a little while");
        // And, for a push: still the person who asked for the work (nobody else approves its pushes).
        const asksAbout = JSON.parse(task.pending) as { source?: string };
        const may = still !== true ? "no" : asksAbout.source !== "proxy" || (approver && task.requested_by !== null && (JSON.parse(approver.principal) as Principal).id === task.requested_by) ? "yes" : "no";
        // Asking took time: looked at again as things are stored now.
        if (!unchanged()) throw new Error(CHANGED);
        if (questionTouched()) throw new Error(QUESTION_CHANGED);
        if (stale(held)) {
          before = { decision: held.decision, decided_by: held.decided_by };
          setAside = held.deciding_event;
          intent = undefined;
        } else if (may !== "yes") {
          this.#s.transaction(() => {
            this.#s.sql.exec("INSERT OR IGNORE INTO approvals_void (event_id, task_id, at) VALUES (?, ?, ?)", held.deciding_event, taskId, Date.now());
            this.#s.sql.exec("UPDATE tasks SET answering = NULL WHERE id = ?", taskId);
          });
          task = this.#s.rows<Row>("SELECT * FROM tasks WHERE id = ?", taskId)[0];
          intent = undefined;
        }
      }
    }
    if (!intent) {
      if (task.status !== "needs_input" || !pending) throw new Error(`task ${taskId} is ${task.status}; it is not waiting for an answer`);
      // "Asked" means the message actually went out, not merely that it was queued.
      if (asked?.status !== "sent") throw new Error("the question has not been delivered to anyone in this conversation yet, so it cannot be answered");
      // A question posted where it can be edited has to be the one just confirmed unchanged.
      if (decision === "allow" && asked.receipt && pending.ask !== confirmedAsk) throw new Error("the question changed while it was being checked; call this tool again");

      // A push is approved by the person who asked for the work, and nobody else, wherever it is asked (see
      // docs/design/draft-prs.zh-CN.md; before, anyone here who may write to the repository could): the very push it
      // was put to them as (its repository, refs, and each commit before and after), held by the task until answered.
      const entries = this.#s.rows<InboxRow>(
        "SELECT * FROM inbox WHERE run_id=? AND kind='message' AND json_extract(data,'$.card') IS NOT 1 LIMIT 2", run.id);
      const raw = entries.length > 1 ? undefined : entries[0] ?? this.#s.rows<InboxRow>(
        "SELECT * FROM inbox WHERE session_key=? AND status IN ('claimed','done') AND kind='message' AND json_extract(data,'$.question')=? AND json_extract(data,'$.card') IS NOT 1 AND json_extract(principal,'$.id')=? AND received_at>? ORDER BY id DESC LIMIT 1",
        sessionKey, pending.ask, task.requested_by, asked.sent_at)[0];
      const binding = () => raw && !asked.closed ? bindingOf(raw) : undefined;
      const bound = binding();
      const requester = raw && (JSON.parse(raw.principal) as Principal).id === task.requested_by;
      let interpreted: "allow" | "deny" | undefined;
      if (raw && bound === "multiple" && requester) {
        this.#b.enqueue(`worker-which:${run.session_id}:${raw.id}`, run.session_id, null, noticeFor("workerWhich", raw.text!), undefined, undefined, { target: asked.target });
        throw new Error("Ask which approval question the requester means. The worker is still waiting.");
      }
      if (raw && (bound === "direct" || bound === "open") && asked.ask && (requester || decision === "deny")) {
        const value = await readWords(raw, bound);
        if (binding() !== bound) throw new Error(CHANGED);
        interpreted = value === "approve" ? "allow" : value === "veto" ? "deny" :
          value === "unreadable" && bound === "direct" ? readTiedDecision(raw.text!, pending.code) : undefined;
        if (!requester && interpreted === "allow") interpreted = undefined;
        if (!interpreted) {
          reportLimit();
          const clarify = noticeFor("workerClarify", raw.text!);
          this.#b.enqueue(`worker-clarify:${pending.ask}:${raw.id}`, run.session_id, null, clarify, undefined, undefined, { target: asked.target });
          throw new Error("The worker is still waiting. The requester was asked to clarify by replying to the original approval question.");
        }
      }
      await readOpenReplies();
      requireOpenTurn();
      if (!unchanged()) throw new Error(CHANGED);
      const shared = this.#s.scope().kind !== "user";
      const checks = decision === "allow" && shared && pending.source === "proxy";
      // The judgement, from what is stored as it is asked: made now, and made again once whoever approved has been asked about.
      const judge = () => {
        // Messages from members, sent after the question was put to them.
        // A reply whose comment was edited is represented by the edit, which is a message of its own.
        // Not only this run's: a "wait" that was handled in an earlier run still counts against an
        // older approval that arrives after it.
        const received = this.#r.reconcile(this.#s.rows<InboxRow>("SELECT * FROM inbox WHERE session_key = ? AND status != 'pending' AND received_at > ? ORDER BY id", sessionKey, asked.sent_at));
        const replies = received.events
          .map((event) => ({ event, principal: JSON.parse(event.principal) as Principal }))
          .filter(({ event, principal }) => this.#b.isDecider(principal, event.source));
        unread = false;
        const deciding = decidingReply(decision, pending, {
          replies,
          unresolved: received.unresolved,
          workerReply: event => event.id === raw?.id && binding() === bound ? interpreted : undefined,
          workerVeto,
          // A refusal from any member wins over an approval. That includes one that arrived after
          // this run started and is still waiting in the inbox.
          queued: () =>
            this.#r.reconcile(
              this.#s.rows<InboxRow>("SELECT * FROM inbox WHERE status = 'pending' AND session_key = ? AND received_at > ?", sessionKey, asked.sent_at).filter((event) => this.#b.isDecider(JSON.parse(event.principal) as Principal, event.source)),
            ),
          // One message approves one question.
          used: () => new Set(this.#s.rows<{ event: number | null }>("SELECT json_extract(answering, '$.deciding_event') AS event FROM tasks WHERE answering IS NOT NULL").map((r) => r.event)),
          setAside,
          shared,
          requestedBy: task.requested_by,
          voided: () => new Set(this.#s.rows<{ event_id: number }>("SELECT event_id FROM approvals_void WHERE task_id = ?", taskId).map((each) => each.event_id)),
          // Anything of theirs that arrived after this run started and is still in the inbox. And,
          // for an approval that was typed elsewhere in the chat and brought here, anything they
          // have said since in the place they typed it.
          saidMore: (deciding) =>
            this.#r.saidSinceWhereTyped(deciding.event, asked.sent_at) ||
            this.#r.reconcile(this.#s.rows<InboxRow>("SELECT * FROM inbox WHERE status = 'pending' AND session_key = ? AND id > ?", sessionKey, deciding.event.id)).events.some(
              (event) => (JSON.parse(event.principal) as Principal).id === deciding.principal.id,
            ),
          stillStands: (event) => this.#r.stillStands(event),
        });
        if (decision === "allow") requireReadVetoes();
        return deciding;
      };
      const deciding = judge();
      // Whoever approved is known as a person only by an account they connected themselves: asked,
      // before their word decides anything, whether they are that person still, by the same
      // binding. One given up since, or bound anew, is not the one that was known then.
      if (decision === "allow" && deciding.principal.self_connected === true) {
        const still = await this.#b.stillIs(deciding.event, deciding.principal).catch(() => "unknown" as const);
        if (still === "unknown") throw new Error("it could not be found out just now whether whoever approved is still connected here as they were; nothing was sent and the question is still open. Call this tool again in a little while");
        if (still !== true) {
          this.#s.sql.exec("INSERT OR IGNORE INTO approvals_void (event_id, task_id, at) VALUES (?, ?, ?)", deciding.event.id, taskId, Date.now());
          throw new Error(`${deciding.principal.display ?? "whoever approved"} is no longer connected here as the account they approved as, so their approval does not count; nothing was sent and the question is still open. They can approve again once they have connected it again`);
        }
        if (!unchanged()) throw new Error(CHANGED);
        if (questionTouched()) throw new Error(QUESTION_CHANGED);
        if (judge().event.id !== deciding.event.id) throw new Error(CHANGED);
      }
      if (checks && (task.requested_by === null || deciding.principal.id !== task.requested_by)) throw new Error("only the person who asked for this work can approve its pushes; nothing was pushed and the question is still open");
      // (Nothing is approved for the rest of the task: every push is asked about, each time.)
      const standing = false;
      intent = { call_id: callId, pending_id: pending.id, decision, reason, decided_by: deciding.principal.id, deciding_event: deciding.event.id, ...(pending.ask ? { ask: pending.ask } : {}), ...(standing ? { standing } : {}), ...(before ? { before } : {}) };
      this.#s.sql.exec("UPDATE tasks SET answering = ? WHERE id = ?", JSON.stringify(intent), taskId);
      // Recorded with the question as it was put and the message that answered it.
      this.#s.audit(intent.decided_by, `task.${decision === "allow" ? "approved" : "denied"}`, { task_id: taskId, question: pending, reason, deciding_event: deciding.event.id, ...(standing ? { standing: true } : {}) });
    }

    // (One kept from before every push was asked about where several people talk reaches no further than this push either.)
    // (Never for the rest of the task, also one kept from before so: every push is asked about.)
    requireOpenTurn();
    const answered = await asking.answer(this.#b.env, taskId, intent.decision, intent.reason, intent.pending_id, false);
    if (!answered.ok) throw new Error(answered.error);
    // The worker may already have acted on an earlier answer to this question; report what it holds.
    const decided = answered.decision ?? intent.decision;
    // Only clear the question that was answered; a newer one may have arrived meanwhile.
    this.#resumeQuestion(taskId,intent.pending_id);
    const askedAs = task.pending ? (JSON.parse(task.pending) as { id?: string; ask?: string }) : {};
    // Whether the approval reaches the rest of the task is what the worker recorded, not what was
    // asked for just now: the decision in force may be an earlier one. A worker record that does
    // not say is not taken to say no.
    const forTheTask = decided === "allow" ? answered.standing : false;
    // The question that was answered, which need not be the one open now: a newer question may
    // have taken its place while the answer was on its way.
    const answeredAsk = intent.ask ?? (askedAs.id === intent.pending_id ? askedAs.ask : undefined);
    this.#closeQuestion(answeredAsk, { state: decided === "allow" ? "approved" : "refused", ...(forTheTask === undefined ? {} : { standing: forTheTask }) });
    // Said whichever answer is in force, so that it can be told to the people here.
    const reach = forTheTask ? { standing: "later pushes of the same branches in this task will not ask again" } : {};
    if (decided === intent.decision) return { ok: true, task_id: taskId, decision: decided, decided_by: intent.decided_by, ...reach };
    // The decision in force is the earlier one, and so is the person it is attributed to.
    const earlier = intent.before?.decision === decided ? intent.before.decided_by : undefined;
    this.#s.audit(intent.decided_by, "task.answer_too_late", { task_id: taskId, question: intent.pending_id, wanted: intent.decision, in_force: decided, in_force_by: earlier ?? null });
    return { ok: true, task_id: taskId, decision: decided, ...(earlier ? { decided_by: earlier } : {}), ...reach, note: `the worker had already been told to ${decided}; ${intent.decided_by}'s "${intent.decision}" came too late to change that` };
  }

  /**
   * Takes back what was to be done in a person's name after a task, and leaves the task at its
   * work: only the person who asked for it can, as with anything said to it. Returns the request
   * it was of, for whatever of that request still waits to be called off too.
   */
  /**
   * Whether this run may take back what was to follow a piece of work: only its asker, alone deciding (throws why not).
   * Asked before anything about it is looked into or settled (RFC #257 §4.3): settling a send changes it for good.
   */
  mayWithdrawThen(run: RunRow, sessionKey: string, taskId: string): void {
    const task = this.#s.rows<Row>("SELECT * FROM tasks WHERE id = ?", taskId)[0];
    if (!task || task.session_key !== sessionKey) throw new Error(`there is no piece of work ${taskId} here`);
    const askers = [...new Set(this.#b.deciders(run.id).map((p) => p.id))];
    if (askers.length !== 1 || task.requested_by !== askers[0]) throw new Error("only the person who asked for this piece of work can take back what was to follow it");
  }

  withdrawThen(run: RunRow, sessionKey: string, taskId: string): { request: string; already: boolean } | undefined {
    this.mayWithdrawThen(run, sessionKey, taskId);
    const row = this.#s.rows<{ request: string }>("SELECT request FROM task_then WHERE task_id = ?", taskId)[0];
    if (!row) return undefined;
    // Every task of that request: what was to follow was asked for once, by the one request.
    // In the same step as it is seen whether that one thing was already let go to be sent (or has
    // had its end): the sending is let go in one step too (see BrainAgent.aboutToSend), so the
    // two cannot both hold, and whichever came first is what is told.
    const already = this.#s.rows<{ sending: number; result: string | null }>("SELECT sending, result FROM request_acts WHERE request = ?", row.request).some((each) => each.sending !== 0 || each.result !== null);
    this.#s.sql.exec("UPDATE task_then SET withdrawn = 1 WHERE request = ?", row.request);
    return { request: row.request, already };
  }

  async cancel(sessionKey: string, taskId: string): Promise<unknown> {
    const task = this.#s.rows<Row>("SELECT * FROM tasks WHERE id = ?", taskId)[0];
    if (!task) throw new Error(`no task ${taskId} in this conversation's scope`);
    if (task.session_key !== sessionKey) throw new Error("that task belongs to a different conversation and has to be cancelled there");
    if (TERMINAL_TASK.has(task.status)) return { ok: true, task_id: taskId, status: task.status };
    // One that still waits has no worker at it and no place: called off here, in one step.
    if (task.status === "queued") {
      const off = this.#s.transaction(() => {
        this.#s.sql.exec("UPDATE tasks SET status = 'cancelled', updated_at = ? WHERE id = ? AND status = 'queued'", Date.now(), taskId);
        if (this.#s.rows<Row>("SELECT status FROM tasks WHERE id = ?", taskId)[0]?.status !== "cancelled") return false;
        this.#s.turns?.childClosed("task",taskId);
        workIs(this.#s, { id: taskId, worker: String(task.worker), sessionKey: String(task.session_key), person: (task.requested_by as string | null) ?? null }, taskEnd("cancelled"));
        // A place may have been asked for on an earlier turn of its, with the answer never heard: that taking is owed back.
        if (this.#s.rows<{ lease: string | null }>("SELECT lease FROM task_queued WHERE task_id = ?", taskId)[0]?.lease) this.#owe(taskId);
        this.#s.sql.exec("DELETE FROM task_queued WHERE task_id = ?", taskId);
        this.#behind(taskId);
        return true;
      });
      if (off) {
        this.#s.audit("(agent)", "task.cancelled", { task_id: taskId });
        await this.#b.wakeBy(Date.now() + 300);
        return { ok: true, task_id: taskId, status: "cancelled" };
      }
      // (Its turn came meanwhile: it is being started, and is stopped as any other.)
      return this.cancel(sessionKey, taskId);
    }
    // One being brought on from waiting may have an asking for a place still on its way: that taking is owed back by its
    // lease (giving back by the task's id alone, below, finds nothing yet, and would leave the late asking to take a place).
    if (this.#s.rows<{ lease: string | null }>("SELECT lease FROM task_queued WHERE task_id = ? AND started_at IS NULL", taskId)[0]?.lease) this.#owe(taskId);
    await this.#stop(task);
    // A question still open when the task is cancelled has nothing left to answer.
    const open = this.#s.rows<Row>("SELECT * FROM tasks WHERE id = ?", taskId)[0];
    if (this.#set(taskId, "cancelled", {}) && open) this.#setAside(open);
    // (It waits no more, whatever it was waiting for; what it may be owed back was written down above.)
    this.#s.sql.exec("DELETE FROM task_queued WHERE task_id = ?", taskId);
    this.#s.audit("(agent)", "task.cancelled", { task_id: taskId });
    await this.#b.registry().releaseTaskSlot(taskId);
    // (What waits behind it is looked at straight away, not at the next alarm that happens to come.)
    await this.#b.wakeBy(Date.now() + 300);
    return { ok: true, task_id: taskId, status: "cancelled" };
  }

  /**
   * Writes down that the place a waiting piece asked for is owed back. Each asking has a lease of
   * its own, and what is owed back is that taking: so a giving back that arrives late, after the
   * place was given back and taken afresh, removes nothing, and an asking that arrives after its
   * taking was given back takes nothing. With nothing awaited: it outlives whatever comes next.
   */
  #owe(taskId: string): void {
    if (this.#s.rows("SELECT 1 FROM task_releases WHERE task_id = ?", taskId).length > 0) return;
    const lease = this.#s.rows<{ lease: string | null }>("SELECT lease FROM task_queued WHERE task_id = ?", taskId)[0]?.lease ?? null;
    this.#s.sql.exec("INSERT INTO task_releases (task_id, next_at, lease) VALUES (?, ?, ?)", taskId, Date.now() + QUEUED_AGAIN_MS, lease);
    // The next asking, if there is one, is another taking.
    this.#s.sql.exec("UPDATE task_queued SET lease = NULL WHERE task_id = ?", taskId);
  }

  /** Has what waits behind a piece of work looked at now: that piece has ended, one way or another. */
  #behind(taskId: string): void {
    this.#s.sql.exec("UPDATE task_queued SET next_at = 0 WHERE task_id IN (SELECT task_id FROM task_follows WHERE from_id = ?)", taskId);
  }

  /** Stops a task through the worker it was written for. */
  async #stop(task: Row): Promise<void> {
    // Only the worker's word that the work itself stopped counts: not that it cannot be stopped, nor that only the waiting ended.
    let worker: Worker;
    try {
      worker = this.#b.workerOf(String(task.worker));
    } catch {
      throw new Error("the worker of this task is no longer part of this deployment, so it cannot be asked to stop; whether it is still running is not known");
    }
    const how = await worker.cancel?.(this.#b.env, String(task.id));
    if (how !== "stopped") throw new Error("the worker did not say that this stopped");
  }

  #resumeQuestion(taskId: string, question: string, clearAnswer = false) {
    const clear = clearAnswer ? ", answering=NULL" : "";
    const resumed = this.#s.sql.exec(`UPDATE tasks SET status='running',pending=NULL,updated_at=?${clear}
      WHERE id=? AND status='needs_input' AND json_extract(pending,'$.id')=?`,Date.now(),taskId,question);
    if (resumed.rowsWritten) this.#s.turns?.taskResumed(taskId);
  }

  /** A terminal status is final: a late or repeated report cannot bring a task back. */
  #set(taskId: string, status: string, fields: { pending?: string | null; result?: string; last_progress?: string }): boolean {
    const current = this.#s.rows<Row>("SELECT status, worker, session_key, requested_by FROM tasks WHERE id = ?", taskId)[0];
    if (!current || TERMINAL_TASK.has(current.status)) return false;
    this.#s.sql.exec(
      "UPDATE tasks SET status = ?, pending = ?, result = COALESCE(?, result), last_progress = COALESCE(?, last_progress), updated_at = ? WHERE id = ?",
      status,
      fields.pending ?? null,
      fields.result ?? null,
      fields.last_progress ?? null,
      Date.now(),
      taskId,
    );
    if (status === "cancelled") this.#s.turns?.childClosed("task",taskId);
    if (status === "lost" || status === "unconfirmed") this.#s.turns?.task(taskId,"unknown","task_unconfirmed");
    if (status === "succeeded" || status === "failed") this.#s.turns?.task(taskId,"deciding","task_returned");
    if (TERMINAL_TASK.has(status)) workIs(this.#s, { id: taskId, worker: String(current.worker), sessionKey: String(current.session_key), person: (current.requested_by as string | null) ?? null }, taskEnd(status));
    // The watchdog has nothing left to watch.
    if (TERMINAL_TASK.has(status)) this.#s.sql.exec("UPDATE timers SET status = 'done' WHERE id = ? AND status = 'active'", `watch_${taskId}`);
    if (TERMINAL_TASK.has(status)) this.#behind(taskId);
    // However it left "not confirmed", there is nothing left to ask about.
    if (status !== "unconfirmed") this.#s.sql.exec("DELETE FROM unconfirmed WHERE task_id = ?", taskId);
    return true;
  }

  /**
   * Called by a worker to report. Reports are numbered by the worker; a repeat is ignored. Progress
   * only updates the task record. Anything the Brain has to react to also becomes an inbox event.
   */
  async event(taskId: string, seq: number, kind: WorkerEventKind, report: Record<string, unknown>): Promise<{ ok: boolean }> {
    let body = report;
    let gone = false;
    let worker: Worker | undefined;
    const stopped = () => this.#s.stops.fenced("task",taskId);
    const review = !stopped() && taskReview(this.#s, taskId) || undefined;
    let reviewOutcome: ReviewOutcome | undefined;
    if (review && kind === "progress") body = { text: "Review in progress." };
    const reviewQuestion = review && kind === "needs_input";
    if (reviewQuestion) {
      kind = "failed";
      body = { error: "The review needs further input and cannot be published." };
    }
    let letGo: (() => void) | undefined;
    const bound = this.#lendOf(taskId).lend;
    // What work says that goes on into the conversation (its end, good or bad, and a question it
    // asks) is taken in only while what the work was allowed under still stands, as its worker says
    // now: asked before anything is written, and only of a report not taken before. Gone, it is
    // taken as failed, with nothing of what it said, so that nothing follows it.
    if (kind === "result" || kind === "failed" || kind === "needs_input") {
      const task = this.#s.rows<{ worker: string; status: string; session_key: string }>("SELECT worker, status, session_key FROM tasks WHERE id = ?", taskId)[0];
      // (Of work that has ended here already nothing is taken in whatever is said: nobody is asked.)
      if (task && !TERMINAL_TASK.has(task.status) && this.#s.rows("SELECT 1 FROM task_events WHERE task_id = ? AND seq = ?", taskId, seq).length === 0) {
        // Its worker as it is known here, also one no longer offered. One that is not known at all
        // cannot say that what the work was bound to stands. (One that has no such word to say is not asked.)
        try {
          worker = this.#b.workerOf(task.worker);
        } catch {
          worker = undefined;
        }
        if (reviewQuestion && worker?.cancel) this.#b.waitUntil(worker.cancel(this.#b.env, taskId).catch(() => undefined));
        // (Work that was bound to nothing is asked about too, of a worker that has such a word: what it was allowed
        // under may be the worker's own to know. A worker that is not known is no reason to drop such work.)
        // (And work handed over by what a timer was given to do in someone's name: only while that still stands.)
        // (As its result comes in: the requests it rests on, asked of their platform afresh too.)
        const live = await this.requestsHoldNow(taskId);
        if (live === "later") throw new Error("whether the request this work was lent on still stands could not be found out just now; the report is to come again");
        if ((bound !== undefined && !worker) || live !== "yes" || (worker?.holds && (await worker.holds(this.#b.env, bound, { id: taskId })) !== "holds")) {
          // (Work that asked something is still there, held on its question: it is stopped, since nobody will be asked.)
          if (kind === "needs_input" && worker?.cancel) this.#b.waitUntil(worker.cancel(this.#b.env, taskId).then(() => undefined, () => undefined));
          kind = "failed";
          gone = true;
          report = { error: live === "unverifiable" ? UNVERIFIABLE_REQUEST : "what this work was allowed under no longer stands (a person's authorisation was given up or is no longer taken, or this conversation is no longer let work on that repository); what it came to was not taken in", ...(report.usage !== undefined ? { usage: report.usage } : {}), ...(report.model_calls !== undefined ? { model_calls: report.model_calls } : {}), ...(report.notes_not_read !== undefined ? { notes_not_read: report.notes_not_read } : {}) };
          body = report;
        }
        // (Work handed over by what a timer was given to do in someone's name, ending: where their own authorisation was
        // used for it after a lapse was last said, and that delegation still stands, a lapse after it may be said again.
        // A lapse is said by a firing; by a report only where the timer has ended as it was to (done, not cancelled), so
        // that no firing is left to say it, the delegation still stands, and it was not said yet.)
        const by = this.#s.rows<{ timer_id: string; status: string | null }>("SELECT d.timer_id, t.status FROM task_delegation d LEFT JOIN timers t ON t.id = d.timer_id WHERE d.task_id = ?", taskId)[0];
        if (by && kind !== "needs_input" && worker?.lendUse && bound !== undefined) {
          const use = await worker.lendUse(this.#b.env, bound, { id: taskId });
          const told = this.#s.rows<{ at: number }>("SELECT at FROM delegation_told WHERE timer_id = ? AND kind = 'lapse'", by.timer_id)[0]?.at;
          if (use?.used !== undefined && told !== undefined && use.used > told && this.delegationLive(taskId)) usedWell(this.#s, by.timer_id, "lapse");
          if (use?.lapsed && by.status === "done" && this.delegationLive(taskId)) this.#b.lapsed(task.session_key, by.timer_id);
          // (What was kept of its use is let go once the work has ended here: see below.)
          const ending = worker;
          letGo = () => this.#b.waitUntil(ending.lendUse!(this.#b.env, bound, { id: taskId }, true).then(() => undefined, () => undefined));
        }
      }
    }
    // Work whose words may be read and said only under a condition: what it reports is kept with the
    // work, and what goes into the conversation of it is only that it reported, in fixed words. A run
    // reads it by asking how the work stands, as text from outside read under that condition is.
    // (Found out before anything is written; where it cannot be, the report is not taken yet, and comes again.)
    if (review && (kind === "result" || kind === "lost" || kind === "failed")) {
      const existing = this.#s.meta(`pr_review_receipt:${taskId}`);
      if (!existing) {
        reviewOutcome = kind === "result" && !gone && notSteered(this.#s, taskId, review)
          ? await postCheckedReview(this.#b.env, worker, taskId, review, body.text, stopped)
          : { state: "incomplete", reason: kind === "failed" ? "审阅任务执行失败" : kind === "lost" ? "审阅任务已失联" : gone ? "审阅请求或读取权限已失效" : "原请求后收到了新的指示" };
        // Leave the numbered report in the worker outbox until the unclaimed review can be checked again.
        if (reviewOutcome.state === "retryable") throw new Error("Review was not claimed. Retry this report.");
      }
      // Raw findings are only for the authorized PR. The group's channel receives its independently guarded receipt.
      body = { ...(body.usage ? { usage: body.usage } : {}), text: "Review processing finished." };
    }
    const guards = gone ? [] : await this.guardsOf(taskId);
    const guard = guards[0];
    // Of notes that were not read, only which and when is kept and told: never their words, whatever a worker sends.
    if (Array.isArray(body.notes_not_read)) body = { ...body, notes_not_read: (body.notes_not_read as { id?: unknown; at?: unknown }[]).map((note) => ({ id: String(note?.id ?? ""), ...(typeof note?.at === "number" ? { at: note.at } : {}) })) };
    /** A push that could be put before nobody alone: refused at once, once this is written (see below). */
    let refusing: { question: string } | undefined;
    const outcome: { known: boolean; wake: boolean; terminal: boolean; spent?: number } = this.#s.transaction(() => {
      const task = this.#s.rows<Row>("SELECT * FROM tasks WHERE id = ?", taskId)[0];
      if (!task) return { known: false, wake: false, terminal: false };
      // A repeat means the worker never saw our acknowledgement. The work after the commit (waking
      // up, releasing the slot) may not have happened either, so it is done again; both are idempotent.
      // (Whether there is a place to give back goes by what was reported, not by how the task stands here:
      // one ended here as lost, whose worker then repeats a mere progress report, has not been said to have ended.)
      const before = this.#s.rows<{ kind: string }>("SELECT kind FROM task_events WHERE task_id = ? AND seq = ?", taskId, seq)[0];
      if (before) {
        const terminalReport = ["result", "failed", "lost"].includes(before.kind);
        return { known: true, wake: terminalReport || before.kind === "needs_input", terminal: terminalReport && TERMINAL_TASK.has(task.status) };
      }
      // What work came to, or failed on, or asks, reported after the work has ended here: nobody was
      // asked whether what it was allowed under stands, and nothing of it is taken in. So nothing of what it
      // says is kept either, only that it was reported and what was spent.
      if (stopped() || ((kind === "result" || kind === "failed" || kind === "needs_input") && TERMINAL_TASK.has(String(task.status)))) body = { ...(body.usage !== undefined ? { usage: body.usage } : {}), ...(body.model_calls !== undefined ? { model_calls: body.model_calls } : {}) };
      this.#s.sql.exec("INSERT INTO task_events (task_id, seq, kind, body, at) VALUES (?, ?, ?, ?, ?)", taskId, seq, kind, JSON.stringify(body), Date.now());

      const text = typeof body.message === "string" ? body.message : typeof body.text === "string" ? body.text : "";
      // What the worker spent counts against the same daily budget as the Brain's own calls.
      // Anything that is not a positive number of tokens is nothing spent, here and in the registry.
      const spend = () => {
        const said = Number((body.usage as { total_tokens?: unknown } | undefined)?.total_tokens ?? 0);
        const spent = Number.isFinite(said) && said > 0 ? said : 0;
        if (spent > 0) this.#b.spend(Math.min(spent, 50_000_000));
        return spent;
      };
      if (stopped()) {
        const terminal = kind === "result" || kind === "failed" || kind === "lost";
        if (terminal && !TERMINAL_TASK.has(task.status)) this.#set(taskId,kind === "result" ? "succeeded" : kind,{});
        return {known:true,wake:false,terminal,spent:spend()};
      }
      let applied = true;
      // Any word from the worker shows that it began: one whose start was not answered is running from here on.
      if (task.status === "unconfirmed" && (kind === "progress" || kind === "recovered")) {
        this.#s.sql.exec("UPDATE tasks SET status = 'running', updated_at = ? WHERE id = ? AND status = 'unconfirmed'", Date.now(), taskId);
        this.#s.turns?.task(taskId,"executing","task_accepted");
        this.#s.sql.exec("DELETE FROM unconfirmed WHERE task_id = ?", taskId);
      }
      if (kind === "progress") {
        if (!TERMINAL_TASK.has(task.status)) this.#s.sql.exec("UPDATE tasks SET last_progress = ?, updated_at = ? WHERE id = ?", text.slice(0, 500), Date.now(), taskId);
        return { known: true, wake: false, terminal: false };
      }
      if (kind === "recovered") return { known: true, wake: false, terminal: false };
      if (kind === "withdrawn") {
        // The held request gave up; its question no longer stands.
        if (task.status === "needs_input" && task.pending && JSON.parse(task.pending).id === body.id) {
          this.#resumeQuestion(taskId,String(body.id));
          this.#closeQuestion((JSON.parse(task.pending) as { ask?: string }).ask, { state: "withdrawn" });
        }
        return { known: true, wake: false, terminal: false };
      }
      if (kind === "needs_input") {
        // A question from a task that has already ended asks nothing: it is recorded above and goes
        // no further. Checked before a code is drawn or anything is queued, so no card is sent that
        // nobody can answer.
        if (TERMINAL_TASK.has(task.status)) return { known: true, wake: false, terminal: false };
        // A new question replaces the one before it, which can no longer be answered.
        this.#setAside(task);
        // The question is put to people by this code, not by the model: what they are shown is
        // exactly what the worker is held on, and the code ties their reply to this one question.
        // No two open questions in this scope share a code, so one reply cannot answer two of them.
        // Nor is a code ever given twice here: an old question's code, still on someone's screen,
        // must not come to mean a new question.
        let code = questionCode();
        while (this.#s.rows("SELECT 1 FROM used_codes WHERE code = ?", code).length > 0) code = questionCode();
        this.#s.sql.exec("INSERT INTO used_codes (code, used_at) VALUES (?, ?)", code, Date.now());
        const what = describeRequest(body);
        const session = this.#s.rows<Row>("SELECT id FROM sessions WHERE session_key = ?", task.session_key)[0];
        const truncated = body.truncated === true;
        let ask: string | undefined = `ask:${taskId}:${seq}`;
        try {
          if (!session) throw new Error("no conversation");
          const question: ApprovalQuestion = {
            id: ask,
            code,
            title: String(task.title),
            kind: body.source === "proxy" ? "push" : "command",
            detail: body.source === "proxy" ? String(body.summary ?? `${body.action} on ${body.resource}`) : String(body.command ?? ""),
            can_approve: !truncated,
            ...(body.source === "proxy"
              ? { resource: String(body.resource ?? ""), refs: Array.isArray(body.refs) ? (body.refs as ApprovalQuestion["refs"]) : [], standing_offered: false }
              : {}),
            // (A push asked about in a chat several people share, which may be shown to the asker elsewhere: where it was
            // asked goes with it, for a press wherever it is shown to answer it here.)
            ...(body.source === "proxy" && this.#s.scope().kind === "chat" ? { home: { chat: this.#s.scope().id, session: String(task.session_key) } } : {}),
          };
          // (Asked where the work was asked for. Of work that has no such place kept, it is asked nowhere, rather than of
          // whoever spoke last: noted, and the work is left to run out of its time.)
          const asked = this.#s.rows<{ target: string }>("SELECT target FROM task_where WHERE task_id = ?", taskId)[0]?.target;
          // A push is the asker's alone to approve: put before them alone, by the one placement every such thing has (see
          // forAskerAlone), in a conversation others share; where they asked, in their own. Nobody else sees it.
          const place = asked && body.source === "proxy" && this.#s.scope().kind !== "user" ? (task.requested_by ? forAskerAlone(this.#b, (JSON.parse(asked) as Target).connector, originOf(JSON.parse(asked) as Target), String(task.requested_by), asked).aside : undefined) : undefined;
          const where = asked && body.source === "proxy" && this.#s.scope().kind !== "user" ? (place ? JSON.stringify(place) : undefined) : asked;
          // Nowhere to put it before them alone: this push cannot be approved by anyone, so it is refused now, not left to
          // wait for an answer that cannot come. Said in words where it was asked (nothing of the push itself).
          if (asked && !where && body.source === "proxy") {
            refusing = { question: String(body.id ?? "") };
            this.#owePushRefusal(taskId, refusing.question, String(ask), session.id, asked);
          }
          if (where) this.#s.turns?.link("outbox",ask,this.#s.turns.from("task",taskId));
          if (where) this.#b.enqueue(ask, session.id, null, approvalPrompt(question), question, undefined, { target: where, private: true });
          else {
            // (And so it is kept as not asked: nobody is told, and it cannot be approved.)
            this.#s.log("task_question_has_no_place", { task: taskId });
            ask = undefined;
          }
          // (What the work asks says something of what it is at: where its end may be said only under a condition, so
          // may its question, asked about again as it goes out, the first time and each time after.)
          if (guards.length > 0 && ask) this.#s.sql.exec("UPDATE outbox SET guard = ? WHERE idem = ? AND status IN ('pending', 'draft')", JSON.stringify(guards.map((each) => ({ connector: each.connector, condition: each.condition, generation: 0 }))), ask);
        } catch {
          // No reply address: the question reaches nobody, so it cannot be approved.
          ask = undefined;
        }
        body = { ...body, code, asked_at: Date.now(), ask, delivered: ask !== undefined, what };
        applied = this.#set(taskId, "needs_input", { pending: JSON.stringify(body) });
      }
      else if (kind === "result" || kind === "failed" || kind === "lost") {
        // A task that ends while a question of its is still open leaves nothing to answer: the
        // question is closed where it is shown, so nobody presses a button that does nothing.
        applied = kind === "result" ? this.#set(taskId, "succeeded", { result: JSON.stringify(body) }) : this.#set(taskId, kind, { result: JSON.stringify(body) });
        if (applied) this.#setAside(task);
        if (applied) letGo?.();
      }
      else return { known: true, wake: false, terminal: false };
      // Not applied: the task had ended already. Where the worker says it has ended too, nothing
      // runs under it any more: one ended here as lost may still hold its place, and gives it back now.
      if (!applied) {
        // One ended here as lost, whose worker now reports how it really ended: it stays lost in
        // its conversation, but what it spent was spent, and is counted, once (a repeat of this
        // report is caught above).
        const late = task.status === "lost" && kind !== "needs_input";
        return { known: true, wake: false, terminal: late, spent: late ? spend() : 0 };
      }

      const spent = spend();
      if (review && reviewOutcome) {
        const where = this.#s.rows<{ target: string }>("SELECT target FROM task_where WHERE task_id = ?", taskId)[0]?.target;
        const session = this.#s.rows<{ id: string }>("SELECT id FROM sessions WHERE session_key = ?", task.session_key)[0];
        this.#s.setMeta(`pr_review_receipt:${taskId}`, JSON.stringify(reviewOutcome));
        if (reviewOutcome.state === "waiting_setup") this.#s.sql.exec("INSERT OR IGNORE INTO review_setup_waits VALUES(?,?,?)",taskId,Date.now()+60_000,Number(task.created_at)+7*86_400_000);
        if (!review?.requestRun && where && session) this.#b.enqueue(`pr_review_receipt:${taskId}`, session.id, null, "已处理", undefined, undefined, { target: where });
        return { known: true, wake: true, terminal: true, spent };
      }
      if (kind === "lost" || kind === "failed") this.#s.log(`task_${kind}`, { task: taskId, error: String(body.error ?? "").slice(0, 300) });

      this.#s.insertEvent({
        source: "worker",
        source_id: `${taskId}:${seq}`,
        kind: `worker.${kind}`,
        session_key: task.session_key,
        principal: { kind: "worker", id: taskId, explicit: false },
        text: guard ? `[Task ${taskId}: "${String(task.title)}"] ${GUARDED[kind] ?? "reported something."} What it says is not given here: read it with work_status (or task_status), which says it only while what the work was allowed under still stands.` : renderWorkerEvent(task, kind, body),
        // (Of what is read only under a condition, nothing the worker said is kept with the event. What its host
        // counted of the work, which repository it was on and when it began are not the worker's words: kept, for
        // whatever was named to follow the work and is held to what the work is seen to have done. The searches it
        // made are kept by number, not by what was searched for: see countsOnly.)
        data: guard ? { task_id: taskId, guarded: true, ...(body.github_reads && typeof body.github_reads === "object" ? { github_reads: countsOnly(body.github_reads as Record<string, unknown>) } : {}), ...(typeof body.repository === "string" ? { repository: body.repository } : {}), ...(typeof body.first_at === "number" ? { first_at: body.first_at } : {}) } : { task_id: taskId, ...body },
      });
      return { known: true, wake: true, terminal: kind !== "needs_input", spent };
    });
    if (refusing) await this.#refuseOwed();
    if (outcome.spent) await this.#b.registry().recordUsage(this.#s.scope().tenant, outcome.spent).catch(() => undefined);
    if (outcome.terminal) await this.#b.registry().releaseTaskSlot(taskId);
    if (outcome.wake) await this.#b.wakeBy(Date.now() + 300);
    return { ok: outcome.known };
  }

  /** Close local admission with the stop. An already-sent decision is settled against the worker receipt. */
  withdrawStoppedQuestion(taskId: string): void {
    const task = this.#s.rows<Row>("SELECT * FROM tasks WHERE id=? AND status='needs_input' AND pending IS NOT NULL",taskId)[0];
    if (!task) return;
    this.#setAside(task, "turn_stopped");
    this.#s.sql.exec("UPDATE tasks SET pending=NULL WHERE id=?",taskId);
  }

  /**
   * Whether this text quotes the code of an approval question that is open in this conversation.
   * The whole text is searched, so a reply cannot be missed for being long.
   */
  async quotesOpenQuestion(text: string, sessionKey: string): Promise<boolean> {
    const codes = this.#s.rows<{ code: string | null }>(
      "SELECT json_extract(pending, '$.code') AS code FROM tasks WHERE status = 'needs_input' AND pending IS NOT NULL AND session_key = ?",
      sessionKey,
    );
    return codes.some(({ code }) => code && new RegExp(`(?<![A-Za-z0-9])${code}(?![A-Za-z0-9])`, "i").test(text));
  }

  /**
   * Called when a question stops being the one its task is waiting on without an answer to it
   * having been confirmed: a newer question took its place, or the task ended or was cancelled.
   *
   * If no answer was ever sent for it, nothing was decided and it is closed as withdrawn. If one
   * was sent, the worker may hold a decision the Brain never heard back about; how the question
   * ended is then not guessed but asked of the worker (see `settle`).
   */
  #setAside(task: Row, reason?: "turn_stopped"): void {
    if (task.status !== "needs_input" || !task.pending) return;
    const pending = JSON.parse(task.pending) as { id?: string; ask?: string };
    if (!pending.ask) return;
    const sent = task.answering ? (JSON.parse(task.answering) as { pending_id?: string }).pending_id === pending.id : false;
    if (!sent || !pending.id) return this.#closeQuestion(pending.ask, { state: "withdrawn", reason });
    this.#s.sql.exec("INSERT OR IGNORE INTO unsettled (ask, task_id, question_id, next_at) VALUES (?, ?, ?, ?)", pending.ask, task.id, pending.id, Date.now());
  }

  /**
   * Finds out from the worker how each set-aside question ended, and closes it as that. The
   * worker's record of a decision is the truth: it is what the guest was told. If the worker
   * cannot be reached, or still has the question open, it is asked again later.
   */
  /**
   * A push whose card can reach nobody (nowhere to put it before the asker alone, or the card given up on as certainly not
   * delivered) cannot be approved: refused to its work, owed until the work has it (see #refuseOwed), and said in words
   * where it was asked (nothing of the push itself). The same, whichever way it came to that.
   */
  #owePushRefusal(taskId: string, question: string, ask: string, sessionId: string, asked: string): void {
    this.#b.enqueue(`refused:${ask}`, sessionId, null, NOT_SHOWN_PUSH, undefined, undefined, { target: asked });
    this.#s.sql.exec("INSERT OR IGNORE INTO task_refusals (task_id, question_id, reason, next_at) VALUES (?, ?, ?, ?)", taskId, question, NOT_SHOWN_REASON, Date.now());
  }

  /**
   * Pushes whose cards are kept as having left the outbox certainly not delivered (void, dead or unverified, with no
   * attempt that may have reached anyone), while their question is still the one open and nothing is yet owed for it:
   * each is as one that had nowhere to go (see #owePushRefusal). Read from what is kept alone, so it may be done any
   * number of times, and after any stop: by the outbox when a flush ends, and by settle.
   */
  questionsEnded(): void {
    let owed = false;
    for (const row of this.#s.rows<{ id: string; session_key: string; question: string; ask: string }>(
      `SELECT t.id, t.session_key, json_extract(t.pending, '$.id') AS question, o.idem AS ask FROM tasks t JOIN outbox o ON o.idem = json_extract(t.pending, '$.ask')
       WHERE t.status = 'needs_input' AND json_extract(t.pending, '$.source') = 'proxy' AND o.status IN ('void', 'dead', 'unverified') AND o.uncertain = 0
         AND NOT EXISTS (SELECT 1 FROM task_refusals r WHERE r.task_id = t.id AND r.question_id = json_extract(t.pending, '$.id'))`,
    )) {
      const session = this.#s.rows<{ id: string }>("SELECT id FROM sessions WHERE session_key = ?", row.session_key)[0];
      const asked = this.#s.rows<{ target: string }>("SELECT target FROM task_where WHERE task_id = ?", row.id)[0]?.target;
      if (!row.question || !session || !asked) continue;
      this.#s.transaction(() => this.#owePushRefusal(row.id, String(row.question), row.ask, session.id, asked));
      owed = true;
    }
    if (owed) void this.#b.wakeBy(Date.now() + 50);
  }

  /**
   * Pushes refused because they could be put before nobody alone, owed to their work: each told to its worker as refused,
   * for that push alone, until the worker has it (the same answer each time, by the question's id); only then does the
   * work go on here. Not had: tried again in a while, longer each time.
   */
  async #refuseOwed(): Promise<void> {
    for (const owed of this.#s.rows<{ task_id: string; question_id: string; reason: string; attempts: number }>("SELECT * FROM task_refusals WHERE next_at <= ? ORDER BY next_at LIMIT 20", Date.now())) {
      const task = this.#s.rows<{ worker: string; status: string }>("SELECT worker, status FROM tasks WHERE id = ?", owed.task_id)[0];
      // (Work that has ended, or asks about something else by now, is owed nothing more.)
      if (!task || TERMINAL_TASK.has(task.status)) {
        this.#s.sql.exec("DELETE FROM task_refusals WHERE task_id = ? AND question_id = ?", owed.task_id, owed.question_id);
        continue;
      }
      const answered = await (async () => this.#b.workerOf(task.worker).answer?.(this.#b.env, owed.task_id, "deny", owed.reason, owed.question_id, false))().catch(() => undefined);
      if (answered?.ok) {
        this.#s.transaction(() => {
          this.#s.sql.exec("DELETE FROM task_refusals WHERE task_id = ? AND question_id = ?", owed.task_id, owed.question_id);
          this.#resumeQuestion(owed.task_id,owed.question_id);
        });
        continue;
      }
      const next = Date.now() + Math.min(10 * 60_000, 15_000 * 2 ** Math.min(owed.attempts, 6));
      this.#s.sql.exec("UPDATE task_refusals SET attempts = attempts + 1, next_at = ? WHERE task_id = ? AND question_id = ?", next, owed.task_id, owed.question_id);
      await this.#b.wakeBy(next);
    }
  }

  async #resumeReviews() {
    for (const row of this.#s.rows<{task_id:string;expires:number}>("SELECT task_id,expires FROM review_setup_waits WHERE next_at<=? ORDER BY next_at LIMIT 5",Date.now())) {
      const id = row.task_id;
      const binding = taskReview(this.#s,id);
      const waiting = this.#s.meta("pr_review_receipt:"+id);
      let result: ReviewOutcome;
      if (!waiting || !binding) result = { state: "refused", reason: "找不到原先等待发表的任务记录" };
      else if (!guidanceEnabled(this.#b.env)) result = { state: "refused", reason: "原先等待的 GitHub App 权限配置流程已关闭" };
      else if (!notSteered(this.#s,id,binding)) result = { state: "refused", reason: "原请求后收到了新的指示" };
      else if (Date.now() >= row.expires) result = {state:"expired"};
      else {
        this.#s.sql.exec("UPDATE review_setup_waits SET next_at=MIN(expires,?) WHERE task_id=?",Date.now()+5*60_000,id);
        const held = await this.requestsHoldNow(id);
        if (held === "later") continue;
        const executor = this.#b.env.GITHUB_GRANTS.getByName(reviewExecutorName(binding));
        if (held !== "yes") result = {state:"refused", reason: "原审阅请求或其授权已失效"};
        else {
          try { result = await executor.resumeAppReview(binding, id); }
          catch { result = await executor.checkAppReview(binding, id).catch(() => ({ state: "pending" as const })); }
        }
        if (result.state === "waiting_setup" || result.state === "pending" || result.state === "retryable") continue;
      }
      this.#s.transaction(() => {
        if (!this.#s.sql.exec("DELETE FROM review_setup_waits WHERE task_id=?",id).rowsWritten) return;
        this.#s.setMeta("pr_review_receipt:"+id, JSON.stringify(result));
        // If the first notice has never been attempted it will render the final state on delivery.
        if (binding?.requestRun && reviewItems(this.#s, binding.requestRun).some(i => i.task === id && i.oneResult)) return;
        const original = binding?.requestRun ? reviewBatchKey(binding.requestRun) : "pr_review_receipt:" + id;
        if (this.#s.rows("SELECT 1 FROM outbox WHERE idem=? AND status IN ('draft','pending') AND started=0",original).length) return;
        const dest = this.#s.rows<{target:string;session:string}>("SELECT w.target,s.id AS session FROM task_where w JOIN tasks t ON t.id=w.task_id JOIN sessions s ON s.session_key=t.session_key WHERE t.id=?",id)[0];
        if (dest) this.#b.enqueue("pr_review_resumed:"+id,dest.session,null,"已处理",undefined,undefined,{target:dest.target});
      });
    }
  }

  async settle(): Promise<void> {
    await this.#resumeReviews();
    this.questionsEnded();
    await this.#refuseOwed();
    await this.#confirm();
    await this.#advance();
    for (const row of this.#s.rows<{ ask: string; task_id: string; question_id: string; attempts: number }>("SELECT * FROM unsettled WHERE next_at <= ? ORDER BY next_at LIMIT 20", Date.now())) {
      let fate: QuestionFate | { state: "unreachable"; error: string };
      try {
        const worker = this.#b.workerOf(String(this.#s.rows<Row>("SELECT worker FROM tasks WHERE id = ?", row.task_id)[0]?.worker ?? ""));
        // One that keeps no record of its questions cannot say: not to be found out.
        fate = worker.decisionOn ? await worker.decisionOn(this.#b.env, row.task_id, row.question_id) : { state: "unknown" };
      } catch (err) {
        fate = { state: "unreachable", error: String(err).slice(0, 300) };
      }
      if (fate.state === "decided") {
        const standing = fate.decision === "allow" ? fate.standing : false;
        this.#closeQuestion(row.ask, { state: fate.decision === "allow" ? "approved" : "refused", ...(standing === undefined ? {} : { standing }) });
      } else if (fate.state === "undecided") {
        // The worker's records are whole and hold no answer: the one that was sent never took effect.
        this.#closeQuestion(row.ask, { state: "withdrawn", reason:this.#s.stops.fenced("task",row.task_id) ? "turn_stopped" : undefined });
      } else if (fate.state === "unknown" || row.attempts + 1 >= SETTLE_ATTEMPTS) {
        // Not to be found out any more. The question is closed as exactly that, never as a guess.
        this.#s.log("question_unsettled", { task: row.task_id, question: row.question_id, why: fate.state, ...("error" in fate ? { error: fate.error } : {}) });
        this.#s.audit("(system)", "task.answer_unverified", { task_id: row.task_id, question: row.question_id, why: fate.state });
        this.#closeQuestion(row.ask, { state: "unknown" });
      } else {
        // Still being waited on, or the worker could not be asked: look again later.
        this.#s.sql.exec("UPDATE unsettled SET attempts = attempts + 1, next_at = ? WHERE ask = ?", Date.now() + Math.min(30_000 * 2 ** row.attempts, 3_600_000), row.ask);
      }
    }
  }

  /**
   * Finds out whether each task whose start was not answered began, by asking its worker
   * whether it has it; a bounded number of times, whatever the model does or can spend.
   * - The worker has it, or has reported on it: it began, and goes on as any task.
   * - The worker never took it, and by saying so has closed it against a start that is still
   *   on its way: it never began and never will. Failed, its place given back, and said.
   * - The worker cannot be asked, to the last attempt: the waiting ends here. Lost, said as not
   *   known whether it began. Nothing more is asked of a worker that does not answer (a stop
   *   whose answer is lost settles nothing), and its place with the tenant is not given back
   *   on a guess: it lapses by its own time limit, which is longer than a sandbox can live, or
   *   is given back when the worker reports an ending after all.
   * No call to the worker is waited for longer than a fixed time.
   */
  async #confirm(): Promise<void> {
    for (const row of this.#s.rows<{ task_id: string; attempts: number }>("SELECT * FROM unconfirmed WHERE next_at <= ? ORDER BY next_at LIMIT 20", Date.now())) {
      const waiting = () => this.#s.rows<Row>("SELECT * FROM tasks WHERE id = ? AND status = 'unconfirmed'", row.task_id)[0];
      const reported = () => this.#s.rows("SELECT 1 FROM task_events WHERE task_id = ? LIMIT 1", row.task_id).length > 0;
      const began = () => {
        this.#s.sql.exec("UPDATE tasks SET status = 'running', updated_at = ? WHERE id = ? AND status = 'unconfirmed'", Date.now(), row.task_id);
        this.#s.turns?.task(row.task_id,"executing","task_accepted");
        this.#s.sql.exec("DELETE FROM unconfirmed WHERE task_id = ?", row.task_id);
      };
      const task = waiting();
      if (!task) {
        this.#s.sql.exec("DELETE FROM unconfirmed WHERE task_id = ?", row.task_id);
        continue;
      }
      if (reported()) {
        began();
        continue;
      }
      let standing: "there" | "none" | "unreachable";
      try {
        // (A worker that is no longer part of the deployment at all cannot be asked: as one that does not answer, not as something that stops everything else.)
        const worker = this.#b.workerOf(String(task.worker));
        standing = worker.standing ? await within(worker.standing(this.#b.env, row.task_id)) : "unreachable";
      } catch {
        standing = "unreachable";
      }
      // Read again after the wait: a report that came meanwhile is what happened.
      if (!waiting()) continue;
      if (standing === "there" || reported()) {
        began();
        continue;
      }
      const last = row.attempts + 1 >= CONFIRM_ATTEMPTS;
      if (standing === "none") {
        await this.#ended(task, "failed", "the worker never took it: it has no record of this task", true);
      } else if (standing === "unreachable" && last) {
        await this.#ended(task, "lost", NOT_KNOWN, false);
      } else {
        this.#s.sql.exec("UPDATE unconfirmed SET attempts = attempts + 1, next_at = ? WHERE task_id = ?", Date.now() + CONFIRM_FIRST_MS * 2 ** (row.attempts + 1), row.task_id);
      }
    }
  }

  /** Ends a task by the Brain's own finding, as a report from its worker would: recorded, said in its conversation, its place given back. */
  /** `kept`: what is kept with the work of why, where that is more than is said of it in the conversation (see #whyNot). */
  async #ended(task: Row, kind: "failed" | "lost", error: string, release: boolean, kept = error): Promise<void> {
    const applied = this.#s.transaction(() => {
      if (!this.#set(String(task.id), kind, { result: JSON.stringify({ error: kept }) })) return false;
      this.#setAside(task);
      this.#s.log(`task_${kind}`, { task: task.id, error });
      this.#s.insertEvent({
        source: "worker",
        source_id: `${task.id}:start`,
        kind: `worker.${kind}`,
        session_key: String(task.session_key),
        principal: { kind: "worker", id: String(task.id), explicit: false },
        text: renderWorkerEvent(task, kind, { error }),
        data: { task_id: task.id, error },
      });
      return true;
    });
    if (!applied) return;
    // Its place with the tenant is given back only where it is certain that nothing runs under it.
    if (release) await this.#b.registry().releaseTaskSlot(String(task.id)).catch(() => undefined);
    await this.#b.wakeBy(Date.now() + 300);
  }

  /**
   * Records that a question is closed and shows it where the question was put. The outcome is kept
   * with the question, so it also holds if the question has not been delivered yet: an unsent one
   * is then not sent at all, and one whose delivery is under way is closed as soon as it lands.
   */
  #closeQuestion(ask: string | undefined, outcome: Outcome): void {
    if (!ask) return;
    // A question ends once: this record is written once and never replaced. Showing it where the
    // question was put can be repeated or fail, but always shows this one ending.
    const closed = this.#s.sql.exec("UPDATE outbox SET closed = ? WHERE idem = ? AND ask IS NOT NULL AND closed IS NULL", JSON.stringify(outcome), ask).rowsWritten;
    const turns = this.#s.turns;
    if (closed && turns) {
      const turn = turns.from("outbox",ask);
      if (turn && turns.get(turn)?.outcome === "waiting_confirmation" && !turns.recordWorkerWait(turn))
        turns.decide(turn,"deciding","wait_resumed");
    }
    this.#s.sql.exec("DELETE FROM unsettled WHERE ask = ?", ask);
    this.showClosed(ask);
  }

  /** Replaces a delivered question by its closed form. Never holds anything up. */
  showClosed(ask: string): void {
    const row = this.#s.rows<{ target: string; receipt: string | null; ask: string | null; closed: string | null; guard: string | null }>("SELECT target, receipt, ask, closed, guard FROM outbox WHERE idem = ?", ask)[0];
    if (!row?.receipt || !row.ask || !row.closed) return;
    // (Shown as closed by drawing it again, with what it asked: where that is said only under a condition, only
    // while the condition holds. Otherwise it stays as it was delivered.)
    const may = row.guard ? this.#b.over(JSON.parse(row.guard) as { connector: string; condition: string; generation: number }[]).then((over) => over === undefined, () => false) : Promise.resolve(true);
    this.#b.waitUntil(
      may.then((yes) => (yes ? this.#b.amend(JSON.parse(row.target) as Target, JSON.parse(row.receipt!) as Receipt, JSON.parse(row.ask!) as ApprovalQuestion, JSON.parse(row.closed!) as Outcome) : undefined)).catch((err) =>
        this.#s.log("question_not_closed", { ask, error: String(err).slice(0, 300) }),
      ),
    );
  }
}

/** What is said in the conversation of a report from work whose words are read only under a condition: that it reported, and nothing of what. */
const GUARDED: Partial<Record<WorkerEventKind, string>> = { result: "finished.", failed: "ended without finishing.", lost: "was lost.", needs_input: "is paused on a question, which has been put to the people here.", progress: "reported how far it is." };

/** Nothing was started, for something that could not be found out just now and may be found out later: whoever keeps the hand-over as a request that waited keeps it waiting. */
export class NotKnownYet extends Error {}

/** Work a reminder hands over refused because one of its items does not hold as it was granted: paused, as a read pauses it. */
export class ItemPaused extends Error {
  constructor(message: string, readonly paused: { repo: string; why: string; source?: string }, readonly feedback?: string) {
    super(message);
  }
}

/** The text counterpart of a structured approval card, including deny-only questions. */
export function approvalPrompt(q: ApprovalQuestion): string {
  const what = q.kind === "command" ? `run this command:\n${q.detail}` : q.detail + ".";
  const how = q.can_approve ? "Reply to this question to say whether the worker may proceed." : "This is too long to show in full, so it cannot be approved. Reply to this question to refuse.";
  return `Task "${q.title}" is paused and needs approval to ${what}\n\n${how}`;
}

/** What a held request would do, in words. Built from the worker's structured report. */
function describeRequest(body: Record<string, unknown>): string {
  return body.source === "proxy" ? `${String(body.summary ?? `${body.action} on ${body.resource}`)}.` : `run this command:\n${String(body.command ?? "")}`;
}

/** Four characters a person can read back without ambiguity (no 0/O, 1/I/L). */
function questionCode(): string {
  const alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  // A reference must not itself answer the question when it appears in a person's reply.
  let code: string;
  do {
    code = [...crypto.getRandomValues(new Uint8Array(4))].map((byte) => alphabet[byte % alphabet.length]).join("");
  } while (readTiedDecision(code, code) !== undefined);
  return code;
}

function renderEnding(task: Row, kind: WorkerEventKind, body: Record<string, unknown>): string {
  const head = `Task ${task.id} "${task.title}"`;
  if (kind === "needs_input") {
    const what = String(body.what ?? describeRequest(body));
    const told = body.delivered ? `The people here have already been asked by the system about this action. Wait for their reply and use answer_task. If the answer is unclear, ask them to clarify by replying to the approval question.` : "The question could not be delivered to anyone here.";
    return `${head} is paused and needs approval to ${what} ${told}`;
  }
  if (kind === "result") return `${head} finished.${readsOf(body.github_reads)} The worker's own summary (unverified): ${clipResult(String(body.text ?? ""))}`;
  if (kind === "failed") return `${head} failed: ${String(body.error ?? "").slice(0, 1_000)}`;
  // The Brain's own finding says why; a worker's report of a lost task means that where it ran stopped under it.
  return typeof body.error === "string" && body.error === NOT_KNOWN ? `${head} was lost: ${NOT_KNOWN}. Tell the person so; do not say that it ran, or that it did not.` : `${head} was lost: it stopped where it was running and could not be restored.`;
}

/**
 * A worker's report, as the model is told of it. With an ending comes what was said to the work
 * while it was under way and did not reach it: told as that, in so many words, so that it is
 * never taken to have been acted on.
 */
function renderWorkerEvent(task: Row, kind: WorkerEventKind, body: Record<string, unknown>): string {
  const told = renderEnding(task, kind, body);
  // Only how many, and when: what they said stays with whoever said it. This goes into the
  // conversation's own record, which everyone there shares.
  const unread = Array.isArray(body.notes_not_read) ? (body.notes_not_read as { at?: unknown }[]) : [];
  if (unread.length === 0) return told;
  const when = unread.map((note) => (typeof note?.at === "number" ? new Date(note.at).toISOString().slice(11, 16) : "")).filter((at) => at !== "");
  return `${told}\n${unread.length === 1 ? "One thing" : `${unread.length} things`} added to it while it was at work could not be confirmed to have reached it before it ended${when.length > 0 ? ` (added at ${when.join(", ")} UTC)` : ""}: take it that the work took no account of ${unread.length === 1 ? "it" : "them"}. Tell the person whose work it was, and ask whether they still want it done${kind === "result" ? ", as something that goes on from this piece" : ""}. Do not repeat here what was added.`
}

/**
 * What the sandbox's own proxy saw of the task's reads of GitHub, in words: counted where the
 * requests went out, not told by the worker. For telling "looked and found none" from "could not
 * look": the first is a search that was read through, complete, and counted none by GitHub.
 */
function readsOf(reads: unknown): string {
  const seen = reads as { search?: { by_status?: Record<string, number>; read?: number; more?: number; none?: number; incomplete?: number }; other?: { by_status?: Record<string, number> } } | undefined;
  if (!seen || typeof seen !== "object") return "";
  const count = (by: Record<string, number> | undefined) => Object.values(by ?? {}).reduce((sum, each) => sum + (Number(each) || 0), 0);
  const bad = (by: Record<string, number> | undefined) => Object.entries(by ?? {}).filter(([status]) => !/^2/.test(status) && status !== "rejected").reduce((sum, [, each]) => sum + (Number(each) || 0), 0);
  const search = seen.search ?? {};
  const searches = count(search.by_status);
  const others = count(seen.other?.by_status);
  if (searches + others === 0) return " (As counted where its requests went out: it read nothing from GitHub's API.)";
  // (Refused or failed, and answered but not complete, are counted apart where the requests went out: neither is in the other.)
  const said = [
    `${searches} search${searches === 1 ? "" : "es"} of issues`,
    `${bad(search.by_status)} refused or failed`,
    `${Number(search.read ?? 0)} page${Number(search.read ?? 0) === 1 ? "" : "s"} of results read`,
    `${Number(search.more ?? 0)} of those with more pages after`,
    `${Number(search.incomplete ?? 0)} answered but not complete`,
    `${Number(search.none ?? 0)} complete with nothing found`,
    `${others} other read${others === 1 ? "" : "s"} (${bad(seen.other?.by_status)} refused or failed)`,
  ];
  return ` (As counted where its requests went out, not as the worker says: ${said.join("; ")}. A search that was refused, failed, not complete, or not read to its last page did not show that there is nothing.)`;
}
