import { type PublicAttempt, matchPublicCode, unusedPublicCode, publicAuthEnabled } from "../public-authorization";
import type { SendAttempt } from "./github-approved-write";
import { heldOff } from "./github-rate-limit";
export { heldOff } from "./github-rate-limit";
import type { RunReference } from "../run-panel";
import { workflowPlaceVisible } from "./github-viewer";
import { liveLinkGeneration } from "../person-links/lookup";
import type { ViewerAttribution } from "../person-identity";
import { teamWorkflowsEnabled } from "../env";
import { queueRevocation, hasQueuedRevocation, deliverRevocation, retryRevocations, deliveredImpact, queueGrantResume, resumeGrantDependents } from "./github-revoke-impact";
import type { Affects, GrantImpact } from "../workflow-types";
import { freezeOperation, recheckOperation, readOperation } from "./github-high-dispatch";
import { runLowWrite, type LowKey } from "./github-write-dispatch";
import { permitsGithubRead, type ReadEntry } from "./github-dispatch";
import { shadow } from "../connector-shadow";
import { signedPayload } from "./github-signed-commit";
import { observeOrdinary } from "./github-authority-shadow";
import { sendApprovedWrite, type OperationReceipt, type RequestedWrite, type WriteTicket } from "./github-approved-write";
import type { OperationRequest, PersonalRoute } from "./github-operation";
import { recheckAndClaim } from "./github-prewrite";
/**
 * GitHub as the person: what the agent does on GitHub in a person's own name, where they ask for
 * it in a chat, under an authorisation they gave the deployment's GitHub App themselves.
 *
 * This plugs into a chat connector (see `Connector.serves`): the chat says who the person is, and
 * this adds something the agent can do for them: opening an issue, and commenting on one (or on
 * a pull request).
 *
 * What the person gives is a user access token of the App. It can do whatever the App may do,
 * wherever the person may: more than opening issues. What keeps it to that is this code, which
 * makes one write, to one of two fixed routes, with a title and a body, or a body; the token is kept in the person's
 * grant object, sealed, and is used there and nowhere else. See
 * docs/design/github-as-the-person.zh-CN.md.
 */
import { isCommitId } from "../git-object-id";
import { publishedFindings, publishReview, reconcileAppReview, removeReviewComment, resumeReview, reviewExecutorName, type InstallationClaim } from "./github-review-executor";
import type { ReviewBinding } from "./github-review-access";
import type { Findings, ReviewReceipt } from "./github-pr-review";
import { githubFetch, type CallMeta } from "./github-call";
import { DurableObject } from "cloudflare:workers";

import { within } from "../brain/repo-intent";

import type { Env } from "../env";
import { type InboundEvent, type Scope, parseScope, scopeName } from "../events";
import { registry } from "../registry";
import { chatFactsFor, personInChat } from "./feishu-api";
import { chatIs, standsInChat } from "./feishu-docs";
import { searchOf } from "./github-search";
import { attributeMembers, editEventsSince, type EditKind, eventOf, labelPath, linkEvent, type MemberState, membersOf, normal, revertibleOne } from "./github-edits";
import { WRITE_TIMEOUT_MS } from "./github-pulls";
import { type Ours, type PullFacts, type PullState, type Why, type Wrote, bodyWith, differences, draftPull, fromBranch, judge, owned, patchPull, postPull, readPull, stateOf, whyNot } from "./github-pulls";
import { challengeOf, grantsKey, lifetime, open, random, seal } from "./feishu-grant";
import { inert, retryAt } from "./github";
import { repositoryCandidates, type RepositoryDiscovery } from "./github-discovery";
import { publicRepoId } from "./github-public";
import { githubTokenFor } from "./github-app";
import { ciFacts } from "./github-ci";
import { type Attributed, type Get, type Standing, type Targets, MAX_TARGETS, SKEW_MS, attribute, eventsSince, getWith, lower, presentOf, pullOf, reviewerFacts, sendReviewers, standingOf, takeBack } from "./github-reviewers";
import { type ConnectorTool, type Holds, type Invitation, type ToolContext, type Waiting, type WriteTuple } from "./types";

const AUTHORIZE = "https://github.com/login/oauth/authorize";
const TOKEN = "https://github.com/login/oauth/access_token";
const API = "https://api.github.com";
const INVITATION_TTL_MS = 10 * 60_000;
/** How long whoever came back through an invitation has to say that the account is to be used. */
const CONFIRM_MS = 5 * 60_000;
/** How long an invitation is kept after its time: for as long as a request could still wait on it. */
const INVITATION_KEPT_MS = 60 * 60_000;
const MAX_INVITATIONS = 100;
const MAX_PUBLIC_HOLDS = 96;
const MAX_PUBLIC_HOLDS_PER_CARD = 8;
const MAX_PUBLIC_CANCELLATIONS = 128;
/** One limit for the whole of a request, whatever it waits on. */
const LIMIT_MS = 60 * 60_000;
const KEPT_AFTER_MS = 2 * 60 * 60_000;
const EXPIRY_MARGIN_MS = 60_000;
const MAX_OPS = 30;
/** How many commits of a work's branch are kept with its opening (the latest). */
const MAX_HEADS = 50;
/** The kinds of step of a draft pull request (see Op.kind). */
const PULL_KINDS = new Set(["pull", "pull_edit", "pull_ready", "pull_undo"]);

/**
 * How far a step of a pull request got (the design's state machine): planned (nothing sent); maybe_sent (written down
 * just before it is sent); confirmed or differs (read and judged); unconfirmed (sent, and not judged yet); refused
 * (nothing written). Only the moves in TRANSITIONS are made.
 */
export type Log = "planned" | "maybe_sent" | "unconfirmed" | "confirmed" | "differs" | "refused" | "presumed_unwritten" | "uncertain";
export const TRANSITIONS: Record<Log, Log[]> = {
  // (planned → confirmed: found already as planned, nothing sent; the step changed nothing.)
  planned: ["maybe_sent", "refused", "confirmed"],
  // (maybe_sent → uncertain: sent, never heard back, and never to be told apart before its time ran out: RFC #243.)
  maybe_sent: ["confirmed", "differs", "unconfirmed", "refused", "presumed_unwritten", "uncertain"],
  // (unconfirmed → presumed_unwritten: never confirmed, and seen as it was before past LAND_MS. Presumed by us, not said
  // by GitHub: a write that lands later still can, and is accepted as a risk; see the design.)
  // (unconfirmed → uncertain: a request for reviews never answered, and never to be told apart: may have been written,
  // never taken back. Its own, see RFC #243.)
  unconfirmed: ["confirmed", "differs", "presumed_unwritten", "uncertain"],
  confirmed: [],
  differs: [],
  refused: [],
  presumed_unwritten: [],
  uncertain: [],
};
/** Whether a step may go from one to the other: by the table, and nothing else. */
export function forward(from: Log | undefined, to: Log): boolean {
  return from === undefined || from === to || TRANSITIONS[from].includes(to);
}
const stageOf = (log: Log): Op["stage"] => (log === "planned" ? "asked" : log === "maybe_sent" ? "posting" : log === "unconfirmed" || log === "uncertain" ? "lost" : log === "refused" || log === "presumed_unwritten" ? "failed" : "posted");
/** Not settled: sent, or perhaps sent, and not judged yet. Nothing else is done on its line until it is (the design's invariant 6). */
const unsettled = (op: Op) => op.log === "maybe_sent" || op.log === "unconfirmed";
/**
 * How long after a write was sent it may still land, where GitHub never said it took it. GitHub gives a write of a pull
 * request no id to ask about it by, so "never landed" cannot be told from "may still land" but by time: a request is
 * waited on for WRITE_TIMEOUT_MS, and this is well beyond it. Until then a step seen as it was before is not known yet.
 */
export const LAND_MS = 5 * 60_000;
/** How long one not known is looked at again before it is uncertain for good (RFC #243): every state has its end. */
export const SETTLE_WITHIN_MS = 24 * 3_600_000;
/**
 * Whether a word of what a request for reviews came to is owed where it was asked: settled as asking someone in the
 * person's name, after the call that made it had answered (or after it ended without answering), and not told yet. Read
 * from the record as it is, never kept apart from it, so that it cannot be lost between two writes.
 */
const owesWord = (op: Op): boolean => op.kind === "reviewers" && (op.log === "confirmed" || op.log === "differs") && op.rv?.pending === true && !op.rv.told && Date.now() < (op.sent_at ?? op.created_at) + SETTLE_WITHIN_MS && Object.values(op.rv.attributed?.users ?? {}).concat(Object.values(op.rv.attributed?.teams ?? {})).some((each) => each.as === "ours");
const mayStillLand = (op: Op, now = Date.now()) => !op.accepted && now < (op.sent_at ?? now) + LAND_MS;
/** Taken back by asking (the design's invariant 3): done by this itself, judged done as planned, with a state to go back to, not taken back yet. */
const undoable = (op: Op): boolean =>
  op.kind === "labels" || op.kind === "assignees"
    ? !op.undone && Object.values(op.edit?.attributed ?? {}).some((each) => each.as === "ours")
    : op.kind === "reviewers"
    ? (op.log === "confirmed" || op.log === "differs") && !op.undone && Object.keys(oursOf(op).users).length + Object.keys(oursOf(op).teams).length > 0
    : (op.kind === "pull" || op.kind === "pull_edit" || op.kind === "pull_ready") && op.log === "confirmed" && op.changed === true && !op.undone && op.after !== undefined && (op.kind === "pull" || op.before !== undefined);
/** A request for reviews' own targets (each with the event that shows it): only those may be taken back. */
const oursOf = (op: Op): { users: Record<string, number>; teams: Record<string, number> } => ({
  users: Object.fromEntries(Object.entries(op.rv?.attributed?.users ?? {}).flatMap(([target, each]) => (each.as === "ours" ? [[target, each.event]] : []))),
  teams: Object.fromEntries(Object.entries(op.rv?.attributed?.teams ?? {}).flatMap(([target, each]) => (each.as === "ours" ? [[target, each.event]] : []))),
});
/** Made under this giving of the authorisation, as this account. */
const sameGiving = (op: Op, of: { generation: number; mark: string; account: number }) => op.generation === of.generation && op.mark === of.mark && op.account === of.account;
/** What a line of work is known by for good: an opening that may have been sent (how a line never opens twice). Kept always, and apart from the room kept for other steps. */
const identity = (op: Op) => op.kind === "pull" && op.log !== undefined && op.log !== "planned" && op.log !== "refused";
/**
 * Whether a kept one may be let go (the design's rule of keeping): its time long past; not what a line is known by; not
 * unsettled, nor anything an unsettled one needs to be settled (what it is of, what it takes back); nor a step that can
 * still be taken back.
 */
const evictable = (key: string, op: Op, now: number, needed: Set<string>) => now >= op.deadline + KEPT_AFTER_MS && !identity(op) && !unsettled(op) && !undoable(op) && !needed.has(key);
/** A taking back: always able to begin, so not counted in the room (it is what frees it); let go once its time is long past and it is settled. */
const undoReceipt = (op: Op) => op.kind === "pull_undo";
/** What the unsettled ones among these need kept, to be settled. */
const neededBy = (kept: [string, Op][]) => new Set(kept.filter(([, each]) => unsettled(each)).flatMap(([, each]) => [each.opened, each.undoes].filter((one): one is string => typeof one === "string")));

/** What taking something back came to. (unconfirmed: a pull request's step was asked to be put back, and reading it back after did not show it so.) */
export type UndoAnswer = { state: "undone" | "already" | "none" | "nothing_left" | "unverifiable" | "changed" | "unauthorised" | "later" | "no_access" | "moved" | "unknown" | "failed" | "refused" | "unconfirmed" | "presumed_unwritten" | "abandoned" | "uncertain" | "withdrawn" | "not_yet" | "late"; op?: Op; why?: Why; detail?: string; check?: string; kind?: Op["kind"]; removed?: Targets; kept?: { target: string; why: string }[]; items?: string[]; /** A change of labels or assignees taken back: which way the change itself went. */ verb?: "add" | "remove"; /** Each name's state, the names left out where they may not be said (see undoReply). */ steps?: { name?: string; step: UndoStep }[]; stopped?: string };

/**
 * The last check before a write in a person's name is sent (RFC #257 §4.2, §4.3, §24.4): the identity rule bound to the
 * request, then the place and the person there. Called by the executor at its send boundary, just before the first
 * request that changes anything on GitHub, and again before each step not sent yet. "work": a step of sandbox work the
 * person was lent their authorisation for (its own checks govern it: the hand-over's basis, and the lend's giving).
 */
export type Recheck = () => Promise<"yes" | "no" | "later">;
type WorkCheck = { work: Recheck };

/** An attempt at a step the Brain gave its "go" to, by its id: claimed here (when), or given up (see GithubGrant.attempt). */
const ATTEMPT = "attempt:";

/**
 * Claims a planned step inside the claim's transaction (see #claimAndSend): only one still planned (not let go, ended
 * or claimed meanwhile) becomes maybe_sent, with the time of the claim; with the wake-up that settles it, where it is to have one.
 */
async function claimPlanned(txn: DurableObjectTransaction, key: string, at: number, more: Partial<Op> = {}, wake = false): Promise<boolean> {
  const now = await txn.get<Op>(key);
  if (!now || now.log !== "planned") return false;
  await txn.put(key, { ...now, ...more, log: "maybe_sent", stage: stageOf("maybe_sent"), sent_at: at } satisfies Op);
  if (wake) {
    const settle = at + LAND_MS;
    const set = await txn.getAlarm();
    if (set === null || set > settle) await txn.setAlarm(settle);
  }
  return true;
}

/** What a step of a draft pull request came to. */
export type PullAnswer =
  | { state: "done"; number: number; url: string; already?: true; check: "confirmed" | "differs" | "unconfirmed"; differs?: string[] }
  | { state: "refused"; why: Why; number?: number; url?: string; detail?: string }
  | { state: "unknown" | "unauthorised" | "later" | "changed" | "no_access" | "failed" | "full" | "none" | "presumed_unwritten" | "abandoned" | "withdrawn" | "not_yet" | "late" };

/** One request for reviews (RFC #243), as it is kept. */
export interface ReviewersRecord {
  /** Who it was asked for, as it was first asked; then, frozen as it is claimed, who it is sent for. */
  asked: Targets;
  targets?: Targets;
  condition: "none" | "no_reviewer";
  /** The one batch of a request or a firing it is for, on this pull request (§2 I1). */
  batch: string;
  /** As the pull request stood just before it was claimed. */
  before?: Standing;
  author?: string;
  node_id?: string;
  skipped?: { target: string; why: string }[];
  /** Who GitHub said was requested, answering it; and when it answered. */
  present?: Targets;
  answered_at?: number;
  attributed?: { users: Record<string, Attributed>; teams: Record<string, Attributed> };
  /** Why nothing was sent, where it ended so with nothing to do (the condition did not hold, say). */
  nothing?: string;
  /** Where what came of it is said, frozen as it was asked: the conversation, and the place in it. */
  say?: { session: string; target?: string; /** Done by what this reminder was given to do: said by the system, in its words, always. */ timer?: string };
  /** Answered while not settled yet (the person was told it was not known), so what it comes to is owed them. */
  pending?: true;
  /** Told where it was asked, once it is there (whether a word is owed is read from the record: see owesWord). */
  told?: true;
}

/** What a request for reviews is answered. */
export type ReviewersAnswer =
  | { state: "done"; number: number; url: string; check: "confirmed" | "differs"; ours: string[]; others: { target: string; why: string }[]; unknown: string[]; skipped: { target: string; why: string }[]; nothing?: string }
  | { state: "refused"; why: string; detail?: string }
  | { state: "unknown" | "uncertain" | "later" | "not_yet" | "changed" | "unauthorised" | "no_access" | "full" | "batch" | "busy" | "none" | "presumed_unwritten" | "abandoned" | "withdrawn" | "closed" | "merged" | "no_pull" | "pending" };

/** A request for reviews answered from what is written down of it. */
export function reviewersAnswerFrom(op: Op): ReviewersAnswer {
  const rv = op.rv;
  if ((op.log === "confirmed" || op.log === "differs") && op.pull && rv) {
    const at = { ...(rv.attributed?.users ?? {}), ...Object.fromEntries(Object.entries(rv.attributed?.teams ?? {}).map(([t, a]) => [`team:${t}`, a])) };
    const ours = Object.entries(at).flatMap(([t, a]) => (a.as === "ours" ? [t] : []));
    const others = Object.entries(at).flatMap(([t, a]) => (a.as === "satisfied" ? [{ target: t, why: a.why as string }] : a.as === "not_there" ? [{ target: t, why: "not_there" }] : a.as === "unknown" && a.why === "not_listed" ? [{ target: t, why: "not_listed" }] : []));
    const unknown = Object.entries(at).flatMap(([t, a]) => (a.as === "unknown" && a.why !== "not_listed" ? [t] : []));
    return { state: "done", number: op.pull.number, url: op.pull.url, check: op.log, ours, others, unknown, skipped: rv.skipped ?? [], ...(rv.nothing ? { nothing: rv.nothing } : {}) };
  }
  if (op.log === "uncertain") return { state: "uncertain" };
  if (op.log === "presumed_unwritten") return { state: "presumed_unwritten" };
  if (op.log === "refused") return op.ended === "refused" ? { state: "refused", why: op.why ?? "not_accepted", ...(op.detail ? { detail: op.detail } : {}) } : { state: (op.ended === "nothing_left" ? "none" : (op.ended as ReviewersAnswer["state"])) ?? "none" } as ReviewersAnswer;
  if (op.log === "unconfirmed" || op.log === "maybe_sent") return { state: op.accepted ? "pending" : "unknown" };
  return { state: "unknown" };
}

/** What a step of a pull request is answered, from what is written down of it (and frozen so in its receipt). */
function pullAnswerFrom(op: Op): PullAnswer {
  if ((op.log === "confirmed" || op.log === "differs") && op.pull) return { state: "done", number: op.pull.number, url: op.pull.url, check: op.log, ...(op.changed ? {} : { already: true as const }), ...(op.differs?.length ? { differs: op.differs } : {}) };
  if (op.log === "presumed_unwritten") return { state: "presumed_unwritten" };
  if (op.log === "refused" && op.ended === "abandoned") return { state: "abandoned" };
  // (Its time up before it was claimed: nothing was sent. Said as that.)
  if (op.log === "refused" && op.ended === "failed" && op.why === "late") return { state: "late" };
  if (op.log === "refused") return op.ended === "refused" || op.ended === undefined ? { state: "refused", why: (op.why as Why | undefined) ?? "not_accepted", ...(op.pull ? { number: op.pull.number, url: op.pull.url } : {}), ...(op.detail ? { detail: op.detail } : {}) } : ({ state: op.ended === "nothing_left" ? "none" : op.ended } as PullAnswer);
  // Taken by GitHub, by its word, and not read back yet: said so, with which it is.
  if (op.log === "unconfirmed" && op.accepted && op.pull) return { state: "done", number: op.pull.number, url: op.pull.url, check: "unconfirmed" };
  return { state: "unknown" };
}

/** What a taking back is answered, the same way; with what kind of step it takes back (all its saying needs). */
function undoAnswerFrom(op: Op, kind: Op["kind"] | undefined): UndoAnswer {
  const with_ = { ...(kind ? { kind } : {}), ...(op.rv_undo ? { removed: op.rv_undo.removed, kept: op.rv_undo.kept } : {}) };
  if (op.log === "confirmed") return { state: op.changed ? "undone" : "already", ...with_ };
  if (op.log === "differs") return { state: "unconfirmed", check: "differs", ...(op.differs?.length ? { detail: op.differs.join(" and ") } : {}), ...with_ };
  if (op.log === "presumed_unwritten") return { state: "presumed_unwritten", ...with_ };
  if (op.log === "uncertain") return { state: "uncertain", ...with_ };
  if (op.log === "refused" && op.ended === "abandoned") return { state: "abandoned", ...with_ };
  if (op.log === "refused" && op.ended === "failed" && op.why === "late") return { state: "late", ...with_ };
  if (op.log === "refused") return op.ended === "refused" || op.ended === undefined ? { state: "refused", why: (op.why as Why | undefined) ?? "changed", ...(op.detail ? { detail: op.detail } : {}), ...with_ } : ({ state: op.ended === "later" ? "later" : op.ended === "full" ? "failed" : op.ended, ...with_ } as UndoAnswer);
  return { state: op.log === "unconfirmed" ? "unconfirmed" : "unknown", ...with_ };
}

/** Of the pull request at that link: by repository and number, whatever the case it is written in. */
const samePull = (op: Op, url: string) => (op.pull?.url ?? "").toLowerCase() === url.toLowerCase();

/** Within the reach of whoever asks: in the conversation it was asked in (and, where that kept which part of it, that part), or anywhere where that is their own chat. */
const inReach = (op: Op, brain: string, session: string, anywhere: boolean) => anywhere || (op.brain === brain && (op.session === undefined || op.session === session));
const MAX_TITLE = 256;
const MAX_BODY = 30_000;
/** How many pages of an issue's comments are gone through to find one again. */
const FIND_PAGES = 10;
/** How many pieces of work may be lent it at a time. */
const MAX_LENT = 50;

/** A person as the chat connector verified them, in one tenant. */
interface Who {
  tenant: string;
  chat_app_id: string;
  tenant_key: string;
  open_id: string;
}

/**
 * One issue asked for: what is to be created, fixed as it is first asked for, and how far it got.
 * "asked": nothing sent. "posting": about to be sent, or sent and not heard back. "posted": it is
 * there. "lost": it may or may not be there. "failed": it is certainly not there.
 */
export interface Op {
  repo: string;
  /** The repository by GitHub's own number: a name can come to mean another one. */
  repo_id: number;
  private: boolean;
  title: string;
  body: string;
  stage: "asked" | "posting" | "posted" | "lost" | "failed";
  why?: string;
  issue?: { number: number; url: string };
  /**
   * A comment, not an issue (none: an issue, as every one kept before there were comments). On which issue or pull request, by its number.
   * Or a step of a draft pull request opened from work in their name (docs/design/draft-prs.zh-CN.md): its opening
   * ("pull"), an update of its title and text ("pull_edit"), its marking ready ("pull_ready").
   */
  kind?: "comment" | "pull" | "pull_edit" | "pull_ready" | "pull_undo" | "reviewers" | "labels" | "assignees" | "set_undo";
  /** A change of an issue's labels or assignees (RFC #257 §5; see Edit and github-edits.ts). */
  edit?: Edit;
  /** A taking back of such a change, name by name (see #undoSet): each name's own state, the one record a retry reads. */
  steps?: Record<string, UndoStep>;
  /** A request for reviews' (RFC #243): what it asks for, and how it came out, target by target. */
  rv?: ReviewersRecord;
  /** A taking back of one: who was taken back, and who was left, with why. */
  rv_undo?: { removed: Targets; kept: { target: string; why: string }[] };
  number?: number;
  /** What it is a comment on, as the person's own token saw it just before it was sent. */
  target?: { title: string; url: string };
  comment?: { id: number; url: string };
  /** The pull request a step is of, once it is known: by its number and link. */
  pull?: { number: number; url: string };
  /** An opening's: the work's branch, the base it is opened into, and every commit the work pushed there that GitHub took. */
  branch?: string;
  base?: string;
  heads?: string[];
  /** A later step's: the key of the opening it is of (whose line's mark and rule of what is ours it goes by). */
  opened?: string;
  /** An opening's: the line of work it is of (its mark is the line's, the same for every try). */
  line?: string;
  /** How far a step of a pull request got: only ever forward (see Log). */
  log?: Log;
  /** That this step itself changed the pull request (not found already so): only such a one is taken back. */
  changed?: true;
  /** A step's: the pull request as it was found just before (none for an opening), and as the step plans it to be. */
  before?: PullState;
  after?: PullState;
  /** When it was sent (written down just before), and that GitHub said it took it. */
  sent_at?: number;
  accepted?: true;
  /** Where it ended in nothing written: what it is answered (and, for a refusal, why: in `why`). */
  ended?: "refused" | "changed" | "no_access" | "failed" | "later" | "none" | "full" | "nothing_left" | "abandoned" | "withdrawn" | "closed" | "merged" | "no_pull";
  /** A taking back's: what kind of step the one it takes back is (kept with its answer: what it is said to have done goes by it). */
  target_kind?: Op["kind"];
  /** Where it was judged to differ: in what. And where it was refused, more of why. */
  differs?: string[];
  detail?: string;
  /** A taking back's: the step it takes back, chosen as it was first asked. */
  undoes?: string;
  /** A step of a pull request's place in the order steps were begun, here (never by the clock): the latest is taken back first. */
  seq?: number;
  /** The piece of work a step was asked from, where it was. */
  task?: string;
  /** Taken back at the person's word (the issue closed, the comment deleted), and when. */
  undone?: { at: number };
  created_at: number;
  deadline: number;
  generation: number;
  /** The GitHub account it was sent as, by number, once it was sent. */
  account?: number;
  /** Which giving of the authorisation it was sent under (see Stored.grant.mark): it is taken back only under that one. */
  mark?: string;
  /** The conversation it was asked in, by the scope name of its Brain. */
  brain?: string;
  /** The run it was asked in, and the conversation within the Brain: exactly the same thing asked for again is that one thing (see `begin`). */
  run?: string;
  session?: string;
  /**
   * 2: asked for since things are done at once in the person's name (RFC #170), with nothing put before them first.
   * One kept from before has none: it is sent only where it was approved on a card as an account, and as that account.
   */
  v?: 2;
  /**
   * Kept by ops from when what was done in a person's name was first put before them on a card. None is made any
   * more; one still undecided is never sent (see #post).
   */
  confirm?: { state: string; account?: number };
}

/**
 * A change of labels or assignees, as set membership (RFC #257 §5): what was asked (`verb`, `items`, as given); frozen
 * under the issue's lock, what was there just before (`before`) and what would change (`targets`), with what was left
 * out and why (`skipped`); what GitHub's answer to the one write showed (`present`, when it answered); and, name by name,
 * whose doing it was (`attributed`). `nothing`: it was already so. `handle`: what it is taken back by.
 */
export type Edit = { verb: "add" | "remove"; items: string[]; before?: string[]; targets?: string[]; skipped?: { target: string; why: string }[]; present?: string[]; answered_at?: number; attributed?: Record<string, MemberState>; nothing?: "already" | "none_left"; handle?: string };
/** One name of a taking back: not sent yet; claimed and being sent; done (and seen so); left, with why; to be tried again; sent and not known. */
export type UndoStep = { state: "planned" | "sending" | "done" | "kept" | "retry" | "unknown"; why?: string; /** Of one that cannot be verified, why, where known: the authorisation it was made under is gone; or no evidence could be had in time. */ cause?: "authorisation" | "evidence"; sent_at?: number; /** The event GitHub records it by, where it was linked to it: claimed by it, never by another op. */ event?: number };

/**
 * What the person is told of a taking back of a change of labels or assignees (RFC #257 §22, the one table): a pure
 * function of each name's state, with names where they may be said (a count where not), and of why the rest stopped,
 * where it did. Three parts and nothing else: what is confirmed taken back; what is not confirmed (sent and not known,
 * or not to be verified, each with its cause only where known); what was left as it is, and why; and whether asking
 * again may do more. Never anything it does not know.
 */
export function undoReply(steps: { name?: string; step: UndoStep }[], opts: { verb?: "add" | "remove"; already?: boolean; stopped?: string } = {}): Record<string, unknown> {
  const back = opts.verb === "add" ? "taken off again" : opts.verb === "remove" ? "put back" : "changed back";
  const list = (of: { name?: string }[]) => (of.every((each) => each.name !== undefined) ? of.map((each) => each.name).join(", ") : `${of.length} of them`);
  const named = steps.every((each) => each.name !== undefined);
  const done = steps.filter((each) => each.step.state === "done");
  const unknown = steps.filter((each) => each.step.state === "unknown" || each.step.state === "sending");
  const unverifiable = steps.filter((each) => each.step.state === "kept" && each.step.why === "unverifiable");
  const left = steps.filter((each) => each.step.state === "kept" && each.step.why !== "unverifiable");
  const retry = steps.filter((each) => each.step.state === "retry" || each.step.state === "planned");
  const leftWhy: Record<string, string> = { changed_since: "changed again since, by someone", already_so: "already as it was, but not by this", unattributed: "back as it was, whose doing not known", no_triage: "GitHub did not let the person change it back", not_accepted: "GitHub's answer does not show it changed back", failed: "it cannot be changed back from here" };
  const causeOf = (each: { step: UndoStep }): string | undefined => (each.step.cause === "authorisation" ? "the authorisation it was made under is no longer the one in place" : each.step.cause === "evidence" ? "GitHub could not be read to find out in time" : undefined);
  const parts: string[] = [];
  if (opts.already) parts.push("This was already gone through; nothing more was sent.");
  if (done.length) parts.push(`Taken back as the person: ${list(done)}${named ? ` (${back})` : ""}.`);
  if (unknown.length) parts.push(`Not confirmed yet whether taken back (sent; GitHub's answer was not had): ${list(unknown)}. Say it is not known yet; asked again later, it is said.`);
  if (unverifiable.length) {
    const causes = [...new Set(unverifiable.map(causeOf).filter((each): each is string => each !== undefined))];
    parts.push(`Whether taken back cannot be confirmed: ${list(unverifiable)}${causes.length ? ` (${causes.join("; ")})` : ""}. Do not say it was or was not.`);
  }
  if (left.length) parts.push(named ? `Left as it is: ${left.map((each) => `${each.name} (${leftWhy[each.step.why ?? "failed"] ?? each.step.why})`).join("; ")}.` : `Left as it is: ${left.length} of them.`);
  if (retry.length) parts.push(`Not taken back yet: ${list(retry)}. They can ask again${opts.stopped ? "" : " in a little while"}.`);
  if (opts.stopped) parts.push(`The rest stopped: ${opts.stopped}.`);
  return {
    undone: done.length > 0,
    ...(opts.already ? { already: true } : {}),
    ...(named ? { taken_back: done.map((each) => each.name) } : { taken_back_count: done.length }),
    ...(unknown.length + unverifiable.length ? { not_confirmed: named ? [...unknown, ...unverifiable].map((each) => each.name) : unknown.length + unverifiable.length } : {}),
    ...(retry.length ? { may_ask_again: true } : {}),
    note: parts.join(" ") || "Nothing of this change was taken back from here.",
  };
}

/** Why the rest of a taking back stopped, in words, where it did (the authorisation, the repository, GitHub busy): never a guess. */
export function undoStopped(code: string): string | undefined {
  if (code === "withdrawn") return "the message this request rests on was taken back or changed since";
  if (code === "not_yet") return "it could not be confirmed just now that the request still stands; nothing more was sent, and what is left can be asked again in a little while";
  if (code === "changed" || code === "unauthorised") return "the person's GitHub authorisation is not the one the change was made under any more";
  if (code === "no_access") return "the person cannot see or change that repository any more";
  if (code === "moved") return "that name no longer means the repository the change was made in";
  if (code === "unverified") return "which repository that name means could not be verified just now (GitHub answered with a redirect, which is not followed); what is left can be asked again in a little while";
  if (code === "paused") return "GitHub could not be asked just now (busy or limiting requests); what is left can be asked again in a little while";
  return undefined;
}

/** One answer of a read, as both ways of reading give it (see github-read.ts shaped): its status, its body, and whether GitHub was holding it off. */
export type ReadAnswer = { status: number; body: unknown; pagination?: { more: boolean; last?: number }; limited?: true; retryAt?: number };

/** One answer of a read, read once: its status, its JSON body, and whether it was held off. */
export async function readAnswer(response: Response): Promise<ReadAnswer> {
  const body = await response.json().catch(() => null);
  if (!heldOff(response, body)) {
    const link = response.headers.get("link");
    if (!link) return { status: response.status, body };
    const more = /;\s*rel=["']?next\b/i.test(link);
    const last = /<([^>]+)>;\s*rel=["']?last\b/i.exec(link);
    let page: number | undefined;
    if (last) {
      try { page = Number(new URL(last[1]).searchParams.get("page")); } catch { /* unknown page */ }
    }
    return { status: response.status, body, pagination: { more, ...(page && Number.isSafeInteger(page) && page > 1 ? { last: page } : {}) } };
  }
  const until = retryAt(response, "");
  return { status: response.status, body, limited: true, ...(until ? { retryAt: until } : {}) };
}

/** Until when GitHub's answer holds it off (a rate limit, by GitHub's own word), whatever its status; undefined where it does not. */
async function limited(response: Response): Promise<number | undefined> {
  if (response.status !== 403 && response.status !== 429) return undefined;
  return retryAt(response, await response.clone().text().catch(() => ""));
}


type PublicReceipt = {nonce: string; generation: number; entry: string; result: "installed" | "another" | "obsolete"};

/** Opaque OAuth state sealed for one grant owner and one nonce; anonymous opens use no storage slots. */
interface PublicVisit {
  parent: string;
  entry: string;
  generation: number;
  expires_at: number;
  verifier: string;
  personName: string;
  chatName: string;
}
type ReturnedVisit = Pick<PublicVisit, "verifier" | "expires_at"> & { redirect: string; public: PublicAttempt };
type Redemption = {
  who: Who;
  verifier: string;
  redirect: string;
  generation: number;
  names?: { person: string; chat: string };
  returned?: ReturnedVisit;
};

interface Stored {
  who: Who;
  generation: number;
  retiredCodes?: {digest:string; until:number}[];
  pending: { public?: PublicAttempt; nonce: string; verifier: string; redirect: string; expires_at: number; state?: "taken" | "done" | "refused"; anotherAccount?: true; at?: number; brain?: string; call?: string; what?: { text: string; where: "private" | "chat"; action?: string }; held?: Held }[];
  /** `refresh`: absent where the App's tokens do not run out. `account`: whose it is on GitHub, by number. */
  /** `mark`: which giving of the authorisation this is. Made as it is given, kept through every renewal, and never the same for one given anew. */
  grant?: { access: string; refresh?: string; version: string; expires_at: number; refresh_expires_at?: number; since: number; account: number; login: string; mark?: string };
  /** The GitHub account that is this person's in the tenant, by number: from when they first authorised as it until they give it up, whatever becomes of the tokens meanwhile. */
  bound?: number;
  linkedAt?: number;
  /** Which binding of that account to this person it is, as the registry's note of it says (see Registry.claimGithubPerson). */
  binding?: string;
  /** Word owed of a change, to each conversation that waits on this person's authorisation, until each has heard. */
  owed?: { event: string; attempts: number; to: string[] };
}

const CONSOLE_USE_INTERVAL_MS = 5 * 60_000;
type ConsoleUse = { generation: number; stamp: string | number; at: number };
type UsedRun = {run: RunReference; at: number};
type RunUses = {generation: number; stamp: number | string; items: UsedRun[]};
const runUseKey = "console-run-uses";
const runUseAge = 30 * 24 * 60 * 60_000;
const liveUses = (stored: Stored, history: RunUses | undefined, now: number) =>
  history && stored.grant && history.generation === stored.generation &&
    history.stamp === (stored.grant.mark ?? stored.grant.since)
    ? history.items.filter(item => item.at > now - runUseAge).slice(0, 20) : [];
type ConsoleBinding = { account: string; binding: string };
type RevokeRequest = { id: string; key: string; version: string; who: Who; link?: ConsoleBinding; attribution: ViewerAttribution; linkGeneration?: number; admin: boolean };
type FormerGrant = Pick<Stored, "who" | "bound" | "binding" | "generation">;
type RevokeReceipt = { id: string; version: string; former: FormerGrant; attribution?: ViewerAttribution };
type RevokeOutcome = { affects: Affects; pending?: true } | "missing" | "changed" | "key_conflict";
const matchesBinding = (s: Stored | undefined, link: ConsoleBinding | undefined): s is Stored =>
  !!s && !!link && s.bound !== undefined && String(s.bound) === link.account && (s.binding ?? "") === link.binding;
const consoleVersion = (id: string, s: Stored) => hex(JSON.stringify([id, s.generation, s.binding, s.grant?.mark ?? s.grant?.version ?? null]));

/** What GitHub gave for an invitation someone came back through, kept until that someone has said the account is to be used: `confirm` is known to their browser alone. */
type Held = Pick<NonNullable<Stored["grant"]>, "access" | "refresh" | "version" | "expires_at" | "refresh_expires_at" | "account" | "login"> & { confirm: string; until: number };
type Acting = { token: string; version: string; account: number; login: string };

type Issued = { access_token: string; expires_in?: number; refresh_token?: string; refresh_token_expires_in?: number };

const same = (a: Who, b: Who) => a.tenant === b.tenant && a.chat_app_id === b.chat_app_id && a.tenant_key === b.tenant_key && a.open_id === b.open_id;
export const headersFor = (token: string) => ({ authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "user-agent": "always-on-agent", "x-github-api-version": "2022-11-28" });
/** One call to GitHub's API. A redirect is not followed: the token goes to the address asked and no other. */
/** (Used with a person's token and with installation tokens alike: the kind is not said here, so the log says "token".) */
export const github = (token: string, path: string, init: RequestInit = {}, audit?: CallMeta["context"]) => githubFetch(`${API}${path}`, { ...init, redirect: "manual", headers: { ...headersFor(token), ...(init.body ? { "content-type": "application/json" } : {}) }, signal: AbortSignal.timeout(20_000) }, { entry: "grant", ...(audit ? { credential: "personal", context: audit } : {}) });

function tokensOf(issued: Issued, now: number) {
  // An App whose tokens do not run out gives no lifetime and nothing to renew with.
  return { expires_at: lifetime(issued.expires_in) ? now + lifetime(issued.expires_in) * 1_000 : Number.MAX_SAFE_INTEGER, ...(lifetime(issued.refresh_token_expires_in) ? { refresh_expires_at: now + lifetime(issued.refresh_token_expires_in) * 1_000 } : {}) };
}

export class GithubGrant extends DurableObject<Env> {
  /** Renewals and sends under way in this instance: a second asker waits for the first, and nothing is done twice. */
  #renewing?: Promise<Acting | "later" | undefined>;
  #publicReturnsReady = false;
  /** Confirmations of an account under way in this instance: each waits for the one before it. */
  #installing: Promise<unknown> = Promise.resolve();
  #posting = new Map<string, Promise<Op | "unauthorised" | "later" | "not_yet" | "held" | undefined>>();

  /** Makes an invitation for this person to authorise, for one request. */
  async invite(who: Who, redirect: string, generation: number, what: { brain: string; call: string; text: string; where: "private" | "chat"; action?: string }): Promise<"superseded" | "full" | { nonce: string; expires_at: number; generation: number }> {
    const stored = (await this.#load()) ?? { who, generation: 1, pending: [] };
    if (!same(stored.who, who)) throw new Error("this authorisation belongs to someone else");
    if (stored.generation !== generation || (stored.grant && this.#usable(stored.grant))) return "superseded";
    const now = Date.now();
    stored.pending = stored.pending.filter((each) => (each.public?.active && each.state === "taken") || each.expires_at + INVITATION_KEPT_MS > now);
    // One for each request: the card says which it is for. The same call made again has the same one.
    let pending = stored.pending.find((each) => !each.state && each.redirect === redirect && each.expires_at - now > 3 * 60_000 && each.brain === what.brain && each.call === what.call);
    if (!pending) {
      if (stored.pending.filter(p => !p.public).length >= MAX_INVITATIONS) return "full";
      pending = { nonce: random(32), verifier: random(48), redirect, expires_at: now + INVITATION_TTL_MS, brain: what.brain, call: what.call, what: { text: what.text.slice(0, 80), where: what.where, ...(what.action ? { action: what.action.slice(0, 160) } : {}) } };
      stored.pending = [...stored.pending, pending];
    }
    void this.ctx.storage.put("grant", stored);
    return { nonce: pending.nonce, expires_at: pending.expires_at, generation: stored.generation };
  }

  /** What to show for one invitation, made as it is sent; null once it can no longer be used. */
  async card(name: string, nonce: string): Promise<Invitation | null> {
    const stored = await this.#load();
    const pending = stored?.pending.find((each) => each.nonce === nonce);
    if (!stored || !pending || pending.public || pending.state || pending.expires_at <= Date.now() || !this.env.GITHUB_CLIENT_ID) return null;
    if (stored.grant && this.#usable(stored.grant)) return null;
    const about = pending.what ? `\n\n这次是为了你说的：「${pending.what.text}」。${pending.what.where === "chat" ? "这是你在群里提出的，结果会回到那个群里。" : "结果会发在你和我的这个私聊里。"}` : "";
    const url = `${AUTHORIZE}?${new URLSearchParams({ client_id: this.env.GITHUB_CLIENT_ID, redirect_uri: pending.redirect, state: `${name}.${pending.nonce}`, code_challenge: await challengeOf(pending.verifier), code_challenge_method: "S256" })}`;
    return {
      title: "需要你的 GitHub 授权",
      // What it is for, in the words of what was asked: an issue, or a comment and where (as the person themselves named it).
      text: `要以你的名义${pending.what?.action ?? "在 GitHub 上建 issue"}，需要你先授权。\n\n授权是给这个 GitHub 应用的：它在 GitHub 上被允许做的事，在你有权限的仓库里都能以你的身份做，不只是建 issue 或评论。我只用它来做你明确要求的这件事。${about}`,
      action: { label: "去授权", url },
      note: "链接 10 分钟内有效。请只由你本人打开，不要转给别人：谁打开并确认，就是把谁的 GitHub 账号交给你在这里使用。授权完成后我会接着处理，你不用再发一遍；其他正在等你这份授权的事也会一起继续。之后随时可以让我取消，或在 GitHub 的 Settings → Applications 里撤销。",
    };
  }

  /** Each visit starts fresh PKCE. Only the Brain holding the delivered card supplies the labels. */
  async publicVisit(name: string, parent: string, entry: string, who: Who, personName: string, chatName: string, until: number) {
    if (!publicAuthEnabled(this.env) || !this.env.GITHUB_CLIENT_ID) return;
    const stored = await this.#load();
    const source = stored?.pending.find((p) => p.nonce === parent && !p.public && !p.state);
    if (!stored || !source?.brain || !same(stored.who, who) || !personName || !chatName) return;
    const now = Date.now();
    const expires_at = Math.min(until, now + INVITATION_TTL_MS);
    if (expires_at <= now) return;
    const nonce = random(32), verifier = random(48);
    const visit: PublicVisit = { parent, entry, generation: stored.generation, expires_at, verifier, personName, chatName };
    const sealed = await seal(await this.#key(), JSON.stringify(visit), "public-oauth-visit:" + nonce);
    const ticket = sealed.replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
    return (
      AUTHORIZE +
      "?" +
      new URLSearchParams({
        client_id: this.env.GITHUB_CLIENT_ID,
        redirect_uri: source.redirect,
        state: "public." + name + "." + nonce + "." + ticket,
        code_challenge: await challengeOf(verifier),
        code_challenge_method: "S256",
      })
    );
  }

  async consentPublic(nonce: string, confirm: string, agree: boolean) {
    if (!publicAuthEnabled(this.env)) return;
    const before = (await this.#load())?.pending.find((p) => p.nonce === nonce)?.public;
    if (!before || (agree && !(await this.env.BRAIN.getByName(before.brain).publicAuthorizationOpen(before.entry)))) return;
    // Storage retries the transaction when another browser or a revocation changes the ledger.
    const prepared = await this.ctx.storage.transaction(async (tx) => {
      const stored = await tx.get<Stored>("grant");
      const attempt = stored?.pending.find((p) => p.nonce === nonce);
      const info = attempt?.public;
      if (
        !stored ||
        !attempt?.held ||
        !info ||
        info.digest ||
        attempt.state !== "taken" ||
        attempt.held.confirm !== confirm ||
        attempt.held.until <= Date.now() ||
        attempt.expires_at <= Date.now()
      )
        return;
      if (!agree) {
        attempt.state = "refused";
        delete attempt.held;
        await tx.put("grant", stored);
        return { declined: true } as const;
      }
      const allocated = await unusedPublicCode(stored.pending, (code) => this.#codeDigest(code), undefined, stored.retiredCodes);
      if (!allocated) return;
      info.active = true;
      info.digest = allocated.hash;
      await tx.put("grant", stored);
      return { code: allocated.code } as const;
    });
    if (!prepared || !("code" in prepared)) return prepared;
    // Only Brain can select the new code or freeze the old one into a claim. Never retire the
    // old credential while a previously committed claim may still need it after a restart.
    const selected = await this.env.BRAIN.getByName(before.brain).selectPublicAuthorizationAttempt(before.entry, nonce);
    const retire = selected ? selected.previous : nonce;
    if (retire && (!selected || retire !== nonce)) {
      await this.ctx.storage.transaction(async (tx) => {
        const stored = await tx.get<Stored>("grant");
        const old = stored?.pending.find((p) => p.nonce === retire && p.public?.entry === before.entry);
        if (!stored || !old?.public || old.public.claim) return;
        old.public.active = false;
        delete old.held;
        await tx.put("grant", stored);
      });
    }
    if (selected) return prepared;
  }

  async #codeDigest(code: string) {
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(grantsKey(this.env)), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(JSON.stringify(["public authorization code", this.ctx.id.toString(), code])));
    return Array.from(new Uint8Array(mac), (byte) => byte.toString(16).padStart(2, "0")).join("");
  }

  /** A closed Brain request can no longer issue a claim. Keep the digest solely to avoid reissuance. */
  async closePublic(entry: string) {
    const stored = await this.#load();
    if (!stored) return;
    for (const p of stored.pending)
      if (p.public?.entry === entry && p.state !== "done") {
        p.state = "refused";
        p.public.active = false;
        delete p.held;
      }
    await this.ctx.storage.put("grant", stored);
  }

  async matchPublic(entry: string, generation: number, code: string) {
    if (!publicAuthEnabled(this.env)) return;
    const digest = await this.#codeDigest(code);
    const stored = await this.#load();
    if (!stored || stored.generation !== generation) return;
    return matchPublicCode(stored.pending, entry, digest, Date.now());
  }

  async installPublic(
    entry: string,
    nonce: string,
    generation: number,
    claim: string,
  ): Promise<"installed" | "another" | "revoked" | "installed_then_revoked" | "obsolete"> {
    const execute = async () => {
      const [current, receipt] = await Promise.all([this.#load(), this.ctx.storage.get<PublicReceipt>("public-grant-receipt:" + claim)]);
      const previous = receipt?.nonce === nonce && receipt.entry === entry && receipt.generation === generation;
      if (receipt && !previous) return "obsolete" as const;
      if (!current || current.generation !== generation)
        return previous && receipt.result === "installed" ? ("installed_then_revoked" as const) : ("revoked" as const);
      if (previous) return receipt.result;
      const attempt = current.pending.find((p) => p.nonce === nonce);
      const info = attempt?.public;
      if (!attempt?.held || !info || info.entry !== entry || !info.active || (info.claim && info.claim !== claim))
        return "obsolete" as const;
      info.claim = claim;
      await this.ctx.storage.put("grant", current);
      const installed = await this.#install(nonce, "", claim);
      if ((await this.#load())?.generation !== generation) return installed === "done" ? ("installed_then_revoked" as const) : ("revoked" as const);
      if (installed === "done") return "installed" as const;
      const result = installed === "another" ? "another" : "obsolete";
      await this.ctx.storage.put("public-grant-receipt:" + claim, { entry, nonce, generation, result } satisfies PublicReceipt);
      return result;
    };
    const next = this.#installing.then(execute, execute);
    this.#installing = next.catch(() => undefined);
    return next;
  }

  async publicGeneration(generation: number) {
    const stored = await this.#load();
    return stored?.generation === generation && !!stored.grant && this.#usable(stored.grant);
  }

  /** Plain nonces record GitHub-verified returns. A separate key prefix bounds anonymous cancellations. */
  #publicReturn(nonce: string, until: number, action: "check" | "cancel" | "complete"): boolean {
    const sql = this.ctx.storage.sql;
    if (!this.#publicReturnsReady) {
      sql.exec("CREATE TABLE IF NOT EXISTS public_oauth_returns(nonce TEXT PRIMARY KEY, until INTEGER NOT NULL)");
      sql.exec("CREATE INDEX IF NOT EXISTS public_oauth_expiry ON public_oauth_returns(until)");
      this.#publicReturnsReady = true;
    }
    const now = Date.now();
    if (until <= now) return false;
    sql.exec("DELETE FROM public_oauth_returns WHERE until<=?", now);
    const cancellation = "cancel:" + nonce;
    if (sql.exec("SELECT 1 FROM public_oauth_returns WHERE nonce IN (?,?)", nonce, cancellation).toArray().length) return false;
    if (action === "check") return true;
    if (action === "cancel") {
      const { count } = sql.exec<{ count: number }>("SELECT count(*) AS count FROM public_oauth_returns WHERE nonce GLOB 'cancel:*'").one();
      if (count >= MAX_PUBLIC_CANCELLATIONS) return false;
    }
    sql.exec("INSERT INTO public_oauth_returns(nonce,until) VALUES(?,?)", action === "cancel" ? cancellation : nonce, until);
    return true;
  }

  async #redeemPublic(nonce: string, ticket: string, cancelled: boolean): Promise<Redemption | null> {
    if (!publicAuthEnabled(this.env)) return null;
    let visit: PublicVisit;
    try {
      visit = JSON.parse(await open(await this.#key(), ticket.replaceAll("-", "+").replaceAll("_", "/"), "public-oauth-visit:" + nonce));
    } catch { return null; }
    const stored = await this.#load();
    const parent = stored?.pending.find((p) => p.nonce === visit.parent && !p.public && !p.state);
    if (!stored || !parent?.brain || stored.generation !== visit.generation || visit.expires_at <= Date.now()) return null;
    if (!await this.env.BRAIN.getByName(parent.brain).publicAuthorizationOpen(visit.entry)) return null;
    const current = await this.#load();
    const now = Date.now();
    if (current?.generation !== visit.generation || visit.expires_at <= now ||
        !current.pending.some((p) => p.nonce === visit.parent && !p.public && !p.state)) return null;
    if (!this.#publicReturn(nonce, visit.expires_at, cancelled ? "cancel" : "check")) return null;
    const returned: ReturnedVisit = {
      verifier: visit.verifier, redirect: parent.redirect, expires_at: visit.expires_at,
      public: { entry: visit.entry, brain: parent.brain, personName: visit.personName, chatName: visit.chatName },
    };
    return { who: stored.who, verifier: visit.verifier, redirect: parent.redirect, generation: visit.generation,
      names: { person: visit.personName, chat: visit.chatName }, returned };
  }

  /** Takes an invitation out, once. */
  async redeem(nonce: string, publicly = false, ticket?: string, cancelled = false): Promise<Redemption | null> {
    if (ticket) return publicly ? this.#redeemPublic(nonce, ticket, cancelled) : null;
    // Also finish a still-live public redirect issued by the previous version.
    if (publicly) {
      const attempt = (await this.#load())?.pending.find(p => p.nonce === nonce)?.public;
      if (!publicAuthEnabled(this.env) || !attempt || !await this.env.BRAIN.getByName(attempt.brain).publicAuthorizationOpen(attempt.entry)) return null;
    }
    const stored = await this.#load();
    const found = stored?.pending.find((each) => each.nonce === nonce);
    if (!stored || !found || !!found.public !== publicly || found.state || found.expires_at <= Date.now()) return null;
    if (!publicly && stored.grant && this.#usable(stored.grant)) return null;
    found.state = "taken";
    void this.ctx.storage.put("grant", stored);
    return { who: stored.who, verifier: found.verifier, redirect: found.redirect, generation: stored.generation, ...(found.public ? { names: { person: found.public.personName, chat: found.public.chatName } } : {}) };
  }

  /**
   * Keeps, aside, what GitHub gave for an invitation someone came back through. Nothing is acted
   * with yet: whoever came back is first shown which account it is and asked whether it is to be
   * used (they may have been handed someone else's link). Gives what their browser has to bring back.
   */
  async hold(nonce: string, generation: number, issued: Issued, account: { id: number; login: string }, returned?: ReturnedVisit): Promise<string | { busy: true } | undefined> {
    const key = await this.#key();
    const version = random(16);
    const access = await seal(key, issued.access_token, version);
    const refresh = issued.refresh_token ? await seal(key, issued.refresh_token, version) : undefined;
    if (returned && (!publicAuthEnabled(this.env) ||
        !await this.env.BRAIN.getByName(returned.public.brain).publicAuthorizationOpen(returned.public.entry) ||
        !this.#publicReturn(nonce, returned.expires_at, "complete"))) return;
    return this.ctx.storage.transaction(async (tx) => {
      const stored = await tx.get<Stored>("grant");
      if (!stored || stored.generation !== generation) return;
      let through = stored.pending.find((p) => p.nonce === nonce);
      if (returned) {
        if (through) return;
        through = { nonce, ...returned, state: "taken" };
      }
      if (through?.state !== "taken" || through.held) return;
      const now = Date.now();
      if (through.public) {
        if (through.expires_at <= now) return;
        const entry = through.public.entry;
        const retired = (stored.retiredCodes ?? []).filter((code) => code.until > now);
        stored.pending = stored.pending.filter((p) => {
          // An issued code or a committed claim has its own deadline.
          if (!p.public || p === through || (p.public.active && p.held)) return true;
          if (p.expires_at <= now) return false;
          if (p.held && !p.public.digest) {
            return p.held.until > now && (p.public.entry !== entry || p.held.account !== account.id);
          }
          if (!p.state || p.held) return true;
          if (p.public.digest) retired.push({ digest: p.public.digest, until: p.expires_at });
          return false;
        });
        stored.retiredCodes = retired;
        const held = stored.pending.filter((p) => p.public && p.held && !p.public.digest);
        if (held.length >= MAX_PUBLIC_HOLDS || held.filter((p) => p.public!.entry === entry).length >= MAX_PUBLIC_HOLDS_PER_CARD) return { busy: true } as const;
        if (returned) stored.pending.push(through);
      }
      through.held = { access, ...(refresh ? { refresh } : {}), version, ...tokensOf(issued, now), account: account.id, login: account.login, confirm: random(32), until: now + CONFIRM_MS };
      await tx.put("grant", stored);
      return through.held.confirm;
    });
  }

  /**
   * The person said the account is to be used: it becomes theirs in this tenant, if it is nobody
   * else's there and they have no other, and what was held becomes their grant. "another": it is
   * not theirs to have. Nothing where there is nothing held under that word (any more).
   */
  install(nonce: string, confirm: string): Promise<"done" | "another" | undefined> {
    // One at a time, from asking the registry for the note to writing here or taking the note
    // back: two confirmations of the same giving-up count are given the same binding, and one
    // that fails must not take back a note the other is about to hold.
    const next = this.#installing.then(
      () => this.#install(nonce, confirm),
      () => this.#install(nonce, confirm),
    );
    this.#installing = next.catch(() => undefined);
    return next;
  }

  async #install(nonce: string, confirm: string, claim?: string): Promise<"done" | "another" | undefined> {
    const held = (stored: Stored | undefined) => {
      const through = stored?.pending.find((each) => each.nonce === nonce);
      return stored && through?.state === "taken" && through.held && (through.public ? !!claim && through.public.claim === claim : !claim && through.held.confirm === confirm && through.held.until > Date.now()) ? through : undefined;
    };
    const before = await this.#load();
    const first = held(before);
    if (!before || !first?.held) return undefined;
    if (claim && before.bound !== undefined && before.bound !== first.held.account) return "another";
    const name = await grantName(before.who);
    const account = String(first.held.account);
    const recover = teamWorkflowsEnabled(this.env) && ((await this.ctx.storage.get("workflow-grant-revoked")) !== undefined ||
      (!await this.ctx.storage.get("workflow-legacy-recovery-scanned") &&
        (await this.ctx.storage.list({prefix:"console-revoke:",limit:1})).size > 0));
    const claimed = await registry(this.env).claimGithubPerson(before.who.tenant, account, name, random(16), before.generation);
    if (!claimed) return "another";
    const now = Date.now();
    // As things are now: the grant may have been taken away while that was asked.
    // A new giving of the authorisation. Whatever was lent under one before it is not lent under
    // this one: it is stopped, in the same step as this is written.
    const written = await this.#withdraw((stored) => {
      const through = held(stored);
      if (!stored || !through?.held || stored.generation !== before.generation) return false;
      const { confirm: _spent, until: _over, ...grant } = through.held;
      delete through.held;
      if (claim) void this.ctx.storage.put("public-grant-receipt:" + claim, { generation: stored.generation, nonce, entry: through.public!.entry, result:"installed" } satisfies PublicReceipt);
      through.state = "done";
      through.at = now;
      stored.grant = { ...grant, since: now, mark: random(16) };
      stored.bound = grant.account;
      if (recover) void queueGrantResume(this.ctx.storage, stored.who.tenant, name, account, stored.generation, stored.grant.mark!);
      stored.linkedAt = now;
      void this.ctx.storage.delete("console-use");
      stored.binding = claimed.binding;
      stored.owed = this.#owed(stored, grant.version);
      void this.ctx.storage.put("grant", stored);
      return true;
    });
    if (!written) {
      // The note made for this try is taken back, unless another try of the same giving-up count
      // has meanwhile been confirmed under that same binding: then the note is that one's, the
      // grant holds it, and it stays. (Looked at now, as the grant stands.)
      const now = await this.#load();
      const held = now !== undefined && now.bound === Number(account) && now.binding === claimed.binding;
      if (claimed.how === "new" && !held) await registry(this.env).releaseGithubPerson(name, account, claimed.binding, before.generation);
      return undefined;
    }
    void this.ctx.storage.setAlarm(now);
    return "done";
  }

  /** An invitation someone came back through came to nothing. Says how it stands after this. */
  async refuse(nonce: string, anotherAccount?: true): Promise<"done" | "refused" | undefined> {
    const stored = await this.#load();
    const through = stored?.pending.find((each) => each.nonce === nonce);
    if (!stored || !through || through.state !== "taken") return through?.state === "done" || through?.state === "refused" ? through.state : undefined;
    through.state = "refused";
    if (anotherAccount) through.anotherAccount = true;
    delete through.held;
    if (!through.public) stored.owed = this.#owed(stored, `refused:${nonce}`);
    void this.ctx.storage.put("grant", stored);
    void this.ctx.storage.setAlarm(Date.now());
    return "refused";
  }

  /** Whether the person's authorisation stands now, for a request that was shown one invitation. */
  async covers(generation: number, nonce: string): Promise<Holds> {
    const stored = await this.#load();
    if ((stored?.generation ?? 1) !== generation) return { state: "gone" };
    const shown = stored?.pending.find((each) => each.nonce === nonce);
    if (!shown) return { state: "gone" };
    if (shown.state === "refused") return { state: "gone", refused: true, ...(shown.anotherAccount ? { anotherAccount: true } : {}) };
    if (shown.state === "taken") return { state: "not_yet", again_in_ms: 3_000 };
    if (!stored?.grant || !this.#usable(stored.grant)) return { state: "not_yet" };
    return { state: "holds", since: shown.state === "done" && shown.at ? Math.min(shown.at, stored.grant.since) : stored.grant.since };
  }

  /** Which generation this is, and whether there is a token to act with now (renewed, if it had run out): "later" where that cannot be told just now. */
  async standing(): Promise<{ generation: number; authorised: boolean | "later" }> {
    const stored = await this.#load();
    const held = await this.#currentToken();
    return { generation: stored?.generation ?? 1, authorised: held === "later" ? "later" : held !== undefined };
  }

  /** Only a verified owner gets the version used for conditional revocation.
   * The workbench checks tenant admin membership before reading and again before returning the response. */
  async authorizationView(tenant: string, id: string, link: ConsoleBinding, viewer?: Who, tenantAdmin = false) {
    const [stored, use] = await Promise.all([this.#load(), this.ctx.storage.get<ConsoleUse>("console-use")]);
    if (!matchesBinding(stored, link) || stored.who.tenant !== tenant || (viewer && !same(stored.who, viewer))) return null;
    const grant = stored.grant;
    const lastUsedAt = use && use.generation === stored.generation && (!grant || use.stamp === (grant.mark ?? grant.since)) ? use.at : null;
    const summary = { kind: "personalOAuth" as const, state: grant && this.#usable(grant) ? "active" as const : "reauthorization_required" as const,
      entryType: "feishu" as const, linkedAt: stored.linkedAt ?? grant?.since ?? null, lastUsedAt };
    if (!viewer && !tenantAdmin) return summary;
    const { chat_app_id, tenant_key, open_id } = stored.who;
    return {
      ...summary,
      ...(tenantAdmin ? { member: { issuer: "feishu", realm: JSON.stringify([chat_app_id, tenant_key]), subject: open_id } } : {}),
      providerLogin: grant?.login ?? null,
      ...(viewer ? { version: await consoleVersion(id, stored) } : {}),
    };
  }

  async #recordRunUse(run: RunReference | undefined, credential: {generation:number;mark:string;account:number}) {
    if (!run || this.env.RUN_OUTCOMES !== "record") return;
    await this.ctx.storage.transaction(async tx => {
      const [stored, history] = await Promise.all([tx.get<Stored>("grant"), tx.get<RunUses>(runUseKey)]);
      if (!stored?.grant || !this.#same(stored,credential) || parseScope(run.scope).tenant !== stored.who.tenant) return;
      const now = Date.now(), items = liveUses(stored, history, now);
      const duplicate = items.some(item => item.run.scope === run.scope && item.run.turn_id === run.turn_id);
      if (duplicate && history?.items.length === items.length) return;
      if (!duplicate) items.unshift({run: {scope:run.scope, turn_id:run.turn_id}, at:now});
      await tx.put(runUseKey, {generation:stored.generation, stamp:stored.grant.mark ?? stored.grant.since,
        items:items.slice(0,20)} satisfies RunUses);
    }).catch(() => {
      // A failed history write must not cause a completed GitHub operation to be replayed.
      console.warn("GitHub authorization run history could not be recorded");
    });
  }

  /** The caller checks the authorization audience, then admits each native panel separately. */
  async consoleRunUses(tenant: string, id: string, link: ConsoleBinding) {
    return this.ctx.storage.transaction(async tx => {
      const [stored, history] = await Promise.all([tx.get<Stored>("grant"), tx.get<RunUses>(runUseKey)]);
      if (!matchesBinding(stored, link) || stored.who.tenant !== tenant || !stored.grant) return null;
      const items = liveUses(stored, history, Date.now());
      if (history && items.length !== history.items.length) {
        if (items.length) await tx.put(runUseKey, {...history, items});
        else await tx.delete(runUseKey);
      }
      return {version: await consoleVersion(id,stored), items};
    });
  }

  async consoleImpactBasis(tenant: string, link: ConsoleBinding) {
    const stored = await this.#load();
    return matchesBinding(stored,link) && stored.who.tenant === tenant ? this.#impactBasis(stored,link.account) : undefined;
  }

  async #impactBasis(stored: Stored, account: string): Promise<GrantImpact> {
    const who = stored.who;
    return {name:await grantName(who),account,generation:JSON.stringify([stored.generation,stored.grant?.mark ?? null]),
      entry:{issuer:"feishu",realm:JSON.stringify([who.chat_app_id,who.tenant_key]),subject:who.open_id}};
  }

  /** Both the console and the existing chat/provider revocation end the same local grant. */
  async drop(only?: number): Promise<void> { await this.#drop(only); }

  async revokeAuthorization(request: RevokeRequest): Promise<RevokeOutcome> {
    if (request.attribution.on_behalf_of && (request.linkGeneration === undefined ||
        await liveLinkGeneration(this.env, request.who.tenant, request.attribution.actor) !== request.linkGeneration)) return "missing";
    return this.#drop(undefined, request);
  }

  async #drop(only?: number, request?: RevokeRequest): Promise<RevokeOutcome> {
    const outcome = await this.ctx.storage.transaction(async tx => {
      const key = request && "console-revoke:" + request.key;
      if (request && key) {
        const previous = await tx.get<RevokeReceipt>(key);
        if (previous && same(previous.former.who, request.who)) {
          if (previous.id === request.id && previous.version === request.version) return { state: "revoked" as const, former: previous.former };
          return { state: request.link || previous.id === request.id ? "key_conflict" as const : "missing" as const };
        }
      }
      const stored = await tx.get<Stored>("grant");
      if (!stored || (only !== undefined && stored.bound !== only)) return { state: "missing" as const };
      if (request) {
        if (!same(stored.who, request.who) || !matchesBinding(stored, request.link)) return { state: "missing" as const };
        if (await consoleVersion(request.id, stored) !== request.version) return { state: "changed" as const };
      }
      const former: FormerGrant = { who: stored.who, bound: stored.bound, binding: stored.binding, generation: stored.generation };
      const owed = this.#owed(stored, `dropped:${stored.generation + 1}`);
      const retiredCodes = (stored.retiredCodes ?? []).filter(code => code.until > Date.now());
      for (const p of stored.pending) if (p.public?.digest && p.expires_at > Date.now()) retiredCodes.push({digest:p.public.digest,until:p.expires_at});
      await tx.put("grant", { ...stored, retiredCodes, generation: stored.generation + 1, pending: [], grant: undefined, bound: undefined, binding: undefined, linkedAt: undefined, owed });
      await tx.delete("console-use");
      this.#queueStops(tx, await tx.list<number>({ prefix: "lent:" }));
      if (request && key) {
        await tx.put(key, { id:request.id, version:request.version, former, attribution:request.attribution } satisfies RevokeReceipt);
      }
      if (teamWorkflowsEnabled(this.env) && stored.bound !== undefined && stored.grant) {
        const revoked = request ? {id:request.id,version:request.version,at:Date.now()} :
          {version:await consoleVersion("provider",stored),at:Date.now(),workflowsOnly:true as const};
        await queueRevocation(tx,stored.who.tenant,await this.#impactBasis(stored,String(stored.bound)),revoked,stored.generation,stored.binding);
        await tx.put("workflow-grant-revoked",stored.generation);
      }
      await tx.setAlarm(Date.now());
      return { state: "revoked" as const, former };
    });
    if (outcome.state !== "revoked") return outcome.state;
    const workflowRevoke = request && teamWorkflowsEnabled(this.env);
    if (!workflowRevoke || !await hasQueuedRevocation(this.ctx.storage, request.version)) {
      // An expired credential has no dependents queued for this version. A replay may also
      // arrive after delivery. Release only the former binding, up to the revoked generation.
      const was = outcome.former;
      await registry(this.env).releaseGithubPerson(await grantName(was.who), was.bound === undefined ? undefined : String(was.bound),
        was.bound === undefined ? undefined : was.binding, was.generation);
    }
    if (workflowRevoke) {
      // A committed revoke succeeds even if a destination Brain is unavailable. The grant alarm
      // owns any remaining acknowledgements. An inline callback can finish after the HTTP response.
      const complete = deliverRevocation(this.env,this.ctx.storage,request.version).then(() => true, () => false);
      this.ctx.waitUntil(complete);
      let timeout: ReturnType<typeof setTimeout> | undefined;
      let finished: boolean;
      try {
        finished = await Promise.race([complete, new Promise<boolean>(resolve => {timeout = setTimeout(()=>resolve(false),1000);})]);
      } finally { clearTimeout(timeout); }
      const represented = request.attribution.on_behalf_of;
      const reader = {entry:request.attribution.actor, ...(represented && request.linkGeneration !== undefined &&
        {linked:{entry:represented, generation:request.linkGeneration}})};
      const visible = (scope: string) => workflowPlaceVisible(this.env, parseScope(scope), reader, request.who, request.admin);
      const affects = await deliveredImpact(this.ctx.storage, request.version, visible);
      return finished ? { affects } : {affects,pending:true};
    }
    return {affects:{timers:[],workflows:[]}};
  }

  /**
   * Who, in the chat, a GitHub account is: the person this grant is of, while that account is
   * theirs here (from when they authorised as it until they give it up). None for any other account.
   * `at`: only as known through this chat app, in this organisation: an open_id is one app's name for a person, so
   * through another app of the same tenant it is another person, or nobody.
   */
  async personOf(account: number, at?: { app_id: string; tenant_key: string }): Promise<{ person: string; binding: string } | null> {
    const stored = await this.#load();
    if (!stored || stored.bound !== account) return null;
    if (at && (stored.who.chat_app_id !== at.app_id || stored.who.tenant_key !== at.tenant_key)) return null;
    return { person: stored.who.open_id, binding: stored.binding ?? "" };
  }

  /** Only a bound GitHub account can receive installation approvals in its verified private chat. */
  async installationOwnerContact(tenant: string, account: number, binding: string, owner: import("./github-app").InstallationOwner) {
    const stored = await this.#load();
    if (!stored || stored.who.tenant !== tenant || stored.bound !== account || stored.binding !== binding) return;
    const held = await this.#token();
    if (!held || held === "later" || held.account !== account) return;
    if (owner.type === "User") {
      if (owner.id !== account) return;
    } else {
      const res = await github(held.token, "/user/memberships/orgs/" + encodeURIComponent(owner.login)).catch(() => undefined);
      const membership = res?.ok ? await res.json() as { organization?: {id?: number}; user?: {id?: number}; role?: string; state?: string } : undefined;
      if (membership?.organization?.id !== owner.id || membership.user?.id !== account || membership.role !== "admin" || membership.state !== "active") return;
    }
    const now = await this.#load();
    if (now?.bound === account && now.binding === binding && now.grant?.version === held.version) return { app: now.who.chat_app_id, person: now.who.open_id };
  }

  /**
   * Whether this person can push to a repository, as GitHub says now of their own token. `as`:
   * the account they have to be (where what is asked about was written as that account).
   */
  async canPush(repo: string, as?: number, binding?: string): Promise<"yes" | "no" | "unconnected" | "unknown"> {
    const held = await this.#token();
    if (held === "later") return "unknown";
    if (!held || (as !== undefined && held.account !== as)) return "unconnected";
    // (And, where what is asked about was written under one binding of the account to them, still under that one.)
    if (binding !== undefined && ((await this.#load())?.binding ?? "") !== binding) return "unconnected";
    let seen: Response;
    try {
      seen = await github(held.token, `/repos/${repo}`);
    } catch {
      return "unknown";
    }
    if (seen.status === 401) return await this.#refused(held.version), "unconnected";
    if (seen.status === 404 || seen.status === 403 || (seen.status >= 300 && seen.status < 400)) return "no";
    const found = seen.ok ? ((await seen.json().catch(() => null)) as { permissions?: { push?: unknown } } | null) : null;
    if (!found) return "unknown";
    // As it stands now: taken away, or replaced, while GitHub was asked, what it said is of an authorisation that is no longer the one held.
    if ((await this.#load())?.grant?.version !== held.version) return "unknown";
    return found.permissions?.push === true ? "yes" : "no";
  }

  /**
   * Whether this person may confirm an invitation to link a chat and a repository (or to take the
   * link away), by what GitHub says to their own token: asked here, where the token is kept, in
   * the very way the page asks as it confirms (see `judged`). With what was seen where they may;
   * otherwise only that they may not, or that it is not known. Never where confirming would also
   * connect an installation. And only if the authorisation asked with is still the one held once
   * GitHub has answered.
   */
  async administers(invitation: import("../registry").ChatLinkInvitation): Promise<{ repo_id: number; installation?: string; login: string } | "unconnected" | "no" | "unknown"> {
    const held = await this.#token();
    if (held === "later") return "unknown";
    if (!held) return "unconnected";
    const { judged } = await import("./github-link");
    // (Both asked at once: the press is answered within a short time, and neither waits on the other.)
    const [seen, asked] = await Promise.all([judged(this.env, invitation, held.token), github(held.token, "/user").catch(() => undefined)]);
    // GitHub no longer takes their token: the authorisation is over, as wherever else that is found out.
    if (seen === "token_refused" || asked?.status === 401) return await this.#refused(held.version), "unconnected";
    if (typeof seen === "string") return seen === "unknown" ? "unknown" : "no";
    if (seen.claims) return "no";
    // On whose word it is done is said to the chat: by the name the account bears now, as GitHub says to their own
    // token, and only if it is the account this authorisation is of (by its number). A name kept from when they
    // authorised may be another's by now.
    if (!asked) return "unknown";
    const me = asked.ok ? ((await asked.json().catch(() => null)) as { id?: unknown; login?: unknown } | null) : null;
    if (!me || me.id !== held.account || typeof me.login !== "string" || !/^[A-Za-z0-9-]{1,39}$/.test(me.login)) return "unknown";
    // As it stands now, once everything has been asked: taken away or replaced meanwhile, what GitHub said is of an authorisation that is no longer the one held.
    if ((await this.#load())?.grant?.version !== held.version) return "unknown";
    return { repo_id: seen.repo_id, ...(seen.installation ? { installation: seen.installation } : {}), login: me.login };
  }

  /**
   * Takes back, at the person's word, an issue or comment made for them here: found by its link among this person's
   * own kept writes, made in that very conversation (the same Brain and the same conversation in it: a topic of a chat
   * is one of its own), or in any, where `anywhere` (their own chat with the agent). Up to MAX_OPS are kept for a person
   * in all, the oldest finished ones cleared as room is needed: one cleared is not found.
   *
   * Only under the authorisation it was made under, as the same account, while they can still see the repository and
   * it is still the one that was made (by this person, carrying its mark); checked again just before it is changed. An
   * issue is closed as not planned; a comment is deleted. Said to be taken back only once that is seen (a close
   * answered, an issue seen closed, a delete answered): GitHub answering "not found" for one is not taken for that.
   * Taken back once: asked again, it is said to be so (after the same checks).
   */
  async undo(url: string, brain: string, session: string, anywhere: boolean, call: string, recheck: Recheck): Promise<UndoAnswer> {
    // A pull request's: one step at a time, chosen by the asking (see #pullUndo).
    if (/\/pull\/\d+$/.test(url)) return this.#pullUndo(url, brain, session, anywhere, call || crypto.randomUUID(), recheck);
    // Each asks within its own reach first; only then is the one change to GitHub shared.
    const kept = [...(await this.ctx.storage.list<Op>({ prefix: "op:" })).entries()];
    // A change of labels or assignees: by its own handle, from its own record, under the issue's lock (RFC #257 §5).
    const change = /#change-([0-9a-f]{12})$/.exec(url)?.[1];
    if (change) {
      const found = kept.find(([, each]) => (each.kind === "labels" || each.kind === "assignees") && each.edit?.handle === change && each.target?.url === url.replace(/#change-[0-9a-f]{12}$/, "") && (each.log === "confirmed" || each.log === "differs" || each.log === "uncertain") && (anywhere || (each.brain === brain && each.session === session)));
      if (!found) return { state: "none" };
      const [key, op] = found;
      // (The issue held by something under way: nothing is written, but what is known of the taking back is said, from its record, read only.)
      if (await this.#held(issueLine(op))) {
        const undoKey = `op:undo:${key.slice("op:".length)}`;
        if (!(await this.ctx.storage.get<Op>(undoKey))) return { state: "later", kind: op.kind };
        return this.#disclosedUndo(op, await this.#undoSetAnswer(undoKey, undefined, true));
      }
      return this.#onLine(issueLine(op), { state: "later", kind: op.kind } as UndoAnswer, () => this.#undoSet(key, recheck));
    }
    const found = kept.find(([, each]) => each.stage === "posted" && !PULL_KINDS.has(each.kind ?? "") && (each.issue?.url === url || each.comment?.url === url) && (anywhere || (each.brain === brain && each.session === session)));
    if (!found) return { state: "none" };
    const [key] = found;
    const under = this.#undoing.get(key);
    if (under) return under;
    const going = this.#undo(key, recheck).finally(() => this.#undoing.delete(key));
    this.#undoing.set(key, going);
    return going;
  }

  #undoing = new Map<string, Promise<UndoAnswer>>();

  async #undo(key: string, recheck: Recheck): Promise<UndoAnswer> {
    const op = await this.ctx.storage.get<Op>(key);
    if (!op || op.stage !== "posted") return { state: "none" };
    // Under the giving of the authorisation it was made under, as the same account: asked now, and again just before
    // anything is changed (it may have been given up meanwhile).
    const held = await this.#token();
    if (held === "later") return { state: "later", op };
    if (!held) return { state: "unauthorised", op };
    // The same giving it was sent under (its mark), still good: asked again after every wait on GitHub.
    const stands = async () => op.mark !== undefined && op.account !== undefined && this.#stands(await this.#load(), { generation: op.generation, mark: op.mark, account: op.account });
    if (!(await stands()) || held.account !== op.account) return { state: "changed", op };
    const done = async (state: "undone" | "already"): Promise<{ state: "undone" | "already"; op: Op }> => {
      const next: Op = { ...op, undone: op.undone ?? { at: Date.now() } };
      await this.ctx.storage.put(key, next);
      return { state, op: next };
    };
    const mark = await markOf(this.ctx.id.toString(), key.slice("op:".length), op.kind);
    const ours = (body: unknown, by: unknown) => by === held.account && typeof body === "string" && body.trimEnd().endsWith(mark);
    // For the one way it is sent: the giving it was made under; claimed only while it is still made and not taken back
    // (nothing is written of the claim: what is seen after the change is its record).
    const given = { generation: op.generation, mark: op.mark!, account: op.account! };
    const stillOurs = async (txn: DurableObjectTransaction) => {
      const now = await txn.get<Op>(key);
      return now !== undefined && now.stage === "posted" && !now.undone;
    };
    // (Its authorisation not the one it was made under any more, said as that; anything else that stopped it, as itself.)
    const notTaken = (not: "not_yet" | "withdrawn" | "changed" | "held" | "late" | "claimed"): UndoAnswer["state"] => (not === "not_yet" ? "not_yet" : not === "withdrawn" ? "withdrawn" : not === "changed" ? "changed" : "unknown");
    try {
      // The repository is still the one, and they can still see it.
      const seen = await github(held.token, `/repos/${op.repo}`);
      if (seen.status === 401) return await this.#refused(held.version), { state: "unauthorised", op };
      if (seen.status === 404 || seen.status === 403) return { state: "no_access", op };
      if (seen.status >= 300 && seen.status < 400) return { state: "moved", op };
      const repository = seen.ok ? ((await seen.json().catch(() => null)) as { id?: unknown } | null) : null;
      if (!repository) return { state: "failed", op };
      if (repository.id !== op.repo_id) return { state: "moved", op };
      // Taken back before, and seen so then: said again, now that the checks above hold (and still do).
      if (op.undone) return (await stands()) ? { state: "already", op } : { state: "changed", op };
      if (op.kind === "comment" && op.comment) {
        const at = await github(held.token, `/repos/${op.repo}/issues/comments/${op.comment.id}`);
        if (at.status === 401) return await this.#refused(held.version), { state: (await stands()) ? "unauthorised" : "changed", op };
        // (Not found is not deleted: GitHub answers so at times for what is there.)
        if (at.status === 404 || at.status === 410) return { state: "unknown", op };
        const it = at.ok ? ((await at.json().catch(() => null)) as { body?: unknown; user?: { id?: unknown } } | null) : null;
        if (!it) return { state: at.status === 403 ? "no_access" : "failed", op };
        if (!ours(it.body, it.user?.id)) return { state: "none", op };
        if (!(await stands())) return { state: "changed", op };
        const out = await this.#claimAndSend({ recheck, of: given, deadline: { none: "taking back what was made is not bound by the time it had to be made in" }, brain: null, claim: stillOurs }, () => github(held.token, `/repos/${op.repo}/issues/comments/${op.comment!.id}`, { method: "DELETE" }));
        if ("not" in out) return { state: notTaken(out.not), op };
        const gone = out.sent;
        if (gone.status === 401) return await this.#refused(held.version), { state: "changed", op };
        if (gone.status === 204) return done("undone");
        return { state: gone.status === 403 ? "no_access" : gone.status === 404 || gone.status === 410 ? "unknown" : "failed", op };
      }
      if (!op.issue) return { state: "none", op };
      const at = await github(held.token, `/repos/${op.repo}/issues/${op.issue.number}`);
      if (at.status === 401) return await this.#refused(held.version), { state: (await stands()) ? "unauthorised" : "changed", op };
      if (at.status === 404 || at.status === 410) return { state: "unknown", op };
      const it = at.ok ? ((await at.json().catch(() => null)) as { body?: unknown; user?: { id?: unknown }; state?: unknown; html_url?: unknown } | null) : null;
      if (!it) return { state: at.status === 403 ? "no_access" : "failed", op };
      if (it.html_url !== op.issue.url || !ours(it.body, it.user?.id)) return { state: "none", op };
      if (it.state === "closed") return (await stands()) ? done("already") : { state: "changed", op };
      if (!(await stands())) return { state: "changed", op };
      const out = await this.#claimAndSend({ recheck, of: given, deadline: { none: "taking back what was made is not bound by the time it had to be made in" }, brain: null, claim: stillOurs }, () => github(held.token, `/repos/${op.repo}/issues/${op.issue!.number}`, { method: "PATCH", body: JSON.stringify({ state: "closed", state_reason: "not_planned" }) }));
      if ("not" in out) return { state: notTaken(out.not), op };
      const closed = out.sent;
      if (closed.status === 401) return await this.#refused(held.version), { state: "changed", op };
      if (closed.ok && ((await closed.json().catch(() => null)) as { state?: unknown } | null)?.state === "closed") return done("undone");
      return { state: closed.status === 403 ? "no_access" : closed.ok || closed.status === 404 ? "unknown" : "failed", op };
    } catch {
      return { state: "unknown", op };
    }
  }

  /**
   * Opens a draft pull request in this person's name, from a piece of work they were lent their authorisation for
   * (docs/design/draft-prs.zh-CN.md, and the state machine of the steps of a pull request): under the very giving it
   * was lent under, as the same account, while they may still write to the repository (still the one of that number).
   * One line of work (`line`) opens one: each try is a record of its own (`<line>#<n>`), and once any try may have been
   * sent the line is only ever settled and looked at again, never sent again. Done holding the line (see #onLine).
   */
  async pullOpen(of: { generation: number; mark: string; account: number; task: string }, line: string, what: { repo: string; repo_id: number; branch: string; base: string; title: string; text: string; head: string; brain: string; session?: string }, recheck: Recheck = async () => "later"): Promise<PullAnswer> {
    if (!isCommitId(what.head)) return { state: "unknown" };
    return this.#onLine(line, { state: "unknown" }, async () => {
      const acting = await this.#acting(of);
      if (typeof acting === "string") return { state: acting };
      const tries = await this.#triesOf(line);
      // (Tried under another giving, or as another account, and not ended in nothing written: not this one's to go on with.)
      if (tries.some(([, each]) => each.log !== "refused" && !sameGiving(each, of))) return { state: "changed" };
      const writable = await this.#writable(acting, what.repo, what.repo_id);
      if (writable !== "yes") return { state: writable };
      if ((await this.#reconcile(line, acting)) !== "clear") return { state: "unknown" };
      const settled = await this.#triesOf(line);
      const mark = await pullMark(this.ctx.id.toString(), line);
      const previous = settled.flatMap(([, each]) => each.heads ?? []);
      if (!previous.every(id => isCommitId(id, what.head.length))) return { state: "changed" };
      const heads = [...new Set([...previous, what.head])].slice(-MAX_HEADS);
      // Opened by this line already: that one, as it is now.
      const opened = settled.find(([, each]) => (each.log === "confirmed" || each.log === "differs") && each.pull);
      if (opened) {
        const ours: Ours = { repo: what.repo, branch: what.branch, base: opened[1].base ?? what.base, heads, account: of.account, mark };
        const now = await readPull(acting, what.repo, opened[1].pull!.number);
        if (typeof now === "string") return { state: now === "unauthorised" ? "changed" : now };
        const why = whyNot(now, ours);
        return why ? { state: "refused", why, number: now.number, url: now.url } : { state: "done", number: now.number, url: now.url, already: true, check: opened[1].log === "differs" ? "differs" : "confirmed" };
      }
      // Nothing of this line was ever sent (each try ended in nothing written): one more try, by what is asked now.
      const ours: Ours = { repo: what.repo, branch: what.branch, base: what.base, heads, account: of.account, mark };
      const found = await fromBranch(acting, ours);
      if (!found) return { state: "unknown" };
      if (found.marked) return { state: "refused", why: owned(found.marked, ours) ?? "closed", number: found.marked.number, url: found.marked.url };
      if (found.other) return { state: "refused", why: "taken", number: found.other.number, url: found.other.url };
      const last = settled.at(-1);
      const key = last?.[1].log === "planned" ? last[0] : `op:${line}#${settled.length + 1}`;
      if (key !== last?.[0] && !(await this.#room())) return { state: "full" };
      const now = Date.now();
      const after: PullState = { title: what.title, body: bodyWith(what.text, mark), draft: true, state: "open", base: what.base };
      await this.ctx.storage.put(key, { seq: await this.#nextSeq(), kind: "pull", line, repo: what.repo, repo_id: what.repo_id, private: false, title: what.title, body: what.text, branch: what.branch, base: what.base, heads, after, log: "planned", stage: "asked", created_at: now, deadline: now + LIMIT_MS, generation: of.generation, account: of.account, mark: of.mark, brain: what.brain, ...(what.session ? { session: what.session } : {}), task: of.task, v: 2 } satisfies Op);
      if (await this.#write(key, of, ours, { work: recheck }, () => postPull(acting, ours, after)) === "not_yet") return { state: "not_yet" };
      return this.#answerOf(key);
    });
  }

  /**
   * Changes the title and text of the draft pull request a piece of work opened (as pullOpen, under what it was lent):
   * only that one, and only while it is ours. `call`: this one request's own, never its words. What it was is read just
   * before, and planned from: a change that changes nothing is done, and nothing of it is kept to take back.
   */
  async pullEdit(of: { generation: number; mark: string; account: number; task: string }, call: string, what: { repo: string; repo_id: number; number: number; title: string; text: string; brain: string; session?: string }, recheck: Recheck = async () => "later"): Promise<PullAnswer> {
    const known = await this.#openingOf(what.repo, what.number);
    if (!known?.[1].line) return { state: "refused", why: "mark" };
    if (!sameGiving(known[1], of)) return { state: "changed" };
    // (The pull request's lock first, then its line's: one order, shared with requests for reviews of it (RFC #243).)
    return this.#onLine(`pr:${what.repo_id}#${what.number}`, { state: "unknown" } as PullAnswer, () => this.#onLine(known[1].line!, { state: "unknown" } as PullAnswer, async () => {
      const key = `op:${call}`;
      const kept = await this.ctx.storage.get<Op>(key);
      // Let go long ago: its receipt, and nothing done.
      const receipt = kept ? undefined : await this.#receiptOf<PullAnswer>(call);
      if (receipt && receipt !== "not_theirs") return receipt;
      const acting = await this.#acting(of);
      if (typeof acting === "string") return kept && kept.log !== "planned" ? this.#answerOf(key) : { state: acting };
      if ((await this.#reconcile(known[1].line!, acting)) !== "clear") return kept && kept.log !== "planned" ? this.#answerOf(key) : { state: "unknown" };
      // Asked again by the same request: what it came to, as it stands now; never written again.
      if (kept && kept.log !== "planned") return this.#answerOf(key);
      const opening = await this.ctx.storage.get<Op>(known[0]);
      if (opening?.log !== "confirmed" && opening?.log !== "differs") return { state: "unknown" };
      const ours = await this.#oursOf(known[0]);
      if (!ours) return { state: "refused", why: "mark" };
      return this.#change(key, kept, of, acting, ours, { work: recheck }, { kind: "pull_edit", opened: known[0], line: known[1].line, what, plan: (before) => ({ ...before, title: what.title, body: bodyWith(what.text, ours.mark) }), write: (pull, after) => patchPull(acting, what.repo, pull.number, { ...(after.title !== pull.title ? { title: after.title } : {}), ...(after.body.trimEnd() !== pull.body.trimEnd() ? { body: after.body } : {}) }) });
    }));
  }

  /**
   * Marks ready for review a draft pull request opened in this person's name from their work, when they ask for that
   * where they talk to the agent (`call`: that asking's own): only one opened in that same conversation (or, where it
   * is their own chat with the agent, anywhere), under the giving it was opened under, as the same account, while it is
   * ours and they may still write there. Asked again by the same call, it is what that call came to, as it stands now.
   */
  async pullReady(url: string, brain: string, session: string, anywhere: boolean, call: string, recheck: Recheck): Promise<PullAnswer> {
    // Let go long ago: its receipt, for its own conversation, before the line is held (it need not be free to say it).
    if (!(await this.ctx.storage.get(`op:${call}`))) {
      const receipt = await this.#receiptOf<PullAnswer>(call, { brain, session, anywhere });
      if (receipt === "not_theirs") return { state: "none" };
      if (receipt) return receipt;
    }
    const known = (await this.#steps()).find(([, each]) => identity(each) && each.pull?.url === url && inReach(each, brain, session, anywhere));
    if (!known?.[1].line || known[1].mark === undefined || known[1].account === undefined) return { state: "none" };
    const of = { generation: known[1].generation, mark: known[1].mark, account: known[1].account };
    // (The pull request's lock first, then its line's: one order, shared with requests for reviews of it (RFC #243).)
    return this.#onLine(`pr:${known[1].repo_id}#${known[1].pull!.number}`, { state: "unknown" } as PullAnswer, () => this.#onLine(known[1].line!, { state: "unknown" } as PullAnswer, async () => {
      const key = `op:${call}`;
      const kept = await this.ctx.storage.get<Op>(key);
      // Let go long ago: its receipt, and nothing done.
      const receipt = kept ? undefined : await this.#receiptOf<PullAnswer>(call);
      if (receipt && receipt !== "not_theirs") return receipt;
      const acting = await this.#acting(of);
      if (typeof acting === "string") return kept && kept.log !== "planned" ? this.#answerOf(key) : { state: acting };
      if ((await this.#reconcile(known[1].line!, acting)) !== "clear") return kept && kept.log !== "planned" ? this.#answerOf(key) : { state: "unknown" };
      if (kept && kept.log !== "planned") return this.#answerOf(key);
      const opening = await this.ctx.storage.get<Op>(known[0]);
      if (opening?.log !== "confirmed" && opening?.log !== "differs") return { state: "none" };
      const ours = await this.#oursOf(known[0]);
      if (!ours) return { state: "none" };
      return this.#change(key, kept, of, acting, ours, recheck, { kind: "pull_ready", opened: known[0], line: known[1].line, what: { repo: opening.repo, repo_id: opening.repo_id, number: opening.pull!.number, title: opening.title, text: "", brain, session }, plan: (before) => ({ ...before, draft: false }), write: (pull) => draftPull(acting, pull.node_id, false) });
    }));
  }

  /**
   * A change of a pull request the line opened (an update, or marking it ready): read now; not done where it is not
   * ours as the work left it (see whyNot); planned from what it is, and done only where that changes something.
   */
  async #change(key: string, kept: Op | undefined, of: { generation: number; mark: string; account: number }, acting: { token: string; account: number; version: string }, ours: Ours, recheck: Recheck | WorkCheck, step: { kind: "pull_edit" | "pull_ready"; opened: string; line?: string; what: { repo: string; repo_id: number; number: number; title: string; text: string; brain: string; session?: string }; plan: (before: PullState) => PullState; write: (pull: PullFacts, after: PullState) => Promise<Wrote> }): Promise<PullAnswer> {
    const { what } = step;
    if (!kept && !(await this.#room())) return { state: "full" };
    const now = Date.now();
    await this.ctx.storage.put(key, kept ?? ({ seq: await this.#nextSeq(), kind: step.kind, opened: step.opened, line: step.line, repo: what.repo, repo_id: what.repo_id, private: false, title: what.title, body: what.text, pull: (await this.ctx.storage.get<Op>(step.opened))?.pull, log: "planned", stage: "asked", created_at: now, deadline: now + LIMIT_MS, generation: of.generation, account: of.account, mark: of.mark, brain: what.brain, ...(what.session ? { session: what.session } : {}), v: 2 } satisfies Op));
    const writable = await this.#writable(acting, what.repo, what.repo_id);
    if (writable !== "yes") return this.#end(key, writable === "unknown" ? "later" : writable);
    const pull = await readPull(acting, what.repo, what.number);
    if (typeof pull === "string") return pull === "unknown" ? { state: "unknown" } : this.#end(key, pull === "unauthorised" ? "changed" : "no_access");
    const why = whyNot(pull, ours);
    if (why) return this.#end(key, "refused", { why, number: pull.number, url: pull.url });
    const before = stateOf(pull);
    const after = step.plan(before);
    await this.#advance(key, { before, after, pull: { number: pull.number, url: pull.url } });
    // Already so: done, and nothing of it to take back.
    if (differences(before, after).length === 0) return await this.#advance(key, { log: "confirmed" }), this.#answerOf(key);
    const samePull: Recheck = async () => {
      const current = await readPull(acting, what.repo, what.number);
      if (typeof current === "string") return current === "unknown" ? "later" : "no";
      return !whyNot(current, ours) && current.node_id === pull.node_id && current.head.sha === pull.head.sha &&
        differences(before, stateOf(current)).length === 0 ? "yes" : "no";
    };
    if ((await this.#write(key, of, ours, recheck, () => step.write(pull, after), samePull)) === "not_yet") return { state: "not_yet" };
    return this.#answerOf(key);
  }

  /**
   * Takes back one step of a pull request opened in this person's name, at their asking (`call`: that asking's own),
   * holding the line: whatever on it is not settled is settled first; then the latest step this did itself, judged done
   * as planned, with a state to go back to, not taken back yet. That step is chosen once, as it is first asked, and kept:
   * asked again by the same call it is that same step and what came of it, as it stands now. Done only where the pull
   * request is still as that step left it; said taken back only where it is judged so.
   */
  async #pullUndo(url: string, brain: string, session: string, anywhere: boolean, call: string, recheck: Recheck): Promise<UndoAnswer> {
    // Let go long ago: its receipt, for its own conversation, before the line is held (it need not be free to say it).
    if (!(await this.ctx.storage.get(`op:${call}`))) {
      const receipt = await this.#receiptOf<UndoAnswer>(call, { brain, session, anywhere });
      if (receipt === "not_theirs") return { state: "none" };
      if (receipt) return receipt;
    }
    const listed = await this.#steps();
    const known = listed.find(([, each]) => identity(each) && samePull(each, url) && inReach(each, brain, session, anywhere));
    // Requests for reviews of that pull request asked for from here (RFC #243): taken back the same way, one step at a time.
    const asked = listed.filter(([, each]) => each.kind === "reviewers" && samePull(each, url) && inReach(each, brain, session, anywhere));
    const kept0 = await this.ctx.storage.get<Op>(`op:${call}`);
    // Nothing of that pull request here for them: that is this asking's answer, kept under its call, for its own
    // conversation (asked again, the same, whatever has been done there since).
    if ((!known?.[1].line || known[1].mark === undefined || known[1].account === undefined) && asked.length === 0 && !kept0) return this.#noneKept(call, brain, session);
    const anchor = known?.[1] ?? asked[0]?.[1] ?? kept0!;
    // One lock for the pull request, then its line's (one order, always): steps of the line and requests for reviews of it never cross.
    const pr = `pr:${anchor.repo_id}#${anchor.pull?.number ?? 0}`;
    const line = known?.[1].line;
    return this.#onLine(pr, { state: "unknown" }, () => (line ? this.#onLine(line, { state: "unknown" } as UndoAnswer, () => this.#undoStep(url, brain, session, anywhere, call, line, known, recheck)) : this.#undoStep(url, brain, session, anywhere, call, undefined, undefined, recheck)));
  }

  /** "Nothing of it here": kept as this call's answer for good, for its own conversation, as any other receipt (§2 I4). */
  async #noneKept(call: string, brain: string, session: string): Promise<UndoAnswer> {
    const answer: UndoAnswer = { state: "none" };
    // (Any try of it kept is ended with it, in the same step: never let go later as anything else.)
    await this.ctx.storage.transaction(async (txn) => {
      await txn.delete(`op:${call}`);
      await txn.put(`receipt:${call}`, { kind: "pull_undo", answer, brain, session });
    });
    return answer;
  }

  /**
   * Settles, by reading only, every step of one pull request not settled yet (held under its lock): its draft's line, by
   * the line's own giving; requests for reviews of it, and their takings back. "clear" once none is left; "unknown" where
   * the line's could not be read just now; "later" where another could not.
   */
  async #settlePull(url: string, line: string | undefined, known: [string, Op] | undefined): Promise<"clear" | "unknown" | "later"> {
    if (line && known && known[1].mark !== undefined && known[1].account !== undefined) {
      const acting = await this.#acting({ generation: known[1].generation, mark: known[1].mark, account: known[1].account });
      if (typeof acting === "string" || (await this.#reconcile(line, acting)) !== "clear") {
        if ((await this.#steps()).some(([, op]) => op.line === line && unsettled(op))) return "unknown";
      }
    }
    for (const [each, op] of (await this.#steps()).filter(([, op]) => samePull(op, url) && unsettled(op) && (op.kind === "reviewers" || (op.kind === "pull_undo" && op.target_kind === "reviewers")))) {
      if (op.kind === "reviewers") await this.#settleReviewers(each);
      else await this.#settleTakeBack(each);
    }
    return (await this.#steps()).some(([, op]) => samePull(op, url) && unsettled(op)) ? "later" : "clear";
  }

  /** The one step chosen, and taken back (see #pullUndo): under the pull request's lock, and its line's where it has one. */
  async #undoStep(url: string, brain: string, session: string, anywhere: boolean, call: string, line: string | undefined, known: [string, Op] | undefined, recheck: Recheck): Promise<UndoAnswer> {
    const key = `op:${call}`;
    let kept = await this.ctx.storage.get<Op>(key);
    // Let go long ago: its receipt, and nothing done.
    const receipt = kept ? undefined : await this.#receiptOf<UndoAnswer>(call);
    if (receipt && receipt !== "not_theirs") return receipt;
    // One way for every asking, again or anew, a draft's step or a request for reviews (RFC #243): settle whatever of the
    // pull request is not settled, by reading only; asked again, answer as it then stands; otherwise, while any is not
    // settled, not yet. Mend what a taking back ended and did not mark. Then the latest, by its place in the order, under
    // its own giving; none: that is this asking's answer, kept.
    const settled = await this.#settlePull(url, line, known);
    kept = await this.ctx.storage.get<Op>(key);
    if (kept && kept.log !== "planned") return this.#undoAnswerOf(key);
    if (settled !== "clear") return { state: settled };
    for (const [, op] of (await this.#steps()).filter(([, op]) => op.kind === "pull_undo" && op.log === "confirmed" && op.undoes)) {
      const target = await this.ctx.storage.get<Op>(op.undoes!);
      if (target && !target.undone) await this.#advance(op.undoes!, { undone: { at: Date.now() } });
    }
    const steps = await this.#steps();
    const target = kept?.undoes ? steps.find(([each]) => each === kept!.undoes) : steps.filter(([, each]) => ((line !== undefined && each.line === line) || (each.kind === "reviewers" && samePull(each, url))) && undoable(each) && inReach(each, brain, session, anywhere)).sort(([, a], [, b]) => (b.seq ?? 0) - (a.seq ?? 0) || b.created_at - a.created_at)[0];
    if (!target) {
      // Nothing to take back: that is this asking's answer, kept (asked again, the same; never another step chosen). Kept
      // by what is known of the pull request here (a draft's opening, or a request for reviews of it), whoever's giving.
      const of = known?.[1] ?? steps.find(([, each]) => each.kind === "reviewers" && samePull(each, url) && inReach(each, brain, session, anywhere))?.[1];
      if (!of) return this.#noneKept(call, brain, session);
      const now = Date.now();
      await this.ctx.storage.put(key, { seq: await this.#nextSeq(), kind: "pull_undo", line, repo: of.repo, repo_id: of.repo_id, private: false, title: "", body: "", pull: of.pull, log: "refused", stage: "failed", ended: "nothing_left", created_at: now, deadline: now + LIMIT_MS, generation: of.generation, account: of.account, mark: of.mark, brain, session, v: 2 } satisfies Op);
      return { state: "nothing_left" };
    }
    const giving = target[1];
    if (giving.mark === undefined || giving.account === undefined) return this.#noneKept(call, brain, session);
    const acting = await this.#acting({ generation: giving.generation, mark: giving.mark, account: giving.account });
    if (typeof acting === "string") return { state: acting === "later" ? "later" : "changed" };
    const [targetKey, step] = target;
    if (step.kind === "reviewers") return this.#undoReviewers(key, kept, targetKey, step, brain, session, recheck);
    if (!step.pull || !step.after || step.mark === undefined || step.account === undefined) return { state: "none", op: step };
    const of = { generation: step.generation, mark: step.mark, account: step.account };
    // What the step changed: the opening, the whole of it (taken back by closing it); any other, just what it changed.
    const fields = step.kind === "pull" ? (["title", "body", "draft", "state", "base"] as const) : (differences(step.before!, step.after) as (keyof PullState)[]);
    if (!kept) {
      // (Not counted in the room: taking back is always able to begin, and is what frees it.)
      await this.#room();
      const now = Date.now();
      kept = { seq: await this.#nextSeq(), kind: "pull_undo", undoes: targetKey, target_kind: step.kind, opened: step.kind === "pull" ? targetKey : step.opened, line, repo: step.repo, repo_id: step.repo_id, private: false, title: step.title, body: "", pull: step.pull, log: "planned", stage: "asked", created_at: now, deadline: now + LIMIT_MS, generation: step.generation, account: step.account, mark: step.mark, brain, session, v: 2 };
      await this.ctx.storage.put(key, kept);
    }
    const writable = await this.#writable(acting, step.repo, step.repo_id);
    if (writable !== "yes") return writable === "unknown" ? { state: "unknown", op: step } : (await this.#end(key, writable), this.#undoAnswerOf(key));
    const ours = await this.#oursOf(step.kind === "pull" ? targetKey : (step.opened ?? ""));
    if (!ours) return await this.#end(key, "none"), this.#undoAnswerOf(key);
    const pull = await readPull(acting, step.repo, step.pull.number);
    if (typeof pull === "string") return pull === "unknown" ? { state: "unknown", op: step } : (await this.#end(key, pull === "unauthorised" ? "changed" : "no_access"), this.#undoAnswerOf(key));
    const mine = owned(pull, ours) ?? (pull.merged ? "merged" : undefined);
    if (mine) return await this.#end(key, "refused", { why: mine }), this.#undoAnswerOf(key);
    const now = stateOf(pull);
    // As it is to be once taken back: the opening's, closed; any other's, what it changed put back, the rest as it is now.
    const back: PullState = step.kind === "pull" ? { ...step.after, state: "closed" } : { ...now, ...Object.fromEntries(fields.map((field) => [field, step.before![field]])) };
    // Already as it is taken back to (read only: nothing to write): that step is taken back.
    if (differences(now, back).length === 0) {
      await this.#advance(key, { before: now, after: back, log: "confirmed" }, { key: targetKey, more: { undone: { at: Date.now() } } });
      return this.#undoAnswerOf(key);
    }
    // To write, the whole of what makes it the work's as the work left it (its base, open, at a head the work pushed): any of that otherwise, not touched.
    const why = whyNot(pull, ours);
    if (why) return await this.#end(key, "refused", { why }), this.#undoAnswerOf(key);
    // Nor where what the step changed is not as it left it (someone changed it since).
    const changed = differences(now, step.after).filter((field) => (fields as readonly string[]).includes(field));
    if (changed.length > 0) return await this.#end(key, "refused", { why: "changed", detail: changed.join(" and ") }), this.#undoAnswerOf(key);
    await this.#advance(key, { before: now, after: back });
    // Sent: only what is put back.
    const put = Object.fromEntries(fields.filter((field) => field === "title" || field === "body").map((field) => [field, back[field]])) as { title?: string; body?: string };
    const wrote = await this.#write(key, of, ours, recheck, () => (step.kind === "pull" ? patchPull(acting, step.repo, pull.number, { state: "closed" }) : step.kind === "pull_edit" ? patchPull(acting, step.repo, pull.number, put) : draftPull(acting, pull.node_id, true)));
    if (wrote === "not_yet") return { state: "not_yet", op: step };
    if ((await this.ctx.storage.get<Op>(key))?.log === "confirmed") await this.#advance(targetKey, { undone: { at: Date.now() } });
    return this.#undoAnswerOf(key);
  }

  // ———————————————————— Requests for reviews (RFC #243, docs/design/request-reviewers.zh-CN.md) ————————————————————

  /**
   * Asks for reviews of one pull request in this person's name, once for a call (§3.4). `batch`: the one batch of the
   * request or firing this is (§2 I1): one per pull request, held for good, so that a second call of the same request
   * for the same pull request is turned down. `recheck`: what the caller checks again just before anything is sent
   * (§2 I3a): the place, the person there, and what a timer was given to do; "later" leaves it to be gone on with.
   */
  async requestReviewers(call: string, batch: string, what: { repo: string; repo_id: number; number: number; users: string[]; teams: string[]; condition: "none" | "no_reviewer"; brain: string; session?: string; place?: string; timer?: string; /** The one account it may be done as (a reminder's, as set). */ account?: number }, recheck: () => Promise<"yes" | "no" | "later">): Promise<ReviewersAnswer> {
    const key = `op:${call}`;
    let kept = await this.ctx.storage.get<Op>(key);
    if (!kept) {
      const receipt = await this.#receiptOf<ReviewersAnswer>(call);
      if (receipt && receipt !== "not_theirs") return receipt;
    }
    if (kept && kept.kind !== "reviewers") return { state: "none" };
    if (!kept) {
      const stored = await this.#load();
      if (!stored?.grant || !this.#usable(stored.grant)) return { state: "unauthorised" };
      if (!stored.grant.mark) {
        stored.grant.mark = random(16);
        await this.ctx.storage.put("grant", stored);
      }
      const of = { generation: stored.generation, mark: stored.grant.mark, account: stored.grant.account };
      // (A reminder's: as the account it was set with, and no other; a new giving of the same account serves.)
      if (what.account !== undefined && of.account !== what.account) return { state: "changed" };
      // Room (its own, apart from issues, comments and steps of drafts), and the batch, and the record: in one step.
      await this.#reviewersRoom();
      const now = Date.now();
      const seq = await this.#nextSeq();
      const made = await this.ctx.storage.transaction(async (txn) => {
        if (await txn.get(key)) return "again" as const;
        const batchKey = `batch:${batch}:${what.repo_id}#${what.number}`;
        const holder = await txn.get<string>(batchKey);
        if (holder !== undefined && holder !== call) return "batch" as const;
        const count = [...(await txn.list<Op>({ prefix: "op:" })).values()].filter((each) => each.kind === "reviewers").length;
        if (count >= MAX_OPS) return "full" as const;
        await txn.put(batchKey, call);
        await txn.put(key, { seq, kind: "reviewers", repo: what.repo, repo_id: what.repo_id, private: false, title: "", body: "", number: what.number, pull: { number: what.number, url: `https://github.com/${what.repo}/pull/${what.number}` }, rv: { asked: { users: [...new Set(what.users.map(lower))], teams: [...new Set(what.teams.map(lower))] }, condition: what.condition, batch, ...(what.session !== undefined ? { say: { session: what.session, ...(what.place ? { target: what.place } : {}), ...(what.timer ? { timer: what.timer } : {}) } } : {}) }, log: "planned", stage: "asked", created_at: now, deadline: now + LIMIT_MS, generation: of.generation, account: of.account, mark: of.mark, brain: what.brain, ...(what.session ? { session: what.session } : {}), v: 2 } satisfies Op);
        return "made" as const;
      });
      if (made === "batch" || made === "full") return { state: made };
      kept = (await this.ctx.storage.get<Op>(key))!;
    }
    const op = kept;
    const answer = await this.#onLine(`pr:${op.repo_id}#${op.number}`, { state: "busy" } as ReviewersAnswer, async () => {
      const now = (await this.ctx.storage.get<Op>(key))!;
      if (unsettled(now)) await this.#settleReviewers(key);
      if (now.log !== "planned") return reviewersAnswerFrom((await this.ctx.storage.get<Op>(key))!);
      return this.#askReviewers(key, recheck);
    });
    // (A word owed of it is told now, where it can be; otherwise on this object's own wake-up.)
    if (owesWord((await this.ctx.storage.get<Op>(key)) ?? ({} as Op))) await this.#tellOwed().catch(() => true);
    return answer;
  }

  /** The one try of a planned request for reviews (§3.4 steps 4–8), holding the pull request's lock. */
  async #askReviewers(key: string, recheck: () => Promise<"yes" | "no" | "later">): Promise<ReviewersAnswer> {
    const op = (await this.ctx.storage.get<Op>(key))!;
    const rv = op.rv!;
    const of = { generation: op.generation, mark: op.mark!, account: op.account! };
    const acting = await this.#acting(of);
    if (acting === "later") return { state: "later" };
    if (typeof acting === "string") return this.#endReviewers(key, "changed");
    const get = getWith(acting.token);
    // May ask for reviews there (triage or more), and the name is still that repository.
    const seen = await get(`/repos/${op.repo}`);
    if (seen === "unreachable") return { state: "later" };
    if (seen.status === 401) return await this.#refused(acting.version), this.#endReviewers(key, "changed");
    const perms = (seen.body as { id?: unknown; permissions?: Record<string, unknown> } | null) ?? null;
    if (seen.status === 404 || seen.status === 403 || (perms && perms.id !== op.repo_id)) return this.#endReviewers(key, "no_access");
    if (seen.status !== 200 || !perms) return { state: "later" };
    if (!["triage", "push", "maintain", "admin"].some((each) => perms.permissions?.[each] === true)) return this.#endReviewers(key, "no_access");
    const pr = await get(`/repos/${op.repo}/pulls/${op.number}`);
    if (pr === "unreachable") return { state: "later" };
    if (pr.status === 404) return this.#endReviewers(key, "no_pull");
    const pull = pr.status === 200 ? pullOf(pr.body) : undefined;
    if (!pull) return { state: "later" };
    if (pull.merged) return this.#endReviewers(key, "merged");
    if (pull.state === "closed") return this.#endReviewers(key, "closed");
    const before = await standingOf(get, op.repo, op.number!);
    if (typeof before !== "object") return { state: "later" };
    // The condition it was asked under, read again now (§2 I2): where it does not hold, nothing is sent.
    if (rv.condition === "no_reviewer" && (before.users.length > 0 || before.teams.length > 0 || before.reviewed.length > 0 || before.reviewed_unknown)) {
      await this.#advance(key, { rv: { ...rv, before, author: pull.author, node_id: pull.node_id, nothing: "condition", attributed: { users: {}, teams: {} } }, pull: { number: pull.number, url: pull.url }, log: "confirmed" });
      return reviewersAnswerFrom((await this.ctx.storage.get<Op>(key))!);
    }
    const skipped: { target: string; why: string }[] = [];
    const users: string[] = [];
    for (const login of rv.asked.users) {
      if (login === pull.author) skipped.push({ target: login, why: "author" });
      else if (before.users.includes(login)) skipped.push({ target: login, why: "already" });
      else {
        const may = await get(`/repos/${op.repo}/assignees/${encodeURIComponent(login)}`);
        if (may === "unreachable" || (may.status !== 204 && may.status !== 404)) return { state: "later" };
        if (may.status === 404) skipped.push({ target: login, why: "not_collaborator" });
        else users.push(login);
      }
    }
    const teams = rv.asked.teams.filter((team) => (before.teams.includes(team) ? (skipped.push({ target: `team:${team}`, why: "already" }), false) : true));
    const targets: Targets = { users, teams };
    await this.#advance(key, { rv: { ...rv, before, author: pull.author, node_id: pull.node_id, skipped, targets }, pull: { number: pull.number, url: pull.url } });
    if (users.length + teams.length === 0) {
      await this.#advance(key, { rv: { ...rv, before, author: pull.author, node_id: pull.node_id, skipped, targets, nothing: "none_left", attributed: { users: {}, teams: {} } }, log: "confirmed" });
      return reviewersAnswerFrom((await this.ctx.storage.get<Op>(key))!);
    }
    // Last, just before it is sent: what the caller rests on, and the giving it is sent under (§2 I3a); then claimed by
    // this call, at once: planned → maybe_sent, or nothing (let go meanwhile, or moved on): never sent twice. The
    // wake-up that settles it is set in the same step, so that whatever becomes of the sending, it is settled.
    // (Owed a word of what it comes to, from here, unless this very call settles it and answers it: see #tellOwed.)
    const claim = async (txn: DurableObjectTransaction, at: number) => {
      const rv = (await txn.get<Op>(key))?.rv;
      return rv !== undefined && claimPlanned(txn, key, at, { rv: { ...rv, pending: true } }, true);
    };
    const out = await this.#claimAndSend({ recheck, of, deadline: { of: key }, brain: null, claim }, () => sendReviewers(acting.token, op.repo, op.number!, "POST", targets));
    if ("not" in out) {
      if (out.not === "not_yet") return { state: "not_yet" };
      if (out.not === "withdrawn" || out.not === "changed") return this.#endReviewers(key, out.not);
      return reviewersAnswerFrom((await this.ctx.storage.get<Op>(key))!);
    }
    const sent = out.sent;
    if (sent.state === "refused") return await this.#advance(key, { log: "refused", ended: "refused", why: `github_${sent.status}`, ...(sent.detail ? { detail: sent.detail } : {}) }), reviewersAnswerFrom((await this.ctx.storage.get<Op>(key))!);
    if (sent.state === "unauthorised") return await this.#refused(acting.version), await this.#advance(key, { log: "refused", ended: "changed" }), reviewersAnswerFrom((await this.ctx.storage.get<Op>(key))!);
    // (Not answered: looked at again by this object's own wake-up, by reading only, until it is settled.)
    if (sent.state === "unknown") return await this.#advance(key, { log: "unconfirmed" }), await this.#wakeIn(LAND_MS), reviewersAnswerFrom((await this.ctx.storage.get<Op>(key))!);
    const kept = (await this.ctx.storage.get<Op>(key))!;
    await this.#advance(key, { accepted: true, rv: { ...kept.rv!, present: presentOf(sent.body), answered_at: sent.at } });
    // (Settled here, within the call that answers it: no word owed of it after; see #settleOne.)
    await this.#settleReviewers(key, true);
    return reviewersAnswerFrom((await this.ctx.storage.get<Op>(key))!);
  }

  /**
   * Settles one request for reviews not settled yet, by reading only (§2 I5, I6): one GitHub took is attributed target by
   * target by its events; once that can be done (or once it no longer can be, past LAND_MS, its targets with no event of
   * this request's not known), it is confirmed or differs. One never answered is never anyone's: once LAND_MS is past and
   * a whole reading is had, presumed not written where none of its targets is requested, otherwise uncertain; a day on,
   * uncertain whatever.
   */
  async #settleReviewers(key: string, inCall = false): Promise<void> {
    await this.#settleOne(key, inCall);
    // (One still not settled is looked at again by this object's own wake-up, until it is: see alarm. One settled with a
    // word owed of it is told at once: see #tellOwed.)
    const after = await this.ctx.storage.get<Op>(key);
    if (after && unsettled(after)) await this.#wakeIn(LAND_MS);
    else if (after && owesWord(after)) await this.#wakeIn(0);
  }

  /** Tells, where it was asked, what each owed came to; kept owed until the conversation says it has it, tried again until then. */
  async #tellOwed(): Promise<boolean> {
    let left = false;
    for (const [key, op] of (await this.#steps()).filter(([, each]) => owesWord(each))) {
      const answer = reviewersAnswerFrom(op);
      if (answer.state !== "done" || !op.brain || !op.rv?.say) {
        await this.#advance(key, { rv: { ...op.rv!, told: true } });
        continue;
      }
      const heard = await this.env.BRAIN.getByName(op.brain).reviewersSettled(op.rv.say.session, key.slice("op:".length), answer.url, answer.ours, op.rv.say.target, op.rv.say.timer).then((each) => (each.ok ? "yes" : each.never ? "never" : "no"), () => "no" as const);
      // (Nowhere left to say it: let go, as told; otherwise tried again, until its time is over.)
      if (heard !== "no") await this.#advance(key, { rv: { ...op.rv, told: true } });
      else left = true;
    }
    return left;
  }

  /** Wakes this object again within so long, unless it is to wake sooner already. */
  async #wakeIn(ms: number): Promise<void> {
    const at = Date.now() + ms;
    const set = await this.ctx.storage.getAlarm();
    if (set === null || set > at) await this.ctx.storage.setAlarm(at);
  }

  /**
   * Requests for reviews not settled yet, settled now by reading only (§2 I5): each that comes out GitHub's taking it, and
   * this request's own, is said where it was asked (the person may have been told only that it was not known yet).
   * Says how long until it is to be looked at again, where some are still not settled.
   */
  async #settleDueReviewers(): Promise<number | undefined> {
    let left = false;
    for (const [key, op] of (await this.#steps()).filter(([, each]) => each.kind === "reviewers" && unsettled(each))) {
      if (await this.#held(`pr:${op.repo_id}#${op.number}`)) {
        left = true;
        continue;
      }
      await this.#onLine(`pr:${op.repo_id}#${op.number}`, undefined, () => this.#settleReviewers(key));
      const now = await this.ctx.storage.get<Op>(key);
      if (!now || unsettled(now)) left = true;
    }
    // (Takings back not settled yet: the same, by reading who is asked now.)
    for (const [key, op] of (await this.#steps()).filter(([, each]) => each.kind === "pull_undo" && each.target_kind === "reviewers" && unsettled(each))) {
      // (Under the pull request's lock, as every write of its steps is: never across a taking back under way.)
      if (await this.#held(`pr:${op.repo_id}#${op.number}`)) {
        left = true;
        continue;
      }
      await this.#onLine(`pr:${op.repo_id}#${op.number}`, undefined, () => this.#settleTakeBack(key));
      if (unsettled((await this.ctx.storage.get<Op>(key)) ?? op)) left = true;
    }
    const owed = await this.#tellOwed();
    // (The soonest of what is owed: a word not told yet sooner than one not settled yet.)
    return owed ? 15_000 : left ? LAND_MS : undefined;
  }

  async #settleOne(key: string, inCall = false): Promise<void> {
    const op = await this.ctx.storage.get<Op>(key);
    if (!op || !unsettled(op) || op.kind !== "reviewers" || !op.rv?.targets || op.sent_at === undefined) return;
    const held = await this.#token();
    const now = Date.now();
    const old = now >= op.sent_at + SETTLE_WITHIN_MS;
    if (!held || held === "later") return void (old && (await this.#advance(key, { log: "uncertain" })));
    const get = getWith(held.token);
    const read = await eventsSince(get, op.repo, op.number!, op.sent_at - SKEW_MS);
    if (op.accepted) {
      if (read === "unreachable") {
        if (op.log === "maybe_sent") await this.#advance(key, { log: "unconfirmed" });
        if (old) await this.#advance(key, { log: "differs", rv: { ...op.rv, attributed: attribute(op.rv.targets, { users: op.rv.before?.users ?? [], teams: op.rv.before?.teams ?? [] }, op.rv.present, { events: [], complete: false }, op.account ?? -1, { from: op.sent_at, to: op.rv.answered_at ?? op.sent_at }) } });
        return;
      }
      const attributed = attribute(op.rv.targets, { users: op.rv.before?.users ?? [], teams: op.rv.before?.teams ?? [] }, op.rv.present, read, op.account ?? -1, { from: op.sent_at, to: op.rv.answered_at ?? op.sent_at });
      const all = [...Object.values(attributed.users), ...Object.values(attributed.teams)];
      // GitHub's events can come a little after its answer: one not there yet is waited for, until it could no longer be.
      const waiting = all.some((each) => each.as === "unknown" && (each.why === "no_event" || each.why === "incomplete"));
      if (waiting && now < op.sent_at + LAND_MS && !old) return void (op.log === "maybe_sent" && (await this.#advance(key, { log: "unconfirmed" })));
      const allOk = all.every((each) => each.as === "ours" || each.as === "satisfied");
      // (What it came to, and whether a word of it is still owed, in one write: settled within the call that answers it, none is.)
      // (A reminder's is said by the system, always, owed until the conversation has it: never cleared here.)
      await this.#advance(key, { log: allOk ? "confirmed" : "differs", rv: { ...op.rv, attributed, ...(inCall && !op.rv.say?.timer ? { pending: undefined } : {}) } });
      return;
    }
    // Never answered: never anyone's (§2 I6).
    if (now < op.sent_at + LAND_MS && !old) return void (op.log === "maybe_sent" && (await this.#advance(key, { log: "unconfirmed" })));
    const standing = await standingOf(get, op.repo, op.number!);
    if (typeof standing !== "object" || read === "unreachable" || !read.complete) return void (old && (await this.#advance(key, { log: "uncertain" })));
    const there = op.rv.targets.users.some((each) => standing.users.includes(each)) || op.rv.targets.teams.some((each) => standing.teams.includes(each)) || read.events.some((each) => each.by === op.account && each.event === "review_requested");
    await this.#advance(key, { log: there ? "uncertain" : "presumed_unwritten" });
  }

  /** Ends a request for reviews in nothing sent, with what it is answered. */
  async #endReviewers(key: string, ended: NonNullable<Op["ended"]>): Promise<ReviewersAnswer> {
    await this.#advance(key, { log: "refused", ended });
    return reviewersAnswerFrom((await this.ctx.storage.get<Op>(key))!);
  }

  /**
   * Takes back one request for reviews (§3.5, §2 I3b, I7): only its own targets, each only while it is still requested,
   * not reviewed, and nothing has happened about it since this request's own event; one DELETE at most.
   */
  async #undoReviewers(key: string, kept: Op | undefined, targetKey: string, step: Op, brain: string, session: string, recheck: Recheck): Promise<UndoAnswer> {
    const of = { generation: step.generation, mark: step.mark!, account: step.account! };
    if (!kept) {
      const now = Date.now();
      kept = { seq: await this.#nextSeq(), kind: "pull_undo", undoes: targetKey, target_kind: "reviewers", repo: step.repo, repo_id: step.repo_id, private: false, title: "", body: "", number: step.number, pull: step.pull, log: "planned", stage: "asked", created_at: now, deadline: now + LIMIT_MS, generation: step.generation, account: step.account, mark: step.mark, brain, session, v: 2 };
      await this.ctx.storage.put(key, kept);
    }
    const acting = await this.#acting(of);
    if (acting === "later") return { state: "later" };
    if (typeof acting === "string") return await this.#end(key, "changed"), this.#undoAnswerOf(key);
    const get = getWith(acting.token);
    const seen = await get(`/repos/${step.repo}`);
    if (seen === "unreachable") return { state: "later" };
    // (GitHub no longer takes the authorisation: it is over, and this is not done.)
    if (seen.status === 401) return await this.#refused(acting.version), await this.#end(key, "changed"), this.#undoAnswerOf(key);
    const perms = (seen.body as { id?: unknown; permissions?: Record<string, unknown> } | null) ?? null;
    if (seen.status === 404 || seen.status === 403 || (perms && perms.id !== step.repo_id)) return await this.#end(key, "no_access"), this.#undoAnswerOf(key);
    if (seen.status !== 200 || !perms) return { state: "later" };
    if (!["triage", "push", "maintain", "admin"].some((each) => perms.permissions?.[each] === true)) return await this.#end(key, "no_access"), this.#undoAnswerOf(key);
    // The same pull request it was asked of (by GitHub's own id for it).
    const pr = await get(`/repos/${step.repo}/pulls/${step.number}`);
    if (pr === "unreachable") return { state: "later" };
    const pull = pr.status === 200 ? pullOf(pr.body) : undefined;
    if (!pull) return pr.status === 404 ? (await this.#end(key, "none"), this.#undoAnswerOf(key)) : { state: "later" };
    if (pull.node_id !== step.rv?.node_id) return await this.#end(key, "none"), this.#undoAnswerOf(key);
    const now = await standingOf(get, step.repo, step.number!);
    if (typeof now !== "object") return { state: "later" };
    const read = await eventsSince(get, step.repo, step.number!, (step.sent_at ?? 0) - SKEW_MS);
    if (read === "unreachable") return { state: "later" };
    const { remove, kept: left } = takeBack(oursOf(step), now, read);
    // (What could not be seen just now is not an end: the step stays to be taken back, and this asking is gone on with later.)
    if (left.some((each) => each.why === "incomplete")) return { state: "later" };
    await this.#advance(key, { rv_undo: { removed: remove, kept: left } });
    if (remove.users.length + remove.teams.length === 0) {
      await this.#advance(key, { log: "confirmed" }, { key: targetKey, more: { undone: { at: Date.now() } } });
      return this.#undoAnswerOf(key);
    }
    // Last, just before it is sent (§2 I3b, RFC #257 §4.3): the request, the giving, then claimed and sent.
    // (Settled by this object's own wake-up, whatever becomes of the sending: set in the same step.)
    const claim = (txn: DurableObjectTransaction, at: number) => claimPlanned(txn, key, at, {}, true);
    const out = await this.#claimAndSend({ recheck, of, deadline: { of: key }, brain: null, claim }, () => sendReviewers(acting.token, step.repo, step.number!, "DELETE", remove));
    if ("not" in out) {
      if (out.not === "not_yet") return { state: "not_yet" };
      if (out.not === "withdrawn" || out.not === "changed") return await this.#end(key, out.not), this.#undoAnswerOf(key);
      return this.#undoAnswerOf(key);
    }
    const sent = out.sent;
    if (this.failWritesAfterSend > 0) (this.failWritesAfterSend--, (this.failWrites = 1));
    if (sent.state === "refused") return await this.#advance(key, { log: "refused", ended: "refused", why: `github_${sent.status}`, ...(sent.detail ? { detail: sent.detail } : {}) }), this.#undoAnswerOf(key);
    if (sent.state === "unauthorised") return await this.#refused(acting.version), await this.#advance(key, { log: "refused", ended: "changed" }), this.#undoAnswerOf(key);
    if (sent.state === "accepted") await this.#advance(key, { accepted: true });
    await this.#settleTakeBack(key);
    return this.#undoAnswerOf(key);
  }

  /** Settles a taking back of a request for reviews, by reading who is requested now: those it took back gone, it is done. */
  async #settleTakeBack(key: string): Promise<void> {
    const op = await this.ctx.storage.get<Op>(key);
    if (!op || !unsettled(op) || !op.rv_undo || op.sent_at === undefined) return;
    // (Never known, a day on: uncertain, for good, like a request never answered; looked at no more.)
    const unknown = async () => {
      if (op.log === "maybe_sent") await this.#advance(key, { log: "unconfirmed" });
      if (Date.now() >= op.sent_at! + SETTLE_WITHIN_MS) await this.#advance(key, { log: "uncertain" });
    };
    const held = await this.#token();
    if (!held || held === "later") return unknown();
    const now = await standingOf(getWith(held.token), op.repo, op.number!);
    if (typeof now !== "object") return unknown();
    const gone = op.rv_undo.removed.users.every((each) => !now.users.includes(each)) && op.rv_undo.removed.teams.every((each) => !now.teams.includes(each));
    if (gone) {
      await this.#advance(key, { log: "confirmed", changed: true }, op.undoes ? { key: op.undoes, more: { undone: { at: Date.now() } } } : undefined);
      return;
    }
    if (op.accepted || Date.now() >= op.sent_at + LAND_MS) await this.#advance(key, { log: op.accepted ? "differs" : "presumed_unwritten", ...(op.accepted ? { differs: ["requested reviewers"] } : {}) });
    else if (op.log === "maybe_sent") await this.#advance(key, { log: "unconfirmed" });
  }

  /**
   * A change of an issue's labels or assignees in this person's name (RFC #257 §5), as a request for reviews is (#247):
   * kept under its call (one record, however often it is asked); a request with the same intent in the same run is that
   * one; under the issue's lock, the one try (#askSet), or what it came to.
   */
  async editMembers(call: string, what: { kind: "labels" | "assignees"; repo: string; repo_id: number; private: boolean; number: number; verb: "add" | "remove"; items: string[]; brain: string; session?: string; run?: string; until?: number }, recheck: () => Promise<"yes" | "no" | "later">): Promise<SetAnswer> {
    const key = `op:${call}`;
    let kept = await this.ctx.storage.get<Op>(key);
    if (kept && kept.kind !== what.kind) return { state: "none" };
    // (Let go of before, under this very call: its end, from its receipt, and never sent again.)
    if (!kept) {
      const receipt = await this.#receiptOf<SetOutcome>(call);
      if (receipt && receipt !== "not_theirs") return { state: "receipt", outcome: receipt };
    }
    if (!kept) {
      const stored = await this.#load();
      const generation = stored?.generation ?? 1;
      const now = Date.now();
      const made = await this.ctx.storage.transaction(async (txn) => {
        if (await txn.get(key)) return { made: true as const };
        // (The same intent, on the same issue, in the same run: that one, never a second write: RFC #257, by what was asked only.)
        const intent = what.run ? `intent:${what.run}:${what.repo_id}#${what.number}:${intentOf(what.kind, what)}` : undefined;
        const holder = intent ? await txn.get<string>(intent) : undefined;
        if (holder !== undefined && holder !== call) return { same: holder as string };
        const count = [...(await txn.list<Op>({ prefix: "op:" })).values()].filter((each) => each.kind === "labels" || each.kind === "assignees" || each.kind === "set_undo").length;
        if (count >= MAX_OPS) return { full: true as const };
        if (intent) await txn.put(intent, call);
        await txn.put(key, { seq: 0, kind: what.kind, repo: what.repo, repo_id: what.repo_id, private: what.private, title: "", body: "", number: what.number, log: "planned", stage: "asked", edit: { verb: what.verb, items: what.items }, created_at: now, deadline: Math.min(now + LIMIT_MS, what.until ?? Infinity), generation, brain: what.brain, v: 2, ...(what.session ? { session: what.session } : {}), ...(what.run ? { run: what.run } : {}) } satisfies Op);
        return { made: true as const };
      });
      if ("full" in made) {
        // Room: settled ones long past let go, each with its taking back and its intent, together; never one under way.
        if ((await this.#setsRoom()) && !(await this.ctx.storage.get<Op>(key))) return this.editMembers(call, what, recheck);
        return { state: "full" };
      }
      if ("same" in made && made.same) return this.editMembers(made.same, what, recheck);
      kept = (await this.ctx.storage.get<Op>(key))!;
    }
    const op = kept;
    return this.#onLine(issueLine(op), { state: "busy" } as SetAnswer, async () => {
      const now = (await this.ctx.storage.get<Op>(key))!;
      if (unsettled(now)) await this.#settleSet(key);
      const after = (await this.ctx.storage.get<Op>(key))!;
      if (after.log !== "planned") return { state: "kept", op: after };
      return this.#askSet(key, recheck);
    });
  }

  /** The one try of a planned change of labels or assignees, holding the issue's lock: the baseline, the claim and the one write. */
  async #askSet(key: string, recheck: () => Promise<"yes" | "no" | "later">): Promise<SetAnswer> {
    const op = (await this.ctx.storage.get<Op>(key))!;
    const kind = op.kind as EditKind;
    const edit = op.edit!;
    const stored = await this.#load();
    if (!stored?.grant || stored.generation !== op.generation) return stored?.generation !== op.generation && stored ? (await this.#advance(key, { log: "refused", ended: "changed" }), { state: "kept", op: (await this.ctx.storage.get<Op>(key))! }) : { state: "unauthorised" };
    if (Date.now() >= op.deadline) return await this.#advance(key, { log: "refused", ended: "failed", why: "late" }), { state: "kept", op: (await this.ctx.storage.get<Op>(key))! };
    const held = await this.#token();
    if (held === "later") return { state: "later" };
    if (!held) return { state: "unauthorised" };
    if (!stored.grant.mark) {
      stored.grant.mark = random(16);
      await this.ctx.storage.put("grant", stored);
    }
    const of = { generation: op.generation, mark: stored.grant.mark, account: held.account };
    const end = async (why: string) => (await this.#advance(key, { log: "refused", ended: "refused", why }), { state: "kept" as const, op: (await this.ctx.storage.get<Op>(key))! });
    const get = getWith(held.token);
    const seen = await get(`/repos/${op.repo}`);
    if (seen === "unreachable") return { state: "later" };
    if (seen.status === 401) return await this.#refused(held.version), { state: "unauthorised" };
    const repository = (seen.body as { id?: unknown; private?: unknown } | null) ?? null;
    if (seen.status === 404 || seen.status === 403) return end("no_access");
    if (seen.status >= 300 && seen.status < 400) return end("moved");
    if (seen.status !== 200 || !repository) return { state: "later" };
    if (repository.id !== op.repo_id) return end("moved");
    if (op.private && repository.private === false) return end("audience");
    // The baseline, read under the lock this write holds: what is there just before, and what it is called.
    const at = await get(`/repos/${op.repo}/issues/${op.number}`);
    if (at === "unreachable") return { state: "later" };
    if (at.status === 401) return await this.#refused(held.version), { state: "unauthorised" };
    if (at.status === 404 || at.status === 410 || (at.status >= 300 && at.status < 400)) return end("no_target");
    if (at.status === 403) return end("no_triage");
    const it = at.status === 200 ? (at.body as { title?: unknown; html_url?: unknown } | null) : null;
    const before = it ? membersOf(kind, it) : undefined;
    if (!it || typeof it.title !== "string" || typeof it.html_url !== "string" || !before) return { state: "later" };
    const skipped: { target: string; why: string }[] = [];
    const targets: string[] = [];
    for (const name of edit.items) {
      if ((edit.verb === "add") === before.has(normal(kind, name))) skipped.push({ target: name, why: "already" });
      else if (kind === "assignees" && edit.verb === "add") {
        const may = await get(`/repos/${op.repo}/assignees/${encodeURIComponent(normal(kind, name))}`);
        if (may === "unreachable" || (may.status !== 204 && may.status !== 404)) return { state: "later" };
        if (may.status === 404) skipped.push({ target: name, why: "not_assignable" });
        else targets.push(name);
      } else targets.push(name);
    }
    const handle = [...crypto.getRandomValues(new Uint8Array(6))].map((b) => b.toString(16).padStart(2, "0")).join("");
    const frozen: Edit = { ...edit, before: [...before], targets, skipped, handle };
    await this.#advance(key, { edit: frozen, target: { title: it.title, url: it.html_url } });
    if (targets.length === 0) return await this.#advance(key, { log: "confirmed", edit: { ...frozen, nothing: skipped.every((each) => each.why === "already") ? "already" : "none_left", attributed: {} } }), { state: "kept", op: (await this.ctx.storage.get<Op>(key))! };
    // (What would be sent, built before anything is claimed: one that cannot be made is refused with nothing claimed.)
    const request = setRequest(kind, op.repo, op.number!, edit.verb, targets);
    if (!request) return end("not_accepted");
    // Last, just before it is sent: the place and the person there, the giving it is sent under, and (where it was asked
    // for there) still wanted, what the person has said since heard first; then claimed, at once: planned → maybe_sent,
    // with the wake-up that settles it, in one step. Never sent twice.
    const claim = (txn: DurableObjectTransaction, at: number) => claimPlanned(txn, key, at, { account: of.account, mark: of.mark }, true);
    const out = await this.#claimAndSend({ recheck, of, deadline: { of: key }, brain: op.brain ? { name: op.brain, call: key.slice("op:".length) } : null, claim }, () =>
      // (No answer, undefined: it may have been taken.)
      github(held.token, request.path, { method: request.method, ...(request.body ? { body: request.body } : {}) }).catch(() => undefined),
    );
    if ("not" in out) {
      if (out.not === "not_yet") return { state: "not_yet" };
      if (out.not === "held") return { state: "held" };
      if (out.not === "withdrawn" || out.not === "changed") return end(out.not);
      return { state: "kept", op: (await this.ctx.storage.get<Op>(key))! };
    }
    const sent: Response | undefined = out.sent;
    if (sent?.status === 401) return await this.#refused(held.version), await this.#advance(key, { log: "refused", ended: "changed" }), { state: "kept", op: (await this.ctx.storage.get<Op>(key))! };
    if (sent && [403, 404, 410, 422].includes(sent.status)) return end(sent.status === 403 ? "no_triage" : sent.status === 422 ? "not_accepted" : "no_target");
    const present = sent?.ok ? membersOf(kind, await sent.json().catch(() => null)) : undefined;
    if (!present) return await this.#advance(key, { log: "unconfirmed" }), await this.#wakeIn(LAND_MS), { state: "kept", op: (await this.ctx.storage.get<Op>(key))! };
    await this.#advance(key, { accepted: true, edit: { ...frozen, present: [...present], answered_at: Date.now() } });
    await this.#settleSet(key);
    return { state: "kept", op: (await this.ctx.storage.get<Op>(key))! };
  }

  /**
   * Settles a change of labels or assignees, by reading only: one GitHub answered is attributed name by name by its
   * events (waiting a while for events not there yet), excluding any another change has claimed; one never answered is
   * never anyone's: presumed not written where none of it is so past LAND_MS, otherwise only so now.
   */
  async #settleSet(key: string): Promise<void> {
    const op = await this.ctx.storage.get<Op>(key);
    if (!op || !unsettled(op) || !op.edit?.targets || op.sent_at === undefined) return;
    const kind = op.kind as EditKind;
    const edit = op.edit as Edit & { targets: string[] };
    const now = Date.now();
    const old = now >= op.sent_at + SETTLE_WITHIN_MS;
    // (Read only under the giving it was sent under, as the same account, and of the repository by its number: never by
    // whatever the name means now, nor with whatever authorisation stands now.)
    const held = await this.#token();
    const bound = held && held !== "later" && op.mark !== undefined && op.account !== undefined && held.account === op.account && this.#stands(await this.#load(), { generation: op.generation, mark: op.mark, account: op.account });
    if (!held || held === "later" || !bound) return void (old && (await this.#advance(key, { log: "uncertain" })));
    const get = getWith(held.token);
    const at = `/repositories/${op.repo_id}`;
    const read = await editEventsSince(get, at, op.number!, op.sent_at - SKEW_MS, kind);
    if (op.accepted && edit.present) {
      // (Events other changes of this person's have claimed are not this one's to claim.)
      const claimed = await this.#claimedEvents(key);
      const attributed = attributeMembers(kind, edit.verb, edit.targets, new Set(edit.present), read, op.account ?? -1, { from: op.sent_at, to: edit.answered_at ?? op.sent_at }, claimed, this.env.GITHUB_CLIENT_ID || undefined);
      const waiting = Object.values(attributed).some((each) => each.as === "so_now") && (read === "unreachable" || !read.complete || !read.events.length);
      if (waiting && now < op.sent_at + LAND_MS) return void (op.log === "maybe_sent" && (await this.#advance(key, { log: "unconfirmed" })));
      const all = Object.values(attributed).every((each) => each.as === "ours");
      await this.#advance(key, { log: all ? "confirmed" : "differs", edit: { ...edit, attributed } });
      return;
    }
    if (now < op.sent_at + LAND_MS && !old) return void (op.log === "maybe_sent" && (await this.#advance(key, { log: "unconfirmed" })));
    const issue = await get(`${at}/issues/${op.number}`);
    const members = issue !== "unreachable" && issue.status === 200 ? membersOf(kind, issue.body) : undefined;
    if (!members) return void (old && (await this.#advance(key, { log: "uncertain" })));
    const so = edit.targets.filter((name) => (edit.verb === "add") === members.has(normal(kind, name)));
    if (so.length === 0) return void (await this.#advance(key, { log: "presumed_unwritten" }));
    // (So now, but never answered: never claimed as this change's own.)
    await this.#advance(key, { log: "uncertain", edit: { ...edit, attributed: Object.fromEntries(edit.targets.map((name) => [name, so.includes(name) ? { as: "so_now" } : { as: "unknown" }])) } });
  }

  /**
   * Lets go of the oldest settled change of labels or assignees whose time is long past, with its taking back and its
   * intent index, in one step: never one not settled, nor one whose taking back may still be under way, nor one whose
   * issue is held now. Whether one was let go.
   */
  async #setsRoom(): Promise<boolean> {
    const now = Date.now();
    const all = (await this.#steps()).filter(([, each]) => each.kind === "labels" || each.kind === "assignees").sort(([, a], [, b]) => a.created_at - b.created_at);
    for (const [key, each] of all) {
      // A plan never claimed whose time is over is ended as abandoned; a settled one, once its time is long past. Never one under way.
      const expiredPlan = each.log === "planned" && now >= each.deadline;
      if (!expiredPlan && (now < each.deadline + KEPT_AFTER_MS || unsettled(each) || each.log === "planned")) continue;
      if (await this.#held(issueLine(each))) continue;
      if (await this.#letGoSet(key)) return true;
    }
    return false;
  }

  /**
   * Lets go of one change of labels or assignees (as #letGo does a step of a pull request): in one transaction, a plan
   * never claimed is ended as abandoned; a receipt of its end alone is kept for good under its call, so that the same
   * call asked again is that answer and is never sent again; then the record, its taking back and its intent index go.
   * Never one not settled, nor one whose taking back may still be under way.
   */
  async #letGoSet(key: string): Promise<boolean> {
    const call = key.slice("op:".length);
    const undoKey = `op:undo:${call}`;
    return this.ctx.storage.transaction(async (txn) => {
      const op = await txn.get<Op>(key);
      if (!op || unsettled(op)) return false;
      if (op.log === "planned" && Date.now() < op.deadline) return false;
      const undo = await txn.get<Op>(undoKey);
      if (undo && Object.values(undo.steps ?? {}).some((step) => step.state === "sending" || step.state === "unknown")) return false;
      await txn.put(`receipt:${call}`, { kind: op.kind, answer: outcomeOf(op), ...(op.brain ? { brain: op.brain } : {}), ...(op.session ? { session: op.session } : {}) });
      for (const [intent, holder] of await txn.list<string>({ prefix: "intent:" })) if (holder === call) await txn.delete(intent);
      await txn.delete(undoKey);
      await txn.delete(key);
      return true;
    });
  }

  /** The events every other change of labels or assignees, and every taking back, has claimed as its own (not `except`'s). */
  async #claimedEvents(except: string, exceptStep?: string): Promise<Set<number>> {
    const out = new Set<number>();
    for (const [k, each] of await this.#steps()) {
      if ((each.kind === "labels" || each.kind === "assignees") && k !== except) for (const one of Object.values(each.edit?.attributed ?? {})) if (one.as === "ours") out.add(one.event);
      if (each.kind === "set_undo") for (const [name, step] of Object.entries(each.steps ?? {})) if (step.event !== undefined && !(k === except && name === exceptStep)) out.add(step.event);
    }
    return out;
  }

  /** Changes of labels or assignees, and their takings back, not settled yet: settled now by reading only. Says how long until the next look, where some are left. */
  async #settleDueSets(): Promise<number | undefined> {
    let left = false;
    for (const [key, op] of (await this.#steps()).filter(([, each]) => (each.kind === "labels" || each.kind === "assignees") && unsettled(each))) {
      if (await this.#held(issueLine(op))) {
        left = true;
        continue;
      }
      await this.#onLine(issueLine(op), undefined, () => this.#settleSet(key));
      const now = await this.ctx.storage.get<Op>(key);
      if (!now || unsettled(now)) left = true;
    }
    return left ? LAND_MS : undefined;
  }

  /**
   * Takes back a change of labels or assignees (RFC #257 §5), name by name, from the one record of its taking back
   * (`op:undo:<call>`), which a retry reads and goes on with: only names GitHub's events showed as the change's own;
   * for each, just before its own write, the authorisation, the place, its events and how it stands now are asked
   * again; one write each; done only where GitHub's answer shows it so. Between that last look and the write GitHub
   * offers no condition: someone changing the same name in that moment is the window said in the receipt.
   */
  async #undoSet(targetKey: string, recheck: Recheck): Promise<UndoAnswer> {
    const target = (await this.ctx.storage.get<Op>(targetKey))!;
    const kind = target.kind as EditKind;
    const edit = target.edit!;
    const ours = Object.entries(edit.attributed ?? {}).flatMap(([name, each]) => (each.as === "ours" ? [[name, each] as const] : []));
    if (ours.length === 0) return { state: "nothing_left", op: target, kind: target.kind };
    const key = `op:undo:${targetKey.slice("op:".length)}`;
    let record = await this.ctx.storage.get<Op>(key);
    // (Taken back before, each name to its end: said again from the record, nothing sent.)
    if (record && Object.values(record.steps ?? {}).every((each) => each.state === "done" || each.state === "kept")) {
      const answer = await this.#undoSetAnswer(key);
      return this.#disclosedUndo(target, answer.state === "undone" ? { ...answer, state: "already" } : answer);
    }
    if (!record) {
      record = { seq: 0, kind: "set_undo", undoes: targetKey, target_kind: target.kind, repo: target.repo, repo_id: target.repo_id, private: target.private, title: "", body: "", number: target.number, target: target.target, stage: "asked", created_at: Date.now(), deadline: Date.now() + LIMIT_MS, generation: target.generation, steps: Object.fromEntries(ours.map(([name]) => [name, { state: "planned" } satisfies UndoStep])), ...(target.brain ? { brain: target.brain } : {}), ...(target.session ? { session: target.session } : {}) };
      await this.ctx.storage.put(key, record);
    }
    const of = { generation: target.generation, mark: target.mark!, account: target.account! };
    const step = async (name: string, next: UndoStep) => {
      await this.ctx.storage.transaction(async (txn) => {
        const now = (await txn.get<Op>(key))!;
        await txn.put(key, { ...now, steps: { ...now.steps, [name]: next } } satisfies Op);
        // (Sent, or perhaps sent: settled by this object's own wake-up, whatever becomes of the sending; set in the same step.)
        if (next.state === "sending" || next.state === "unknown") {
          const wake = Date.now() + LAND_MS;
          const set = await txn.getAlarm();
          if (set === null || set > wake) await txn.setAlarm(wake);
        }
      });
    };
    let paused: boolean | "unverified" | "not_yet" = false;
    for (const [name, own] of ours) {
      const now = ((await this.ctx.storage.get<Op>(key))!.steps ?? {})[name] ?? { state: "planned" };
      if (now.state === "done" || now.state === "kept") continue;
      // Every name, just before its own write: the authorisation, as the same account; the place and the person there.
      const acting = await this.#acting(of);
      if (acting === "later") break;
      if (typeof acting === "string") return this.#disclosedUndo(target, await this.#undoSetAnswer(key, "changed"));
      const get = getWith(acting.token);
      // The repository, by the one classifier of GitHub's answers (heldOff): held off or failing is a pause (what is
      // done stands, the rest can be asked again); only a verified other repository, or a plain refusal, ends it.
      let seenAnswer: Response;
      try {
        seenAnswer = await github(acting.token, `/repos/${target.repo}`);
      } catch {
        paused = true;
        break;
      }
      if (seenAnswer.status === 401) return await this.#refused(acting.version), this.#disclosedUndo(target, await this.#undoSetAnswer(key, "changed"));
      const seenBody = (await seenAnswer.json().catch(() => null)) as { id?: unknown } | null;
      if (heldOff(seenAnswer, seenBody) || seenAnswer.status >= 500) {
        paused = true;
        break;
      }
      // (A redirect, never followed: which repository the name means could not be verified just now. A pause, not an end.)
      if (seenAnswer.status >= 300 && seenAnswer.status < 400) {
        paused = "unverified";
        break;
      }
      if (seenAnswer.status === 200 && seenBody && typeof seenBody.id === "number" && seenBody.id !== target.repo_id) return this.#disclosedUndo(target, await this.#undoSetAnswer(key, "moved"));
      if (seenAnswer.status === 404 || seenAnswer.status === 403) return this.#disclosedUndo(target, await this.#undoSetAnswer(key, "no_access"));
      if (seenAnswer.status !== 200 || seenBody?.id !== target.repo_id) {
        paused = true;
        break;
      }
      const at = await get(`/repositories/${target.repo_id}/issues/${target.number}`);
      const members = at !== "unreachable" && at.status === 200 ? membersOf(kind, at.body) : undefined;
      const read = await editEventsSince(get, `/repositories/${target.repo_id}`, target.number!, own.at - SKEW_MS, kind);
      if (!members || read === "unreachable") break;
      // Sent before and its answer lost: GitHub's events tell "it took" from "it never did" (never how it stands alone).
      // By the one test of an event being an op's own (linkEvent): in the time the write was in flight (no answer came:
      // as long as a write is waited on), leaving out the change's own event, and any another op has claimed.
      if (now.state === "unknown" || now.state === "sending") {
        const next = await this.#recoverStep(key, target, name, own, now, members, read, of.account);
        if (next === "wait") continue;
        if (next !== "never_took") {
          await step(name, next);
          continue;
        }
        // It never took (a whole reading, past the time it could land, no event of it): its own event is still to be the last one.
      }
      const may = revertibleOne(kind, edit.verb, name, own, read, members);
      if (may === "incomplete") break;
      if (may !== true) {
        await step(name, { state: "kept", why: may });
        continue;
      }
      const request = setRequest(kind, target.repo, target.number!, edit.verb === "add" ? "remove" : "add", [name]);
      if (!request) {
        await step(name, { state: "kept", why: "failed" });
        continue;
      }
      // Every name, after everything read for it: the request it is done for, the giving, then claimed (the name as it was
      // read for this, nothing else meanwhile) and sent; the time of the claim, written with it, is the one its events are matched from.
      const claim = async (txn: DurableObjectTransaction, at: number) => {
        const record = await txn.get<Op>(key);
        const was = (record?.steps ?? {})[name] ?? { state: "planned" };
        if (!record || was.state !== now.state) return false;
        await txn.put(key, { ...record, steps: { ...record.steps, [name]: { state: "sending", sent_at: at } } } satisfies Op);
        const wake = at + LAND_MS;
        const set = await txn.getAlarm();
        if (set === null || set > wake) await txn.setAlarm(wake);
        return true;
      };
      const out = await this.#claimAndSend({ recheck, of, deadline: { none: "a taking back is kept across askings, each asking its own" }, brain: null, claim }, () =>
        // (No answer: undefined.)
        github(acting.token, request.path, { method: request.method, ...(request.body ? { body: request.body } : {}) }).catch(() => undefined),
      );
      if ("not" in out) {
        // (Not confirmable just now: this name and the rest left as they are, to be asked again; what is done stands.)
        if (out.not === "not_yet") {
          paused = "not_yet";
          break;
        }
        if (out.not === "claimed") break;
        return this.#disclosedUndo(target, await this.#undoSetAnswer(key, out.not === "withdrawn" ? "withdrawn" : "changed"));
      }
      const sent: Response | undefined = out.sent;
      const sentAt = out.at;
      if (sent?.status === 401) return await this.#refused(acting.version), await step(name, { state: "retry", why: "changed" }), this.#disclosedUndo(target, await this.#undoSetAnswer(key, "changed"));
      if (sent && [403, 404, 410, 422].includes(sent.status)) {
        await step(name, { state: "kept", why: sent.status === 403 ? "no_triage" : "failed" });
        continue;
      }
      const shown = sent?.ok ? membersOf(kind, await sent.json().catch(() => null)) : undefined;
      // Done only where GitHub's answer shows it so (an assignee it would not take back is not put back).
      if (shown && (edit.verb === "add") !== shown.has(normal(kind, name))) {
        // Done, as GitHub's answer shows; the event it is recorded by is claimed by it where it can be linked, so that no other op claims it.
        const after = await editEventsSince(get, `/repositories/${target.repo_id}`, target.number!, sentAt - SKEW_MS, kind).catch(() => "unreachable" as const);
        const link = linkEvent(kind, name, after, { event: eventOf(kind, edit.verb === "add" ? "remove" : "add"), account: of.account, client: this.env.GITHUB_CLIENT_ID || undefined, window: { from: sentAt, to: Date.now() }, claimed: await this.#claimedEvents(key, name), own: new Set([own.event]) });
        await step(name, { state: "done", ...(link.as === "linked" ? { event: link.event.id } : {}) });
      } else if (shown) await step(name, { state: "kept", why: "not_accepted" });
      else await step(name, sent && sent.status >= 500 ? { state: "retry", why: `github_${sent.status}` } : { state: "unknown", sent_at: sentAt });
    }
    return this.#disclosedUndo(target, await this.#undoSetAnswer(key, paused === "unverified" || paused === "not_yet" ? paused : paused ? "paused" : undefined));
  }

  /**
   * What became of one name's taking back whose answer was lost, by the one test of an event being an op's own
   * (linkEvent), in the time the write was in flight (as long as a write is waited on), leaving out the change's own
   * event and any another op has claimed: its next state; "wait" (not to be told yet: the reading not whole, or no event
   * yet within LAND_MS); or "never_took" (a whole reading past LAND_MS, no event of it, not so). Reads only.
   */
  async #recoverStep(undoKey: string, target: Op, name: string, own: { event: number; at: number }, now: UndoStep, members: Set<string>, read: Awaited<ReturnType<typeof editEventsSince>>, account: number): Promise<UndoStep | "wait" | "never_took"> {
    const kind = target.kind as EditKind;
    const verb = target.edit!.verb;
    const reached = (verb === "add") !== members.has(normal(kind, name));
    const link = linkEvent(kind, name, read, { event: eventOf(kind, verb === "add" ? "remove" : "add"), account, client: this.env.GITHUB_CLIENT_ID || undefined, window: { from: now.sent_at ?? 0, to: (now.sent_at ?? 0) + WRITE_TIMEOUT_MS }, claimed: await this.#claimedEvents(undoKey, name), own: new Set([own.event]) });
    // (Evidence never to be had within a day: ends as not to be verified; every state has its end.)
    const old = Date.now() >= (now.sent_at ?? 0) + SETTLE_WITHIN_MS;
    if (link.as === "incomplete") return old ? { state: "kept", why: "unverifiable", cause: "evidence" } : "wait";
    if (link.as === "linked") return reached ? { state: "done", event: link.event.id } : { state: "kept", why: "changed_since", event: link.event.id };
    // By someone else: not this one's, whatever it is now.
    if (link.as === "other") return { state: "kept", why: reached ? "already_so" : "changed_since" };
    // Something then that cannot be told apart: whose doing it was is not known (never said to be someone else's).
    if (link.as === "ambiguous" || link.as === "account_acted") return { state: "kept", why: reached ? "unattributed" : "changed_since" };
    // No event seen in that time: GitHub's events can come a little after the change; until LAND_MS it is looked at again.
    if (Date.now() < (now.sent_at ?? 0) + LAND_MS) return "wait";
    return reached ? { state: "kept", why: "unattributed" } : "never_took";
  }

  /**
   * Takings back with a name sent and not known, settled by this object's own wake-up, reading only, under the giving
   * the change was made under (as the same account), of the repository by its number: done, kept, or to be tried again
   * (never sent from here: only a call made with live authorisation sends). Says how long until the next look, where
   * some are left.
   */
  async #settleDueUndos(): Promise<number | undefined> {
    let left = false;
    for (const [key, record] of (await this.#steps()).filter(([, each]) => each.kind === "set_undo" && Object.values(each.steps ?? {}).some((step) => step.state === "sending" || step.state === "unknown"))) {
      const target = record.undoes ? await this.ctx.storage.get<Op>(record.undoes) : undefined;
      if (!target?.edit || target.mark === undefined || target.account === undefined || target.number === undefined) continue;
      if (await this.#held(issueLine(target))) {
        left = true;
        continue;
      }
      const settled = await this.#onLine(issueLine(target), false, async () => {
        const acting = await this.#acting({ generation: target.generation, mark: target.mark!, account: target.account! });
        // The giving it was made under is gone for good (given up, or given anew): it can never be looked at under it again.
        // Each name not known ends as "cannot be verified", said as neither taken back nor not; nothing more is looked at.
        // (Not to be had just now: looked at again; but every state has its end, a day on.)
        const unknownSteps = Object.entries((await this.ctx.storage.get<Op>(key))?.steps ?? {}).filter(([, step]) => step.state === "sending" || step.state === "unknown");
        const old = unknownSteps.every(([, step]) => Date.now() >= (step.sent_at ?? 0) + SETTLE_WITHIN_MS);
        if (acting === "changed" || (typeof acting !== "object" && old)) {
          await this.ctx.storage.transaction(async (txn) => {
            const record = (await txn.get<Op>(key))!;
            const steps = { ...record.steps };
            for (const [name] of unknownSteps) steps[name] = { state: "kept", why: "unverifiable", cause: acting === "changed" ? "authorisation" : "evidence" };
            await txn.put(key, { ...record, steps } satisfies Op);
          });
          await this.#undoSetAnswer(key);
          return true;
        }
        if (typeof acting !== "object") return false;
        const get = getWith(acting.token);
        const kind = target.kind as EditKind;
        const at = await get(`/repositories/${target.repo_id}/issues/${target.number}`);
        const members = at !== "unreachable" && at.status === 200 ? membersOf(kind, at.body) : undefined;
        if (!members) {
          // (The issue not to be read: names whose day is over end as not to be verified, keeping every result already known.)
          if (unknownSteps.some(([, step]) => Date.now() >= (step.sent_at ?? 0) + SETTLE_WITHIN_MS)) {
            await this.ctx.storage.transaction(async (txn) => {
              const record = (await txn.get<Op>(key))!;
              const steps = { ...record.steps };
              for (const [name, step] of unknownSteps) if (Date.now() >= (step.sent_at ?? 0) + SETTLE_WITHIN_MS) steps[name] = { state: "kept", why: "unverifiable", cause: "evidence" };
              await txn.put(key, { ...record, steps } satisfies Op);
            });
            await this.#undoSetAnswer(key);
          }
          return !Object.values((await this.ctx.storage.get<Op>(key))?.steps ?? {}).some((step) => step.state === "sending" || step.state === "unknown");
        }
        let open = false;
        for (const [name, now] of Object.entries((await this.ctx.storage.get<Op>(key))?.steps ?? {})) {
          if (now.state !== "sending" && now.state !== "unknown") continue;
          const own = target.edit!.attributed?.[name];
          if (own?.as !== "ours") continue;
          const read = await editEventsSince(get, `/repositories/${target.repo_id}`, target.number!, own.at - SKEW_MS, kind);
          const next = await this.#recoverStep(key, target, name, own, now, members, read, target.account!);
          if (next === "wait") {
            open = true;
            continue;
          }
          await this.ctx.storage.transaction(async (txn) => {
            const record = (await txn.get<Op>(key))!;
            await txn.put(key, { ...record, steps: { ...record.steps, [name]: next === "never_took" ? { state: "retry", why: "never_took" } : next } } satisfies Op);
          });
        }
        // (The change itself marked taken back by the same rule an explicit call goes by: every name at its end, one done.)
        await this.#undoSetAnswer(key);
        return !open;
      });
      if (!settled) left = true;
    }
    return left ? LAND_MS : undefined;
  }

  /**
   * What of a taking back may be said (names, what was left and why): only under the giving it was made under, as the
   * same account, of the repository by its number as that account can see it now. Otherwise its state alone.
   */
  async #disclosedUndo(target: Op, answer: UndoAnswer): Promise<UndoAnswer> {
    // (Each name's state kept, the names not: what the person is told is the same answer, without what it is of.)
    const bare: UndoAnswer = { state: answer.state, kind: answer.kind, ...(answer.verb ? { verb: answer.verb } : {}), ...(answer.steps ? { steps: answer.steps.map(({ step }) => ({ step: { state: step.state, ...(step.why ? { why: step.why } : {}), ...(step.cause ? { cause: step.cause } : {}) } })) } : {}), ...(answer.stopped ? { stopped: answer.stopped } : {}) };
    if (target.mark === undefined || target.account === undefined) return bare;
    const acting = await this.#acting({ generation: target.generation, mark: target.mark, account: target.account });
    if (typeof acting !== "object") return bare;
    const seen = await getWith(acting.token)(`/repositories/${target.repo_id}`);
    return seen !== "unreachable" && seen.status === 200 && (seen.body as { id?: unknown } | null)?.id === target.repo_id ? answer : bare;
  }

  /** What a taking back of a change of labels or assignees is answered, from its one record. */
  async #undoSetAnswer(key: string, stopped?: string, readOnly = false): Promise<UndoAnswer> {
    const record = (await this.ctx.storage.get<Op>(key))!;
    const steps = Object.entries(record.steps ?? {});
    const done = steps.filter(([, each]) => each.state === "done").map(([name]) => name);
    const kept = steps.filter(([, each]) => each.state === "kept").map(([target, each]) => ({ target, why: each.why ?? "failed" }));
    const open = steps.filter(([, each]) => !["done", "kept"].includes(each.state)).map(([name, each]) => ({ target: name, why: each.state === "unknown" || each.state === "sending" ? "unknown" : each.why ?? "later" }));
    if (!readOnly && open.length === 0 && record.undoes) {
      const target = await this.ctx.storage.get<Op>(record.undoes);
      if (target && !target.undone && done.length > 0) await this.ctx.storage.put(record.undoes, { ...target, undone: { at: Date.now() } } satisfies Op);
    }
    // The whole, by §22's one table: any done, "undone" (each other name said as it is); none done but one that cannot
    // be verified, "unverifiable"; any not settled, "later"; otherwise "nothing_left".
    const state: UndoAnswer["state"] = done.length > 0 ? "undone" : open.length > 0 ? "later" : kept.some((each) => each.why === "unverifiable") ? "unverifiable" : "nothing_left";
    const verb = record.undoes ? (await this.ctx.storage.get<Op>(record.undoes))?.edit?.verb : undefined;
    return { state, op: record, kind: record.target_kind, items: done, kept: [...kept, ...open], ...(verb ? { verb } : {}), steps: steps.map(([name, step]) => ({ name, step })), ...(stopped ? { stopped } : {}) };
  }

  /** Room for one more request for reviews (§8): its own thirty; settled ones long past let go first, leaving their receipts. */
  async #reviewersRoom(): Promise<void> {
    const all = (await this.#steps()).filter(([, each]) => each.kind === "reviewers");
    if (all.length < MAX_OPS) return;
    const now = Date.now();
    for (const [key, each] of all.sort(([, a], [, b]) => a.created_at - b.created_at)) {
      // (One never sent, long past, is let go too: settled as never done in letGo, unless its pull request is held now.)
      if (now < each.deadline + KEPT_AFTER_MS || unsettled(each) || undoable(each) || owesWord(each)) continue;
      if (await this.#held(`pr:${each.repo_id}#${each.number}`)) continue;
      if (await this.#letGo(key)) return;
    }
  }

  #permitsRead(entry: ReadEntry, tool: "github_read" | "github_api", repoId: number, held: { account: number; generation: number; mark: string }) {
    return permitsGithubRead(this.env, tool, entry, String(repoId), { kind: "personalOAuth", account: String(held.account),
      grant: this.ctx.id.toString(), generation: JSON.stringify([held.generation, held.mark]) });
  }

  /** Pull request facts read as this person (see github-read.ts). */
  async readPullFacts(repo: string, repoId: number, asked: { what: "ci" | "reviewers"; number: number }, expect?: { account: number }, entry?: ReadEntry, run?: RunReference): Promise<{ facts: Record<string, unknown> | { error: string }; account: number; generation: number; mark: string } | "unauthorised" | "later" | "no_access" | "unreachable" | "other_account"> {
    const sees = await this.sees(repo, repoId);
    // (Where it is read for a reminder, by the one account it was set with: another account's is never used for it.)
    if (typeof sees === "object" && expect && sees.account !== expect.account) return "other_account";
    if (typeof sees !== "object") return sees;
    const held = await this.#token();
    if (!held || held === "later") return held ?? "unauthorised";
    // (The token it is read with, as it is about to be used: of the very account expected, or nothing is asked.)
    if (expect && held.account !== expect.account) return "other_account";
    if (entry && !await this.#permitsRead(entry, "github_read", repoId, sees)) return "no_access";
    const fetchWithToken = getWith(held.token);
    let refused = false, succeeded = false, failed = false;
    const get: Get = async (path) => {
      if (refused) return "unreachable";
      const answer = await fetchWithToken(path);
      if (answer !== "unreachable" && answer.status >= 200 && answer.status < 300) succeeded = true;
      else if (answer === "unreachable" || answer.status !== 404) failed = true;
      // An optional CODEOWNERS or check resource can be absent in an otherwise successful read.
      if (answer !== "unreachable" && answer.status === 401) {
        refused = true;
        await this.#refused(held.version);
        return "unreachable";
      }
      return answer;
    };
    const facts = await (asked.what === "ci" ? ciFacts : reviewerFacts)(get, repo, asked.number);
    if (refused) return "unauthorised";
    if (facts === "unreachable") return "unreachable";
    if (succeeded && !failed && !("error" in facts)) await this.#recordRunUse(run, sees);
    const stored = await this.#load();
    if (!stored?.grant || stored.grant.version !== held.version || stored.grant.account !== sees.account || stored.generation !== sees.generation) return "later";
    return { facts, ...sees };
  }

  /**
   * Sends one step's write, by the state machine: the authorisation checked just before (failing it, refused, nothing
   * sent); maybe_sent written down, with when, before it is sent; then refused where GitHub turned it away outright,
   * unconfirmed where nothing says whether it was taken, and otherwise judged by reading it back (see #judged).
   */
  async #write(key: string, of: { generation: number; mark: string; account: number }, ours: Ours, recheck: Recheck | WorkCheck, send: () => Promise<Wrote>, target?: Recheck): Promise<"not_yet" | void> {
    // Claimed by this call, at once (one transaction): planned → maybe_sent, or nothing. Let go meanwhile (settled as
    // never done), or moved on by anything else: never sent.
    const claim = (txn: DurableObjectTransaction, at: number) => claimPlanned(txn, key, at);
    // The time limit: a step the person asked for here (marking ready, a taking back) is bound by its record's. A step
    // of the sandbox work itself (opening its draft pull request, changing its text) is not: it follows work the person
    // asked for, is sent when the work asks for it (however long the work ran, and asked again the same way after a
    // pause), and is bound by the work's own lend, its giving checked at the claim; dropping it as late would silently
    // lose a draft pull request they asked for.
    const deadline = typeof recheck !== "function" ? { none: "a step of the work the person asked for, bound by the work's lend and its giving, not by when its record was first written" } : { of: key };
    const out = await this.#claimAndSend({ recheck: typeof recheck === "function" ? recheck : recheck.work, target, of, deadline, brain: null, claim }, send);
    // (Not confirmable just now: left planned, nothing claimed; the same call asked again goes on from there.)
    if ("not" in out) return out.not === "not_yet" ? "not_yet" : out.not === "claimed" || out.not === "held" || out.not === "late" ? undefined : void (await this.#end(key, out.not));
    const wrote = out.sent;
    if (wrote.state === "refused") return void (await this.#advance(key, { log: "refused", ended: "refused", why: wrote.why, ...(wrote.detail ? { detail: wrote.detail } : {}) }));
    if (wrote.state === "unauthorised" || wrote.state === "no_access" || wrote.state === "failed") return void (await this.#advance(key, { log: "refused", ended: wrote.state === "unauthorised" ? "changed" : wrote.state }));
    if (wrote.state === "unknown") return void (await this.#advance(key, { log: "unconfirmed" }));
    await this.#advance(key, { accepted: true, ...(wrote.pull ? { pull: { number: wrote.pull.number, url: wrote.pull.url } } : {}) });
    const op = await this.ctx.storage.get<Op>(key);
    if (!op?.pull) return void (await this.#advance(key, { log: "unconfirmed" }));
    const held = await this.#token();
    if (!held || held === "later") return void (await this.#advance(key, { log: "unconfirmed" }));
    await this.#judged(key, held, ours);
  }

  /**
   * Settles, by reading only, every step of a line not settled yet (the design's invariant 6), oldest first: "clear"
   * once none is left; "unknown" where one could not be settled now (nothing else is done on the line meanwhile). Each
   * says whether it was settled by what was written down for it, never by anything worked out beside that.
   */
  async #reconcile(line: string, held: { token: string; account: number; version: string }): Promise<"clear" | "unknown"> {
    const open = (await this.#steps()).filter(([, each]) => each.line === line && unsettled(each)).sort(([, a], [, b]) => (a.seq ?? 0) - (b.seq ?? 0) || a.created_at - b.created_at);
    for (const [key] of open) {
      const opening = await this.ctx.storage.get<Op>(key);
      const ours = opening ? await this.#oursOf(opening.kind === "pull" ? key : (opening.opened ?? "")) : undefined;
      if (!ours) return "unknown";
      // An opening never heard back from: found by its mark first, then judged as any other.
      if (opening!.kind === "pull" && !opening!.pull) {
        const found = await fromBranch(held, ours);
        if (!found?.marked) return "unknown";
        await this.#advance(key, { pull: { number: found.marked.number, url: found.marked.url } });
      }
      if (!(await this.#judged(key, held, ours))) return "unknown";
    }
    return "clear";
  }

  /**
   * Judges one step by the pull request as it is now (the one confirmation, see judge), and writes down the move that
   * makes: confirmed (the step changed it), differs, not written (refused; only once it can no longer land), or none
   * yet. Whether it is settled is read from what was written, after.
   */
  async #judged(key: string, held: { token: string; account: number }, ours: Ours): Promise<boolean> {
    const op = await this.ctx.storage.get<Op>(key);
    if (!op?.pull || !op.after) return false;
    const now = await readPull(held, op.repo, op.pull.number);
    if (typeof now === "string") {
      if (op.log === "maybe_sent") await this.#advance(key, { log: "unconfirmed" });
      return false;
    }
    const verdict = judge(now, ours, op.after, op.accepted ? undefined : op.before, mayStillLand(op));
    // (A taking back judged done, and the step it takes back marked so: one write.)
    if (verdict === "confirmed") await this.#advance(key, { log: "confirmed", changed: true }, op.kind === "pull_undo" && op.undoes ? { key: op.undoes, more: { undone: { at: Date.now() } } } : undefined);
    else if (verdict === "differs") await this.#advance(key, { log: "differs", differs: differences(stateOf(now), op.after) });
    else if (verdict === "not_written") await this.#advance(key, { log: "presumed_unwritten" });
    else if (op.log === "maybe_sent") await this.#advance(key, { log: "unconfirmed" });
    const settled = await this.ctx.storage.get<Op>(key);
    // A taking back judged done: the step it takes back is taken back.
    if (settled?.kind === "pull_undo" && settled.log === "confirmed" && settled.undoes) await this.#advance(settled.undoes, { undone: { at: Date.now() } });
    return settled !== undefined && !unsettled(settled);
  }

  /** Ends a step in nothing written, with what it is answered. */
  async #end(key: string, ended: NonNullable<Op["ended"]>, more: { why?: Why; detail?: string; number?: number; url?: string } = {}): Promise<PullAnswer> {
    await this.#advance(key, { log: "refused", ended, ...(more.why ? { why: more.why } : {}), ...(more.detail ? { detail: more.detail } : {}), ...(more.number !== undefined && more.url ? { pull: { number: more.number, url: more.url } } : {}) });
    return this.#answerOf(key);
  }

  /** What a step is answered, from what is written down of it now (asked again, the same way; never anything kept from before). */
  async #answerOf(key: string): Promise<PullAnswer> {
    const op = await this.ctx.storage.get<Op>(key);
    // (Let go meanwhile: its receipt is what it came to.)
    if (!op) {
      const receipt = await this.#receiptOf<PullAnswer>(key.slice("op:".length));
      return receipt && receipt !== "not_theirs" ? receipt : { state: "none" };
    }
    return pullAnswerFrom(op);
  }

  /** What a taking back is answered, the same way: from what is written down of it now. */
  async #undoAnswerOf(key: string): Promise<UndoAnswer> {
    const op = await this.ctx.storage.get<Op>(key);
    if (!op) {
      const receipt = await this.#receiptOf<UndoAnswer>(key.slice("op:".length));
      return receipt && receipt !== "not_theirs" ? receipt : { state: "none" };
    }
    const step = op.undoes ? await this.ctx.storage.get<Op>(op.undoes) : undefined;
    return { ...undoAnswerFrom(op, op.target_kind ?? step?.kind), ...(step ? { op: step } : {}) };
  }

  /**
   * One step at a time on a line (the design's invariant 8): every step waits for the one before it on its line to be
   * done, and holds the line, written down, while it is under way. One found held by a step that went away while it
   * was under way (the object started again): the line waits until what it may have sent can no longer land.
   */
  async #onLine<T>(line: string, busy: T, go: () => Promise<T>): Promise<T> {
    const before = this.#lines.get(line) ?? Promise.resolve();
    let done!: () => void;
    const mine = new Promise<void>((resolve) => (done = resolve));
    const chained = before.then(() => mine);
    this.#lines.set(line, chained);
    try {
      await before;
      const key = `lease:${line}`;
      if (await this.#leased(line)) return busy;
      await this.ctx.storage.put(key, { until: Date.now() + LAND_MS });
      try {
        return await go();
      } finally {
        await this.ctx.storage.delete(key);
      }
    } finally {
      done();
      if (this.#lines.get(line) === chained) this.#lines.delete(line);
    }
  }

  #lines = new Map<string, Promise<unknown>>();

  /** The check made just before anything is written (the design's invariant 4): the giving it is done under still stands, as the same account. */
  /**
   * The one way a step of the executor is claimed and sent (RFC #257 §4.3), called once every read for the step is done:
   * nothing else marks a step as being sent. Every part is required (the type leaves none out):
   *
   * - `recheck`: the current request or sandbox authority; App reviews use their installation and Brain checks;
   * - `of`: the giving it is to be sent under (generation, mark, account): checked with the token now, and read again,
   *   durably, inside the claim;
   * - `deadline`: the record whose time limit binds the claim (`{ of: key }`: past it, not claimed, and recorded late),
   *   or why none does (`{ none: why }`);
   * - `brain`: the Brain's last word, where the step was asked for there (null where it was not). It is asked under an
   *   attempt of this object's own: its "go" marks its request as being sent only provisionally, for that attempt, until
   *   this object says the attempt was claimed. This object is what says: an attempt asked about here (`attempt`) is
   *   answered by its record, and one not claimed by then never can be;
   * - `claim`: run inside the one transaction, after every wait, with the time of the claim: it reads the step as it
   *   stands now (a withdrawal or an end that came first stays so) and writes it as being sent, with that time (the only
   *   time a recovery goes by). False: not claimed.
   *
   * Not sent: "not_yet" (it could not be confirmed just now that the request stands, or the Brain could not be asked:
   * nothing claimed, the step left as it was); "withdrawn" (the request no longer stands, or the attempt was given up
   * from the Brain's side first: final); "changed" (not the giving it was to go under any more); "held" (the person said
   * something not taken up yet); "late" (its time was up: recorded so); "claimed" (not claimed: the step as it stands
   * now says why).
   */
  async #claimAndSend<T>(
    step: { recheck: Recheck | null; target?: Recheck; of: { generation: number; mark: string; account: number } | { installationCheck: () => Promise<boolean>; executor: string }; deadline: { of: string } | { none: string }; brain: { name: string; call: string } | null; claim: (txn: DurableObjectTransaction, at: number) => Promise<boolean> },
    send: () => Promise<T>,
  ): Promise<{ sent: T; at: number } | { not: "not_yet" | "withdrawn" | "changed" | "held" | "late" | "claimed" }> {
    const identity = step.of;
    const attempt = crypto.randomUUID();
    let permitted = false;
    const claimed = await recheckAndClaim<void, number, "not_yet" | "withdrawn" | "changed" | "held" | "late" | "claimed">({
      recheck: async () => {
        if (step.recheck !== null) {
          const still = await step.recheck().catch(() => "later" as const);
          if (still === "later") return { not: "not_yet" };
          if (still === "no") return { not: "withdrawn" };
        }
        if (!("installationCheck" in identity) && !await this.#stillActing(identity)) return { not: "changed" };
        if ("installationCheck" in identity && !await identity.installationCheck()) return { not: "changed" };
        if (step.target) {
          const target = await step.target();
          if (target !== "yes") return { not: target === "later" ? "not_yet" : "changed" };
        }
        if (step.brain) {
          const name = "executor" in identity ? identity.executor : await this.#load().then((self) => self && grantName(self.who));
          const say = name ? await this.env.BRAIN.getByName(step.brain.name).aboutToSend(step.brain.call, { attempt, grant: name }).catch(() => "unreachable" as const) : "unreachable";
          if (say === "unreachable") return { not: "not_yet" };
          if (say === "withdrawn") return { not: "withdrawn" };
          if (say === "held") return { not: "held" };
          permitted = true;
        }
        return { ok: undefined };
      },
      claim: () => this.ctx.storage.transaction(async (txn) => {
        if (!("installationCheck" in identity) && !this.#stands(await txn.get<Stored>("grant"), identity)) return { not: "changed" };
        if (step.brain && (await txn.get<{ given_up?: number }>(`${ATTEMPT}${attempt}`))?.given_up !== undefined) return { not: "withdrawn" };
        const at = Date.now();
        if ("of" in step.deadline) {
          const record = await txn.get<Op>(step.deadline.of);
          if (record && at >= record.deadline) return { not: "late" };
        }
        if (!(await step.claim(txn, at))) return { not: "claimed" };
        if (step.brain) await txn.put(`${ATTEMPT}${attempt}`, { claimed: at });
        return { ok: at };
      }),
    });
    if ("not" in claimed) {
      if (permitted && step.brain) await this.env.BRAIN.getByName(step.brain.name).sendDeclined(step.brain.call, attempt).catch(() => undefined);
      if (claimed.not === "late" && "of" in step.deadline) await this.#late(step.deadline.of);
      return claimed;
    }
    // Claimed: sent at once, with nothing between that could fail. Then, never failing the send: the Brain's mark made
    // final (lost, it is final anyway once asked: the record here says claimed), and attempts long past let go.
    const sent = await send();
    if (step.brain) {
      await this.env.BRAIN.getByName(step.brain.name).sendClaimed(step.brain.call, attempt).catch(() => undefined);
      await this.#pruneAttempts().catch(() => undefined);
    }
    return { sent, at: claimed.ok };
  }

  /** App reviews use an object named for their tenant, installation and repo. The claim compares the frozen record in its transaction. */
  readonly #claimReview: InstallationClaim = (step, send) => this.#claimAndSend({
    recheck: null, of: { installationCheck: step.check, executor: step.grant },
    deadline: { none: "the review is pinned to the verified PR state and reviewed head" },
    brain: { name: step.brain, call: step.call }, claim: step.claim,
  }, send);

  async freezeOperation(route:PersonalRoute,repo:string,repoId:number,number:number,asked:RequestedWrite) {
    if(route.grant!==this.ctx.id.name)return {not:"personal binding mismatch"} as const;
    const held=await this.#acting(route);
    if(typeof held!=="object")return {not:"personal authorization changed"} as const;
    return freezeOperation(this.env, getWith(held.token),repo,repoId,number,asked,route.account);
  }

  async operationStands(r:OperationRequest):Promise<boolean>{
    if(!r.personal || r.personal.grant!==this.ctx.id.name)return false;
    const held=await this.#acting(r.personal);
    return typeof held==="object" && await this.#writable(held,r.repo,r.repoId)==="yes" &&
      await recheckOperation(this.env, getWith(held.token),r,await signedPayload(this.env,r)) && this.#same(await this.#load(),r.personal);
  }

  async readOperationResult(r:OperationRequest,ticket:WriteTicket):Promise<OperationReceipt>{
    const unknown:OperationReceipt={state:"unknown",why:"the sending identity can no longer verify the operation"};
    if(!r.personal || r.personal.grant!==this.ctx.id.name || ticket.credential!=="personal" || ticket.account!==r.personal.account)return unknown;
    const held=await this.#acting(r.personal);
    return typeof held==="object"?readOperation(this.env, getWith(held.token),r,ticket):unknown;
  }

  /** Redeem only the repository Brain's live single-use ticket; the OAuth token stays in this object. */
  async sendClaimedOperation(repoBrain:string,id:string,nonce:string):Promise<SendAttempt>{
    const claimed=await this.env.BRAIN.getByName(repoBrain).githubOperationHeld(id,nonce);
    const denied:SendAttempt={state:"not_sent",why:"the frozen personal authorization or target changed"};
    if(!claimed || claimed.ticket.credential!=="personal")return denied;
    const {request:r,ticket}=claimed;
    if(!r.personal || r.personal.grant!==this.ctx.id.name || r.personal.account!==ticket.account ||
       scopeName({tenant:parseScope(r.origin.brain).tenant,kind:"repo",id:r.repo})!==repoBrain)return denied;
    const attemptKey = id + ":" + nonce;
    const prior = await this.ctx.storage.get<Record<string,number>>("operation_sends");
    if (prior?.[id] === ticket.until || prior?.[attemptKey] === ticket.until) return this.readOperationResult(r,ticket);
    if (Date.now() >= ticket.until) return denied;
    const held=await this.#acting(r.personal);
    const input=await signedPayload(this.env,r);
    if(typeof held!=="object" || await this.#writable(held,r.repo,r.repoId)!=="yes" || !await recheckOperation(this.env, getWith(held.token),r,input))return denied;
    const credential = r.personal;
    const consumed=await this.ctx.storage.transaction(async tx=>{
      const uses=await tx.get<Record<string,number>>("operation_sends") ?? {};
      const currentUses=Object.fromEntries(Object.entries(uses).filter(([,until])=>until>Date.now()));
      const current=await tx.get<Stored>("grant");
      if (currentUses[id] !== undefined || currentUses[attemptKey] !== undefined) return "duplicate";
      if(!this.#same(current,credential) || current?.grant?.version!==held.version || Date.now()>=ticket.until)return "not_sent";
      await tx.put("operation_sends",{...currentUses,[attemptKey]:ticket.until});
      return true;
    });
    if (consumed === "duplicate") return this.readOperationResult(r,ticket);
    if (consumed === "not_sent") return denied;
    let accepted = false;
    const receipt = await sendApprovedWrite(held.token,r,ticket,input,
      async()=>!!await signedPayload(this.env,r) && this.#same(await this.#load(),credential),
      () => { accepted = true; });
    if (accepted && r.origin.turnId) await this.#recordRunUse({scope:r.origin.brain,turn_id:r.origin.turnId},credential);
    return receipt;
  }

  async postAppReview(binding: ReviewBinding, task: string, findings: Findings) {
    if (this.ctx.id.name !== reviewExecutorName(binding)) return { state: "refused" as const, reason: "审阅执行器与冻结的仓库身份不符" };
    return publishReview(this.env, this.ctx.storage, binding, task, findings, this.#claimReview);
  }

  async resumeAppReview(binding: ReviewBinding, task: string) {
    if (this.ctx.id.name !== reviewExecutorName(binding)) return { state: "refused" as const, reason: "审阅执行器与冻结的仓库身份不符" };
    return resumeReview(this.env, this.ctx.storage, binding, task, this.#claimReview);
  }

  async readPublishedReview(binding: ReviewBinding, task: string, receipt: ReviewReceipt) {
    if (this.ctx.id.name === reviewExecutorName(binding)) return publishedFindings(this.env, this.ctx.storage, binding, task, receipt);
  }

  async checkAppReview(binding: ReviewBinding, task: string) {
    if (this.ctx.id.name !== reviewExecutorName(binding)) return { state: "refused" as const, reason: "审阅执行器与冻结的仓库身份不符" };
    return reconcileAppReview(this.env, this.ctx.storage, binding, task);
  }

  async undoAppReview(binding: ReviewBinding, task: string, comment: number, call: string) {
    if (this.ctx.id.name !== reviewExecutorName(binding)) return "refused" as const;
    return removeReviewComment(this.env, this.ctx.storage, binding, task, comment, call, this.#claimReview);
  }

  /** A step whose time was up before it was claimed: recorded as late, by its own kind of record. */
  async #late(key: string): Promise<void> {
    const now = await this.ctx.storage.get<Op>(key);
    if (!now) return;
    if (now.log !== undefined) return void (await this.#advance(key, { log: "refused", ended: "failed", why: "late" }));
    if (now.stage !== "posted" && now.stage !== "failed") await this.ctx.storage.put(key, { ...now, stage: "failed", why: "late" } satisfies Op);
  }

  /**
   * Asked by the Brain about an attempt it gave its "go" to (RFC #257 §4.3): "claimed" where it was claimed here (then it
   * may have been sent: too late to take back); otherwise "given_up", written down so that it can never be claimed after.
   */
  async attempt(attempt: string): Promise<"claimed" | "given_up"> {
    return this.ctx.storage.transaction(async (txn) => {
      const kept = await txn.get<{ claimed?: number; given_up?: number }>(`${ATTEMPT}${attempt}`);
      if (kept?.claimed !== undefined) return "claimed";
      await txn.put(`${ATTEMPT}${attempt}`, { given_up: Date.now() });
      return "given_up";
    });
  }

  /** Attempts long past (a week): nothing asks about them any more. */
  async #pruneAttempts(): Promise<void> {
    const before = Date.now() - 7 * 24 * 60 * 60_000;
    for (const [key, kept] of await this.ctx.storage.list<{ claimed?: number; given_up?: number }>({ prefix: ATTEMPT, limit: 200 })) {
      if ((kept.claimed ?? kept.given_up ?? 0) < before) await this.ctx.storage.delete(key);
    }
  }

  async #stillActing(of: { generation: number; mark: string; account: number }): Promise<boolean> {
    if (!this.#stands(await this.#load(), of)) return false;
    const held = await this.#token();
    return Boolean(held) && held !== "later" && (held as Acting).account === of.account && this.#stands(await this.#load(), of);
  }

  /**
   * A commit the work pushed to its branch, taken by GitHub, noted with the line's opening: the pull request at that
   * commit is still ours (see github-pulls.ts). Only under what the work was lent.
   */
  async pullPushed(of: { generation: number; mark: string; account: number }, line: string, sha: string): Promise<boolean> {
    if (!isCommitId(sha)) return false;
    const tries = (await this.#triesOf(line)).filter(([, op]) => op.log !== "refused" && sameGiving(op, of));
    if (tries.some(([, op]) => op.heads?.some(id => !isCommitId(id, sha.length)))) return false;
    for (const [key, op] of tries) {
      if (op.heads?.includes(sha)) continue;
      await this.ctx.storage.put(key, { ...op, heads: [...(op.heads ?? []), sha].slice(-MAX_HEADS) } satisfies Op);
    }
    return true;
  }

  /** The tries of one line's opening, in order. */
  async #triesOf(line: string): Promise<[string, Op][]> {
    const listed = [...(await this.ctx.storage.list<Op>({ prefix: `op:${line}#` })).entries()].sort(([a], [b]) => Number(a.split("#").pop()) - Number(b.split("#").pop()));
    return listed.filter(([, each]) => each.kind === "pull");
  }

  /**
   * Lets a kept one go. A step of a pull request leaves its receipt, under its call, for good: what it was answered,
   * in a few dozen bytes (the design's rule of keeping), so that asked again by that call it is still that answer and
   * nothing is done.
   */
  async #letGo(key: string): Promise<boolean> {
    const first = await this.ctx.storage.get<Op>(key);
    // (One never sent, not while its line is held: a step under way there is going on with it, and may claim it. The
    // transaction below keeps the two apart regardless; this only lets the one under way go on.)
    if (first?.log === "planned" && first.line && (await this.#held(first.line))) return false;
    if (first?.log === "planned" && first.kind === "reviewers" && (await this.#held(`pr:${first.repo_id}#${first.number}`))) return false;
    // (A taking back's answer reads the step it takes back: read before, outside the one transaction below.)
    const undoKind = first?.kind === "pull_undo" ? first.target_kind : undefined;
    return this.ctx.storage.transaction(async (txn) => {
      let op = await txn.get<Op>(key);
      if (!op) return false;
      // Only what is settled leaves a receipt: one unsettled is never let go; one never sent is settled first, as never
      // done, in this same transaction, so that it is either claimed to be sent or let go, never both.
      if (unsettled(op)) return false;
      if (PULL_KINDS.has(op.kind ?? "") || op.kind === "reviewers") {
        if (op.log === "planned") op = { ...op, log: "refused", stage: stageOf("refused"), ended: "abandoned" };
        const answer = op.kind === "pull_undo" ? undoAnswerFrom(op, undoKind) : op.kind === "reviewers" ? reviewersAnswerFrom(op) : pullAnswerFrom(op);
        await txn.put(`receipt:${key.slice("op:".length)}`, { kind: op.kind, answer, ...(op.brain ? { brain: op.brain } : {}), ...(op.session ? { session: op.session } : {}) });
      }
      await txn.delete(key);
      return true;
    });
  }

  /** Whether a line is held now: by a step under way here, or by a lease that has not run out (one check, everywhere). */
  async #held(line: string): Promise<boolean> {
    return this.#lines.has(line) || (await this.#leased(line));
  }

  /** Whether a lease on a line, written down, has not run out. */
  async #leased(line: string): Promise<boolean> {
    const lease = await this.ctx.storage.get<{ until: number }>(`lease:${line}`);
    return lease !== undefined && lease.until > Date.now();
  }

  /** What a call that was let go was answered, from its receipt. */
  async #receiptOf<T>(call: string, reach?: { brain: string; session: string; anywhere: boolean }): Promise<T | "not_theirs" | undefined> {
    const kept = await this.ctx.storage.get<{ answer: T; brain?: string; session?: string }>(`receipt:${call}`);
    if (!kept) return undefined;
    // (Only for the call's own conversation: one kept for another is not this one's to say.)
    if (reach && !reach.anywhere && kept.brain !== undefined && (kept.brain !== reach.brain || (kept.session !== undefined && kept.session !== reach.session))) return "not_theirs";
    return kept.answer;
  }

  /** The next place in the order steps of pull requests are begun here. */
  async #nextSeq(): Promise<number> {
    const next = ((await this.ctx.storage.get<number>("seq")) ?? 0) + 1;
    await this.ctx.storage.put("seq", next);
    return next;
  }

  async #steps(): Promise<[string, Op][]> {
    return [...(await this.ctx.storage.list<Op>({ prefix: "op:" })).entries()];
  }

  /**
   * Changes a kept step, only by the table (see TRANSITIONS): a move it does not allow is not made (and, where the
   * deployment asks it to be strict, as its tests do, is an error). `also`: a second record changed in the same step,
   * so that an outcome and what goes with it are written together or not at all (RFC #243, R1).
   */
  async #advance(key: string, more: Partial<Op>, also?: { key: string; more: Partial<Op> }): Promise<void> {
    await this.ctx.storage.transaction(async (txn) => {
      // (A failure injected by a test, as storage can fail: the whole step is then not written.)
      if (this.failWrites > 0) {
        this.failWrites--;
        throw new Error("the write failed");
      }
      for (const [k, m] of [[key, more], ...(also ? [[also.key, also.more]] : [])] as [string, Partial<Op>][]) {
        const now = await txn.get<Op>(k);
        if (!now) continue;
        let change = m;
        if (m.log !== undefined && !forward(now.log, m.log)) {
          if (this.env.STRICT_TRANSITIONS === "1") throw new Error(`a step of ${k} may not go from ${now.log} to ${m.log}`);
          const { log: _log, ...rest } = m;
          change = rest;
        }
        const log = change.log ?? now.log;
        await txn.put(k, { ...now, ...change, ...(log ? { log, stage: stageOf(log) } : {}) } satisfies Op);
      }
    });
  }

  /** Writes to fail, for a test of what is written together (see #advance); and of those after a request's send only. */
  failWrites = 0;
  failWritesAfterSend = 0;

  /** What makes the pull request of one opening ours: from its record, with its line's mark and every commit the line pushed. */
  async #oursOf(key: string): Promise<Ours | undefined> {
    const op = await this.ctx.storage.get<Op>(key);
    if (!op || op.kind !== "pull" || !op.branch || !op.base || op.account === undefined || !op.line) return undefined;
    const heads = (await this.#triesOf(op.line)).flatMap(([, each]) => each.heads ?? []);
    return { repo: op.repo, branch: op.branch, base: op.base, heads: [...new Set(heads)], account: op.account, mark: await pullMark(this.ctx.id.toString(), op.line) };
  }

  /** The opening of one pull request (by its repository and number) that may have been sent. */
  async #openingOf(repo: string, number: number): Promise<[string, Op] | undefined> {
    return (await this.#steps()).find(([, each]) => identity(each) && each.repo === repo && each.pull?.number === number);
  }

  /** The token to act with, where the giving something was lent under is the one that stands now, as the same account. */
  async #acting(of: { generation: number; mark: string; account: number }): Promise<{ token: string; account: number; version: string } | "changed" | "later" | "unauthorised"> {
    if (!(await this.#standsNow(of))) return "changed";
    const held = await this.#token();
    if (held === "later") return "later";
    if (!held) return "unauthorised";
    if (held.account !== of.account || !this.#stands(await this.#load(), of)) return "changed";
    return held;
  }

  /** Whether the person may write to the repository now, and the name still means that one (by GitHub's number). */
  async #writable(held: { token: string; version: string }, repo: string, repoId: number): Promise<"yes" | "no_access" | "changed" | "unknown"> {
    let seen: Response;
    try {
      seen = await github(held.token, `/repos/${repo}`);
    } catch {
      return "unknown";
    }
    if (seen.status === 401) return await this.#refused(held.version), "changed";
    if (await limited(seen)) return "unknown";
    const found = seen.ok ? ((await seen.json().catch(() => null)) as { id?: unknown; permissions?: { push?: unknown } } | null) : null;
    if (!found) return seen.status === 404 || seen.status === 403 || (seen.status >= 300 && seen.status < 400) ? "no_access" : "unknown";
    return found.id === repoId && found.permissions?.push === true ? "yes" : "no_access";
  }

  /**
   * Room for one more kept step (the design's rule of keeping): kept apart from what a line is known by; one is let go
   * only by `evictable`. With none to let go, there is no room, and nothing new is begun.
   */
  async #room(listed?: [string, Op][]): Promise<boolean> {
    const all = listed ?? (await this.#steps());
    const needed = neededBy(all);
    const now = Date.now();
    // Steps of pull requests long settled: let go now, each leaving its receipt (so asked again it is still that answer).
    const left: [string, Op][] = [];
    for (const [key, each] of all) {
      // (Counted as gone only where it was let go: one kept, though looked at, is still there.)
      if (PULL_KINDS.has(each.kind ?? "") && evictable(key, each, now, needed) && (await this.#letGo(key))) continue;
      left.push([key, each]);
    }
    // (Changes of labels or assignees and their takings back have their own room, with their own receipts: see #setsRoom.)
    const kept = left.filter(([, each]) => !identity(each) && !undoReceipt(each) && each.kind !== "reviewers" && each.kind !== "labels" && each.kind !== "assignees" && each.kind !== "set_undo").sort(([, a], [, b]) => a.created_at - b.created_at);
    const tried = new Set<string>();
    for (let over = kept.length - MAX_OPS + 1; over > 0; ) {
      const oldest = kept.findIndex(([key, each]) => !tried.has(key) && evictable(key, each, now, needed));
      if (oldest < 0) return false;
      const [key] = kept[oldest];
      tried.add(key);
      if (!(await this.#letGo(key))) continue;
      kept.splice(oldest, 1);
      over--;
    }
    return true;
  }

  /** Ends one not sent yet, whose request no longer waits for it (called off, ended or run out): it is never sent after this. */
  async withdraw(call: string): Promise<void> {
    const op = await this.op(call);
    if (op?.stage === "asked") await this.ctx.storage.put(`op:${call}`, { ...op, stage: "failed", why: "withdrawn" } satisfies Op);
  }

  /** For the operator: whether there is a grant and for which account. Never a token, nor what was asked. */
  async status(): Promise<{ authorised: boolean; account?: number; login?: string; pending: number; issues: Record<string, number> }> {
    const stored = await this.#load();
    const issues: Record<string, number> = {};
    for (const each of (await this.ctx.storage.list<Op>({ prefix: "op:" })).values()) issues[each.stage] = (issues[each.stage] ?? 0) + 1;
    return { authorised: Boolean(stored?.grant && this.#usable(stored.grant)), ...(stored?.grant ? { account: stored.grant.account, login: stored.grant.login } : {}), pending: stored?.pending.filter((each) => !each.state && each.expires_at > Date.now()).length ?? 0, issues };
  }

  async op(call: string): Promise<Op | undefined> {
    return this.ctx.storage.get<Op>(`op:${call}`);
  }

  /**
   * Keeps an issue as it is first asked for. Asked for again by the same call, it is the one kept, as it was kept.
   * Exactly the same thing (kind, repository, what it is on, title and body) asked for again under another call is
   * that one, and nothing new is begun (`same` names the call it is kept under): in the same run, whatever became of
   * it; in another turn of the same conversation, while it is not done yet (it waits for them to authorise, say).
   * Once it is done, the same asked for again is another.
   */
  async begin(who: Who, call: string, what: Pick<Op, "repo" | "repo_id" | "private" | "title" | "body"> & Pick<Op, "kind" | "number" | "target">, brain: string, until?: number, place: { run?: string; session?: string } = {}): Promise<Op | "full" | { same: string }> {
    const stored = (await this.#load()) ?? { who, generation: 1, pending: [] };
    if (!same(stored.who, who)) throw new Error("this record belongs to someone else");
    const before = await this.op(call);
    if (before) return before;
    const now = Date.now();
    const kept = [...(await this.ctx.storage.list<Op>({ prefix: "op:" })).entries()].sort(([, a], [, b]) => a.created_at - b.created_at);
    const { run, session } = place;
    const twice = kept.find(
      ([, each]) =>
        each.v === 2 &&
        each.brain === brain &&
        each.stage !== "failed" &&
        ((run !== undefined && each.run === run) || (session !== undefined && each.session === session && each.stage !== "posted")) &&
        (each.kind ?? "issue") === (what.kind ?? "issue") &&
        each.repo_id === what.repo_id &&
        each.number === what.number &&
        each.title === what.title &&
        each.body === what.body,
    );
    if (twice) return { same: twice[0].slice("op:".length) };
    // One is dropped only once nothing can ask about it again (see #room).
    if (!(await this.#room(kept))) return "full";
    // (`until`: a time it was already to be done by when it was asked, which asking does not put off.)
    const deadline = Math.min(now + LIMIT_MS, until ?? Infinity);
    const op: Op = { ...what, stage: "asked", created_at: now, deadline, generation: stored.generation, brain, v: 2, ...(run !== undefined ? { run } : {}), ...(session !== undefined ? { session } : {}) };
    void this.ctx.storage.put("grant", stored);
    void this.ctx.storage.put(`op:${call}`, op);
    return op;
  }

  /**
   * Creates the issue of one call, once: as the person, in the repository it was asked for, with
   * the title and body it was kept with. Asked again while that is under way, it is the same
   * sending. "unauthorised": there is no token to act with (any more); nothing was created.
   * "later": whether there is one cannot be told just now; nothing was created, and it can be asked again.
   */
  post(call: string, recheck: Recheck): Promise<Op | "unauthorised" | "later" | "not_yet" | "held" | undefined> {
    const under = this.#posting.get(call);
    if (under) return under;
    const going = this.#post(call, recheck).finally(() => this.#posting.delete(call));
    this.#posting.set(call, going);
    return going;
  }

  async #post(call: string, recheck: Recheck): Promise<Op | "unauthorised" | "later" | "not_yet" | "held" | undefined> {
    const op = await this.op(call);
    if (!op || op.stage === "failed") return op;
    if (op.stage === "posted") return op;
    const end = async (stage: Op["stage"], more: Partial<Op> = {}) => {
      const now: Op = { ...op, ...more, stage };
      await this.ctx.storage.put(`op:${call}`, now);
      if (this.env.TEAM_WORKFLOWS === "dispatch" && call.startsWith('["') &&
          stage === "posted" && now.kind === "comment" && now.comment && now.brain && this.ctx.id.name) {
        try {
          await this.env.BRAIN.getByName(now.brain).workflowCommentPosted(call,this.ctx.id.name,now.repo_id,now.comment.id);
        } catch {
          console.warn("workflow_comment_receipt_unavailable");
        }
      }
      return now;
    };
    // One kept from before things were done at once: sent only where it was approved on a card as an account (and, below,
    // only as that account). Anything else of then is over; they can ask again.
    const approvedAs = op.v !== 2 && op.confirm?.state === "approved" && typeof op.confirm.account === "number" ? op.confirm.account : undefined;
    if (op.stage === "asked" && op.v !== 2 && approvedAs === undefined) return end("failed", { why: "withdrawn" });
    const stands = async () => (await this.#load())?.generation === op.generation;
    const comment = op.kind === "comment";
    const mark = await markOf(this.ctx.id.toString(), call, op.kind);
    const looked = async (held: Acting) => {
      const found = comment ? await this.#findComment(held, op, mark) : await this.#find(held, op, mark);
      return found ? end("posted", comment ? { comment: found as Op["comment"] } : { issue: found as Op["issue"] }) : end("lost");
    };
    // It was being sent once already (this instance was interrupted): it may be there.
    // Or it was left as not known: looked for again, and never sent again. Not found is still not known.
    if (op.stage === "posting" || op.stage === "lost") {
      const held = await this.#token();
      return held && held !== "later" && (op.account === undefined || op.account === held.account) ? looked(held) : end("lost");
    }
    if (!(await stands())) return end("failed", { why: "changed" });
    if (Date.now() >= op.deadline) return end("failed", { why: "late" });
    const held = await this.#token();
    if (!held || held === "later") return held ?? "unauthorised";
    const checkTarget = async (): Promise<string | undefined> => {
      // The name still means the repository it was asked for, and the person can see it.
      let seen: Response;
      try {
        seen = await github(held.token, `/repos/${op.repo}`);
      } catch {
        return "unreachable";
      }
      if (seen.status === 401) return "unauthorised";
      const repository = seen.ok ? ((await seen.json().catch(() => null)) as { id?: unknown } | null) : null;
      if (!repository) return seen.status === 404 || seen.status === 403 ? "no_access" : seen.status >= 300 && seen.status < 400 ? "moved" : "unreachable";
      if (repository.id !== op.repo_id) return "moved";
      if (approvedAs !== undefined && approvedAs !== held.account) return "changed";
      // To no wider audience than when it was asked for: a repository that was not public then is not public now.
      if (op.private && (repository as { private?: unknown }).private === false) return "audience";
      // What is commented on: that it is there, and what it is called, as the person themselves can
      // see it. Asked with their token and only now, so that nothing of a repository is told to
      // someone before they have shown they can read it.
      if (comment) {
        let at: Response;
        try {
          at = await github(held.token, `/repos/${op.repo}/issues/${op.number}`);
        } catch {
          return "unreachable";
        }
        if (at.status === 401) return "unauthorised";
        // Not there, gone, or answered with somewhere else (moved to another repository): not this one to comment on.
        if (at.status === 404 || at.status === 410 || (at.status >= 300 && at.status < 400)) return "no_target";
        // There, and not theirs to see (the organisation asks for a sign-in the token has not had, say).
        if (at.status === 403) return "no_comment";
        const it = at.ok ? ((await at.json().catch(() => null)) as { title?: unknown; html_url?: unknown } | null) : null;
        if (!it || typeof it.title !== "string" || typeof it.html_url !== "string") return "unreachable";
        op.target = { title: it.title, url: it.html_url };
      }
      return undefined;
    };
    // The last thing before the send: what it was asked under still stands, and its time is not up.
    if (!(await stands())) return end("failed", { why: "changed" });
    if (Date.now() >= op.deadline) return end("failed", { why: "late" });
    // As which account: what is looked for later is this account's and no other's.
    op.account = held.account;
    // And under which giving of the authorisation: that of the very token it is sent with, read from the record that
    // holds that token (as sees() does). Held anew, or given anew, since the token was taken: not sent with it; it is
    // kept as asked, to be sent once asked again. (One given before each giving had a mark gets its own now, once.)
    const giving = await this.#load();
    if (!giving?.grant || giving.grant.version !== held.version || giving.generation !== op.generation) return "later";
    if (!giving.grant.mark) {
      giving.grant.mark = random(16);
      await this.ctx.storage.put("grant", giving);
    }
    op.mark = giving.grant.mark;
    // Then, after everything read for it, by the one way a step is claimed and sent (RFC #257 §4.3): the request it was
    // asked under still stands (not confirmable just now: kept as asked, nothing claimed); still wanted where it was
    // asked for, now (what was to follow some work may have been taken back, or the person may have said something not
    // taken up yet: there it lets this go, or marks its request as being sent, in one step, and from then on whoever
    // takes it back is told it was too late); then claimed (posting), and sent.
    const was = op.stage;
    let targetFailure: string | undefined;
    let givingReplaced = false;
    const out = await this.#claimAndSend(
      {
        recheck,
        target: async () => {
          targetFailure = await checkTarget();
          const current = await this.#load();
          // The same account can grant access anew while GitHub is answering. Leave the request
          // unclaimed so a new attempt can verify the target with that giving's own token.
          givingReplaced = current?.generation === op.generation && !!current.grant && current.grant.version !== held.version;
          if (givingReplaced) return "later";
          return targetFailure === undefined ? "yes" : "no";
        },
        of: { generation: op.generation, mark: op.mark, account: held.account },
        deadline: { of: `op:${call}` },
        brain: op.brain ? { name: op.brain, call } : null,
        // Claimed only as it was read here: nothing made of it meanwhile (taken back, ended, or sent by another), and its
        // time not up. (Declined after the Brain's word: the Brain's marking is given back.)
        claim: async (txn, at) => {
          const now = await txn.get<Op>(`op:${call}`);
          if (!now || now.stage !== was) return false;
          await txn.put(`op:${call}`, { ...op, stage: "posting" } satisfies Op);
          return true;
        },
      },
      async () => {
        try {
          const text = `${op.body}\n\n${mark}`.trim();
          return await github(held.token, comment ? `/repos/${op.repo}/issues/${op.number}/comments` : `/repos/${op.repo}/issues`, { method: "POST", body: JSON.stringify(comment ? { body: text } : { title: op.title, body: text }) });
        } catch {
          // No answer: it may have been taken.
          return undefined;
        }
      },
    );
    if ("not" in out) {
      if (givingReplaced) return "later";
      if (targetFailure === "unauthorised") {
        await this.#refused(held.version);
        return "unauthorised";
      }
      if (targetFailure) {
        const why = targetFailure;
        return this.ctx.storage.transaction(async txn => {
          const current = await txn.get<Op>(`op:${call}`);
          if (!current || current.stage !== was) return current;
          const failed: Op = { ...current, stage: "failed", why };
          await txn.put(`op:${call}`, failed);
          return failed;
        });
      }
      if (out.not === "not_yet") return "not_yet";
      if (out.not === "held") return "held";
      if (out.not === "withdrawn") return end("failed", { why: "withdrawn" });
      if (out.not === "changed") return end("failed", { why: "changed" });
      // Not claimed: as it stands now. Ended meanwhile (taken back, say), that end; its time up, late; otherwise later.
      const now = await this.op(call);
      if (now && (now.stage === "failed" || now.stage === "posted")) return now;
      if (Date.now() >= op.deadline) return end("failed", { why: "late" });
      return "later";
    }
    const sent = out.sent;
    if (sent?.status === 201) {
      const made = (await sent.json().catch(() => null)) as { number?: unknown; id?: unknown; html_url?: unknown } | null;
      if (made && typeof made.html_url === "string") {
        if (comment && typeof made.id === "number") return end("posted", { comment: { id: made.id, url: made.html_url } });
        if (!comment && typeof made.number === "number") return end("posted", { issue: { number: made.number, url: made.html_url } });
      }
    }
    // Turned away outright: nothing was created.
    if (sent?.status === 401) return await this.#refused(held.version), await end("asked"), "unauthorised";
    if (sent && [403, 404, 410, 422].includes(sent.status)) {
      const why = comment ? (sent.status === 404 || sent.status === 410 ? "no_target" : sent.status === 422 ? "not_accepted" : "no_comment") : sent.status === 410 ? "issues_off" : sent.status === 422 ? "not_accepted" : "no_access";
      return end("failed", { why });
    }
    // Anything else is not an answer about whether it was created: looked for, once, by its mark.
    return looked(held);
  }

  /**
   * The comment of one call, if it is there: on that issue, by this person, carrying that call's
   * mark. The comments of an issue come oldest first and cannot be asked for by who wrote them, so
   * they are gone through from when this was asked, a bounded number of pages; nothing where it is
   * not found in those, or could not be looked for.
   */
  async #findComment(held: Acting, op: Op, mark: string): Promise<Op["comment"] | undefined> {
    try {
      for (let page = 1; page <= FIND_PAGES; page++) {
        const listed = await github(held.token, `/repos/${op.repo}/issues/${op.number}/comments?${new URLSearchParams({ since: new Date(op.created_at - 60_000).toISOString(), per_page: "100", page: String(page) })}`);
        if (!listed.ok) return undefined;
        const comments = (await listed.json()) as { id?: unknown; html_url?: unknown; body?: unknown; user?: { id?: unknown } }[];
        if (!Array.isArray(comments)) return undefined;
        const found = comments.find((each) => each.user?.id === held.account && typeof each.body === "string" && each.body.trimEnd().endsWith(mark));
        if (found) return typeof found.id === "number" && typeof found.html_url === "string" ? { id: found.id, url: found.html_url } : undefined;
        if (comments.length < 100) return undefined;
      }
    } catch {
      // Not looked for.
    }
    return undefined;
  }

  /** The issue of one call, if it is there: in that repository, by this person, carrying that call's mark. Nothing where it is not found, or could not be looked for. */
  async #find(held: Acting, op: Op, mark: string): Promise<Op["issue"] | undefined> {
    try {
      const listed = await github(held.token, `/repos/${op.repo}/issues?${new URLSearchParams({ creator: held.login, state: "all", since: new Date(op.created_at - 60_000).toISOString(), per_page: "100" })}`);
      if (!listed.ok) return undefined;
      const issues = (await listed.json()) as { number?: unknown; html_url?: unknown; body?: unknown; user?: { id?: unknown }; pull_request?: unknown; repository_url?: unknown }[];
      // (Also by the mark as it was written before it began as the agent's own marks do: an issue sent under that one is the same issue.)
      const marks = [mark, mark.replace("always-on-agent:", "")];
      const found = (Array.isArray(issues) ? issues : []).find((each) => !each.pull_request && each.user?.id === held.account && typeof each.body === "string" && marks.some((one) => (each.body as string).trimEnd().endsWith(one)));
      return found && typeof found.number === "number" && typeof found.html_url === "string" ? { number: found.number, url: found.html_url } : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * The token to act with now, and whose it is. Renewed first where it has run out and can be:
   * one renewal at a time, since GitHub takes what renews a token once only. "later": it could not
   * be renewed just now, and what is held is kept.
   */
  async #currentToken(): Promise<Acting | "later" | undefined> {
    const grant = (await this.#load())?.grant;
    if (!grant) return undefined;
    try {
      // (Still good by itself, as against only renewable.)
      if (grant.expires_at - EXPIRY_MARGIN_MS > Date.now()) return { token: await open(await this.#key(), grant.access, grant.version), version: grant.version, account: grant.account, login: grant.login };
    } catch {
      return undefined;
    }
    // Run out, with nothing left to renew it by: it will not come back, and what was lent it is stopped.
    if (!grant.refresh || (grant.refresh_expires_at ?? 0) <= Date.now()) return await this.#withdraw((now) => now?.grant?.version === grant.version), undefined;
    this.#renewing ??= this.#renew(grant.version).finally(() => (this.#renewing = undefined));
    return this.#renewing;
  }

  /** Time the current credential was handed to an operation, including access checks.
   * Merely inspecting a grant or checking its standing does not count as use. */
  async #token(): Promise<Acting | "later" | undefined> {
    const held = await this.#currentToken();
    if (!held || held === "later") return held;
    return this.ctx.storage.transaction(async tx => {
      const [stored, last] = await Promise.all([tx.get<Stored>("grant"), tx.get<ConsoleUse>("console-use")]);
      if (!stored?.grant) return undefined;
      // A replacement already exists. Let the caller retry under it rather than starting OAuth again.
      if (stored.grant.version !== held.version) return "later";
      const stamp = stored.grant.mark ?? stored.grant.since;
      const at = Date.now();
      if (!last || last.generation !== stored.generation || last.stamp !== stamp || at - last.at > CONSOLE_USE_INTERVAL_MS)
        await tx.put("console-use", { generation: stored.generation, stamp, at } satisfies ConsoleUse);
      return held;
    });
  }

  async #renew(version: string): Promise<Acting | "later" | undefined> {
    const stored = await this.#load();
    const grant = stored?.grant;
    if (!stored || !grant?.refresh || grant.version !== version || !this.env.GITHUB_CLIENT_ID || !this.env.GITHUB_CLIENT_SECRET) return undefined;
    const key = await this.#key();
    const client = { id: this.env.GITHUB_CLIENT_ID, secret: this.env.GITHUB_CLIENT_SECRET };
    const issued = await (async (): Promise<(Partial<Issued> & { error?: unknown }) | null> => {
      const response = await fetch(TOKEN, { method: "POST", headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ client_id: client.id, client_secret: client.secret, grant_type: "refresh_token", refresh_token: await open(key, grant.refresh!, grant.version) }), signal: AbortSignal.timeout(20_000) });
      return response.ok ? response.json() : null;
    })().catch(() => null);
    const renewed = issued && typeof issued.access_token === "string" && issued.access_token !== "" ? (issued as Issued) : undefined;
    // Only GitHub saying that what was held is no good ends it. Anything else is no answer about that: it is kept.
    if (!renewed && issued?.error !== "bad_refresh_token") return "later";
    // Everything that takes time is done first; then the record is read and written in one step,
    // as it stands then: a grant taken away, or replaced, meanwhile is not written over.
    const next = random(16);
    const sealed = renewed ? { access: await seal(key, renewed.access_token, next), refresh: renewed.refresh_token ? await seal(key, renewed.refresh_token, next) : undefined } : undefined;
    const still = (now: Stored | undefined): now is Stored & { grant: NonNullable<Stored["grant"]> } => now?.grant !== undefined && now.grant.version === version && now.generation === stored.generation;
    if (!renewed || !sealed) {
      await this.#withdraw((now) => {
        if (!still(now)) return false;
        delete (now as Stored).grant;
        void this.ctx.storage.put("grant", now);
        return true;
      });
      return undefined;
    }
    const after = await this.#load();
    if (!still(after)) return undefined;
    after.grant = { ...after.grant, ...sealed, version: next, ...tokensOf(renewed, Date.now()) };
    void this.ctx.storage.put("grant", after);
    return { token: renewed.access_token, version: next, account: after.grant.account, login: after.grant.login };
  }

  /** Forgets a token GitHub turned away, if it is still the one held. */
  async #refused(version: string): Promise<void> {
    await this.#withdraw((stored) => {
      if (!stored || stored.grant?.version !== version) return false;
      delete stored.grant;
      void this.ctx.storage.put("grant", stored);
      return true;
    });
  }

  /** Search with one giving of the requester's user token, including the user-scoped installation listing. */
  async discoverRepositories(ask: RepositoryDiscovery, tenant: string, generation: number) {
    const held = await this.#token();
    if (!held || held === "later") return;
    const current = await this.#load();
    if (current?.who.tenant !== tenant || current.generation !== generation || current.grant?.version !== held.version) return;
    const installations = ask.kind === "installed" ? await registry(this.env).githubInstallations(tenant) : [];
    const found = await repositoryCandidates(ask, installations, async path => {
      const response = await github(held.token, path);
      if (response.status === 401) await this.#refused(held.version);
      return readAnswer(response);
    });
    const after = await this.#load();
    if (after?.grant?.version !== held.version || after.generation !== generation) return;
    return { ...found, account: held.account };
  }

  /** Only the public repository number can leave this probe. A token that can see private metadata cannot turn that into a public read. */
  async publicRepository(repo: string): Promise<{ id: number } | { limited: true; retryAt?: number } | "not_public" | "unauthorised" | "later"> {
    const held = await this.#token();
    if (!held || held === "later") return held ?? "unauthorised";
    const response = await github(held.token, `/repos/${repo}`);
    if (response.status === 401) return await this.#refused(held.version), "unauthorised";
    const answer = await readAnswer(response);
    if (answer.limited) return { limited: true, retryAt: answer.retryAt };
    if (response.status === 403 || response.status === 404 || response.status === 410 || (response.status >= 300 && response.status < 400)) return "not_public";
    if (!response.ok) return "later";
    const id = publicRepoId(answer.body, repo);
    return id === undefined ? "not_public" : { id };
  }

  /**
   * Whether this person, with their own token, can see a repository now, and that it is the one
   * meant (by GitHub's number for it). Where they can: under which authorisation, for a record of
   * something lent on the strength of it. The token stays here.
   */
  async sees(repo: string, repoId: number, includeLogin = false, publicOnly = false): Promise<{ account: number; login?: string; generation: number; mark: string; push: boolean } | "unauthorised" | "later" | "no_access" | "unreachable"> {
    const held = await this.#token();
    if (!held || held === "later") return held ?? "unauthorised";
    let seen: Response;
    try {
      seen = await github(held.token, `/repos/${repo}`);
    } catch {
      return "unreachable";
    }
    if (seen.status === 401) return await this.#refused(held.version), "unauthorised";
    // Held off by GitHub's rate limit: not a no, only not known just now.
    if (await limited(seen)) return "unreachable";
    const found = seen.ok ? ((await seen.json().catch(() => null)) as { id?: unknown; permissions?: { push?: unknown } } | null) : null;
    if (!found) return seen.status === 404 || seen.status === 403 || (seen.status >= 300 && seen.status < 400) ? "no_access" : "unreachable";
    if (found.id !== repoId || (publicOnly && publicRepoId(found, repo) !== repoId)) return "no_access";
    // (Whether they may write there too, as GitHub says now: what is pushed with their token asks it each time.)
    const push = found.permissions?.push === true;
    // As it stands now: taken away, or replaced, while GitHub was asked, it is not this one any more.
    const stored = await this.#load();
    if (!stored?.grant || stored.grant.version !== held.version) return "later";
    // (One given before each giving had a mark gets its own now, once.)
    if (!stored.grant.mark) {
      stored.grant.mark = random(16);
      await this.ctx.storage.put("grant", stored);
    }
    return { account: stored.grant.account, ...(includeLogin ? { login: stored.grant.login } : {}), generation: stored.generation, mark: stored.grant.mark, push };
  }

  /**
   * Reads, as the person, one thing of one repository (see github-read.ts): the paths are made here from what is
   * asked, of that repository alone, after GitHub has said the name is still the repository of that number. Said
   * with it: the giving of the authorisation it was read under, to tie what was read to (see readHolds).
   */
  async read(repo: string, repoId: number, asked: ReadAsked, expect?: { account: number; giving?: { generation: number; mark: string } }, publicOnly = false, audit?: CallMeta["context"], entry?: ReadEntry, run?: RunReference): Promise<{ answers: ReadAnswer[]; account: number; generation: number; mark: string } | "unauthorised" | "later" | "no_access" | "unreachable" | "other_account"> {
    const giving = expect?.giving && { account: expect.account, ...expect.giving };
    if (giving && !await this.#standsNow(giving)) return "other_account";
    const sees = await this.sees(repo, repoId, false, publicOnly);
    if (typeof sees === "object" && expect && sees.account !== expect.account) return "other_account";
    if (typeof sees !== "object") return sees;
    const held = await this.#token();
    if (!held || held === "later") return held ?? "unauthorised";
    // (The token it is read with, as it is about to be used: of the very account expected, or nothing is asked.)
    if (expect && held.account !== expect.account) return "other_account";
    if (giving) {
      const stored = await this.#load();
      if (!this.#same(stored, giving) || stored?.grant?.version !== held.version) return "other_account";
    }
    if (entry && !await this.#permitsRead(entry, asked.what === "api" ? "github_api" : "github_read", repoId, sees)) return "no_access";
    const answers: ReadAnswer[] = [];
    for (const path of readPaths(repo, asked, { person: true })) {
      let answer: Response;
      try {
        answer = await github(held.token, path, {}, audit);
      } catch {
        return "unreachable";
      }
      if (answer.status === 401) return await this.#refused(held.version), "unauthorised";
      const result = await readAnswer(answer);
      answers.push(result);
      if (result.limited) break;
    }
    // Read under the giving it was asked under: one taken away or replaced meanwhile, and nothing of it is given back.
    if (answers.length && answers.every(answer => answer.status >= 200 && answer.status < 300))
      await this.#recordRunUse(run, sees);
    const stored = await this.#load();
    if (!stored?.grant || stored.grant.version !== held.version || stored.grant.account !== sees.account || stored.generation !== sees.generation) return "later";
    return { answers, ...sees };
  }

  /** Whose this record is: for asking, of something read as them where several people talk, whether they are still there. */
  async whose(): Promise<Who | undefined> {
    return (await this.#load())?.who;
  }

  /**
   * The person's token, for one request of a piece of work it was lent to: only while the
   * authorisation it was lent under is the one that stands (the same giving of it, by the same
   * account; a token renewed meanwhile is still that one, one authorised anew is not). Which work
   * was lent it is noted before it is handed out, so that the work can be stopped when the
   * authorisation goes. Never kept by whoever asks: asked for again each time.
   */
  async lendToken(of: { generation: number; mark: string; account: number; task: string; delegated?: true }): Promise<string | undefined> {
    if (!of.task || !(await this.#standsNow(of))) return undefined;
    const key = `lent:${of.task}`;
    if ((await this.ctx.storage.get(key)) === undefined) {
      const kept = [...(await this.ctx.storage.list<number>({ prefix: "lent:" })).keys()];
      // Full: room is made only of work that says itself that it is over, and that has answered
      // that what it read is discarded (see `revoked`: of work that has ended, only that is done).
      // Work still under way is never dropped from the list.
      if (kept.length >= MAX_LENT) {
        const done = async (id: string) => {
          const work = this.env.TASKS.getByName(id);
          if (await work.isActive()) return false;
          await work.revoked();
          return true;
        };
        const over = await Promise.all(kept.map((each) => done(each.slice("lent:".length)).catch(() => false)));
        const gone = kept.filter((_each, at) => over[at]);
        if (gone.length === 0) return undefined;
        for (const each of gone) void this.ctx.storage.delete([each, `took:${each.slice("lent:".length)}`]);
        // (Asking took time: only under the authorisation as it stands now.)
      }
      // (Noted only under the authorisation as it stands at this very step.)
      if (!this.#stands(await this.#load(), of)) return undefined;
      await this.ctx.storage.put(key, Date.now());
    }
    const held = await this.#token();
    if (!held || held === "later") return undefined;
    // Renewing takes time: taken away meanwhile, nothing is handed out. And the work is still noted as lent it.
    if (!this.#stands(await this.#load(), of) || (await this.ctx.storage.get(key)) === undefined) return undefined;
    // (Kept, for work lent it by what a timer was given to do: when a token was last taken for it, for whoever the work
    // reports to; see lendUse. Nothing of the kind for any other.)
    if (of.delegated) await this.ctx.storage.put(`took:${of.task}`, Date.now());
    return held.token;
  }

  /** When a token was last taken for this piece of work, if ever (see lendToken). `forget`: the work is over; let it go. */
  async took(task: string, forget?: boolean): Promise<number | undefined> {
    if (forget) return void (await this.ctx.storage.delete(`took:${task}`));
    return this.ctx.storage.get<number>(`took:${task}`);
  }

  /** Whether the authorisation something was lent under is the one that stands now. */
  async holds(of: { generation: number; mark: string; account: number }): Promise<boolean> {
    return this.#standsNow(of);
  }

  /**
   * The same, for whoever asks on behalf of something lent: where it is seen here that this very
   * giving of the authorisation has run out with nothing to renew it by, what was lent it is
   * stopped (once: there is nothing left on the list after). An asker under another giving is
   * only turned away: what is lent under the one that stands now is not touched.
   */
  async #standsNow(of: { generation: number; mark: string; account: number }): Promise<boolean> {
    const stored = await this.#load();
    if (this.#stands(stored, of)) return true;
    if (this.#same(stored, of)) await this.#withdraw((now) => this.#same(now, of) && !this.#usable(now!.grant!));
    return false;
  }

  /** Whether what is held is the giving of the authorisation that something was lent under, whether or not it is still good. */
  #same(stored: Stored | undefined, of: { generation: number; mark: string; account: number }): boolean {
    return stored !== undefined && stored.generation === of.generation && stored.grant !== undefined && stored.grant.mark === of.mark && of.mark !== "" && stored.grant.account === of.account;
  }

  #stands(stored: Stored | undefined, of: { generation: number; mark: string; account: number }): boolean {
    // (One that has run out with nothing to renew it by does not stand either.)
    return this.#same(stored, of) && this.#usable(stored!.grant!);
  }

  /**
   * The authorisation is gone: every piece of work that was lent it is to be stopped, and is until
   * it has been. `write` is handed the record as it stands, read together with the list of what
   * was lent: it says whether it is (still) so, and writes what records that it is gone. From that
   * reading on nothing is waited for: the record is never written from an earlier reading of it,
   * and it and the list of what is to be stopped are kept together or not at all.
   */
  async #withdraw(write: (stored: Stored | undefined) => boolean): Promise<boolean> {
    const [stored, lent] = await Promise.all([this.#load(), this.ctx.storage.list<number>({ prefix: "lent:" })]);
    if (!write(stored)) return false;
    this.#queueStops(this.ctx.storage, lent);
    return true;
  }

  #queueStops(store: Pick<DurableObjectTransaction, "put" | "delete" | "setAlarm">, lent: Map<string, number>) {
    for (const [key, at] of lent) {
      void store.put(`stop:${key.slice("lent:".length)}`, at);
      void store.delete(key);
    }
    if (lent.size > 0) void store.setAlarm(Date.now());
  }

  /** Stops each piece of work that is to be stopped. Says whether any could not be told. */
  async #halt(): Promise<boolean> {
    let left = false;
    for (const key of (await this.ctx.storage.list<number>({ prefix: "stop:" })).keys()) {
      try {
        // Kept until the work itself has answered: work whose record is gone answers too, that there is nothing to stop.
        await this.env.TASKS.getByName(key.slice("stop:".length)).revoked();
        await this.ctx.storage.delete(key);
      } catch {
        left = true;
      }
    }
    return left;
  }

  /** Whether there is something to act with: a token still good, or one that can be renewed. */
  #usable(grant: NonNullable<Stored["grant"]>): boolean {
    return grant.expires_at - EXPIRY_MARGIN_MS > Date.now() || (grant.refresh !== undefined && (grant.refresh_expires_at ?? 0) - EXPIRY_MARGIN_MS > Date.now());
  }

  /** Word owed of a change: to each conversation an invitation that still has time came from. */
  #owed(stored: Stored, event: string): NonNullable<Stored["owed"]> {
    const now = Date.now();
    return { event, attempts: 0, to: [...new Set(stored.pending.filter((each) => each.expires_at + INVITATION_KEPT_MS > now).map((each) => each.brain).filter((each): each is string => typeof each === "string"))] };
  }

  /** What is due: work lent a token that is gone is stopped, and each conversation that is owed word is told, until each has been. */
  async alarm(): Promise<void> {
    const enabled = teamWorkflowsEnabled(this.env);
    const pendingPauses = enabled && await retryRevocations(this.env,this.ctx.storage).catch(() => true);
    const pendingResumes = enabled && !pendingPauses && await resumeGrantDependents(this.env,this.ctx.storage).catch(() => true);
    const left = await this.#halt();
    const next = await this.#tell();
    const settling = await this.#settleDueReviewers().catch(() => LAND_MS);
    const sets = await this.#settleDueSets().catch(() => LAND_MS);
    const undos = await this.#settleDueUndos().catch(() => LAND_MS);
    const waits = [...(left || pendingPauses || pendingResumes ? [15_000] : []), ...(next === undefined ? [] : [next]), ...(settling === undefined ? [] : [settling]), ...(sets === undefined ? [] : [sets]), ...(undos === undefined ? [] : [undos])];
    if (waits.length > 0) void this.ctx.storage.setAlarm(Date.now() + Math.min(...waits));
  }

  /** Tells each conversation that is owed word. Says how long until it is to be tried again, where some have not heard. */
  async #tell(): Promise<number | undefined> {
    const stored = await this.#load();
    if (!stored?.owed) return undefined;
    const { event, attempts } = stored.owed;
    const name = await grantName(stored.who);
    const heard = await Promise.all(stored.owed.to.map((each) => this.env.BRAIN.getByName(each).conditionReported("feishu", name, event).then((answer) => answer.ok, () => false)));
    const left = stored.owed.to.filter((_each, index) => !heard[index]);
    const after = await this.#load();
    if (after?.owed?.event !== event) return undefined;
    if (left.length === 0) delete after.owed;
    else after.owed = { event, attempts: attempts + 1, to: left };
    void this.ctx.storage.put("grant", after);
    return after.owed ? Math.min(600_000, 15_000 * 2 ** Math.min(attempts, 10)) : undefined;
  }

  #load(): Promise<Stored | undefined> {
    return this.ctx.storage.get<Stored>("grant");
  }

  async #key(): Promise<CryptoKey> {
    const secret = grantsKey(this.env);
    if (!secret) throw new Error("GRANTS_KEY is not set");
    const material = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), "HKDF", false, ["deriveKey"]);
    return crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: new TextEncoder().encode("always-on-agents github grant"), info: new TextEncoder().encode(this.ctx.id.toString()) }, material, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  }
}

export const hex = async (text: string) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))].map((b) => b.toString(16).padStart(2, "0")).join("");

/**
 * What an issue or a comment carries so that it can be found again: made from the call alone, it
 * shows nothing in the page and says nothing of who asked. It begins as every mark of the agent's
 * own does: what is written in a person's name comes back from GitHub looking like their words,
 * and by this it is known not to be a request of theirs (see the webhook in github.ts).
 */
/** What a change was asked to be, and nothing it came to: the verb and the names, as GitHub matches them (for telling the same request again). */
export function intentOf(kind: "labels" | "assignees", edit: Pick<Edit, "verb" | "items">): string {
  return JSON.stringify([kind, edit.verb, [...new Set(edit.items.map((each) => normal(kind, each)))].sort()]);
}

/** The lock a change of labels or assignees holds, and its taking back: the issue's, by the repository's number and its own (RFC #257 §5). */
const issueLine = (op: Pick<Op, "repo_id" | "number">) => `issue:${op.repo_id}#${op.number}`;

/** What one change of labels or assignees is answered: from its record (`kept`), or why it cannot be gone on with now. */
export type SetAnswer = { state: "kept"; op: Op } | { state: "receipt"; outcome: SetOutcome } | { state: "unauthorised" | "later" | "not_yet" | "held" | "busy" | "full" | "none" };
/** What a change of labels or assignees let go of came to, kept for good under its call: its end alone, nothing of what it was of. */
export type SetOutcome = "done" | "done_unattributed" | "partial" | "unchanged" | "not_done" | "not_known" | "abandoned";
/** A change's end as its receipt keeps it, from its own name-by-name results (no names): the same distinctions its full answer made. */
const outcomeOf = (op: Op): SetOutcome => {
  if (op.log === "planned") return "abandoned";
  if (op.log === "refused" || op.log === "presumed_unwritten") return "not_done";
  // Nothing sent: already so, or none of it could be (an account that cannot be assigned there): not the same.
  if (op.edit?.nothing === "already") return "unchanged";
  if (op.edit?.nothing === "none_left") return "not_done";
  if (op.log === "maybe_sent" || op.log === "unconfirmed") return "not_known";
  const states = Object.values(op.edit?.attributed ?? {});
  if (states.length === 0) return "not_known";
  const done = states.filter((each) => each.as === "ours" || each.as === "account_acted" || each.as === "so_now");
  if (done.length === 0) return states.every((each) => each.as === "not_there") ? "not_done" : "not_known";
  // (What was asked and left out as impossible, not as already so, makes it partial too.)
  const impossible = (op.edit?.skipped ?? []).some((each) => each.why !== "already");
  if (done.length < states.length || impossible) return "partial";
  return done.every((each) => each.as === "ours") ? "done" : "done_unattributed";
};

/**
 * The one write of a change of labels or assignees (every send path builds it here): labels added in one request,
 * taken off one at a time (by the one URL of one label); assignees either way in one. Undefined where a label's name
 * would not stay one label once in a URL.
 */
export function setRequest(kind: EditKind, repo: string, number: number, verb: "add" | "remove", names: string[]): { path: string; method: string; body?: string } | undefined {
  const base = `/repos/${repo}/issues/${number}`;
  if (kind === "assignees") return { path: `${base}/assignees`, method: verb === "add" ? "POST" : "DELETE", body: JSON.stringify({ assignees: names.map((each) => normal(kind, each)) }) };
  if (verb === "add") return { path: `${base}/labels`, method: "POST", body: JSON.stringify({ labels: names }) };
  if (names.length !== 1) return undefined;
  const path = labelPath(repo, number, names[0]!);
  return path ? { path, method: "DELETE" } : undefined;
}

async function markOf(grant: string, call: string, kind?: Op["kind"]): Promise<string> {
  return `<!-- always-on-agent:request:${(await hex(JSON.stringify([`github ${kind ?? "issue"}`, grant, call]))).slice(0, 32)} -->`;
}

/**
 * What a pull request opened from one line of work carries so that it can be found again: a neutral name and a digest
 * made from the grant and the line alone, which shows nothing in the page and says nothing of who or what made it.
 */
export async function pullMark(grant: string, line: string): Promise<string> {
  return `<!-- ref:${(await hex(JSON.stringify(["github pull", grant, line]))).slice(0, 32)} -->`;
}

/** The name of the object that holds this person's grant: theirs in that tenant, under that chat app. */
export function grantName(who: Who): Promise<string> {
  return hex(JSON.stringify(["github", who.tenant, who.chat_app_id, who.tenant_key, who.open_id]));
}

export function redirectUri(env: Env): string | undefined {
  const origin = env.PUBLIC_ORIGIN?.replace(/\/+$/, "");
  return origin && /^https:\/\/[A-Za-z0-9.-]+(:\d+)?$/.test(origin) ? `${origin}/v1/github/oauth/callback` : undefined;
}

export const setUp = (env: Env) => Boolean(redirectUri(env) && grantsKey(env) && env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET);

/**
 * The repository as GitHub has it now, if it is one this tenant has connected: covered by an
 * installation of the App that belongs to the tenant, or (where no App is configured) linked to
 * the tenant by the operator. Asked with the tenant's own credential for it, never the person's:
 * that the person can reach a repository does not make it this tenant's.
 */
export async function repositoryOf(env: Env, tenant: string, repo: string, to: "write" | "read" | "cover" | "viewer" = "write"): Promise<{ id: number; private: boolean; name: string; installation?: string } | "not_connected" | "unknown"> {
  const linked = await registry(env).githubRepo(repo);
  if (linked && linked.tenant !== tenant) return "not_connected";
  const app = Boolean(env.GITHUB_APP_ID || env.GITHUB_APP_PRIVATE_KEY);
  if (!app && !linked) return "not_connected";
  try {
    const credential = await githubTokenFor(env, tenant, repo, to === "viewer" ? "cover" : to);
    if (!credential) return "not_connected";
    const seen = await github(credential.token, `/repos/${repo}`);
    if (seen.status === 404 || (seen.status >= 300 && seen.status < 400)) return "not_connected";
    const found = seen.ok ? ((await seen.json().catch(() => null)) as { id?: unknown; private?: unknown; full_name?: unknown; visibility?: unknown } | null) : null;
    if (!found || typeof found.id !== "number" || !Number.isSafeInteger(found.id) || found.id <= 0 ||
      typeof found.private !== "boolean" || typeof found.full_name !== "string" || found.full_name.toLowerCase() !== repo.toLowerCase()) return "unknown";
    // An installation credential can read internal repositories. A viewer gets
    // the public shortcut only when GitHub explicitly identifies this repo as public.
    const restricted = to === "viewer" ? found.visibility !== "public" || publicRepoId(found, repo) !== found.id : found.private;
    return { id: found.id, private: restricted, name: found.full_name, ...(credential.installation ? { installation: credential.installation } : {}) };
  } catch {
    return "unknown";
  }
}

type Kind = "issue" | "comment" | "labels" | "assignees";
const NONE: Record<Kind, string> = { issue: "nothing was created", comment: "nothing was posted", labels: "no label was changed", assignees: "nobody was assigned or unassigned" };
const isEdit = (kind: Kind): kind is "labels" | "assignees" => kind === "labels" || kind === "assignees";
const changed = (kind: Kind) => ({ error: `the person's GitHub authorisation changed while this was under way; ${NONE[kind]}. They can ask again` });
const uncertain = (kind: Kind) =>
  isEdit(kind)
    ? `it could not be confirmed whether the ${kind} were changed; nothing more was sent. Tell the person so, and that they can look at the issue or pull request themselves`
    : kind === "issue"
    ? "it could not be confirmed whether the issue was created; nothing more was sent, so that it is not created twice. Tell the person so, and that they can look at the repository's issues themselves: it is asked for anew only if they have seen that it is not there"
    : "it could not be confirmed whether the comment was posted; nothing more was sent, so that it is not posted twice. Tell the person so, and that they can look at the issue themselves: it is asked for anew only if they have seen that it is not there";
const why = (kind: Kind, reason: string): string | undefined =>
  ({
    changed: changed(kind).error,
    late: `this was not done in time; ${NONE[kind]}. The person can ask again`,
    unreachable: `GitHub could not be reached; ${NONE[kind]}. The person can ask again`,
    no_access: `GitHub did not let the person ${kind === "issue" ? "open an issue in" : "see"} that repository (they may not have access to it, or the GitHub App may not be allowed there); ${NONE[kind]}`,
    moved: `that name no longer means the repository it meant when this was asked; ${NONE[kind]}. The person can ask again, naming the repository as it is called now`,
    issues_off: "issues are turned off in that repository; nothing was created",
    not_accepted: `GitHub did not accept the ${kind} as written; ${NONE[kind]}`,
    no_target: `there is no issue or pull request of that number in that repository that the person can see; ${NONE[kind]}`,
    busy: `another change of this issue's ${kind} in the person's name was under way just then; ${NONE[kind]}. They can ask again in a moment`,
    no_triage: `GitHub did not let the person change the ${kind} there (it takes triage access to the repository, and an assignee has to be able to be assigned there); ${NONE[kind]}`,
    withdrawn: `the message this was asked in was taken back or changed since, or what it waited as has ended (or it waited on a confirmation card, which is no longer used); ${NONE[kind]}. They can ask again`,
    audience: `the repository was made public after this was asked for, so more people would see it than when they asked; ${NONE[kind]}. They can ask again`,
    no_comment: "GitHub did not let the person comment there (the conversation may be locked, or they may not be allowed to); nothing was posted",
  })[reason];

/**
 * Whether whoever wrote a message may push to a repository (see Connector.writes): asked of
 * GitHub with their own authorisation, given here. In a chat, they are the person the chat says;
 * in a repository's own conversation, the account that wrote the comment, where someone of the
 * tenant has authorised as it.
 */
export async function grantWrites(env: Env, source: string, scope: Scope, by: { person: string; data: Record<string, unknown> }, repo: string): Promise<"yes" | "no" | "unconnected" | "unknown"> {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return "unknown";
  try {
    if (source === "github") {
      const account = by.data.account;
      if (typeof account !== "number" || !Number.isSafeInteger(account)) return "unconnected";
      const noted = await registry(env).githubPersonGrant(scope.tenant, String(account));
      // Written under one binding of the account to a person: it has to be that binding still.
      const under = typeof by.data.binding === "string" ? by.data.binding : undefined;
      if (!noted || (under !== undefined && noted.binding !== under)) return "unconnected";
      return await env.GITHUB_GRANTS.getByName(noted.grant).canPush(repo.toLowerCase(), account, under);
    }
    const origin = (by.data.origin ?? {}) as Record<string, unknown>;
    const app = typeof origin.app_id === "string" ? await registry(env).feishuApp(origin.app_id) : null;
    if (!app || app.tenant !== scope.tenant || typeof origin.tenant_key !== "string" || !origin.tenant_key) return "unconnected";
    const name = await grantName({ tenant: scope.tenant, chat_app_id: app.app_id, tenant_key: origin.tenant_key, open_id: by.person });
    return await env.GITHUB_GRANTS.getByName(name).canPush(repo.toLowerCase());
  } catch {
    return "unknown";
  }
}

/**
 * Whether whoever wrote a comment on GitHub, and was known as a person of the tenant only by an
 * account they connected themselves, is still that person by that same binding: asked before
 * their word decides anything. "unknown": it could not be asked just now.
 */
export async function grantStillIs(env: Env, source: string, scope: Scope, by: { person: string; data: Record<string, unknown> }): Promise<boolean | "unknown"> {
  if (source !== "github") return true;
  const { account, binding } = by.data;
  if (typeof account !== "number" || typeof binding !== "string") return false;
  try {
    const noted = await registry(env).githubPersonGrant(scope.tenant, String(account));
    if (!noted || noted.binding !== binding) return false;
    const now = await env.GITHUB_GRANTS.getByName(noted.grant).personOf(account);
    return now !== null && now.binding === binding && memberKey(now.person) === by.person;
  } catch {
    return "unknown";
  }
}

/** How a person known only by an account they connected themselves is named where their word is kept: apart from every name an operator can give a member (those have no ":"). */
export const memberKey = (person: string) => `connected:${person}`;

export const githubCreateIssue: ConnectorTool = {
  name: "github_create_issue",
  description:
    "Opens an issue on GitHub as the person who asked, in their own name. Only when they ask for one. `repo` is the whole owner/name: work out the one repository they mean from the conversation and call this with it, without asking them to type owner/name out; if more than one could be meant, ask which first. It is done at once, in their name, as you judge they asked: nothing is put before them to confirm first, so make it what they asked for. Afterwards give them the link; to change it they can ask (it can be edited or closed on GitHub). The first time, they are asked to authorise. If they want this instead of one of theirs that still waits (to authorise, say), pass that request's id as `replaces`: the earlier one is then not done, also where this one cannot be. Write `title` and `body` for what they asked for, from whatever they want it made of: what was said here, what you read for them, or what a piece of work found. If it is not plain which matter they mean, ask which.",
  effect: "act",
  asAsker: true,
  optional: true,
  // Also where several people talk: for the one who asked, as them.
  shared: true,
  // Done once for a call, however often the call is made.
  follows: true,
  conditions: { if_none_found: "only if the work, having searched the repository's issues, found none: where the person asked for one to be opened only if there is none already. It is then opened only where every search the work made was answered whole and read to its last page" },
  parameters: { repo: { type: "string" }, title: { type: "string" }, body: { type: "string" } },
  run: (context, args) => runLowWrite("github_create_issue", context, args),
};

export const githubComment: ConnectorTool = {
  name: "github_comment",
  description:
    "Posts a comment on an issue or a pull request on GitHub as the person who asked, in their own name (not a review of lines of code). Only when they ask for one. `repo` is the whole owner/name and `number` the issue or pull request: the one they mean, worked out from the conversation (or the one a piece of work they asked for found); if more than one could be meant, ask which first. It is done at once, in their name, as you judge they asked: nothing is put before them to confirm first, so make it what they asked for. Afterwards give them the link; to change it they can ask (it can be edited or deleted on GitHub). The first time, they are asked to authorise. If they want this instead of one of theirs that still waits (to authorise, say), pass that request's id as `replaces`: the earlier one is then not done, also where this one cannot be. Write `body` for what they asked for, from whatever they want it made of. A mention (@name) notifies that person only if the person who asked wrote it so themselves; any other is shown and notifies no one.",
  effect: "act",
  asAsker: true,
  optional: true,
  shared: true,
  follows: true,
  parameters: { repo: { type: "string" }, number: { type: "integer" }, body: { type: "string" } },
  run: (context, args) => runLowWrite("github_comment", context, args),
};

/**
 * What became of an issue or a comment is one thing; what can be checked, or said, about it at the
 * moment is another. Whatever stops a call short (a check that cannot be made just now, something
 * that has changed since), one that is there is said to be there, and one that may be is said to
 * be not known: "nothing was created" is said only of one that certainly was not.
 */
async function act(kind: Kind, context: ToolContext, args: Record<string, unknown>): Promise<unknown> {
  const seen: { op?: () => Promise<Op | undefined> } = {};
  const result = await attempt(kind, context, args, seen);
  const failed = typeof result === "object" && result !== null && "error" in result;
  const now = failed ? await seen.op?.() : undefined;
  if (now?.stage === "posting" || now?.stage === "lost") return { error: uncertain(kind) };
  // Nothing is kept of this call here: nothing was done under it and nothing begun. Said as a
  // fact about what is kept, for whoever keeps count of what a request has had done.
  // (Only where it was looked for and is not there: a call stopped before that says nothing of what is kept.)
  if (failed && seen.op && !now) return { ...(result as Record<string, unknown>), untouched: true };
  // Done before, under this call, and stopped short now (it can no longer be told that the person may see it here,
  // say): that it was done is said, and never sent again; what it is (its title, its link) is not.
  if (failed && now?.stage === "posted") return doneUnsaid(kind, (result as { error?: unknown }).error);
  return result;
}

/** That one is there, without anything of what it is: for where whether it may be shown here cannot be told now. */
function doneUnsaid(kind: Kind, why?: unknown): Record<string, unknown> {
  // (Of a change of labels or assignees, nothing of what it came to, nor whose doing it was: only that it was asked for and is not sent again.)
  if (isEdit(kind)) return { done: true, note: `This change of ${kind} was asked for earlier and is not sent again; what it came to is not said here now${typeof why === "string" ? `, because: ${why}` : ""}.` };
  return { done: true, note: `This ${kind} was already ${kind === "issue" ? "created" : "posted"} on GitHub as the person, earlier; nothing was sent again. What it is (its title, its link) is not said here now${typeof why === "string" ? `, because: ${why}` : ""}. Tell them it was done, and that they can find it on GitHub.` };
}

/**
 * What a change of labels or assignees is said to have come to, from its record alone (RFC #257 §5): as the person only
 * what GitHub's events showed as this change's own; what is so now otherwise said as only that; what GitHub did not take,
 * or what is not known, as such. The same words however often, and from wherever, it is asked.
 */
function setReceipt(op: Op, name = op.repo): Record<string, unknown> | undefined {
  const edit = op.edit;
  if (!edit || op.number === undefined) return undefined;
  const kind = op.kind as "labels" | "assignees";
  const what = kind === "labels" ? "label" : "assignee";
  const at = { repo: name, number: op.number, on: op.target?.title ?? "", url: op.target?.url ?? "" };
  if (op.log === "refused") return { error: why(kind, op.why ?? op.ended ?? "") ?? `the ${kind} were not changed; ${NONE[kind]}` };
  if (op.log === "presumed_unwritten") return { error: `it was sent and never answered, and long after, none of it is so: it is taken as not done. They can ask again` };
  if (op.log === "planned") return undefined;
  const skipped = (edit.skipped ?? []).map((each) => `${each.target} (${each.why === "already" ? "already so" : each.why === "not_assignable" ? "cannot be assigned there" : each.why})`);
  if (edit.nothing) return { done: true, changed: [], ...at, note: `Nothing was sent: ${skipped.join(", ") || "it was already so"}.` };
  if (op.log === "maybe_sent" || op.log === "unconfirmed") return { done: false, pending: true, ...at, note: "It was sent; what GitHub made of it is not settled yet (its answer, or its record of who did it). Say that it is not known yet, not that it is done; asked again (the same request), what it came to is said. Nobody is told by themselves." };
  // (Never settled name by name, as GitHub could not be read: each not known.)
  const states: [string, MemberState][] = Object.keys(edit.attributed ?? {}).length > 0 ? Object.entries(edit.attributed!) : (edit.targets ?? []).map((target) => [target, { as: "unknown" }]);
  const by = (as: MemberState["as"]) => states.filter(([, each]) => each.as === as).map(([target]) => target);
  const ours = by("ours");
  const acted = by("account_acted");
  const soNow = by("so_now");
  const notThere = by("not_there");
  const unknown = by("unknown");
  const verbed = edit.verb === "add" ? "added" : "removed";
  const plural = (list: string[]) => `${what}${list.length === 1 ? "" : "s"}`;
  const undo = ours.length > 0 && !op.undone && op.target?.url && edit.handle ? { undo: { tool: "github_undo", url: `${op.target.url}#change-${edit.handle}` } } : {};
  return {
    done: ours.length + acted.length + soNow.length > 0,
    ...(ours.length ? { [verbed]: ours } : {}),
    ...(acted.length ? { account_acted: acted } : {}),
    ...(soNow.length ? { so_now: soNow } : {}),
    ...(notThere.length ? { not_done: notThere } : {}),
    ...(unknown.length ? { unknown } : {}),
    ...at,
    ...undo,
    note: [
      ours.length ? `${verbed[0]!.toUpperCase()}${verbed.slice(1)} as the person, in their name: ${ours.join(", ")} (${plural(ours)}). GitHub's record links this to this request (its own event, through this service, while the request was in flight); GitHub gives no proof beyond that.` : "",
      acted.length ? `${edit.verb === "add" ? "Added" : "Removed"} by the person's account while this request was in flight, but GitHub does not say it was through this request: ${acted.join(", ")}. Say it is so now; it is not offered to be taken back from here (to reverse it, they ask for that as a new change, from how it is now).` : "",
      soNow.length ? `${edit.verb === "add" ? "There" : "Gone"} now, but that this request did it could not be confirmed: ${soNow.join(", ")}. Say only that it is so now.` : "",
      notThere.length ? `Not done (GitHub did not take ${notThere.length === 1 ? "it" : "them"}): ${notThere.join(", ")}.` : "",
      unknown.length ? `Not known whether done (GitHub could not be read to find out): ${unknown.join(", ")}. They can look at the issue.` : "",
      skipped.length ? `Not sent: ${skipped.join(", ")}.` : "",
      ours.length && !op.undone ? "If they want it taken back: github_undo with the url in `undo` (only what is still as this left it is put back; someone changing the same name in the very moment it is put back cannot be ruled out)." : "",
    ].filter(Boolean).join(" "),
  };
}

/** What is said of one that is there. */
function receipt(op: Op, name = op.repo): Record<string, unknown> | undefined {
  if (op.kind === "labels" || op.kind === "assignees") return setReceipt(op, name);
  if (op.kind === "comment") {
    if (!op.comment || op.number === undefined) return undefined;
    return { posted: true, repo: name, number: op.number, on: op.target?.title ?? "", url: op.comment.url, note: "The comment was posted as the person, in their name. Give them the link, and say what it is on. If they want it taken back, it can be deleted (github_undo, with this link)." };
  }
  if (!op.issue) return undefined;
  return { created: true, repo: name, number: op.issue.number, url: op.issue.url, note: "The issue was created as the person, in their name. Give them the link. If they want it taken back, it can be closed (github_undo, with this link)." };
}

/** Why what was counted of some work's searches of issues does not show that it looked through them all; nothing where it does. */
function unsearched(reads: unknown, repo: string): string | undefined {
  const search = (reads as { search?: { each?: Record<string, { pages?: unknown; last?: unknown; incomplete?: unknown; repo?: unknown }>; others?: unknown } } | undefined)?.search;
  // Only searches of that very repository show anything of it: work on several may have searched another. (One that does
  // not say which was made by work on one repository, before it was said: of that one.)
  const each = Object.values(search?.each ?? {}).filter((one) => one.repo === undefined || one.repo === repo);
  // A search that was refused, or failed, or was never answered is in no page that was read: it
  // is in the count of how the searches were answered. One such, and it was not all looked
  // through, whatever GitHub's reason (it answers 422 for what may not be seen, too). Only a
  // query the proxy itself turned away as not a query, before asking GitHub anything, was no
  // search: what it was put right into is what counts.
  // (Of that repository, or of none said: one said to be of another says nothing of this one.)
  const failed = Object.entries((search as { by_status?: Record<string, unknown> } | undefined)?.by_status ?? {}).reduce((sum, [status, count]) => sum + (!/^2/.test(status) && status !== "rejected" ? Number(count) || 0 : 0), 0);
  const of = Object.entries((search as { failed_of?: Record<string, unknown> } | undefined)?.failed_of ?? {});
  const elsewhere = of.reduce((sum, [where, count]) => sum + (where !== repo ? Number(count) || 0 : 0), 0);
  if (failed - elsewhere > 0) return "made a search that was refused or failed";
  if (!search || each.length === 0) return "made no search of the repository's issues that was read";
  if (search.others || (search as { others_of?: Record<string, unknown> }).others_of?.[repo]) return "made more searches than were told apart";
  if (each.some((one) => one.incomplete === true)) return "made a search that was not complete";
  // More found than GitHub gives of one search: its pages are not all there is. To be asked more narrowly.
  if (each.some((one) => (one as { cut?: unknown }).cut === true)) return "made a search that found more than GitHub gives of one search (it has to be made narrower to be read through)";
  if (each.some((one) => (one as { unsure?: unknown }).unsure === true)) return "made a search with more pages than could be kept track of";
  if (each.some((one) => one.last !== true)) return "made a search that was not read to its last page";
  // From the first page on, with none left out.
  const whole = (pages: unknown) => Array.isArray(pages) && pages.length > 0 && pages.length === Math.max(...(pages as number[])) && new Set(pages as number[]).size === pages.length && (pages as number[]).every((page) => Number.isInteger(page) && page >= 1);
  if (each.some((one) => !whole(one.pages))) return "made a search of which not every page was read";
  return undefined;
}

/** One thing read of a repository (see github-read.ts). */
export type ReadAsked = { what: "search"; query: string } | { what: "issue"; number: number } | { what: "file"; path: string; ref?: string } | { what: "reviewers"; number: number } | { what: "ci"; number: number } | { what: "api"; path: string };
export const READ_COMMENTS = 30;

/** The GET paths of GitHub's API one such reading is made with: of that repository, and nothing else. */
/**
 * Whether a search names a kind of thing (issue or pull request), either way, its value quoted or not: as a term of
 * its own, the qualifier at the term's start. Text in quotes is part of the term it is in, so words being looked
 * for (or a label's name) that read like one do not count.
 */
function namesKind(query: string): boolean {
  const terms = query.match(/(?:[^\s()"]+|"(?:\\.|[^"\\])*")+/g) ?? [];
  return terms.some((term) => /^-?(?:is|type):"?(?:issue|issues|pr|pull-request|pullrequest)\b/i.test(term));
}

export function readPaths(repo: string, asked: ReadAsked, as: { person?: boolean } = {}): string[] {
  // (Held to that repository whatever the query names, as the sandbox's searches are; one that is not a query then is asked as a plain search of it.)
  if (asked.what === "search") {
    const query = searchOf(asked.query, repo) ?? `repo:${repo}`;
    // Asked with a person's token of a GitHub App, a search has to say whether it is of issues or of pull requests
    // (GitHub turns one that does not down with 422). One that says nothing of kinds is asked as two, the whole of it
    // each time, one held to issues and one to pull requests. One that names a kind anywhere (outside quotes) is
    // asked once, as it is: GitHub takes two kinds named together as either, so adding one would change what it means.
    const kinds = as.person && !namesKind(asked.query) ? [`is:issue ${query}`, `is:pull-request ${query}`] : [query];
    return kinds.map((q) => `/search/issues?${new URLSearchParams({ q, advanced_search: "true", per_page: "20" })}`);
  }
  // (Any read of that repository, as `github_api` asks it: its path was checked to be a read of this repository, RFC #257.)
  if (asked.what === "api") return [asked.path];
  if (asked.what === "issue") return [`/repos/${repo}/issues/${asked.number}`, `/repos/${repo}/issues/${asked.number}/comments?per_page=${READ_COMMENTS}`];
  // (Read step by step, each after the one before: see reviewerFacts.)
  if (asked.what === "reviewers" || asked.what === "ci") return [];
  return [`/repos/${repo}/contents/${asked.path.split("/").map(encodeURIComponent).join("/")}${asked.ref ? `?${new URLSearchParams({ ref: asked.ref })}` : ""}`];
}

import { reposIn } from "./repos-in";
export { reposIn };

async function attempt(kind: Kind, context: ToolContext, args: Record<string, unknown>, seen: { op?: () => Promise<Op | undefined> }): Promise<unknown> {
  const { env, origin, scope } = context;
  const none = NONE[kind];
  if (scope.kind !== "user" && scope.kind !== "chat") return { error: "this can only be done for one person, where they talk to the agent" };
  const redirect = redirectUri(env);
  if (!redirect || !setUp(env)) return { error: "acting on GitHub as a person is not set up on this deployment" };
  const app = await registry(env).feishuApp(origin.app_id ?? "");
  if (!app || app.tenant !== scope.tenant || !origin.tenant_key) return { error: "acting on GitHub as a person is not set up for this conversation" };
  const who: Who = { tenant: scope.tenant, chat_app_id: app.app_id, tenant_key: origin.tenant_key, open_id: context.person };
  const name = await grantName(who);
  const grant = env.GITHUB_GRANTS.getByName(name);

  // What is to be created: as it was kept, for a request carried on; as asked, for a new one.
  const kept = await grant.op(context.callId);
  seen.op = () => grant.op(context.callId);
  if (context.resuming && !kept) return changed(kind);
  // This very call has had its end, and nothing is kept of it here any more: not done again.
  if (!kept && context.after?.done) return { done: true, note: `This was done before, for this same request, and what was kept here of how it ended is gone. Nothing was sent again. Tell the person it was done, and that the ${kind} can be looked for on GitHub.` };
  // (A call's number is one kind of thing's: what was kept under it as the other is not this.)
  if (kept && (kept.kind ?? "issue") !== kind) return changed(kind);
  const repo = kept?.repo ?? String(args.repo ?? "").trim().replace(/^https:\/\/github\.com\//i, "").replace(/\/+$/, "").toLowerCase();
  let fresh: (Pick<Op, "title" | "body"> & Pick<Op, "kind" | "number" | "target" | "edit">) | undefined;
  if (!kept) {
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return { error: "name the repository as owner/name" };
    const title = kind === "issue" ? String(args.title ?? "").trim() : "";
    const written = String(args.body ?? "").trim();
    const number = Number(args.number);
    if (kind === "issue" && (!title || title.length > MAX_TITLE)) return { error: `give the issue a title of at most ${MAX_TITLE} characters` };
    if (kind !== "issue" && (!Number.isSafeInteger(number) || number < 1)) return { error: "say which issue or pull request, by its number" };
    if (isEdit(kind)) {
      const edit = editOf(kind, args);
      if (typeof edit === "string") return { error: `${edit}; ${none}` };
      fresh = { title: "", body: "", kind, number, edit };
    }
    if (kind === "comment" && !written) return { error: "a comment has to say something; nothing was posted" };
    if (written.length > MAX_BODY) return { error: `the body is too long: at most ${MAX_BODY} characters` };
    const own = [...context.said, ...context.recent];
    if (fresh) {
      // (Names of labels and accounts: no words of anyone's to keep inert. Where the person named the repository whole, the request rests on that message too.)
      const at = own.findIndex((each) => reposIn(each.text).includes(repo));
      if (at >= 0) {
        if (at < context.said.length) context.relied?.("said", at);
        else context.relied?.("recent", at - context.said.length);
      }
    } else {
    // The messages this request comes to rest on, beside the ones it was made in.
    const rests = new Set<number>();
    const relied = (index: number) => {
      rests.add(index);
      if (index < context.said.length) context.relied?.("said", index);
      else context.relied?.("recent", index - context.said.length);
    };
    // Where they have named the repository whole themselves, the request rests on that message too.
    const named = own.findIndex((each) => reposIn(each.text).includes(repo));
    if (context.after) {
      // After a piece of work: in the repository that work was given to look into, and no other
      // the person has spoken of.
      const on = String(context.after.on ?? "").trim().replace(/^https:\/\/github\.com\//i, "").replace(/(\.git|\/)+$/i, "").toLowerCase();
      if (on !== repo) return { error: `the work this follows was not done on that repository${on ? ` (it was done on ${on})` : ""}; ${none}` };
      // An issue only if the work found none (as it was named to follow): only where its looking
      // shows that. By what was counted where the work's requests went out, search by search,
      // not by what the worker says: there was a search; every one was complete and read from
      // its first page to its last. Anything short of that is "could not find out".
      if (kind === "issue" && context.after.only_if === "if_none_found") {
        const short = unsearched((context.after.seen as { github_reads?: unknown } | undefined)?.github_reads, repo);
        if (short) return { error: `the work ${short}, so it has not shown that there is no such issue; nothing was created. Tell the person what it did find and that it could not be found out whether there is one already; they can ask again` };
      }
    }
    if (named >= 0) relied(named);
    // In their name, a mention notifies someone only where they typed it so themselves: in what
    // they asked this time, or in an earlier message of theirs that this rests on. Which names
    // those are is what the chat connector noted of each message as it arrived, while it still
    // had its lines and its parts (not code, not a quotation, not a person of the chat they
    // mentioned there); a message it noted nothing of gives none.
    const theirs = new Set(own.filter((_, index) => index < context.said.length || rests.has(index)).flatMap((each) => (Array.isArray(each.data.handles) ? each.data.handles.map((name) => String(name).toLowerCase()) : [])));
    const body = inert(written, theirs);
    if (body.length > MAX_BODY) return { error: `the body is too long: at most ${MAX_BODY} characters` };
    fresh = kind === "comment" ? { title: "", body, kind, number } : { title, body, kind: undefined, number: undefined };
    }
  }
  // Where several people talk: only in a chat the chat service says, now, is the organisation's own. Asked on every call.
  if (scope.kind === "chat") {
    let is: ReturnType<typeof chatIs> = "unknown";
    try {
      is = chatIs(await chatFactsFor(env, app.app_id, scope.id), who.tenant_key);
    } catch {
      // Not known.
    }
    if (is !== "internal") return { error: `${is === "external" ? "this chat includes people from outside the organisation" : "it could not be confirmed that this chat is the organisation's own"}, so nothing is done on GitHub in a person's name from here; ${none}. They can ask in a direct chat` };
    // And they are still in it: what is done in their name from here may be made of what only those here could see.
    // (Asked on every call, also for one carried on or following some work.)
    const there = await personInChat(env, app.app_id, scope.id, who.open_id).catch(() => "unknown" as const);
    if (there === "unknown") return { error: `it could not be found out just now whether the person is still in this chat; ${none}. They can ask again in a little while` };
    if (!there) return { error: `the person is no longer in this chat, so nothing is done here in their name; ${none}` };
  }
  const standing = await grant.standing();
  if (context.resuming && standing.generation !== context.resuming.generation) return changed(kind);
  // Last, with nothing waited for between this and the sending but the sending's own checks:
  // The repository is one of this tenant's, now: also for a request carried on.
  const repository = await repositoryOf(env, scope.tenant, repo);
  if (repository === "unknown") return { error: `it could not be confirmed with GitHub that this repository is one this organisation has connected; ${none}. The person can ask again later` };
  if (repository === "not_connected" || (kept && kept.repo_id !== repository.id)) return { error: `that repository is not one this organisation has connected here (the GitHub App is not installed for it), so nothing is done there; ${none}` };
  if (context.pin?.(repo, repository.id) === "mismatch") return { error: `that name now means a different repository than it did earlier in this request; ${none}. Ask the person which repository they mean` };
  // The identity rule (§4.2): in the person's name only while every message this rests on is theirs and still stands.
  // (Not for one already at its end under this call: saying what became of it sends nothing.)
  const ended = kept !== undefined && (kept.stage === "posted" || kept.stage === "failed" || (kept.log !== undefined && kept.log !== "planned"));
  if (context.unsteered && !ended) {
    const own = await context.unsteered(true);
    if (own !== "later") void shadow(() => {
      const key = kind === "issue" ? "github_create_issue" : kind === "comment" ? "github_comment" : kind + "." + (kept?.edit ?? fresh?.edit)?.verb;
      observeOrdinary(key, context.callId, own === true ? "personalOAuth" : undefined, own === true, own === true ? "allow" : "refuse");
    });
    if (own === "no basis") return { error: `this request was kept from before what it rests on was kept with it, so it is not gone on with in the person's name; ${none}. They can ask again` };
    if (own === "later") return notYet(context, none);
    if (!own) return { error: `the message this request rests on was taken back or changed since; ${none} in their name. If they still want it, they can ask again` };
  }

  // A change of labels or assignees: through the membership executor, as a request for reviews is (RFC #257 §5).
  if (isEdit(kind)) {
    const asked = kept?.edit ?? fresh?.edit;
    const number = kept?.number ?? fresh?.number;
    if (!asked || number === undefined) return changed(kind);
    // (The identity rule again, at the last step before the change is sent: RFC #257 §4.2, §24.)
    const recheck = lastCheck(context, none);
    const answer = await grant.editMembers(context.callId, { kind, repo, repo_id: repository.id, private: repository.private, number, verb: asked.verb, items: asked.items, brain: scopeName(scope), ...(context.sessionKey ? { session: context.sessionKey } : {}), ...(context.run ? { run: context.run } : {}), ...(context.after?.until ? { until: context.after.until } : {}) }, recheck);
    if (answer.state === "receipt") {
      const said = { done: "was made, as the person", done_unattributed: "came to be so, but that it was this request's doing was not confirmed", partial: "was made in part (some of it was not done, or not known)", unchanged: "changed nothing (it was already so; nothing was sent)", not_done: "was not made", not_known: "may or may not have been made (it was never known)", abandoned: "was never sent (it ran out of time)" }[answer.outcome];
      return { done: answer.outcome === "done" || answer.outcome === "done_unattributed", note: `A change of ${kind} asked for under this request ${said}; it is no longer kept in detail, so what it was of is not said. Nothing was sent again.` };
    }
    if (answer.state === "kept") {
      // What it is of (its title, its link, the names) only under the authorisation it was made under, to someone who can see it now; otherwise only how it stands.
      const now = await grant.standing().catch(() => undefined);
      const seeing = now?.authorised === true && answer.op.generation === now.generation ? await grant.sees(answer.op.repo, answer.op.repo_id).catch(() => "unreachable" as const) : undefined;
      if (typeof seeing === "object") return setReceipt(answer.op, repository.name) ?? { error: `the ${kind} were not changed; ${none}` };
      const ended = answer.op.log === "refused" || answer.op.log === "presumed_unwritten" ? "not done" : answer.op.log === "maybe_sent" || answer.op.log === "unconfirmed" ? "not settled yet" : "settled";
      return { done: ended === "settled", note: `A change of ${kind} was asked for under this request (${ended}); what it is of is not said here now, because it could not be told just now that the person may still see it here. Nothing was sent again.` };
    }
    if (answer.state === "held") return { held: true, error: `the person has said something that has not been taken up yet, so this is put off until it has been; ${none} so far. It comes round again by itself after that: do not do it another way` };
    if (answer.state === "busy") return { error: why(kind, "busy") };
    if (answer.state === "full") return { error: `too many changes are still being kept track of for this person; ${none}. Try again later` };
    if (answer.state === "none") return changed(kind);
    if (answer.state === "later") return { error: `GitHub could not be asked just now; ${none}. They can ask again in a little while` };
    if (answer.state === "not_yet") return notYet(context, none);
    const op = await grant.op(context.callId);
    const until = op?.deadline ?? Date.now() + LIMIT_MS;
    if (Date.now() >= until) return { error: why(kind, "late") };
    const invitation = await grant.invite(who, redirect, standing.generation, { brain: scopeName(scope), call: context.callId, text: context.said.map((each) => each.text.trim()).filter(Boolean).join(" ") || `${repo}#${number}`, where: scope.kind === "chat" ? "chat" : "private" });
    if (invitation === "superseded") return { error: `the person's GitHub authorisation changed just now; ${none}. They can ask again` };
    if (invitation === "full") return { error: `too many authorisations were begun and not finished in the last hour; ${none}. They can ask again later` };
    return { waiting: { on: "authorisation", subject: name, condition: `github|auth|${name}|${invitation.nonce}`, generation: invitation.generation, until: Math.min(invitation.expires_at, until), interaction: `github.${name}.${invitation.nonce}`, privately: true as const, request: { repo, number } } };
  }
  // Done in their name once they have asked for it: the model's judgement of what they asked is trusted, and nothing
  // is put before them on a card first (the user's decision, RFC #170). What it is checked against is checked when it is sent.
  const begin = () => grant.begin(who, context.callId, { repo, repo_id: repository.id, private: repository.private, ...fresh! }, scopeName(scope), context.after?.until, { run: context.run, session: context.sessionKey });
  let begun = kept ?? (await begin());
  // The same, asked for in an earlier turn and not sent: that one only while the request it was asked under still
  // waits. One whose request was called off, ended or ran out is over (never sent after this), and this is its own.
  if (typeof begun === "object" && "same" in begun && context.stillWaits) {
    const earlier = await grant.op(begun.same);
    if (earlier?.stage === "asked" && earlier.run !== context.run && !context.stillWaits(begun.same)) {
      await grant.withdraw(begun.same);
      begun = await begin();
    }
  }
  // What was done before is said of as it is (its title, its link) only under the authorisation that stands and to
  // someone who can see it now; otherwise only that it was done. Every receipt kept from before goes through this.
  const disclosed = async (earlier: Op, note?: string) => {
    const seeing = standing.authorised === true && earlier.generation === standing.generation ? await grant.sees(earlier.repo, earlier.repo_id).catch(() => "unreachable" as const) : undefined;
    const made = typeof seeing === "object" ? receipt(earlier, repository.name) : undefined;
    if (!made) return doneUnsaid(kind, "it could not be told just now that the person may still see it here");
    return note ? { ...made, note: `${note} ${made.note}` } : made;
  };
  if (begun === "full") return { error: `too many issues and comments were asked for and are still being kept track of for this person; ${none}. Try again later` };
  // Exactly this was asked for already (in this run, or earlier in this conversation and not done yet): that one, and
  // nothing new is begun. It is sent, where it is not yet and may be now, under its own call; what it is is said only
  // as anything is, under the authorisation that stands and to someone who can see it now.
  if ("same" in begun) {
    let earlier = await grant.op(begun.same);
    // Asked for in an earlier turn, and its request still waits (to be carried on once they have authorised, or being
    // carried on): that request sends it, under its own call. Nothing is sent from here, and it is left as it is.
    if (earlier?.stage === "asked" && earlier.run !== context.run) return { error: `exactly this ${kind} was already asked for and is being seen to under that request: it is done once the person has authorised on GitHub (or just after, if they have); nothing new was started` };
    if (earlier?.stage === "asked" && standing.authorised !== true) return { error: `exactly this ${kind} was already asked for and waits for the person to authorise on GitHub, by the link they were sent; nothing new was started. It is done once they have` };
    if (earlier && (earlier.stage === "asked" || earlier.stage === "lost") && standing.authorised === true) {
      const sent = await grant.post(begun.same, lastCheck(context, none));
      if (typeof sent === "object") earlier = sent;
    }
    if (earlier?.stage !== "posted") return { error: `exactly this ${kind} was already asked for; nothing new was started. ${earlier?.stage === "failed" ? `It was not done: ${why(kind, earlier.why ?? "") ?? NONE[kind]}` : "Whether it was done is not known yet"}` };
    return disclosed(earlier, "Exactly this was already asked for and done once; nothing more was sent.");
  }
  const op = begun;
  // Done already under this very call (made again: a request carried on, say): said of as above, never sent again.
  if (op.stage === "posted") return disclosed(op);
  if (op.generation !== standing.generation) return changed(kind);
  // (One left as not known is looked for again, where there is a token to look with.)
  const done = op.stage === "failed" ? op : standing.authorised === "later" ? "later" : standing.authorised || op.stage === "lost" ? await grant.post(context.callId, lastCheck(context, none)) : "unauthorised";
  // Not confirmable just now that the request stands: nothing claimed or sent, and kept as asked. What follows work, or
  // a request carried on: put off, to come round again by itself (it stays pending, and can still be taken back).
  // Asked now: they can ask again.
  if (done === "not_yet") return notYet(context, none);
  if (done === undefined) return changed(kind);
  // Once it was sent, or may have been, nothing that fails afterwards says that it was not created.
  if ((op.stage === "posting" || op.stage === "lost") && typeof done === "string") return { error: uncertain(kind) };
  // Put off, with nothing sent: it comes round again once what the person has said is taken up.
  if (done === "held") return { held: true, error: `the person has said something that has not been taken up yet, so this is put off until it has been; ${none} so far. It comes round again by itself after that: do not do it another way, and do not tell them it failed` };
  if (done === "later") return { error: `GitHub could not be asked just now whether the person's authorisation still stands; ${none}, and nothing about their authorisation was changed. They can ask again in a little while` };
  if (done === "unauthorised") {
    if (Date.now() >= op.deadline) return { error: why(kind, "late") };
    const about = kind !== "issue" ? `${op.repo}#${op.number}` : op.title;
    const invitation = await grant.invite(who, redirect, standing.generation, { brain: scopeName(scope), call: context.callId, text: context.said.map((each) => each.text.trim()).filter(Boolean).join(" ") || about, where: scope.kind === "chat" ? "chat" : "private", ...(kind === "comment" ? { action: `在 ${op.repo}#${op.number} 下发表评论` } : {}) });
    if (invitation === "superseded") return { error: `the person's GitHub authorisation changed just now; ${none}. They can ask again` };
    if (invitation === "full") return { error: `too many authorisations were begun and not finished in the last hour; ${none}. They can ask again later` };
    return { waiting: { on: "authorisation", subject: name, condition: `github|auth|${name}|${invitation.nonce}`, generation: invitation.generation, until: Math.min(invitation.expires_at, op.deadline), interaction: `github.${name}.${invitation.nonce}`, privately: true as const, request: kind === "comment" ? { repo: op.repo, number: op.number } : { repo: op.repo, title: op.title } } } satisfies Waiting;
  }
  if (done.stage === "lost") return { error: uncertain(kind) };
  // Said where it was asked: what was done, or why not.
  const made = done.stage === "posted" ? receipt(done, repository.name) : undefined;
  return made ?? { error: why(kind, done.why ?? "") ?? (isEdit(kind) ? `the ${kind} were not changed` : `the ${kind} was not ${kind === "issue" ? "created" : "posted"}`) };
}

/** What a change of labels or assignees asks, as it was given: or why it cannot be done as given. */
function editOf(kind: "labels" | "assignees", args: Record<string, unknown>): Edit | string {
  const verb = args.verb;
  if (verb !== "add" && verb !== "remove") return "say whether to add or to remove";
  // (One name once, as GitHub matches names, the first spelling kept: "Bug" and "bug" are one label, "Alice" and "@alice" one account.)
  const seen = new Set<string>();
  const items = Array.isArray(args.items) ? args.items.map((each) => String(each ?? "").trim()).filter((each) => each !== "" && !seen.has(normal(kind, each)) && (seen.add(normal(kind, each)), true)) : [];
  if (items.length === 0 || items.length > 10) return `name from 1 to 10 ${kind === "labels" ? "labels" : "accounts"}`;
  if (kind === "labels" && items.some((each) => each.length > 50)) return "a label's name is at most 50 characters";
  if (kind === "assignees" && items.some((each) => !/^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/.test(each.replace(/^@/, "")))) return "name each assignee by their GitHub login";
  // (One label is taken off with one request: GitHub's own way. Several are taken off by as many calls.)
  if (kind === "labels" && verb === "remove" && items.length !== 1) return "take labels off one at a time (one call for each)";
  return { verb, items: kind === "assignees" ? items.map((each) => each.replace(/^@/, "")) : items };
}

/**
 * A low-impact write made through the one executor (RFC #257 §5) by github_api: a comment, an issue, or a change of
 * labels or assignees, each by the same path as its own tool (once for a call, as the person, its receipt and undo).
 */
export function writeThrough(kind: Kind, context: ToolContext, args: Record<string, unknown>, publicRequest: Record<string, unknown>): Promise<unknown> {
  const key = kind === "issue" ? "github_create_issue" : kind === "comment" ? "github_comment"
    : kind === "labels" ? (args.verb === "add" ? "labels.add" : "labels.remove")
    : args.verb === "add" ? "assignees.add" : "assignees.remove";
  return runLowWrite(key, context, args, publicRequest);
}

export const githubUndo: ConnectorTool = {
  name: "github_undo",
  description:
    `Takes back an issue or a comment that was made on GitHub as the person who asked, through this, when they ask for that (\"撤回\", \"删掉刚才那条\", \"关掉那个 issue\"): an issue is closed (as not planned), a comment is deleted, a change of labels or assignees is put back (with the \`undo\` url its receipt gave, only what is still as it left it). For a draft pull request opened from their work, the latest step not yet taken back is: being marked ready (it is a draft again), a change of its title and text (put back), or its opening (it is closed); each only while it is as that step left it. \`url\` is its link, as it was given when it was made. Only something made for this same person: in this very conversation (a topic of a chat is one of its own), or anywhere where this is their own chat with the agent; and only while it is still among what is kept for them (a limited number: up to ${MAX_OPS} issues and comments asked for this person in all, the oldest finished ones cleared as room is needed). A new issue or PR close can be proposed with github_api. What GitHub has already sent (notifications, emails, webhooks) and anything someone has already read cannot be taken back: say so.`,
  effect: "act",
  asAsker: true,
  optional: true,
  shared: true,
  parameters: { url: { type: "string" } },
  run: (context, args) => runLowWrite("github_undo", context, args),
};

/**
 * Asks for reviews of a pull request in the person's name (RFC #243, docs/design/request-reviewers.zh-CN.md): only within
 * a tuple their own words bound (see ToolContext.writeTuples), once for each pull request in one request or firing, as
 * the person, with nothing put before them first; taken back with github_undo.
 */
export const githubRequestReviewers: ConnectorTool = {
  name: "github_request_reviewers",
  description:
    "Asks people (and teams) to review a pull request on GitHub, as the person who asked, in their own name, when they ask for it (\"给 aoa 的 PR 安排合适的 reviewer\", \"请甲 review #12\"). Their asking is enough: as a colleague would, find which pull requests (the open ones, or those they name) and whom, then do it and tell them, without asking first. Read each pull request first with github_read (what: reviewers): who owns and lately changed its files, who is already asked or has reviewed, and who may be asked; choose as they asked (only people they named, if any; no more than they said; never its author). `repo` owner/name, `number` the pull request, `reviewers` logins, `team_reviewers` team slugs, `condition` \"no_reviewer\" where they asked only for pull requests with no reviewer yet. Once for each pull request in what they asked: choose before you call. Done at once, in their name: say who was asked, who was not and why, and that they can take it back by saying \"撤销\" with its link (github_undo); what GitHub already notified cannot be taken back. Only where you are not sure whom or which, propose instead (propose: true, for each pull request), then send the proposal in one message (send_message with its id); they accept by replying to it.",
  effect: "act",
  asAsker: true,
  optional: true,
  shared: true,
  // Not done after a piece of work, nor carried on from one (RFC #243 §2 I8).
  follows: false,
  writes: "request_reviewers",
  parameters: { repo: { type: ["string", "null"] }, number: { type: ["integer", "null"] }, reviewers: { type: ["array", "null"], items: { type: "string" } }, team_reviewers: { type: ["array", "null"], items: { type: "string" } }, condition: { type: ["string", "null"], enum: ["none", "no_reviewer", null] }, propose: { type: ["boolean", "null"], description: "true to only propose it (nothing is asked): for when you are not sure enough to act, so that they can accept or narrow your list. Then send the proposal with send_message (proposal)." }, from_proposal: { type: ["string", "null"], description: "Where they replied to your proposal to accept it: its id, with `item` for each item they kept, every other field null (who, where and under what condition are taken from the proposal as they saw it). Never with propose." }, item: { type: ["integer", "null"], description: "With from_proposal: the item's number in the proposal's list as it was shown." } },
  run: (context, args) => runLowWrite("github_request_reviewers", context, args),
};

const NOTHING_ASKED = "nobody was asked to review";
/** How far a refusal of what their words bind reaches: not now, what it rests on gone, or the whole request. */
export function reachOf(why: string): "request" | "now" | "withdrawn" {
  return /could not be (judged|confirmed) just now/.test(why) ? "now" : /taken back or changed/.test(why) ? "withdrawn" : "request";
}

/**
 * Why a request for reviews was stopped here, by this service's own check, before anything reached GitHub: said so, with
 * the cause as it is, so that it is not told as GitHub refusing it. How far it goes is said as it is: the whole request
 * (their words do not ask for it at all), only this call (one pull request, or the people, not as they asked: what else
 * was done stands), not now (it could not be judged just now), or withdrawn (what it rested on was taken back: this call
 * and any not yet sent stop). (GitHub's own answers are said as GitHub's.)
 */
export function stoppedHere(why: string, reach: "request" | "item" | "now" | "withdrawn", delegated: boolean): string {
  const head = `Not sent to GitHub: this was stopped here, before anything reached GitHub, because ${why}. GitHub did not refuse anything: say that it was not sent and why, in plain words, never that GitHub refused or did not accept it`;
  if (reach === "withdrawn") return `${head}. What this request rested on no longer stands: this call and any not yet sent are stopped, and are not to be tried again; what was already done stands, and is said each as it came out. ${NOTHING_ASKED} by this call`;
  if (reach === "now") return `${head}. It may go through if they ask again in a little while. ${NOTHING_ASKED} by this call`;
  if (reach === "item") return `${head}. Only this call was not sent: what else was done in this request stands, and is said as it is. If you chose whom or how many, choose again within what they asked; do not ask them to allow more. ${NOTHING_ASKED} by this call`;
  const how = delegated
    ? "To have it done when the reminder fires, whoever set it sets it again, writing in their own words the action, the repository as owner/name and which pull requests (their numbers, or all open ones)"
    : "To have it done, the person asks for it, naming the repository (owner/name, or one they wrote out here lately) and any limit they want, e.g. \"给 acme/site 所有没有 reviewer 的开放 PR 安排 reviewer\"; or you propose it (propose: true) and send the proposal (send_message with its id), and they accept it by replying to that message. A 确认 that replies to no proposal of yours does nothing";
  return `${head}. This holds for the whole request: say it once, without trying the pull requests one by one. ${how}. ${NOTHING_ASKED}`;
}

async function reviewersAct(context: ToolContext, given: Record<string, unknown>): Promise<unknown> {
  const { env, scope } = context;
  if (context.after) return { error: `this is not done after a piece of work; ${NOTHING_ASKED}` };
  // A proposal they accepted (design §2 R3): what is asked is the item as it was frozen and shown, never retyped.
  let args = given;
  // The item of the proposal this call carries out, selected whole: nothing of it is looked for again among the rest.
  let chosen: WriteTuple | undefined;
  const fromProposal = typeof given.from_proposal === "string" && given.from_proposal !== "";
  if (fromProposal && given.propose === true) return { error: `a call either proposes or carries out a proposal they accepted, not both; ${NOTHING_ASKED}` };
  if (fromProposal) {
    if (!Number.isSafeInteger(given.item) || Number(given.item) < 1) return { error: `say which item of the proposal, by its number in the list; ${NOTHING_ASKED}` };
    const tuples = await context.writeTuples?.("request_reviewers");
    if (tuples === undefined) return { error: stoppedHere("this cannot be done in anyone's name here", "request", !!context.delegated) };
    if (tuples === "later") return { error: stoppedHere("it could not be confirmed just now what they asked for", "now", !!context.delegated) };
    if (!Array.isArray(tuples)) return { error: stoppedHere(tuples.why, tuples.reach ?? reachOf(tuples.why), !!context.delegated) };
    chosen = tuples.find((each) => each.exact && each.from === given.from_proposal && each.item === Number(given.item));
    if (!chosen || !chosen.people || !Array.isArray(chosen.prs)) return { error: stoppedHere("that is not an item of the proposal they accepted (or not one they kept)", "item", !!context.delegated) };
    args = { repo: chosen.repo, number: chosen.prs[0], reviewers: chosen.people.users, team_reviewers: chosen.people.teams, condition: chosen.condition };
  }
  const repo = String(args.repo ?? "").trim().replace(/^https:\/\/github\.com\//i, "").replace(/(\.git|\/)+$/i, "").toLowerCase();
  const number = Number(args.number);
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return { error: "name the repository as owner/name" };
  if (!Number.isSafeInteger(number) || number < 1) return { error: "say which pull request, by its number" };
  // (Each as given, or nothing done: a name that is not one is not dropped quietly, nor anything cut to fit.)
  const givenUsers = (Array.isArray(args.reviewers) ? args.reviewers : []).map(lower);
  if (givenUsers.some((each) => !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(each))) return { error: `a reviewer is not a GitHub login; ${NOTHING_ASKED}` };
  const users = [...new Set(givenUsers)];
  // A team by its whole name (org/team), its organisation the repository's own: one given by its slug alone is of that organisation.
  const owner = repo.split("/")[0];
  const givenTeams = (Array.isArray(args.team_reviewers) ? args.team_reviewers : []).map(lower).map((each) => (each.includes("/") ? each : `${owner}/${each}`));
  if (givenTeams.some((each) => !/^[a-z0-9][a-z0-9-]*\/[a-z0-9._-]+$/.test(each))) return { error: `a team is not one by its name (org/team); ${NOTHING_ASKED}` };
  const teams = [...new Set(givenTeams)];
  if (teams.some((each) => each.split("/")[0] !== owner)) return { error: `a team asked for review has to be of the repository's own organisation (${owner}); ${NOTHING_ASKED}` };
  if (users.length + teams.length === 0 || users.length + teams.length > MAX_TARGETS) return { error: `name between 1 and ${MAX_TARGETS} reviewers in all` };
  if (args.condition !== undefined && args.condition !== null && args.condition !== "none" && args.condition !== "no_reviewer") return { error: `the condition is "none" or "no_reviewer"; ${NOTHING_ASKED}` };
  const condition = args.condition === "no_reviewer" ? ("no_reviewer" as const) : ("none" as const);
  // A proposal (design §2 R3): nothing is asked; the item is kept with the run's proposal, for one message to carry.
  if (args.propose === true) {
    if (!context.propose) return { error: `a proposal is made only in answer to a person's own request; ${NOTHING_ASKED}` };
    // (Whether it may be proposed on at all, first: before anything of the name is looked up.)
    const outOfScope = context.proposeScope?.(repo);
    if (outOfScope) return { error: `${outOfScope}; nothing was proposed` };
    const repository = await repositoryOf(env, scope.tenant, repo);
    if (repository === "unknown") return { error: `it could not be confirmed with GitHub that this repository is one this organisation has connected; nothing was proposed` };
    if (repository === "not_connected") return { error: `that repository is not one this organisation has connected here; nothing was proposed` };
    if (context.pin?.(repo, repository.id) === "mismatch") return { error: `that name now means a different repository than it did earlier in this request; nothing was proposed. Ask the person which repository they mean` };
    const made = await context.propose({ repo: repository.name.toLowerCase(), repo_id: repository.id, number, users, teams, condition });
    if ("error" in made) return { error: `${made.error}; nothing was proposed` };
    return { proposed: true, proposal: made.id, items: made.items, ...(made.replaced ? { replaced: made.replaced, replaced_note: `This replaced what the proposal had for ${repo}#${number} (under the other condition): ${[...made.replaced.users, ...made.replaced.teams].join(", ")}. Say so if it matters to them.` } : {}), note: `Nothing was asked yet: this is a proposal of ${made.items} pull request(s). Send it in one message: send_message with proposal "${made.id}" and a sentence of your own; the system adds the numbered list to it, so do not list it yourself. They accept it by replying to that message ("确认", "好"), or narrow it ("只要第一个").` };
  }
  // Within what their request bound (design §2): the repository, the pull request, who, how many, the condition.
  const tuples = await context.writeTuples?.("request_reviewers");
  if (tuples === undefined) return { error: stoppedHere("this cannot be done in anyone's name here", "request", !!context.delegated) };
  if (tuples === "later") return { error: stoppedHere("it could not be confirmed just now what they asked for", "now", !!context.delegated) };
  if (!Array.isArray(tuples)) return { error: stoppedHere(tuples.why, tuples.reach ?? reachOf(tuples.why), !!context.delegated) };
  const tuple = chosen ?? within(tuples, { repo, number, users, teams, condition });
  if ("why" in tuple) return { error: stoppedHere(tuple.why, "item", !!context.delegated), ...(context.delegated ? { scope: "outside" } : {}) };
  // (By what a timer was given to do: why it was not done this time is said by the system, once, where it was set (§4.4).)
  const told = (why: string) => (context.delegated ? { told: why } : {});
  const here = await personHere(context, NOTHING_ASKED);
  if ("error" in here) return { ...here, ...told(/outside the organisation/.test(here.error) ? "delegationOutside" : /no longer in this chat/.test(here.error) ? "delegationGone" : "delegationUnknown") };
  const { who } = here;
  // The repository: one this organisation connected, checked with its own credentials before anything waits, its GitHub id
  // frozen with what is kept and compared again as it goes on (design §2 R5). A name that now goes to another repository
  // than the one bound (or one kept before ids were): nothing.
  // (A reminder's, kept before what it does was kept with the account it is done as: not done; set again.)
  if (context.delegated && tuple.repo_id !== undefined && tuple.basis === undefined) return { error: `this reminder was set before it kept which account of whoever set it it asks as; ${NOTHING_ASKED}. Whoever set it can set it again`, ...told("timerWritesUnbound") };
  if (context.delegated && tuple.repo_id === undefined) return { error: `this reminder was set before it kept which repository it asks in; ${NOTHING_ASKED}. Whoever set it can set it again`, ...told("timerWritesAgain") };
  const repository = await repositoryOf(env, scope.tenant, repo);
  if (repository === "unknown") return { error: `it could not be confirmed with GitHub that this repository is one this organisation has connected; ${NOTHING_ASKED}. They can ask again in a little while`, ...told("delegationUnknown") };
  if (repository === "not_connected") return { error: `that repository is not one this organisation has connected here; ${NOTHING_ASKED}` };
  if (context.pin?.(repo, repository.id) === "mismatch") return { error: `that name now means a different repository than it did earlier in this request; ${NOTHING_ASKED}. Ask the person which repository they mean` };
  // The identity rule (§4.2): in the person's name only while every message this rests on is theirs and still stands.
  if (context.unsteered) {
    const own = await context.unsteered(true);
    if (own === "no basis") return { error: `this request was kept from before what it rests on was kept with it, so it is not gone on with in the person's name; ${NOTHING_ASKED}. They can ask again` };
    if (own === "later") return context.delegated ? { error: UNCONFIRMED(NOTHING_ASKED) } : notYet(context, NOTHING_ASKED);
    if (!own) return { error: `the message this request rests on was taken back or changed since; ${NOTHING_ASKED} in their name. If they still want it, they can ask again` };
  }
  const frozen = context.resuming ? (Number.isSafeInteger(args.repo_id) ? Number(args.repo_id) : undefined) : tuple.repo_id;
  if (context.resuming && frozen === undefined) return { error: `which repository this was to be done in was not kept with it; ${NOTHING_ASKED}. They can ask again` };
  if (frozen !== undefined && frozen !== repository.id) return { error: `the repository going by ${repo} is no longer the one this was asked for; ${NOTHING_ASKED}`, ...told("repoReplaced") };
  const name = await grantName(who);
  const grant = env.GITHUB_GRANTS.getByName(name);
  const standing = await grant.standing().catch(() => undefined);
  if (!standing || standing.authorised === "later") return { error: `GitHub could not be asked just now whether the person's authorisation still stands; ${NOTHING_ASKED}`, ...told("delegationUnknown") };
  if (context.resuming && standing.generation !== context.resuming.generation) return { error: `the person's GitHub authorisation changed while this was under way; ${NOTHING_ASKED}. They can ask again` };
  if (standing.authorised === false) {
    // From a reminder nobody is asked to authorise (#229): it lapsed, said once.
    if (context.delegated) return { error: `the GitHub authorisation of whoever set this reminder has lapsed; ${NOTHING_ASKED}`, lapsed: "authorisation" };
    const redirect = redirectUri(env);
    if (!redirect) return { error: "acting on GitHub as a person is not set up on this deployment" };
    const invitation = await grant.invite(who, redirect, standing.generation, { brain: scopeName(scope), call: context.callId, text: context.said.map((each) => each.text.trim()).filter(Boolean).join(" ") || `${repo}#${number}`, where: scope.kind === "chat" ? "chat" : "private", action: `在 ${repo}#${number} 请求 review` });
    if (invitation === "superseded") return { error: `the person's GitHub authorisation changed just now; ${NOTHING_ASKED}. They can ask again` };
    if (invitation === "full") return { error: `too many authorisations were begun and not finished in the last hour; ${NOTHING_ASKED}. They can ask again later` };
    // (What is called again once they have authorised: the whole of it, as checked here; checked again then.)
    return { waiting: { on: "authorisation", subject: name, condition: `github|auth|${name}|${invitation.nonce}`, generation: invitation.generation, until: invitation.expires_at, interaction: `github.${name}.${invitation.nonce}`, privately: true as const, request: { repo, number, reviewers: users, team_reviewers: teams, condition, repo_id: repository.id } } } satisfies Waiting;
  }
  // Asked again just before it is sent (§2 I3a): the reminder still standing to do this; the place, and the person still there.
  // (Why not, said apart: what it rests on gone, the person gone, the chat no longer the organisation's own.)
  let why: "withdrawn" | "gone" | "outside" | undefined;
  const recheck = async (): Promise<"yes" | "no" | "later"> => {
    if (context.writesStand && !context.writesStand(tuple)) return (why = "withdrawn"), "no";
    // (The identity rule again, at the last step before the request is sent: RFC #257 §4.2, §24.)
    if (context.unsteered) {
      const own = await context.unsteered(true).catch(() => "later" as const);
      if (own === "later") return "later";
      if (own !== true) return (why = "withdrawn"), "no";
    }
    const again = await personHere(context, NOTHING_ASKED).catch(() => ({ error: "later" }));
    if (!("error" in again)) return "yes";
    if (/just now|could not be confirmed/.test(again.error) || again.error === "later") return "later";
    why = /outside the organisation/.test(again.error) ? "outside" : "gone";
    return "no";
  };
  const answer = (await grant.requestReviewers(context.callId, context.batch ?? context.callId, { repo, repo_id: repository.id, number, users, teams: teams.map((each) => each.split("/")[1]!), condition, brain: scopeName(scope), ...(context.sessionKey ? { session: context.sessionKey } : {}), ...(context.place ? { place: context.place } : {}), ...(context.delegated ? { timer: context.delegated.timer } : {}), ...(context.delegated && tuple.basis ? { account: tuple.basis.account } : {}) }, recheck)) as ReviewersAnswer;
  const said = reviewersSaid(answer, repository.name, number);
  // (GitHub no longer taking the authorisation of whoever set the reminder: the lapse it is, said as one.)
  if (context.delegated && (answer.state === "changed" || answer.state === "unauthorised") && (await grant.standing().catch(() => undefined))?.authorised === false) return { ...said, lapsed: "authorisation" };
  if (answer.state === "no_access") return { ...said, ...told("timerNoAccess") };
  if (answer.state === "not_yet" && !context.delegated) return notYet(context, NOTHING_ASKED);
  if (answer.state === "later" || answer.state === "not_yet" || answer.state === "busy") return { ...said, ...told("delegationUnknown") };
  // (A reminder called off, or what it rests on taken back: nothing more is said; the person or the chat changed: that.)
  if (answer.state === "withdrawn") return why === "gone" ? { ...said, ...told("delegationGone") } : why === "outside" ? { ...said, ...told("delegationOutside") } : said;
  return said;
}

/** What a request for reviews is said to have come to, for the model to tell the person. */
function reviewersSaid(answer: ReviewersAnswer, repo: string, number: number): Record<string, unknown> {
  const url = `https://github.com/${repo}/pull/${number}`;
  const name = (each: string) => (each.startsWith("team:") ? `@${each.slice(5)} (team)` : `@${each}`);
  const whyOf: Record<string, string> = { author: "is its author", already: "was already asked", not_collaborator: "cannot be asked there (not a collaborator)", before: "was already asked", someone_else: "was asked by someone else just then", not_listed: "was asked for, and is no longer listed on it (whether GitHub put its members in its place is not known)", not_there: "GitHub did not add them" };
  switch (answer.state) {
    case "done": {
      if (answer.nothing === "condition") return { done: true, asked: [], url, note: `${url} already has a reviewer, and they asked only for pull requests with none: nobody was asked.` };
      const parts = [
        answer.ours.length > 0 ? `Asked to review, in their name: ${answer.ours.map(name).join(", ")}.` : answer.unknown.length > 0 || answer.others.some((each) => each.why === "not_listed") ? "无法确认这次新请求了谁 (who this newly asked could not be confirmed)." : "Nobody was newly asked to review by this.",
        ...[...answer.skipped, ...answer.others].map((each) => `${name(each.target)} ${whyOf[each.why] ?? each.why}.`),
        ...(answer.unknown.length > 0 ? [`Whether this asked ${answer.unknown.map(name).join(", ")} could not be told apart from what else happened then: they are not said to be asked by this, and are never taken back by it.`] : []),
        ...(answer.ours.length > 0 ? [`To take it back they can say \"撤销\" with ${url}. What GitHub already notified cannot be taken back.`] : []),
      ];
      return { done: true, asked: answer.ours, url, reviewers_done: answer.ours.length > 0 ? answer.ours : undefined, note: parts.join(" ") };
    }
    case "pending":
      return { done: true, pending: true, url, note: `GitHub took the request for reviews of ${url}; who it added is not told apart yet. Say it was asked, and that the reviewers show on the pull request.` };
    case "refused":
      return { error: `GitHub itself answered that it did not take it${answer.detail ? ` (${answer.detail})` : ""}: the request reached GitHub and GitHub refused it; ${NOTHING_ASKED}. It is not tried again by itself` };
    case "batch":
      return { error: `reviews of this pull request were already asked for once in this request; ${NOTHING_ASKED} again` };
    case "full":
      return { error: `too many requests for reviews are being kept track of for this person; ${NOTHING_ASKED}. Try again later` };
    case "busy":
    case "later":
      return { error: `this could not be gone on with just now; ${NOTHING_ASKED} yet. They can ask again in a little while` };
    case "not_yet":
      return { error: UNCONFIRMED(NOTHING_ASKED) };
    case "unknown":
    case "uncertain":
      return { error: `it could not be confirmed whether reviews were asked for; nothing more was sent, so that it is not asked twice. They can look at ${url}` };
    case "closed":
    case "merged":
      return { error: `that pull request is ${answer.state}; ${NOTHING_ASKED}` };
    case "no_pull":
      return { error: `there is no pull request ${number} in that repository the person can see; ${NOTHING_ASKED}` };
    case "no_access":
      return { error: `the person may not ask for reviews in that repository; ${NOTHING_ASKED}` };
    case "withdrawn":
      return { error: `what this was to be done by no longer stands (a message it rests on was taken back or changed since, or the person or the chat changed); ${NOTHING_ASKED}` };
    case "changed":
    case "unauthorised":
      return { error: `the person's GitHub authorisation changed; ${NOTHING_ASKED}. They can ask again` };
    default:
      return { error: `${NOTHING_ASKED}` };
  }
}

const NOT_RECALLED = "What GitHub already sent about it (notifications, emails, webhooks) and anything someone has already read cannot be taken back: tell them so.";

/**
 * Whose grant a step in a person's name is taken from, where they ask for it: theirs, through this chat app of this
 * organisation; where several people talk, only in a chat of the organisation's own with them still in it, asked now.
 * An error (with what was not done) otherwise.
 */
export async function personHere(context: ToolContext, nothing: string): Promise<{ who: Who } | { error: string }> {
  const { env, origin, scope } = context;
  if (scope.kind !== "user" && scope.kind !== "chat") return { error: "this can only be done for one person, where they talk to the agent" };
  if (!setUp(env)) return { error: "acting on GitHub as a person is not set up on this deployment" };
  const app = await registry(env).feishuApp(origin.app_id ?? "");
  if (!app || app.tenant !== scope.tenant || !origin.tenant_key) return { error: "acting on GitHub as a person is not set up for this conversation" };
  const who: Who = { tenant: scope.tenant, chat_app_id: app.app_id, tenant_key: origin.tenant_key, open_id: context.person };
  // Where several people talk: a chat of the organisation's own, with them still in it. Asked now.
  if (scope.kind === "chat") {
    let is: ReturnType<typeof chatIs> = "unknown";
    try {
      is = chatIs(await chatFactsFor(env, app.app_id, scope.id), who.tenant_key);
    } catch {
      // Not known.
    }
    if (is !== "internal") return { error: `${is === "external" ? "this chat includes people from outside the organisation" : "it could not be confirmed that this chat is the organisation's own"}, so nothing is done on GitHub in a person's name from here; ${nothing}` };
    const there = await personInChat(env, app.app_id, scope.id, who.open_id).catch(() => "unknown" as const);
    if (there === "unknown") return { error: `it could not be found out just now whether the person is still in this chat; ${nothing}. They can ask again in a little while` };
    if (!there) return { error: `the person is no longer in this chat, so nothing is done here in their name; ${nothing}` };
  }
  return { who };
}

async function undoAct(context: ToolContext, args: Record<string, unknown>): Promise<unknown> {
  const { env, scope } = context;
  const url = String(args.url ?? "").trim();
  if (!/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(issues|pull)\/\d+(#issuecomment-\d+|#change-[0-9a-f]{12})?$/.test(url)) return { error: "give the link of the issue, comment or pull request, as it was given when it was made" };
  const here = await personHere(context, "nothing was taken back");
  if ("error" in here) return here;
  const { who } = here;
  const grant = env.GITHUB_GRANTS.getByName(await grantName(who));
  // Asked again just before anything is taken back: the request still stands (§4.3), the place, and the person still there (§2 I3b).
  const recheck = lastCheck(context, "nothing was taken back");
  const { state, op, why, detail, check, kind, removed, kept, verb, steps, stopped: stoppedCode } = await grant.undo(url, scopeName(scope), context.sessionKey ?? "", scope.kind === "user", context.callId, recheck);
  // A change of labels or assignees (RFC #257 §5): only what GitHub's events showed as its own, and still as it left it.
  if (kind === "labels" || kind === "assignees" || /#change-[0-9a-f]{12}$/.test(url)) {
    if (steps) return { url, ...undoReply(steps, { verb, already: state === "already", stopped: stoppedCode ? undoStopped(stoppedCode) : undefined }) };
    // (No names' states to go by: nothing of it was begun to be taken back.)
    if (state === "nothing_left") return { undone: false, url, note: "None of this change was confirmed as this request's own, so nothing of it is taken back from here. Say how it is now; they can change it on GitHub themselves." };
    if (state === "none") return { undone: false, url, note: "That is not a change made for this person through this, in this conversation (or it is no longer kept), so nothing was taken back." };
    const stopped = undoStopped(state);
    return { undone: false, url, note: stopped ? `Nothing was taken back: ${stopped}.` : "What became of this taking back is not available just now; they can ask again in a little while." };
  }
  // Not confirmable just now that the request still stands: nothing was sent, nothing claimed; asked again, gone on with.
  if (state === "not_yet") return notYet(context, "nothing was taken back");
  // (Said of this request alone, whatever has been done since.)
  if (state === "late") return { error: "This request expired before it sent a change to GitHub. If you still want it taken back, you can ask again." };
  if (state === "withdrawn") return { error: WITHDRAWN("nothing was taken back") };
  // A request for reviews (RFC #243): only those it asked itself, each only while nothing has happened about them since.
  if (kind === "reviewers") {
    const names = (t?: Targets) => [...(t?.users ?? []).map((u) => `@${u}`), ...(t?.teams ?? []).map((u) => `@${u} (team)`)];
    const leftWhy: Record<string, string> = { reviewed: "has already reviewed", not_requested: "is no longer asked", changed_since: "was asked or removed again since, by someone", incomplete: "could not be checked just now" };
    const left = (kept ?? []).map((each) => `${each.target.startsWith("team:") ? each.target.slice(5) : `@${each.target}`} ${leftWhy[each.why] ?? each.why}, so was left as is`);
    if (state === "undone") return { undone: true, url, note: `The request for reviews was taken back: ${names(removed).join(", ")} ${names(removed).length === 1 ? "is" : "are"} no longer asked.${left.length ? ` ${left.join("; ")}.` : ""} ${NOT_RECALLED}` };
    if (state === "already") return { undone: true, already: true, url, note: `Nothing of the request for reviews was left to take back${left.length ? `: ${left.join("; ")}` : ""}.` };
    if (state === "later" || state === "unknown" || state === "unconfirmed") return { error: "it could not be gone on with, or confirmed, just now; it is not said to be taken back. They can ask again in a little while, or look at the pull request" };
    if (state === "refused") return { error: `GitHub did not take it back${detail ? ` (${detail})` : ""}; nothing is known to have changed` };
    if (state === "uncertain") return { error: "it could never be confirmed whether the request for reviews was taken back; it is not said to be. They can look at the pull request on GitHub" };
    if (state === "presumed_unwritten") return { error: "the taking back was never confirmed, and long after it was sent they were still asked, so it is taken as not done; they can ask again, or remove the reviewers on GitHub themselves" };
    if (state === "abandoned") return { error: "the taking back was never done (it could not be gone on with at the time); nothing was changed. They can ask again" };
  }
  if (state === "nothing_left") return { error: "nothing of that pull request is left that was done from here and can be taken back (each step is taken back once, and only one that changed something and was seen done as written); nothing was changed. They can change it on GitHub themselves" };
  // A step of a draft pull request: the latest one done from here that can be taken back, and said as what it was.
  const stepKind = kind ?? op?.kind;
  // (A step of a pull request whose kind is not kept with it: said as a step of the pull request, never as an issue.)
  if ((stepKind && PULL_KINDS.has(stepKind)) || (!stepKind && /\/pull\/\d+$/.test(url) && state !== "none")) {
    const step = !stepKind ? "its latest step done from here" : stepKind === "pull" ? "its opening (it is closed)" : stepKind === "pull_edit" ? "the last change of its title and text (they are put back as they were)" : "its marking ready for review (it is a draft again)";
    const bare = step.replace(/ \(.*\)$/, "");
    if (state === "undone") return { undone: true, url, note: `Of the pull request, ${step} was taken back, as the person. Asked again, the step before it is taken back, if there is one. ${NOT_RECALLED}` };
    if (state === "already") return { undone: true, already: true, url, note: `Of the pull request, ${bare} was already as it is taken back to; nothing more was done.` };
    if (state === "refused") return { error: `${pullWhy(why, detail)}, so ${bare} was not taken back; nothing was changed. They can change it on GitHub themselves` };
    if (state === "abandoned") return { error: `the taking back of ${bare} was never done (it could not be gone on with at the time, and was not since); nothing was changed. They can ask again` };
    if (state === "presumed_unwritten") return { error: `the taking back of ${bare} was never confirmed, and long after it was sent the pull request was still as before, so it is taken as not done; nothing more was changed. They can ask again, or change it on GitHub themselves` };
    if (state === "unconfirmed") return { error: check === "differs" ? `GitHub took the taking back of ${bare}, but reading it back just after, its ${detail || "state"} was not as it was put back (someone changed it just then): it is not said to be taken back. Say so; they can look at it on GitHub` : `GitHub took the taking back of ${bare}, but it could not be read back just after to see it so: it is not said to be taken back. They can look at it on GitHub, or ask again` };
  }
  const what = op?.kind === "comment" ? "comment" : "issue";
  if (state === "undone" || state === "already") return { undone: true, ...(state === "already" ? { already: true } : {}), url, note: `${state === "already" ? `The ${what} was already ${what === "comment" ? "deleted" : "closed"}; nothing more was done.` : `The ${what} was ${what === "comment" ? "deleted" : "closed, as not planned"}, as the person.`} ${NOT_RECALLED}` };
  if (state === "none") return { error: `that is not one made for this person through this, in this conversation (or it is no longer kept: a limited number is, up to ${MAX_OPS} issues, comments and steps of pull requests asked for this person in all, the oldest finished ones cleared as room is needed), so nothing was taken back. Undo requires the original receipt. A new issue or PR close can be proposed with github_api` };
  if (state === "unknown") return { error: "it could not be confirmed that it was taken back (GitHub did not find it just now, or did not answer whole); it is not said to be done. They can ask again in a little while, or close or delete it on GitHub themselves" };
  if (state === "changed" || state === "unauthorised") return { error: "the person's GitHub authorisation is not the authorisation it was made under any more (it was given up, or given anew, perhaps as another account), so it is not taken back from here; nothing was done. They can close or delete it on GitHub themselves" };
  if (state === "no_access") return { error: "the person cannot see that repository (or change it) any more, so nothing was taken back. They can ask whoever runs it" };
  if (state === "moved") return { error: "that name no longer means the repository it was made in; nothing was taken back" };
  if (state === "later") return { error: "GitHub could not be asked just now whether the person's authorisation still stands; nothing was taken back. They can ask again in a little while" };
  return { error: "GitHub could not be asked to take it back just now; nothing is known to have changed. They can ask again in a little while" };
}

/** Why a step of a draft pull request was not done, in words: what is not as it was (see github-pulls.ts). */
export function pullWhy(why: Why | undefined, detail?: string): string {
  switch (why) {
    case "author":
      return "that pull request was opened by someone else";
    case "mark":
      return "that pull request was not opened from this person's work through this";
    case "branch":
      return "that pull request is no longer from the work's branch";
    case "base":
      return "the branch that pull request goes into was changed";
    case "merged":
      return "that pull request has been merged";
    case "closed":
      return "that pull request has been closed";
    case "moved":
      return "someone else has pushed to that pull request's branch since the work did";
    case "taken":
      return "another pull request is already open from that branch";
    case "changed":
      return `someone else has changed that pull request's ${detail || "title or text"} since`;
    case "not_accepted":
      return `GitHub did not accept it${detail ? ` (${detail})` : ""}`;
    default:
      return "that pull request is not as it was left";
  }
}

export const githubReadyPr: ConnectorTool = {
  name: "github_ready_pr",
  description:
    "Marks ready for review a draft pull request that was opened as the person who asked, from work they had done here, when they say so (\"可以 review 了\", \"转成正式 PR\"). `url` is its link, as the work gave it. Only one opened for this same person in this very conversation (anywhere, where this is their own chat with the agent), and only while it is as the work left it (nobody else has pushed to it, closed it or changed what it goes into). It can be taken back (back to a draft) with github_undo and its link.",
  effect: "act",
  asAsker: true,
  optional: true,
  shared: true,
  parameters: { url: { type: "string" } },
  run: (context, args) => runLowWrite("github_ready_pr", context, args),
};

/**
 * The last check bound to a request, handed to the executor for its send boundary (see Recheck): the identity rule
 * (RFC #257 §4.2, §24.4), then the place and the person there (§2 I3b). Every tool in PERSONAL_WRITERS passes it.
 */
export function lastCheck(context: ToolContext, nothing: string): Recheck {
  return async () => {
    if (context.unsteered) {
      const own = await context.unsteered(true).catch(() => "later" as const);
      if (own === "later") return "later";
      if (own !== true) return "no";
    }
    const again = await personHere(context, nothing).catch(() => ({ error: "later" }));
    return "error" in again ? (/just now|could not be confirmed/.test(again.error) || again.error === "later" ? "later" : "no") : "yes";
  };
}

const WITHDRAWN = (nothing: string) => `the message this request rests on was taken back or changed since; ${nothing} in their name. If they still want it, they can ask again`;
const UNCONFIRMED = (nothing: string) => `it could not be confirmed just now that the person's request still stands as they wrote it; ${nothing}. They can ask again in a little while`;

/**
 * The one answer for "not confirmable just now" (RFC #257 §4.3), for every tool that writes in a person's name: nothing
 * was claimed or sent. Where the call carries on a request (one that waited, or what follows work), it is put off, to be
 * taken up again by itself a little later (`retry`): the request stays pending, and can still be taken back. Asked now,
 * the person can ask again.
 */
export function notYet(context: ToolContext, nothing: string): { error: string; held?: true; retry?: true } {
  if (context.after || context.resuming) return { held: true, retry: true, error: `it could not be confirmed just now that the person's request still stands as they wrote it; ${nothing} yet. It is taken up again by itself in a little while: do not do it another way` };
  return { error: UNCONFIRMED(nothing) };
}

/**
 * The identity rule at the entry of a tool whose every call writes with the person's own credential (RFC #257 §4.2,
 * §24.4): only while every message the request rests on is theirs and stands (asked of the registry for one not held).
 */
function identityFirst(run: (context: ToolContext, args: Record<string, unknown>) => Promise<unknown>, nothing: string): (context: ToolContext, args: Record<string, unknown>) => Promise<unknown> {
  return async (context, args) => {
    if (context.unsteered) {
      const own = await context.unsteered(true);
      if (own === "later") return notYet(context, nothing);
      if (own === "no basis") return { error: `this request was kept from before what it rests on was kept with it, so it is not gone on with in the person's name; ${nothing}. They can ask again` };
      if (own !== true) return { error: `the message this request rests on was taken back or changed since; ${nothing} in their name. If they still want it, they can ask again` };
    }
    return run(context, args);
  };
}

// Native entry points take the already classified arguments. The public API facade
// remains responsible for its own outcome and for storing its original wire request.
export const nativeLowWrites: Record<LowKey, ConnectorTool["run"]> = {
  github_create_issue: (c, a) => act("issue", c, a),
  github_comment: (c, a) => act("comment", c, a),
  github_ready_pr: identityFirst(readyAct, "it was not marked ready"),
  github_undo: identityFirst(undoAct, "nothing was taken back"),
  github_request_reviewers: reviewersAct,
  "labels.add": (c, a) => act("labels", c, a),
  "labels.remove": (c, a) => act("labels", c, a),
  "assignees.add": (c, a) => act("assignees", c, a),
  "assignees.remove": (c, a) => act("assignees", c, a),
};

/**
 * Every tool that writes on GitHub with a person's own credential (RFC #257 §4.2, §4.3, §24.4). Each checks the identity
 * rule twice: first, at its entry (every call writes) or inside, before it begins (a call may only say what an earlier
 * one came to); and last, at the executor's send boundary, by the Recheck it hands over (lastCheck, or the reviewers'
 * own), before the first request that changes anything and before each step not sent yet. A tool added that writes in
 * someone's name is listed here; github-issue.test.ts drives every one through the same scenarios.
 */
export const PERSONAL_WRITERS: { name: string; checks: "entry" | "inside" }[] = [
  { name: "github_create_issue", checks: "inside" },
  { name: "github_comment", checks: "inside" },
  { name: "github_request_reviewers", checks: "inside" },
  { name: "github_undo", checks: "entry" },
  { name: "github_ready_pr", checks: "entry" },
  { name: "github_api", checks: "inside" },
];

async function readyAct(context: ToolContext, args: Record<string, unknown>): Promise<unknown> {
  const { env, scope } = context;
  const url = String(args.url ?? "").trim();
  if (!/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/.test(url)) return { error: "give the link of the pull request, as the work gave it" };
  const here = await personHere(context, "it was not marked ready");
  if ("error" in here) return here;
  const grant = env.GITHUB_GRANTS.getByName(await grantName(here.who));
  const done = await grant.pullReady(url, scopeName(scope), context.sessionKey ?? "", scope.kind === "user", context.callId, lastCheck(context, "it was not marked ready"));
  if (done.state === "withdrawn") return { error: WITHDRAWN("it was not marked ready") };
  if (done.state === "not_yet") return notYet(context, "it was not marked ready");
  // (Said of this request alone, whatever has been done since: asked again later, it may well have been marked ready by another.)
  if (done.state === "late") return { error: "This request expired before it sent a change to GitHub. If you still want the PR marked ready for review, you can ask again." };
  if (done.state === "done" && done.already) return { ready: true, url, already: true, note: "It was already ready for review (someone marked it so); nothing was done, and there is nothing of this to take back." };
  if (done.state === "done" && done.check === "confirmed") return { ready: true, url, note: "It is marked ready for review, as the person. It can be made a draft again with github_undo and its link." };
  if (done.state === "done" && done.check === "unconfirmed") return { error: "GitHub took it, but it could not be read back just after to see it so: it is not said to be done yet. They can look at it on GitHub, or ask again in a little while" };
  if (done.state === "done") return { error: "GitHub took it, but reading it back, it was not as it was asked to be (someone changed it just then): it is not said to be done, and it is not something to take back from here. Say so; they can look at it on GitHub" };
  if (done.state === "refused") return { error: `${pullWhy(done.why, done.detail)}, so it was not marked ready; nothing was changed. They can mark it ready on GitHub themselves` };
  if (done.state === "abandoned") return { error: "it was never done (it could not be gone on with at the time, and was not since); nothing was changed. They can ask again" };
  if (done.state === "presumed_unwritten") return { error: "it was never confirmed, and long after it was sent it was still a draft, so it is taken as not done. They can ask again, or mark it ready on GitHub themselves" };
  if (done.state === "none") return { error: "that is not a pull request opened for this person from their work in this conversation (or it is no longer kept), so nothing was done. They can mark it ready on GitHub themselves" };
  if (done.state === "changed" || done.state === "unauthorised") return { error: "the person's GitHub authorisation is not the one it was opened under any more, so nothing is done to it from here. They can mark it ready on GitHub themselves" };
  if (done.state === "no_access") return { error: "the person cannot write to that repository any more, so it was not marked ready" };
  if (done.state === "full") return { error: `too much is kept for this person just now (up to ${MAX_OPS} issues, comments and steps of pull requests); it was not marked ready. They can ask again later, or mark it ready on GitHub themselves` };
  return { error: "it could not be confirmed that it was marked ready (it could not be read back just now, or something done to it just before is not settled yet); it is not said to be done. They can ask again in a little while" };
}

export const githubDisconnect: ConnectorTool = {
  name: "github_disconnect",
  description: "Takes away, here, the person's authorisation to act on GitHub as them: when they ask for that outright. They are asked to authorise again the next time they want something done as them.",
  effect: "act",
  optional: true,
  parameters: {},
  run: async (context) => {
    const { env, origin, scope } = context;
    const app = await registry(env).feishuApp(origin.app_id ?? "");
    if (scope.kind !== "user" || !app || app.tenant !== scope.tenant || !origin.tenant_key) return { error: "this can only be done by the person, in their own chat with the agent" };
    await env.GITHUB_GRANTS.getByName(await grantName({ tenant: scope.tenant, chat_app_id: app.app_id, tenant_key: origin.tenant_key, open_id: context.person })).drop();
    return { ok: true, note: "Their authorisation is no longer used here, and what was kept of it is gone. GitHub still lists the app as authorised until they remove it there themselves (Settings → Applications → Authorized GitHub Apps): tell them both." };
  },
};

/** Whether a condition of this connector's holds: the person's authorisation, for the request that was shown one invitation. */
export async function grantHolds(env: Env, scope: Scope, condition: string, generation: number): Promise<Holds | undefined> {
  const part = condition.split("|");
  if (part[0] !== "github") return undefined;
  if (part[1] === "discovery") {
    if (part[2] !== encodeURIComponent(scopeName(scope)) || part[3] !== "github" || part[4] !== "read") return { state: "gone" };
    return readHolds(env, scope, part.slice(3).join("|"), generation);
  }
  if (part[1] === "read" || part[1] === "public-read") return readHolds(env, scope, condition, generation);
  // (A request that waited on a confirmation card, from before they were done away with, waits on nothing that can come: over.)
  if ((scope.kind !== "user" && scope.kind !== "chat") || part[1] !== "auth" || part.length !== 4 || !/^[0-9a-f]{64}$/.test(part[2])) return { state: "gone" };
  return env.GITHUB_GRANTS.getByName(part[2]).covers(generation, part[3]);
}

/**
 * Whether what was read as a person (github_read) may still be said: under the same giving of their authorisation,
 * of the repository of that number as one of this organisation's, and, where several people talk, in a chat that is
 * the organisation's own with them still in it. Asked afresh each time. Throws where that cannot be found out.
 */
export function readCondition(grant: string, repo: string, repoId: number, account: number, mark: string, publicOnly = false, chatId?: string): string {
  const audience = publicOnly && chatId !== undefined ? `|${encodeURIComponent(chatId)}` : "";
  return `github|${publicOnly ? "public-read" : "read"}|${grant}|${repo}|${repoId}|${account}|${mark}${audience}`;
}

async function readHolds(env: Env, scope: Scope, condition: string, generation: number): Promise<Holds> {
  const found = /^github\|(?:public-read|read)\|([0-9a-f]{64})\|([\w.-]+\/[\w.-]+)\|(\d+)\|(\d+)\|([A-Za-z0-9_-]+)(?:\|([^|]+))?$/.exec(condition);
  if (!found || (scope.kind !== "user" && scope.kind !== "chat")) return { state: "gone" };
  const [, name, repo, repoId, account, mark, chat] = found;
  const publicOnly = condition.startsWith("github|public-read|");
  // Existing public conditions belong only to the requester's DM. Group conditions name their exact audience.
  if (chat !== undefined && (!publicOnly || scope.kind !== "chat" || encodeURIComponent(scope.id) !== chat)) return { state: "gone" };
  if (publicOnly && chat === undefined && scope.kind !== "user") return { state: "gone" };
  const grant = env.GITHUB_GRANTS.getByName(name);
  if (!(await grant.holds({ generation, mark, account: Number(account) }))) return { state: "gone" };
  if (publicOnly && scope.kind === "user") {
    const who = await grant.whose();
    if (who?.tenant !== scope.tenant || who.open_id !== scope.id) return { state: "gone" };
  }
  // And they can still read it themselves: that the organisation may, and their authorisation stands, does not say so.
  const sees = await grant.sees(repo, Number(repoId), false, publicOnly);
  if (sees === "later" || sees === "unreachable") throw new Error("whether the person can still read that repository could not be found out just now");
  if (typeof sees !== "object" || sees.account !== Number(account) || sees.generation !== generation || sees.mark !== mark) return { state: "gone" };
  if (!publicOnly) {
    const repository = await repositoryOf(env, scope.tenant, repo, env.GITHUB_APP_ID || env.GITHUB_APP_PRIVATE_KEY ? "read" : "write");
    if (repository === "unknown") throw new Error("whether that repository is still the organisation's could not be found out just now");
    if (repository === "not_connected" || repository.id !== Number(repoId)) return { state: "gone" };
  }
  if (scope.kind === "chat") {
    const who = await grant.whose();
    if (who?.tenant !== scope.tenant) return { state: "gone" };
    const membership = await standsInChat(env, who.chat_app_id, scope.id, who.open_id, who.tenant_key);
    if (membership === "unknown") throw new Error("whether the requester is still in an internal chat could not be found out just now");
    if (membership !== "yes") return { state: "gone" };
  }
  return { state: "holds", since: 0 };
}

/** Whether the tool is for whoever wrote this message: written to the agent, through a chat app of a tenant, on a deployment where this is set up. */
export async function grantOffers(env: Env, event: InboundEvent): Promise<string[]> {
  const appId = (event.data?.origin as { app_id?: unknown } | undefined)?.app_id;
  if ((event.data?.direct !== true && event.data?.group !== true) || typeof appId !== "string" || !setUp(env)) return [];
  // (Reading a repository's issues and files too: see github-read.ts.)
  return (await registry(env).feishuApp(appId)) ? ["github_read", "github_api", githubCreateIssue.name, githubComment.name, githubUndo.name, githubReadyPr.name, githubRequestReviewers.name, githubDisconnect.name] : [];
}

export async function grantInvitation(env: Env, interaction: string): Promise<Invitation | null | undefined> {
  const found = /^github\.([0-9a-f]{64})\.([A-Za-z0-9_-]{20,100})$/.exec(interaction);
  return found ? env.GITHUB_GRANTS.getByName(found[1]).card(found[1], found[2]) : undefined;
}

/** The person took their authorisation of the App away on GitHub: every grant of that account, in every tenant, is over. */
export async function authorisationRevoked(env: Env, account: number): Promise<number> {
  const names = await registry(env).githubGrantsOf(String(account));
  await Promise.all(names.map((each) => env.GITHUB_GRANTS.getByName(each).drop(account)));
  return names.length;
}

/** Where GitHub sends the person's browser after they have authorised. Nothing here trusts the browser. */
export async function grantCallback(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const raw = url.searchParams.get("state") ?? "";
  const publicly = raw.startsWith("public.");
  const state = publicly
    ? /^public\.([0-9a-f]{64})\.([A-Za-z0-9_-]{20,100})(?:\.([A-Za-z0-9_-]{38,4096}))?$/.exec(raw)
    : /^([0-9a-f]{64})\.([A-Za-z0-9_-]{20,100})$/.exec(raw);
  if (!state || !setUp(env)) return page("这个链接无法使用", "请回到聊天里，重新向我发起请求。", 400);
  const code = url.searchParams.get("code") ?? "";
  const validCode = /^[A-Za-z0-9_-]{1,512}$/.test(code);
  const hasError = url.searchParams.has("error");
  const cancelled = url.searchParams.get("error") === "access_denied";
  if (state[3] && (hasError ? !cancelled || url.searchParams.has("code") : !validCode)) {
    return page("无法确认这次授权", "请重新打开群里的授权卡片。", 400);
  }
  const grant = env.GITHUB_GRANTS.getByName(state[1]);
  const invitation = await grant.redeem(state[2], publicly, state[3], cancelled);
  if (!invitation || (await grantName(invitation.who)) !== state[1]) return page("这个链接已经用过或已失效", "链接只能使用一次，并且 10 分钟内有效。请回到聊天里，重新向我发起请求。", 400);
  const failed = page("授权没有成功", "请回到聊天里，需要的话再跟我说一遍。如果一直不成功，请联系管理员。", 400);
  const succeeded = page("授权成功", "现在可以回到聊天里。如果你刚才的请求还在等待，我会接着处理，不用再发一遍。");
  // Private invitations notify their waiter on refusal. Public returns finish only their own browser attempt.
  const refused = async (why: string, shown = failed) => {
    console.log(JSON.stringify({ github_authorisation_refused: why }));
    // A sealed ticket has no pending invitation to refuse. Another callback may have just completed it.
    if (invitation.returned) return shown;
    return (await grant.refuse(state[2])) === "done" ? succeeded : shown;
  };
  try {
    if (hasError || !validCode) return await refused("not_consented", page("没有授权", "你没有完成授权，我不会以你的身份在 GitHub 上做任何事。需要时可以回到聊天里重新发起请求。"));
    const exchange = await fetch(TOKEN, { method: "POST", headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ client_id: env.GITHUB_CLIENT_ID!, client_secret: env.GITHUB_CLIENT_SECRET!, code, redirect_uri: invitation.redirect, code_verifier: invitation.verifier }), signal: AbortSignal.timeout(20_000) });
    const issued = (((await exchange.json().catch(() => null)) as unknown) ?? {}) as Partial<Issued>;
    if (!exchange.ok || typeof issued.access_token !== "string" || !issued.access_token) return await refused("exchange_failed");
    // Whose token it is: by GitHub's number for the account, which never changes hands.
    const asked = await github(issued.access_token, "/user");
    const account = (asked.ok ? await asked.json().catch(() => null) : null) as { id?: unknown; login?: unknown } | null;
    if (!account || typeof account.id !== "number" || typeof account.login !== "string") return await refused("identity_unknown");
    if (!/^[A-Za-z0-9-]{1,39}$/.test(account.login)) return await refused("identity_unknown");
    // Nothing is acted with yet. Whoever is at this browser may have been handed someone else's
    // link, and GitHub does not ask again once the App is authorised: they are shown the account
    // and asked. What they send back carries a word only this page was given.
    const confirm = await grant.hold(state[2], invitation.generation, issued as Issued, { id: account.id, login: account.login }, invitation.returned);
    if (!confirm) return await refused("superseded");
    if (typeof confirm !== "string") return await refused("public_card_busy", page("等待确认的人数已满", "请稍后重新打开这张授权卡片。待确认名额最多保留 5 分钟，在原页面点「不是我要授权的」可以提前释放。", 429));
    if (publicly && invitation.names) {
      const escape = (s: string) => s.replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;").replaceAll('"',"&quot;");
      const person = escape(invitation.names.person), chat = escape(invitation.names.chat);
      const body = `你正在把 GitHub 账号 ${account.login} 绑定给飞书用户 ${person}（来自群 ${chat}）。绑定后，助手会以这个账号的身份，为 ${person} 读写你有权限的仓库，直到你撤销。`;
      return page("确认绑定 GitHub 账号", body, 200, `<img alt="GitHub 头像" height="64" width="64" src="https://avatars.githubusercontent.com/u/${account.id}?s=128"><form method="post" action="/v1/github/oauth/confirm"><input type="hidden" name="state" value="public.${state[1]}.${state[2]}"><input type="hidden" name="confirm" value="${confirm}"><button name="decision" value="agree">同意绑定，给我验证码</button><button name="decision" value="decline">不是我要授权的</button></form>`, "'self'", true);
    }
    return page("确认使用这个 GitHub 账号", `即将把 GitHub 账号 @${account.login} 交给聊天里向我发起这次请求的人使用：之后我会按那个人在聊天里的要求，以 @${account.login} 的名义在 GitHub 上操作；@${account.login} 在这个组织接入的仓库里向我提出的请求，也会被当作那个人提出的。如果这次请求不是你自己在聊天里发起的（比如链接是别人发给你的），请直接关闭这个页面。`, 200, `<form method="post" action="/v1/github/oauth/confirm"><input type="hidden" name="state" value="${state[1]}.${state[2]}"><input type="hidden" name="confirm" value="${confirm}"><button type="submit">是我发起的，确认</button></form>`);
  } catch {
    return await refused("interrupted");
  }
}

/** The person at the browser said the account is to be used. */
export async function grantConfirm(request: Request, env: Env): Promise<Response> {
  const form = await request.formData().catch(() => null);
  const raw = String(form?.get("state") ?? "");
  const publicly = raw.startsWith("public.");
  const state = /^([0-9a-f]{64})\.([A-Za-z0-9_-]{20,100})$/.exec(publicly ? raw.slice(7) : raw);
  const confirm = String(form?.get("confirm") ?? "");
  if (!state || !/^[A-Za-z0-9_-]{20,100}$/.test(confirm) || !setUp(env)) return page("这个链接无法使用", "请回到聊天里，重新向我发起请求。", 400);
  const grant = env.GITHUB_GRANTS.getByName(state[1]);
  try {
    if (publicly) {
      const agree = form?.get("decision") === "agree";
      if (!publicAuthEnabled(env) || (!agree && form?.get("decision") !== "decline")) return page("这个链接无法使用", "请重新打开卡片。", 400);
      const result = await grant.consentPublic(state[2], confirm, agree);
      if (result?.declined) return page("本次尝试已结束", "可以关闭这个页面。");
      return result?.code ? page("你的验证码", `<strong>${result.code}</strong>。回复群里的授权卡片并 @机器人 发出这六位数字。`) : page("验证码未签发", "请重新打开卡片。", 400);
    }
    const how = await grant.install(state[2], confirm);
    if (how === "done") return page("授权成功", "现在可以回到聊天里。如果你刚才的请求还在等待，我会接着处理，不用再发一遍。");
    if (how === undefined) return page("这个链接已经用过或已失效", "请回到聊天里，重新向我发起请求。", 400);
    console.log(JSON.stringify({ github_authorisation_refused: "another_person" }));
    await grant.refuse(state[2], true);
    return page("这个 GitHub 账号不能用在这里", "在这个组织里，这个 GitHub 账号已经属于另一位成员，或者你已经授权过另一个 GitHub 账号。要换账号，请先在聊天里让我取消原来的授权；否则请用你自己的账号重新操作，或联系管理员。", 403);
  } catch {
    return page("授权没有成功", "请回到聊天里，需要的话再跟我说一遍。如果一直不成功，请联系管理员。", 400);
  }
}

/** A page of this module's own words: nothing from the request is written into it but what was checked letter by letter first. */
export function page(title: string, body: string, status = 200, form = "", formTo = "'self'", avatar = false): Response {
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title><style>body{font-family:system-ui,sans-serif;max-width:28rem;margin:18vh auto;padding:0 1.5rem;color:#1f2329}h1{font-size:1.4rem}p{line-height:1.7;color:#51565d}button{font-size:1rem;padding:.6rem 1.2rem;border:0;border-radius:.4rem;background:#1f2329;color:#fff}</style></head><body><h1>${title}</h1><p>${body}</p>${form}</body></html>`;
  return new Response(html, { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer", "content-security-policy": `default-src 'none'; ${avatar ? 'img-src https://avatars.githubusercontent.com;' : ''} style-src 'unsafe-inline'; form-action ${formTo}; frame-ancestors 'none'`, "x-content-type-options": "nosniff" } });
}
