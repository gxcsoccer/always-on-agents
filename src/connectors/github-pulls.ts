/**
 * A draft pull request opened, and kept up, in a person's name from the work they asked for (docs/design/draft-prs.zh-CN.md):
 * each thing done to it read first and read back after, and done only to the one that is ours.
 *
 * "Ours", one rule for every step (updating it, marking it ready, taking any of that back): opened by this person (by
 * their GitHub number), carrying the mark of the one opening that made it, from the work's branch in that repository
 * into the base it was opened against, still open, and at a commit the work itself pushed there and GitHub took. Any of
 * that otherwise, and nothing is done: whoever else changed it is not written over, and the person is told why.
 *
 * GitHub gives no compare-and-set for a pull request, so a step is not atomic: what is read and what is written are
 * apart by a moment, and someone who changes it just then can still be written over. That is accepted (see the design);
 * what is read back after is told where it is not what was written.
 */
import { isCommitId } from "../git-object-id";
import { githubFetch } from "./github-call";

const API = "https://api.github.com";

/** What a pull request's own text ends with, from its opening on: one line of where it came from (no name of anything that made it), then the mark. */
export const ORIGIN_LINE = "Opened as a draft from a conversation, at its author's request.";

/** A pull request's text as it is written: what was asked for, then where it came from and its mark. */
export function bodyWith(text: string, mark: string): string {
  const said = text.trimEnd();
  return `${said ? `${said}\n\n` : ""}---\n${ORIGIN_LINE}\n${mark}`;
}

/** What is asked for, of a text that was written with bodyWith (or the whole of one that was not). */
export function bodyOf(text: string, mark: string): string {
  const tail = `---\n${ORIGIN_LINE}\n${mark}`;
  const trimmed = text.trimEnd();
  return trimmed.endsWith(tail) ? trimmed.slice(0, -tail.length).trimEnd() : trimmed;
}

/** A pull request as GitHub says it is: just what is gone by. */
export interface PullFacts {
  number: number;
  url: string;
  node_id: string;
  state: "open" | "closed";
  merged: boolean;
  draft: boolean;
  title: string;
  body: string;
  /** Who opened it, by their GitHub number. */
  author: number;
  head: { repo: string; ref: string; sha: string };
  base: string;
}

/** What makes one ours (see the top of this file). */
export interface Ours {
  repo: string;
  branch: string;
  base: string;
  /** Every commit the work pushed to its branch there that GitHub took. */
  heads: string[];
  account: number;
  mark: string;
}

function ownsHead(heads: string[], sha: string): boolean {
  return heads.includes(sha) && heads.every(head => isCommitId(head, sha.length));
}

/** Why one is not ours, or why something is not done to it. */
export type Why = "author" | "mark" | "branch" | "base" | "merged" | "closed" | "moved" | "taken" | "changed" | "not_accepted";

export function whyNot(pull: PullFacts, ours: Ours): Why | undefined {
  if (pull.author !== ours.account) return "author";
  if (!pull.body.trimEnd().endsWith(ours.mark)) return "mark";
  if (pull.head.repo !== ours.repo || pull.head.ref !== ours.branch) return "branch";
  if (pull.base !== ours.base) return "base";
  if (pull.merged) return "merged";
  if (pull.state !== "open") return "closed";
  if (!ownsHead(ours.heads, pull.head.sha)) return "moved";
  return undefined;
}

export type Held = { token: string; account: number };

/** What a pull request is, as far as a step plans it and is judged by: the one state every confirmation compares. */
export interface PullState {
  title: string;
  body: string;
  draft: boolean;
  state: "open" | "closed";
  base: string;
}
export const stateOf = (pull: PullFacts): PullState => ({ title: pull.title, body: pull.body, draft: pull.draft, state: pull.state, base: pull.base });
/** Where two states differ, by name (text compared without trailing space). */
export function differences(one: PullState, other: PullState): string[] {
  return (["title", "body", "draft", "state", "base"] as const).filter((key) => (key === "body" || key === "title" ? one[key].trimEnd() !== other[key].trimEnd() : one[key] !== other[key]));
}

/**
 * The one confirmation (the design's invariant 7), for every way a step is looked at again: read back after it was
 * written, settled later by its number, or found again by its mark. Its pull request is to be the work's (by who opened
 * it, its mark, its branch, and a head the work pushed: see `owned`); then it is as planned (confirmed), as it was before
 * where the write can no longer land (not written), as it was before while it still may (not known yet), or anything
 * else (differs). An opening has no "before": found at all, it was written.
 */
export function judge(pull: PullFacts, ours: Ours, after: PullState, before: PullState | undefined, mayStillLand: boolean): "confirmed" | "differs" | "not_written" | undefined {
  if (owned(pull, ours) !== undefined) return "differs";
  const now = stateOf(pull);
  if (differences(now, after).length === 0) return "confirmed";
  if (before && differences(now, before).length === 0) return mayStillLand ? undefined : "not_written";
  return "differs";
}

/** Whether a pull request is the work's at all: opened by this person, carrying the line's mark, from its branch, at a commit the work pushed. Why not, where it is not. */
export function owned(pull: PullFacts, ours: Ours): Why | undefined {
  if (pull.author !== ours.account) return "author";
  if (!pull.body.trimEnd().endsWith(ours.mark)) return "mark";
  if (pull.head.repo !== ours.repo || pull.head.ref !== ours.branch) return "branch";
  if (!ownsHead(ours.heads, pull.head.sha)) return "moved";
  return undefined;
}

/** What a write came to, before anything is read back: taken (GitHub answered that it was), refused outright, or not known (it may have been). */
export type Wrote = { state: "accepted"; pull?: PullFacts } | { state: "refused"; why: Why; detail?: string } | { state: "unauthorised" } | { state: "no_access" } | { state: "failed" } | { state: "unknown" };

type ReadCredential = { token: string; credential?: "personal" | "installation" | "token" };
const api = (held: ReadCredential, path: string, init: RequestInit = {}) =>
  githubFetch(`${API}${path}`, { ...init, redirect: "manual", headers: { authorization: `Bearer ${held.token}`, accept: "application/vnd.github+json", "user-agent": "always-on-agent", "x-github-api-version": "2022-11-28", ...(init.body ? { "content-type": "application/json" } : {}) }, signal: AbortSignal.timeout(WRITE_TIMEOUT_MS) }, { entry: "grant", credential: held.credential ?? "personal" });

/** How long any one request to GitHub is waited on. */
export const WRITE_TIMEOUT_MS = 20_000;

/** GitHub's word, where it turned a write away outright (nothing written); or nothing that says (it may have been). */
async function wroteOf(answer: Response): Promise<Wrote> {
  if (answer.ok) return { state: "accepted", pull: factsOf(await answer.json().catch(() => null)) };
  if (answer.status === 422) {
    const said = (await answer.json().catch(() => null)) as { message?: unknown; errors?: { message?: unknown }[] } | null;
    const detail = [said?.message, ...(said?.errors ?? []).map((each) => each.message)].filter((each): each is string => typeof each === "string").join("; ").slice(0, 300);
    return { state: "refused", why: "not_accepted", ...(detail ? { detail } : {}) };
  }
  if (answer.status === 401) return { state: "unauthorised" };
  if (answer.status === 403 || answer.status === 404 || answer.status === 410) return { state: "no_access" };
  return answer.status >= 500 ? { state: "unknown" } : { state: "failed" };
}

/** Of GitHub's description of one, what is gone by; nothing where it is not one. */
export function factsOf(value: unknown): PullFacts | undefined {
  const it = value as {
    number?: unknown;
    html_url?: unknown;
    node_id?: unknown;
    state?: unknown;
    merged?: unknown;
    merged_at?: unknown;
    draft?: unknown;
    title?: unknown;
    body?: unknown;
    user?: { id?: unknown };
    head?: { ref?: unknown; sha?: unknown; repo?: { full_name?: unknown } | null };
    base?: { ref?: unknown; sha?: unknown };
  } | null;
  if (!it || typeof it.number !== "number" || typeof it.html_url !== "string" || typeof it.title !== "string" || typeof it.user?.id !== "number") return undefined;
  if (typeof it.head?.ref !== "string" || !isCommitId(it.head.sha) || typeof it.base?.ref !== "string") return undefined;
  if (it.base.sha !== undefined && !isCommitId(it.base.sha, it.head.sha.length)) return undefined;
  return {
    number: it.number,
    url: it.html_url,
    node_id: typeof it.node_id === "string" ? it.node_id : "",
    state: it.state === "open" ? "open" : "closed",
    merged: it.merged === true || (typeof it.merged_at === "string" && it.merged_at !== ""),
    draft: it.draft === true,
    title: it.title,
    body: typeof it.body === "string" ? it.body : "",
    author: it.user.id,
    // (A branch of a repository since deleted, or of a fork: not this one.)
    head: { repo: typeof it.head.repo?.full_name === "string" ? it.head.repo.full_name.toLowerCase() : "", ref: it.head.ref, sha: it.head.sha },
    base: it.base.ref,
  };
}

/** One pull request as it is now; or why it cannot be read ("unknown": not now). */
export async function readPull(held: Held, repo: string, number: number): Promise<PullFacts | "unknown" | "unauthorised" | "no_access"> {
  let answer: Response;
  try {
    answer = await api(held, `/repos/${repo}/pulls/${number}`);
  } catch {
    return "unknown";
  }
  // (Not found is not "not there": GitHub answers so at times for what is.)
  if (answer.status === 404 || answer.status === 410) return "unknown";
  if (answer.status === 401) return "unauthorised";
  if (answer.status === 403) return "no_access";
  if (!answer.ok) return "unknown";
  return factsOf(await answer.json().catch(() => null)) ?? "unknown";
}

/** The commit a branch is at now: null where there is no such branch; undefined where that cannot be found out. */
export async function branchHead(held: ReadCredential, repo: string, branch: string): Promise<string | null | undefined> {
  try {
    const answer = await api(held, `/repos/${repo}/git/ref/heads/${branch.split("/").map(encodeURIComponent).join("/")}`);
    if (answer.status === 404) return null;
    if (!answer.ok) return undefined;
    const ref = (await answer.json().catch(() => null)) as { ref?: unknown; object?: { sha?: unknown } } | null;
    return ref?.ref === `refs/heads/${branch}` && isCommitId(ref.object?.sha) ? ref.object.sha : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The pull requests from the work's branch, whatever their state: the one carrying the line's mark (whoever opened
 * it), and any other open from the branch. Undefined where that cannot be found out.
 */
export async function fromBranch(held: Held, ours: Ours): Promise<{ marked?: PullFacts; other?: PullFacts } | undefined> {
  const owner = ours.repo.split("/")[0];
  let answer: Response;
  try {
    answer = await api(held, `/repos/${ours.repo}/pulls?${new URLSearchParams({ head: `${owner}:${ours.branch}`, state: "all", per_page: "100" })}`);
  } catch {
    return undefined;
  }
  if (!answer.ok) return undefined;
  const listed = (await answer.json().catch(() => null)) as unknown;
  if (!Array.isArray(listed)) return undefined;
  const pulls = listed.map(factsOf).filter((each): each is PullFacts => each !== undefined && each.head.ref === ours.branch);
  const marked = pulls.find((each) => each.body.trimEnd().endsWith(ours.mark));
  const other = pulls.find((each) => each !== marked && each.state === "open" && each.head.repo === ours.repo);
  return { ...(marked ? { marked } : {}), ...(other ? { other } : {}) };
}

/** Asks GitHub to open it, as a draft, from the work's branch into the base. */
export async function postPull(held: Held, ours: Ours, planned: PullState): Promise<Wrote> {
  try {
    return await wroteOf(await api(held, `/repos/${ours.repo}/pulls`, { method: "POST", body: JSON.stringify({ title: planned.title, body: planned.body, head: ours.branch, base: planned.base, draft: true }) }));
  } catch {
    return { state: "unknown" };
  }
}

/** Asks GitHub to change its title or text (only what is given is sent), or to close it. */
export async function patchPull(held: Held, repo: string, number: number, change: { title?: string; body?: string } | { state: "closed" }): Promise<Wrote> {
  try {
    return await wroteOf(await api(held, `/repos/${repo}/pulls/${number}`, { method: "PATCH", body: JSON.stringify(change) }));
  } catch {
    return { state: "unknown" };
  }
}

/** Asks GitHub to mark it ready for review, or back to a draft: only through its GraphQL API. */
export async function draftPull(held: Held, nodeId: string, draft: boolean): Promise<Wrote> {
  const mutation = draft ? "convertPullRequestToDraft" : "markPullRequestReadyForReview";
  try {
    const answer = await api(held, "/graphql", { method: "POST", body: JSON.stringify({ query: `mutation($id: ID!) { ${mutation}(input: { pullRequestId: $id }) { pullRequest { isDraft } } }`, variables: { id: nodeId } }) });
    if (!answer.ok) return await wroteOf(answer);
    const said = (await answer.json().catch(() => null)) as { errors?: unknown[] } | null;
    if (!said) return { state: "unknown" };
    // (GraphQL says what went wrong beside a 200: an error there is a refusal outright, nothing done.)
    return Array.isArray(said.errors) && said.errors.length > 0 ? { state: "failed" } : { state: "accepted" };
  } catch {
    return { state: "unknown" };
  }
}
