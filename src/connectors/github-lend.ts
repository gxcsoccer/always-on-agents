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
 * Only alone with the agent. Where several people talk, what the work reads, says and asks would
 * be before all of them: nothing is lent there. See docs/design/github-as-the-person.zh-CN.md.
 */
import type { Env } from "../env";
import { privateSessionKey, type Scope, scopeName } from "../events";
import { registry } from "../registry";
import { chatFactsFor } from "./feishu-api";
import { chatIs } from "./feishu-docs";
import { covers, linkedNow, standsUnder } from "./github-app";
import { linkName } from "./github-link";
import { linkSubject } from "../registry";
import type { Actor, Prepared } from "../workers/types";
import type { ConnectorTool } from "./types";
import { grantName, redirectUri, reposIn, repositoryOf, setUp } from "./github-grant";

/** What a piece of work was lent, and on the strength of what: kept with the work, read again by this connector alone. */
export interface PersonLend {
  v: 1;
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
}

const ORDINARY: Prepared = { kind: "ordinary" };
const refused = (reason: string): Prepared => ({ kind: "refused", reason });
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
async function anyoneReads(repo: string): Promise<boolean | "unknown"> {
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

/**
 * A look at a new piece of sandbox work before it is written. As ever, for everything but this:
 * one person, alone with the agent, named a repository. Then, if it is one of the tenant's that
 * is not public and they can read it, the work is bound to their authorisation. If anyone may
 * read it, the work is as ever. Otherwise it is not started (it could read nothing).
 */
export async function lendForStart(env: Env, about: { scope: Scope; sessionKey: string; by: string | null; options: Record<string, unknown>; continueFrom: string | null; actor?: Actor; call?: string }): Promise<Prepared> {
  const { scope, actor } = about;
  const repo = nameOf(about.options.repository);
  // Work that goes on from earlier work is on what that left, and is lent nothing new.
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || about.continueFrom !== null) return ORDINARY;
  if (scope.kind === "chat") return linkForStart(env, { ...about, repo });
  // Their own conversation, and they the one who asked: by what the host established, not by where it looks to be.
  if (scope.kind !== "user" || !actor || actor.shared) return ORDINARY;
  if (about.by === null || about.by !== actor.person || scope.id !== actor.person) return ORDINARY;
  // (Verified through the chat connector the grants are kept for: the same names in another connector's origin are other people.)
  if (actor.connector !== "feishu" || !setUp(env) || !actor.origin.app_id || !actor.origin.tenant_key) return ORDINARY;
  // (The conversation is the private one of that very origin, whole: not merely one that is private.)
  if (about.sessionKey !== privateSessionKey(actor.connector, { app_id: actor.origin.app_id, tenant_key: actor.origin.tenant_key })) return ORDINARY;
  const app = await registry(env).feishuApp(actor.origin.app_id);
  if (!app || app.tenant !== scope.tenant) return ORDINARY;
  // Which repository is the person's to say: named whole in their own words.
  const named = [...actor.said, ...actor.recent].find((each) => reposIn(each.text).includes(repo));
  if (!named) return ORDINARY;
  // Whether it is one of this tenant's, and whether anyone may read it, by the tenant's own
  // credential (one that only reads): that the person can reach a repository does not make it
  // this tenant's. (One that only reads comes from an installation and nowhere else: which one is
  // kept, to be asked about again each time.)
  const repository = await repositoryOf(env, scope.tenant, repo, "read");
  if (repository === "unknown") return refused(LATER);
  if (repository !== "not_connected" && !repository.private) return ORDINARY;
  const connected = repository !== "not_connected" && repository.installation ? { id: repository.id, installation: repository.installation } : undefined;
  // From here on the name is of nothing that is known to be public. What is said of it is the
  // same whatever the tenant's own credential saw (one of the tenant's that is not public, one
  // that is not connected here, no repository at all), and under the same trouble too: so that
  // nothing of that is told to someone who has not been shown to be able to read it.
  // First, what a stranger could find out: asked of every such name alike, also of one already
  // seen to be not public, so that trouble in asking shows the same for all of them.
  const open = await anyoneReads(repo);
  if (open === true) return ORDINARY;
  // Then how the person's own authorisation stands, which has nothing to do with which repository
  // it is: where that cannot be found out just now, it is to be asked again, whichever was named.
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
  // They have given no authorisation that stands: they are asked for one, whichever repository
  // they named (nothing of the repository goes into whether they are asked), and the work waits
  // for it. Once they have given it, the work is looked at again from the start.
  const redirect = redirectUri(env);
  if (authorised === false && redirect && about.call) {
    const what = actor.said.map((each) => each.text.trim()).filter(Boolean).join(" ") || repo;
    let invitation: Awaited<ReturnType<typeof grant.invite>> | undefined;
    try {
      invitation = await grant.invite({ tenant: scope.tenant, chat_app_id: app.app_id, tenant_key: actor.origin.tenant_key, open_id: actor.person }, redirect, generation, { brain: scopeName(scope), call: about.call, text: what, where: "private", action: `用 git 读取仓库 ${repo}` });
    } catch {
      invitation = undefined;
    }
    if (invitation === undefined || invitation === "superseded" || invitation === "full") return refused(LATER);
    return { kind: "waiting", waiting: { on: "authorisation", subject: name, condition: `github|auth|${name}|${invitation.nonce}`, generation: invitation.generation, until: invitation.expires_at, interaction: `github.${name}.${invitation.nonce}` } };
  }
  // Last, whether they can read this one: only where it is one of the tenant's. Anything short
  // of "yes" is said as for every other name that cannot be read.
  if (connected && authorised) {
    const sees = await grant.sees(repo, connected.id).catch(() => "unreachable" as const);
    if (typeof sees === "object") {
      const record: PersonLend = { v: 1, kind: "github-person", grant: name, tenant: scope.tenant, person: actor.person, connector: actor.connector, origin: { app_id: app.app_id, tenant_key: actor.origin.tenant_key }, session: about.sessionKey, ref: named.ref, repo, repo_id: connected.id, installation: connected.installation, account: sees.account, generation: sees.generation, mark: sees.mark };
      return { kind: "bound", record: record as unknown as Record<string, unknown> };
    }
  }
  // Not shown to be theirs to read. Where even a stranger's look could not be made, that is all that is said.
  return refused(open === "unknown" ? LATER : UNREADABLE);
}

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
async function linkForStart(env: Env, about: { scope: Scope; sessionKey: string; repo: string; actor?: Actor; call?: string }): Promise<Prepared> {
  const { scope, actor, repo } = about;
  const name = scopeName(scope);
  const bound = (under: string): Prepared => ({ kind: "bound", record: { v: 1, kind: "github-chat", scope: name, repo, under } satisfies ChatLend as unknown as Record<string, unknown>, shared: true });
  // (Nothing may be named to follow such work: what it says is read only under the link, by a run that may then do nothing
  // on the strength of it. Said before anyone is asked to confirm anything.)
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
  if (![...actor.said, ...actor.recent].some((each) => reposIn(each.text).includes(repo))) return ORDINARY;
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
  parameters: { repository: { type: "string", description: "owner/name, as the person wrote it" } },
  run: async (context, args) => {
    const { env, scope, origin } = context;
    const repo = String(args.repository ?? "").replace(/^https:\/\/github\.com\//i, "").replace(/(\.git|\/)+$/i, "").toLowerCase();
    const app = await registry(env).feishuApp(origin.app_id ?? "");
    if (scope.kind !== "chat" || !app || app.tenant !== scope.tenant || !origin.tenant_key || !setUp(env)) return { error: "this is for a group chat that is set up for a repository; nothing was done" };
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !context.said.some((each) => reposIn(each.text).includes(repo))) return { error: "the person has to name the repository themselves, as owner/name, in the message that asks for this; nothing was done" };
    const link = (await registry(env).chatRepos(scope.tenant, scope.id)).find((each) => each.repo === repo);
    // Done (this very call made again once it was confirmed, or it never was set up): said, and nothing more.
    if (!link) return { ok: true, note: `This chat is not set up for ${repo} (any more). If it was just taken away, the chat has been told so already: say nothing more about it.` };
    if (link.repo_id === null) return { error: `this chat was set up for ${repo} by the operator of this deployment, and it is the operator's to take away: it cannot be done by asking here. Nothing was done` };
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
  if (typeof lend !== "object" || lend === null || lend.v !== 1 || lend.kind !== "github-person") return undefined;
  const text = (each: unknown) => typeof each === "string" && each !== "";
  const whole = (each: unknown) => Number.isSafeInteger(each);
  if (![lend.grant, lend.tenant, lend.person, lend.connector, lend.session, lend.repo, lend.installation, lend.mark, lend.origin?.app_id, lend.origin?.tenant_key].every(text)) return undefined;
  if (![lend.ref, lend.repo_id, lend.account, lend.generation].every(whole)) return undefined;
  return lend as PersonLend;
}

/**
 * The person's token for one read by git, for the piece of work a record was kept with: while the
 * work is still theirs and on that repository; the installation it was lent under is still this
 * tenant's and still covers that repository, which is still the one the name meant; and their
 * authorisation is the one it was lent under. Asked each time; nothing where any of that fails,
 * or cannot be found out.
 */
export async function lentToken(env: Env, lend: PersonLend, task: { id: string; brain: string; repo: string }): Promise<string | undefined> {
  if (task.brain !== scopeName({ tenant: lend.tenant, kind: "user", id: lend.person }) || task.repo !== lend.repo) return undefined;
  // An installation can be given to another tenant, a repository taken out of it, and a name can
  // come to mean another repository: what was so when the work began is asked about again.
  if ((await registry(env).tenantForGithubInstallation(lend.installation)) !== lend.tenant) return undefined;
  if ((await covers(env, lend.installation, lend.repo, lend.repo_id)) !== true) return undefined;
  return env.GITHUB_GRANTS.getByName(lend.grant).lendToken({ generation: lend.generation, mark: lend.mark, account: lend.account, task: task.id });
}

/**
 * Whether the authorisation a record was kept under still stands: for whoever is about to take in
 * what the work came to. "gone": it does not (or the record is not one of these). Throws where
 * that cannot be asked.
 */
export async function lendHolds(env: Env, record: unknown): Promise<"holds" | "gone"> {
  const lend = readLend(record);
  if (!lend) return "gone";
  return (await env.GITHUB_GRANTS.getByName(lend.grant).holds({ generation: lend.generation, mark: lend.mark, account: lend.account })) ? "holds" : "gone";
}
