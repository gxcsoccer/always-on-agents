import { discoverRepositories, discoveryAsked } from "./github-discovery";
import { teamWorkflowsEnabled } from "../env";
import { chatReadEntry, discloseGithubRead, discussionReadEntry, githubDispatch, githubDispatchMode, permitsGithubRead, permitsInstallationRead } from "./github-dispatch";
import { approvedRoute, type RequestedWrite } from "./github-approved-write";
import { proposeOperation, resumeOperation } from "./github-propose-operation";
/**
 * Reading a repository's issues, pull requests and files for whoever asks (RFC #170).
 *
 * With what may read it here: nothing, for a repository anyone may read; the organisation's own
 * installation, in a chat set up for it (under that very link); otherwise the asker's own GitHub
 * authorisation, in their private chat with the agent or in a chat that is the organisation's own,
 * for a repository they named themselves. What is read is said where it was asked, and only while
 * what it was read under stands (see `identified`, and readHolds in github-grant.ts).
 */
import { bindingVerdict, membershipVerdict, personalVerdict, repositoryVerdict, type AuthoritySource } from "./github-scheduled-authority";
import { type CallMeta, githubFetch } from "./github-call";
import { type Scope, scopeName } from "../events";
import type { Env } from "../env";
import { registry } from "../registry";
import { standsInChat } from "./feishu-docs";
import { githubTokenFor, installationAllows, linkedNow } from "./github-app";
import { chatLendCondition } from "./github-lend";
import { discussionStands } from "./github";
import { ciFacts } from "./github-ci";
import { type Get, getWith, reviewerFacts } from "./github-reviewers";
import { publicRepoId, groupPublicBody, inlineReviewComments, publicContentPath, withoutIssueFields } from "./github-public";
import { searchOf } from "./github-search";
import { publicReader } from "./github-read-identity";
import { classifyRest, type Place } from "./github-policy";
import { labelPath } from "./github-edits";
import { type GithubGrant, type ReadAnswer, grantHolds, grantName, readAnswer, writeThrough, headersFor, READ_COMMENTS, readCondition, readPaths, type ReadAsked, redirectUri, reposIn, repositoryOf, setUp } from "./github-grant";
import type { ConnectorTool, GrantBasis, ProbeContext, ReminderGrant, ToolContext } from "./types";

const API = "https://api.github.com";
const LATER = "GitHub could not be asked just now; nothing was read. The person can ask again in a little while";
// (Where this system stopped before asking GitHub anything (RFC #257 / #256 R7.3): said as that, never as GitHub's refusal.)
const STOPPED_HERE =
  "This system stopped the operation before reading anything: it could not confirm just now everything a read in the person's name needs (that the request still stands as theirs, that they are still in this chat, how their authorisation stands). The requested content was not read, and GitHub did not refuse it. Tell them so in those terms, e.g. \"我这边暂时没能确认，还没去读；过一会儿再试一次\", not that GitHub refused or that they lack access";
// (The steps that are this system's own, before GitHub is asked.)
const OWN_STEPS = new Set(["authorisation", "chat app", "chat link", "chat", "identity", "invitation"]);
/** Said the same of every repository that cannot be read here, whatever the reason: whether there is such a repository, and whether it is the organisation's, is not told this way. */
const UNREADABLE = "that repository cannot be read from here: it is not public, and it cannot be read here with anything the person has. Nothing was read";
/** How much of a body, a comment or a file is given back, and of the whole answer. */
const MAX_TEXT = 20_000;
/** Said where a repository's name means another repository now than it did earlier in the same request (RFC #257 §2.2). */
export const NOW_ANOTHER = "that name now means a different repository than it did earlier in this request, so nothing was done with it. Ask the person which repository they mean";
/** Said where the message a request rests on was taken back or changed (RFC #257 §4.2, §4.3). */
export const STEERED = "the message this request rests on was taken back or changed since, so nothing was done in the person's name. If they still want it, they can ask again";
const MAX_ANSWER = 60_000;
const MAX_ENTRIES = 300;

const clip = (text: unknown) => {
  const whole = typeof text === "string" ? text : "";
  return whole.length > MAX_TEXT ? `${whole.slice(0, MAX_TEXT)}\n…(cut; ${whole.length - MAX_TEXT} more characters)` : whole;
};
const labelsOf = (raw: unknown): string[] =>
  Array.isArray(raw)
    ? raw
        .map((each) =>
          typeof each === "string"
            ? each
            : typeof (each as { name?: unknown } | null)?.name === "string"
              ? (each as { name: string }).name
              : "",
        )
        .filter(Boolean)
    : [];
function rateLimited(answer: Pick<ReadAnswer, "retryAt">, step: string) {
  const minutes = answer.retryAt ? Math.max(1, Math.ceil((answer.retryAt - Date.now()) / 60_000)) : undefined;
  return { error: `GitHub rate limited this request. Try again in ${minutes ? `about ${minutes} minute${minutes === 1 ? "" : "s"}` : "a little while"}. No new authorisation is needed.`, [ENDED]: `later: ${step}` };
}
const ok = (status: number) => status >= 200 && status < 300;
/** How a read ended, in a word of a fixed few, for the operator's audit (see `outcome`): kept off what the model is given. */
const ENDED = Symbol("ended");
/** Every way a read is said to have ended, whole (the steps and reasons below, and a status number GitHub answered with). */
const OUTCOMES = new RegExp(
  `^(?:read|error|exception|refused: answer 403 (?:anonymous|person|installation)|file content unavailable|waiting: authorisation|unreadable: (?:chat link elsewhere|place|not set up|chat app|not named|not the organisation's|no_access|unauthorised|name moved|withdrawn|paused|not granted)|later: (?:repository|chat app|public probe|public read|chat link|installation token|installation read|chat|authorisation|identity|invitation|grant later|grant unreachable|answer \\d{3} (?:anonymous|installation|person)(?: (?:cannot be searched|type required|other|rate limited))?))$`,
);
/**
 * Not known just now. Which step it was is logged for whoever operates this (no words of what was asked or read), so
 * that one "not just now" can be told from another; the model is told only what it was told before, since a step
 * can say something of a repository the asker has not yet been shown to be able to read.
 */
const later = (step: string) => (console.log(JSON.stringify({ event: "github_read_later", step })), { error: OWN_STEPS.has(step) ? STOPPED_HERE : LATER, [ENDED]: `later: ${step}` });
/** Turned down, said the same whatever the reason; which reason it was is told only to the operator. */
const refuse = (why: string) => ({ error: UNREADABLE, [ENDED]: `unreadable: ${why}` });

/**
 * Which of GitHub's known reasons a refused search (422) was, as one of a fixed few words; any other, "other". Taken
 * from its messages one by one, as GitHub begins them (what GitHub says can quote the query, so nothing of it is kept,
 * and words of the query are not taken for a reason).
 */
function whyRefused(body: unknown): string {
  const errors = (body as { errors?: unknown } | null)?.errors;
  const said = [(body as { message?: unknown } | null)?.message, ...(Array.isArray(errors) ? errors.map((each) => (each as { message?: unknown } | null)?.message) : [])].filter((each): each is string => typeof each === "string");
  if (said.some((each) => each.startsWith("The listed users and repositories cannot be searched"))) return "cannot be searched";
  // (Outside what it quotes, in double quotes: that can be the query.)
  if (said.some((each) => /\bis:issue\b.*\bis:pull-request\b/.test(each.replace(/"[^"]*"/g, "")))) return "type required";
  return "other";
}

/** What GitHub answered, as given back to the model: the parts that say what is there, and plainly where something of it could not be had. */
function shaped(repo: string, asked: ReadAsked, answers: ReadAnswer[], by: "anonymous" | "installation" | "person"): Record<string, unknown> {
  const [first, second] = answers;
  const held = asked.what === "search" ? answers.find((each) => each.limited) : first.limited ? first : undefined;
  if (held) return rateLimited(held, `answer ${held.status} ${by} rate limited`);
  if (asked.what !== "api" && (asked.what === "search" ? answers : [first]).some((answer) => answer.status === 403)) {
    return { error: "GitHub refused this read (403). It gave no rate-limit indication; nothing was read.", [ENDED]: `refused: answer 403 ${by}` };
  }
  // (As GitHub answered it, within the answer's bounds: what it is, the model reads; how it is read is decided above.)
  if (asked.what === "api") {
    if (first.status === 404 || first.status === 410) return { error: "GitHub has nothing at that path, or it is not visible with what reads it here" };
    // (A redirect, such as the one a job's log answers with to its download, is not followed: what it points to is not read here.)
    if (first.status >= 300 && first.status < 400) return { error: "GitHub answered with a redirect (a log or archive download, say), which is not followed here; nothing was read. A failed job's failing steps can be read with github_read what \"ci\"" };
    // (Turned away for good, as GitHub says why: said, not "try again". Slowed down or failing: later.)
    if (!first.limited && (first.status === 401 || first.status === 403 || first.status === 422)) {
      const said = String((first.body as { message?: unknown } | null)?.message ?? "").slice(0, 200);
      if (!(first.status === 403 && /rate limit|abuse/i.test(said))) return { error: `GitHub refused that read (${first.status}${said ? `: ${said}` : ""}); nothing was read. Asking again the same way will not change it` };
    }
    if (!ok(first.status)) return later(`answer ${first.status} ${by}`);
    // (Only JSON is read: an answer that is not is not passed on as anything.)
    if (first.body === null && first.status !== 204) return { error: "GitHub's answer at that path is not JSON, which is not read here; nothing was read" };
    return { by, status: first.status, body: first.body };
  }
  // A search asked as two is not found only where neither was; one half not answered is not known.
  if (asked.what === "search" && answers.every((each) => each.status === 404 || each.status === 410)) return { error: "nothing was found" };
  if (asked.what !== "search" && (first.status === 404 || first.status === 410)) return { error: asked.what === "file" ? "there is no such file there" : asked.what === "issue" ? "there is no issue or pull request of that number there" : "nothing was found" };
  const body = first.body as Record<string, any> | null;
  if (asked.what === "search") {
    // (One answer, or two where it was asked as one of issues and one of pull requests: all of them, or nothing.)
    const refused = answers.find((each) => !ok(each.status));
    if (refused) return later(`answer ${refused.status} ${by}${refused.status === 422 ? ` ${whyRefused(refused.body)}` : ""}`);
    const bodies = answers.map((each) => each.body as Record<string, any> | null);
    const halves = bodies.every((each) => Array.isArray(each?.items)) ? bodies.map((each) => each!.items as any[]) : undefined;
    // Rows of this repository only: GitHub may answer with more than was asked for. Where it did, or said less
    // than a whole answer, the search is not said to have been read whole, and its count is not given.
    if (!halves || halves.flat().some((each) => typeof each?.repository_url !== "string")) return { error: "GitHub's answer to this search could not be read; it is not known what there is" };
    const own = halves.map((half) => half.filter((each) => each.repository_url.toLowerCase() === `${API}/repos/${repo}`));
    const elsewhere = own.some((half, at) => half.length !== halves[at].length);
    // Asked as two (issues, then pull requests): each half only of its own kind, and nothing in both. Where GitHub
    // answered otherwise, each of this repository's rows is kept once, put with its own kind, and no count is added
    // up, nor is it said to be whole.
    const strayed = own.length === 2 && (own[0].some((each) => each.pull_request) || own[1].some((each) => !each.pull_request) || new Set(own.flat().map((each) => each.number)).size !== own[0].length + own[1].length);
    const once = strayed ? [...new Map(own.flat().map((each) => [each.number, each])).values()] : own.flat();
    const items = strayed ? [...once.filter((each) => !each.pull_request), ...once.filter((each) => each.pull_request)] : once;
    const mixed = elsewhere || strayed;
    const counted = bodies.every((each) => Number.isSafeInteger(each!.total_count) && (each!.total_count as number) >= 0);
    const total = counted ? bodies.reduce((sum, each) => sum + (each!.total_count as number), 0) : undefined;
    // Whole only where each was read whole.
    const complete = !mixed && counted && bodies.every((each) => each!.incomplete_results === false && (each!.items as any[]).length >= (each!.total_count as number));
    return {
      repo,
      ...(mixed || total === undefined ? {} : { total }),
      complete,
      ...(complete ? {} : { note: "not every match was read (there are more than one page, or GitHub did not answer whole): what is listed is not all there is" }),
      ...(answers.length > 1 ? { order: "issues first, then pull requests; not ranked together" } : {}),
      items: items.map((each) => {
        const labels = labelsOf(each.labels);
        return {
          number: each.number,
          title: each.title,
          state: each.state,
          pull_request: Boolean(each.pull_request),
          ...(labels.length ? { labels } : {}),
          url: each.html_url,
          updated_at: each.updated_at,
        };
      }),
    };
  }
  if (!ok(first.status)) return later(`answer ${first.status} ${by}`);
  if (asked.what === "issue") {
    const comments = second && ok(second.status) && Array.isArray(second.body) ? (second.body as any[]) : undefined;
    const labels = labelsOf(body?.labels);
    return {
      repo,
      number: body?.number,
      title: body?.title,
      state: body?.state,
      pull_request: Boolean(body?.pull_request),
      ...(labels.length ? { labels } : {}),
      url: body?.html_url,
      author: body?.user?.login,
      body: clip(body?.body),
      ...(comments
        ? { comments: comments.map((each) => ({ author: each.user?.login, at: each.created_at, body: clip(each.body) })), ...(comments.length >= READ_COMMENTS ? { note: `only the first ${READ_COMMENTS} comments are given` } : {}) }
        : { comments_error: second?.limited ? rateLimited(second, "").error : "its comments could not be read just now; there may be some" }),
    };
  }
  if (Array.isArray(body)) {
    const entries = body.slice(0, MAX_ENTRIES).map((each: any) => ({ name: each.name, type: each.type }));
    return { repo, path: (asked as { path: string }).path, entries, ...(body.length > MAX_ENTRIES ? { note: `only the first ${MAX_ENTRIES} of ${body.length} entries are given` } : {}) };
  }
  const inline = body?.encoding === "base64" && typeof body.content === "string" && (body.content !== "" || body.size === 0);
  if (!inline) return { repo, path: body?.path, size: body?.size, text_error: "this file's text was not given back (it may be too large to read this way); nothing of it was read", [ENDED]: "file content unavailable" };
  const text = new TextDecoder().decode(Uint8Array.from(atob(body.content.replace(/\s/g, "")), (c) => c.charCodeAt(0)));
  return { repo, path: body.path, size: body.size, text: clip(text) };
}

/** No answer bigger than this goes back whole: comments, search items, then the body, are cut first. */
function bounded(answer: Record<string, unknown>): Record<string, unknown> {
  let shown = answer;
  while (JSON.stringify(shown).length > MAX_ANSWER && Array.isArray(shown.comments) && shown.comments.length > 0) {
    shown = { ...shown, comments: (shown.comments as unknown[]).slice(0, -1), note: "not all of its comments are given: the answer would be too long" };
  }
  if (JSON.stringify(shown).length > MAX_ANSWER && Array.isArray(shown.items) && shown.items.length > 0) {
    const items = [...(shown.items as unknown[])];
    const note = "not every match was shown: the answer would be too long (narrow the search to read the rest)";
    while (items.length > 0 && JSON.stringify({ ...shown, complete: false, note, items }).length > MAX_ANSWER) {
      items.pop();
    }
    if (items.length > 0) shown = { ...shown, complete: false, note, items };
  }
  if (JSON.stringify(shown).length > MAX_ANSWER && typeof shown.body === "string") shown = { ...shown, body: `${shown.body.slice(0, MAX_ANSWER / 2)}\n…(cut)` };
  // (Whatever else is too long: given back as not readable whole, rather than past what the model is given.)
  return JSON.stringify(shown).length > MAX_ANSWER ? { repo: shown.repo, error: "what was read is too long to give back whole; ask for less (a narrower search, a file, a directory further down)" } : shown;
}

/** Reads with a token GitHub is asked with as it is, or with none. */
async function readWith(token: string | undefined, paths: string[], audit?: Pick<CallMeta, "credential" | "context">): Promise<ReadAnswer[] | "unreachable"> {
  const answers: ReadAnswer[] = [];
  for (const path of paths) {
    try {
      const answer = await githubFetch(`${API}${path}`, { redirect: "manual", headers: token ? headersFor(token) : { accept: "application/vnd.github+json", "user-agent": "always-on-agent", "x-github-api-version": "2022-11-28" }, signal: AbortSignal.timeout(20_000) }, { entry: "brain", ...(audit?.credential ? { credential: audit.credential } : {}), ...(audit?.context ? { context: audit.context } : {}) });
      // (Whether GitHub is holding it off, by its own headers: the one classifier both read paths share.)
      const result = await readAnswer(answer);
      answers.push(result);
      if (result.limited) break;
    } catch {
      return "unreachable";
    }
  }
  return answers;
}

function askedOf(args: Record<string, unknown>): ReadAsked | string {
  const what = String(args.what ?? "");
  if (what === "search") {
    const query = String(args.query ?? "").trim();
    return query.length > 200 ? "the search is too long" : { what, query };
  }
  if (what === "reviewers" || what === "ci") {
    const number = Number(args.number);
    return Number.isSafeInteger(number) && number > 0 ? { what, number } : "say which pull request, by its number";
  }
  if (what === "issue") {
    const number = Number(args.number);
    return Number.isSafeInteger(number) && number > 0 ? { what, number } : "say which issue or pull request, by its number";
  }
  if (what === "file") {
    const path = String(args.path ?? "").trim().replace(/^\/+|\/+$/g, "");
    if (path.split("/").some((part) => part === "..")) return "give the file's path within the repository";
    const ref = typeof args.ref === "string" && args.ref.trim() ? args.ref.trim() : undefined;
    return { what, path, ...(ref ? { ref } : {}) };
  }
  if (what === "api") return apiAsked(String(args.repo ?? ""), args.path);
  return "say what to read: search, issue, file, ci or reviewers";
}

/**
 * A read of one repository as `github_api` asks it (RFC #257 §8.1): a GET path of that repository that the policy
 * classifies as a read, and nothing else (no other repository, no write, nothing it cannot place).
 */
export function apiAsked(repoGiven: string, pathGiven: unknown): ReadAsked | string {
  const repo = repoGiven.trim().toLowerCase();
  const path = canonicalPath(pathGiven);
  if (!path) return "give the API path plainly, beginning with /repos/owner/name/ (no encoded slashes or dots, no empty or dot parts); nothing was read";
  const found = classifyRest("GET", path);
  if (!found.ok || found.op.tier !== "read") return "that is not a read the policy knows; nothing was read";
  if (found.op.repo !== repo) return "the path has to be of the repository named; nothing was read";
  // A comparison can name its other side in another repository of the same fork network (owner:branch, or
  // owner:repo:branch): that would be a read of that one. Only one of this repository's own refs on both sides.
  if (/^\/repos\/[^/]+\/[^/]+\/compare\//i.test(path) && /:|%3a/i.test(path.split("?")[0]!)) return "a comparison is read only between refs of the repository named (no owner: on either side); nothing was read";
  return { what: "api", path };
}

/**
 * One API path, the very one that is authorised and then sent (RFC #257 §8.1): it is what `new URL` makes of it on
 * api.github.com, and only where that is exactly what was given, so no normalisation between the check and the send
 * can point it elsewhere. Undefined for anything ambiguous: another origin, encoded slashes, dots or backslashes, empty
 * or dot parts, a fragment, whitespace or control characters.
 */
export function canonicalPath(given: unknown): string | undefined {
  if (typeof given !== "string") return undefined;
  const path = given.trim();
  if (!path.startsWith("/") || path.startsWith("//") || path.length > 2_000) return undefined;
  if (/[\s#\\]|[\u0000-\u001f\u007f]/.test(path)) return undefined;
  const [pathname] = path.split("?");
  // (Encoded slashes, dots and backslashes are refused in the path's segments only: a query's values may carry them, as a ref like feature/ui does.)
  if (/%(?:2e|2f|5c|00)/i.test(pathname!) || /%00/.test(path)) return undefined;
  if (pathname!.split("/").slice(1).some((part) => part === "" || part === "." || part === "..")) return undefined;
  let url: URL;
  try {
    url = new URL(path, "https://api.github.com");
  } catch {
    return undefined;
  }
  if (url.origin !== "https://api.github.com") return undefined;
  const canonical = url.pathname + url.search;
  return canonical === path ? canonical : undefined;
}

/**
 * How a repository would be read in a place, by what that place can read it with, asked now (RFC #236): as anyone (it is
 * public); under this chat's link to it; not here at all (the chat is linked to it otherwise); or only with someone's own
 * authorisation. "undetermined" where that cannot be found out just now: never taken as any of the others. The one
 * answer for a read here, a reminder being set, and work being handed over.
 */
export type ReadingIdentity =
  | { kind: "public"; repository: Awaited<ReturnType<typeof repositoryOf>>; /** GitHub's number for it, as a stranger's look found it, where it is no installation's. */ id?: number }
  | { kind: "chat-bound"; repository: Exclude<Awaited<ReturnType<typeof repositoryOf>>, "unknown" | "not_connected">; link: { under: string; since: number; repo_id?: number; installation?: string } }
  | { kind: "chat-elsewhere"; repository: Awaited<ReturnType<typeof repositoryOf>> }
  | { kind: "personal"; repository: Exclude<Awaited<ReturnType<typeof repositoryOf>>, "unknown"> }
  | { kind: "undetermined"; step: string; limit?: Pick<ReadAnswer, "retryAt"> };

function connectedRepository(env: Env, tenant: string, repo: string) {
  return repositoryOf(env, tenant, repo, env.GITHUB_APP_ID || env.GITHUB_APP_PRIVATE_KEY ? "read" : "write").catch(() => "unknown" as const);
}

export async function readingIdentity(env: Env, scope: Scope, repo: string, connected?: Awaited<ReturnType<typeof repositoryOf>>, verifyPublicName = false): Promise<ReadingIdentity> {
  const repository = connected ?? await connectedRepository(env, scope.tenant, repo);
  if (repository === "unknown") return { kind: "undetermined", step: "repository" };
  let probedId: number | undefined;
  // One anyone may read: read as anyone, whoever asks, wherever.
  const open =
    repository !== "not_connected"
      ? !repository.private
      : await (async () => {
          const probe = await readWith(undefined, [`/repos/${repo}`]);
          if (probe === "unreachable") return "later" as const;
          const [answer] = probe;
          if (answer.limited) return { retryAt: answer.retryAt };
          if (answer.status === 200) {
            const body = answer.body as { private?: unknown; id?: unknown } | null;
            if (verifyPublicName) { probedId=publicRepoId(body,repo); return probedId!==undefined; }
            if (typeof body?.id === "number") probedId = body.id;
            return body?.private === false;
          }
          return answer.status === 404 || answer.status === 401 ? false : ("later" as const);
        })();
  if (typeof open === "object") return { kind: "undetermined", step: "public probe", limit: open };
  if (open === "later") return { kind: "undetermined", step: "public probe" };
  if (open) return { kind: "public", repository, ...(probedId !== undefined ? { id: probedId } : {}) };
  // Not public. A chat set up for it reads under that very link, and only where it stands; only one with no link at all goes on to the person's own.
  if (scope.kind === "chat" && repository !== "not_connected") {
    const link = await linkedNow(env, scopeName(scope), repo).catch(() => "unknown" as const);
    if (link === "unknown") return { kind: "undetermined", step: "chat link" };
    if (link === "no") return { kind: "chat-elsewhere", repository };
    if (typeof link === "object") return { kind: "chat-bound", repository, link };
  }
  return { kind: "personal", repository };
}

/**
 * What a timer set now may read one repository with (RFC #257 §24.5), from how it would be read here now (`identity`):
 * the repository by its number, and the one identity it is to be read with. Anyone's (public): by the number found.
 * Under this chat's link: that link's version and its installation (none known: nothing granted). The setter's own:
 * proved able to read it, now, with their authorisation (sees), and that authorisation's account, generation and
 * mark. "later": not to be found out just now; "no": not to be granted.
 */
export async function reminderGrant(env: Env, scope: Scope, origin: Record<string, string>, setter: string, place: string | null, repo: string, identity: ReadingIdentity): Promise<ReminderGrant | "later" | "no"> {
  const item = (repoId: number, basis: GrantBasis): ReminderGrant => ({ repo: repo.toLowerCase(), repo_id: repoId, basis, setter, place, actions: ["read"] });
  if (identity.kind === "undetermined") return "later";
  if (identity.kind === "public") {
    const id = typeof identity.repository === "object" ? identity.repository.id : identity.id;
    return id === undefined ? "later" : item(id, { kind: "anonymous" });
  }
  if (identity.kind === "chat-bound") {
    // (By the link's own record: the number and installation it was made for. Without them, or not this repository's: nothing granted.)
    const { link } = identity;
    if (link.repo_id === undefined || !link.installation || link.repo_id !== identity.repository.id) return "no";
    return item(link.repo_id, { kind: "chat-bound", under: link.under, installation: link.installation });
  }
  if (identity.kind !== "personal" || identity.repository === "not_connected") return "no";
  const app = await registry(env).feishuApp(origin.app_id ?? "").catch(() => "unreachable" as const);
  if (app === "unreachable") return "later";
  if (!app || app.tenant !== scope.tenant || !origin.tenant_key) return "no";
  const owner = await grantName({ tenant: scope.tenant, chat_app_id: app.app_id, tenant_key: origin.tenant_key, open_id: setter });
  if (teamWorkflowsEnabled(env)) await registry(env).indexWorkflowPlace(scopeName(scope),[],[owner]);
  const grant = env.GITHUB_GRANTS.getByName(owner);
  const sees = await grant.sees(repo, identity.repository.id, true).catch(() => "unreachable" as const);
  if (sees === "later" || sees === "unreachable") return "later";
  if (typeof sees !== "object") return "no";
  return item(identity.repository.id, { kind: "personal", account: sees.account, login: sees.login, generation: sees.generation, mark: sees.mark });
}

// A linked chat needs only Pull requests and Checks to list checks. Ask for its read-only Actions
// token once, and only if a failed check points to a job. Missing access keeps the check visible.
function installationJobs(env: Env, tenant: string, repo: string, only?: string, repoId?: number): Get {
  let credential: ReturnType<typeof githubTokenFor> | undefined;
  return async (path) => {
    // (Where the identity it is read with names its installation: a token of that one alone, and seen to be; none, and
    // the jobs are not read: the checks' summary is all there is.)
    credential ??= githubTokenFor(env, tenant, repo, "actions", only, repoId);
    const token = await credential.catch(() => "unreachable" as const);
    if (token === "unreachable") return token;
    if (token && only !== undefined && token.installation !== only) return { status: 403, body: null };
    return token ? getWith(token.token)(path) : { status: 403, body: null };
  };
}

/** A repository conversation reads with its pinned installation. Diagnostic results contain check facts, never raw job logs. */
type Discussion = { env: Env; scope: Scope; discussion: Record<string, string> };
export function readDiscussion(env: Env, scope: Scope, address: Record<string, string>, args: Record<string, unknown>) {
  return dispatchRead({ env, scope, discussion: address }, args);
}
async function nativeDiscussionRead(env: Env, scope: Scope, address: Record<string, string>, args: Record<string, unknown>) {
  const repo = scope.id.toLowerCase();
  if (scope.kind !== "repo" || String(args.repo).toLowerCase() !== repo || address.repo.toLowerCase() !== repo) return refuse("different repository");
  const asked = askedOf(args);
  if (typeof asked === "string" || asked.what === "api" || (asked.what === "search" && !searchOf(asked.query, repo))) return { error: "unsupported repository read" };
  const bound = Number(address.repo_id);
  const issued = await githubTokenFor(env, scope.tenant, repo, asked.what === "ci" ? "ci" : "read", address.installation, bound);
  if (!issued?.installation) return refuse("installation");
  if (githubDispatchMode(env) !== "off" && !await permitsInstallationRead(env, "github_read", discussionReadEntry(scope, address), String(bound), issued))
    return refuse("installation");
  const headers = { authorization: "Bearer " + issued.token, "user-agent": "always-on-agent" };
  if (!await discussionStands(headers, address)) return { error: STEERED };
  if (asked.what === "ci" || asked.what === "reviewers") {
    const get = getWith(issued.token);
    const facts = asked.what === "ci" ? await ciFacts(get, repo, asked.number, installationJobs(env, scope.tenant, repo, issued.installation, bound)) : await reviewerFacts(get, repo, asked.number);
    return facts === "unreachable" ? later("repository read") : bounded(facts);
  }
  const answers = await readWith(issued.token, readPaths(repo, asked));
  return answers === "unreachable" ? later("repository read") : bounded(shaped(repo, asked, answers, "installation"));
}

async function read(context: ToolContext, args: Record<string, unknown>): Promise<unknown> {
  const { env, scope, origin } = context;
  const repo = String(args.repo ?? "").trim().replace(/^https:\/\/github\.com\//i, "").replace(/(\.git|\/)+$/i, "").toLowerCase();
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || repo.split("/").some((part) => part === "." || part === "..")) return { error: "name the repository as owner/name" };
  const asked = askedOf(args);
  if (typeof asked === "string") return { error: asked };
  if (asked.what === "search" && searchOf(asked.query, repo) === undefined) return { error: "this search is not a query once the repositories, organisations and users it names are taken out (it is a search of this repository only); nothing was searched" };
  const paths = readPaths(repo, asked);
  const pullFacts = asked.what === "ci" ? ciFacts : reviewerFacts;
  // By what a timer was given to do in someone's name: only what they named in setting it, however it would be read (as
  // anyone, under the chat's link, or as them), and only while that still stands, asked again before each reading.

  const delegationOver = () => context.delegated !== undefined && !context.delegated.stands();
  // (What needs nobody's word to read here, anyone's or the chat's: by the reminder still standing to do anything.)
  const reminderOver = () => context.delegated !== undefined && !(context.delegated.live ?? context.delegated.stands)();

  // By what a timer was given to do (RFC #257 §24.5): item by item, each only with the identity it was bound to, and
  // nothing else first (no reading as anyone, or under the chat's link, ahead of it).
  if (context.delegated) return readForReminder(context, repo, asked, paths, reminderOver, undefined, nativeRun(context));

  // How it would be read here: as anyone, under this chat's link, or as the person (see readingIdentity).
  const publicContent = asked.what === "api" ? publicContentPath(asked.path) : ["file", "issue", "search"].includes(asked.what);
  const connected = await connectedRepository(env, scope.tenant, repo);
  const mayBePublic = connected === "not_connected" || (typeof connected === "object" && !connected.private);
  const reader = publicContent && mayBePublic
    ? await publicReader(env, scope, repo, connected, context, !(asked.what === "api" && inlineReviewComments(asked.path)), asked.what === "api" ? "github_api" : "github_read")
    : undefined;
  if (reader && "problem" in reader) {
    switch (reader.problem) {
      case "not_public": return refuse("not the organisation's");
      case "moved": return { error: NOW_ANOTHER, [ENDED]: "unreadable: name moved" };
      case "withdrawn": return { error: STEERED, [ENDED]: "unreadable: withdrawn" };
      case "limited": return rateLimited(reader, "public probe");
      default: return later(reader.problem);
    }
  }
  if (reader?.use === "personal") {
    if (context.pin?.(repo, reader.id) === "mismatch") return { error: NOW_ANOTHER, [ENDED]: "unreadable: name moved" };
    return readAsPerson(context, reader.name, repo, reader.id, asked, true, reader.audit);
  }
  const tool = asked.what === "api" ? "github_api" : "github_read";
  const identity = await readingIdentity(env, scope, repo, connected);
  if (identity.kind === "undetermined") return identity.limit ? rateLimited(identity.limit, identity.step) : later(identity.step);
  // (The name pinned to its number for this request: the same name meaning another repository than earlier in it is not gone on with.)
  // (Of one no installation covers, by the number a stranger's look found: a public read too goes by the one repository.)
  const pinId = typeof identity.repository === "object" ? identity.repository.id : identity.kind === "public" ? identity.id : undefined;
  const pinned = pinId !== undefined ? context.pin?.(repo, pinId) : undefined;
  if (pinned === "mismatch") return { error: NOW_ANOTHER, [ENDED]: "unreadable: name moved" };
  if (identity.kind === "public") {
    if (reminderOver()) return refuse("delegation over");
    const by = reader?.use ?? "anonymous";
    if (githubDispatchMode(env) !== "off" && by === "anonymous" &&
        !await permitsGithubRead(env, tool, chatReadEntry(context), String(pinId ?? repo), { kind: "anonymous" })) return refuse("no_access");
    if (asked.what === "reviewers" || asked.what === "ci") {
      const facts = await pullFacts(getWith(undefined), repo, asked.number);
      return facts === "unreachable" ? later("public read") : bounded(facts);
    }
    const installed = typeof identity.repository === "object" ? identity.repository.installation : undefined;
    const token = by === "installation" ? await githubTokenFor(env, scope.tenant, repo, "public", installed, pinId).catch(() => undefined) : undefined;
    if (by === "installation" && !token) return later("installation token");
    if (githubDispatchMode(env) !== "off" && token && !await permitsInstallationRead(env, tool, chatReadEntry(context), String(pinId ?? repo), token))
      return refuse("no_access");
    const answers = await readWith(token?.token, paths, { credential: by, context: reader?.audit });
    if (answers === "unreachable") return later("public read");
    if (token && asked.what === "api") for (const answer of answers) answer.body = withoutIssueFields(answer.body);
    return bounded(shaped(repo, asked, answers, by));
  }
  if (scope.kind === "user" && connected === "not_connected") return refuse("not the organisation's");
  if (identity.kind === "chat-elsewhere") return refuse("chat link elsewhere");
  if (identity.kind === "chat-bound") {
    const { link, repository } = identity;
    if (typeof link === "object") {
      const token = await githubTokenFor(env, scope.tenant, repo, asked.what === "ci" ? "ci" : "read").catch(() => "unreachable" as const);
      if (token === "unreachable") return later("installation token");
      if (!token) {
        if (asked.what === "ci" && repository.installation) {
          const allowed = await installationAllows(env, repository.installation);
          if (allowed && !["read", "write"].includes(allowed.permissions.checks)) {
            return { error: "This installation needs Checks (read) to list check runs. Ask the installation owner to grant it." };
          }
        }
        return later("installation token");
      }
      if (reminderOver()) return refuse("delegation over");
      if (githubDispatchMode(env) !== "off" && !await permitsInstallationRead(env, tool, chatReadEntry(context), String(repository.id), token, link.under))
        return refuse("no_access");
      if (asked.what === "reviewers" || asked.what === "ci") {
        const get = getWith(token.token);
        const facts = asked.what === "ci"
          ? await ciFacts(get, repo, asked.number, installationJobs(env, scope.tenant, repo))
          : await reviewerFacts(get, repo, asked.number);
        if (facts === "unreachable") return later("installation read");
        context.identified?.({ repo, ...asked }, `github:${repository.id}`, { condition: chatLendCondition({ v: 1, kind: "github-chat", scope: scopeName(scope), repo, under: link.under }), generation: 0 });
        return bounded(facts);
      }
      // (A reminder's reading is unattended. What credential was chosen when it was set is not on record, so what it is
      // read with now is not compared with anything: expected "unknown", but a search, never made unattended. Searches
      // are confined to this repository by readPaths.)
      const place: Place = context.delegated ? { kind: "unattended" } : { kind: "internal_group", linked: [repo] };
      const answers = await readWith(token.token, paths, { credential: "installation", context: { place, facts: { visibility: "private" }, repo } });
      if (answers === "unreachable") return later("installation read");
      context.identified?.({ repo, ...asked }, `github:${repository.id}`, { condition: chatLendCondition({ v: 1, kind: "github-chat", scope: scopeName(scope), repo, under: link.under }), generation: 0 });
      return bounded(shaped(repo, asked, answers, "installation"));
    }
  }
  // Otherwise as the person who asked, with their own authorisation: in their private chat, or in a chat that is the
  // organisation's own now; for a repository they named themselves (and that message is what this rests on).
  const repository = identity.kind === "personal" ? identity.repository : "not_connected";
  // (By what a timer was given to do in someone's name: their own authorisation only for what was confirmed in setting it
  // (RFC #236). What anyone may read, or what this chat is linked to, is read as above, within the place it was set.)
  if (scope.kind !== "user" && scope.kind !== "chat") return refuse("place");
  if (!setUp(env) || !redirectUri(env)) return refuse("not set up");
  const app = await registry(env).feishuApp(origin.app_id ?? "");
  if (!app || app.tenant !== scope.tenant || !origin.tenant_key) return refuse("chat app");
  // (By what a timer was given to do in their name: what they named in setting it, settled above.)
  // Which repository is meant is the model's to resolve (RFC #257 §24.2 item 2, §12-1): from what was said, a message
  // replied to, its own earlier words, what it found. Not written out by them is not a reason not to read: what reading
  // it rests on is checked instead, at each step below (the identity rule on every message of the request, the name
  // pinned to its number, the organisation's installation covering it, their own authorisation able to read it, a chat
  // of the organisation's own with them in it). Where it was written out, the message it was written in is what the
  // request rests on, for being taken back.
  if (!context.delegated) {
    const inSaid = context.said.findIndex((each) => reposIn(each.text).includes(repo));
    const pointedAt = inSaid < 0 ? (context.pointed ?? []).find((each) => reposIn(each.text).includes(repo)) : undefined;
    if (inSaid >= 0) context.relied?.("said", inSaid);
    else if (pointedAt) context.relied?.("said", pointedAt.from);
  }
  // Where several people talk, before anything is done with their own authorisation, whoever calls for it: the chat the
  // organisation's own, and they still in it, as the chat service says now (and asked again before what was read is said).
  if (scope.kind === "chat") {
    const now = await standsInChat(env, app.app_id, scope.id, context.person, origin.tenant_key);
    if (now === "unknown") return later("chat");
    if (now === "outside") return { error: "this chat includes people from outside the organisation, so nothing is read here with a person's own authorisation; nothing was read" };
    if (now === "gone") return { error: "the person is no longer in this chat, so nothing is read here with their own authorisation; nothing was read" };
  }
  // The identity rule (§4.2), first too: nothing is done with their own authorisation, not even asking them for it, for a
  // request that does not stand as theirs. (Asked again at the last step, after every wait.)
  if (context.unsteered) {
    const own = await context.unsteered();
    if (own === "no basis") return { error: "this request was kept from before what it rests on was kept with it, so nothing is read in the person's name for it; they can ask again", [ENDED]: "unreadable: withdrawn" };
    if (own === "later") return later("identity");
    if (!own) return { error: STEERED, [ENDED]: "unreadable: withdrawn" };
  }
  const who = { tenant: scope.tenant, chat_app_id: app.app_id, tenant_key: origin.tenant_key, open_id: context.person };
  const name = await grantName(who);
  const grant = env.GITHUB_GRANTS.getByName(name);
  // Whether they have authorised is asked of every such name alike, before anything of which repository it is: so
  // that being asked to authorise tells nothing of whether there is one, or whether it is the organisation's.
  const standing = await grant.standing().catch(() => undefined);
  if (!standing || standing.authorised === "later") return later("authorisation");
  // (By what a timer was given to do in their name: nobody is asked to authorise from a timer. Said so, once.)
  if (standing.authorised === false && context.delegated) return { error: "the GitHub authorisation of whoever set this reminder has lapsed; nothing was read", lapsed: "authorisation" };
  if (standing.authorised === false) {
    const invitation = await grant
      .invite(who, redirectUri(env)!, standing.generation, { brain: scopeName(scope), call: context.callId, text: context.said.map((each) => each.text.trim()).filter(Boolean).join(" ") || repo, where: scope.kind === "chat" ? "chat" : "private", action: `读取 ${repo}` })
      .catch(() => undefined);
    if (!invitation || invitation === "superseded" || invitation === "full") return later("invitation");
    return {
      waiting: {
        on: "authorisation",
        subject: name,
        condition: `github|auth|${name}|${invitation.nonce}`,
        generation: invitation.generation,
        until: invitation.expires_at,
        interaction: `github.${name}.${invitation.nonce}`,
        privately: true as const,
        request: { repo, ...asked },
      },
    };
  }
  if (repository === "not_connected") return refuse("not the organisation's");
  if (delegationOver()) return refuse("delegation over");
  // The identity rule (§4.2), at the last step before the read itself: with the person's own authorisation only while
  // every message this request rests on is theirs and still stands (after every wait above).
  if (context.unsteered) {
    const own = await context.unsteered();
    if (own === "no basis") return { error: "this request was kept from before what it rests on was kept with it, so nothing is read in the person's name for it; they can ask again", [ENDED]: "unreadable: withdrawn" };
    if (own === "later") return later("identity");
    if (!own) return { error: STEERED, [ENDED]: "unreadable: withdrawn" };
  }
  return readAsPerson(context, name, repo, repository.id, asked);
}

function nativeRun(context: ToolContext) {
  return context.turnId ? {scope:scopeName(context.scope), turn_id:context.turnId} : undefined;
}

async function readAsPerson(context: ToolContext, name: string, repo: string, repoId: number, asked: ReadAsked, publicOnly = false, audit?: CallMeta["context"]) {
  const grant = context.env.GITHUB_GRANTS.getByName(name);
  const entry = githubDispatchMode(context.env) === "off" ? undefined : chatReadEntry(context);
  const request = asked.what === "reviewers" || asked.what === "ci"
    ? grant.readPullFacts(repo, repoId, asked, undefined, entry, nativeRun(context))
    : grant.read(repo, repoId, asked, undefined, publicOnly, audit, entry, nativeRun(context));
  // The RPC stub loses the shape of the facts and answers returned by the grant.
  const done = (await request.catch(() => "unreachable" as const)) as Awaited<ReturnType<GithubGrant["read" | "readPullFacts"]>>;
  if (done === "later" || done === "unreachable") return later(`grant ${done}`);
  if (done === "unauthorised" && (await grant.standing().catch(() => undefined))?.authorised === false) {
    if (context.delegated) return { error: "the GitHub authorisation of whoever set this reminder has lapsed; nothing was read", lapsed: "authorisation" };
    return { ...refuse(done), error: "Your GitHub authorisation is no longer active. Ask for this read again to receive an invitation to reconnect." };
  }
  if (done === "no_access" || done === "unauthorised" || done === "other_account") return refuse(done === "other_account" ? "unauthorised" : done);
  if (publicOnly && "answers" in done) {
    const held = asked.what === "search" ? done.answers.find((each) => each.limited) : done.answers[0]?.limited ? done.answers[0] : undefined;
    if (held) return rateLimited(held, `answer ${held.status} person rate limited`);
  }
  if (publicOnly && "answers" in done && asked.what === "api") {
    for (const answer of done.answers) {
      if (context.scope.kind === "chat") answer.body = ok(answer.status) ? groupPublicBody(asked.path, answer.body) : null;
      else if (ok(answer.status)) answer.body = withoutIssueFields(answer.body);
    }
  }
  const condition = readCondition(name, repo, repoId, done.account, done.mark, publicOnly, publicOnly && context.scope.kind === "chat" ? context.scope.id : undefined);
  if (publicOnly) {
    const current = await grantHolds(context.env, context.scope, condition, done.generation).catch(() => undefined);
    if (!current) return later("public probe");
    const stands = current.state === "holds";
    if (!(entry ? await discloseGithubRead(context.env, entry, String(repoId), condition, done.generation, stands) : stands)) return refuse("no_access");
  }
  // Tied to what it was read under: said only while that still stands (the same giving, the same repository as the
  // organisation's, and where several people talk, a chat of the organisation's own with them still in it).
  context.identified?.({ repo, ...asked }, `github:${repoId}`, { condition, generation: done.generation });
  return bounded("facts" in done ? done.facts : shaped(repo, asked, done.answers, "person"));
}

/**
 * The setter's own authorisation as able to read a repository now (sees), for a reminder's write to be done with
 * (RFC #257 §24.5): its account, generation and mark. "later": not to be found out just now; "no": not able to.
 */
export async function personalProof(env: Env, scope: Scope, origin: Record<string, string>, setter: string, repo: string, repoId: number): Promise<Extract<GrantBasis, { kind: "personal" }> | "later" | "no"> {
  const app = await registry(env).feishuApp(origin.app_id ?? "").catch(() => "unreachable" as const);
  if (app === "unreachable") return "later";
  if (!app || app.tenant !== scope.tenant || !origin.tenant_key) return "no";
  const owner = await grantName({ tenant: scope.tenant, chat_app_id: app.app_id, tenant_key: origin.tenant_key, open_id: setter });
  if (teamWorkflowsEnabled(env)) await registry(env).indexWorkflowPlace(scopeName(scope),[],[owner]);
  const grant = env.GITHUB_GRANTS.getByName(owner);
  const sees = await grant.sees(repo, repoId).catch(() => "unreachable" as const);
  if (sees === "later" || sees === "unreachable") return "later";
  if (typeof sees !== "object") return "no";
  return { kind: "personal", account: sees.account, generation: sees.generation, mark: sees.mark };
}

/**
 * Whether what a notice of a reminder's item would show (the repository's name and number, and the account) may still be
 * shown where it was set (RFC #257 §4.5): the item as it would be granted now is the very one shown, by its own identity
 * (anyone may still read it; the chat's link to it still stands as it was; the setter can still read it with the same
 * account). "unknown" where that cannot be found out just now: then it is not shown.
 */
export async function showableReminderGrant(env: Env, scope: Scope, origin: Record<string, string>, setter: string, place: string | null, item: ReminderGrant): Promise<ReminderGrant | undefined> {
  const identity = await readingIdentity(env, scope, item.repo).catch(() => ({ kind: "undetermined" as const, step: "repository" }));
  if (identity.kind === "undetermined") return undefined;
  const now = await reminderGrant(env, scope, origin, setter, place, item.repo, identity).catch(() => "later" as const);
  if (now === "later") return undefined;
  if (now === "no" || now.repo_id !== item.repo_id || now.basis.kind !== item.basis.kind) return undefined;
  if (now.basis.kind === "personal" && item.basis.kind === "personal") return now.basis.account === item.basis.account ? now : undefined;
  if (now.basis.kind === "chat-bound" && item.basis.kind === "chat-bound") return now.basis.under === item.basis.under && now.basis.installation === item.basis.installation ? now : undefined;
  return now;
}

/** What a reminder's item that does not stand now is answered: paused, until whoever set it confirms it again (RFC #257 §24.5). */
export const PAUSED = "This reminder is not reading this repository any more for now: it was set to read it in one way (as anyone, under this chat's link, or with the setter's own authorisation), and that no longer holds as it was set, so nothing was read. Do not read it another way.";
/** A repository a reminder was not set to read. */
export const NOT_GRANTED = "This reminder reads only the repositories confirmed when it was set, each in the one way it was set with, and this is not one of them; nothing was read. The system has said so where it was set: do not repeat it, and do not read it another way.";

/** Read a declarative probe with the timer's own repository identity and policy. */
export async function probeRead(context: ProbeContext, repo: string, path: string, project: (answer: ReadAnswer) => unknown) {
  const asked = apiAsked(repo, path);
  if (typeof asked === "string" || asked.what !== "api" || !context.delegated?.stands()) return;
  return readForReminder(context, repo, asked, [asked.path], () => !context.delegated!.stands(), project);
}

/**
 * A reminder's reading of one repository (RFC #257 §24.5): only one of the items it was given, and only with that
 * item's own identity, checked now against how it was bound. One set before items were kept (no list) is paused as a
 * whole for each repository, to be confirmed. What cannot be found out just now is skipped this time (never asked to be
 * confirmed again for that); what no longer holds as bound is paused.
 */
async function readForReminder(context: ProbeContext, repo: string, asked: ReadAsked, paths: string[], reminderOver: () => boolean, project?: (answer: ReadAnswer) => unknown, run?: ReturnType<typeof nativeRun>): Promise<unknown> {
  const result = (answers: ReadAnswer[], by: "anonymous" | "installation" | "person") =>
    project ? project(answers[0]) : bounded(shaped(repo, asked, answers, by));
  const { env, scope, origin } = context;
  const paused = (why: string, item?: ReminderGrant, source?: AuthoritySource) => ({ error: PAUSED, paused: { repo, ...(item ? { repo_id: item.repo_id, basis: item.basis.kind } : {}), why, ...(source ? { source } : {}) }, [ENDED]: `unreadable: paused` });
  const grants = context.delegated!.grants;
  // (Set before items were kept: only a repository named on its own list then may be asked to be confirmed; any other is not its.)
  if (grants === undefined) return context.delegated!.names.includes(repo) ? paused("set before its items were kept") : { error: NOT_GRANTED, [ENDED]: "unreadable: not granted", scope: "outside" };
  const item = grants.find((each) => each.repo === repo);
  // (Named when it was set, before items were kept, and not confirmed yet: to be confirmed, as the rest were.)
  if (!item && context.delegated!.legacy && context.delegated!.names.includes(repo)) return paused("set before its items were kept");
  // (Said once where it was set, by the system: see the timer's "outside" notice.)
  if (!item) return { error: NOT_GRANTED, [ENDED]: "unreadable: not granted", scope: "outside" };
  if (item.withdrawn) return paused("its confirmation was taken back", item);
  if (item.paused) return paused("waiting to be confirmed", item);
  if (reminderOver()) return refuse("delegation over");
  const pullFacts = asked.what === "ci" ? ciFacts : reviewerFacts;
  const place: Place = { kind: "unattended" };
  const basis = item.basis;
  // Each checked against what it was bound to, by that alone (never by how the repository would be read anew: one bound
  // under the chat's link that has also become public is still read under the link, while that stands).
  if (basis.kind === "anonymous") {
    // Anyone's: as a stranger finds it now, by the same number.
    const probe = await readWith(undefined, [`/repos/${repo}`]);
    if (probe === "unreachable") return later("public probe");
    const [seen] = probe;
    const body = seen.status === 200 ? (seen.body as { id?: unknown; private?: unknown } | null) : null;
    if (seen.status === 404 || seen.status === 401 || body?.private === true) return paused("no longer public", item, "repository");
    if (seen.status !== 200 || typeof body?.id !== "number") return later("public probe");
    const identity = repositoryVerdict(item.repo_id, body.id);
    if (identity.state === "no") return paused(identity.why, item, identity.source);
    if (asked.what === "reviewers" || asked.what === "ci") {
      const facts = await pullFacts(getWith(undefined), repo, asked.number);
      return facts === "unreachable" ? later("public read") : bounded(facts);
    }
    const answers = await readWith(undefined, paths, { credential: "anonymous", context: { place, facts: { visibility: "public" }, repo } });
    return answers === "unreachable" ? later("public read") : result(answers, "anonymous");
  }
  if (basis.kind === "chat-bound") {
    // Under the chat's link: that very link (its version), of that installation, for that number, by the link's own record.
    const link = await linkedNow(env, scopeName(scope), repo).catch(() => "unknown" as const);
    const verdict = bindingVerdict(item.repo_id, basis, link);
    if (verdict.state === "later") return later(verdict.source);
    if (verdict.state === "no") return paused(verdict.why, item, verdict.source);
    // (A token of that installation alone, never of another found by the name.)
    const token = await githubTokenFor(env, scope.tenant, repo, asked.what === "ci" ? "ci" : "read", basis.installation).catch(() => "unreachable" as const);
    if (token === "unreachable") return later("installation token");
    if (!token || token.installation !== basis.installation) return paused("chat link changed", item);
    if (asked.what === "reviewers" || asked.what === "ci") {
      const get = getWith(token.token);
      const facts = asked.what === "ci" ? await ciFacts(get, repo, asked.number, installationJobs(env, scope.tenant, repo, basis.installation)) : await reviewerFacts(get, repo, asked.number);
      if (facts === "unreachable") return later("installation read");
      context.identified?.({ repo, ...asked }, `github:${item.repo_id}`, { condition: chatLendCondition({ v: 1, kind: "github-chat", scope: scopeName(scope), repo, under: basis.under }), generation: 0 });
      return bounded(facts);
    }
    const answers = await readWith(token.token, paths, { credential: "installation", context: { place, facts: { visibility: "private" }, repo } });
    if (answers === "unreachable") return later("installation read");
    context.identified?.({ repo, ...asked }, `github:${item.repo_id}`, { condition: chatLendCondition({ v: 1, kind: "github-chat", scope: scopeName(scope), repo, under: basis.under }), generation: 0 });
    return result(answers, "installation");
  }
  // With the setter's own authorisation: the one account it was set with (a new authorisation of the same account
  // serves, by the user's decision; another account never), where they still are (a chat of the organisation's own,
  // with them still in it).
  if (scope.kind !== "user" && scope.kind !== "chat") return refuse("place");
  if (!setUp(env)) return refuse("not set up");
  const app = await registry(env).feishuApp(origin.app_id ?? "").catch(() => "unreachable" as const);
  if (app === "unreachable") return later("chat app");
  if (!app || app.tenant !== scope.tenant || !origin.tenant_key) return refuse("chat app");
  // (The number by what the organisation's installation says of the name now: another number, and it is another repository.)
  const repository = await repositoryOf(env, scope.tenant, repo, "read").catch(() => "unknown" as const);
  if (repository === "unknown") return later("repository");
  if (repository === "not_connected") return paused("not the organisation's", item, "installation");
  const identity = repositoryVerdict(item.repo_id, repository.id);
  if (identity.state === "no") return paused(identity.why, item, identity.source);
  if (scope.kind === "chat") {
    const membership = membershipVerdict(await standsInChat(env, app.app_id, scope.id, context.person, origin.tenant_key));
    if (membership.state === "later") return later(membership.source);
    if (membership.state === "no") return refuse("place");
  }
  const grant = env.GITHUB_GRANTS.getByName(await grantName({ tenant: scope.tenant, chat_app_id: app.app_id, tenant_key: origin.tenant_key, open_id: context.person }));
  const standing = await grant.standing().catch(() => undefined);
  if (!standing || standing.authorised === "later") return later("authorisation");
  // (No authorisation now: skipped, and the lapse said once, as ever. Not paused: nothing to confirm.)
  if (standing.authorised === false) return { error: "the GitHub authorisation of whoever set this reminder has lapsed; nothing was read", lapsed: "authorisation" };
  const done = (await (asked.what === "reviewers" || asked.what === "ci" ? grant.readPullFacts(repo, item.repo_id, asked, { account: basis.account }, undefined, run) : grant.read(repo, item.repo_id, asked, { account: basis.account }, false, undefined, undefined, run)).catch(() => "unreachable" as const)) as Awaited<ReturnType<GithubGrant["read" | "readPullFacts"]>>;
  if (done === "later" || done === "unreachable") return later(`grant ${done}`);

  if (done === "unauthorised" && (await grant.standing().catch(() => undefined))?.authorised === false) return { error: "the GitHub authorisation of whoever set this reminder has lapsed; nothing was read", lapsed: "authorisation" };
  const verdict = personalVerdict({ account: basis.account }, done);
  if (verdict.state === "no") return paused(verdict.why, item, verdict.source);
  if (typeof done !== "object") return later("authorisation");
  context.delegated?.used?.();
  const name = await grantName({ tenant: scope.tenant, chat_app_id: app.app_id, tenant_key: origin.tenant_key, open_id: context.person });
  context.identified?.({ repo, ...asked }, `github:${item.repo_id}`, { condition: readCondition(name, repo, item.repo_id, done.account, done.mark), generation: done.generation });
  return "facts" in done ? bounded(done.facts) : result(done.answers, "person");
}

export const githubRead: ConnectorTool = {
  name: "github_read",
  outcomes: OUTCOMES,
  description:
    "Reads a GitHub repository's issues, pull requests and files, as the asker: the way to read issues and pull requests (a list, or one), quicker than handing work over. `what` is `search` (issues and pull requests matching `query`, in that repository only), `issue` (one issue or pull request by `number`, with its comments), `file` (a file or directory at `path`, at `ref` if given), `ci` (CI checks on the current head of a pull request by `number`, including failed GitHub Actions jobs and step names when available; use this for CI diagnosis; only GitHub Check Runs are listed, excluding legacy Commit Statuses; complete_check_list covers check enumeration only. step_details_ref points to the earlier entry in checks that holds the same step details. A check with steps_retryable can be read again later for missing step details. An empty or partial list does not establish that CI passed), or `reviewers` (for a pull request by `number`: its changed files (`files`), who owns its changed files by CODEOWNERS, who lately changed them, its author, who is already asked or has reviewed, and who may be asked; to choose reviewers from). `repo` is owner/name. Public content can be read without signing in. In a private chat the system uses the repository’s public installation credential or an existing authorisation of the requester when available. An unbound internal group can use its current requester’s existing grant for public content. A rate limit does not require authorising again. One that is not public is read where this conversation is set up for it, or else with the asker's own GitHub authorisation where it is theirs to name: written out in what they said, or in the message they replied to directly (whoever wrote it); or, where they leave it out (\"总结今天的 PR\"), one they wrote out here themselves lately that they plainly mean. Give the repository you take them to mean; where it cannot be taken as theirs you are told, and then ask them to write it out. They are asked to authorise first if they have not; the reading is then done by itself. What is read is said where it was asked. A search says `complete: true` only where every match was read: otherwise there may be more than is listed. Use this rather than handing work over to look at issues or a few files.",
  effect: "read",
  optional: true,
  // Also where several people talk: as the one who asked.
  shared: true,
  // (May be given to a timer to use in the name of whoever set it, for the repositories they named: RFC #228.)
  delegable: { names: (texts) => [...new Set(texts.flatMap((each) => reposIn(each)))] },
  parameters: {
    repo: { type: "string" },
    what: { type: "string", enum: ["search", "issue", "file", "reviewers", "ci"] },
    query: { type: "string" },
    number: { type: "number" },
    path: { type: "string" },
    ref: { type: "string" },
  },
  run: dispatchRead,
};

async function dispatchRead(context: ToolContext | Discussion, args: Record<string, unknown>) {
  if (githubDispatchMode(context.env) === "off" || ("delegated" in context && context.delegated)) return nativeGithubRead(context, args);
  const run = await githubDispatch(context.env, "github_read", () => nativeGithubRead,
    c => c.pins.github_read.nativeForOwner(c.binding(c.read("github_read").execute, "read.execute")));
  return run(context, args);
}

export function nativeGithubRead(context: ToolContext | Discussion, args: Record<string, unknown>) {
  if ("discussion" in context) return nativeDiscussionRead(context.env, context.scope, context.discussion, args);
  return readResult(context, args);
}
async function readResult(context: ToolContext, args: Record<string, unknown>) {
  const result = (await read(context, args)) as Record<string | symbol, unknown>;
  const ended = typeof result?.[ENDED] === "string" ? result[ENDED] as string : isWaitingFor(result) ? "waiting: authorisation" : typeof result?.error === "string" ? "error" : "read";
  if (result && ENDED in result) delete result[ENDED];
  context.outcome?.(ended);
  return result;
}
// The public facade renders invalid GETs and historically ignores their body. A
// direct SDK invocation must already be the narrower repository-scoped read.
const publicGet = Symbol("public GitHub API GET");
export function nativeApiRead(context: ToolContext, args: Record<string, unknown>, facade?: typeof publicGet) {
  const discovery = discoveryAsked(args.repo, args.path);
  if (discovery && args.body == null && !context.resuming?.githubOperation && String(args.method ?? "GET").toUpperCase() === "GET") {
    return discoverRepositories(context, discovery).then(result => {
      context.outcome?.("error" in result ? "error" : "read");
      return result;
    });
  }
  const invalidSlot = facade !== publicGet && (args.body != null || typeof args.repo !== "string" || typeof apiAsked(args.repo, args.path) === "string");
  if (invalidSlot || context.resuming?.githubOperation || String(args.method ?? "GET").toUpperCase() !== "GET")
    throw new Error("expected a repository read");
  return readResult(context, { repo: args.repo, what: "api", path: args.path });
}

const isWaitingFor = (result: unknown) => typeof result === "object" && result !== null && "waiting" in result;

/**
 * GitHub's API as `gh api` is (RFC #257 §8.1), step 2. Every request is classified by the one policy first (§4.1).
 * Reads of one repository go by the same rules as `github_read` (as anyone, under this chat's link, or as the person;
 * within what a reminder was given). Low-impact writes go through the one executor (§5), in the person's name, each by
 * the same path as its own tool: once for a call, a receipt, and how to take it back. Supported high-impact writes go through the
 * approval flow (§6) before the executor can send them.
 */
export const githubApi: ConnectorTool = {
  name: "github_api",
  outcomes: OUTCOMES,
  description:
    "For a bare repository name, discover candidates first with GET, repo an empty string, body null and path /search/repositories?q=NAME. Add +is:public for public-only search. GET /installation/repositories lists installed repositories the requester can read. GET /user/repos lists their visible repositories within tenant coverage. GET /users/OWNER/repos or /orgs/OWNER/repos lists repositories of that owner. Add ?type=public for an anonymous public listing. These names are clues only. Ask which owner when readable repositories share the name. If no match, ask for owner/name. An incomplete or rate-limited result cannot establish no match or a unique one. " +
    "For a known repository, use owner/name and paths starting with /repos/owner/name. GET reads JSON with body null. For writes, body is a JSON-encoded string. " +
    "In the requester’s name, POST /issues {title, body} or /issues/N/comments {body}, add labels with POST /issues/N/labels {labels}, remove one with DELETE /issues/N/labels/NAME, or POST/DELETE /issues/N/assignees {assignees}. " +
    'Propose closing an issue or PR (PATCH /issues/N or /pulls/N {state: "closed"}), merging a PR (PUT /pulls/N/merge with merge_method and optional sha), or a formal review in the requester’s own name (POST /pulls/N/reviews with event APPROVE or REQUEST_CHANGES, optional commit_id and a body required for REQUEST_CHANGES). ' +
    "The system asks for confirmation by card or reply and sends the proposed change only after approval. Signed commits are proposed by the sandbox through createCommitOnBranch on its assigned work branch. " +
    "Prefer github_read for search, an issue or PR with its comments, a file, or a PR’s checks.",
  effect: "act",
  // The requester supplies the intent. For high-impact writes the approval binds the execution identity.
  asAsker: true,
  optional: true,
  shared: true,
  // (May be given to a reminder, to read with in its setter's name, for the repositories they named: GET only, see run.)
  delegable: { names: (texts) => [...new Set(texts.flatMap((each) => reposIn(each)))] },
  parameters: {
    method: { type: "string", enum: ["GET", "POST", "PATCH", "PUT", "DELETE"] },
    repo: { type: "string" },
    path: { type: "string" },
    // (A JSON-encoded string: a strict tool schema has no free-form object.)
    body: { type: ["string", "null"] },
  },
  async run(context, args) {
    if (context.resuming?.githubOperation) {
      const result = await resumeOperation(context, context.resuming.githubOperation);
      context.outcome?.(result.settled.say ? "error" : "waiting: operation approval");
      return result;
    }
    const method = String(args.method ?? "GET").toUpperCase();
    if (method === "GET") {
      if (context.delegated || githubDispatchMode(context.env) === "off") return nativeApiRead(context, args, publicGet);
      const run = await githubDispatch(context.env, "github_api", () => nativeApiRead,
        c => c.pins.github_api.nativeForOwner(c.binding(c.read("github_api").execute, "read.execute")));
      return run(context, args, publicGet);
    }
    // (A reminder may be given this tool to read with, within what its setter named: never to write.)
    if (context.delegated) {
      context.outcome?.("error");
      return { error: "a reminder only reads with this tool; nothing was sent" };
    }
    // The body, as given: a JSON-encoded string, parsed once; or an object, as a call kept before it was a string has it.
    const body = bodyOf(args.body);
    if (body === INVALID) {
      context.outcome?.("error");
      return { error: "the body is not valid JSON: give it as a JSON-encoded string, e.g. {\"body\":\"...\"}; nothing was sent" };
    }
    const routed = routeWrite(method, String(args.repo ?? ""), args.path, body);
    if ("error" in routed) {
      context.outcome?.("error");
      return { error: routed.error };
    }
    if (routed.kind === "high") {
      const result=await proposeOperation(context,routed.repo,routed.number,routed.asked);
      context.outcome?.("error" in result ? "error" : isWaitingFor(result) ? "waiting: authorisation" : "waiting: operation approval");
      return result;
    }
    const result = await writeThrough(routed.kind, context, routed.args, { method, repo: args.repo ?? null, path: args.path ?? null, body: body ?? null });
    // Waiting for the person to authorise: carried on, once they have, as this very call (the same call, so the same
    // record of the executor), with what it was asked as: the method, the path and the body, never a read in its place.
    if (isWaitingFor(result)) (result as { waiting: { request?: unknown } }).waiting.request = { method, repo: args.repo ?? null, path: args.path ?? null, body: body ?? null };
    context.outcome?.(typeof result === "object" && result !== null && "error" in result ? "error" : isWaitingFor(result) ? "waiting: authorisation" : "done");
    return result;
  },
};

const INVALID = Symbol("invalid body");

/** A write's body as the model gives it: a JSON-encoded string (null for none), or an object kept from before. */
export function bodyOf(given: unknown): unknown {
  if (given === undefined || given === null) return null;
  if (typeof given !== "string") return given;
  if (given.trim() === "") return null;
  try {
    return JSON.parse(given) as unknown;
  } catch {
    return INVALID;
  }
}

type Routed = { kind:"high"; repo:string; number:number; asked:RequestedWrite } | { kind: "issue" | "comment" | "labels" | "assignees"; args: Record<string, unknown> } | { error: string };

/** Where the dedicated tools are for what github_api does not make yet. */
const ELSEWHERE: Record<string, string> = {
  "reviewers.request": "github_request_reviewers",
  "pull.create_draft": "handing the work over (its draft pull request is opened from the work)",
  "pull.ready": "github_ready_pr",
};

/**
 * Which write of the executor a request is (RFC #257 §5), from what the policy makes of it (§4.1) and nothing else:
 * one of the repository named, of a kind the executor makes; or why it is not sent.
 */
export function routeWrite(method: string, repoGiven: string, pathGiven: unknown, bodyGiven: unknown): Routed {
  const repo = repoGiven.trim().replace(/^https:\/\/github\.com\//i, "").replace(/(\.git|\/)+$/i, "").toLowerCase();
  // (A label's name is the one part that may carry an encoded slash: it is taken apart, decoded once, and the rest checked plainly.)
  const labelled = typeof pathGiven === "string" ? /^(\/repos\/[^/]+\/[^/]+\/issues\/\d+\/labels)\/([^/?#\s]+)$/.exec(pathGiven.trim()) : null;
  let label: string | undefined;
  if (labelled) {
    try {
      label = decodeURIComponent(labelled[2]!);
    } catch {
      return { error: "the label's name in the path is not readable; nothing was sent" };
    }
    if (!label || /[\u0000-\u001f\u007f]/.test(label)) return { error: "the label's name in the path is not readable; nothing was sent" };
  }
  // (The one URL of one label, built where every send path builds it: a name that would not stay one label is refused.)
  const parts = labelled?.[1]!.split("/");
  const one = labelled && canonicalPath(labelled[1]) ? labelPath(`${parts![2]}/${parts![3]}`, Number(parts![5]), label!) : undefined;
  const path = labelled ? (one ?? "") : (canonicalPath(pathGiven) ?? "");
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return { error: "name the repository as owner/name; nothing was sent" };
  if (!path || path.includes("?")) return { error: "give the API path of the write, beginning with /repos/owner/name/, with no query string; nothing was sent" };
  const body = bodyGiven && typeof bodyGiven === "object" && !Array.isArray(bodyGiven) ? (bodyGiven as Record<string, unknown>) : bodyGiven === null || bodyGiven === undefined ? {} : undefined;
  if (!body) return { error: "the body of a write is a JSON object; nothing was sent" };
  const found = classifyRest(method, path, body);
  if (!found.ok) return { error: `the system does not let this kind of request through (${found.why}); nothing was sent` };
  const op = found.op;
  if (op.repo !== repo) return { error: "the path has to be of the repository named; nothing was sent" };
  const approved = op.tier === "high" ? approvedRoute(method,path,body) : undefined;
  if (approved) return {kind:"high",repo,...approved};
  if (op.tier === "high") return { error: `github_api does not support this high-impact request (${op.kind}) with the given method, path and body; nothing was sent` };
  if (op.tier !== "low") return { error: "this is not a write; nothing was sent" };
  // (The number of the issue or pull request as the route has it, right after the repository: never a part of the repository's own name.)
  const number = Number(/^\/repos\/[^/]+\/[^/]+\/(?:issues|pulls)\/(\d+)(?:\/|$)/.exec(path)?.[1]);
  const names = (value: unknown) => (Array.isArray(value) ? value.map((each) => (each && typeof each === "object" ? (each as { name?: unknown }).name : each)) : undefined);
  switch (op.kind) {
    case "comment.create":
      return { kind: "comment", args: { repo, number, body: body.body } };
    case "issue.create":
      return { kind: "issue", args: { repo, title: body.title, body: body.body } };
    case "labels.add":
      return { kind: "labels", args: { repo, number, verb: "add", items: names(body.labels) } };
    case "labels.remove":
      if (label === undefined) return { error: "take labels off one at a time: DELETE /repos/owner/name/issues/N/labels/NAME; nothing was sent" };
      return { kind: "labels", args: { repo, number, verb: "remove", items: [label] } };
    case "assignees.add":
    case "assignees.remove":
      return { kind: "assignees", args: { repo, number, verb: op.kind === "assignees.add" ? "add" : "remove", items: body.assignees } };
    default: {
      const other = ELSEWHERE[op.kind];
      return { error: `this write (${op.kind}) is not made through github_api yet${other ? `: use ${other}` : ""}; nothing was sent` };
    }
  }
}
