/**
 * A group chat watching a repository for what is opened there, new issues and pull requests (RFC #201): what GitHub
 * says was opened, taken apart from the repository's own conversation; whether a chat may be told of it, looked at
 * afresh each time something is about to be said there; what is said, in fixed words; and the tool by which someone in
 * the chat sets it.
 *
 * One rule, looked at before anything is said, every time: the chat still watches that kind, the thing was opened no
 * earlier than that kind began to be watched and than the chat came to be allowed to see the repository, the bot is
 * still in the chat, and the chat may see the repository now (anyone may, or the chat's link to it stands), as GitHub
 * and the chat service say now. Nothing of what was found out before is relied on. What cannot be found out is held;
 * what is said outright not to be so ends the watching (the chat, or the repository's being seen there) or drops the
 * one thing (it is no longer there).
 */
import { acceptsGithubWatch, triggerMode } from "./github-trigger-dispatch";
import { membershipVerdict, personalVerdict, type ItemVerdict } from "./github-scheduled-authority";
import { WATCH_EVENTS as EVENT, guidanceEnabled, missing, readiness, watchRequirements, type Readiness } from "./github-capabilities";
import { githubFetch } from "./github-call";
import type { Env } from "../env";
import { scopeName } from "../events";
import { MAX_WATCHED_REPOS, WATCH_ASPECTS, WATCH_DEADLINE_MS, type BaseKind, type ChatRepoLink, type WatchAspect, type WatchKind, type WatchNotice, type WatchReach, aspectOf, registry, updateKinds } from "../registry";
import { chatMembers } from "./feishu-api";
import { chatFactsFor } from "./feishu-api";
import { appSetup, covers as installationCovers, githubTokenFor, installAddress, installationOver, installationState, linkedNow } from "./github-app";
import { discussionStands, personAs, retryAt } from "./github";
import { type GithubGrant, grantName } from "./github-grant";
import { standsInChat } from "./feishu-docs";
import type { ConnectorTool, ToolContext } from "./types";

export { WATCH_PAGE } from "../registry";
/** How many things are said one by one in an hour, for one repository a chat watches; the rest in one summary. */
export const WATCH_SINGLES = 9;

const API = "https://api.github.com";

/** What GitHub said was opened, by its numbers for it and its repository. */
export type Opened = { repo_id: number; repo: string; kind: BaseKind; object_id: number; number: number; opened_at: number; received_at?: number };

/**
 * Whether what was opened is still to be said at all: taken in no more than a day ago (RFC #201 §4.6). One rule, for
 * each thing said by itself and for each counted in a summary alike.
 */
export const stillDue = (item: { received_at?: number }, now = Date.now()) => item.received_at !== undefined && now - item.received_at <= WATCH_DEADLINE_MS;

/** An issue or a pull request that was opened, from GitHub's signed word of it; nothing for anything else. */
export function openedOf(type: string, payload: any): Opened | undefined {
  if (payload?.action !== "opened") return undefined;
  const repo = payload.repository;
  if (!Number.isSafeInteger(repo?.id) || typeof repo?.full_name !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(repo.full_name)) return undefined;
  const object = type === "issues" ? payload.issue : type === "pull_request" ? payload.pull_request : undefined;
  // (An issue that is a pull request's is said as the pull request, under its own event.)
  if (!object || (type === "issues" && object.pull_request !== undefined)) return undefined;
  const opened = Date.parse(object.created_at ?? "");
  if (!Number.isSafeInteger(object.id) || !Number.isSafeInteger(object.number) || !Number.isFinite(opened)) return undefined;
  return { repo_id: repo.id, repo: repo.full_name.toLowerCase(), kind: type === "issues" ? "issue" : "pr", object_id: object.id, number: object.number, opened_at: opened };
}

/** Where a chat is told: by which connector, through which app. */
/**
 * An update GitHub said of an issue or pull request (RFC #231): without any of its text, which is read only when it may
 * be said. `number` with `repo_id` is the thing it is of (the same for an issue's and a pull request's own events, whose
 * ids differ); `event_key` is the update itself, under that, by GitHub's own identity for it (a comment's, a review's;
 * whom a review was asked of, and when; a state and when it was reached), so that two of them are never one and the
 * same one, by whichever hook, is never two. `material`: what of it has words of its own, to be read and looked at again.
 */
export type Update = {
  repo_id: number; repo: string; kind: BaseKind; number: number; aspect: WatchAspect; watch: WatchKind; action: string; event_key: string;
  actor_id: number; actor_login: string; target?: { id?: number; login?: string; team?: string }; at: number; material?: string; received_at?: number;
};

/** Done by a bot (the App itself among them, as its bot account): never told back to a chat. */
const byBot = (payload: any) => payload?.sender?.type === "Bot" || /\[bot\]$/.test(String(payload?.sender?.login ?? ""));

/**
 * Something the event itself brings into being (a comment, a review) that was written by a bot, or through the App as
 * someone (what we wrote in their name): never told back to a chat. Only for what the event creates: on an issue or a
 * pull request, `performed_via_github_app` says which App made it, not who acted on it now, so an action on one
 * (closing, reopening, asking for a review) goes by who sent it alone (byBot).
 */
const ours = (payload: any, appId: string | undefined, made: any) => byBot(payload) || (appId !== undefined && String(made?.performed_via_github_app?.id ?? "") === appId);

export function updateOf(type: string, payload: any, appId?: string): Update | undefined {
  const repo = payload?.repository;
  if (!Number.isSafeInteger(repo?.id) || typeof repo?.full_name !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(repo.full_name)) return undefined;
  const sender = payload.sender;
  if (!Number.isSafeInteger(sender?.id) || typeof sender?.login !== "string") return undefined;
  const base = (kind: BaseKind, number: unknown, aspect: WatchAspect, action: string, key: string, at: unknown, extra: Partial<Update> = {}): Update | undefined => {
    const when = Date.parse(String(at ?? ""));
    if (!Number.isSafeInteger(number) || !Number.isFinite(when)) return undefined;
    // (The kind of watch it is told under: a review request under its own, by the event that brings it.)
    const watch = (action === "review_requested" ? "pr.request" : key.startsWith("review_comment:") ? "pr.line" : `${kind}.${aspect}`) as WatchKind;
    return { repo_id: repo.id, repo: repo.full_name.toLowerCase(), kind, number: number as number, aspect, watch, action, event_key: `${repo.id}#${number}:${key}`, actor_id: sender.id, actor_login: sender.login, at: when, ...extra };
  };
  const action = String(payload.action ?? "");
  if (type === "issues" && ["closed", "reopened"].includes(action)) {
    const issue = payload.issue;
    if (!issue || issue.pull_request !== undefined || byBot(payload)) return undefined;
    return base("issue", issue.number, "state", action, `state:${action}:${issue.updated_at}`, issue.updated_at);
  }
  if (type === "pull_request") {
    const pr = payload.pull_request;
    if (!pr || byBot(payload)) return undefined;
    if (["closed", "reopened", "ready_for_review"].includes(action)) {
      const said = action === "closed" && pr.merged === true ? "merged" : action;
      return base("pr", pr.number, "state", said, `state:${said}:${pr.updated_at}`, pr.updated_at);
    }
    if (action === "review_requested") {
      const person = payload.requested_reviewer;
      const team = payload.requested_team;
      if (Number.isSafeInteger(person?.id)) return base("pr", pr.number, "review", "review_requested", `request:user:${person.id}:${pr.updated_at}`, pr.updated_at, { target: { id: person.id, login: String(person.login ?? "") } });
      if (Number.isSafeInteger(team?.id)) return base("pr", pr.number, "review", "review_requested", `request:team:${team.id}:${pr.updated_at}`, pr.updated_at, { target: { team: String(team.slug ?? team.name ?? "") } });
    }
    return undefined;
  }
  if (type === "pull_request_review" && action === "submitted") {
    const review = payload.review;
    const pr = payload.pull_request;
    const state = String(review?.state ?? "").toLowerCase();
    if (!review || !pr || !Number.isSafeInteger(review.id) || ours(payload, appId, review)) return undefined;
    // (A review that is only its line comments, with nothing of its own, is told by those comments.)
    if (state === "commented" && !String(review.body ?? "").trim()) return undefined;
    if (!["approved", "changes_requested", "commented"].includes(state)) return undefined;
    return base("pr", pr.number, "review", state, `review:${review.id}`, review.submitted_at, String(review.body ?? "").trim() ? { material: `review:${review.id}` } : {});
  }
  if (type === "issue_comment" && action === "created") {
    const comment = payload.comment;
    const issue = payload.issue;
    if (!comment || !issue || !Number.isSafeInteger(comment.id) || ours(payload, appId, comment)) return undefined;
    return base(issue.pull_request !== undefined ? "pr" : "issue", issue.number, "comment", "commented", `comment:${comment.id}`, comment.created_at, { material: `issue_comment:${comment.id}` });
  }
  if (type === "pull_request_review_comment" && action === "created") {
    const comment = payload.comment;
    const pr = payload.pull_request;
    if (!comment || !pr || !Number.isSafeInteger(comment.id) || ours(payload, appId, comment)) return undefined;
    return base("pr", pr.number, "comment", "commented", `review_comment:${comment.id}`, comment.created_at, { material: `review_comment:${comment.id}` });
  }
  return undefined;
}

/** Words an update was told from that were taken back on GitHub: a comment deleted, a review dismissed. */
export function materialGoneOf(type: string, payload: any): { repo_id: number; ref: string } | undefined {
  const repoId = payload?.repository?.id;
  if (!Number.isSafeInteger(repoId)) return undefined;
  if (type === "issue_comment" && payload.action === "deleted" && Number.isSafeInteger(payload.comment?.id)) return { repo_id: repoId, ref: `issue_comment:${payload.comment.id}` };
  if (type === "pull_request_review_comment" && payload.action === "deleted" && Number.isSafeInteger(payload.comment?.id)) return { repo_id: repoId, ref: `review_comment:${payload.comment.id}` };
  if (type === "pull_request_review" && payload.action === "dismissed" && Number.isSafeInteger(payload.review?.id)) return { repo_id: repoId, ref: `review:${payload.review.id}` };
  return undefined;
}

export type Dest = { connector: string; app_id: string; chat: string };

type Repository = { id: number; full_name: string; private: boolean; owner: number; created_at: number };
/** How a repository stands for a chat now: it may be told of it (read with this token, from then on), or not (why), or that is not known. */
type Standing = { state: "open"; repo: Repository; token?: string; since: number; tenant?: string } | { state: "ended"; reason: string; whole?: true } | { state: "held" };

async function ask(path: string, token?: string): Promise<Response | undefined> {
  try {
    return await githubFetch(`${API}${path}`, { headers: { accept: "application/vnd.github+json", "user-agent": "always-on-agent", ...(token ? { authorization: `Bearer ${token}` } : {}) }, signal: AbortSignal.timeout(20_000) }, { entry: "event" });
  } catch {
    return undefined;
  }
}

/**
 * Whether GitHub's answer says outright that there is nothing there for whoever asked: not there (404), not theirs to
 * see (403 that is not a rate limit), or withheld (451). A rate limit, a server's trouble, no answer: not known.
 */
async function saysNo(answer: Response | undefined): Promise<boolean> {
  if (!answer) return false;
  if (answer.status === 404 || answer.status === 410 || answer.status === 451) return true;
  return answer.status === 403 && retryAt(answer, await answer.clone().text().catch(() => "")) === undefined;
}

/** A repository as GitHub says it is to whoever holds this token (none: anyone): "gone" where it says there is none for them. */
async function repositoryAs(path: string, token?: string): Promise<Repository | "gone" | "unknown"> {
  const answer = await ask(path, token);
  if (await saysNo(answer)) return "gone";
  if (!answer?.ok) return "unknown";
  const body = (await answer.json().catch(() => null)) as { id?: unknown; full_name?: unknown; private?: unknown; owner?: { id?: unknown }; created_at?: unknown } | null;
  const created = Date.parse(String(body?.created_at ?? ""));
  if (!body || !Number.isSafeInteger(body.id) || typeof body.full_name !== "string" || typeof body.private !== "boolean" || !Number.isSafeInteger(body.owner?.id)) return "unknown";
  return { id: body.id as number, full_name: body.full_name, private: body.private, owner: body.owner!.id as number, created_at: Number.isFinite(created) ? created : Number.NaN };
}

/**
 * The bot is in the chat, and the chat is the organisation's own, as the chat service says now: "outside" where it
 * says the chat, of this organisation, has people from outside it in it (repositories are watched only in its own
 * groups), and then every watch the chat has is ended, at once, whichever way this was asked. The bot not being in it
 * is taken first, as the chat service says it outright (of a chat the bot is not in, it tells nothing else). Whether
 * outsiders are in it counts only of a chat it says is of the organisation the asking comes from (`tenantKey`): of
 * any other, or with none to go by, nothing is decided.
 */
async function present(env: Env, tenant: string, dest: Dest, tenantKey: string | null): Promise<"yes" | "no" | "outside" | "unknown"> {
  if ((await registry(env).feishuApp(dest.app_id))?.tenant !== tenant) return "no";
  // (Looked at again where the chat's watches changed while it was asked: what was found is of the chat as it was.)
  for (let look = 0; look < 3; look++) {
    try {
      // The watches as they are before asking: only these are ended on what is found (RFC #231 §10.1 e).
      const seen = await registry(env).chatWatchIds(tenant, dest.chat);
      const facts = await chatFactsFor(env, dest.app_id, dest.chat);
      const answered = facts.member.status === 200 && facts.member.code === 0;
      if (answered && facts.member.is_in_chat === false) return "no";
      if (facts.info.status !== 200 || facts.info.code !== 0 || typeof facts.info.external !== "boolean" || !tenantKey || facts.info.tenant_key !== tenantKey) return "unknown";
      if (facts.info.external) {
        if ((await registry(env).endChatWatches(tenant, dest.chat, OUTSIDE_REASON, seen)) === "changed") continue;
        return "outside";
      }
      return answered && facts.member.is_in_chat === true ? "yes" : "unknown";
    } catch {
      return "unknown";
    }
  }
  return "unknown";
}

/**
 * How a repository, by GitHub's number for it, stands for a chat now. Read first with what lets it be read for
 * anyone (through the tenant's installation where there is one, else as anyone), then, for one that is not public,
 * with the tenant's credential to read it, where the chat's link to it stands and is for that very repository.
 */
export async function standing(env: Env, tenant: string, dest: Dest, repoId: number, name: string, tenantKey: string | null, botThere = false): Promise<Standing> {
  // (`botThere`: found out just now by the caller, for several repositories at once: not asked again for each.)
  const here = botThere ? "yes" : await present(env, tenant, dest, tenantKey);
  if (here === "no") return { state: "ended", reason: GONE_FROM_CHAT };
  if (here === "outside") return { state: "ended", reason: OUTSIDE_REASON, whole: true };
  if (here === "unknown") return { state: "held" };
  let unknown = false;
  const token = async (to: "public" | "cover") => githubTokenFor(env, tenant, name, to).catch(() => void (unknown = true));
  // Anyone may read it: through the installation's token for that (its own count), or, with none, as anyone.
  const open = await token("public");
  for (const by of open ? [open.token] : [undefined]) {
    const read = await repositoryAs(`/repositories/${repoId}`, by);
    if (read === "unknown") unknown = true;
    else if (read !== "gone" && read.id === repoId && !read.private) return { state: "open", repo: read, token: by, since: 0 };
  }
  // Not public: that the tenant's installation covers this very repository, proven with a token allowed nothing but
  // to see that it is there (whatever else the installation was given), and never read with; what is said of it later
  // is read with a token for that one kind of thing alone (see itemNow).
  const closed = await token("cover");
  if (closed) {
    const read = await repositoryAs(`/repositories/${repoId}`, closed.token);
    if (read === "unknown") return { state: "held" };
    // (Read by its number with a token for that name: the installation covers this very repository.)
    if (read !== "gone" && read.id === repoId && read.full_name.toLowerCase() === name.toLowerCase()) {
      const link = await linkFor(env, tenant, dest.chat, read, closed.installation);
      return typeof link === "object" ? { state: "open", repo: read, since: link.since, tenant } : link === "unknown" ? { state: "held" } : { state: "ended", reason: "the repository is not public, and this chat may not see it" };
    }
  }
  // (Renamed since, its installation's token is asked for under the name it had and is given none: read as anyone, by its number.)
  if (open) {
    const read = await repositoryAs(`/repositories/${repoId}`);
    if (read === "unknown") unknown = true;
    else if (read !== "gone" && read.id === repoId && !read.private) return { state: "open", repo: read, since: 0 };
  }
  return unknown ? { state: "held" } : { state: "ended", reason: "the repository cannot be seen from here" };
}

/**
 * The chat's link to a repository that is not public, now: standing, for that very repository (by GitHub's number),
 * and from when. A link made before links were known by that number is given it here where what was kept of the link
 * bears it out (RFC #201 §2b), and is then still only the operator's to take away.
 */
async function linkFor(env: Env, tenant: string, chat: string, repo: Repository, installation: string | undefined): Promise<{ since: number } | "no" | "unknown"> {
  const name = repo.full_name.toLowerCase();
  const stands = await linkedNow(env, scopeName({ tenant, kind: "chat", id: chat }), name);
  if (stands === "unknown") return "unknown";
  if (typeof stands !== "object") return "no";
  // (The very link that was found to stand: one taken away and made again meanwhile is looked at again later, not taken for this.)
  const link = (await registry(env).chatRepos(tenant, chat)).find((each) => each.repo === name);
  if (!link || `link:${link.version}` !== stands.under) return "unknown";
  if (link.repo_id !== null) return link.repo_id === repo.id ? { since: stands.since } : "no";
  if (!installation) return "no";
  const evidence = await bearsOut(env, link, repo, installation);
  if (evidence === "unknown") return "unknown";
  if (evidence === undefined) return "no";
  const filled = await registry(env).fillRepoId(tenant, chat, { repo: link.repo, version: link.version, installation: link.installation }, repo.id, evidence, installation);
  // (Stopped: the link changed meanwhile, or the installation is no longer the tenant's. Looked at again later, by what there is then.)
  return filled === "stopped" ? "unknown" : { since: stands.since };
}

/**
 * Whether what was kept of a link bears out that it was made for this repository: each piece that was kept is held
 * to (made no earlier than the repository was; through the installation it was made under); where neither was kept,
 * the installation covering it now is on the account that owns it. What it rests on, or nothing.
 */
async function bearsOut(env: Env, link: ChatRepoLink, repo: Repository, installation: string): Promise<string | undefined | "unknown"> {
  const kept: string[] = [];
  if (link.linked_at > 0) {
    if (!Number.isFinite(repo.created_at) || repo.created_at > link.linked_at) return undefined;
    kept.push("created_before_link");
  }
  if (link.installation !== null) {
    if (link.installation !== installation) return undefined;
    kept.push("same_installation");
  }
  if (kept.length > 0) return kept.join("+");
  const over = await installationOver(env, repo.full_name);
  if (!over) return "unknown";
  return over.id === installation && over.account.id === repo.owner ? "owner_is_installation_account" : undefined;
}

/** What is opened in a repository, as GitHub says it is now: there (and how), no longer there (or not that), or not known. */
async function itemNow(env: Env, stand: Extract<Standing, { state: "open" }>, kind: WatchKind, number: number, objectId: number): Promise<{ title: string; login: string; draft: boolean } | "gone" | "unknown"> {
  // (Of one that is not public: with a token for that kind of thing alone, so that a kind the installation may not read holds only that kind.)
  const own = stand.repo.private && stand.tenant ? await githubTokenFor(env, stand.tenant, stand.repo.full_name, kind === "pr" ? "pulls" : "issues").catch(() => undefined) : undefined;
  if (stand.repo.private && !own) return "unknown";
  const answer = await ask(`/repositories/${stand.repo.id}/${kind === "pr" ? "pulls" : "issues"}/${number}`, own?.token ?? stand.token);
  if (await saysNo(answer)) return "gone";
  if (!answer?.ok) return "unknown";
  const body = (await answer.json().catch(() => null)) as { id?: unknown; title?: unknown; user?: { login?: unknown }; draft?: unknown } | null;
  // (Asked of the repository by its number, and held to the thing's own number: another thing under that number is not it.)
  if (!body || body.id !== objectId) return "gone";
  return { title: typeof body.title === "string" ? body.title : "", login: typeof body.user?.login === "string" ? body.user.login : "", draft: body.draft === true };
}

/**
 * Words from outside, as one line of plain text: no control or formatting characters (bidirectional overrides,
 * zero-width ones), no line breaks, nothing a chat reads as markup or as a mention, no address it would make a
 * link of, and not longer than it may be.
 */
export function plainLine(text: string, max = 120): string {
  const flat = text
    .normalize("NFKC")
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[<>]/g, (each) => (each === "<" ? "＜" : "＞"))
    .replace(/@/g, "＠");
  const cut = [...flat].length > max ? `${[...flat].slice(0, max - 1).join("")}…` : flat;
  // (An address is broken where a chat would take it for a link: what is said has one link, the one made here.)
  return cut.replace(/(\w)(:\/\/|\.)(?=\w)/g, "$1$2\u200b");
}

const minuteOf = (at: number) => new Date(at).toISOString().slice(0, 16).replace("T", " ");
const seconds = (at: number) => Math.floor(at / 1000);

/** What is to be said in a chat of one thing that was opened: words to say, nothing (dropped, or the watching ended, with why), or not yet. */
/** `end`: the watches `seen` are to be ended, with why. */
export type Notice = { say: string } | { drop: true } | { end: string; seen: string[] } | { hold: true };

/** The kinds a chat watches of a repository now, each from when, and whom to tell. */
/**
 * The kinds of a repository a chat watches now (active), with `seen`: every watch of it, active or waiting, by its id,
 * as read now. What is ended on what is found after is only these (see Registry.endRepoWatch).
 */
async function watched(env: Env, tenant: string, chat: string, repoId: number) {
  const rows = (await registry(env).repoWatches(tenant, chat)).filter((each) => each.repo_id === repoId);
  return Object.assign(
    rows.filter((each) => each.status === "active"),
    { seen: rows.filter((each) => each.status === "active" || each.status === "waiting").map((each) => each.watch_id) },
  );
}

/** Whether something opened then falls under a kind watched from then, the chat allowed to see it from then: to the second, as GitHub counts. */
const covers = (openedAt: number, enabledAt: number, since: number) => seconds(openedAt) >= seconds(Math.max(enabledAt, since));

/** One thing that was opened, as it is to be said in a chat now, if it is to be. */
export async function noticeOf(env: Env, tenant: string, dest: Dest, item: Opened): Promise<Notice> {
  const kinds = await watched(env, tenant, dest.chat, item.repo_id);
  const kind = kinds.find((each) => each.kind === item.kind);
  if (!kind) return { drop: true };
  const stand = await standing(env, tenant, dest, item.repo_id, kind.repo, kind.tenant_key);
  if (stand.state === "held") return { hold: true };
  // (Where the whole chat's watching has just been ended, there is nothing more to end.)
  if (stand.state === "ended") return stand.whole ? { drop: true } : { end: stand.reason, seen: kinds.seen };
  if (stand.repo.full_name.toLowerCase() !== kind.repo) await registry(env).renameWatchedRepo(tenant, item.repo_id, stand.repo.full_name);
  if (!covers(item.opened_at, kind.enabled_at, stand.since)) return { drop: true };
  const now = await itemNow(env, stand, item.kind, item.number, item.object_id);
  if (now === "unknown") return { hold: true };
  if (now === "gone") return { drop: true };
  const link = `https://github.com/${stand.repo.full_name}/${item.kind === "pr" ? "pull" : "issues"}/${item.number}`;
  const what = item.kind === "pr" ? `新 PR${now.draft ? " [草稿]" : ""}` : "新 issue";
  return { say: `${plainLine(stand.repo.full_name, 100)} ${what} #${item.number}「${plainLine(now.title) || "（无标题）"}」· ${plainLine(now.login, 40)}\n${link}` };
}

/**
 * The summary of what was not said one by one, as it is to be said now: counted afresh from what was kept of each
 * (its kind and when it was opened) against the rule as it stands, after one look at the chat and the repository. It
 * names nothing of any of them (no title, author or number): only how many, between when and when, and the
 * repository's own list.
 */
export async function summaryOf(env: Env, tenant: string, dest: Dest, repoId: number, items: { kind: WatchKind; opened_at: number; received_at?: number }[]): Promise<Notice> {
  const kinds = await watched(env, tenant, dest.chat, repoId);
  if (kinds.length === 0) return { drop: true };
  const stand = await standing(env, tenant, dest, repoId, kinds[0].repo, kinds[0].tenant_key);
  if (stand.state === "held") return { hold: true };
  if (stand.state === "ended") return stand.whole ? { drop: true } : { end: stand.reason, seen: kinds.seen };
  if (stand.repo.full_name.toLowerCase() !== kinds[0].repo) await registry(env).renameWatchedRepo(tenant, repoId, stand.repo.full_name);
  const counted = items.filter((each) => stillDue(each) && kinds.some((kind) => kind.kind === each.kind && covers(each.opened_at, kind.enabled_at, stand.since)));
  if (counted.length === 0) return { drop: true };
  const first = Math.min(...counted.map((each) => each.opened_at));
  const last = Math.max(...counted.map((each) => each.opened_at));
  return { say: `${plainLine(stand.repo.full_name, 100)} 在 ${minuteOf(first)} 到 ${minuteOf(last)}（UTC）之间另有 ${counted.length} 个新 issue / PR\nhttps://github.com/${stand.repo.full_name}/issues` };
}

/**
 * Whether an update is still one to be told in a chat, by the one rule judging, a single message and a summary all ask
 * (RFC #231 §10.1): its kind of update watched and active there, from no later than the update, and the chat allowed to
 * see the repository from no later than it (its link's start, where it is not public).
 */
async function updateStandsHere(env: Env, tenant: string, chat: string, repoId: number, stand: Extract<Standing, { state: "open" }>, update: { watch: WatchKind; at: number }): Promise<boolean> {
  return Math.floor(update.at / 1000) >= Math.floor(stand.since / 1000) && (await registry(env).updateStands(tenant, chat, repoId, update.watch, update.at));
}

/** What an update was of, as it is said to whoever judges it and in what is sent: its words are material, never orders. */
export type UpdateEvent = { ref: string; aspect: WatchAspect; action: string; actor: string; target?: string; at: number; words?: string };
/** Someone who might be reminded of an update: by role, with their GitHub login and, where they are known here and in the chat, their person. */
/** Someone the facts say an update is about. `person` only where their GitHub account (`account`) is, by `binding`, a person of this chat's app and organisation, in the chat. */
export type Candidate = { ref: string; role: string; login?: string; person?: string; account?: number; binding?: string };
/** What is read of a thing and its updates when they are judged, and kept with what is to be said of them. */
export type UpdateFacts = { repo: string; kind: WatchKind; number: number; title: string; state: string; link: string; events: UpdateEvent[]; candidates: Candidate[]; materials: string[] };

/** How an update reads in a line, from its facts alone (who did what, to whom): what is said where nothing else may be. */
const ACTION_WORDS: Record<string, string> = { commented: "评论了", closed: "关闭了", reopened: "重新打开了", merged: "合并了", ready_for_review: "标为可以 review", review_requested: "请求 review", approved: "批准了", changes_requested: "要求修改", };
export function factLine(facts: Pick<UpdateFacts, "repo" | "kind" | "number" | "link">, events: UpdateEvent[]): string {
  const said = events.slice(0, 5).map((each) => `${plainLine(each.actor, 40)} ${ACTION_WORDS[each.action] ?? plainLine(each.action, 30)}${each.target ? ` ${plainLine(each.target, 40)}` : ""}`);
  const more = events.length > 5 ? ` 等 ${events.length} 项` : "";
  return `${plainLine(facts.repo, 100)} ${facts.kind === "pr" ? "PR" : "issue"} #${facts.number}：${said.join("；")}${more}\n${facts.link}`;
}

/** The words of what an update was told from, as GitHub has them now: gone where they were taken back, unknown where it cannot say. */
async function materialNow(env: Env, stand: Extract<Standing, { state: "open" }>, kind: WatchKind, number: number, ref: string): Promise<string | "gone" | "unknown"> {
  const [what, id] = ref.split(":");
  const path = what === "issue_comment" ? `/repositories/${stand.repo.id}/issues/comments/${id}` : what === "review_comment" ? `/repositories/${stand.repo.id}/pulls/comments/${id}` : what === "review" ? `/repositories/${stand.repo.id}/pulls/${number}/reviews/${id}` : undefined;
  if (!path || !/^\d+$/.test(id ?? "")) return "gone";
  const own = stand.repo.private && stand.tenant ? await githubTokenFor(env, stand.tenant, stand.repo.full_name, what === "issue_comment" && kind === "issue" ? "issues" : "pulls").catch(() => undefined) : undefined;
  if (stand.repo.private && !own) return "unknown";
  const answer = await ask(path, own?.token ?? stand.token);
  if (await saysNo(answer)) return "gone";
  if (!answer?.ok) return "unknown";
  const body = (await answer.json().catch(() => null)) as { body?: unknown; state?: unknown } | null;
  if (!body || (what === "review" && String(body.state ?? "").toUpperCase() === "DISMISSED")) return "gone";
  return typeof body.body === "string" ? body.body : "";
}

/** A thing as GitHub has it now, by its number: its title, state, and the people it is about (by GitHub's numbers for them). */
async function thingNow(env: Env, stand: Extract<Standing, { state: "open" }>, kind: WatchKind, number: number): Promise<{ title: string; state: string; people: { id: number; login: string; role: string }[] } | "gone" | "unknown"> {
  const own = stand.repo.private && stand.tenant ? await githubTokenFor(env, stand.tenant, stand.repo.full_name, kind === "pr" ? "pulls" : "issues").catch(() => undefined) : undefined;
  if (stand.repo.private && !own) return "unknown";
  const answer = await ask(`/repositories/${stand.repo.id}/${kind === "pr" ? "pulls" : "issues"}/${number}`, own?.token ?? stand.token);
  if (await saysNo(answer)) return "gone";
  if (!answer?.ok) return "unknown";
  const body = (await answer.json().catch(() => null)) as { title?: unknown; state?: unknown; merged?: unknown; user?: { id?: unknown; login?: unknown }; assignees?: { id?: unknown; login?: unknown }[]; requested_reviewers?: { id?: unknown; login?: unknown }[] } | null;
  if (!body) return "unknown";
  const people: { id: number; login: string; role: string }[] = [];
  const add = (each: { id?: unknown; login?: unknown } | undefined, role: string) => {
    if (each && Number.isSafeInteger(each.id) && !people.some((one) => one.id === each.id)) people.push({ id: each.id as number, login: String(each.login ?? ""), role });
  };
  add(body.user, "author");
  for (const each of Array.isArray(body.assignees) ? body.assignees : []) add(each, "assignee");
  for (const each of Array.isArray(body.requested_reviewers) ? body.requested_reviewers : []) add(each, "requested reviewer");
  return { title: typeof body.title === "string" ? body.title : "", state: body.merged === true ? "merged" : String(body.state ?? ""), people };
}

/**
 * What is read of a thing and its updates for them to be judged in a chat (RFC #231 §4.4): only where the chat may see
 * the repository now, and only the updates it is still told of. Words of comments are read afresh and kept as
 * material; the people who might be reminded are only those GitHub's facts name (whom the thing is about, and whom an
 * update was aimed at; never whoever did it), each known here as a person only where they are in the chat now.
 */
export async function updateFacts(env: Env, tenant: string, dest: Dest, repoId: number, kind: WatchKind, number: number, updates: Update[]): Promise<{ facts: UpdateFacts; still: Update[] } | { hold: true } | { drop: true } | { end: string; seen: string[] }> {
  const kinds = await watched(env, tenant, dest.chat, repoId);
  const row = kinds.find((each) => each.kind === kind);
  if (!row) return { drop: true };
  const stand = await standing(env, tenant, dest, repoId, row.repo, row.tenant_key);
  if (stand.state === "held") return { hold: true };
  if (stand.state === "ended") return stand.whole ? { drop: true } : { end: stand.reason, seen: kinds.seen };
  const still: Update[] = [];
  for (const each of updates) if (await updateStandsHere(env, tenant, dest.chat, repoId, stand, each)) still.push(each);
  if (still.length === 0) return { drop: true };
  const thing = await thingNow(env, stand, kind, number);
  if (thing === "unknown") return { hold: true };
  if (thing === "gone") return { drop: true };
  const members = await chatMembers(env, dest.app_id, dest.chat);
  if (members === "unknown") return { hold: true };
  const events: UpdateEvent[] = [];
  const materials: string[] = [];
  // (Each update's words read at once, not one after another: a batch is judged within its lease.)
  const read = await Promise.all(still.map((each) => (each.material ? materialNow(env, stand, kind, number, each.material) : Promise.resolve(undefined))));
  if (read.includes("unknown")) return { hold: true };
  for (const [i, each] of still.entries()) {
    let words: string | undefined;
    const now = read[i];
    if (each.material && now !== undefined && now !== "gone") {
      words = plainLine(now, 400);
      materials.push(each.material);
    }
    events.push({ ref: `e${i + 1}`, aspect: each.aspect, action: each.action, actor: each.actor_login, ...(each.target ? { target: each.target.login || each.target.team } : {}), at: each.at, ...(words ? { words } : {}) });
  }
  // (Whom an update was aimed at, besides whom the thing is about; never whoever did it.)
  const people = [...thing.people];
  for (const each of still) if (each.target?.id && !people.some((one) => one.id === each.target!.id)) people.push({ id: each.target.id, login: each.target.login ?? "", role: "asked to review" });
  const actors = new Set(still.map((each) => each.actor_id));
  const candidates: Candidate[] = [];
  for (const each of people) {
    if (actors.has(each.id)) continue;
    const as = await personHere(env, tenant, dest, row.tenant_key, each.id);
    candidates.push({ ref: `c${candidates.length + 1}`, role: each.role, login: each.login, account: each.id, ...(as && members.includes(as.person) ? as : {}) });
  }
  // (Only whom GitHub's own facts name: never whoever spoke of the thing in the chat, which is no ground to remind anyone.)
  const link = `https://github.com/${stand.repo.full_name}/${kind === "pr" ? "pull" : "issues"}/${number}`;
  return { facts: { repo: stand.repo.full_name, kind, number, title: plainLine(thing.title), state: thing.state, link, events, candidates, materials }, still };
}

/**
 * Who a GitHub account is in this chat: the person it is bound to, only as this chat's app names them, in the chat's
 * organisation (an open_id is per app); with the binding, to know it again before each attempt.
 */
async function personHere(env: Env, tenant: string, dest: Dest, tenantKey: string | null, account: number): Promise<{ person: string; binding: string } | null> {
  if (!tenantKey) return null;
  return personAs(env, tenant, String(account), { app_id: dest.app_id, tenant_key: tenantKey });
}

/**
 * What is to be said of a batch of updates, just before each attempt to say it (RFC #231 §4.5): only where the chat may
 * still see the repository and is still told of each update in it; in the words decided, unless any words it was told
 * from were taken back since (then only what the facts say, see factLine); reminding only those decided on who are in
 * the chat now (the rest named, not reminded).
 */
/**
 * A decision on what to say of some updates, kept whole and never changed (RFC #231 §10.1 c): the words and whom to
 * remind as decided, which updates it tells of, the thread root it was made under, and a mark of each comment's words
 * it was made from. Anything that changes after (an update no longer standing, words taken back or edited, someone to
 * remind gone, the root gone) makes a new decision of the facts alone, never a mended one.
 */
export type Decision = { version: number; facts_only: boolean; text: string; remind: string[]; covers: string[]; root: string | null; words: Record<string, string> };

/** A character an address may be written with (RFC 3986: unreserved, reserved, and "%"). */
const ADDRESS_CHAR = /[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]/;
/** An opening bracket or quote an address may stand right after, though some of them are characters an address may have. */
const OPENING = new Set(["(", "<", "[", '"', "'"]);
/** What an address to GitHub may start with. */
const GITHUB_START = /^(?:https?:\/\/|(?:www\.)?github\.com\/)/i;

/**
 * Whether some words link to a repository's issue or pull request by its number (RFC #231 §4.4, item 5): only a hint
 * of how many people here spoke of it, so the forms people paste are what is aimed at, not every string made up to
 * look like one. The rule, whole:
 * - an address starts at a boundary (the start, a character no address is written with, which takes in spaces and
 *   Chinese, or an opening bracket or quote), or right after a label's colon where the label is a word that itself
 *   starts at a boundary ("PR:https://…", "PR：github.com/…");
 * - it runs on over the characters an address is written with, commas too, and is then trimmed of the marks that end
 *   a sentence and of closing brackets it does not open; one address is read whole, and nothing inside it is read
 *   again as another;
 * - written with or without its scheme (https taken), its authority is exactly github.com or www.github.com, with
 *   ":443" only over https;
 * - its path is /owner/name/(issues|pull)/N, N a whole step of the path, and then anything or nothing.
 * Anything outside this is not counted, by design.
 */
export function linksTo(text: string, repo: string, number: number): boolean {
  const [owner, name] = repo.toLowerCase().split("/");
  const boundary = (at: number) => at < 0 || !ADDRESS_CHAR.test(text[at]) || OPENING.has(text[at]);
  // (After a label's colon: the word before it all of letters, digits, "_" or "-", standing at a boundary itself.)
  const afterLabel = (at: number) => {
    if (text[at - 1] !== ":") return false;
    let from = at - 1;
    while (from > 0 && /[A-Za-z0-9_-]/.test(text[from - 1])) from--;
    return from < at - 1 && boundary(from - 1);
  };
  for (let at = 0; at < text.length; at++) {
    if (!(boundary(at - 1) || afterLabel(at)) || !GITHUB_START.test(text.slice(at, at + 16))) continue;
    let end = at;
    while (end < text.length && ADDRESS_CHAR.test(text[end])) end++;
    if (isLinkTo(trimmed(text.slice(at, end)), owner, name, number)) return true;
    at = end - 1;
  }
  return false;
}

/** An address taken out of words, without what ends the sentence after it, or a closing bracket it does not open. */
function trimmed(address: string): string {
  let out = address;
  for (;;) {
    const last = out.at(-1);
    const unopened = (close: string, open: string) => last === close && out.split(close).length > out.split(open).length;
    if (last !== undefined && (".,;:!?'\"".includes(last) || unopened(")", "(") || unopened("]", "["))) out = out.slice(0, -1);
    else return out;
  }
}

function isLinkTo(address: string, owner: string, name: string, number: number): boolean {
  const written = /^(https?):\/\/([^/?#]*)(.*)$/i.exec(address) ?? /^()([^/?#]*)(.*)$/.exec(address);
  if (!written) return false;
  const https = written[1] === "" || written[1].toLowerCase() === "https";
  const authority = written[2].toLowerCase();
  const host = https && authority.endsWith(":443") ? authority.slice(0, -4) : authority;
  if (host !== "github.com" && host !== "www.github.com") return false;
  const path = written[3].split(/[?#]/)[0].split("/");
  // ("", owner, name, issues|pull, N, then anything.)
  return path[0] === "" && path[1]?.toLowerCase() === owner && path[2]?.toLowerCase() === name && (path[3] === "issues" || path[3] === "pull") && path[4] === String(number);
}

/** A short mark of some words, to know them again (not to keep them). */
export const wordsMark = (text: string): string => {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return h.toString(16);
};

/** The decision of the facts alone that follows one, telling of what still stands. */
export const factsOnly = (was: Decision, covers: string[], root: string | null): Decision => ({ version: was.version + 1, facts_only: true, text: "", remind: [], covers, root, words: {} });

/**
 * What is to be said of a batch of updates, just before each attempt to say it (RFC #231 §4.5): only where the chat may
 * still see the repository; of the updates it tells of, only those still told here and not `excluded` (told by another
 * message, or past their time). Said as decided where nothing changed; otherwise a decision of the facts alone is made
 * and said (see Decision). The link is made each time, from the repository's name now.
 */
export async function updateNoticeOf(env: Env, tenant: string, dest: Dest, repoId: number, kept: { facts: UpdateFacts; updates: Update[]; decision: Decision }, now: { excluded: Set<string>; root: string | null }): Promise<({ say: string; mention: string[]; decision: Decision }) | { hold: true } | { drop: true } | { end: string; seen: string[] }> {
  const { decision } = kept;
  const kinds = await watched(env, tenant, dest.chat, repoId);
  const row = kinds.find((each) => each.kind === kept.facts.kind);
  if (!row) return { drop: true };
  const stand = await standing(env, tenant, dest, repoId, row.repo, row.tenant_key);
  if (stand.state === "held") return { hold: true };
  if (stand.state === "ended") return stand.whole ? { drop: true } : { end: stand.reason, seen: kinds.seen };
  const facts = { ...kept.facts, repo: stand.repo.full_name, link: `https://github.com/${stand.repo.full_name}/${kept.facts.kind === "pr" ? "pull" : "issues"}/${kept.facts.number}` };
  // Every update it tells of, looked at again.
  const still: string[] = [];
  for (const [i, each] of kept.updates.entries()) {
    const ref = `e${i + 1}`;
    if (!decision.covers.includes(ref) || now.excluded.has(each.event_key)) continue;
    if (await updateStandsHere(env, tenant, dest.chat, repoId, stand, each)) still.push(ref);
  }
  if (still.length === 0) return { drop: true };
  let changed = still.length < decision.covers.length || now.root !== decision.root;
  // (The words it was made from, still as they were: taken back or edited, and it is not that decision any more.)
  for (const [ref, mark] of changed || decision.facts_only ? [] : Object.entries(decision.words)) {
    const words = await materialNow(env, stand, facts.kind, facts.number, ref);
    if (words === "unknown") return { hold: true };
    if (words === "gone" || wordsMark(plainLine(words, 400)) !== mark) changed = true;
  }
  let mention: string[] = [];
  let named: string[] = [];
  if (!changed && !decision.facts_only && decision.remind.length > 0) {
    const members = await chatMembers(env, dest.app_id, dest.chat);
    if (members === "unknown") return { hold: true };
    const reminded = decision.remind.map((ref) => facts.candidates.find((each) => each.ref === ref)).filter((each): each is Candidate => each !== undefined);
    // (Someone it would remind no longer in the chat, or their account no longer theirs by the same binding: not that decision any more.)
    if (reminded.some((each) => each.person && !members.includes(each.person))) changed = true;
    for (const each of changed ? [] : reminded) {
      if (!each.person) continue;
      const now = each.account === undefined ? null : await personHere(env, tenant, dest, row.tenant_key, each.account);
      if (!now || now.person !== each.person || now.binding !== (each.binding ?? "")) changed = true;
    }
    mention = [...new Set(reminded.map((each) => each.person).filter((each): each is string => !!each))];
    named = reminded.filter((each) => !each.person).map((each) => each.login).filter((each): each is string => !!each);
  }
  const made = changed ? factsOnly(decision, still, now.root) : decision;
  const events = facts.events.filter((each) => made.covers.includes(each.ref));
  if (made.facts_only || !made.text.trim()) return { say: factLine(facts, events), mention: [], decision: made };
  return { say: `${plainLine(made.text, 200)}${named.length > 0 ? `（${named.map((each) => plainLine(each, 40)).join("、")}）` : ""}\n${facts.link}`, mention, decision: made };
}

/** The updates said together after an hour's share was used (RFC #231 §8): how many of each kind, and the repository's list; nothing of any one of them. */
export async function updateSummaryOf(env: Env, tenant: string, dest: Dest, repoId: number, items: { key?: string; kind: BaseKind; aspect: WatchAspect; watch: WatchKind; at: number }[]): Promise<Notice & { counted?: string[] }> {
  const kinds = await watched(env, tenant, dest.chat, repoId);
  if (kinds.length === 0) return { drop: true };
  const stand = await standing(env, tenant, dest, repoId, kinds[0].repo, kinds[0].tenant_key);
  if (stand.state === "held") return { hold: true };
  if (stand.state === "ended") return stand.whole ? { drop: true } : { end: stand.reason, seen: kinds.seen };
  const counted: typeof items = [];
  for (const each of items) if (await updateStandsHere(env, tenant, dest.chat, repoId, stand, each)) counted.push(each);
  if (counted.length === 0) return { drop: true };
  const n = (aspect: WatchAspect) => counted.filter((each) => each.aspect === aspect).length;
  const parts = [["评论", n("comment")], ["状态变化", n("state")], ["review", n("review")]].filter(([, k]) => (k as number) > 0).map(([w, k]) => `${w} ${k}`);
  return { say: `${plainLine(stand.repo.full_name, 100)} 还有 ${counted.length} 条更新没有逐条说（${parts.join("、")}）\nhttps://github.com/${stand.repo.full_name}/pulls`, counted: counted.map((each) => each.key).filter((each): each is string => !!each) };
}

/**
 * What a chat watches, as it may be told now: each repository it may see now, by name, with the kinds; of the rest
 * (ended, or not to be seen from here now) only how many, by no name.
 */
export async function watchListOf(env: Env, tenant: string, dest: Dest, personal = 0): Promise<Notice> {
  // (Whether the bot is there is asked once, for every repository: where it is not, nothing is said.)
  // (Of a chat that never watched anything there is nothing to keep from it, and nothing to tell its organisation by.)
  const all = await registry(env).repoWatches(tenant, dest.chat);
  const setters = personal > 0 ? [`本群有 ${personal} 项由设置人个人授权的关注。`] : [];
  if (all.length === 0) return { say: setters[0] ?? "这个群目前没有关注任何仓库。" };
  const here = await present(env, tenant, dest, all.find((each) => each.tenant_key)?.tenant_key ?? null);
  if (here === "no") return { drop: true };
  if (here === "unknown") return { hold: true };
  if (here === "outside") return { say: "这个群有组织外的成员，不能在这里关注仓库；这个群原有的关注都已停止。" };
  const repos = [...new Set(all.map((each) => each.repo_id))];
  const shown: string[] = [];
  let hidden = 0;
  for (const id of repos) {
    const every = all.filter((each) => each.repo_id === id && (each.status === "active" || each.status === "waiting"));
    const kinds = every.filter((each) => !each.kind.includes("."));
    const updates = every.filter((each) => each.kind.includes("."));
    if (kinds.length === 0) {
      hidden++;
      continue;
    }
    const stand = await standing(env, tenant, dest, id, kinds[0].repo, kinds[0].tenant_key, true);
    if (stand.state === "open" && stand.repo.full_name.toLowerCase() !== kinds[0].repo) await registry(env).renameWatchedRepo(tenant, id, stand.repo.full_name);
    const day = (at: number | null) => (at ? new Date(at).toISOString().slice(0, 10) : "");
    // (Each kind of update it has, as it is: review requests and reviews apart, as each reaches here by its own event.)
    const updateWords: [string, string][] = [["comment", "评论"], ["line", "行内评论"], ["state", "状态变化"], ["request", "review 请求"], ["review", "review"]];
    const of = (suffix: string) => updates.filter((each) => each.kind.endsWith(`.${suffix}`));
    const on = updateWords.filter(([suffix]) => of(suffix).length > 0);
    const ofUpdates = `；更新：${on.length > 0 ? on.map(([suffix, word]) => `${word}${of(suffix).every((each) => each.status === "waiting") ? "（等待开通）" : ""}`).join("、") : "不提醒"}`;
    if (stand.state === "open") shown.push(`- ${plainLine(stand.repo.full_name, 100)}（${kinds.map((each) => `${each.kind === "pr" ? "PR" : "issue"}${each.status === "waiting" ? `：等待开通，到 ${day(each.until)}` : ""}`).join("、")}${ofUpdates}）`);
    else hidden++;
    // (As on saying anything of it: one that may no longer be said here is ended, and no longer takes one of the places.)
    if (stand.state === "ended") await registry(env).endRepoWatch(tenant, dest.chat, id, stand.reason, every.map((each) => each.watch_id));
  }
  if (shown.length === 0 && hidden === 0) return { say: setters[0] ?? "这个群目前没有关注任何仓库。" };
  return { say: [shown.length > 0 ? `这个群关注的仓库：\n${shown.join("\n")}` : "这个群目前没有可以列出的关注。", ...(hidden > 0 ? [`另有 ${hidden} 项关注已失效，或此刻无法在这里查看。`] : []), ...setters].join("\n") };
}

/**
 * Said the same, to watching and to stopping alike, of every name this chat has not been shown it may see now, whatever
 * the reason (no such repository, one that is not public and not linked here, or GitHub or the chat service not
 * answering just now): what is answered depends only on what the chat may know, so it tells none of these from another.
 */
const UNSEEN =
  "whether this chat watches that repository, or may, cannot be made out from here just now. Tell them only that, and that they may ask again in a little while, without guessing why";

const OUTSIDE_REASON = "the chat has people from outside the organisation in it";
const GONE_FROM_CHAT = "the bot is no longer in the chat";
/** Said in a chat with people from outside the organisation in it, which it may know of itself. */
const OUTSIDE =
  "repositories are watched only in the organisation's own groups, and this one has people from outside it in it: nothing can be watched here, and whatever this chat watched has ended. Tell them so";

/** The repository a name means, by GitHub's number for it and whether anyone may read it, as whatever can read it here finds: none, or not known. */
async function numberOf(env: Env, tenant: string, name: string): Promise<{ id: number; public: boolean } | "none" | "unknown"> {
  let unknown = false;
  // (Of one that is not public, by the installation's proof that it covers it alone: see standing.)
  for (const to of ["public", "cover", undefined] as const) {
    const token = to ? await githubTokenFor(env, tenant, name, to).catch(() => void (unknown = true)) : undefined;
    if (to && !token) continue;
    const read = await repositoryAs(`/repos/${name}`, token?.token);
    if (read === "unknown") unknown = true;
    else if (read !== "gone" && read.full_name.toLowerCase() === name) return { id: read.id, public: !read.private };
  }
  return unknown ? "unknown" : "none";
}

const TICKS: Record<string, string> = { issues: "Issues", pull_request: "Pull requests", issue_comment: "Issue comment", pull_request_review: "Pull request review", pull_request_review_comment: "Pull request review comment" };
const ticks = (events: string[]) => [...new Set(events)].map((each) => TICKS[each] ?? each).join("、");

/**
 * Whether GitHub's word of what is opened in a repository reaches here, kind by kind: through the App (the tenant's
 * installation covering it is sent the event and allowed to read it), or through a webhook of the repository's own.
 * Through the App, a kind it does not reach yet waits (#223), with what is missing and who can turn it on. What is
 * missing otherwise, where nothing does or could.
 */
/** Where GitHub's events of a repository arrive through its own webhook: by what its last ping said (never pinged is not a no). */
export async function hookFor(env: Env, tenant: string, name: string): Promise<{ linked: boolean; ping: { events: string[]; active: boolean; at: number } | null }> {
  const linked = (await registry(env).githubRepo(name))?.tenant === tenant;
  return { linked, ping: linked ? await registry(env).repoPing(name) : null };
}
export const hookTakes = (hook: { linked: boolean; ping: { events: string[]; active: boolean } | null }, kind: WatchKind) =>
  hook.linked && (!hook.ping || (hook.ping.active && (hook.ping.events.includes(EVENT[kind].event) || hook.ping.events.includes("*"))));
const grants = (permissions: Record<string, string>, kind: WatchKind) => ["read", "write"].includes(permissions[EVENT[kind].permission] ?? "");

/** How a kind stands for a repository the App's installation covers: it reaches; something is missing, and whose it is to turn on; or not known. */
export type KindState = { state: "reaches" } | { state: "missing"; who: "operator" | "installation_owner"; gap: string[]; setup?: Readiness } | { state: "unknown" };

/**
 * How one kind of what is opened in a repository stands, the one rule for setting a watch and for starting a waiting
 * one, from what is actually missing: it reaches where its events arrive (to the installation, which the App is sent
 * them through only where it may read them, or through the repository's own webhook) and, of a repository that is not
 * public, what they are of can be read (the installation granted it, and a token for that kind is issued). What is
 * missing is whose to turn on by what the App itself declares: the event or the permission not declared by the App,
 * whoever runs the service; declared but not granted by this installation, its owner. Whatever could not be found out
 * (the installation, the App, a token GitHub did not issue just now) is not known: never a missing thing.
 */
export async function kindState(env: Env, tenant: string, name: string, kind: WatchKind, hidden: boolean, installation: Awaited<ReturnType<typeof installationState>>, app: () => Promise<{ events: string[]; permissions: Record<string, string> } | undefined>, installationOnly = false): Promise<KindState> {
  if (installation.state !== "ok") return { state: "unknown" };
  const event = installation.events.includes(EVENT[kind].event);
  const granted = grants(installation.permissions, kind);
  const hook = async () => !installationOnly && hookTakes(await hookFor(env, tenant, name), kind);
  let arrives = event && granted;
  if (guidanceEnabled(env)) {
    const needs = watchRequirements(kind, false, hidden);
    const useHook = Boolean(missing(needs, installation)) && await hook();
    const result = await readiness(useHook ? watchRequirements(kind, true, hidden) : needs, installation, app);
    if (result.state === "unknown") return { state: "unknown" };
    if (result.state !== "ready") {
      // The #223 adapter preserves existing persisted event keys. The shared checker distinguishes propagation.
      return { state: "missing", who: result.state === "operator" ? "operator" : "installation_owner", gap: [EVENT[kind].event], setup:result };
    }
    arrives = true;
  } else {
    arrives ||= await hook();
  }
  if (arrives && (!hidden || granted)) {
    if (!hidden) return { state: "reaches" };
    // (Of one that is not public: a token for that kind is issued; refused or not answered, though granted, not known.)
    const token = await githubTokenFor(env, tenant, name, kind.startsWith("pr") ? "pulls" : "issues").then((made) => made, () => undefined);
    return token ? { state: "reaches" } : { state: "unknown" };
  }
  // Missing: the event (where nothing brings it), and the permission (to be sent it through the App, or to read it).
  const needs = { event: !arrives && !event, permission: !granted };
  const declared = await app();
  if (!declared) return { state: "unknown" };
  const appLacks = (needs.event && !declared.events.includes(EVENT[kind].event)) || (needs.permission && !grants(declared.permissions, kind));
  return { state: "missing", who: appLacks ? "operator" : "installation_owner", gap: [EVENT[kind].event] };
}

const REACH_UNKNOWN = "it could not be found out from GitHub just now how GitHub's word of that repository reaches here; nothing was set. Asking again in a little while may do";

/**
 * How the kinds asked for reach here: what is opened as one (all of it, or nothing set, as ever), then each kind of update
 * by itself: one whose events cannot reach here and have nothing to wait on (a webhook of the repository's own that is
 * not sent them) is left out, with why, and the rest are set. Not known just now: nothing set.
 */
async function reachesEach(env: Env, tenant: string, name: string, bases: WatchKind[], updates: WatchKind[], hidden: boolean): Promise<{ by: Partial<Record<WatchKind, WatchReach>>; note?: string; left: string[] } | { missing: string }> {
  if (triggerMode(env) !== "off" && !await acceptsGithubWatch(env, name, [...bases, ...updates])) return { missing: REACH_UNKNOWN };
  const base = bases.length > 0 ? await reaches(env, tenant, name, bases, hidden) : { by: {} };
  if ("missing" in base) return base;
  const by = { ...base.by };
  const left: string[] = [];
  if (updates.length > 0) {
    const all = await reaches(env, tenant, name, updates, hidden);
    if (!("missing" in all)) Object.assign(by, all.by);
    else if (all.missing === REACH_UNKNOWN) return all;
    else {
      for (const kind of updates) {
        const one = await reaches(env, tenant, name, [kind], hidden);
        if (!("missing" in one)) Object.assign(by, one.by);
        else if (one.missing === REACH_UNKNOWN) return one;
        else left.push(`${KIND_ENGLISH[kind]}: ${one.missing.replace("; nothing was set", "; not set")}.`);
      }
    }
  }
  return { by, ...(base.note ? { note: base.note } : {}), left };
}

/**
 * Gives a chat's watches made before there were updates their kinds of update (RFC #231 §5), on by default (§8), by the
 * same rule as a watch set now: each active where its events reach here, waiting (and said, with a card for whoever
 * runs the service) where they do not, started by itself once they do. Says whether it is done; not, where anything
 * could not be found out just now (it is tried again).
 */
export async function giveUpdates(env: Env, tenant: string, chat: string): Promise<boolean> {
  const rows = (await registry(env).repoWatches(tenant, chat)).filter((each) => each.status !== "ended");
  let done = true;
  for (const id of [...new Set(rows.filter((each) => !each.kind.includes(".")).map((each) => each.repo_id))]) {
    const of = rows.filter((each) => each.repo_id === id);
    // (One given its kinds of update already, or set since with whichever someone chose (none too): as it is.)
    if (of.some((each) => each.kind.includes(".")) || (await registry(env).updatesChosen(tenant, chat, id))) continue;
    const bases = of.filter((each) => each.status === "active" && !each.kind.includes(".")).map((each) => each.kind as BaseKind);
    if (bases.length === 0) continue;
    const dest: Dest = { connector: of[0].connector, app_id: of[0].app_id, chat };
    const stand = await standing(env, tenant, dest, id, of[0].repo, of[0].tenant_key);
    if (stand.state === "held") {
      done = false;
      continue;
    }
    // (One the chat may no longer see is ended by what says anything of it: nothing to give here.)
    if (stand.state === "ended") continue;
    // (Each kind by itself: one reached only through a webhook of the repository's own that lacks its events, with nothing
    // to wait on, is not set, as for a watch set now.)
    const reach = await reachesEach(env, tenant, stand.repo.full_name.toLowerCase(), [], updateKinds(bases, WATCH_ASPECTS), stand.repo.private);
    if ("missing" in reach) {
      done = false;
      continue;
    }
    if (Object.keys(reach.by).length === 0) continue;
    // (Compared with the user's choice in the very step that writes: one made while this looked keeps.)
    await registry(env).watchRepo(tenant, chat, { connector: dest.connector, app_id: dest.app_id, tenant_key: of[0].tenant_key }, { id, name: stand.repo.full_name }, reach.by, "(system)", undefined, true, { bases });
  }
  return done;
}

async function reaches(env: Env, tenant: string, name: string, kinds: WatchKind[], hidden: boolean): Promise<{ by: Partial<Record<WatchKind, WatchReach>>; note?: string } | { missing: string }> {
  // Through the App: the installation that covers it, proven with a token allowed nothing (see standing).
  // (GitHub not answering just now whether it does is not a no: nothing is said of the App not being there.)
  const unknown = REACH_UNKNOWN;
  let notKnown = false;
  const covered = env.GITHUB_APP_ID && env.GITHUB_APP_PRIVATE_KEY ? await githubTokenFor(env, tenant, name, "cover").catch(() => void (notKnown = true)) : undefined;
  if (notKnown) return { missing: unknown };
  const hook = await hookFor(env, tenant, name);
  const by: Partial<Record<WatchKind, WatchReach>> = {};
  const hookOnly: string[] = [];
  if (covered?.installation) {
    const state = await installationState(env, covered.installation);
    // (Asked afresh, once, where something is missing: what is kept elsewhere may be from before it changed.)
    let fresh: Awaited<ReturnType<typeof appSetup>> | null = null;
    const app = async () => (fresh === null ? (fresh = await appSetup(env, true)) : fresh);
    for (const kind of kinds) {
      const now = await kindState(env, tenant, name, kind, hidden, state, app);
      if (now.state === "unknown") return { missing: unknown };
      if (now.state === "reaches") {
        by[kind] = { ok: true };
        if (state.state === "ok" && !(state.events.includes(EVENT[kind].event) && grants(state.permissions, kind))) hookOnly.push(EVENT[kind].event);
        continue;
      }
      const page = state.state === "ok" ? state.html_url : undefined;
      const account = state.state === "ok" ? state.account : undefined;
      by[kind] = { waiting: { installation: covered.installation, gap: now.gap, who: [now.who], setup: now.setup, ...(page ? { page } : {}), ...(account ? { account } : {}), settings: (await app())?.settings ?? "https://github.com/settings/apps" } };
    }
  } else {
    // Not through the App: only through the repository's own webhook, kind by kind; none waits (there is nothing to wait on).
    const missing = kinds.filter((kind) => !hookTakes(hook, kind)).map((kind) => EVENT[kind].event);
    if (missing.length > 0 && hook.linked && hook.ping) return { missing: `the webhook set on that repository said, when it was last pinged, that it is ${hook.ping.active ? `not sent GitHub's "${missing.join('", "')}" events` : "turned off"}; nothing was set. Whoever administers the repository has to ${hook.ping.active ? `tick ${ticks(missing)} on it` : "turn it on"}, and can then have GitHub ping it again` };
    if (missing.length > 0) {
      const install = await installAddress(env).catch(() => undefined);
      return { missing: `GitHub's word of that repository does not reach here (the App is not installed over it for this organisation); nothing was set.${install ? ` Whoever administers it can install the App at ${install}; an organisation's first installation is then connected here by whoever runs this service.` : ""}` };
    }
    for (const kind of kinds) {
      by[kind] = { ok: true };
      hookOnly.push(EVENT[kind].event);
    }
  }
  const note = hookOnly.length === 0 ? undefined : hook.ping ? `GitHub's word of ${ticks(hookOnly)} reaches here through a webhook set on the repository itself, which said when it was last pinged (${new Date(hook.ping.at).toISOString().slice(0, 10)}) that it is sent them. If nothing arrives, whoever administers the repository should look at that webhook.` : `GitHub's word of ${ticks(hookOnly)} reaches here through a webhook set on the repository itself, which has not been pinged here, so which events it is sent is not yet known. If nothing arrives, whoever administers the repository should tick ${ticks(hookOnly)} on it and have GitHub ping it again.`;
  return { by, ...(note ? { note } : {}) };
}

/**
 * How a kind of a repository a chat waits for stands now, by the same rule it was set by (kindState), where the chat may
 * still see the repository and the very installation it waited on still covers it: else ended, or held (not known).
 */
export async function waitingNow(env: Env, tenant: string, dest: Dest, repoId: number, name: string, kind: WatchKind, installation: string, tenantKey: string | null, state: Awaited<ReturnType<typeof installationState>>, app: () => Promise<{ events: string[]; permissions: Record<string, string> } | undefined>): Promise<KindState | "held" | "ended"> {
  const stand = await standing(env, tenant, dest, repoId, name, tenantKey);
  if (stand.state !== "open") return stand.state;
  // (The very installation it waited on still covers this very repository, whatever kind it is: else GitHub's word of
  // it would not reach here through it. Not so, or not known: it waits on, and is looked at again.)
  if ((await installationCovers(env, installation, stand.repo.full_name, repoId)) !== true) return "held";
  return kindState(env, tenant, stand.repo.full_name, kind, stand.repo.private, state, app);
}

const KIND_ENGLISH: Record<WatchKind, string> = { issue: "new issues", pr: "new pull requests", "issue.comment": "comments on issues", "issue.state": "issues closed or reopened", "pr.comment": "comments on pull requests", "pr.state": "pull requests closed, merged or reopened", "pr.line": "line comments on pull requests", "pr.request": "review requests", "pr.review": "reviews" };
const KIND_WORDS: Record<string, string> = { issue: "issue", pr: "PR", "issue.comment": "issue 评论", "issue.state": "issue 状态变化", "pr.comment": "PR 评论", "pr.state": "PR 状态变化", "pr.line": "PR 行内评论", "pr.request": "PR review 请求", "pr.review": "PR review" };
export const kindWords = (kinds: unknown) => {
  const words = (Array.isArray(kinds) ? kinds : []).map((each) => KIND_WORDS[String(each)] ?? String(each));
  return words.length <= 1 ? words.join("") : `${words.slice(0, -1).join("、")} 和 ${words.at(-1)}`;
};
const STEPS = (settings: string, gap: string[]) =>
  [`1. 打开 GitHub App 的设置页：`, settings, `2. 在 Permissions & events 里把 ${ticks(gap)} 设为 Read-only（已有就跳过），在 Subscribe to events 里勾选 ${ticks(gap)}，保存。`, `3. 如果第 2 步新增了权限，各安装的所有者要在 GitHub 上批准。`];

/**
 * What is to be said in a chat of its watches' state (#223), as it may be said now: only where the chat may see the
 * repository now, and only while the watches it is of are as it says (one stopped, or set again, since, is not these).
 * What the chat may not be told of the repository's setup is never said; what cannot be found out now is held.
 */
export async function stateNoticeOf(env: Env, tenant: string, dest: Dest, notice: WatchNotice): Promise<Notice> {
  const rows = (await registry(env).repoWatches(tenant, dest.chat)).filter((each) => each.repo_id === notice.repo_id);
  const ids = new Set(notice.watch_ids);
  const d = notice.detail as { kinds?: string[]; gap?: string[]; who?: string[]; page?: string; account?: string; settings?: string; watching?: string[]; plain?: boolean; why?: string; tenant_key?: string | null; operator?: unknown; owner?: unknown; card?: unknown };
  // Of the very watches it names, kind by kind: said of those still as it says (a kind taken away since is not said
  // of); nothing where none is. Of an ended one, nothing where that kind was watched again since.
  const named_ = (status: string) => rows.filter((each) => ids.has(each.watch_id) && each.status === status).map((each) => each.kind as string);
  let kinds = Array.isArray(d.kinds) ? d.kinds : [];
  if (notice.what === "started") kinds = kinds.filter((each) => named_("active").includes(each));
  if (notice.what === "waiting" || notice.what === "more") kinds = kinds.filter((each) => named_("waiting").includes(each));
  if (notice.what === "over" || notice.what === "notset") kinds = kinds.filter((each) => !rows.some((row) => row.kind === each && !ids.has(row.watch_id) && row.status !== "ended"));
  if (kinds.length === 0) return { drop: true };
  const stand = await standing(env, tenant, dest, notice.repo_id, notice.repo, d.tenant_key ?? null);
  if (stand.state === "held") return { hold: true };
  const named = plainLine(stand.state === "open" ? stand.repo.full_name : notice.repo, 100);
  d.kinds = kinds;
  // Not to be seen from here (now): of a wait that ended, only that it did, naming nothing of why (and nothing at all in
  // a chat with people from outside in it, whose watches all ended at once); of anything else, nothing.
  if (stand.state === "ended") {
    // (Where the bot is no longer, or the chat has people from outside it in it: nothing is said there.)
    if (stand.whole || stand.reason === GONE_FROM_CHAT) return { drop: true };
    // (Not naming the repository: it may not be seen from here now.)
    if (notice.what === "over" || notice.what === "notset") return { say: "这个群的一项关注没有设成：现在无法从这个群确认那个仓库。" };
    return { end: stand.reason, seen: rows.filter((each) => each.status === "active" || each.status === "waiting").map((each) => each.watch_id) };
  }
  // (What the kinds it is still said of lacked, each by itself.)
  const gaps = (d as { gaps?: Record<string, string[]> }).gaps;
  const gap = gaps ? [...new Set(kinds.flatMap((each) => gaps[each] ?? []))].sort() : Array.isArray(d.gap) ? d.gap : [];
  const link = (url: unknown) => (typeof url === "string" && /^https:\/\/github\.com\/[\w./-]+$/.test(url) ? url : undefined);
  const which = kindWords(kinds);
  if (notice.what === "started") return { say: `已开始关注 ${named} 的 ${which}。` };
  if (notice.what === "over" && guidanceEnabled(env)) return { say: `${named} 的 ${which} 等待已到期。` };
  if (notice.what === "over") return { say: d.plain || gap.length === 0 ? `${named} 的 ${which} 等待已到期，不再等了；需要的话再说一次就行。` : `等了 7 天，${named} 的 ${which} 仍然收不到（缺 ${ticks(gap)} 事件），已经不再等了；开通后再说一次就行。` };
  if (notice.what === "notset") return { say: d.why === "gone" ? `${named} 的 ${which} 关注没有设成：这个组织的 GitHub App 已经不在了。` : "这个群的一项关注没有设成：现在无法从这个群确认那个仓库。" };
  if (guidanceEnabled(env)) {
    const active = rows.filter(w => w.status === "active" && (d as {watching_ids?:string[]}).watching_ids?.includes(w.watch_id)).map(w=>w.kind);
    const lead = active.length ? kindWords(active) + " 已在关注。" : "";
    const reasons = { operator: "等待开通", installation_owner: "等待批准", syncing: "等待同步", unknown: "暂时查不到", ready: "正在确认" };
    const pending = rows.filter(w => ids.has(w.watch_id) && w.status === "waiting").map(w => kindWords([w.kind]) + " " + (w.setup ? reasons[w.setup] : "等待开通"));
    return { say: lead + named + " 的关注状态：" + pending.join("、") + "。生效后会在这里通知。" };
  }
  const page = link(d.page);
  const ownerLines = (of: string[]) => [`${ticks(of)}：需要 ${plainLine(d.account ?? "这个组织", 60)} 的 GitHub 所有者在设置页检查并批准这个 App 的权限和事件。`, ...(page ? [page] : [])];
  if (notice.what === "more") return { say: [`部署方已经在 App 上改好了 ${named} 的 ${which} 需要的 ${ticks(gap)}，还需要一步：`, ...ownerLines(gap)].join("\n") };
  // Each layer of what is missing, of the kinds still waiting, as their rows say now: what the App lacks (whoever runs
  // the service: told, as its cards went, or to be told by hand), and what only this installation lacks (its owner).
  const waitingNow = rows.filter((each) => ids.has(each.watch_id) && each.status === "waiting" && kinds.includes(each.kind));
  const parse = (text: string | null | undefined): string[] => (text ? (JSON.parse(text) as string[]) : []);
  const layer = (who: string) => {
    const of = waitingNow.filter((each) => parse(each.who).includes(who));
    return of.length === 0 ? undefined : { gap: [...new Set(of.flatMap((each) => parse(each.gap)))].sort(), cards: [...new Set(of.map((each) => each.card).filter((each): each is string => typeof each === "string"))] };
  };
  const operator = layer("operator");
  const owner = layer("installation_owner");
  const lines: string[] = [];
  // (What else of it is watched, only of the very watches that were, and still are.)
  const still = new Set((Array.isArray((d as { watching_ids?: string[] }).watching_ids) ? (d as { watching_ids: string[] }).watching_ids : []));
  const on = rows.filter((each) => still.has(each.watch_id) && each.status === "active").map((each) => each.kind);
  const watching = on.length > 0 ? `${kindWords(on)} 已在关注；` : "";
  lines.push(`${watching}已记下关注 ${named} 的 ${which}，但现在还收不到：GitHub App 缺少 ${ticks([...new Set([...(operator?.gap ?? []), ...(owner?.gap ?? [])])].sort())} 事件。`);
  if (operator) {
    const told = operator.cards.length > 0 && (await Promise.all(operator.cards.map((card) => registry(env).setupToldFor(JSON.parse(card) as string[])))).every(Boolean);
    if (told) lines.push(`${ticks(operator.gap)}：已通知部署方。`);
    else lines.push(`${ticks(operator.gap)}：需要部署这个服务的人在 GitHub App 的设置里打开，请转告他：`, ...STEPS(link(d.settings) ?? "https://github.com/settings/apps", operator.gap));
  }
  if (owner) lines.push(...ownerLines(owner.gap));
  lines.push("开通后会自动开始，并在群里说一声；最多等 7 天。");
  return { say: lines.join("\n") };
}

/** The operator's card for what the App lacks: no chat or repository named, only what, where, how, and how many chats wait. */
export function setupCard(gap: string[], settings: string, how: { waiting: number; next: number | null } | { done: true } | { superseded: true } | { nobody: true } | { retired: true }): unknown {
  // (When it is looked at next, by the clock, in UTC: no button to look now, it is looked at by itself.)
  const next = "waiting" in how && how.next !== null ? `下次自动检查约在 ${new Date(how.next).toISOString().slice(11, 16)}（UTC），改好后不用回来告诉我们。` : "";
  const status = "waiting" in how ? `${how.waiting} 个群在等。${next}` : "done" in how ? "已生效。" : "superseded" in how ? "已有新的通知。" : "retired" in how ? "已改由其他联系人处理。" : "已无群在等，可以不处理。";
  return {
    config: { wide_screen_mode: true },
    header: { title: { tag: "plain_text", content: `GitHub App 缺少 ${ticks(gap)} 事件` } },
    elements: [
      { tag: "div", text: { tag: "lark_md", content: status } },
      ...("waiting" in how ? [{ tag: "div", text: { tag: "plain_text", content: STEPS(settings, gap).join("\n") } }, { tag: "action", actions: [{ tag: "button", text: { tag: "plain_text", content: "打开 App 设置页" }, type: "primary", url: settings }] }] : []),
    ],
  };
}

export type SetterWatchSpec = {
  dest: Dest; tenantKey: string; setter: string; repo: string; repoId: number; installation: string;
  kinds: WatchKind[]; missing?: string[]; requested?:WatchKind[]; grant: { account: number; generation: number; mark: string };
};

const grantForWatch = async (env: Env, tenant: string, spec: Pick<SetterWatchSpec, "dest" | "setter" | "tenantKey">) =>
  env.GITHUB_GRANTS.getByName(await grantName({ tenant, chat_app_id: spec.dest.app_id, tenant_key: spec.tenantKey, open_id: spec.setter }));

/** Only metadata is looked up under the installation. The subscription can never select a replacement grant. */
export async function setterAccess(env: Env, tenant: string, spec: SetterWatchSpec): Promise<ItemVerdict> {
  const app = await registry(env).feishuApp(spec.dest.app_id).catch(() => "unknown" as const);
  if (app === "unknown") return { state: "later", source: "chat app" };
  if (app?.tenant !== tenant) return { state: "no", source: "chat app", why: "chat app changed" };
  const installed = await registry(env).tenantForGithubInstallation(spec.installation).catch(() => undefined);
  if (installed === undefined) return { state: "later", source: "installation" };
  if (installed !== tenant) return { state: "no", source: "installation", why: "not the organisation's" };
  const member = membershipVerdict(await standsInChat(env, spec.dest.app_id, spec.dest.chat, spec.setter, spec.tenantKey).catch(() => "unknown" as const));
  if (member.state !== "yes") return member;
  const covered = await installationCovers(env, spec.installation, spec.repo, spec.repoId).catch(() => null);
  if (covered === false) return { state: "no", source: "installation", why: "not the organisation's" };
  if (covered !== true) return { state: "later", source: "installation" };
  const grant = await grantForWatch(env, tenant, spec);
  const held = await grant.holds(spec.grant).catch(() => "unknown" as const);
  if (held === "unknown") return { state: "later", source: "authorisation" };
  if (!held) return { state: "no", source: "authorisation", why: "authorisation refused" };
  return personalVerdict(spec.grant, await grant.sees(spec.repo, spec.repoId).catch(() => "unreachable" as const));
}

type SetterDelivery = { repo: string; repo_id: number; kind: BaseKind; number: number; installation: string; received_at: number; deadline: number };
export type SetterEvent = SetterDelivery & (
  { object_id: number; opened_at: number } | { event_key: string; watch: WatchKind; aspect: WatchAspect; at: number; material?: string }
);

/** Build every link locally. A title must come from the setter reading the same numbered object. */
export async function setterSummary(env: Env, tenant: string, spec: SetterWatchSpec, event: SetterEvent): Promise<{ text: string } | "drop" | "no" | "later"> {
  const grant = await grantForWatch(env, tenant, spec);
  const api = `/repos/${spec.repo}`;
  const read = async (path: string) => {
    const result = await grant.read(spec.repo, spec.repoId, { what: "api", path }, { account: spec.grant.account, giving: spec.grant }) as Awaited<ReturnType<GithubGrant["read"]>>;
    if (typeof result !== "object") return result === "unreachable" || result === "later" ? "later" as const : "no" as const;
    const answer = result.answers[0];
    if (!answer || answer.limited || answer.status >= 500) return "later" as const;
    return answer.status === 200 && answer.body && typeof answer.body === "object" ? answer.body as Record<string, unknown> : "drop" as const;
  };
  const segment = event.kind === "pr" ? "pulls" : "issues";
  const obj = await read(`${api}/${segment}/${event.number}`);
  if (typeof obj === "string") return obj;
  if (obj.number !== event.number || typeof obj.title !== "string" || ("object_id" in event && obj.id !== event.object_id)) return "drop";
  if ("material" in event && event.material) {
    const match = /^(issue_comment|review_comment|review):(\d+)$/.exec(event.material);
    if (!match) return "drop";
    const [, kind, id] = match;
    const path = kind === "review" ? `pulls/${event.number}/reviews` : kind === "review_comment" ? "pulls/comments" : "issues/comments";
    const material = await read(`${api}/${path}/${id}`);
    if (typeof material === "string") return material;
    if (material.id !== Number(id) || ["PENDING", "DISMISSED"].includes(String(material.state).toUpperCase())) return "drop";
    if (kind === "issue_comment" && material.issue_url !== `https://api.github.com${api}/issues/${event.number}`) return "drop";
    if (kind === "review_comment") {
      if (material.pull_request_url !== `https://api.github.com${api}/pulls/${event.number}` || !Number.isSafeInteger(material.pull_request_review_id)) return "drop";
      const review = await read(`${api}/pulls/${event.number}/reviews/${material.pull_request_review_id}`);
      if (typeof review === "string") return review;
      if (!review.submitted_at || ["PENDING", "DISMISSED"].includes(String(review.state).toUpperCase())) return "drop";
    }
  }
  const label = event.kind === "pr" ? "PR" : "Issue";
  const action = "aspect" in event ? ({ review: "有评审更新", state: "状态有更新", comment: "有新评论" } as const)[event.aspect] : "已创建";
  return { text: `${label} #${event.number} ${action}：${plainLine(obj.title)}\nhttps://github.com/${spec.repo}/${event.kind === "pr" ? "pull" : "issues"}/${event.number}` };
}

async function setForMember(context: ToolContext, dest: Dest, name: string, id: number, bases: BaseKind[], aspects: WatchAspect[]) {
  const { env, scope, origin } = context;
  if (!context.setterWatches || !origin.tenant_key || !context.person || await context.unsteered?.(true) !== true) return { error: UNSEEN };
  if (context.pin?.(name, id) !== "ok" || await standsInChat(env, dest.app_id, dest.chat, context.person, origin.tenant_key) !== "yes") return { error: UNSEEN };
  const route = { dest, tenantKey: origin.tenant_key, setter: context.person };
  const grant = await (await grantForWatch(env, scope.tenant, route)).sees(name, id);
  if (typeof grant !== "object") return { error: UNSEEN };
  const covered = await githubTokenFor(env, scope.tenant, name, "cover", undefined, id);
  if (!covered?.installation) return { error: UNSEEN };
  const state = await installationState(env, covered.installation);
  let setup: Awaited<ReturnType<typeof appSetup>>;
  const kinds: WatchKind[] = [];
  const gaps = new Set<string>();
  const missingEvents = new Set<string>();
  const requested = [...bases, ...updateKinds(bases, aspects)];
  if (triggerMode(env) !== "off" && !await acceptsGithubWatch(env, name, requested)) return { error: UNSEEN };
  for (const kind of requested) {
    const reach = await kindState(env, scope.tenant, name, kind, false, state, async () => setup ??= await appSetup(env, true), true);
    if (reach.state === "unknown") return { error: REACH_UNKNOWN };
    if (reach.state === "reaches") kinds.push(kind);
    else {
      gaps.add(`${KIND_ENGLISH[kind]} (${reach.gap.join(", ")})`);
      for (const event of reach.gap) missingEvents.add(event);
    }
  }
  const unavailable = gaps.size ? `Unavailable through this installation, not subscribed: ${[...gaps].join("; ")}.` : "";
  const guided = guidanceEnabled(env) && gaps.size > 0;
  if (!kinds.length && !guided) return { error: unavailable };
  const spec = { ...route, repo: name, repoId: id, installation: covered.installation, grant: { account: grant.account, generation: grant.generation, mark: grant.mark }, kinds, ...(guided ? {requested} : {}), ...(missingEvents.size ? { missing: [...missingEvents] } : {}) };
  if ((await setterAccess(env, scope.tenant, spec)).state !== "yes" || await context.unsteered?.(true) !== true || !context.setterWatches.set(spec)) return { error: UNSEEN };
  if (guided) await registry(env).githubSetupFor({tenant:scope.tenant,repo:name,id,installation:covered.installation},requested.filter(k=>!kinds.includes(k)).map(k=>`setter:${k}` as const),
    {scope:scopeName(scope), app:dest.app_id, person:context.person, org:origin.tenant_key});
  return { ok: true, note: `The group audience notice is the setup confirmation. Do not send a second confirmation, even in the request thread. Reply only if you have a separate caveat or question. Updates start after that notice is delivered. Subscribed event kinds: ${kinds.join(", ")}. ${guided ? "Waiting for setup: "+[...gaps].join(", ") : unavailable}` };
}

/** The repository a watch call names, as owner/name in lower case: its GitHub address, a trailing .git and slashes taken off. */
export const watchedName = (repository: unknown): string => String(repository ?? "").replace(/^https:\/\/github\.com\//i, "").replace(/(\.git|\/)+$/i, "").toLowerCase();
/** Recheck current chat membership and repository identity before a control turn removes a subscription. */
export async function mayStopWatch(env: Env, tenant: string, dest: Dest, org: string, person: string, repo: string, id: number, own: boolean) {
  if (await present(env, tenant, dest, org) !== "yes" || await standsInChat(env, dest.app_id, dest.chat, person, org) !== "yes") return false;
  const current = await numberOf(env, tenant, repo);
  if (!current || typeof current !== "object" || current.id !== id) return false;
  return own || (await standing(env, tenant, dest, id, repo, org, true))?.state === "open";
}

/**
 * Asked for in a group chat, outright, by someone there: that the chat watch a repository for new issues and pull
 * requests, or stop. An act: not where the run has read outside text. The repository is the one the person named
 * themselves. Whether the chat may watch it is decided before anything else is said of it.
 */
export const githubWatchRepo: ConnectorTool = {
  name: "github_watch_repo",
  description:
    "For a group chat: when someone here asks to be told of new issues or pull requests in a repository (owner/name), or of their updates, also as part of a larger request, sets this chat to be told by the system whenever a new issue or pull request is opened there (\"有新的 issue 或 PR 在这里提醒一下\"), and of their updates in working hours (new comments, state changes such as closed, merged or reopened, review requests and reviews), or stops it (\"别再提醒了\"). The system says each one here itself, as it happens: you do not, and you set no timer for it. This is for each new thing or update as it comes; a summary or digest at set times (\"每天早上汇总一下这个仓库的动态\") is a timer instead (set_timer). kinds: which of the two, null for both. updates: which kinds of update to be told of, of comment, state, review (\"评论不用提醒\" leaves comment out; [] for none); null keeps what is set, and a new watch is told of all three. For an unlinked private repository in an internal group the setter needs their own authorisation. Everyone in the group sees updates after the system delivers its audience notice. Calling it again with only updates changes just that. To say what this chat watches, use list_repo_watches. An update names the people it asks something of, and the system tries, from what it can see, not to repeat what this chat was already told; it cannot be sure to know everything already talked about here. A newly opened one is told as it is opened, at any hour, in the system's own words, even where someone here already raised it. Where they asked for more than this does, set this part and say what it does not do; but where what it does not do is a condition they set (no repeats of what was already raised here, nothing at certain times), ask first, saying that limit: a notice once sent cannot be taken back by stopping the watch.",
  effect: "act",
  optional: true,
  shared: true,
  parameters: {
    action: { type: "string", enum: ["watch", "unwatch"] },
    repository: { type: "string", description: "owner/name of the repository the person means (from what they wrote, a message they replied to, or what you found)" },
    kinds: { type: ["array", "null"], items: { type: "string", enum: ["issue", "pr"] }, description: "Which to be told of: issue, pr; null for both" },
    updates: { type: ["array", "null"], items: { type: "string", enum: ["comment", "state", "review"] }, description: "Which kinds of update to be told of: comment, state, review; [] for none; null to keep what is set (all three for a new watch)" },
  },
  run: async (context, args) => {
    const { env, scope, origin } = context;
    const name = watchedName(args.repository);
    const app = await registry(env).feishuApp(origin.app_id ?? "");
    if (scope.kind !== "chat" || !app || app.tenant !== scope.tenant || !origin.app_id) return { error: "this is for a group chat; nothing was set" };
    // (Which repository is meant is the model's to resolve (RFC #257 §24.2 item 2): only its form is looked at here; whether
    // this chat may see it, and the rest, below.)
    if (!/^[\w.-]+\/[\w.-]+$/.test(name)) return { error: "name the repository as owner/name; nothing was set" };
    // Whether this chat may see it now comes first, for watching and stopping alike, and is the same answer every way it
    // is not shown: what is said after it (stopped or not, what reaches here, the places left) is only of one it may see.
    const dest: Dest = { connector: "feishu", app_id: app.app_id, chat: scope.id };
    const key = origin.tenant_key ?? null;
    const here = await present(env, scope.tenant, dest, key);
    if (here === "outside") return { error: OUTSIDE };
    if (here !== "yes") return { error: UNSEEN };
    const found = await numberOf(env, scope.tenant, name);
    const before = typeof found === "object" ? await watched(env, scope.tenant, scope.id, found.id) : undefined;
    const stand = typeof found === "object" ? await standing(env, scope.tenant, dest, found.id, name, key, true) : undefined;
    // (One it may not see now is ended here as on saying anything of it, by the same rule; the answer is the same either way.)
    if (stand?.state === "ended" && typeof found === "object") await registry(env).endRepoWatch(scope.tenant, scope.id, found.id, stand.reason, before?.seen ?? []);
    if (typeof found === "object" && args.action === "unwatch" && context.setterWatches && await context.unsteered?.(true) === true && context.setterWatches.cancel(found.id)) return { ok: true, note: "Stopped your own subscription." };
    const bases: BaseKind[] = Array.isArray(args.kinds) && args.kinds.length > 0 ? [...new Set(args.kinds.filter((each): each is BaseKind => each === "issue" || each === "pr"))] : ["issue", "pr"];
    if (typeof found === "object" && !found.public && stand?.state === "ended" && args.action === "watch" && bases.length && context.setterWatches &&
        !(await registry(env).chatRepos(scope.tenant, scope.id)).some((link) => link.repo === name || link.repo_id === found.id)) {
      const previous = context.setterWatches.kinds(found.id);
      const aspects = Array.isArray(args.updates)
        ? WATCH_ASPECTS.filter((aspect) => (args.updates as unknown[]).includes(aspect))
        : previous ? WATCH_ASPECTS.filter((aspect) => previous.some((kind) => aspectOf(kind) === aspect)) : [...WATCH_ASPECTS];
      return setForMember(context, dest, name, found.id, bases, aspects);
    }
    if (typeof found !== "object" || stand?.state !== "open") return { error: UNSEEN };
    // (The name pinned to its number for this request: RFC #257 §2.2.)
    if (context.pin?.(name, found.id) === "mismatch") return { error: "that name now means a different repository than it did earlier in this request; nothing was set. Ask which repository is meant" };
    const id = found.id;
    if (args.action === "unwatch") {
      // By GitHub's number for what the name means now, and by nothing else (the chat may have watched it under the name it
      // had before, and another repository may go by that one now).
      const gone = await registry(env).unwatchRepo(scope.tenant, scope.id, id);
      return { ok: true, note: gone > 0 ? `This chat no longer watches ${stand.repo.full_name}: stopped now.` : `This chat was not watching ${stand.repo.full_name}; nothing was stopped. One that was renamed is stopped by its new name.` };
    }
    if (args.action !== "watch") return { error: "action is watch or unwatch; nothing was set" };
    if (bases.length === 0) return { error: "kinds are issue and pr; nothing was set" };
    // Each kind of update is a watch of its own, set by the same rule (RFC #231 §5): as asked; where not asked, as it is
    // set now; for a new watch, all three (§8).
    const now = (await registry(env).repoWatches(scope.tenant, scope.id)).filter((each) => each.repo_id === id && each.status !== "ended");
    const aspects: WatchAspect[] = Array.isArray(args.updates)
      ? [...new Set(args.updates.filter((each): each is WatchAspect => WATCH_ASPECTS.includes(each as WatchAspect)))]
      : now.length === 0 ? [...WATCH_ASPECTS] : [...new Set(now.map((each) => aspectOf(each.kind)).filter((each): each is WatchAspect => each !== undefined))];
    const reach = await reachesEach(env, scope.tenant, name, bases, updateKinds(bases, aspects), stand.repo.private);
    if ("missing" in reach) return { error: reach.missing };
    const kinds = Object.keys(reach.by) as WatchKind[];
    // (Kinds of update that cannot reach here and have nothing to wait on: not set, and said, as what was not done.)
    const left = reach.left.length > 0 ? ` Not set, as their GitHub events cannot reach here: ${reach.left.join(" ")} Tell them which updates they will not be told of, and what would make them reach here.` : "";
    const set = await registry(env).watchRepo(scope.tenant, scope.id, { connector: "feishu", app_id: app.app_id, tenant_key: origin.tenant_key ?? null }, { id, name: stand.repo.full_name }, reach.by, context.person, context.callId);
    if (set === "full") return { error: `this chat already watches ${MAX_WATCHED_REPOS} repositories, as many as it may; nothing was set. One has to be stopped first` };
    if (set === "chosen") return { error: "nothing was set; ask again" };
    const words = (of: WatchKind[]) => of.map((each) => KIND_ENGLISH[each]).join(", ");
    const on = kinds.filter((kind) => set[kind] === "active");
    const waits = kinds.filter((kind) => set[kind] === "waiting");
    // (Kinds that waited and start now: the system says so in the chat itself, as when a wait ends by itself.)
    const begun = kinds.filter((kind) => set[kind] === "started");
    if (begun.length > 0 && waits.length === 0) return { ok: true, note: `${on.length > 0 ? `This chat watches ${stand.repo.full_name} for ${words(on)} as before. ` : ""}The watch for ${words(begun)} of ${stand.repo.full_name}, which was waiting, starts now: the system itself says so in this chat. Do not repeat that; at most say it is done, in a word.${left}` };
    // (What is missing, and who can turn it on, is said in the chat by the system itself, as it may be said when it is sent: not here.)
    if (waits.length > 0) return { ok: true, note: `${on.length > 0 ? `This chat now watches ${stand.repo.full_name} for ${words(on)}. ` : ""}${words(waits)} of ${stand.repo.full_name} cannot reach here yet: the watch for them waits until they can, and starts by itself. The system itself says in this chat, in a moment, what is missing and who can turn it on, and says when it starts. Tell them only that it is noted and will start by itself: do not name or guess what is missing, and do not set a timer for it.${left}` };
    return { ok: true, note: `This chat now watches ${stand.repo.full_name} for ${words(kinds)} (updates in working hours): the system will say each one here itself. Tell them so in a word; do not set a timer for it.${reach.note ? ` ${reach.note}` : ""}${left}` };
  },
};

/** An explicit mention uses the same intake key as the watch event. Only its link can leave the repository. */
export type Mentioned = (Opened | Update) & { mention: Record<string, string> };

export async function mentionLink(env: Env, tenant: string, dest: Dest, item: Mentioned, version: string): Promise<"gone" | "unknown" | { url: string }> {
  const scope = scopeName({ kind: "chat", tenant, id: dest.chat });
  const link = await linkedNow(env, scope, item.repo);
  if (link === "unknown") return "unknown";
  if (typeof link !== "object" || link.under !== "link:" + version || link.repo_id !== item.repo_id || !link.installation || (item.mention.installation && link.installation !== item.mention.installation)) return "gone";
  const issued = await githubTokenFor(env, tenant, item.repo, item.kind === "pr" ? "pulls" : "issues", link.installation, item.repo_id);
  if (!issued) return "gone";
  if (!await discussionStands({ authorization: "Bearer " + issued.token, "user-agent": "always-on-agent" }, item.mention)) return "gone";
  const { subject, revision, holder } = item.mention;
  const repoBrain = env.BRAIN.getByName(scopeName({ kind: "repo", tenant, id: item.mention.repo }));
  const standing = await repoBrain.discussionCurrent(subject, Number(revision), holder);
  if (standing !== "current") return standing === "changed" ? "gone" : "unknown";
  const current = await linkedNow(env, scope, item.repo);
  if (current === "unknown") return "unknown";
  if (typeof current !== "object" || current.under !== link.under) return "gone";
  const suffix = item.mention.subject.split(":");
  const anchor = suffix[1] === "inline" ? "#discussion_r" + suffix[2] : suffix[1] === "comment" ? "#issuecomment-" + suffix[2] : "";
  return { url: `https://github.com/${item.repo}/${item.kind === "pr" ? "pull" : "issues"}/${item.number}${anchor}` };
}
