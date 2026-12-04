/**
 * Asking for reviews of a pull request, in a person's name (RFC #243, docs/design/request-reviewers.zh-CN.md): the facts
 * a choice is made from, the one write and its taking back, and how a reviewer is known to be one this asked for.
 *
 * Nothing here decides who; the model does, from the facts. What is here only reads, sends one request, and tells
 * apart, reviewer by reviewer, one this request added from one that was there already, or that someone else added.
 */
import { isCommitId } from "../git-object-id";
import { githubFetch } from "./github-call";
const API = "https://api.github.com";

/** One GET of GitHub's API with what reads it (none: as anyone); "unreachable" where it could not be asked. */
export type Get = (path: string) => Promise<{ status: number; body: unknown; link?: string | null } | "unreachable">;

/** A reviewer named for a request: a person by login, or a team by slug. Logins and slugs are kept in lower case. */
export type Targets = { users: string[]; teams: string[] };
export const MAX_TARGETS = 10;
/** How many people are asked about whether they may be requested (the rest are said not to have been asked). */
export const MAX_REQUESTABLE = 15;
/** How far apart GitHub's clock and ours may be, as a request's events are looked for. */
export const SKEW_MS = 60_000;

export const lower = (each: unknown) => String(each ?? "").trim().replace(/^@/, "").toLowerCase();
const ok = (status: number) => status >= 200 && status < 300;

/**
 * Who owns each file by a CODEOWNERS file's text, as GitHub reads one: each line a pattern and its owners, the last line
 * that matches a file deciding it (a matching line with no owners leaves it unowned). Gives each owner and how many of
 * the files they own.
 */
export function codeowners(text: string, files: string[]): { owner: string; files: number }[] {
  const rules = text
    .split("\n")
    .map((line) => line.replace(/(^|\s)#.*$/, "").trim())
    .filter((line) => line !== "")
    .map((line) => {
      const [pattern, ...owners] = line.split(/\s+/);
      return { match: matcher(pattern), owners: owners.filter((each) => each.startsWith("@") || each.includes("@")).map((each) => each.replace(/^@/, "").toLowerCase()) };
    });
  const count = new Map<string, number>();
  for (const file of files) {
    let owners: string[] | undefined;
    for (const rule of rules) if (rule.match(file)) owners = rule.owners;
    for (const owner of owners ?? []) count.set(owner, (count.get(owner) ?? 0) + 1);
  }
  return [...count.entries()].map(([owner, n]) => ({ owner, files: n })).sort((a, b) => b.files - a.files || a.owner.localeCompare(b.owner));
}

/** A CODEOWNERS pattern as a test of a path (the gitignore-like rules GitHub follows, as far as owners go). */
export function matcher(pattern: string): (path: string) => boolean {
  let p = pattern;
  const anchored = p.startsWith("/") || p.replace(/\/$/, "").includes("/");
  p = p.replace(/^\//, "");
  const dir = p.endsWith("/");
  p = p.replace(/\/$/, "");
  // To a regular expression: ** any depth, * within one part, ? one character.
  let source = "";
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (c === "*" && p[i + 1] === "*") {
      // "**/" any number of leading parts; "/**" everything under; "**" anything.
      if (p[i + 2] === "/") (source += "(?:.*/)?", (i += 2));
      else (source += ".*", i++);
    } else if (c === "*") source += "[^/]*";
    else if (c === "?") source += "[^/]";
    else source += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  // A pattern names a file, or a directory and everything under it.
  const tail = dir ? "/.*" : "(?:/.*)?";
  const re = new RegExp(anchored ? `^${source}${tail}$` : `^(?:.*/)?${source}${tail}$`);
  return (path) => re.test(path);
}

/** What a pull request is, as far as asking for reviews goes. */
export type PullOf = { number: number; url: string; node_id: string; state: "open" | "closed"; merged: boolean; draft: boolean; author: string; author_id: number; base: { ref: string; sha: string } };

export function pullOf(body: unknown): PullOf | undefined {
  const b = body as Record<string, any> | null;
  if (!b || typeof b.number !== "number" || typeof b.html_url !== "string" || typeof b.node_id !== "string" || typeof b.user?.login !== "string" || !isCommitId(b.base?.sha)) return undefined;
  return { number: b.number, url: b.html_url, node_id: b.node_id, state: b.state === "closed" ? "closed" : "open", merged: b.merged === true || (b.merged_at !== null && b.merged_at !== undefined), draft: b.draft === true, author: lower(b.user.login), author_id: Number(b.user.id), base: { ref: String(b.base.ref ?? ""), sha: b.base.sha } };
}

/** Who is requested now, and who has reviewed. */
export type Standing = {
  users: string[];
  teams: string[];
  reviewed: string[];
  /** When each last reviewed (as GitHub says it submitted it): whether someone reviewed since they were asked goes by it. */
  reviewed_at?: Record<string, number>;
  /** A review was given whose author GitHub did not say: someone reviewed, it is not known who (and, where it says, when last). */
  reviewed_unknown?: true;
  reviewed_unknown_at?: number;
};

/** How many pages of a pull request's reviews are read; one with more than that is not known whole. */
const REVIEW_PAGES = 10;

/** Who is requested, and who has reviewed: read whole, every page; one not of the expected shape, or not read whole, is not known. */
export async function standingOf(get: Get, repo: string, number: number): Promise<Standing | "unreachable" | number> {
  const asked = await get(`/repos/${repo}/pulls/${number}/requested_reviewers`);
  if (asked === "unreachable") return "unreachable";
  if (!ok(asked.status)) return asked.status;
  const a = asked.body as { users?: unknown; teams?: unknown } | null;
  if (!a || !Array.isArray(a.users) || !Array.isArray(a.teams)) return "unreachable";
  // (Each one asked for, by who it is: one GitHub gives without saying who is not known, and nothing is taken of it.)
  const users = (a.users as any[]).map((each) => lower(each?.login));
  const teams = (a.teams as any[]).map((each) => lower(each?.slug));
  if (users.some((each) => !each) || teams.some((each) => !each)) return "unreachable";
  const reviewed = new Set<string>();
  const at: Record<string, number> = {};
  let unknown = false;
  let unknownAt = -Infinity;
  // (Whether GitHub pages these with a Link at all: once it has, a page without a next is the last.)
  let linked = false;
  for (let page = 1; ; page++) {
    const reviews = await get(`/repos/${repo}/pulls/${number}/reviews?per_page=100&page=${page}`);
    if (reviews === "unreachable") return "unreachable";
    if (!ok(reviews.status)) return reviews.status;
    if (!Array.isArray(reviews.body)) return "unreachable";
    // (A review whose author GitHub does not say is a review all the same: by someone not known.)
    for (const each of reviews.body as any[]) {
      const login = lower(each?.user?.login);
      // (When it was submitted, where GitHub says: one with none is taken as ever so late, so that it is never thought before.)
      const when = Date.parse(String(each?.submitted_at ?? ""));
      const time = Number.isFinite(when) ? when : Infinity;
      if (login) (reviewed.add(login), (at[login] = Math.max(at[login] ?? -Infinity, time)));
      else (unknown = true), (unknownAt = Math.max(unknownAt, time));
    }
    // Whole where GitHub says there is no next page; more than so many pages, not known whole.
    // Whole where GitHub says there is no next page (by its Link, where it gives one; by a page not full, where not).
    if (reviews.link) linked = true;
    const more = linked ? /<[^>]*>;\s*rel="next"/.test(reviews.link ?? "") : reviews.body.length === 100;
    if (!more) break;
    if (page >= REVIEW_PAGES) return "unreachable";
  }
  return { users, teams, reviewed: [...reviewed], reviewed_at: at, ...(unknown ? { reviewed_unknown: true as const, reviewed_unknown_at: unknownAt } : {}) };
}

/** The facts a choice of reviewers is made from (§3.1): read with whatever reads this repository here. */
export async function reviewerFacts(get: Get, repo: string, number: number): Promise<Record<string, unknown> | { error: string } | "unreachable"> {
  const pr = await get(`/repos/${repo}/pulls/${number}`);
  if (pr === "unreachable") return "unreachable";
  if (pr.status === 404) return { error: "there is no pull request of that number there" };
  const pull = ok(pr.status) ? pullOf(pr.body) : undefined;
  if (!pull) return "unreachable";
  const filed = await get(`/repos/${repo}/pulls/${number}/files?per_page=100`);
  if (filed === "unreachable" || !ok(filed.status) || !Array.isArray(filed.body)) return "unreachable";
  const changed = (filed.body as any[]).map((each) => ({ path: String(each?.filename ?? ""), changes: Number(each?.changes ?? 0) })).filter((each) => each.path).sort((a, b) => b.changes - a.changes);
  const files = changed.map((each) => each.path);
  // CODEOWNERS of the base, as it stood at the base's commit (a fork's pull request too: its base is here).
  let owners: { owner: string; files: number }[] = [];
  let ownersFrom: string | null = null;
  for (const path of [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"]) {
    const found = await get(`/repos/${repo}/contents/${path}?ref=${encodeURIComponent(pull.base.sha)}`);
    if (found === "unreachable") return "unreachable";
    if (found.status === 404) continue;
    const content = (found.body as { content?: unknown; encoding?: unknown } | null)?.content;
    if (!ok(found.status) || typeof content !== "string") return "unreachable";
    owners = codeowners(decodeBase64(content), files);
    ownersFrom = path;
    break;
  }
  // Who last changed the files changed most, on the base.
  const recent = new Map<string, number>();
  for (const { path } of changed.slice(0, 5)) {
    const commits = await get(`/repos/${repo}/commits?${new URLSearchParams({ path, sha: pull.base.sha, per_page: "10" })}`);
    if (commits === "unreachable" || !ok(commits.status) || !Array.isArray(commits.body)) continue;
    for (const each of commits.body as any[]) {
      const login = lower(each?.author?.login);
      if (!login || each?.author?.type === "Bot" || login.endsWith("[bot]")) continue;
      recent.set(login, (recent.get(login) ?? 0) + 1);
    }
  }
  const standing = await standingOf(get, repo, number);
  if (typeof standing !== "object") return "unreachable";
  // Whether each person named so far may be asked: the first few, the author never.
  const people = [...new Set([...owners.filter((each) => !each.owner.includes("/")).map((each) => each.owner), ...recent.keys()])].filter((each) => each !== pull.author);
  const requestable: Record<string, boolean | "not asked"> = {};
  for (const [at, login] of people.entries()) {
    if (at >= MAX_REQUESTABLE) {
      requestable[login] = "not asked";
      continue;
    }
    const seen = await get(`/repos/${repo}/assignees/${encodeURIComponent(login)}`);
    requestable[login] = seen !== "unreachable" && seen.status === 204 ? true : seen !== "unreachable" && seen.status === 404 ? false : "not asked";
  }
  return {
    number,
    url: pull.url,
    author: pull.author,
    state: pull.merged ? "merged" : pull.state,
    draft: pull.draft,
    base: pull.base,
    files: files.slice(0, 100),
    complete: files.length < 100,
    codeowners: owners,
    codeowners_from: ownersFrom,
    recent: [...recent.entries()].map(([login, commits]) => ({ login, commits })).sort((a, b) => b.commits - a.commits),
    requested: { users: standing.users, teams: standing.teams },
    reviewed: standing.reviewed,
    requestable,
  };
}

function decodeBase64(content: string): string {
  try {
    const bytes = Uint8Array.from(atob(content.replace(/\s/g, "")), (c) => c.charCodeAt(0));
    return new TextDecoder().decode(bytes);
  } catch {
    return "";
  }
}

/** A GET with a token, as `Get`. */
export function getWith(token: string | undefined): Get {
  return async (path) => {
    try {
      const response = await githubFetch(`${API}${path}`, { redirect: "manual", headers: { accept: "application/vnd.github+json", "user-agent": "always-on-agent", "x-github-api-version": "2022-11-28", ...(token ? { authorization: `Bearer ${token}` } : {}) }, signal: AbortSignal.timeout(20_000) }, { entry: "grant" });
      return { status: response.status, body: response.status === 204 ? null : await response.json().catch(() => null), link: response.headers.get("link") };
    } catch {
      return "unreachable";
    }
  };
}

/** What one write to a pull request's review requests came to. */
export type Sent = { state: "accepted"; at: number; body: unknown } | { state: "refused"; status: number; detail: string } | { state: "unauthorised" } | { state: "unknown" };

/** One write of review requests (POST to ask, DELETE to take back): sent once, never again here. */
export async function sendReviewers(token: string, repo: string, number: number, method: "POST" | "DELETE", targets: Targets): Promise<Sent> {
  let response: Response;
  try {
    response = await githubFetch(`${API}/repos/${repo}/pulls/${number}/requested_reviewers`, { method, redirect: "manual", headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "user-agent": "always-on-agent", "x-github-api-version": "2022-11-28", "content-type": "application/json" }, body: JSON.stringify({ reviewers: targets.users, team_reviewers: targets.teams }), signal: AbortSignal.timeout(20_000) }, { entry: "grant", credential: "personal" });
  } catch {
    return { state: "unknown" };
  }
  if (response.status === 401) return { state: "unauthorised" };
  // Turned down outright, by GitHub's own word (never a server error, nor a rate limit: those say nothing of whether it was taken).
  if (response.status === 403 || response.status === 404 || response.status === 422) {
    const body = (await response.json().catch(() => null)) as { message?: unknown; errors?: unknown } | null;
    const errors = Array.isArray(body?.errors) ? (body!.errors as any[]).map((each) => (typeof each === "string" ? each : String(each?.message ?? ""))).filter(Boolean) : [];
    if (response.status === 403 && /rate limit/i.test(String(body?.message ?? ""))) return { state: "unknown" };
    return { state: "refused", status: response.status, detail: [String(body?.message ?? ""), ...errors].filter(Boolean).join("; ").slice(0, 300) };
  }
  if (response.status === 200 || response.status === 201) return { state: "accepted", at: Date.now(), body: await response.json().catch(() => null) };
  return { state: "unknown" };
}

/** A review-request event of a pull request, as far as telling who asked for whom. */
export type ReviewEvent = { id: number; event: "review_requested" | "review_request_removed"; by: number; at: number; user?: string; team?: string };

/**
 * The pull request's review-request events from `since` on: complete only where they reach back that far (GitHub lists
 * them oldest first, in pages; the last pages are read).
 */
export async function eventsSince(get: Get, repo: string, number: number, since: number): Promise<{ events: ReviewEvent[]; complete: boolean } | "unreachable"> {
  const first = await get(`/repos/${repo}/issues/${number}/events?per_page=100`);
  if (first === "unreachable" || !ok(first.status) || !Array.isArray(first.body)) return "unreachable";
  const last = Number(/<[^>]*[?&]page=(\d+)[^>]*>;\s*rel="last"/.exec(first.link ?? "")?.[1] ?? 1);
  const pages: unknown[][] = [];
  let complete = true;
  if (last <= 1) pages.push(first.body as unknown[]);
  else {
    // From the last page back, until one begins before `since` (or the first page is reached).
    complete = false;
    for (let page = last; page >= 1 && page > last - 5; page--) {
      const got = page === 1 ? first : await get(`/repos/${repo}/issues/${number}/events?per_page=100&page=${page}`);
      if (got === "unreachable" || !ok(got.status) || !Array.isArray(got.body)) return "unreachable";
      pages.unshift(got.body as unknown[]);
      const oldest = Date.parse(String((got.body as any[])[0]?.created_at ?? ""));
      if (page === 1 || (Number.isFinite(oldest) && oldest < since)) {
        complete = true;
        break;
      }
    }
  }
  const events: ReviewEvent[] = [];
  for (const each of pages.flat() as any[]) {
    if (each?.event !== "review_requested" && each?.event !== "review_request_removed") continue;
    const at = Date.parse(String(each.created_at ?? ""));
    // (One without its id or its time cannot be placed: the reading is not whole. One without who did it is no one's.)
    if (!Number.isFinite(at) || !Number.isSafeInteger(each.id)) {
      complete = false;
      continue;
    }
    const raw = Number(each.review_requester?.id ?? each.actor?.id);
    const by = Number.isSafeInteger(raw) ? raw : -1;
    if (at < since) continue;
    // (One that names neither whom nor which team cannot be placed against anyone: the reading is not whole.)
    if (!each.requested_reviewer?.login && !each.requested_team?.slug) {
      complete = false;
      continue;
    }
    events.push({ id: each.id, event: each.event, by, at, ...(each.requested_reviewer?.login ? { user: lower(each.requested_reviewer.login) } : {}), ...(each.requested_team?.slug ? { team: lower(each.requested_team.slug) } : {}) });
  }
  return { events: events.sort((a, b) => a.at - b.at || a.id - b.id), complete };
}

/** How one target of a request stands (§2 I6): this request's own, there by other means, or not known. */
export type Attributed = { as: "ours"; event: number; at: number } | { as: "satisfied"; why: "before" | "someone_else" } | { as: "unknown"; why: "no_event" | "unclear" | "incomplete" | "no_answer" | "not_listed" } | { as: "not_there" };

/**
 * Attributes each target of one accepted request, by the review_requested events in the window it was sent in: ours only
 * where the one such event for it there is the person's own and no one else asked for it then. `present`: who is
 * requested as GitHub answered the request (a target not there was not added at all).
 */
export function attribute(targets: Targets, before: Targets, present: Targets | undefined, read: { events: ReviewEvent[]; complete: boolean }, account: number, window: { from: number; to: number }): { users: Record<string, Attributed>; teams: Record<string, Attributed> } {
  const one = (kind: "user" | "team", target: string, was: string[], now: string[] | undefined): Attributed => {
    if (was.includes(target)) return { as: "satisfied", why: "before" };
    // (GitHub's answer not read: who it lists is not known, so nothing is said to be ours, or to be gone.)
    if (!now) return { as: "unknown", why: "no_answer" };
    const about = read.events.filter((each) => each[kind] === target);
    const inWindow = about.filter((each) => each.event === "review_requested" && each.at >= window.from - SKEW_MS && each.at <= window.to + SKEW_MS);
    const mine = inWindow.filter((each) => each.by === account);
    // (Someone else's only where GitHub says who: one whose actor is not said is no one's, and leaves it not known.)
    const others = inWindow.filter((each) => each.by !== account && each.by !== -1);
    const nobody = inWindow.filter((each) => each.by === -1);
    if (nobody.length > 0) return { as: "unknown", why: "unclear" };
    if (!read.complete) return { as: "unknown", why: "incomplete" };
    // A team asked for and then put in its members' place by GitHub's own assignment: there, but not as this request left it.
    // (Only where members were seen put in its place by the one who took the team off, just then: otherwise it was taken off,
    // and that is not known to be assignment.)
    // A team not in what GitHub answered with, though asked: only that, seen (whether GitHub put its members in its place is
    // not told in v1): not known to be anyone's, never taken back.
    if (kind === "team" && !now.includes(target) && (mine.length > 0 || others.length > 0)) return { as: "unknown", why: "not_listed" };
    // (Not in what GitHub answered the request with: not added by it, whatever events say.)
    if (!now.includes(target)) return mine.length === 0 && others.length === 0 ? { as: "not_there" } : { as: "unknown", why: "unclear" };
    if (mine.length === 1 && others.length === 0) return { as: "ours", event: mine[0].id, at: mine[0].at };
    if (mine.length === 0 && others.length > 0) return { as: "satisfied", why: "someone_else" };
    return mine.length === 0 ? { as: "unknown", why: "no_event" } : { as: "unknown", why: "unclear" };
  };
  return {
    users: Object.fromEntries(targets.users.map((each) => [each, one("user", each, before.users, present?.users)])),
    teams: Object.fromEntries(targets.teams.map((each) => [each, one("team", each, before.teams, present?.teams)])),
  };
}

/** Who is requested, as a pull request GitHub answered with says. */
export function presentOf(body: unknown): Targets | undefined {
  // (An answer whose lists cannot be read says nothing of who is listed: that is not known, never an empty list.)
  const b = body as { requested_reviewers?: unknown; requested_teams?: unknown } | null;
  if (!b || typeof b !== "object" || !Array.isArray(b.requested_reviewers) || !Array.isArray(b.requested_teams)) return undefined;
  // (Nor is one entry not read dropped, as if it were not there: the whole list is then not read.)
  const names = (list: any[], field: "login" | "slug") => (list.every((each) => typeof each?.[field] === "string" && each[field] !== "") ? list.map((each) => lower(each[field])) : undefined);
  const users = names(b.requested_reviewers, "login");
  const teams = names(b.requested_teams, "slug");
  return users && teams ? { users, teams } : undefined;
}

/**
 * Which of this request's own targets may be taken back now (§2 I7): still requested, not reviewed, and nothing about them
 * since this request's own event. Each other one with why not.
 */
export function takeBack(ours: { users: Record<string, number>; teams: Record<string, number> }, now: Standing, read: { events: ReviewEvent[]; complete: boolean }): { remove: Targets; kept: { target: string; why: "reviewed" | "not_requested" | "changed_since" | "incomplete" }[] } {
  const remove: Targets = { users: [], teams: [] };
  const kept: { target: string; why: "reviewed" | "not_requested" | "changed_since" | "incomplete" }[] = [];
  const check = (kind: "user" | "team", target: string, event: number, list: string[], into: string[]) => {
    const name = kind === "team" ? `team:${target}` : target;
    const ownAt = read.events.find((each) => each.id === event)?.at;
    if (!read.complete || ownAt === undefined) return kept.push({ target: name, why: "incomplete" });
    // (Reviewed since this request asked them: someone asked again for a review after one, may be taken back.)
    const since = (when: number | undefined) => when !== undefined && when >= ownAt;
    if (kind === "user" && (since(now.reviewed_at?.[target] ?? (now.reviewed.includes(target) ? Infinity : undefined)) || (now.reviewed_unknown && since(now.reviewed_unknown_at ?? Infinity)))) return kept.push({ target: name, why: "reviewed" });
    if (!list.includes(target)) return kept.push({ target: name, why: "not_requested" });
    if (read.events.some((each) => each[kind] === target && each.id !== event && (each.at > ownAt || (each.at === ownAt && each.id > event)))) return kept.push({ target: name, why: "changed_since" });
    into.push(target);
  };
  for (const [target, event] of Object.entries(ours.users)) check("user", target, event, now.users, remove.users);
  for (const [target, event] of Object.entries(ours.teams)) check("team", target, event, now.teams, remove.teams);
  return { remove, kept };
}
