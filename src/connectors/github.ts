import { retryAt } from "./github-rate-limit";
export { retryAt } from "./github-rate-limit";
import { githubWatchMatchers, triggerMode } from "./github-trigger-dispatch";
import { githubDispatch, githubDispatchMode, offeredGithubReads } from "./github-dispatch";
/**
 * GitHub connector.
 *
 * Inbound: webhooks, verified by their HMAC signature, mapped to a tenant through the App
 * installation, and reduced to the few event types the agent acts on. Each repository is a scope;
 * each pull request is a conversation within it.
 *
 * Identity: an event caused by a person who addressed the agent (a comment that mentions it) is
 * `explicit`. Everything else — a push, a CI result, a PR being opened — merely happened, and must
 * never be treated as that person's instruction or consent.
 */
import { githubProbe } from "./github-probe";
import { isCommitId } from "../git-object-id";
import { readDecision } from "../brain/approval";
import { githubFetch } from "./github-call";
import { MENTION, prose } from "./markdown";
import { workflowOntologyEnabled, type Env } from "../env";
import type { RoutingFact } from "../ontology/types";
import { ciSignal, ciPull, CI_EVENTS, CI_PR_ACTIONS } from "./github-ci-events";
import { CI_STATE,ciCallback,ciConfirm,ciVisitPage } from "./github-ci-visit";
import { ciComment } from "./github-ci-approval";
import { githubCiFollow } from "./github-ci-chat";
import { ciRollout, ciSites } from "./github-ci-rollout";
import { ciRepairRollout } from "./github-ci-config";
import { type InboundEvent, NOT_FOR_THE_AGENT, type Principal, type Scope, type Target, scopeName } from "../events";
import { registry } from "../registry";
import { githubTokenFor } from "./github-app";
import { guidanceEnabled } from "./github-capabilities";
import { CI_SOURCES } from "./github-guidance";
import { githubUnlinkChat, lentHolds, linkHolds, underHolds } from "./github-lend";
import { LINK_STATE, linkCallback, linkCard, linkConfirm, linkEnded, linkLogin, linkOpened, linkPressed, linkResumed } from "./github-link";
import { CHAT_LINK_PRESSED } from "../registry";
import { githubApi, githubRead } from "./github-read";
import { githubWatchRepo, materialGoneOf, openedOf, updateOf } from "./github-watch";
import { publicAuthorizationLink } from "./github-public-authorization";
import { authorisationRevoked, githubComment, githubCreateIssue, githubDisconnect, githubReadyPr, githubRequestReviewers, githubUndo, grantCallback, grantConfirm, grantHolds, grantInvitation, grantName, grantOffers, grantStillIs, grantWrites, memberKey } from "./github-grant";
import { recheckAndClaim } from "./github-prewrite";
import { type CodeReview, type Connector, DeliveryDeferred, DeliveryVoid, type OutboundMessage, type Receipt, type Standing } from "./types";

/** Whether a pull request is looked at by itself, when it is opened or pushed to: only where the deployment says so. */
const reviewsByItself = (env: Env) => env.GITHUB_AUTO_REVIEW === "on";

export const githubConnector: Connector = {
  get timerProbe() { return githubProbe; },
  name: "github",
  scheduled: async env => {
    if (guidanceEnabled(env)) await registry(env).scheduleGithubSetup();
    for (const site of ciSites(env)) await env.BRAIN.getByName(scopeName({tenant:site.tenant,kind:"repo",id:site.repo})).ciEnabled(site.id);
  },
  // Word of a pull request that was taken in while they were looked at by themselves, and still waits.
  wanted: (env, event) => event.kind !== "github.pull_request" || reviewsByItself(env),
  // Also plugged into the chat connector: what a person there can have done on GitHub in their own name.
  serves: ["feishu"],
  // The grant and review modules also use this connector. Resolve their exports when the registry
  // asks for tools, after module initialization, whichever module was imported first.
  get tools() {
    return [githubRead, githubApi, githubCreateIssue, githubComment, githubUndo, githubReadyPr, githubRequestReviewers, githubDisconnect, githubUnlinkChat, githubWatchRepo, githubCiFollow];
  },
  // (What a request waits on is one of two things of this connector's: a person's authorisation, or its chat being linked to a repository.)
  holds: (env, scope, condition, generation) => {
    if (condition.startsWith("github|once|")) return env.BRAIN.getByName(scopeName(scope)).githubLowHolds(condition);
    const under = /^github\|under\|([\w.-]+\/[\w.-]+)\|(link:[\w-]+|unknown)$/.exec(condition);
    if (under) return underHolds(env, scope, under[1], under[2]);
    if (condition.startsWith("github|lent|")) return lentHolds(env, scope, condition);
    const link = /^github\|(link|unlink)\|([\w.-]+\/[\w.-]+)$/.exec(condition);
    return link ? linkHolds(env, scope, link[1] as "link" | "unlink", link[2]) : grantHolds(env, scope, condition, generation);
  },
  writes: grantWrites,
  stillIs: grantStillIs,
  // (In a chat several share, also the taking away of the chat's link to a repository.)
  offers: async (env, event) => {
    const offered = await offeredGithubReads(env, await grantOffers(env, event));
    // (Watching a repository is the chat's, not one person's authorisation: offered in a group of a chat app of the tenant's, whatever else is.)
    const appId = (event.data?.origin as { app_id?: unknown } | undefined)?.app_id;
    const group = event.data?.group === true && typeof appId === "string" && (await registry(env).feishuApp(appId)) !== null;
    return [...offered, ...(env.GITHUB_CI_FOLLOWUP && (group || offered.length) ? [githubCiFollow.name] : []), ...(offered.length > 0 && group ? [githubUnlinkChat.name] : []), ...(group ? [githubWatchRepo.name] : [])];
  },
  invitation: (env, interaction) => (interaction.startsWith("github.link.") ? linkCard(env, interaction.slice("github.link.".length)) : grantInvitation(env, interaction)),
  // (The one card of this connector's with choices on it: the confirmation of an issue whose repository the person had not written out whole.)
  // (A word of an invitation's card names the invitation, to whoever presses; any other is one person's own.)
  pressed: (env, source, by, press) => (CHAT_LINK_PRESSED.test(press) ? linkPressed(env, source, by, press) : Promise.resolve(undefined)),
  ended: (env, interaction) => (interaction.startsWith("github.link.") ? linkEnded(env, interaction.slice("github.link.".length)) : Promise.resolve(undefined)),
  async http(request, env, path) {
    if (path[0] === "oauth" && path[1] === "public" && path.length === 4 && request.method === "GET") {
      return publicAuthorizationLink(env,path[2],path[3]);
    }
    if (path[0] === "webhook" && request.method === "POST") return handleGithubWebhook(request, env);
    // What comes back from GitHub's sign-in is one of two things, told apart by the shape of its state:
    // a visit to confirm a chat's link (which ends there, whatever happens), or a person's own authorisation.
    // Back from GitHub after the App was installed or given a repository: at the address set for that, or (where the
    // App asks for a person's authorisation as it is installed) at the callback, with no state of ours.
    if (request.method === "GET" && ((path[0] === "setup" && path.length === 1) || (path[0] === "oauth" && path[1] === "callback" && path.length === 2 && !new URL(request.url).searchParams.has("state") && new URL(request.url).searchParams.has("installation_id")))) return linkResumed(request, env);
    if(path[0]==="ci" && path[1]==="confirm" && path.length===2 && request.method==="POST") return ciConfirm(request,env);
    if(path[0]==="ci" && path.length===2 && request.method==="GET") return ciVisitPage(env,path[1],false);
    if(path[0]==="ci" && path[2]==="login" && path.length===3 && request.method==="POST") return ciVisitPage(env,path[1],true);
    if(path[0]==="oauth" && path[1]==="callback" && path.length===2 && request.method==="GET" && CI_STATE.test(new URL(request.url).searchParams.get("state")??"")) return ciCallback(request,env);
    if (path[0] === "oauth" && path[1] === "callback" && path.length === 2 && request.method === "GET" && LINK_STATE.test(new URL(request.url).searchParams.get("state") ?? "")) return linkCallback(request, env);
    if (path[0] === "oauth" && path[1] === "callback" && path.length === 2 && request.method === "GET") return grantCallback(request, env);
    if (path[0] === "link" && path[1] === "confirm" && path.length === 2 && request.method === "POST") return linkConfirm(request, env);
    if (path[0] === "link" && path.length === 2 && request.method === "GET") return linkOpened(env, path[1]);
    if (path[0] === "link" && path[2] === "login" && path.length === 3 && request.method === "POST") return linkLogin(env, path[1]);
    if (path[0] === "oauth" && path[1] === "confirm" && path.length === 2 && request.method === "POST") return grantConfirm(request, env);
    return json({ error: "not found" }, 404);
  },
  async admin({ method, path, body }, env) {
    // One person's authorisation to act as them on GitHub: whether it stands, and taking it away (here only).
    if (path[0] === "github" && path[1] === "grants" && path.length === 6 && (method === "GET" || method === "DELETE")) {
      const name = await grantName({ tenant: path[2], chat_app_id: path[3], tenant_key: path[4], open_id: path[5] });
      if (method === "DELETE") await env.GITHUB_GRANTS.getByName(name).drop();
      return json(await env.GITHUB_GRANTS.getByName(name).status());
    }
    // Which installations of the App are a tenant's: read only (registering one moves it, so it is no way to find out).
    if (path[0] === "tenants" && path[2] === "github-installations" && path.length === 3 && method === "GET") return json({ installations: await registry(env).githubInstallations(path[1]) });
    if (path[0] !== "tenants" || method !== "POST") return undefined;
    if (path[2] === "github-installations") {
      await registry(env).linkGithubInstallation(String((await body()).installation_id ?? ""), path[1]);
      return json({ ok: true });
    }
    if (path[2] === "github-repos") {
      // The secret is returned once, to be set on that repository's webhook.
      return json({ ok: true, ...(await registry(env).linkGithubRepo(String((await body()).repo ?? ""), path[1])) });
    }
    return undefined;
  },
  // A comment is Markdown. Nobody is reminded by `mention` there (it is not carried out for comments).
  channel: { shows: () => ({ markdown: true, reminds: false }), deliver: deliverGithub, standing: async (env, scope, subject) => {
    const run = await githubDispatch(env, "standing", () => commentStanding, c => c.pins.discussionStanding.nativeForOwner(c.binding(c.channel.standing, "standing")));
    return run(env, scope, subject);
  } },
};

const TRUSTED_ASSOCIATIONS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
// The agent's own handle, whole: "@always-on-agent-staging" is someone else.
const DEFAULT_HANDLE = "always-on-agent";
/** Matches a mention of exactly this handle (not a longer one that starts with it), or "/agent". */
const mentionOf = (handle: string, flags = "i") =>
  new RegExp(`(?<![\\w@/.-])@${handle.replace(/[^\w-]/g, "")}(?:\\[bot\\])?(?![\\w-])|^\\s*\\/agent(?![\\w-])`, flags);

/**
 * A comment's own words: without the lines it quotes from others and without code. Fences follow
 * GitHub's rule: a block opened by a run of backticks or tildes is closed only by a run of the same
 * character at least as long, so a shorter fence inside it is part of the code.
 */
function ownWords(body: string): string {
  const kept: string[] = [];
  let fence: { char: string; length: number; prefix: string } | undefined;
  let quoting = false;
  // HTML quotes, examples and comments are also inert. For nested or unclosed HTML blocks,
  // conservatively ignore the rest of the line and following text until all blocks have closed.
  body = body.replace(/<!--[\s\S]*?(?:-->|$)/g, " ");
  const htmlBlocks: string[] = [];
  const visible = body.split(/(<\/?(?:blockquote|pre|code)\b[^>]*>)/gi).map(part => {
    const tag = /^<(\/?)(blockquote|pre|code)\b/i.exec(part);
    if (!tag) return htmlBlocks.length ? " " : part;
    const kind = tag[2].toLowerCase();
    if (!tag[1]) htmlBlocks.push(kind);
    else if (htmlBlocks.at(-1) === kind) htmlBlocks.pop();
    return " ";
  }).join("");
  for (const line of visible.split("\n")) {
    // At any indentation: inside a list item a fence sits deeper than three spaces. Taking a line
    // for code when it was not only means a mention there has to be made again.
    const opener = /^([ \t>*+\-\d.)]*)(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      // Closed only by a bare run of the same character, at least as long, in the same container:
      // a fence quoted inside the code does not end it.
      if (opener && opener[1] === fence.prefix && opener[2][0] === fence.char && opener[2].length >= fence.length && opener[3].trim() === "") fence = undefined;
      continue;
    }
    if (opener) {
      fence = { char: opener[2][0], length: opener[2].length, prefix: opener[1] };
      continue;
    }
    if (line.trim() === "") {
      quoting = false;
      continue;
    }
    // A quoted line, and the lines that run on from it until a blank one, are someone else's words.
    if (/^\s*>/.test(line)) quoting = true;
    if (quoting) continue;
    // Indented far enough to be a code block.
    if (/^( {4}|\t)/.test(line)) continue;
    kept.push(line);
  }
  // Code spans, which may run over several lines.
  return kept.join("\n").replace(/(`+)[\s\S]*?\1/g, " ");
}

/**
 * The lines of each file that a comment can be attached to: those the pull request adds or shows
 * as context, numbered as in the new version of the file. GitHub refuses a comment anywhere else,
 * and with it the whole review. Only the files in `wanted` are looked at, when it is given.
 */
export function commentableLines(files: { filename?: string; patch?: string }[], wanted?: Set<string>, side: "RIGHT" | "LEFT" = "RIGHT"): Map<string, Set<number>> {
  const lines = new Map<string, Set<number>>();
  for (const file of files) {
    if (!file.filename || !file.patch || (wanted && !wanted.has(file.filename))) continue;
    const set = new Set<number>();
    let at = 0;
    let remaining = 0;
    for (const line of file.patch.split("\n")) {
      const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (hunk) {
        at = Number(side === "LEFT" ? hunk[1] : hunk[3]);
        remaining = Number((side === "LEFT" ? hunk[2] : hunk[4]) ?? 1);
      } else if (at > 0 && remaining > 0 && (line.startsWith(" ") || line.startsWith(side === "LEFT" ? "-" : "+"))) {
        // Context always belongs on RIGHT. LEFT is only for a removed line with an old-side hunk coordinate.
        if (side === "RIGHT" || line.startsWith("-")) set.add(at);
        at++;
        remaining--;
      }
    }
    lines.set(file.filename, set);
  }
  return lines;
}

/**
 * Makes text that came from a worker safe to post under the agent's name. A finding is evidence
 * copied from an unattended process, so it must not act on anyone: a mention would notify a
 * person, and a suggestion block would offer them a change to apply.
 *
 * Code is left exactly as it is, in fenced blocks, indented blocks and code spans alike: a
 * command someone copies must be the command that was written, and nothing in code notifies
 * anyone. In prose, a mention is put in a code span, where it is plainly visible and inert. A
 * suggestion block becomes an ordinary code block.
 *
 * `allowed`: names (in lower case) whose mention is left as it is: the ones a person wrote
 * themselves, where the text goes out in their name.
 */
export function inert(text: string, allowed?: ReadonlySet<string>): string {
  return prose(text, (passage) => passage.replace(MENTION, (match, span, name) => (span || allowed?.has(String(name).toLowerCase()) ? match : `\`@${name}\``)));
}

/** A path shown literally, whatever characters it holds, spaces included. */
export function literal(path: string): string {
  const fence = "`".repeat(Math.max(0, ...[...path.matchAll(/`+/g)].map((run) => run[0].length)) + 1);
  return `${fence} ${path.replace(/[\r\n\t]/g, " ")} ${fence}`;
}

/**
 * The account this deployment posts as, where that is known: an App's bot. With a plain token, or
 * an App whose handle is not configured, it is not known, and an earlier post is then recognised
 * by its marker alone.
 */
function self(env: Env): string | undefined {
  return env.GITHUB_APP_ID && env.GITHUB_BOT_HANDLE ? `${env.GITHUB_BOT_HANDLE}[bot]`.toLowerCase() : undefined;
}

/**
 * Whether something found on GitHub is this agent's own earlier post of the message with this
 * marker: it ends in the marker and, where the posting account is known, was posted by it.
 * Someone else's text that merely quotes the marker is not.
 */
export function isOurs(found: { body?: string; user?: { login?: string } }, marker: string, own: string | undefined): boolean {
  if (!found.body?.trimEnd().endsWith(marker)) return false;
  return own === undefined || found.user?.login?.toLowerCase() === own;
}

/** Throws for a response that was not a success, carrying GitHub's own word on when to try again. */
async function refused(response: Response, doing: string): Promise<never> {
  const text = await response.text().catch(() => "");
  const said = `GitHub returned ${response.status} ${doing}: ${text.slice(0, 200)}`;
  const notBefore = retryAt(response, text);
  throw notBefore ? new DeliveryDeferred(said, notBefore) : new Error(said);
}

/** When GitHub says it may be asked again, for an answer that held it off (a rate limit), from that answer and what it said; undefined for any other answer. */
/** Whether GitHub asked for the next request to wait. */
function mustWait(response: Response): boolean {
  return response.headers.has("retry-after") || response.headers.get("x-ratelimit-remaining") === "0" || response.status === 429;
}

type Headers = Record<string, string>;
const SEARCH_PAGES = 10;

/**
 * An earlier attempt at this message posted as a pull request review, if one got through. Reviews
 * are listed oldest first and cannot be asked for by time, so they are read from the newest back
 * to before the message was written. If that cannot be finished, this throws: not knowing whether
 * something is already there is no reason to post it again.
 */
async function earlierReview(headers: Headers, pull: string, marker: string, since: number, own: string | undefined): Promise<Receipt | undefined> {
  type Listed = { id: number; body?: string; state?: string; submitted_at?: string; user?: { login?: string } };
  const read = async (page: number) => {
    const listed = await githubFetch(`${pull}/reviews?per_page=100&page=${page}`, { headers }, { entry: "event" });
    if (!listed.ok) await refused(listed, "listing reviews");
    return { batch: (await listed.json()) as Listed[], link: listed.headers.get("link") ?? "" };
  };
  // A draft nobody can see yet is not a published review.
  const ours = (batch: Listed[]): Receipt | undefined => {
    const found = batch.find((each) => each.state !== "PENDING" && isOurs(each, marker, own));
    return found && { subject: `github:review:${found.id}`, holder: fingerprint(found.body ?? ""), posted_at: Date.parse(found.submitted_at ?? "") || undefined };
  };
  const first = await read(1);
  const last = Number(/[?&]page=(\d+)[^>]*>;\s*rel="last"/.exec(first.link)?.[1] ?? NaN);
  if (Number.isFinite(last)) {
    for (let page = last, pages = 0; page >= 1; page--, pages++) {
      if (pages >= SEARCH_PAGES) throw new Error("too many reviews on this pull request to tell whether this one was already posted");
      const { batch } = page === 1 ? first : await read(page);
      const found = ours(batch);
      if (found) return found;
      if (batch.some((each) => (Date.parse(each.submitted_at ?? "") || Infinity) < since)) return undefined;
    }
    return undefined;
  }
  // No "last" link: one page, or a listing that only says what comes next. Follow it to the end.
  let current = first;
  for (let page = 1; ; page++) {
    const found = ours(current.batch);
    if (found) return found;
    if (!/rel="next"/.test(current.link)) return undefined;
    if (page >= SEARCH_PAGES) throw new Error("too many reviews on this pull request to tell whether this one was already posted");
    current = await read(page + 1);
  }
}

/** An earlier attempt at this message posted as an ordinary comment, if one got through. */
async function earlierComment(headers: Headers, comments: string, marker: string, since: number, own: string | undefined, thread?: string): Promise<{ id: number; body?: string; created_at?: string } | undefined> {
  // Only comments since the message was written can be an earlier attempt at it. The list is
  // oldest first and paged, so it is followed to its end; if it has no end within the budget, the
  // answer is not known and nothing is posted.
  for (let page = 1; ; page++) {
    if (page > SEARCH_PAGES) throw new Error("too many comments here to tell whether this one was already posted");
    const recent = await githubFetch(`${comments}?per_page=100&page=${page}&since=${encodeURIComponent(new Date(since).toISOString())}`, { headers, redirect: "manual" }, { entry: "event" });
    if (!recent.ok) await refused(recent, "listing comments");
    const batch = (await recent.json()) as { id: number; body?: string; created_at?: string; user?: { login?: string } }[];
    const found = batch.find((comment) => (!thread || String((comment as { in_reply_to_id?: number }).in_reply_to_id) === thread) && isOurs(comment, marker, own));
    if (found) return found;
    if (batch.length < 100) return undefined;
  }
}

/**
 * Posts a review of the pull request's current head: the summary as its body, each comment on
 * its line. It only comments; approving or requesting changes is left to people.
 *
 * A comment on a line the change neither touches nor shows is kept, in the body, with its file
 * and line: GitHub accepts comments only on lines of the diff.
 */
async function postReview(headers: Headers, pull: string, head: string, review: CodeReview, marker: string, claim: () => Promise<Headers>): Promise<Receipt> {
  // Which of the lines asked for can take a comment. Pages are read as they come and only the
  // files in question are looked at; a pull request can list up to 3,000 files.
  const wanted = new Set(review.comments.map((c) => c.path));
  const lines = new Map<string, Set<number>>();
  for (let page = 1; wanted.size > 0 && page <= 30; page++) {
    const listed = await githubFetch(`${pull}/files?per_page=100&page=${page}`, { headers }, { entry: "event" });
    if (!listed.ok) await refused(listed, "listing the changed files");
    const batch = (await listed.json()) as { filename?: string; patch?: string }[];
    for (const [path, set] of commentableLines(batch, wanted)) lines.set(path, set);
    if (batch.length < 100) break;
  }
  const placed = review.comments.filter((c) => lines.get(c.path)?.has(c.line));
  const body = (attached: typeof placed) => {
    const rest = review.comments.filter((c) => !attached.includes(c));
    return [inert(review.summary), `Reviewed at ${head.slice(0, 7)}.`, ...(rest.length > 0 ? ["Not on a line this pull request changes or shows:", ...rest.map(inWords)] : []), marker].join("\n\n");
  };
  const post = async (attached: typeof placed) =>
    fetch(`${pull}/reviews`, {
      method: "POST",
      headers: await claim(),
      // The commit is named, so the comments stay on the revision that was reviewed even if the
      // pull request moves between reading it and posting.
      body: JSON.stringify({ commit_id: head, event: "COMMENT", body: body(attached), comments: attached.map((c) => ({ path: c.path, line: c.line, side: "RIGHT", body: inert(c.body) })) }),
    });
  let response = await post(placed);
  // GitHub would not take one of the lines after all: the same review, all in the body. Only for
  // that, and never when it asked for a pause. Any other refusal is not answered by posting again;
  // it is left to the next attempt, which first looks for what is already there.
  if (response.status === 422 && placed.length > 0 && !mustWait(response)) {
    const errors = JSON.stringify(((await response.clone().json().catch(() => ({}))) as { errors?: unknown }).errors ?? "");
    if (/\b(line|position|diff|path|hunk)\b/i.test(errors)) response = await post([]);
  }
  if (!response.ok) await refused(response, "posting the review");
  const created = (await response.json()) as { id: number; body?: string };
  return { subject: `github:review:${created.id}`, holder: fingerprint(created.body ?? "") };
}

/** One comment of a review, in words: where it is about, shown literally, then what it says. */
function inWords(comment: CodeReview["comments"][number]): string {
  return `${literal(`${comment.path}:${comment.line}`)}\n${inert(comment.body)}`;
}

/** A short fingerprint of a comment's text, to tell two revisions with the same timestamp apart. */
export function fingerprint(text: string): string {
  let a = 0xdeadbeef;
  let b = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 2654435761);
    b = Math.imul(b ^ c, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return `${(b >>> 0).toString(16)}${(a >>> 0).toString(16)}:${text.length}`;
}

function discussionPath(subject: string): { path: string; id: string; kind: string } | undefined {
  const comment = /^github:(comment|inline):([1-9]\d*)$/.exec(subject);
  if (comment) return { path: `${comment[1] === "inline" ? "pulls" : "issues"}/comments/${comment[2]}`, id: comment[2], kind: comment[1] };
  const body = /^github:(pr-body|issue-body):([1-9]\d*):([1-9]\d*)$/.exec(subject);
  if (body) return { path: `${body[1] === "pr-body" ? "pulls" : "issues"}/${body[2]}`, id: body[3], kind: body[1] };
}

/** Re-read the addressed object with the original installation. No URL or login from message text is followed. */
export async function discussionStands(headers: Headers, address: Target["address"], writing = false): Promise<boolean> {
  const source = discussionPath(address.subject ?? "");
  if (!source || !/^\d+$/.test(address.number) || !/^\d+$/.test(address.account)) return false;
  const base = `https://api.github.com/repos/${address.repo}`;
  const get = async (path: string) => {
    const result = await githubFetch(base + "/" + path, { headers, redirect: "manual" }, { entry: "event" });
    if (result.status === 404 || result.status === 410) return null;
    if (!result.ok) await refused(result, "verifying the discussion");
    return await result.json() as { id?: number; number?: number; user?: { id?: number; login?: string }; body?: string; pull_request_url?: string; issue_url?: string; pull_request?: unknown; pull_request_review_id?: number; state?: string; in_reply_to_id?: number; updated_at?: string; permission?: string };
  };
  const item = await get(source.path);
  if (!item || String(item.id) !== source.id || String(item.user?.id) !== address.account || typeof item.body !== "string" || fingerprint(item.body) !== address.holder) return false;
  if (source.kind === "inline" || source.kind === "comment") {
    const inline = source.kind === "inline";
    const belongs = (obj: typeof item) => (inline ? obj.pull_request_url : obj.issue_url)?.toLowerCase() === `${base}/${inline ? "pulls" : "issues"}/${address.number}`.toLowerCase();
    if (!belongs(item) || Date.parse(item.updated_at ?? "") !== Number(address.revision)) return false;
    if (inline) {
      if (String(item.in_reply_to_id ?? item.id) !== address.thread || !Number.isSafeInteger(item.pull_request_review_id)) return false;
      // Draft reviews are visible to their author only. Verify publication before quoting or sharing a link.
      const review = await get(`pulls/${address.number}/reviews/${item.pull_request_review_id}`);
      if (!review || review.id !== item.pull_request_review_id || !["APPROVED", "CHANGES_REQUESTED", "COMMENTED", "DISMISSED"].includes(review.state ?? "")) return false;
      if (item.in_reply_to_id) {
        const root = await get("pulls/comments/" + item.in_reply_to_id);
        if (!root || root.id !== item.in_reply_to_id || root.in_reply_to_id != null || !belongs(root)) return false;
      }
    }
  } else if (String(item.number) !== address.number || (source.kind === "issue-body" && item.pull_request != null)) return false;
  if (!writing) return true;
  const login = item.user?.login;
  if (!login || !/^[a-z\d-]+$/i.test(login)) return false;
  const permission = await get(`collaborators/${login}/permission`);
  return String(permission?.user?.id) === address.account && ["write", "admin", "maintain"].includes(permission?.permission ?? "");
}

/**
 * Asks GitHub what a comment says now. Webhooks can lag, so before an approval is acted on the
 * comment it was read from is looked at again. If GitHub cannot be asked, for whatever reason,
 * this throws: an approval is not acted on unseen. Returns undefined only for a subject that is
 * not a GitHub comment of this scope. A subject looks like "github:comment:123".
 */
export async function commentStanding(env: Env, scope: Scope, subject: string): Promise<Standing | undefined> {
  const source = discussionPath(subject);
  if (!source || scope.kind !== "repo") return undefined;
  const issued = await githubTokenFor(env, scope.tenant, scope.id);
  if (!issued) throw new Error("the repository cannot be read");
  const response = await fetch(`https://api.github.com/repos/${scope.id}/${source.path}`, {
    headers: { authorization: `Bearer ${issued.token}`, accept: "application/vnd.github+json", "user-agent": "always-on-agent" },
  });
  if (response.status === 404 || response.status === 410) return { revision: Number.MAX_SAFE_INTEGER, holder: "", deleted: true, edited: true };
  if (!response.ok) throw new Error(`GitHub could not be asked what the comment says now (${response.status})`);
  const comment = (await response.json()) as { body?: string; updated_at?: string; created_at?: string };
  // A comment that was ever edited says so, even if it was later put back as it was.
  return { revision: Date.parse(comment.updated_at ?? comment.created_at ?? "") || 0, holder: fingerprint(comment.body ?? ""), deleted: false, edited: comment.updated_at !== comment.created_at };
}

/**
 * The person of a tenant who authorised GitHub, in the chat, as this account: GitHub itself said
 * then that the account is theirs, so on GitHub they are that person, with nothing set up by
 * hand. While the account is theirs there: given up, it is nobody's again. None where that
 * cannot be asked just now (they are then taken as not known, which lets nothing through).
 */
export async function personAs(env: Env, tenant: string, account: string, at?: { app_id: string; tenant_key: string }): Promise<{ person: string; binding: string } | null> {
  if (!/^\d+$/.test(account)) return null;
  try {
    const noted = await registry(env).githubPersonGrant(tenant, account);
    const now = noted ? await env.GITHUB_GRANTS.getByName(noted.grant).personOf(Number(account), at) : null;
    // (The note and the grant have to say the same binding: one of them left over from another is not it.)
    return noted && now && now.binding === noted.binding ? now : null;
  } catch {
    return null;
  }
}

export async function handleGithubWebhook(request: Request, env: Env): Promise<Response> {
  // Until the signature has been checked the caller is unknown, so every refusal is the same 401,
  // whatever was wrong: a missing header, a body that is not JSON, an unknown source, a bad signature.
  const refused = () => json({ error: "not accepted" }, 401);
  const raw = await request.text();
  const type = request.headers.get("x-github-event");
  if (!type) return refused();
  let payload: any;
  try {
    payload = JSON.parse(raw);
  } catch {
    return refused();
  }

  // A person took their authorisation of the App away on GitHub. It names no installation and no
  // repository: it is the App's own, signed with the App's secret, and is about that account
  // wherever it authorised.
  if (type === "github_app_authorization") {
    if (!env.GITHUB_WEBHOOK_SECRET || !(await verifiedSignature(env, env.GITHUB_WEBHOOK_SECRET, raw, request.headers.get("x-hub-signature-256")))) return refused();
    const account: unknown = payload?.sender?.id;
    if (payload?.action !== "revoked" || typeof account !== "number") return json({ ignored: "nothing to do" }, 202);
    return json({ revoked: await authorisationRevoked(env, account) }, 202);
  }

  // Nothing in the body is believed yet; it is only used to pick which secret must have signed it.
  // An App delivery names its installation and is signed with the App's secret. A webhook set on
  // one repository names only the repository and is signed with that repository's own secret, so
  // knowing one repository's secret is no help in forging events for another.
  const installationId: unknown = payload?.installation?.id;
  const installation = typeof installationId === "number" || typeof installationId === "string" ? String(installationId) : undefined;
  const repoName: unknown = payload?.repository?.full_name;
  const linkedRepo = typeof repoName === "string" && /^[\w.-]+\/[\w.-]+$/.test(repoName) ? await registry(env).githubRepo(repoName) : null;
  let tenant: string | null;
  let secret: string | null | undefined;
  if (installation) {
    tenant = await registry(env).tenantForGithubInstallation(installation);
    secret = env.GITHUB_WEBHOOK_SECRET;
    // A repository claimed by one tenant must not arrive through another tenant's installation.
    if (tenant && linkedRepo && linkedRepo.tenant !== tenant) tenant = null;
  } else {
    tenant = linkedRepo?.tenant ?? null;
    secret = linkedRepo?.secret;
  }
  if (!tenant || !secret || !(await verifiedSignature(env, secret, raw, request.headers.get("x-hub-signature-256")))) return refused();

  // A webhook set on one repository says, as it is made (or asked to again), which events it is sent: noted, as of
  // then, for whoever asks whether what is opened there reaches here (RFC #201 §8). Only what that says, when.
  if (type === "ping" && !installation && linkedRepo) {
    const hook = payload?.hook;
    if (Array.isArray(hook?.events) && hook.events.every((each: unknown) => typeof each === "string")) await registry(env).notePing(String(repoName), { events: hook.events, active: hook.active === true });
    return json({ ok: true }, 202);
  }
  // What changed for an installation that watches may wait on (#223): only that it is looked at again soon, once for each
  // delivery (by GitHub's id for it); nothing is taken from what it says.
  if (installation && ((type === "installation" && ["new_permissions_accepted", "suspend", "unsuspend", "deleted"].includes(String(payload?.action))) ||
      (guidanceEnabled(env) && ((type === "installation" && payload?.action === "created") || type === "installation_repositories")))) {
    const delivery = request.headers.get("x-github-delivery");
    if (delivery && /^[\w-]{1,100}$/.test(delivery)) await registry(env).installationChanged(installation, delivery);
    return json({ ok: true }, 202);
  }
  // What was opened, for the chats that watch the repository (RFC #201): kept before anything is answered, apart from
  // the repository's own conversation, which is not woken for it.
  const normalized = await channelEvent(env, type, payload, env.GITHUB_BOT_HANDLE || DEFAULT_HANDLE);
  const direct = normalized?.event?.data?.github_discussion === true ? normalized.event : undefined;
  if (installation && normalized?.event?.kind === "message" && !Number.isSafeInteger(payload.repository?.id)) return refused();
  if (!direct && installation && guidanceEnabled(env) && typeof repoName === "string" && /^[\w.-]+\/[\w.-]+$/.test(repoName) && Number.isSafeInteger(payload.repository.id)) {
    const repo = repoName.toLowerCase(), id = payload.repository.id;
    if (!await registry(env).githubSetupSeen({tenant,installation,repo,id})) {
      // Enrollment verifies repository identity and coverage. An observation failure can be retried by cron/first use.
      await githubTokenFor(env,tenant,repo,"cover",installation,id).catch(() => undefined);
    }
  }
  let mentionUnavailable = false;
  if (direct) {
    const covered = await githubTokenFor(env, tenant, normalized!.repo, "cover", installation, Number(payload.repository.id)).catch(() => "unknown" as const);
    if (covered === "unknown") return json({ error: "installation verification unavailable" }, 503);
    if (!covered?.installation) return refused();
    direct.reply_to!.address.installation = covered.installation;
    if (guidanceEnabled(env)) {
      const entry = type === "issues" ? "mention.issue" : type === "pull_request" ? "mention.pr" : type === "pull_request_review_comment" ? "mention.line" : "mention.comment";
      const setup = await registry(env).githubSetupFor({tenant, installation:covered.installation, repo:normalized!.repo, id:Number(payload.repository.id)}, [entry]);
      if (!setup[entry] || setup[entry]?.state === "unknown") return json({error:"configuration temporarily unavailable"}, 503);
      mentionUnavailable = setup[entry]?.state !== "ready";
    }
  }
  const watches = triggerMode(env) === "off" ? { opened: openedOf, update: updateOf } : await githubWatchMatchers(env, type, payload?.action === "opened");
  const opened = watches.opened(type, payload);
  if (opened) await registry(env).takeOpened(tenant, opened, { ...opened, ...(installation ? { installation } : {}), ...(direct && !mentionUnavailable ? { mention: direct.reply_to!.address } : {}) });
  // Updates of what is there (RFC #231): comments, state changes, review requests and reviews; none of their words kept,
  // and nothing of what we did ourselves. And words an update was told from that were taken back.
  const update = watches.update(type, payload, env.GITHUB_APP_ID || undefined);
  if (update) await registry(env).takeUpdate(tenant, update, { ...update, ...(installation ? { installation } : {}), ...(direct && !mentionUnavailable ? { mention: direct.reply_to!.address } : {}) });
  if (env.TEAM_WORKFLOWS === "dispatch" && installation && typeof repoName === "string" &&
      /^[\w.-]+\/[\w.-]+$/.test(repoName) && Number.isSafeInteger(payload.repository?.id)) {
    const ci = ciSignal(type, payload);
    const prHead =
      type === "pull_request" &&
      typeof payload.pull_request?.head?.sha === "string" &&
      /^[0-9a-f]{40,64}$/i.test(payload.pull_request.head.sha)
        ? payload.pull_request.head.sha
        : undefined;
    const fact = opened ? { trigger: "watch." + opened.kind, revision: ["opened",opened.kind,opened.object_id], occurred: opened.opened_at, number: opened.number, ...(prHead ? { head: prHead } : {}) } :
      update ? { trigger: "watch." + update.watch, revision: ["update",update.event_key], occurred: update.at, number: update.number, ...(prHead ? { head: prHead } : {}) } :
      ci ? { trigger: "ci." + ci.source, revision: [ci.source,ci.object,ci.head,ci.context,ci.attempt,ci.state,ci.revision],
        occurred: Date.parse(ci.revision), head: ci.head } : undefined;
    const facts = fact ? [fact] : [];
    if (direct && !direct.data?.reply_only && !mentionUnavailable && Number.isSafeInteger(direct.data?.revision)) {
      const trigger = type === "issues" ? "mention.issue" : type === "pull_request" ? "mention.pr" :
        type === "pull_request_review_comment" ? "mention.line" : "mention.comment";
      facts.push({ trigger, revision: fact?.revision ?? [direct.source_id,String(direct.data!.revision)],
        occurred:Number(direct.data!.revision), number:Number(direct.data!.number) });
    }
    const routing: RoutingFact | undefined = workflowOntologyEnabled(env)
      ? (() => {
          const out: RoutingFact = {};
          if (typeof payload.action === "string") out.action = payload.action;
          if (type === "pull_request" && payload.pull_request && typeof payload.pull_request === "object") {
            if (typeof payload.pull_request.draft === "boolean") out.draft = payload.pull_request.draft;
            if (typeof payload.pull_request.base?.ref === "string") out.baseRef = payload.pull_request.base.ref;
          }
          if (type === "check_run" && typeof payload.check_run?.conclusion === "string") {
            out.conclusion = payload.check_run.conclusion;
          }
          return Object.keys(out).length ? out : undefined;
        })()
      : undefined;
    for (const item of facts) {
      if (!Number.isFinite(item.occurred)) continue;
      const { revision, ...fields } = item;
      const { digest } = await import("./declarations/content");
      // Only provider object identities can join a native receipt.
      const providerRef = type === "issue_comment" && payload.action === "created" && Number.isSafeInteger(payload.comment?.id) ? "comment:"+payload.comment.id :
        type === "pull_request_review" && payload.action === "submitted" && Number.isSafeInteger(payload.review?.id) ? "review:"+payload.review.id :
        ci ? "commit:"+ci.head : undefined;
      await registry(env).recordWorkflowEvent(tenant, { ...fields, ...(providerRef && {providerRef}), ...(routing && {routing}), key: await digest(revision), event:type,
        repository:repoName.toLowerCase(), repositoryId:payload.repository.id, installation });
    }
  }
  const gone = materialGoneOf(type, payload);
  if (gone) await registry(env).watchMaterialGone(tenant, gone.repo_id, gone.ref);

  if (installation && type === "issue_comment" && typeof repoName === "string" && /^[\w.-]+\/[\w.-]+$/.test(repoName) &&
      Number.isSafeInteger(payload.repository.id) && Number.isSafeInteger(payload.issue?.number) && ["created","edited","deleted"].includes(payload.action)) {
    const comment = ciComment(payload.comment);
    if (comment) await env.BRAIN.getByName(scopeName({tenant,kind:"repo",id:repoName.toLowerCase()})).githubOperationComment(
      payload.repository.id,payload.issue.number,installation,payload.action,comment,payload.sender?.id === comment.account && payload.sender?.type === "User");
  }
  if (typeof repoName === "string" && ciRollout(env, tenant, repoName, payload.repository.id)) {
    const scope = scopeName({tenant,kind:"repo",id:repoName.toLowerCase()});
    const brain = env.BRAIN.getByName(scope);
    if (CI_EVENTS.has(type)) {
      const signal = ciSignal(type,payload);
      if (!signal) return json({ignored:"not a supported CI revision"},202);
      if (guidanceEnabled(env) && installation) {
        const key = CI_SOURCES.find(k=>k.slice(3) === type)!;
        const setup = await registry(env).githubSetupFor({tenant,repo:repoName.toLowerCase(),id:signal.repoId,installation},[key]);
        if (!setup[key] || setup[key]?.state === "unknown") return json({error:"configuration temporarily unavailable"},503);
        if (setup[key]?.state !== "ready") return json({ignored:"CI source not ready"},202);
      }
      return json({...(await brain.ciEvent(signal)),scope,kind:"github.ci_signal"},202);
    }
    if (type==="issue_comment" && ciRepairRollout(env,tenant,repoName,payload.repository.id) && payload.issue?.pull_request && ["created","edited","deleted"].includes(payload.action)) {
      const comment=ciComment(payload.comment);
      if (comment && Number.isSafeInteger(payload.issue.number)) await brain.ciPushComment(payload.repository.id,payload.issue.number,payload.action,comment,payload.sender?.id===comment.account && payload.sender?.type==="User");
    }
    if (type === "pull_request" && CI_PR_ACTIONS.has(payload.action)) {
      const pull = ciPull(payload.pull_request,payload.repository.id);
      await brain.ciPullChanged(payload.repository.id,payload.pull_request?.number,pull?.head ?? null,payload.action === "ready_for_review");
    }
  }

  if (!normalized) return json({ ignored: `nothing to do for ${type}.${payload.action ?? ""}` }, 202);

  const scope: Scope = { tenant, kind: "repo", id: normalized.repo };
  const brain = env.BRAIN.getByName(scopeName(scope));

  if (normalized.lifecycle) {
    const event = normalized.lifecycle;
    if (reviewsByItself(env)) await brain.ingest(event);
    else if (event.supersedes) await brain.ingest({ ...event, supersedes: { ...event.supersedes, void: true } });
  }

  // A comment that was edited or deleted: what was said in it before no longer stands, whoever
  // changed it and in whatever order GitHub delivers the events.
  // An edit that leaves nothing for the agent (the mention or the code was taken out, or someone
  // else made it) still voids the earlier text, and says so: no new message will follow it.
  const dropped = async (why: string) => {
    if (normalized.revise) await brain.revise(normalized.revise.subject, normalized.revise.revision, normalized.revise.deleted, normalized.revise.deleted ? "" : NOT_FOR_THE_AGENT);
    return json({ ignored: why }, 202);
  };
  const event = normalized.event;
  if (!event || mentionUnavailable) return dropped(mentionUnavailable ? "reply unavailable" : "recorded");

  // A linked account acts as that tenant user; an unlinked one is still identified, just not as a
  // user. Accounts are linked by GitHub's numeric id, which never changes hands. A login can be
  // renamed and then claimed by someone else.
  if (event.principal.kind === "human") {
    const accountId = event.principal.id.replace(/^github:/, "");
    // (One an operator linked is who the operator said, before anything else.)
    const linked = await registry(env).resolveIdentity(tenant, "github", accountId);
    const connected = linked === null ? await personAs(env, tenant, accountId) : null;
    // (Named apart from every name an operator can give, so that the two are never taken for one
    // another where a task is somebody's; and kept with the binding it was known by, which is
    // asked about again before their word decides anything.)
    const user = linked ?? (connected ? memberKey(connected.person) : null);
    // A user id of the form "github:…", which can no longer be given, was never counted as a
    // member in a repository. It still is not.
    if (user) event.principal = { ...event.principal, id: user, unlinked: user.startsWith("github:") ? true : undefined, ...(connected ? { self_connected: true as const } : {}) };
    if (connected) event.data = { ...event.data, binding: connected.binding };
  }
  // An unaddressed comment is only for the agent if it quotes the code of a question that is open
  // in that same pull request. The whole comment is checked, however long it is.
  if (normalized.onlyIfQuotes !== undefined && !(await brain.quotesOpenQuestion(normalized.onlyIfQuotes, event.session_key))) {
    return dropped("the comment does not address the agent");
  }
  // Word that a pull request was opened or pushed to is something to look at by itself only where
  // the deployment says so. Elsewhere it is taken in as one that ends what waits and is not taken
  // up (see InboundEvent.supersedes): someone who asks there is still answered.
  if (event.kind === "github.pull_request" && !reviewsByItself(env)) {
    if (!event.supersedes) return json({ ignored: "pull requests are looked at only when someone asks" }, 202);
    event.supersedes = { ...event.supersedes, void: true };
  }
  const result = await brain.ingest(event);
  return json({ ...result, scope: scopeName(scope), kind: event.kind }, 202);
}

/**
 * Exported for tests. Returns undefined for events the agent does not act on.
 *
 * The dedupe id is built from the signed body (what happened, to what, at which revision), not from
 * the delivery header: that header is outside the signature, so a captured request could be replayed
 * under a new delivery id.
 */
type Normalized = { repo: string; event?: InboundEvent; lifecycle?: InboundEvent; onlyIfQuotes?: string; revise?: { subject: string; revision: number; deleted: boolean; holder: string } };

export function normalize(
  type: string,
  payload: any,
  /** The agent's own account name on GitHub, which is how people address it. */
  handle: string = DEFAULT_HANDLE,
): Normalized | undefined {
  const repo: string | undefined = payload.repository?.full_name;
  if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo)) return undefined;
  const sender = payload.sender ?? {};
  const base = { source: "github" };
  // Identified by the account's numeric id; the login is only for display.
  const account = `github:${Number.isInteger(sender.id) ? sender.id : `login:${sender.login}`}`;
  const person = (explicit: boolean): Principal =>
    sender.type === "Bot"
      ? { kind: "automation", id: account, display: sender.login, explicit: false }
      : // Not a tenant user until the account is found to be linked to one (see handleGithubWebhook).
        { kind: "human", id: account, display: sender.login, explicit, unlinked: true };
  const replyTo = (number: number): Target => ({ connector: "github", address: { repo, number: String(number) } });

  const pr = type === "pull_request" || type === "pull_request_review_comment" || Boolean(payload.issue?.pull_request);
  const inline = type === "pull_request_review_comment";
  const opening = type === "issues" || type === "pull_request";
  const item = opening ? (pr ? payload.pull_request : payload.issue) : payload.comment;
  const number = (pr && type !== "issue_comment" ? payload.pull_request : payload.issue)?.number;
  const positive = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) > 0;
  let addressed: Normalized | undefined;
  if ((opening || inline || type === "issue_comment") && positive(number) && positive(item?.id)
      && !(type === "issues" && payload.issue?.pull_request)) {
    const kind = opening ? (pr ? "pr-body" : "issue-body") : inline ? "inline" : "comment";
    const subject = opening ? `github:${kind}:${number}:${item.id}` : `github:${kind}:${item.id}`;
    const holder = fingerprint(String(item.body ?? ""));
    const revision = Date.parse(item.updated_at ?? item.created_at ?? "") || 0;
    const revise = { subject, revision, deleted: false, holder };
    if (payload.action === "deleted") return { repo, revise: { subject, revision: Number.MAX_SAFE_INTEGER, deleted: true, holder: "" } };
    if (payload.action === "edited") return { repo, revise };
    const body = typeof item.body === "string" ? item.body : "";
    const ordinary = !opening && !inline;
    const ours = body.includes("<!-- always-on-agent:") || item.performed_via_github_app != null || item.user?.type === "Bot" || /\[bot\]$/i.test(sender.login ?? "");
    if (payload.action === (opening ? "opened" : "created") && positive(sender.id) && item.user?.id === sender.id && sender.type === "User" && !ours && TRUSTED_ASSOCIATIONS.has(item.author_association)) {
      const words = ownWords(body);
      const mentioned = mentionOf(handle, "im").test(words);
      const thread = inline ? item.in_reply_to_id ?? item.id : undefined;
      if ((mentioned || ordinary) && (!inline || positive(thread))) {
        const target = replyTo(number);
        // A separately addressed approval code on an issue comment still goes through the existing question gate.
        const plain = body.replace(mentionOf(handle, "gim"), "").trim();
        const code = plain.match(/\b[A-Z0-9]{4}\b/g)?.at(-1);
        const namedDecision = ordinary && positive(payload.repository?.id) && code !== undefined && readDecision(plain, code) !== undefined;
        const discussion = positive(payload.repository?.id) && revision > 0 && mentioned && !namedDecision;
        if (discussion) Object.assign(target.address, { repo_id: String(payload.repository.id), ...(payload.installation?.id ? { installation: String(payload.installation.id) } : {}), subject, revision: String(revision), holder, account: String(sender.id) });
        if (inline) target.address.thread = String(thread);
        addressed = { repo, revise, ...(mentioned && !namedDecision ? {} : { onlyIfQuotes: words }), event: {
          ...base, source_id: `${kind}:${item.id}`, kind: "message", session_key: `pr:${number}`, principal: person(true),
          text: (discussion ? words : body).replace(mentionOf(handle, "gim"), "").trim(),
          data: { number, ...(opening ? {} : { comment_id: item.id }), account: sender.id, is_pull_request: pr,
            where: `${pr ? "pull request" : "issue"} #${number} of ${repo}`, subject, revision, holder,
            ...(discussion ? { github_discussion: true } : {}), ...(mentioned && !namedDecision ? {} : { reply_only: true }) },
          reply_to: target,
        } };
        if (!discussion && (!ordinary || (mentioned && !namedDecision && positive(payload.repository?.id)))) addressed = undefined;
      }
    }
    if (type !== "pull_request") return addressed;
  }

  if (type === "pull_request" && ["opened", "reopened", "ready_for_review", "synchronize", "closed"].includes(payload.action)) {
    const pr = payload.pull_request;
    // Of a pull request only how it stands now is worth looking at: each of these says how it
    // stood at one moment, by GitHub's own clock, and the latest takes the place of the others
    // that still wait. One that says it was closed (or merged) only ends them.
    const at = Date.parse(pr.updated_at ?? "") || 0;
    const closed = payload.action === "closed";
    // The same thing at the same commit, more than once (closed and opened again; pushed back to an
    // earlier commit): each time is another event, told apart by when. One delivered again says the same time.
    const again = at > 0 ? `:${at}` : "";
    // (That it was closed is only for ending the others: where its place in the order cannot be told, it is nothing.)
    if (closed && at === 0) return undefined;
    const lifecycle: InboundEvent = {
      ...base,
      source_id: `pr:${pr.id ?? pr.number}:${payload.action}:${pr.head?.sha ?? ""}${again}`,
      // (Where GitHub does not say when, nothing can be told of the order: such a one supersedes nothing.)
      ...(at > 0 ? { supersedes: { key: `pr:${pr.id ?? pr.number}`, at, ...(closed ? { void: true as const } : {}) } } : {}),
      kind: "github.pull_request",
      session_key: `pr:${pr.number}`,
      principal: person(false),
      text: `Pull request #${pr.number} "${pr.title}" was ${payload.action} by ${sender.login} (${pr.head?.ref} -> ${pr.base?.ref}). ${pr.html_url}`,
      data: { number: pr.number, action: payload.action, head_sha: pr.head?.sha, author: pr.user?.login },
      reply_to: replyTo(pr.number),
    };
    return addressed ? { ...addressed, lifecycle } : { repo, event: lifecycle };
  }

  const failedRun = (type === "check_run" && payload.action === "completed" && payload.check_run?.conclusion === "failure" && payload.check_run) ||
    (type === "workflow_run" && payload.action === "completed" && payload.workflow_run?.conclusion === "failure" && payload.workflow_run);
  if (failedRun) {
    const number: number | undefined = failedRun.pull_requests?.[0]?.number;
    return {
      repo,
      event: {
        ...base,
        source_id: `${type}:${failedRun.id ?? failedRun.head_sha}:failure`,
        kind: "github.ci_failed",
        session_key: number ? `pr:${number}` : `ci:${failedRun.head_branch ?? "unknown"}`,
        // CI failing is nobody's request, whoever pushed or re-ran it.
        principal: { kind: "automation", id: "github:ci", display: "GitHub CI", explicit: false },
        text: `CI failed: "${failedRun.name}" on ${failedRun.head_branch ?? "?"} at ${String(failedRun.head_sha ?? "").slice(0, 7)}. ${failedRun.html_url ?? ""}`,
        data: { number, head_sha: failedRun.head_sha, name: failedRun.name },
        ...(number ? { reply_to: replyTo(number) } : {}),
      },
    };
  }
  return undefined;
}

async function verifiedSignature(env: Env, secret: string, raw: string, signature: string | null) {
  return githubDispatch(env, "verify", () => verifySignature(secret, raw, signature), async c => {
    const pin = c.pins.verifiedWebhook;
    const ports = pin.forOwner(async verify => verify(secret, raw, signature));
    return (await c.binding(c.channel.verify, "channel.verify").run(ports, null, "webhook")) === true;
  });
}

/** The signed body determines both the inbox key and the reply address. Share a
 * normalization within one dispatcher, including PR deliveries carrying two events. */
export function channelEvent(env: Env, type: string, payload: unknown, handle: string) {
  return githubDispatch(env, "normalize", () => normalize(type, payload, handle), async c => {
    const { webhookEvents, webhookKey, replyThread } = c.pins;
    const outputs = new Map<typeof normalize, Normalized | undefined>();
    const once = (run: typeof normalize) => {
      if (!outputs.has(run)) outputs.set(run, run(type, payload, handle));
      return outputs.get(run);
    };
    const result = once(webhookEvents.nativeForOwner(c.binding(c.channel.normalize, "normalize")));
    if (!result) return;
    for (const field of ["event", "lifecycle"] as const) {
      const event = result[field];
      if (!event) continue;
      const source = await c.binding(c.channel.dedupe, "dedupe").run(webhookKey.forOwner(async normalize => once(normalize)![field]!.source_id), null);
      const destination = await c.binding(c.channel.routeReply, "routeReply").run(replyThread.forOwner(async normalize => {
        const target = once(normalize)![field]!.reply_to;
        return target ? JSON.stringify(target) : null;
      }), null, event.session_key);
      event.source_id = source;
      if (destination !== null) event.reply_to = JSON.parse(destination);
      else delete event.reply_to;
    }
    return result;
  }, (a, b) => JSON.stringify(a) === JSON.stringify(b));
}

export async function verifySignature(secret: string, body: string, header: string | null): Promise<boolean> {
  if (!header || !/^sha256=[0-9a-f]{64}$/.test(header)) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const expected = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)));
  const given = header.slice(7);
  // Compare every byte regardless of where the first difference is.
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected[i] ^ Number.parseInt(given.slice(i * 2, i * 2 + 2), 16);
  return diff === 0;
}

/** A verified round speaks on its original PR using only its single-repository installation. */
export async function deliverCiNotice(
  env: Env, tenant: string, repo: string,
  notice: { id: number; epoch: string; number: number; head: string; version: number; state: string; created: number },
  claim: () => boolean,
) {
  const token = await githubTokenFor(env, tenant, repo, "review", undefined, notice.id);
  if (!token?.installation) return false;
  const headers = { authorization: "Bearer " + token.token, accept: "application/vnd.github+json", "content-type": "application/json", "user-agent": "always-on-agent" };
  const base = "https://api.github.com/repos/" + repo;
  const comments = base + "/issues/" + notice.number + "/comments";
  const marker = "<!-- always-on-agent:ci-notice:" + [notice.id, notice.epoch, notice.number, notice.head, notice.version].join(":") + " -->";
  if (await earlierComment(headers, comments, marker, notice.created - 60_000, self(env))) return true;

  const ticket = await recheckAndClaim<Headers, Headers, boolean>({
    recheck: async () => {
      const fresh = await githubTokenFor(env, tenant, repo, "review", token.installation, notice.id);
      if (!fresh?.token || !(fresh.expires_at > Date.now()) || fresh.installation !== token.installation) return { not: false };
      const liveHeaders = { ...headers, authorization: "Bearer " + fresh.token };
      const result = await githubFetch(base + "/pulls/" + notice.number, { headers: liveHeaders, redirect: "manual", signal: AbortSignal.timeout(10_000) }, { entry: "event", credential: "installation" });
      if (result.status === 404 || result.status === 410) return { not: true };
      if (result.status !== 200) return { not: false };
      const pr = ciPull(await result.json(), notice.id);
      return pr?.number === notice.number && pr.head === notice.head ? { ok: liveHeaders } : { not: true };
    },
    claim: headers => claim() ? { ok: headers } : { not: false },
  });
  if ("not" in ticket) return ticket.not;
  const words = notice.state === "failed" ? (ciRepairRollout(env, tenant, repo, notice.id) ? "CI 检查失败，已开始跟进。要停止，可以在此 PR 上回复「先别跟了」。" : "CI 检查失败，已开始诊断。") : "已核实原失败项及预期检查全部通过。";
  const sent = await githubFetch(comments, { method: "POST", headers: ticket.ok, redirect: "manual", signal: AbortSignal.timeout(10_000), body: JSON.stringify({ body: words + "\n\nCommit: `" + notice.head + "`\n\n" + marker }) }, { entry: "event", credential: "installation" });
  return sent.status === 201;
}

/**
 * Posts a comment on the pull request or issue the conversation is about. The comment carries a
 * hidden marker, and a retry first looks for it: GitHub may have accepted the comment even though
 * we never saw the response.
 */
export async function deliverGithub(env: Env, scope: Scope, target: Target, message: OutboundMessage): Promise<Receipt> {
  if (message.review || githubDispatchMode(env) === "off") return nativeGithubDelivery(env, scope, target, message);
  const run = await githubDispatch(env, "deliver", () => nativeGithubDelivery,
    c => c.pins.discussionDelivery.nativeForOwner(c.binding(c.channel.deliver, "deliver")));
  return run(env, scope, target, message);
}

export async function nativeGithubDelivery(env: Env, scope: Scope, target: Target, message: OutboundMessage): Promise<Receipt> {
  const { repo, number } = target.address;
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo ?? "") || !/^\d+$/.test(number ?? "")) throw new Error("bad GitHub address");
  // A repository scope speaks only on its own repository.
  if (scope.kind !== "repo" || scope.id.toLowerCase() !== repo.toLowerCase()) throw new Error("this conversation cannot post to that repository");
  const { subject, thread, repo_id, installation } = target.address;
  if (thread && (!subject?.startsWith("github:inline:") || !/^[1-9]\d*$/.test(thread))) throw new DeliveryVoid("unverified review thread");
  const issued = subject ? await githubTokenFor(env, scope.tenant, repo, "answer", installation, Number(repo_id)) : await githubTokenFor(env, scope.tenant, repo);
  if (!issued) throw new Error("no GitHub credentials cover this repository for this tenant");
  const headers = {
    authorization: `Bearer ${issued.token}`,
    accept: "application/vnd.github+json",
    "user-agent": "always-on-agent",
    "content-type": "application/json",
  };
  const marker = `<!-- always-on-agent:${message.idem.replace(/[^\w:.|-]/g, "")} -->`;
  const comments = `https://api.github.com/repos/${repo}/${thread ? "pulls" : "issues"}/${number}/comments`;
  const pull = `https://api.github.com/repos/${repo}/pulls/${number}`;
  const own = self(env) ?? (subject ? `${DEFAULT_HANDLE}[bot]` : undefined);
  const since = (message.created_at ?? Date.now()) - 60_000;

  // A review can go out in one of two forms, and which one depends on where the pull request is
  // at the moment of sending. So an earlier attempt is looked for in both places before anything
  // is posted: the pull request may have moved between that attempt and this one.
  let head: string | undefined;
  if (subject && message.review) throw new DeliveryVoid("a mention is answered only in its discussion");
  if (message.review) {
    const found = await githubFetch(pull, { headers }, { entry: "event" });
    if (found.ok) {
      head = ((await found.json()) as { head?: { sha?: string } }).head?.sha;
      if (!isCommitId(head)) throw new Error("GitHub did not say which commit the pull request is at");
      if (message.review.commit != null && !isCommitId(message.review.commit, head.length)) throw new Error("review commit does not match the repository object format");
      const earlier = await earlierReview(headers, pull, marker, since, own);
      if (earlier) return earlier;
    } else if (found.status !== 404) await refused(found, "reading the pull request");
  }

  let shown: string;
  if (message.idem.startsWith("ask:")) {
    // A question someone will approve is shown literally. Rendered as Markdown, a branch called
    // __release__ would appear as "release" in bold, which is not the branch being pushed.
    shown = `<pre>${message.text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}</pre>`;
  } else if (message.review) {
    // A review in words: what a worker found, made inert. Where this is a pull request and the
    // review is not known to be of its current head, a note says which commit it covers: a
    // verdict on one commit must not be read as a verdict on another.
    const review = message.review;
    const note =
      head === undefined || review.commit === head
        ? []
        : [
            review.commit
              ? `This review is of commit ${review.commit.slice(0, 7)}. The pull request has since moved to ${head.slice(0, 7)}, which this review does not cover.`
              : `This review does not say which commit it is of. The pull request is now at ${head.slice(0, 7)}, which it may not cover.`,
          ];
    shown = [...note, inert(review.summary), ...review.comments.map(inWords)].join("\n\n");
  } else shown = subject ? inert(message.text) : message.text;
  const posted = `${shown}\n\n${marker}`;

  const earlier = await earlierComment(headers, comments, marker, since, own, thread);
  const receiptKind = thread ? "inline" : "comment";
  // For a question, the receipt is for the text as written here, not as found: if someone already
  // changed the comment, it must not pass for what the agent said.
  if (earlier) return { subject: `github:${receiptKind}:${earlier.id}`, holder: fingerprint(message.review ? (earlier.body ?? "") : posted), posted_at: Date.parse(earlier.created_at ?? "") || undefined };

  const claim = async (): Promise<Headers> => {
    const result = await recheckAndClaim<Headers, Headers, Error>({
      recheck: async () => {
        // Re-acquire for the original installation. A different installation cannot finish this attempt.
        const live = await githubTokenFor(env, scope.tenant, repo, subject ? "answer" : "write", issued.installation, repo_id ? Number(repo_id) : undefined);
        if (!live?.token || !(live.expires_at > Date.now()) || live.installation !== issued.installation) return { not: new DeliveryDeferred("the GitHub write credential no longer stands", Date.now() + 60_000) };
        const fresh = { ...headers, authorization: `Bearer ${live.token}` };
        if (subject && !(await discussionStands(fresh, target.address, true))) {
          return { not: thread ? new DeliveryDeferred("the original review thread or its permission could not be confirmed", Date.now() + 60_000)
            : new DeliveryVoid("the original request or the requester's write permission no longer stands") };
        }
        if (message.review) {
          const now = await githubFetch(pull, { headers: fresh }, { entry: "event" });
          if (!now.ok && now.status !== 404) await refused(now, "reading the pull request");
          const sha = now.ok ? ((await now.json()) as { head?: { sha?: string } }).head?.sha : undefined;
          if ((now.ok && !isCommitId(sha, head?.length)) || sha !== head) return { not: new DeliveryDeferred("the pull request moved during delivery", Date.now() + 2_000) };
        }
        return { ok: fresh };
      },
      claim: async fresh => {
        await message.claimGithubDelivery?.();
        return { ok: fresh };
      },
    });
    if ("not" in result) throw result.not;
    return result.ok;
  };

  // If GitHub definitively rejects a review line, the body-only fallback must get its own fresh permission.
  if (message.review && head !== undefined && message.review.commit === head) return postReview(headers, pull, head, message.review, marker, claim);
  const response = await githubFetch(thread ? `${comments}/${thread}/replies` : comments, { method: "POST", headers: await claim(), body: JSON.stringify({ body: posted }) }, { entry: "event" });
  if (!response.ok) await refused(response, "posting the comment");
  const created = (await response.json()) as { id: number };
  return { subject: `github:${receiptKind}:${created.id}`, holder: fingerprint(posted) };
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8" } });
}
