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
import type { Env } from "../env";
import { scopeName } from "../events";
import { MAX_WATCHED_REPOS, WATCH_DEADLINE_MS, type ChatRepoLink, type WatchKind, registry } from "../registry";
import { chatFactsFor } from "./feishu-api";
import { githubTokenFor, installAddress, installationAllows, installationOver, linkedNow } from "./github-app";
import { retryAt } from "./github";
import { reposIn } from "./github-grant";
import type { ConnectorTool } from "./types";

export { WATCH_PAGE } from "../registry";
/** How many things are said one by one in an hour, for one repository a chat watches; the rest in one summary. */
export const WATCH_SINGLES = 9;

const API = "https://api.github.com";

/** What GitHub said was opened, by its numbers for it and its repository. */
export type Opened = { repo_id: number; repo: string; kind: WatchKind; object_id: number; number: number; opened_at: number; received_at?: number };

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
export type Dest = { connector: string; app_id: string; chat: string };

type Repository = { id: number; full_name: string; private: boolean; owner: number; created_at: number };
/** How a repository stands for a chat now: it may be told of it (read with this token, from then on), or not (why), or that is not known. */
type Standing = { state: "open"; repo: Repository; token?: string; since: number } | { state: "ended"; reason: string; whole?: true } | { state: "held" };

async function ask(path: string, token?: string): Promise<Response | undefined> {
  try {
    return await fetch(`${API}${path}`, { headers: { accept: "application/vnd.github+json", "user-agent": "always-on-agent", ...(token ? { authorization: `Bearer ${token}` } : {}) }, signal: AbortSignal.timeout(20_000) });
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
  try {
    const facts = await chatFactsFor(env, dest.app_id, dest.chat);
    const answered = facts.member.status === 200 && facts.member.code === 0;
    if (answered && facts.member.is_in_chat === false) return "no";
    if (facts.info.status !== 200 || facts.info.code !== 0 || typeof facts.info.external !== "boolean" || !tenantKey || facts.info.tenant_key !== tenantKey) return "unknown";
    if (facts.info.external) return (await registry(env).endChatWatches(tenant, dest.chat, OUTSIDE_REASON), "outside");
    return answered && facts.member.is_in_chat === true ? "yes" : "unknown";
  } catch {
    return "unknown";
  }
}

/**
 * How a repository, by GitHub's number for it, stands for a chat now. Read first with what lets it be read for
 * anyone (through the tenant's installation where there is one, else as anyone), then, for one that is not public,
 * with the tenant's credential to read it, where the chat's link to it stands and is for that very repository.
 */
async function standing(env: Env, tenant: string, dest: Dest, repoId: number, name: string, tenantKey: string | null, botThere = false): Promise<Standing> {
  // (`botThere`: found out just now by the caller, for several repositories at once: not asked again for each.)
  const here = botThere ? "yes" : await present(env, tenant, dest, tenantKey);
  if (here === "no") return { state: "ended", reason: "the bot is no longer in the chat" };
  if (here === "outside") return { state: "ended", reason: OUTSIDE_REASON, whole: true };
  if (here === "unknown") return { state: "held" };
  let unknown = false;
  const token = async (to: "public" | "read") => githubTokenFor(env, tenant, name, to).catch(() => void (unknown = true));
  // Anyone may read it: through the installation's token for that (its own count), or, with none, as anyone.
  const open = await token("public");
  for (const by of open ? [open.token] : [undefined]) {
    const read = await repositoryAs(`/repositories/${repoId}`, by);
    if (read === "unknown") unknown = true;
    else if (read !== "gone" && read.id === repoId && !read.private) return { state: "open", repo: read, token: by, since: 0 };
  }
  const closed = await token("read");
  if (closed) {
    const read = await repositoryAs(`/repositories/${repoId}`, closed.token);
    if (read === "unknown") return { state: "held" };
    // (Read by its number with a token for that name: the installation covers this very repository.)
    if (read !== "gone" && read.id === repoId && read.full_name.toLowerCase() === name.toLowerCase()) {
      const link = await linkFor(env, tenant, dest.chat, read, closed.installation);
      return typeof link === "object" ? { state: "open", repo: read, token: closed.token, since: link.since } : link === "unknown" ? { state: "held" } : { state: "ended", reason: "the repository is not public, and this chat may not see it" };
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
async function itemNow(stand: Extract<Standing, { state: "open" }>, kind: WatchKind, number: number, objectId: number): Promise<{ title: string; login: string; draft: boolean } | "gone" | "unknown"> {
  const answer = await ask(`/repositories/${stand.repo.id}/${kind === "pr" ? "pulls" : "issues"}/${number}`, stand.token);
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
export type Notice = { say: string } | { drop: true } | { end: string } | { hold: true };

/** The kinds a chat watches of a repository now, each from when, and whom to tell. */
async function watched(env: Env, tenant: string, chat: string, repoId: number) {
  return (await registry(env).repoWatches(tenant, chat)).filter((each) => each.repo_id === repoId && each.status === "active");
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
  if (stand.state === "ended") return stand.whole ? { drop: true } : { end: stand.reason };
  if (stand.repo.full_name.toLowerCase() !== kind.repo) await registry(env).renameWatchedRepo(tenant, item.repo_id, stand.repo.full_name);
  if (!covers(item.opened_at, kind.enabled_at, stand.since)) return { drop: true };
  const now = await itemNow(stand, item.kind, item.number, item.object_id);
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
  if (stand.state === "ended") return stand.whole ? { drop: true } : { end: stand.reason };
  if (stand.repo.full_name.toLowerCase() !== kinds[0].repo) await registry(env).renameWatchedRepo(tenant, repoId, stand.repo.full_name);
  const counted = items.filter((each) => stillDue(each) && kinds.some((kind) => kind.kind === each.kind && covers(each.opened_at, kind.enabled_at, stand.since)));
  if (counted.length === 0) return { drop: true };
  const first = Math.min(...counted.map((each) => each.opened_at));
  const last = Math.max(...counted.map((each) => each.opened_at));
  return { say: `${plainLine(stand.repo.full_name, 100)} 在 ${minuteOf(first)} 到 ${minuteOf(last)}（UTC）之间另有 ${counted.length} 个新 issue / PR\nhttps://github.com/${stand.repo.full_name}/issues` };
}

/**
 * What a chat watches, as it may be told now: each repository it may see now, by name, with the kinds; of the rest
 * (ended, or not to be seen from here now) only how many, by no name.
 */
export async function watchListOf(env: Env, tenant: string, dest: Dest): Promise<Notice> {
  // (Whether the bot is there is asked once, for every repository: where it is not, nothing is said.)
  // (Of a chat that never watched anything there is nothing to keep from it, and nothing to tell its organisation by.)
  const all = await registry(env).repoWatches(tenant, dest.chat);
  if (all.length === 0) return { say: "这个群目前没有关注任何仓库。" };
  const here = await present(env, tenant, dest, all.find((each) => each.tenant_key)?.tenant_key ?? null);
  if (here === "no") return { drop: true };
  if (here === "unknown") return { hold: true };
  if (here === "outside") return { say: "这个群有组织外的成员，不能在这里关注仓库；这个群原有的关注都已停止。" };
  const repos = [...new Set(all.map((each) => each.repo_id))];
  const shown: string[] = [];
  let hidden = 0;
  for (const id of repos) {
    const kinds = all.filter((each) => each.repo_id === id && each.status === "active");
    if (kinds.length === 0) {
      hidden++;
      continue;
    }
    const stand = await standing(env, tenant, dest, id, kinds[0].repo, kinds[0].tenant_key, true);
    if (stand.state === "open" && stand.repo.full_name.toLowerCase() !== kinds[0].repo) await registry(env).renameWatchedRepo(tenant, id, stand.repo.full_name);
    if (stand.state === "open") shown.push(`- ${plainLine(stand.repo.full_name, 100)}（${kinds.map((each) => (each.kind === "pr" ? "PR" : "issue")).join("、")}）`);
    else hidden++;
    // (As on saying anything of it: one that may no longer be said here is ended, and no longer takes one of the places.)
    if (stand.state === "ended") await registry(env).endRepoWatch(tenant, dest.chat, id, stand.reason);
  }
  if (shown.length === 0 && hidden === 0) return { say: "这个群目前没有关注任何仓库。" };
  return { say: [shown.length > 0 ? `这个群关注的仓库：\n${shown.join("\n")}` : "这个群目前没有可以列出的关注。", ...(hidden > 0 ? [`另有 ${hidden} 项关注已失效，或此刻无法在这里查看。`] : [])].join("\n") };
}

/**
 * Said the same, to watching and to stopping alike, of every name this chat has not been shown it may see now, whatever
 * the reason (no such repository, one that is not public and not linked here, or GitHub or the chat service not
 * answering just now): what is answered depends only on what the chat may know, so it tells none of these from another.
 */
const UNSEEN =
  "whether this chat watches that repository, or may, cannot be made out from here just now. Tell them only that, and that they may ask again in a little while, without guessing why: a repository that is not public is watched only in a group linked to it";

const OUTSIDE_REASON = "the chat has people from outside the organisation in it";
/** Said in a chat with people from outside the organisation in it, which it may know of itself. */
const OUTSIDE =
  "repositories are watched only in the organisation's own groups, and this one has people from outside it in it: nothing can be watched here, and whatever this chat watched has ended. Tell them so";

/** The repository a name means, by GitHub's number for it and whether anyone may read it, as whatever can read it here finds: none, or not known. */
async function numberOf(env: Env, tenant: string, name: string): Promise<{ id: number; public: boolean } | "none" | "unknown"> {
  let unknown = false;
  for (const to of ["public", "read", undefined] as const) {
    const token = to ? await githubTokenFor(env, tenant, name, to).catch(() => void (unknown = true)) : undefined;
    if (to && !token) continue;
    const read = await repositoryAs(`/repos/${name}`, token?.token);
    if (read === "unknown") unknown = true;
    else if (read !== "gone" && read.full_name.toLowerCase() === name) return { id: read.id, public: !read.private };
  }
  return unknown ? "unknown" : "none";
}

/**
 * Whether GitHub's word of what is opened in a repository reaches here: through the App (it is sent the events,
 * and the tenant's installation covers the repository), or through a webhook of the repository's own. What is
 * missing, where nothing does.
 */
async function reaches(env: Env, tenant: string, name: string, kinds: WatchKind[]): Promise<{ ok: true; note?: string } | { missing: string }> {
  const wanted = kinds.map((each) => (each === "pr" ? "pull_request" : "issues"));
  const ticks = (events: string[]) => events.map((each) => (each === "issues" ? "Issues" : "Pull requests")).join(" and ");
  // Through the App: the tenant's installation covering it has taken, for itself, the events and what reading them needs.
  const covered = env.GITHUB_APP_ID && env.GITHUB_APP_PRIVATE_KEY ? ((await githubTokenFor(env, tenant, name, "public").catch(() => undefined)) ?? (await githubTokenFor(env, tenant, name, "read").catch(() => undefined))) : undefined;
  const allows = covered?.installation ? await installationAllows(env, covered.installation) : undefined;
  const lacking = allows ? wanted.filter((each) => !allows.events.includes(each) || !(allows.permissions[each === "issues" ? "issues" : "pull_requests"] === "read" || allows.permissions[each === "issues" ? "issues" : "pull_requests"] === "write")) : wanted;
  if (allows && lacking.length === 0) return { ok: true };
  // Through a webhook of the repository's own: by what its last ping said, as of then (no ping is not a no).
  if ((await registry(env).githubRepo(name))?.tenant === tenant) {
    const ping = await registry(env).repoPing(name);
    const missing = ping ? wanted.filter((each) => !ping.events.includes(each) && !ping.events.includes("*")) : [];
    if (ping && ping.active && missing.length === 0) return { ok: true, note: `GitHub's word reaches here through a webhook set on the repository itself, which said when it was last pinged (${new Date(ping.at).toISOString().slice(0, 10)}) that it is sent these events. If nothing arrives, whoever administers the repository should look at that webhook.` };
    if (!ping) return { ok: true, note: `GitHub's word reaches here through a webhook set on the repository itself, which has not been pinged here, so which events it is sent is not yet known. If nothing arrives, whoever administers the repository should tick ${ticks(wanted)} on it and have GitHub ping it again.` };
    if (!covered) return { missing: `the webhook set on that repository said, when it was last pinged, that it is ${ping.active ? `not sent GitHub's "${missing.join('", "')}" events` : "turned off"}; nothing was set. Whoever administers the repository has to ${ping.active ? `tick ${ticks(missing)} on it` : "turn it on"}, and can then have GitHub ping it again` };
  }
  if (covered?.installation && !allows) return { missing: "it could not be found out from GitHub just now which events the App's installation takes; nothing was set. Asking again in a little while may do" };
  if (covered) return { missing: `the GitHub App's installation over that repository does not take GitHub's "${lacking.join('", "')}" events, so nothing opened there would reach here; nothing was set. Whoever owns the App has to tick ${ticks(lacking)} under its events (and its installations accept that), or a webhook of the repository's own can be set up` };
  const install = await installAddress(env).catch(() => undefined);
  return { missing: `GitHub's word of that repository does not reach here (the App is not installed over it for this organisation); nothing was set.${install ? ` Whoever administers it can install the App at ${install}; an organisation's first installation is then connected here by whoever runs this service.` : ""}` };
}


/**
 * Asked for in a group chat, outright, by someone there: that the chat watch a repository for new issues and pull
 * requests, or stop. An act: not where the run has read outside text. The repository is the one the person named
 * themselves. Whether the chat may watch it is decided before anything else is said of it.
 */
export const githubWatchRepo: ConnectorTool = {
  name: "github_watch_repo",
  description:
    "For a group chat: when someone here asks for exactly that, naming the repository (owner/name), sets this chat to be told by the system whenever a new issue or pull request is opened there (\"有新的 issue 或 PR 在这里提醒一下\"), or stops it (\"别再提醒了\"). The system says each one here itself, in its own words, as it is opened: you do not, and you set no timer for it. kinds: which of the two, null for both. To say what this chat watches, use list_repo_watches.",
  effect: "act",
  optional: true,
  shared: true,
  parameters: {
    action: { type: "string", enum: ["watch", "unwatch"] },
    repository: { type: "string", description: "owner/name, as the person wrote it" },
    kinds: { type: ["array", "null"], items: { type: "string", enum: ["issue", "pr"] }, description: "Which to be told of: issue, pr; null for both" },
  },
  run: async (context, args) => {
    const { env, scope, origin } = context;
    const name = String(args.repository ?? "").replace(/^https:\/\/github\.com\//i, "").replace(/(\.git|\/)+$/i, "").toLowerCase();
    const app = await registry(env).feishuApp(origin.app_id ?? "");
    if (scope.kind !== "chat" || !app || app.tenant !== scope.tenant || !origin.app_id) return { error: "this is for a group chat; nothing was set" };
    if (!/^[\w.-]+\/[\w.-]+$/.test(name) || !context.said.some((each) => reposIn(each.text).includes(name))) return { error: "the person has to name the repository themselves, as owner/name, in the message that asks for this; nothing was set" };
    // Whether this chat may see it now comes first, for watching and stopping alike, and is the same answer every way it
    // is not shown: what is said after it (stopped or not, what reaches here, the places left) is only of one it may see.
    const dest: Dest = { connector: "feishu", app_id: app.app_id, chat: scope.id };
    const key = origin.tenant_key ?? null;
    const here = await present(env, scope.tenant, dest, key);
    if (here === "outside") return { error: OUTSIDE };
    if (here !== "yes") return { error: UNSEEN };
    const found = await numberOf(env, scope.tenant, name);
    const stand = typeof found === "object" ? await standing(env, scope.tenant, dest, found.id, name, key, true) : undefined;
    // (One it may not see now is ended here as on saying anything of it, by the same rule; the answer is the same either way.)
    if (stand?.state === "ended" && typeof found === "object") await registry(env).endRepoWatch(scope.tenant, scope.id, found.id, stand.reason);
    if (typeof found !== "object" || stand?.state !== "open") return { error: UNSEEN };
    const id = found.id;
    if (args.action === "unwatch") {
      // By GitHub's number for what the name means now, and by nothing else (the chat may have watched it under the name it
      // had before, and another repository may go by that one now).
      const gone = await registry(env).unwatchRepo(scope.tenant, scope.id, id);
      return { ok: true, note: gone > 0 ? `This chat no longer watches ${stand.repo.full_name}: stopped now.` : `This chat was not watching ${stand.repo.full_name}; nothing was stopped. One that was renamed is stopped by its new name.` };
    }
    if (args.action !== "watch") return { error: "action is watch or unwatch; nothing was set" };
    const kinds: WatchKind[] = Array.isArray(args.kinds) && args.kinds.length > 0 ? [...new Set(args.kinds.filter((each): each is WatchKind => each === "issue" || each === "pr"))] : ["issue", "pr"];
    if (kinds.length === 0) return { error: "kinds are issue and pr; nothing was set" };
    const reach = await reaches(env, scope.tenant, name, kinds);
    if ("missing" in reach) return { error: reach.missing };
    const set = await registry(env).setRepoWatch(scope.tenant, scope.id, { connector: "feishu", app_id: app.app_id, tenant_key: origin.tenant_key ?? null }, { id, name: stand.repo.full_name }, kinds, context.person);
    if (set === "full") return { error: `this chat already watches ${MAX_WATCHED_REPOS} repositories, as many as it may; nothing was set. One has to be stopped first` };
    return { ok: true, note: `This chat now watches ${stand.repo.full_name} for new ${kinds.map((each) => (each === "pr" ? "pull requests" : "issues")).join(" and ")}: the system will say each one here itself. Tell them so in a word; do not set a timer for it.${reach.note ? ` ${reach.note}` : ""}` };
  },
};
