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

/** Why one is not ours, or why something is not done to it. */
export type Why = "author" | "mark" | "branch" | "base" | "merged" | "closed" | "moved" | "taken" | "changed" | "not_accepted";

export function whyNot(pull: PullFacts, ours: Ours): Why | undefined {
  if (pull.author !== ours.account) return "author";
  if (!pull.body.trimEnd().endsWith(ours.mark)) return "mark";
  if (pull.head.repo !== ours.repo || pull.head.ref !== ours.branch) return "branch";
  if (pull.base !== ours.base) return "base";
  if (pull.merged) return "merged";
  if (pull.state !== "open") return "closed";
  if (!ours.heads.includes(pull.head.sha)) return "moved";
  return undefined;
}

export type Held = { token: string; account: number };
/** Of a write GitHub took, what reading it back after showed: as written; not as written (someone changed it just then); or not known (it could not be read). */
export type Check = "confirmed" | "differs" | "unconfirmed";
/**
 * What a step came to. Done: GitHub took it, or it was already so (`already`: this step changed nothing). Refused,
 * stopped, unauthorised, no_access, failed: nothing was written (stopped: the check made just before writing failed).
 * Unknown: no answer that says; `sent`, where that was of the write itself (it may have been done).
 */
export type Outcome =
  | { state: "done"; pull: PullFacts; already?: true; check: Check; differs?: string[] }
  | { state: "refused"; why: Why; pull?: PullFacts; detail?: string }
  | { state: "stopped" }
  | { state: "unauthorised" }
  | { state: "no_access" }
  | { state: "unknown"; sent?: true }
  | { state: "failed" };
/** Asked just before anything is written, after every read and wait: whether it may still be written (see the design's invariant 4). */
export type Guard = () => Promise<boolean>;

const api = (held: Held, path: string, init: RequestInit = {}) =>
  fetch(`${API}${path}`, { ...init, redirect: "manual", headers: { authorization: `Bearer ${held.token}`, accept: "application/vnd.github+json", "user-agent": "always-on-agent", "x-github-api-version": "2022-11-28", ...(init.body ? { "content-type": "application/json" } : {}) }, signal: AbortSignal.timeout(20_000) });

/** GitHub's word, where it turned something away outright, as an outcome. */
const refusal = (status: number): Outcome => (status === 401 ? { state: "unauthorised" } : status === 403 || status === 404 || status === 410 ? { state: "no_access" } : { state: "failed" });
/** The answer to a write: a refusal outright (nothing written), or nothing that says (it may have been). */
const writeRefused = (status: number): Outcome => (status >= 500 || status === 0 ? { state: "unknown", sent: true } : status === 422 ? { state: "refused", why: "not_accepted" } : refusal(status));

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
    base?: { ref?: unknown };
  } | null;
  if (!it || typeof it.number !== "number" || typeof it.html_url !== "string" || typeof it.title !== "string" || typeof it.user?.id !== "number") return undefined;
  if (typeof it.head?.ref !== "string" || typeof it.head.sha !== "string" || typeof it.base?.ref !== "string") return undefined;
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

/** One pull request as it is now; or why it cannot be read. */
export async function readPull(held: Held, repo: string, number: number): Promise<PullFacts | Outcome> {
  let answer: Response;
  try {
    answer = await api(held, `/repos/${repo}/pulls/${number}`);
  } catch {
    return { state: "unknown" };
  }
  // (Not found is not "not there": GitHub answers so at times for what is.)
  if (answer.status === 404 || answer.status === 410) return { state: "unknown" };
  if (!answer.ok) return refusal(answer.status);
  return factsOf(await answer.json().catch(() => null)) ?? { state: "failed" };
}

export const isFacts = (value: PullFacts | Outcome): value is PullFacts => "number" in value;

/** The commit a branch is at now: null where there is no such branch; undefined where that cannot be found out. */
export async function branchHead(held: Held, repo: string, branch: string): Promise<string | null | undefined> {
  try {
    const answer = await api(held, `/repos/${repo}/git/ref/heads/${branch.split("/").map(encodeURIComponent).join("/")}`);
    if (answer.status === 404) return null;
    if (!answer.ok) return undefined;
    const ref = (await answer.json().catch(() => null)) as { ref?: unknown; object?: { sha?: unknown } } | null;
    return ref?.ref === `refs/heads/${branch}` && typeof ref.object?.sha === "string" ? ref.object.sha : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Looks for one already opened by the opening this mark is of: from the work's branch, whatever its state. Found and
 * ours: that one. Found and not ours any more (another base, closed, merged, pushed to by someone else since): refused,
 * with why. Not found, but another already open from the branch: refused ("taken"; GitHub takes one at a time). Nothing:
 * "none". Not known: undefined.
 */
export async function findOurs(held: Held, ours: Ours): Promise<Outcome | "none" | undefined> {
  const owner = ours.repo.split("/")[0];
  let answer: Response;
  try {
    answer = await api(held, `/repos/${ours.repo}/pulls?${new URLSearchParams({ head: `${owner}:${ours.branch}`, state: "all", per_page: "100" })}`);
  } catch {
    return undefined;
  }
  if (!answer.ok) return answer.status === 401 || answer.status === 403 ? refusal(answer.status) : undefined;
  const listed = (await answer.json().catch(() => null)) as unknown;
  if (!Array.isArray(listed)) return undefined;
  const pulls = listed.map(factsOf).filter((each): each is PullFacts => each !== undefined && each.head.ref === ours.branch);
  // (Carrying the mark, whoever opened it: one that is not theirs is not taken for theirs, and that is what is said.)
  const marked = pulls.filter((each) => each.body.trimEnd().endsWith(ours.mark));
  for (const each of marked) if (whyNot(each, ours) === undefined) return { state: "done", pull: each, already: true, check: "confirmed" };
  if (marked.length > 0) return { state: "refused", why: whyNot(marked[0], ours)!, pull: marked[0] };
  const open = pulls.find((each) => each.state === "open" && each.head.repo === ours.repo);
  if (open) return { state: "refused", why: "taken", pull: open };
  return "none";
}

/** Opens it, as a draft, with this title and text (the text already ending as bodyWith makes it), where the guard still holds; and reads it back. */
export async function createPull(held: Held, ours: Ours, title: string, body: string, guard: Guard): Promise<Outcome> {
  if (!(await guard())) return { state: "stopped" };
  let answer: Response;
  try {
    answer = await api(held, `/repos/${ours.repo}/pulls`, { method: "POST", body: JSON.stringify({ title, body, head: ours.branch, base: ours.base, draft: true }) });
  } catch {
    return { state: "unknown", sent: true };
  }
  if (answer.status === 422) {
    const said = (await answer.json().catch(() => null)) as { message?: unknown; errors?: { message?: unknown }[] } | null;
    const detail = [said?.message, ...(said?.errors ?? []).map((each) => each.message)].filter((each): each is string => typeof each === "string").join("; ").slice(0, 300);
    return { state: "refused", why: "not_accepted", ...(detail ? { detail } : {}) };
  }
  if (answer.status !== 201) return writeRefused(answer.status);
  const made = factsOf(await answer.json().catch(() => null));
  if (!made) return { state: "unknown", sent: true };
  return readBack(held, ours.repo, made, { title, body, draft: true, state: "open" });
}

/** Reads one back after GitHub took a write to it: as written, not as written, or not known. */
async function readBack(held: Held, repo: string, written: PullFacts, want: Partial<Pick<PullFacts, "title" | "body" | "draft" | "state">>): Promise<Outcome> {
  const now = await readPull(held, repo, written.number);
  if (!isFacts(now)) return { state: "done", pull: written, check: "unconfirmed" };
  const differs = (Object.keys(want) as (keyof typeof want)[]).filter((key) => (key === "body" ? now.body.trimEnd() !== String(want.body).trimEnd() : now[key] !== want[key]));
  return { state: "done", pull: now, ...(differs.length > 0 ? { check: "differs" as const, differs } : { check: "confirmed" as const }) };
}

/**
 * Changes its title and text from `from` to `to`, where it is ours and they are still as `from`: already as `to`, it is
 * done and nothing is written (`already`); neither, someone else changed it, and nothing is written (`detail` says
 * which). Taking an update back is the same, the other way round. `from`, where not known yet (an update's first
 * try), is what is read: kept by `keep` before anything is written. The guard is asked after that, just before writing.
 */
export async function editPull(held: Held, ours: Ours, number: number, to: { title: string; body: string }, from: { title: string; body: string } | undefined, keep: (from: { title: string; body: string }) => Promise<void>, guard: Guard): Promise<Outcome> {
  const now = await readPull(held, ours.repo, number);
  if (!isFacts(now)) return now;
  const why = whyNot(now, ours);
  if (why) return { state: "refused", why, pull: now };
  const same = (one: { title: string; body: string }) => one.title === now.title && one.body.trimEnd() === now.body.trimEnd();
  if (same(to)) return { state: "done", pull: now, already: true, check: "confirmed" };
  const before = from ?? { title: now.title, body: now.body };
  if (!from) await keep(before);
  if (!same(before)) return { state: "refused", why: "changed", pull: now, detail: [before.title !== now.title ? "title" : "", before.body.trimEnd() !== now.body.trimEnd() ? "body" : ""].filter(Boolean).join(" and ") };
  if (!(await guard())) return { state: "stopped" };
  let answer: Response;
  try {
    answer = await api(held, `/repos/${ours.repo}/pulls/${number}`, { method: "PATCH", body: JSON.stringify({ title: to.title, body: to.body }) });
  } catch {
    return { state: "unknown", sent: true };
  }
  if (!answer.ok) return writeRefused(answer.status);
  return readBack(held, ours.repo, now, { title: to.title, body: to.body });
}

/**
 * Marks it ready for review (`draft` false), or back to a draft (true), where it is ours: already so, it is done and
 * nothing is written (`already`). GitHub does this only through its GraphQL API. The guard is asked just before writing.
 */
export async function setDraft(held: Held, ours: Ours, number: number, draft: boolean, guard: Guard): Promise<Outcome> {
  const now = await readPull(held, ours.repo, number);
  if (!isFacts(now)) return now;
  const why = whyNot(now, ours);
  if (why) return { state: "refused", why, pull: now };
  if (now.draft === draft) return { state: "done", pull: now, already: true, check: "confirmed" };
  if (!(await guard())) return { state: "stopped" };
  const mutation = draft ? "convertPullRequestToDraft" : "markPullRequestReadyForReview";
  let answer: Response;
  try {
    answer = await api(held, "/graphql", { method: "POST", body: JSON.stringify({ query: `mutation($id: ID!) { ${mutation}(input: { pullRequestId: $id }) { pullRequest { isDraft } } }`, variables: { id: now.node_id } }) });
  } catch {
    return { state: "unknown", sent: true };
  }
  if (!answer.ok) return writeRefused(answer.status);
  const said = (await answer.json().catch(() => null)) as { errors?: unknown[] } | null;
  // (GraphQL says what went wrong beside a 200: an error there is a refusal outright, nothing done.)
  if (!said) return { state: "unknown", sent: true };
  if (Array.isArray(said.errors) && said.errors.length > 0) return { state: "failed" };
  return readBack(held, ours.repo, now, { draft });
}

/** Takes back its opening: closes it, where it is ours (already closed, it is done; merged, or changed by someone else, it is not touched). The guard is asked just before writing. */
export async function closePull(held: Held, ours: Ours, number: number, guard: Guard): Promise<Outcome> {
  const now = await readPull(held, ours.repo, number);
  if (!isFacts(now)) return now;
  const why = whyNot(now, ours);
  if (why === "closed") return { state: "done", pull: now, already: true, check: "confirmed" };
  if (why) return { state: "refused", why, pull: now };
  if (!(await guard())) return { state: "stopped" };
  let answer: Response;
  try {
    answer = await api(held, `/repos/${ours.repo}/pulls/${number}`, { method: "PATCH", body: JSON.stringify({ state: "closed" }) });
  } catch {
    return { state: "unknown", sent: true };
  }
  if (!answer.ok) return writeRefused(answer.status);
  return readBack(held, ours.repo, now, { state: "closed" });
}
