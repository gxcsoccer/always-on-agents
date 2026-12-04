import type { AuthoritySource, ItemChange } from "../connectors/github-scheduled-authority";
import type { ReminderGrant } from "../connectors/types";
/**
 * A worker: somewhere the agent can hand a piece of work to, that takes a while and gives a
 * result back. Every worker is listed in the deployment's configuration (`src/agent.config.ts`);
 * the Brain has none of its own. See docs/design/workers.zh-CN.md.
 *
 * A worker takes work in one of two ways. One that does things in the agent's own name is
 * started (`start`) and reports back by itself. One that does things in a person's name is
 * carried by a connector's tool (`tool`): the Brain keeps what that tool cannot do yet as a
 * request that waits (for the person's authorisation, for the result), and carries it on, as for
 * any such tool. To the model both are the same: a worker to hand a piece of work to.
 */
import type { Env } from "../env";
import type { Scope } from "../events";
import type { Waiting } from "../connectors/types";
import type { QuestionFate } from "./result";

/**
 * What a host knows of the one person a run acts for, for a worker that looks at work before it is
 * written. A run acts for one person in their own conversation and also where several people talk:
 * that there is an actor says nothing of where. Where it is, is told by the scope, the conversation
 * and `shared`.
 */
export interface Actor {
  person: string;
  connector: string;
  origin: Record<string, string>;
  /** Set where they asked in a conversation several people share. */
  shared?: true;
  /** What they wrote in the messages this was asked in, and shortly before: each with the message it is of. */
  said: { ref: number; text: string }[];
  recent: { ref: number; text: string }[];
  /** The messages the ones this was asked in are a direct reply to, each by the message of theirs that replies to it. */
  pointed?: { ref: number; text: string }[];
  /** Identifiers verified in the requester’s conversation for this review only. */
  reviewSelection?: import("../connectors/github-review-targets").ReviewSelection;
  /** Repositories they did not write out, taken as theirs (RFC #236), each by the message it rests on: exactly as decided, never read again out of words. */
  anchors?: { repo: string; ref: number; marks?: { subject: string; revision: number; holder: string }[] }[];
  /** Set where they ask by what a timer was given to do in their name (RFC #228): the only things named by them, and which delegation. */
  delegated?: { names: string[]; timer: string; made: number; /** Item by item, as handed to the run (RFC #257 §24.5); none: set before items were kept. */ grants?: ReminderGrant[]; /** The firing's acting basis, by its id: what the work goes by at every step. */ basis?: string };
  /** The request's repositories as pinned so far, by name to number (RFC #257 §2.2): work handed over goes by the same ones. */
  pins?: Record<string, number>;
  /** The id of the request's acting basis (RFC #257 §24.4): what the work's own steps refer to. */
  basis?: string;
}

/**
 * What a worker says of a new piece of work before it is written: as ever; not to be started (in
 * words for the model, which say whether asking again later may do); or bound to a record of the
 * worker's own, which the Brain keeps with the work and hands back when it is started. The record
 * is something that can be kept as JSON and read again, with a version of its own that the worker
 * checks as it reads it: the Brain only keeps it.
 */
export type Prepared =
  | { kind: "ordinary"; note?: string; handed?: unknown; /** Numbers found for its repositories, to be pinned with the request (RFC #257 §24.4). */ pins?: Record<string, number>; /** Work a reminder hands over: its one plan, each repository (named or carried on) by its item as granted (RFC #257 §24.5). */ reminderPlan?: ReminderGrant[] }
  | { kind: "refused"; reason: string; /** A reminder's item found not to hold as it was granted: to be paused, as a read pauses it (RFC #257 §24.5). */ paused?: { repo: string; why: string; source?: AuthoritySource }; /** The repository the refusal is of, as the comparison that found it says (where one is). */ repo?: string }
  /**
   * `shared`: what the work is bound to is the conversation's, not something lent to the one who
   * asked. Such work need not have one person who asked for it (a timer's run may hand it over).
   * Left out, it is bound for the one person who asked. Either way something may be named to
   * follow it (see `then`); what it says is read, then too, only while what it is bound to stands.
   */
  | { kind: "bound"; record: Record<string, unknown>; shared?: true; note?: string; handed?: unknown; /** Numbers found for its repositories, to be pinned with the request (RFC #257 §24.4). */ pins?: Record<string, number> ; reminderPlan?: ReminderGrant[] }
  /**
   * Not yet: something has to happen first that is not the worker's to do (the person has to
   * authorise something, say), described as a connector's tool describes what it waits for.
   * Nothing is written or started. The Brain keeps the hand-over as a request that waits, puts
   * the way in before the person, and makes this same hand-over again once what is waited for
   * holds: the work is then looked at anew, from the start.
   */
  | { kind: "waiting"; waiting: Omit<Waiting["waiting"], "request">; shared?: true; /** Numbers the look found for its repositories, to be pinned with the request (RFC #257 §24.4). */ pins?: Record<string, number> ; reminderPlan?: ReminderGrant[] };

/** One piece of work, as the Brain hands it over. `id` is the Brain's, kept before the worker is asked: the same id is the same piece of work. */
export interface Work {
  ci?: import("../connectors/github-ci-approval").CiTask;
  review?: import("../connectors/github-review-access").ReviewInput;
  id: string;
  /** Everything the worker needs: it knows nothing of the conversation. */
  brief: string;
  /** What it was called as it was handed over: a few words (for what the worker names after it, a branch say). */
  title?: string;
  /** The worker's own options, as it declares them in `options`. */
  options: Record<string, unknown>;
  /** The scope name of the Brain to report to. */
  brain: string;
  /**
   * What this worker bound the work to when it looked at it before it was written (see
   * `Worker.prepareStart`): kept with the work by the Brain as it was given, and handed back here
   * each time the work is started. The worker's own to read; never the model's, and never part of
   * the options or the brief.
   */
  lend?: unknown;
  /** The one person the Brain established asked for this, where there is one (not whoever is told of its end). A worker that lends a person's own authorisation goes by this. */
  by?: string;
  /**
   * The latest moment the worker may first take this work, fixed when it was first written and
   * the same for every repeat of the start. A worker that would first take it later turns it
   * away, so that how long it can run is bounded from when it was handed over.
   */
  accept_by?: number;
  /**
   * The id of an earlier piece of work of this same worker's, in the same conversation, that
   * ended well: this one goes on from what that one left. The Brain has checked that much; the
   * worker says (by refusing) if what it left can no longer be had.
   */
  continue_from?: string;
  /**
   * Handed over by what a timer was given to do in someone's name (RFC #228): the only repositories it may be on, read
   * and never written; and whether that delegation still stands as of this start.
   */
  delegation?: { names: string[]; live: boolean; /** Its one plan (RFC #257 §24.5): each repository by the identity it is to be read with, checked against the plan as it is to be run. */ items?: { repo: string; repo_id: number; kind: "anonymous" | "chat-bound" | "personal"; under?: string }[] };
  /**
   * How far the tenant lets this piece of work go: how long it may run and how often it may ask
   * the model. Fixed as the work is handed over; a worker that has such bounds of its own goes
   * by these where they are given.
   */
  bounds?: { lifetime_ms?: number; model_calls?: number };
  /**
   * Set where the work carries messages of the conversation it was asked for in, attached by the
   * Brain from its own record (see `Worker.takes_material`). `text`: this work's own, word for
   * word with who wrote each, between fixed words that say what they are; given to the worker's
   * agent beside the brief, as material and never as instructions, and held only for this start:
   * the Brain keeps no copy with the work and reads it again for every start, so a worker keeps
   * none either beyond what its agent's own record of the work comes to hold. Without `text`:
   * the work has none of its own and goes on from work that had.
   *
   * Either way, what the worker keeps of such work (a copy of its files, its agent's record) may
   * hold those words. Before it brings any of that back (to go on from it, or after losing where
   * the work ran) it asks the Brain whether they still stand (`materialStands`, by the work's
   * id), then and not from memory, and brings nothing back unless the answer is yes.
   */
  material?: { text?: string };
}

/**
 * How starting went. Throwing means it is not known whether the worker took the work: the Brain
 * keeps it as not confirmed, and finds out (see `standing`).
 */
export type Started = { state: "started" } | { state: "refused"; error: string; itemChange?: ItemChange };

/**
 * What the Brain kept of a piece of work as it was handed over: what its worker said to keep, and what it was bound to
 * (see `Prepared`). Given to `prepareStart` for work that goes on from it, whether or not it has started yet.
 */
export interface Handed {
  /** What the worker said to keep of it as it looked at it (see Prepared's `handed`): the worker's own. */
  handed?: unknown;
  lend?: unknown;
}

/** Host-observed result for a read-only review. Each adapter obtains this from its own trusted
 * records, independently of the guest report. Only an explicitly unrestricted result may leave. */
export interface ReviewEvidence {
  task: string;
  base: string;
  head: string;
  text: string;
  restricted: boolean;
  /** Optional host category for a withheld source. The connector renders approved codes only. */
  source?: string;
}

/** A host-started worker that can pin both revisions, confine material and verify its result. */
export function pinnedReview(worker: Worker | undefined) {
  const review = worker?.revisionReview;
  if (worker?.start && worker.prepareStart && !worker.tool && review?.pinsRevisions === true && review.confinesMaterial === true && typeof review.readEvidence === "function") return review;
}

export interface Worker {
  /** Declaring this capability commits start to the connector's pinned, read-only input and to
   * controlling material egress. Read from host records for this work ID. Return null if the
   * revisions or the result cannot be verified, and mark every uncleared material source restricted.
   * A guest's own claim about what it inspected never supplies evidence. */
  revisionReview?: {
    pinsRevisions: boolean;
    confinesMaterial: boolean;
    readEvidence(env: Env, task: string): Promise<ReviewEvidence | null>;
  };
  /** Short and lowercase; what a piece of work is recorded under. */
  name: string;
  /** For the model: what this worker is good at, and what it cannot do. */
  description: string;
  /** In whose name it does things: the agent's own, or the person's (who then has to authorise it, in their own conversation). */
  acts_as: "agent" | "person";
  /** Its own parameters, as JSON schema properties (a repository to work in, say). */
  options?: Record<string, unknown>;
  /**
   * Looks at what it is asked to do before anything is written or started: its own options as
   * the model gave them, and where it is asked from. Throws, in words for the model, for what it
   * will not take (an option that is not what it should be, work it does not do from that place).
   */
  accepts?(options: Record<string, unknown>, scope: Scope): void;
  /**
   * For a worker the Brain starts: a look at a new piece of work before anything is written, taken
   * or started, by which the worker may bind it to something it is then allowed (a credential
   * lent for it, say), or turn it away. It may ask others; it takes no place, starts nothing, and
   * notes nothing as begun. Asked once for a piece of work: the same call made again is the work
   * it made, with what was kept then.
   * `by`: the one person the Brain established asked, if one did. `actor`: what the host knows of
   * them where the run acts for one person (through which connector and verified origin, and what
   * they wrote, each with a reference to the message): for the worker to check, never to store whole.
   * `call`: which hand-over this is, the same however often it is made again (also after a wait).
   */
  prepareStart?(env: Env, about: { scope: Scope; sessionKey: string; by: string | null; options: Record<string, unknown>; continueFrom: string | null; earlier?: Handed; review?: Work["review"]; actor?: Actor; call: string; look?: true }): Promise<Prepared>;
  /**
   * Whether what a piece of work was allowed under still stands: by the record kept with it where
   * the worker bound it (see `prepareStart`), and otherwise by whatever the worker itself keeps of
   * the work (`record` is then undefined, and `work` says which it is). Asked before the good end of such work is taken in:
   * where it is "gone", the work is taken as failed, and nothing that was to follow it is done.
   * Throwing means it could not be asked: the report is not taken yet, and comes again.
   */
  holds?(env: Env, record: unknown, work?: { id: string }): Promise<"holds" | "gone">;
  /**
   * When a person's authorisation lent by the record kept with a piece of work was last used for it (a token taken), if
   * ever, and whether it stands as lapsed now: asked as work handed over by what a timer was given to do reports how it
   * ended (RFC #228). Throwing means it could not be asked: the report is not taken yet, and comes again. `forget`: the
   * work has ended, and what was kept of its use is let go.
   */
  lendUse?(env: Env, record: unknown, work: { id: string }, forget?: true): Promise<{ used?: number; lapsed: boolean } | undefined>;
  /**
   * Under what, as a condition one of the connectors answers for, what a piece of work says may be
   * read and said: by the record kept with it, or, where it was bound to nothing, by whatever the
   * worker itself keeps of the work. What such work says is then not told to a run as it comes
   * in: it is read, by a run that asks how the work stands, as text from outside read under that
   * condition is (asked about again before each thing the model is given and each message that
   * goes out, and not kept when the run is over). Nothing for work that needs no such thing.
   */
  guard?(env: Env, record: unknown, work: { id: string }): Promise<{ connector: string; condition: string } | undefined>;
  /**
   * For a worker the Brain starts: it can go on from an earlier piece of its own work that ended
   * well (see `Work.continue_from`), for as long as it keeps what that left. Said to the model
   * with the hand-over tool; a worker that does not say so is never asked to.
   */
  goes_on?: true;
  /**
   * For a worker the Brain starts: it takes messages of the conversation attached to a piece of
   * work (see `Work.material`), gives them to its agent apart from the brief, and asks before it
   * brings back anything it kept of such work. Only such a worker is ever handed any; for any
   * other, what the work needs is said in the brief.
   */
  takes_material?: true;
  /**
   * Hands a piece of work under way something more that its person says, to be taken into account
   * from its next step on. `taken`: the worker has it and will bring it before its agent at the
   * next point where that can be done (taken is not read: what was not read by the time the work
   * ends is said in its ending). `closed`: this run of the work takes no more (it has ended, or is
   * about to); it can be put after it instead. `refused`: it will not take this one, for the
   * reason it gives (too long, too many). The same `note.id` again gets the same answer.
   * Throwing means only that it is not known whether it was taken.
   * A worker without this cannot be told anything once it is at work.
   */
  tell?(env: Env, id: string, note: { id: string; text: string }): Promise<{ state: "taken" } | { state: "closed" } | { state: "refused"; error: string }>;
  /**
   * What became of a note given earlier with `tell`, by its id, without giving anything now:
   * `taken`, `closed` (it was turned away), or `none` (the worker still has its whole record of the work, and never had it). Where it can no longer say (its record is gone), it throws. For finding out
   * after an answer to `tell` was lost and the work has since ended. Needed by any worker that has `tell`.
   */
  told?(env: Env, id: string, noteId: string): Promise<"taken" | "closed" | "none">;
  /** Starts a piece of work. The same `work.id` again is the same piece of work, not a second one. */
  start?(env: Env, work: Work): Promise<Started>;
  /**
   * For a worker carried by a connector's tool: the tool's name. The tool is called with
   * `{ brief, continue_from }` (`continue_from`: the id of an earlier piece of work of this
   * worker to go on with, or null) and is marked `hands_to` with this worker's name. The worker
   * is there for a person wherever that tool is.
   */
  tool?: string;
  /**
   * Stops a piece of work, for those that can be stopped. Says which it was: the work itself
   * has stopped, or only the waiting for it here (it may go on over there).
   */
  cancel?(env: Env, id: string): Promise<"stopped" | "no_longer_waited_for">;
  /**
   * For a worker that asks people to approve things: passes on a person's decision on one
   * question of one piece of work. `standing`: allowed for the rest of that piece of work, where
   * the question was one that may be. Says what the worker then holds as decided (the first
   * answer to a question stands). Throwing means it is not known whether it arrived.
   */
  answer?(env: Env, id: string, decision: "allow" | "deny", reason: string, question: string, standing: boolean): Promise<{ ok: true; decision: "allow" | "deny"; standing?: boolean } | { ok: false; error: string }>;
  /** How one such question ended, by the worker's own record: asked when an answer's arrival is not known. */
  decisionOn?(env: Env, id: string, question: string): Promise<QuestionFate>;
  /**
   * Whether the worker has this piece of work at all, settled as it is asked: "there" once it has
   * taken it (whatever has become of it since: it reports that itself); "none" if it never did,
   * and then it must never take it: a start under this id that arrives later is turned away.
   * Asked when a start was not answered. Throwing means it could not be asked.
   */
  standing?(env: Env, id: string): Promise<"there" | "none">;
}
