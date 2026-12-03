/**
 * Lending a person's own GitHub authorisation to a piece of work they asked for: so that a
 * sandbox can read a private repository of theirs, in their own conversation with the agent.
 *
 * Decided here, by the connector that holds the authorisation, before the work is written (see
 * `Worker.prepareStart`), and looked at again each time the work asks for the token. What is lent
 * is the token for git to read that one repository with: never for a push, never for GitHub's
 * API. The token itself stays in the person's grant object and is handed, one request at a time,
 * to the proxy the sandbox's traffic leaves through; nothing of it is in the sandbox, in the
 * task's record, or in what the task leaves behind.
 *
 * Alone with the agent; and, since RFC #170, in a group chat of the organisation's own too (the
 * user's decision: "至少内部群，协同效率优先"), for repositories the person who asked named
 * themselves, with no link of the chat's needed. What such work comes to is said there only while
 * the authorisation stands, the chat is still the organisation's own and the person still in it, and
 * each repository is still the one it was (see `lentCondition`). One piece of work may be lent the
 * person's authorisation for several repositories, each asked for apart (one token per repository,
 * never one for them all). See docs/design/github-as-the-person.zh-CN.md.
 */
import type { ReminderGrant } from "./types";
import type { Env } from "../env";
import { privateSessionKey, type Scope, scopeName } from "../events";
import { registry } from "../registry";
import { chatFactsFor, personInChat } from "./feishu-api";
import { chatIs } from "./feishu-docs";
import { covers, linkedNow, standsUnder } from "./github-app";
import { linkName } from "./github-link";
import { linkSubject } from "../registry";
import type { Actor, Handed, Prepared } from "../workers/types";
import type { ConnectorTool } from "./types";
import { grantName, redirectUri, reposIn, repositoryOf, setUp } from "./github-grant";

/** What a piece of work was lent, and on the strength of what: kept with the work, read again by this connector alone. */
export interface PersonLend {
  v: 1 | 2;
  kind: "github-person";
  /** The object that holds the person's authorisation, by name. */
  grant: string;
  tenant: string;
  person: string;
  connector: string;
  /** Through which chat app, of which organisation, they were verified. */
  origin: { app_id: string; tenant_key: string };
  /** Their own conversation with the agent, whole. */
  session: string;
  /** The message of theirs that names the repository. */
  ref: number;
  /** The repository, as lower-case owner/name and by GitHub's number for it. */
  repo: string;
  repo_id: number;
  /** The installation of the tenant's that covers it. */
  installation: string;
  /** Whose authorisation on GitHub, by number; and which giving of it (see the grant's `mark`). */
  account: number;
  generation: number;
  mark: string;
  /**
   * v2: the conversation it was lent in, by its Brain's scope name, and, where that is a group chat, which: then said
   * there only while the chat is the organisation's own and the person in it. (v1: their own conversation.)
   */
  brain?: string;
  chat?: string;
  /** v2: more repositories the same work is lent it for, each as the first is. */
  others?: { repo: string; repo_id: number; installation: string; ref: number }[];
  /** v2: lent by what a timer was given to do in the person's name (RFC #228): which, asked of at every use. */
  delegation?: { timer: string; made: number };
}

/** One repository a record lends for: the first, or one of the others. */
type Lent = { repo: string; repo_id: number; installation: string };
export const lentRepos = (lend: PersonLend): Lent[] => [{ repo: lend.repo, repo_id: lend.repo_id, installation: lend.installation }, ...(lend.others ?? [])];

const ORDINARY: Prepared = { kind: "ordinary" };
const refused = (reason: string, repo?: string): Prepared => ({ kind: "refused", reason, ...(repo ? { repo: repo.toLowerCase() } : {}) });
const nameOf = (repository: unknown) => (typeof repository === "string" ? repository.replace(/^https:\/\/github\.com\//i, "").replace(/(\.git|\/)+$/i, "").toLowerCase() : "");
const LATER = "it could not be found out from GitHub just now whether that repository can be read; nothing was started. The person can ask again in a little while";
/**
 * Said the same of every repository that cannot be read here, whatever the reason: that there is
 * a repository of that name, and that it is not public, is not for someone to learn who has not
 * been shown to be able to read it.
 */
const UNREADABLE =
  "that repository cannot be read from here; nothing was started. It is not one anyone may read, and nothing shows that the person may read it with a GitHub authorisation given here: there may be no repository of that name, it may not be connected to this organisation here, they may have given no authorisation that stands, or theirs may not reach it. Tell them that, without guessing which. (What can be tried for the case that it is not connected here: asking for it in a group chat of the organisation's own puts up a card there, through which an administrator of the repository confirms it on GitHub, and is told what is missing if they cannot)";

/** Whether anyone at all may read a repository with git: asked as a stranger would. "unknown" where GitHub gave no answer about that. */
/**
 * Whether git, asked as a stranger now, says outright that it has nothing there for them (not there, or not theirs to
 * read: 401 or 404, with nothing said of a limit). True only for that; a limit, a move elsewhere, a server's trouble or
 * no answer is not that (false, or "unknown").
 */
export async function strangerCannotRead(repo: string): Promise<boolean | "unknown"> {
  try {
    const answer = await fetch(`https://github.com/${repo}.git/info/refs?service=git-upload-pack`, { redirect: "manual", headers: { "user-agent": "git/2.43.0" }, signal: AbortSignal.timeout(20_000) });
    await answer.body?.cancel();
    if (answer.status === 200) return false;
    const limited = answer.headers.get("retry-after") !== null || answer.headers.get("x-ratelimit-remaining") === "0";
    return (answer.status === 401 || answer.status === 404) && !limited ? true : "unknown";
  } catch {
    return "unknown";
  }
}

/** Said where a name the request pinned now means another repository (RFC #257 §2.2). */
const MOVED = "a repository name in this request now means a different repository than it did earlier in it, so no work was handed over. Ask the person which repository they mean";

/** GitHub's number for a repository anyone may read, as a stranger asks it; "unknown" where it cannot be had just now. */
export async function publicNumber(repo: string): Promise<number | "unknown"> {
  try {
    const answer = await fetch(`https://api.github.com/repos/${repo}`, { redirect: "manual", headers: { accept: "application/vnd.github+json", "user-agent": "always-on-agent" }, signal: AbortSignal.timeout(20_000) });
    const body = answer.status === 200 ? ((await answer.json().catch(() => null)) as { id?: unknown } | null) : null;
    return typeof body?.id === "number" ? body.id : "unknown";
  } catch {
    return "unknown";
  }
}

export async function anyoneReads(repo: string): Promise<boolean | "unknown"> {
  try {
    const answer = await fetch(`https://github.com/${repo}.git/info/refs?service=git-upload-pack`, { redirect: "manual", headers: { "user-agent": "git/2.43.0" }, signal: AbortSignal.timeout(20_000) });
    await answer.body?.cancel();
    if (answer.status === 200) return true;
    // (Moved, too: what the name means now is somewhere else, and is not gone after.)
    return answer.status === 401 || answer.status === 403 || answer.status === 404 || (answer.status >= 300 && answer.status < 400) ? false : "unknown";
  } catch {
    return "unknown";
  }
}

/** The numbers a look at the repositories found (each one an installation covers), to be pinned with the request: RFC #257 §24.4. */
function foundPins(looked: unknown[], repos: string[]): Record<string, number> {
  return Object.fromEntries(looked.flatMap((each, at) => (typeof each === "object" && each !== null && typeof (each as { id?: unknown }).id === "number" ? [[repos[at]!.toLowerCase(), (each as { id: number }).id]] : [])));
}

/** Every repository a piece of work is handed: the first, and any others, as lower-case owner/name, once each. */
/** What a piece of work is to write to (`publish`), as lower-case owner/name. */
const changesOf = (options: Record<string, unknown> | undefined): string[] => (Array.isArray(options?.publish) ? options.publish.map(nameOf) : []);

export function reposOf(options: Record<string, unknown>): string[] {
  const first = nameOf(options.repository);
  const others = Array.isArray(options.repositories) ? options.repositories.map(nameOf) : [];
  return [...new Set([first, ...others].filter((each) => each !== ""))];
}

/**
 * A look at a new piece of sandbox work before it is written. One person, alone with the agent or in a group chat of the
 * organisation's own, named the repositories it is on. In a group, one repository the chat is set up for is worked on
 * under that (and only where it is the one repository the work is on: work on several is lent the person's own, so that
 * nothing switches whose right it reads with partway). Otherwise, for each one of the tenant's that is not public and
 * they can read, the work is lent their authorisation; one anyone may read needs nothing. One that is neither, it is not
 * started (it could read nothing).
 */
/**
 * What the work is on, each with the asker's message it was lent their authorisation on (where it was, now or by the
 * work it goes on from): for the Brain to keep with it, for work that goes on from it in turn (see `continuing`).
 */
export function handedOf(about: Parameters<typeof lendForStart>[1], prepared: Prepared): { on: { repo: string; ref?: number }[] } {
  const earlier = earlierOf(about.earlier);
  const kept = earlier === "unknown" ? [] : earlier.on;
  const person = prepared.kind === "bound" ? readLend(prepared.record) : undefined;
  const lent = person ? lentOn(person) : [];
  const on = [...new Set([...kept.map((each) => each.repo), ...reposOf(about.options)])].map((repo) => lent.find((each) => each.repo === repo) ?? kept.find((each) => each.repo === repo && each.ref !== undefined) ?? { repo });
  return { on };
}

type On = { repo: string; ref?: number };
/** What a person's lend was lent for: each repository, with the message it was lent on. */
const lentOn = (lend: PersonLend): On[] => [{ repo: lend.repo, ref: lend.ref }, ...(lend.v === 2 ? (lend.others ?? []).map((each) => ({ repo: each.repo, ref: each.ref })) : [])];

/**
 * What the work something goes on from is on (each repository, with the asker's message it was lent their authorisation
 * on, where it was), and whether it read with the asker's: the one place that is read. As
 * kept with it as it was handed over; for work handed over before that was kept, by what it was bound to (a person's
 * lend: lent, on what that was lent for; a chat's link: on its repository; nothing: on nothing, and read as anyone would).
 * Bound to something that cannot be read as either: "unknown", and nothing is started.
 */
function earlierOf(earlier: Handed | undefined): { on: On[]; lent: boolean } | "unknown" {
  const lend = earlier?.lend;
  const person = readLend(lend);
  const chat = readChatLend(lend);
  if (lend !== undefined && !person && !chat) return "unknown";
  const on = (earlier?.handed as { on?: unknown } | null)?.on;
  if (on === undefined) return { on: person ? lentOn(person) : chat ? [{ repo: chat.repo }] : [], lent: person !== undefined };
  const valid = Array.isArray(on) && on.every((each) => typeof each?.repo === "string" && /^[\w.-]+\/[\w.-]+$/.test(each.repo) && (each.ref === undefined || Number.isSafeInteger(each.ref)));
  return valid ? { on: on as On[], lent: person !== undefined } : "unknown";
}

export async function lendForStart(env: Env, about: { scope: Scope; sessionKey: string; by: string | null; options: Record<string, unknown>; continueFrom: string | null; earlier?: Handed; actor?: Actor; call?: string; look?: true }): Promise<Prepared> {
  // Every number a trusted look found for the work's repositories is given back with what is prepared, whatever it is
  // (RFC #257 §24.4): the Brain pins them with the request, in one place, before the work is written down.
  const numbers: Record<string, number> = {};
  const prepared = await lendFor(env, about, numbers);
  // (A reminder's work refused for a definite difference of a repository, found on the way (another link, a name
  // meaning another repository): paused and asked about, as a read is. Not known just now: a skip, as ever.)
  if (prepared.kind === "refused" && about.actor?.delegated && !prepared.paused && prepared.repo && (prepared.reason === MOVED || prepared.reason === NO_LONGER)) {
    return { ...prepared, paused: { repo: prepared.repo, why: prepared.reason === MOVED ? "name moved" : "chat link gone" } };
  }
  if (prepared.kind === "refused" || about.look) return prepared;
  const before = earlierOf(about.earlier);
  const onEarlier = typeof before === "object" ? before.on.map((each) => each.repo) : [];
  // One table of what was found, for every repository the work touches: the first trusted number each was given is
  // kept; one with none yet is asked of GitHub as a stranger once. A name the request pinned has to be found, and the same.
  const touched = [...new Set([...reposOf(about.options), ...onEarlier].map((each) => each.toLowerCase()))];
  for (const repo of touched) {
    if (numbers[repo] !== undefined) continue;
    const number = await publicNumber(repo);
    if (number !== "unknown") numbers[repo] = number;
  }
  // (A reminder's: a repository carried on that only its link, or the setter's own, can tell the number of, found that
  // way, by the identity its item was granted with, before anything is compared. A definite change (another link, none,
  // not the organisation's): paused and asked about; not known just now: later.)
  if (about.actor?.delegated) {
    for (const repo of touched) {
      if (numbers[repo] !== undefined) continue;
      const item = about.actor.delegated.grants?.find((each) => each.repo === repo);
      if (item?.basis.kind === "chat-bound") {
        const link = await linkedNow(env, scopeName(about.scope), repo).catch(() => "unknown" as const);
        if (link === "unknown") return refused(LATER);
        if (typeof link !== "object" || link.under !== item.basis.under || link.repo_id === undefined) return { kind: "refused", reason: NO_LONGER, repo, paused: { repo, why: typeof link === "object" ? "chat link changed" : "chat link gone" } };
        numbers[repo] = link.repo_id;
      } else if (item?.basis.kind === "personal") {
        const repository = await repositoryOf(env, about.scope.tenant, repo, "read").catch(() => "unknown" as const);
        if (repository === "unknown") return refused(LATER);
        if (repository === "not_connected") return { kind: "refused", reason: UNREADABLE, repo, paused: { repo, why: "not the organisation's" } };
        numbers[repo] = repository.id;
      }
    }
  }
  for (const repo of touched) {
    const pinned = about.actor?.pins?.[repo];
    if (pinned === undefined) continue;
    if (numbers[repo] === undefined) return refused(LATER);
    if (numbers[repo] !== pinned) return about.actor?.delegated ? { kind: "refused", reason: MOVED, repo, paused: { repo, why: "name moved" } } : refused(MOVED, repo);
  }
  // Handed over by what a timer was given to do (RFC #257 §24.5): every repository the work touches one of its items,
  // standing, by the same number, and lent or read in that item's own way and no other.
  if (about.actor?.delegated) {
    const why = reminderLendRefusal(about.actor.delegated.grants, touched, prepared, numbers, onEarlier.map((each) => each.toLowerCase()));
    if (why) return typeof why === "string" ? refused(why) : { kind: "refused", reason: why.why, paused: why.paused };
    // The one plan: every repository it touches, named or carried on from earlier work, by its item as granted, each
    // proved above to be read in that item's own way by the same number. Kept with the work as it is written.
    const plan = touched.map((repo) => about.actor!.delegated!.grants!.find((each) => each.repo === repo)!);
    if (prepared.kind === "ordinary" || prepared.kind === "bound" || prepared.kind === "waiting") return { ...prepared, ...(Object.keys(numbers).length > 0 ? { pins: { ...(prepared as { pins?: Record<string, number> }).pins, ...numbers } } : {}), reminderPlan: plan } as Prepared;
  }
  return Object.keys(numbers).length > 0 && (prepared.kind === "ordinary" || prepared.kind === "bound" || prepared.kind === "waiting") ? { ...prepared, pins: { ...(prepared as { pins?: Record<string, number> }).pins, ...numbers } } : prepared;
}

/** Why work handed over by a reminder may not start as prepared (see lendForStart), or nothing where it may. */
function reminderLendRefusal(grants: ReminderGrant[] | undefined, touched: string[], prepared: Prepared, numbers: Record<string, number>, inherited: string[]): string | { why: string; paused: { repo: string; why: string } } | undefined {
  const nothing = "nothing was started";
  if (grants === undefined) return `this reminder was set before what it reads was kept repository by repository, so no work is started from it; whoever set it is asked to confirm it when it next reads; ${nothing}`;
  for (const repo of touched) {
    const item = grants.find((each) => each.repo === repo);
    if (!item) return `this reminder was not set to read ${repo}; ${nothing}`;
    if (item.paused || item.withdrawn) return `this reminder is not reading ${repo} for now (it waits to be confirmed again by whoever set it); ${nothing}`;
    if (numbers[repo] === undefined) return LATER;
    if (numbers[repo] !== item.repo_id) return { why: MOVED, paused: { repo, why: "name moved" } };
  }
  // Each repository as the work is to be run on it, against the one identity its item was granted with: the very
  // source of the plan (anyone; the chat's link of that version; whoever set it, by the same account). One carried on
  // from earlier work under no lend of this one's is run as that work left it, and the worker compares it there.
  const items = new Map(grants.map((each) => [each.repo, each]));
  const record = prepared.kind === "bound" ? (prepared.record as { kind?: string; repo?: string; under?: string; account?: number; others?: { repo: string }[] }) : undefined;
  const lentPersonal = record && record.kind !== "github-chat" ? [String(record.repo), ...(record.others ?? []).map((each) => each.repo)].map((each) => each.toLowerCase()) : [];
  const actual = (repo: string): { kind: "anonymous" | "chat-bound" | "personal"; under?: string; account?: number } | undefined => {
    if (prepared.kind === "waiting") return undefined;
    if (record?.kind === "github-chat") return repo === String(record.repo).toLowerCase() ? { kind: "chat-bound", under: record.under } : { kind: "anonymous" };
    if (record) return lentPersonal.includes(repo) ? { kind: "personal", account: record.account } : { kind: "anonymous" };
    return inherited.includes(repo) ? undefined : { kind: "anonymous" };
  };
  for (const repo of touched) {
    const item = items.get(repo)!;
    const now = actual(repo);
    if (!now) continue;
    const same = now.kind === item.basis.kind && (item.basis.kind !== "chat-bound" || now.under === item.basis.under) && (item.basis.kind !== "personal" || now.account === item.basis.account);
    if (!same) return { why: `${repo} would be read another way than this reminder was set to read it; ${nothing}`, paused: { repo, why: "would be read another way" } };
  }
  return undefined;
}

async function lendFor(env: Env, about: Parameters<typeof lendForStart>[1], numbers: Record<string, number>): Promise<Prepared> {
  const { scope } = about;
  const repos = reposOf(about.options);
  if (!repos.every((each) => /^[\w.-]+\/[\w.-]+$/.test(each))) return ORDINARY;
  if (about.continueFrom !== null) return continuing(env, { ...about, numbers }, repos);
  // (What is to be changed is among what the work is on.)
  const changes = Array.isArray(about.options.publish) ? about.options.publish.map(nameOf) : [];
  if (changes.some((each) => !repos.includes(each))) return refused(`publish names only repositories the work is on; nothing was started`);
  if (repos.length === 0) return ORDINARY;
  // (A reminder's item bound to be read as anyone is read so, link or none: never under the link instead.)
  const anyonesItem = about.actor?.delegated?.grants?.find((each) => each.repo === repos[0]?.toLowerCase())?.basis.kind === "anonymous";
  if (scope.kind === "chat" && repos.length === 1 && !anyonesItem) {
    // Set up for it: worked on under that, as ever. Set up on something that no longer stands: said so (not lent another
    // right in its place). Not known just now: it waits. Not set up for it: the person's own, below; or, where they asked
    // for the chat to be set up for it lastingly, the way to that.
    const name = scopeName(scope);
    const stands = await linkedNow(env, name, repos[0]);
    // (The request's pinned number for the name, also where the chat's link is what the work goes by: RFC #257 §24.4.)
    if (typeof stands === "object" && stands.repo_id !== undefined && numbers[repos[0]!.toLowerCase()] === undefined) numbers[repos[0]!.toLowerCase()] = stands.repo_id;
    const pinned = about.actor?.pins?.[repos[0]!.toLowerCase()];
    if (typeof stands === "object" && pinned !== undefined && stands.repo_id !== undefined && stands.repo_id !== pinned) return refused(MOVED, repos[0]);
    if (typeof stands === "object") return { kind: "bound", record: { v: 1, kind: "github-chat", scope: name, repo: repos[0], under: stands.under } satisfies ChatLend as unknown as Record<string, unknown>, shared: true };
    if (stands === "no") return refused(NO_LONGER, repos[0]);
    if (stands === "unknown") return { kind: "waiting", shared: true, waiting: { on: "link", subject: linkSubject(repos[0]), condition: `github|link|${repos[0]}`, generation: 0, until: Date.now() + 60 * 60_000 } };
    if (about.options.link_chat === true) return linkForStart(env, { ...about, repo: repos[0] });
  }
  return personForStart(env, { ...about, numbers }, repos);
}

/**
 * Work going on from earlier work: on every repository that had, and those newly asked for. Where the earlier work read
 * with the asker's own authorisation, or one newly asked for needs it, it is prepared as new work lent theirs over all of
 * them (the worker then starts it anew, with nothing of what was left: see the sandbox worker), and the model is told so.
 * Otherwise as ever: what it goes on from is the worker's to look at.
 */
async function continuing(env: Env, about: Parameters<typeof lendForStart>[1] & { numbers?: Record<string, number> }, asked: string[]): Promise<Prepared> {
  // What the earlier work is on, as the Brain kept it with that work as it was handed over (with what that inherited in
  // turn): the same whether it has ended, is under way or waits its turn (work from before that was kept counts as on
  // nothing, and its own repositories are then read as anyone would). Whether it read with the asker's: by what it was bound to.
  const found = earlierOf(about.earlier);
  if (found === "unknown") return refused("what that earlier piece of work was given cannot be told here (it was handed over before that was kept, under something not known now); nothing was started. Hand it over anew as something new, with its repositories, and put what it needs to know in the brief");
  const { on: kept, lent } = found;
  const earlier = kept.map((each) => each.repo);
  const union = [...new Set([...earlier, ...asked])];
  const added = union.filter((each) => !earlier.includes(each));
  // (Anything to be changed is written with the asker's own authorisation: prepared as such.)
  const changes = Array.isArray(about.options.publish) ? about.options.publish.map(nameOf) : [];
  if (changes.some((each) => !union.includes(each))) return refused(`publish names only repositories the work is on, the earlier work's among them; nothing was started`);
  if (!lent && changes.length === 0 && (added.length === 0 || (await Promise.all(added.map(anyoneReads))).every((each) => each === true))) return ORDINARY;
  // Read with the asker's own authorisation from here on: only for repositories their own words name (what they said, the
  // message they replied to, their words of the last day), or that were lent theirs on such a message of theirs before
  // (kept with the earlier work). That earlier work of theirs was on one does not by itself say they meant it to be read
  // so: it may have been read under a chat's link, or as anyone would. (Those anyone may read need no naming.)
  const prepared = await personForStart(env, about, union, kept.filter((each) => each.ref !== undefined));
  if (prepared.kind === "bound") return { ...prepared, note: FRESH };
  // Every one anyone may read after all, of work that read with the asker's: started anew as anyone would read them.
  return prepared.kind === "ordinary" && lent ? { kind: "ordinary", note: FRESH_PUBLIC } : prepared;
}

const FRESH =
  "This is started as new work, not from what the earlier piece left: it reads with the asker's own GitHub authorisation, and work that does keeps no files. It is on every repository the earlier piece was on, and those newly asked for. Say so to them if it matters, and put in the brief what it needs to know from before.";
const FRESH_PUBLIC =
  "This is started as new work in an empty sandbox, not from what the earlier piece left: that piece read with the asker's own GitHub authorisation, and work that does keeps no files. Every repository is one anyone may read now, so it reads them as anyone would. Put in the brief what it needs to know from before."

/** The same, for the person's own authorisation: in their own conversation, or a group chat of the organisation's own. */
async function personForStart(env: Env, about: { scope: Scope; sessionKey: string; by: string | null; options?: Record<string, unknown>; actor?: Actor; call?: string; look?: true; numbers?: Record<string, number> }, repos: string[], inherited?: On[]): Promise<Prepared> {
  // (Going on from earlier work: `inherited`, which repositories were lent the asker's on a message of theirs, by its reference.)
  const namedOnlyWhereLent = inherited !== undefined;
  const { scope, actor } = about;
  const group = scope.kind === "chat";
  if ((scope.kind !== "user" && !group) || !actor) return ORDINARY;
  // The one who asked, by what the host established, not by where it looks to be.
  if (about.by === null || about.by !== actor.person || (!group && (actor.shared || scope.id !== actor.person))) return ORDINARY;
  // (Verified through the chat connector the grants are kept for: the same names in another connector's origin are other people.)
  if (actor.connector !== "feishu" || !setUp(env) || !actor.origin.app_id || !actor.origin.tenant_key) return ORDINARY;
  // (Alone: the private conversation of that very origin, whole, not merely one that is private.)
  if (!group && about.sessionKey !== privateSessionKey(actor.connector, { app_id: actor.origin.app_id, tenant_key: actor.origin.tenant_key })) return ORDINARY;
  const app = await registry(env).feishuApp(actor.origin.app_id);
  if (!app || app.tenant !== scope.tenant) return ORDINARY;
  // Which repositories are the person's to say: each named whole in their own words.
  // (Written out in what they said, or in the message they replied to; or, not written out, taken as theirs as decided
  // where they asked (RFC #236). Their earlier words are not read for repositories here.)
  const said = [...actor.said, ...(actor.pointed ?? [])];
  // (Going on from earlier work: a repository is named also by the message of theirs it was lent theirs on before. Whether
  // their authorisation may read it is not settled by that: it is asked of GitHub as them, now and at every use.)
  // (By what a timer was given to do in their name: what they named in setting it, and that alone; ref 0 stands for it.)
  // (Not written out: which repository is meant is the model's to resolve (RFC #257 §24.2 item 2), to read, and everything
  // else is checked below: GitHub's number for the name, the organisation's installation, their own authorisation able
  // to read it, a chat of the organisation's own. The work rests on the request itself, by its id (see Tasks.dispatch):
  // the reference here is only what is shown. One to be written to (publish) is not taken so: that stays theirs to
  // write out, as before (I4).)
  const named: ({ ref: number } | undefined)[] = actor.delegated ? repos.map((repo) => (actor.delegated!.names.includes(repo) ? { ref: 0 } : undefined)) : repos.map((repo) => said.find((each) => reposIn(each.text).includes(repo)) ?? (changesOf(about.options).includes(repo) ? undefined : actor.anchors?.find((each) => each.repo === repo)) ?? inherited?.find((one): one is { repo: string; ref: number } => one.repo === repo && one.ref !== undefined) ?? (said[0] && !changesOf(about.options).includes(repo) ? { ref: said[0].ref } : undefined));
  // (Work on several repositories in a chat is lent nothing but the person's, for repositories they named: one not named
  // by them is not started on there, rather than read under the chat's link or as no one in particular.)
  // (Going on from earlier work, what has to be named is what is lent, and only that: looked at below, once that is known.)
  if (!namedOnlyWhereLent && named.some((each) => each === undefined)) return ORDINARY;
  // (In a chat, each repository by how the chat stands to it (RFC #257 §24.3, condition 1): the person's own only where
  // the chat is surely not set up for it. One it is set up for is read under that set-up alone, and work lends one
  // identity, so work on it with others is not started here (to be handed over apart); one whose set-up no longer
  // stands is said so; one that cannot be told just now is not started either. Never another identity in its place.)
  // (Going on from earlier work, one repository too: that is not looked at by the chat's set-up before this.)
  if (group && (repos.length > 1 || namedOnlyWhereLent) && !actor.delegated) {
    for (const repo of repos) {
      const stands = await linkedNow(env, scopeName(scope), repo).catch(() => "unknown" as const);
      if (typeof stands === "object") return refused(repos.length > 1 ? UNDER_LINK : CONTINUE_UNDER_LINK, repo);
      if (stands === "no") return refused(NO_LONGER, repo);
      if (stands === "unknown") return refused(LATER);
    }
  }
  // First, for every one alike, what a stranger could find out: one anyone may read needs nothing, wherever it is asked.
  // (One the person asked to have changed is written with their own authorisation, whoever may read it: never "open".)
  const changes = Array.isArray(about.options?.publish) ? about.options.publish.map(nameOf) : [];
  const open = await Promise.all(repos.map((repo) => (changes.includes(repo) ? (false as const) : anyoneReads(repo))));
  if (open.every((each) => each === true)) {
    // (Anyone may read them all: still, a name the request pinned has to mean the same repository, by its number now.)
    // (Each one's number, as a stranger finds it, into the one table of what was found: the first trusted number is kept.)
    for (const repo of repos) {
      if (!about.numbers || about.numbers[repo.toLowerCase()] !== undefined) continue;
      const number = await publicNumber(repo);
      if (number !== "unknown") about.numbers[repo.toLowerCase()] = number;
    }
    return ORDINARY;
  }
  // Then, where a person's own authorisation would be needed: in a group, only one of the organisation's own, as the chat
  // service has it now; asked before anything of the organisation's own repositories is.
  if (group) {
    let internal = false;
    try {
      internal = chatIs(await chatFactsFor(env, app.app_id, scope.id), actor.origin.tenant_key) === "internal";
    } catch {
      internal = false;
    }
    if (!internal) return refused(NOT_HERE_PERSON);
    // And they still in it, as the chat service says now: before their authorisation is asked for or looked at.
    const there = await personInChat(env, app.app_id, scope.id, actor.person).catch(() => "unknown" as const);
    if (there === "unknown") return refused(LATER);
    if (!there) return refused(NOT_IN_CHAT);
  }
  // Each one a stranger could not read: whether it is one of this tenant's, by the tenant's own credential (one that only
  // reads): that the person can reach a repository does not make it this tenant's.
  const looked = await Promise.all(
    repos.map(async (repo, at) => {
      if (open[at] === true) return "open" as const;
      const repository = await repositoryOf(env, scope.tenant, repo, "read");
      if (repository === "unknown") return "later" as const;
      if (repository !== "not_connected" && about.numbers && about.numbers[repo.toLowerCase()] === undefined) about.numbers[repo.toLowerCase()] = repository.id;
      if (repository !== "not_connected" && !repository.private && !changes.includes(repo)) return "open" as const;
      // (Where even a stranger's look could not be made, that is what is said of one that cannot be read: someone who can
      // read it is not held up by that.)
      // (The name pinned to its number for this request, also as work is handed over: RFC #257 §2.2.)
      const pinned = about.actor?.pins?.[repo.toLowerCase()];
      if (repository !== "not_connected" && pinned !== undefined && pinned !== repository.id) return { moved: repo } as const;
      return repository !== "not_connected" && repository.installation ? { repo, id: repository.id, installation: repository.installation, unsure: open[at] === "unknown" } : open[at] === "unknown" ? ("unsure" as const) : ("unreadable" as const);
    }),
  );
  if (looked.includes("later")) return refused(LATER);
  const movedOne = looked.find((each): each is { moved: string } => typeof each === "object" && each !== null && "moved" in each);
  if (movedOne) return refused(MOVED, movedOne.moved);
  const unsure = looked.some((each) => each === "unsure" || (typeof each === "object" && each.unsure));
  // (Every one anyone may read after all: as ever.)
  if (looked.every((each) => each === "open")) return ORDINARY;
  // Every one that would be lent the person's authorisation is one their own words name: a message of theirs, by its
  // reference, is what it is lent on (going on from earlier work, said which, so that they can be asked for just those).
  const unnamed = repos.filter((_repo, at) => typeof looked[at] === "object" && named[at] === undefined);
  if (unnamed.length > 0) return refused(`to go on from that earlier piece of work it has to read ${unnamed.join(", ")} with the asker's own GitHub authorisation, and they have not named ${unnamed.length > 1 ? "these" : "it"} themselves here; nothing was started. Ask them to say ${unnamed.length > 1 ? "each one" : "it"} (as owner/name or by its address), then hand it over again`);
  // Then how the person's own authorisation stands, which has nothing to do with which repositories they named.
  const name = await grantName({ tenant: scope.tenant, chat_app_id: app.app_id, tenant_key: actor.origin.tenant_key, open_id: actor.person });
  const grant = env.GITHUB_GRANTS.getByName(name);
  let authorised: boolean | "later";
  let generation = 0;
  try {
    ({ authorised, generation } = await grant.standing());
  } catch {
    authorised = "later";
  }
  if (authorised === "later") return refused(LATER);
  // They have given no authorisation that stands: they are asked for one (in a group, shown to them alone), whichever
  // repositories they named, and the work waits for it. Once they have given it, it is looked at again from the start.
  const redirect = redirectUri(env);
  // (Nobody is asked to authorise from a timer: the work waits for nobody, and it is said that their authorisation lapsed.)
  // (Said as what it waits on, with nothing asked for: the reminder's run says, once, in fixed words, that it lapsed.)
  if (authorised === false && actor.delegated) return { kind: "waiting", waiting: { on: "authorisation", subject: name, condition: `github|lapsed|${name}`, generation, until: Date.now() + 60_000 } };
  if (authorised === false && redirect && about.call) {
    // (Only looking: what it would wait on, with nothing asked for or kept.)
    if (about.look) return { kind: "waiting", waiting: { on: "authorisation", subject: name, condition: "", generation, until: 0 } };
    const what = actor.said.map((each) => each.text.trim()).filter(Boolean).join(" ") || repos.join(", ");
    let invitation: Awaited<ReturnType<typeof grant.invite>> | undefined;
    try {
      invitation = await grant.invite({ tenant: scope.tenant, chat_app_id: app.app_id, tenant_key: actor.origin.tenant_key, open_id: actor.person }, redirect, generation, { brain: scopeName(scope), call: about.call, text: what, where: group ? "chat" : "private", action: `用 git 读取仓库 ${repos.join("、")}` });
    } catch {
      invitation = undefined;
    }
    if (invitation === undefined || invitation === "superseded" || invitation === "full") return refused(LATER);
    return { kind: "waiting", waiting: { on: "authorisation", subject: name, condition: `github|auth|${name}|${invitation.nonce}`, generation: invitation.generation, until: invitation.expires_at, interaction: `github.${name}.${invitation.nonce}`, privately: true as const }, pins: foundPins(looked, repos) };
  }
  // Last, whether they can read each one that is the tenant's and not public. Anything short of "yes" for any is said as
  // for every other name that cannot be read.
  const lent: (Lent & { ref: number })[] = [];
  let as: { account: number; generation: number; mark: string } | undefined;
  for (const [at, each] of looked.entries()) {
    if (each === "open") continue;
    if (typeof each !== "object" || "moved" in each || !authorised) return refused(unsure ? LATER : UNREADABLE);
    const sees = await grant.sees(each.repo, each.id).catch(() => "unreachable" as const);
    // (By what a timer was given to do: a lapse found only now, as GitHub refused the authorisation itself. See above.)
    if (sees === "unauthorised" && actor.delegated && (await grant.standing().catch(() => undefined))?.authorised === false) return { kind: "waiting", waiting: { on: "authorisation", subject: name, condition: `github|lapsed|${name}`, generation, until: Date.now() + 60_000 } };
    if (typeof sees !== "object" || (as && (sees.account !== as.account || sees.mark !== as.mark || sees.generation !== as.generation))) return refused(unsure ? LATER : UNREADABLE);
    as = sees;
    lent.push({ repo: each.repo, repo_id: each.id, installation: each.installation, ref: named[at]!.ref });
  }
  if (!as || lent.length === 0) return ORDINARY;
  const [first, ...others] = lent;
  const record: PersonLend = {
    v: group || others.length > 0 ? 2 : 1,
    kind: "github-person",
    grant: name,
    tenant: scope.tenant,
    person: actor.person,
    connector: actor.connector,
    origin: { app_id: app.app_id, tenant_key: actor.origin.tenant_key },
    session: about.sessionKey,
    ref: first.ref,
    repo: first.repo,
    repo_id: first.repo_id,
    installation: first.installation,
    account: as.account,
    generation: as.generation,
    mark: as.mark,
    ...(group || others.length > 0 ? { brain: scopeName(scope) } : {}),
    ...(group ? { chat: scope.id } : {}),
    ...(others.length > 0 ? { others } : {}),
    ...(actor.delegated ? { v: 2 as const, brain: scopeName(scope), delegation: { timer: actor.delegated.timer, made: actor.delegated.made } } : {}),
  };
  return { kind: "bound", record: record as unknown as Record<string, unknown> };
}

const UNDER_LINK =
  "this chat is set up for one of those repositories, and work on it here is done under that set-up alone, not with anyone's own GitHub authorisation alongside others; nothing was started. Hand over the work on that repository by itself, and the others apart from it";
const CONTINUE_UNDER_LINK =
  "this chat is set up for that repository, and work on it here is done under that set-up alone, not with anyone's own GitHub authorisation as the earlier piece was; nothing was started. Hand it over as new work (not going on from the earlier piece), and it is done under the set-up";
const NOT_IN_CHAT = "the person who asked is no longer in this chat, so nothing is done here with their own GitHub authorisation; nothing was started";
const NOT_HERE_PERSON =
  "that repository cannot be read from here: it is not one anyone may read, and a person's own GitHub authorisation is lent to work only in their own chat with the agent or in a group chat of the organisation's own, with nobody from outside in it, and this chat is not known to be one just now (if it is, asking again in a little while may do); nothing was started";

const NOT_HERE =
  "that repository cannot be read from here, and this chat cannot be set up for it by asking here; nothing was started. It is not one anyone may read. Setting a chat up for a repository is for a group chat of the organisation's own, with nobody from outside in it: this is not known to be one just now (if it is, asking again in a little while may do)";
const FULL = "this chat is already set up for as many repositories as a chat can be; nothing was started. One of them has to be taken away first (the person can ask for that here)";
const BUSY = "this chat has as many requests to be set up for a repository waiting to be confirmed as it can have at a time; nothing was started. One of those has to be confirmed, or run out (each is good for a day), before another is asked for";
const NO_LONGER =
  "this chat was set up for that repository, and what that was set up on no longer stands (someone from outside the organisation is in the chat now, or the name has come to mean another repository, or the repository is no longer one this organisation has connected); nothing was started. If it should be set up again, the person can ask here for it to be taken away and then ask for the work again; where taking it away cannot be done here, it is the operator's to do";

/** What a piece of work in a chat was allowed under: which link of the chat's, to which repository, as it was when the work was handed over. Kept with the work. */
export interface ChatLend {
  v: 1;
  kind: "github-chat";
  /** The chat's scope, by name. */
  scope: string;
  repo: string;
  /** The right, as lentUnder says it: "link:" and the link's own name. */
  under: string;
}

export function readChatLend(value: unknown): ChatLend | undefined {
  const lend = value as Partial<ChatLend> | null;
  if (typeof lend !== "object" || lend === null || lend.v !== 1 || lend.kind !== "github-chat") return undefined;
  return [lend.scope, lend.repo, lend.under].every((each) => typeof each === "string" && each !== "") && lend.under!.startsWith("link:") ? (lend as ChatLend) : undefined;
}

/** Whether what such a record was kept under stands now. Throws where that cannot be found out. */
export function chatLendHolds(env: Env, lend: ChatLend): Promise<"holds" | "gone"> {
  return standsUnder(env, lend.scope, lend.repo, lend.under);
}

/** The condition what such work came to may be said under, as this connector answers for it. */
export const chatLendCondition = (lend: ChatLend) => `github|under|${lend.repo}|${lend.under}`;

/**
 * The same look, in a chat several people share. Someone there named a repository. Where the chat
 * is set up for it, the work is bound to that very link, from this moment: lent under it and no
 * other, and what it comes to is said only while it stands. Where the chat is not, and not anyone
 * may read the repository, the chat is given an address at which whoever administers it can
 * confirm that the chat may work on it (see github-link.ts), and the work waits for that. Said the
 * same of every such name, whether or not there is a repository of it, or it is the tenant's: the
 * address tells nobody anything until GitHub has said they administer it. Only in a chat that is
 * the organisation's own right now; anywhere else nothing is offered.
 */
async function linkForStart(env: Env, about: { scope: Scope; sessionKey: string; repo: string; actor?: Actor; call?: string; look?: true }): Promise<Prepared> {
  const { scope, actor, repo } = about;
  const name = scopeName(scope);
  const bound = (under: string): Prepared => ({ kind: "bound", record: { v: 1, kind: "github-chat", scope: name, repo, under } satisfies ChatLend as unknown as Record<string, unknown>, shared: true });
  // (What such work says is read only under the link. What the person named to follow it, as they asked for it, may still
  // be done by the run that brings its result: see Runner.mayUse.)
  // How the chat stands to it now, asked afresh. Set up for it: bound to that. Set up for it on
  // something that no longer stands: said, with what can be done. Not known just now: later.
  const stands = await linkedNow(env, name, repo);
  if (typeof stands === "object") return bound(stands.under);
  if (stands === "no") return refused(NO_LONGER);
  // Not known just now (the chat service, or GitHub, gave no answer): it waits, with nothing for anyone to do, and is
  // looked at again by itself. Not turned away: someone who asked, or who just confirmed, need not ask again.
  const later = (): Prepared => ({ kind: "waiting", shared: true, waiting: { on: "link", subject: linkSubject(repo), condition: `github|link|${repo}`, generation: 0, until: Date.now() + 60 * 60_000 } });
  if (stands === "unknown") return later();
  if (!actor || actor.connector !== "feishu" || !setUp(env) || !actor.origin.app_id || !actor.origin.tenant_key || !about.call) return ORDINARY;
  const app = await registry(env).feishuApp(actor.origin.app_id);
  if (!app || app.tenant !== scope.tenant) return ORDINARY;
  // Which repository is for someone there to say: named whole in their own words.
  // (Written out by them: a repository taken as theirs only to read links no chat (RFC #236, I4).)
  if (![...actor.said, ...(actor.pointed ?? [])].some((each) => reposIn(each.text).includes(repo))) return ORDINARY;
  // One anyone may read needs no setting up.
  const open = await anyoneReads(repo);
  if (open === true) return ORDINARY;
  if (open === "unknown") return refused(LATER);
  // The chat, as the chat service has it now: the organisation's own, and by what name.
  const named: { name?: string } = {};
  let internal = false;
  try {
    internal = chatIs(await chatFactsFor(env, app.app_id, scope.id, named), actor.origin.tenant_key) === "internal";
  } catch {
    internal = false;
  }
  if (!internal || !named.name?.trim()) return refused(NOT_HERE);
  // Which repository the name means now, by GitHub's number, where it is already one of the tenant's: kept with the
  // invitation, so that what is confirmed later is that one and not another that has come to bear the name.
  // (Asked as it is asked again when someone confirms: see `judged`.)
  // (Only looking: what it would wait on, with nothing asked for or kept.)
  if (about.look) return { kind: "waiting", waiting: { on: "link", subject: linkSubject(repo), condition: "", generation: 0, until: 0 } };
  const fixed = await repositoryOf(env, scope.tenant, repo, env.GITHUB_APP_ID || env.GITHUB_APP_PRIVATE_KEY ? "read" : "write").catch(() => "unknown" as const);
  const invited = await registry(env)
    .inviteChatLink(linkName(), "link", scope.tenant, scope.id, repo, { app_id: app.app_id, tenant_key: actor.origin.tenant_key, chat_name: named.name, session_key: about.sessionKey, ...(typeof fixed === "object" ? { repo_id: fixed.id } : {}) })
    .catch(() => undefined);
  if (invited === undefined || invited === "not_linked") return refused(LATER);
  if (invited === "busy") return refused(BUSY);
  if (invited === "full") return refused(FULL);
  // Set up for it in this very moment, by someone else's asking: looked at again, as above.
  if (invited === "linked") {
    const now = await linkedNow(env, name, repo);
    return typeof now === "object" ? bound(now.under) : now === "no" ? refused(NO_LONGER) : later();
  }
  return { kind: "waiting", shared: true, waiting: { on: "link", subject: linkSubject(repo), condition: `github|link|${repo}`, generation: 0, until: invited.until, interaction: `github.link.${invited.id}` } };
}

/**
 * Whether what a request waits on holds, that waits for its chat to be linked to a repository (the
 * chat is, and what the link was made on stands) or for that link to be taken away (there is
 * none): not yet while an invitation for it is open; never once there is none, or once the chat is
 * linked on something that stands no longer. Throws where it cannot be found out just now, which
 * is to be asked again and is not a no.
 */
export async function linkHolds(env: Env, scope: Scope, kind: "link" | "unlink", repo: string): Promise<{ state: "holds"; since: number } | { state: "not_yet" } | { state: "gone" }> {
  if (scope.kind !== "chat" || !/^[\w.-]+\/[\w.-]+$/.test(repo)) return { state: "gone" };
  if (kind === "unlink") {
    if (!(await registry(env).chatRepos(scope.tenant, scope.id)).some((each) => each.repo === repo)) return { state: "holds", since: 0 };
  } else {
    const stands = await linkedNow(env, scopeName(scope), repo);
    if (typeof stands === "object") return { state: "holds", since: stands.since };
    if (stands === "unknown") throw new Error("whether this chat may work on that repository could not be found out just now");
    if (stands === "no") return { state: "gone" };
  }
  return (await registry(env).chatLinkInvited(scope.tenant, scope.id, repo, kind)) ? { state: "not_yet" } : { state: "gone" };
}

/** Whether what was said under a link may still be said: the condition a message is tied to that was written from such work's end. Throws where that cannot be found out. */
export async function underHolds(env: Env, scope: Scope, repo: string, under: string): Promise<{ state: "holds"; since: number } | { state: "gone" }> {
  return (await standsUnder(env, scopeName(scope), repo, under)) === "holds" ? { state: "holds", since: 0 } : { state: "gone" };
}

/**
 * Asked for in a chat, outright, by someone there: that the chat be no longer set up for a
 * repository. As setting it up, that is for whoever administers the repository to confirm: the
 * chat is given the address. Once it is done the chat is told by whoever keeps the links.
 */
export const githubUnlinkChat: ConnectorTool = {
  name: "github_unlink_chat",
  description:
    "For a group chat that is set up for a GitHub repository (so that work started here can read it): starts taking that away, when someone here asks for exactly that, naming the repository. The chat is shown a link at which whoever administers the repository confirms; nothing is taken away before they have.",
  effect: "act",
  optional: true,
  shared: true,
  parameters: { repository: { type: "string", description: "owner/name of the repository the person means (from what they wrote, a message they replied to, or what you found)" } },
  run: async (context, args) => {
    const { env, scope, origin } = context;
    const repo = String(args.repository ?? "").replace(/^https:\/\/github\.com\//i, "").replace(/(\.git|\/)+$/i, "").toLowerCase();
    const app = await registry(env).feishuApp(origin.app_id ?? "");
    if (scope.kind !== "chat" || !app || app.tenant !== scope.tenant || !origin.tenant_key || !setUp(env)) return { error: "this is for a group chat that is set up for a repository; nothing was done" };
    // (Which repository is meant is the model's to resolve (RFC #257 §24.2 item 2): only its form is looked at here.)
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return { error: "name the repository as owner/name; nothing was done" };
    const link = (await registry(env).chatRepos(scope.tenant, scope.id)).find((each) => each.repo === repo);
    // Done (this very call made again once it was confirmed, or it never was set up): said, and nothing more.
    if (!link) return { ok: true, note: `This chat is not set up for ${repo} (any more). If it was just taken away, the chat has been told so already: say nothing more about it.` };
    // (Only a link GitHub bore out as it was made: one whose repository number was worked out later is the operator's still.)
    if (link.repo_id === null || link.repo_id_source !== "verified") return { error: `this chat was set up for ${repo} by the operator of this deployment, and it is the operator's to take away: it cannot be done by asking here. Nothing was done` };
    const named: { name?: string } = {};
    const internal = await chatFactsFor(env, app.app_id, scope.id, named).then((facts) => chatIs(facts, origin.tenant_key) === "internal", () => false);
    if (!internal || !named.name?.trim()) return { error: "this can only be asked for in a group chat of the organisation's own, and that could not be shown just now; nothing was done. Asking again in a little while may do" };
    const invited = await registry(env)
      .inviteChatLink(linkName(), "unlink", scope.tenant, scope.id, repo, { app_id: app.app_id, tenant_key: origin.tenant_key, chat_name: named.name, ...(context.sessionKey ? { session_key: context.sessionKey } : {}) })
      .catch(() => undefined);
    if (invited === "busy") return { error: BUSY.replace("nothing was started", "nothing was done") };
    if (invited === undefined || typeof invited === "string") return { error: "that could not be started just now; nothing was done. Asking again in a little while may do" };
    return { waiting: { on: "unlink", subject: linkSubject(repo), condition: `github|unlink|${repo}`, generation: 0, until: invited.until, interaction: `github.link.${invited.id}`, request: { repository: repo } } };
  },
};

/** A record of this kind, as it was kept; nothing for anything else. */
export function readLend(value: unknown): PersonLend | undefined {
  const lend = value as Partial<PersonLend> | null;
  if (typeof lend !== "object" || lend === null || (lend.v !== 1 && lend.v !== 2) || lend.kind !== "github-person") return undefined;
  const text = (each: unknown) => typeof each === "string" && each !== "";
  const whole = (each: unknown) => Number.isSafeInteger(each);
  if (![lend.grant, lend.tenant, lend.person, lend.connector, lend.session, lend.repo, lend.installation, lend.mark, lend.origin?.app_id, lend.origin?.tenant_key].every(text)) return undefined;
  if (![lend.ref, lend.repo_id, lend.account, lend.generation].every(whole)) return undefined;
  if (lend.v === 2) {
    if (!text(lend.brain) || (lend.chat !== undefined && !text(lend.chat))) return undefined;
    if (lend.delegation !== undefined && (!text(lend.delegation?.timer) || !whole(lend.delegation?.made))) return undefined;
    if (lend.others !== undefined && (!Array.isArray(lend.others) || !lend.others.every((each) => text(each?.repo) && text(each?.installation) && whole(each?.repo_id) && whole(each?.ref)))) return undefined;
  } else if (lend.brain !== undefined || lend.chat !== undefined || lend.others !== undefined || lend.delegation !== undefined) return undefined;
  return lend as PersonLend;
}

/**
 * The person's token for one read by git, for the piece of work a record was kept with: while the
 * work is still theirs and on that repository; the installation it was lent under is still this
 * tenant's and still covers that repository, which is still the one the name meant; and their
 * authorisation is the one it was lent under. Asked each time; nothing where any of that fails,
 * or cannot be found out.
 */
export async function lentToken(env: Env, lend: PersonLend, task: { id: string; brain: string; repo: string; write?: true }): Promise<string | undefined> {
  // In the conversation it was lent in, and for one of the repositories it was lent for (each with its own token).
  if (task.brain !== (lend.brain ?? scopeName({ tenant: lend.tenant, kind: "user", id: lend.person }))) return undefined;
  const one = lentRepos(lend).find((each) => each.repo === task.repo);
  if (!one) return undefined;
  // In a group: still the organisation's own, and the person still in it, asked now.
  if (lend.chat !== undefined && (await stillThere(env, lend)) !== "yes") return undefined;
  // Lent by what a timer was given to do: only while that stands, as the conversation it was lent in says now.
  // (And, whatever it was lent by, what it goes by of repositories taken as the person's (RFC #236): asked the same way.)
  // (To write, asked of the platform afresh, nothing kept from an earlier asking: a write is not undone by a later look.)
  if ((await env.BRAIN.getByName(task.brain).delegationLive(task.id, lend.delegation, task.write === true).catch(() => false)) !== true) return undefined;
  // Every repository it was lent for, not only this one: what was lent stands for all of them or for none (as before
  // what the work comes to is said).
  // (To write: and that they may write to this one, as GitHub says now. Part of the same asking, not another.)
  if ((await reposStand(env, lend, lentRepos(lend), task.write ? task.repo : undefined)) !== "yes") return undefined;
  return env.GITHUB_GRANTS.getByName(lend.grant).lendToken({ generation: lend.generation, mark: lend.mark, account: lend.account, task: task.id, ...(lend.delegation !== undefined ? { delegated: true as const } : {}) });
}

/**
 * When a person's authorisation lent to a piece of work was last used for it, as the grant keeps it (a token taken), if
 * ever; and whether it stands as lapsed now. Asked when the work reports how it ended; throws where that cannot be asked
 * (the report then comes again). `forget`: the work has ended, and what was kept of its use is let go.
 */
export async function lendUse(env: Env, record: unknown, task: string, forget?: true): Promise<{ used?: number; lapsed: boolean } | undefined> {
  const lend = readLend(record);
  if (!lend) return undefined;
  const grant = env.GITHUB_GRANTS.getByName(lend.grant);
  if (forget) return void (await grant.took(task, true));
  const used = await grant.took(task);
  return { ...(used !== undefined ? { used } : {}), lapsed: (await grant.standing()).authorised === false };
}

/**
 * Whether each of the repositories something was lent for still stands as it did: its installation still the tenant's
 * and still covering it, the name still meaning that repository (by GitHub's number), and the person still able to see
 * it themselves, as the same account under the same giving of their authorisation. Asked of every one, each time: for a
 * token, and before what the work comes to is said. "unknown" where that cannot be found out just now.
 */
async function reposStand(env: Env, lend: { tenant: string; grant: string; account: number; generation: number; mark: string }, repos: Lent[], writes?: string): Promise<"yes" | "no" | "unknown"> {
  const grant = env.GITHUB_GRANTS.getByName(lend.grant);
  for (const one of repos) {
    if ((await registry(env).tenantForGithubInstallation(one.installation)) !== lend.tenant) return "no";
    const covered = await covers(env, one.installation, one.repo, one.repo_id);
    if (covered === "unknown") return "unknown";
    if (covered !== true) return "no";
    const sees = await grant.sees(one.repo, one.repo_id).catch(() => "unreachable" as const);
    if (sees === "later" || sees === "unreachable") return "unknown";
    if (typeof sees !== "object" || sees.account !== lend.account || sees.generation !== lend.generation || sees.mark !== lend.mark) return "no";
    if (one.repo === writes && !sees.push) return "no";
  }
  return "yes";
}

/** Whether the group chat something was lent in is still the organisation's own with the person in it, as far as can be told now. */
async function stillThere(env: Env, lend: PersonLend): Promise<"yes" | "no" | "unknown"> {
  if (lend.chat === undefined) return "yes";
  try {
    const is = chatIs(await chatFactsFor(env, lend.origin.app_id, lend.chat), lend.origin.tenant_key);
    if (is !== "internal") return is === "unknown" ? "unknown" : "no";
    const there = await personInChat(env, lend.origin.app_id, lend.chat, lend.person);
    return there === "unknown" ? "unknown" : there ? "yes" : "no";
  } catch {
    return "unknown";
  }
}

/**
 * The condition what work lent a person's authorisation in a group comes to may be said under (see Worker.guard): the
 * same giving of the authorisation, each repository still the organisation's and still the one, and the chat still the
 * organisation's own with the person in it. Nothing for work lent in their own conversation (said only to them).
 */
export function lentCondition(lend: PersonLend): string | undefined {
  if (lend.chat === undefined) return undefined;
  return `github|lent|${lend.grant}|${lend.generation}|${lend.account}|${lend.mark}|${lentRepos(lend).map((each) => `${each.repo}@${each.repo_id}@${each.installation}`).join(",")}`;
}

/** Whether such a condition holds, for the group chat it was set in. Throws where that cannot be found out just now. */
export async function lentHolds(env: Env, scope: Scope, condition: string): Promise<{ state: "holds"; since: number } | { state: "gone" }> {
  const found = /^github\|lent\|([0-9a-f]{64})\|(\d+)\|(\d+)\|([A-Za-z0-9_-]+)\|(.+)$/.exec(condition);
  if (!found || scope.kind !== "chat") return { state: "gone" };
  const [, name, generation, account, mark, list] = found;
  const repos = list.split(",").map((each) => /^([\w.-]+\/[\w.-]+)@(\d+)@([\w-]+)$/.exec(each));
  if (repos.some((each) => each === null)) return { state: "gone" };
  const grant = env.GITHUB_GRANTS.getByName(name);
  if (!(await grant.holds({ generation: Number(generation), mark, account: Number(account) }))) return { state: "gone" };
  const who = await grant.whose();
  // (Answered for the chat it was set in, of that very tenant.)
  if (!who || who.tenant !== scope.tenant) return { state: "gone" };
  const is = chatIs(await chatFactsFor(env, who.chat_app_id, scope.id), who.tenant_key);
  if (is === "unknown") throw new Error("whether this chat is still the organisation's own could not be found out just now");
  if (is !== "internal") return { state: "gone" };
  const there = await personInChat(env, who.chat_app_id, scope.id, who.open_id);
  if (there === "unknown") throw new Error("whether the person is still in this chat could not be found out just now");
  if (!there) return { state: "gone" };
  const stand = await reposStand(env, { tenant: scope.tenant, grant: name, account: Number(account), generation: Number(generation), mark }, repos.map((each) => ({ repo: each![1], repo_id: Number(each![2]), installation: each![3] })));
  if (stand === "unknown") throw new Error("whether those repositories are still the organisation's, and the asker's to see, could not be found out just now");
  if (stand === "no") return { state: "gone" };
  return { state: "holds", since: 0 };
}

/**
 * Whether the authorisation a record was kept under still stands: for whoever is about to take in
 * what the work came to. "gone": it does not (or the record is not one of these). Throws where
 * that cannot be asked.
 */
export async function lendHolds(env: Env, record: unknown): Promise<"holds" | "gone"> {
  const lend = readLend(record);
  if (!lend) return "gone";
  if (!(await env.GITHUB_GRANTS.getByName(lend.grant).holds({ generation: lend.generation, mark: lend.mark, account: lend.account }))) return "gone";
  // Lent in a group: and that chat is still the organisation's own with the person in it (throws where that cannot be told now).
  const there = await stillThere(env, lend);
  if (there === "unknown") throw new Error("whether the chat this was lent in is still the organisation's own, with the person in it, could not be found out just now");
  if (there === "no") return "gone";
  // And every repository it was lent for still stands as it did.
  const stand = await reposStand(env, lend, lentRepos(lend));
  if (stand === "unknown") throw new Error("whether the repositories this was lent for are still the organisation's, and the asker's to see, could not be found out just now");
  return stand === "yes" ? "holds" : "gone";
}
