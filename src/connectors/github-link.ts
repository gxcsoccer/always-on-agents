/**
 * Linking a group chat to a repository by oneself: the part done in a browser.
 *
 * A chat asks for a repository it is not linked to, and is given an address. Whoever opens it signs
 * in to GitHub; if GitHub says, to their own token, that they administer that repository, they are
 * shown what linking it to that chat gives and to whom, and it is linked when they say so. Who may
 * decide that is GitHub's to say, then and there: nobody here is looked up or matched to anyone.
 *
 * What is held to:
 *   - The address says nothing. Which chat and which repository it is about is kept here, and is
 *     shown to nobody before GitHub has said they administer the repository. Everyone else sees
 *     the same words, whatever was wrong.
 *   - Opening the address settles nothing, however often and by whomever (a preview fetcher, a
 *     member who is told no, an administrator who closes the page). Only a confirmation does.
 *   - Signing in does not link: the address can have been handed on, so the person is shown the
 *     consequence and asked, and what they send back carries a word only their page was given.
 *   - Their sign-in is for this alone. It is tied to nobody in the chat, kept nowhere but sealed
 *     with the visit for the minutes between being shown and confirming (so that GitHub can be
 *     asked again at that moment), and given back to GitHub when the visit is over, however it
 *     ends: whoever keeps the visit sees to that, also where the browser never comes back.
 *   - A visit is of the browser it began in. The address can be handed on, and whoever opens it
 *     begins a visit of their own; a sign-in that someone else began cannot be finished by them.
 *   - At the moment of confirming everything is asked again: the invitation, that the chat is
 *     still the organisation's own, that they still administer the same repository, and that the
 *     repository is still one of the tenant's.
 *   - A repository under an installation of the App that is nobody's here yet, on a person's own
 *     account: that person (the account itself, by GitHub's number, and no other administrator)
 *     is told, with the rest, that confirming also connects their installation to the tenant, and
 *     it does, in the same step. An organisation's installation is not connected this way: that
 *     someone administers one repository of it does not make the rest of what it covers theirs
 *     to bring here. One that is another tenant's is never taken.
 *   - Whoever is not shown the confirmation is told, in the same words whatever was wrong, what
 *     an administrator of the repository can do about it on GitHub (the App may not be installed
 *     over it), and how to come back.
 */
import type { Env } from "../env";
import { chatFactsFor } from "./feishu-api";
import { chatIs } from "./feishu-docs";
import { challengeOf, random } from "./feishu-grant";
import { covers, installAddress, installationOver } from "./github-app";
import { github, grantName, hex, page, redirectUri, repositoryOf, setUp } from "./github-grant";
import { giveBack, openForVisit, sealForVisit } from "./link-token";
import { CHAT_LINK_PRESSED, type ChatLinkInvitation } from "../registry";
import type { Ended, Invitation, Pressed, Presser } from "./types";

const AUTHORIZE = "https://github.com/login/oauth/authorize";
const TOKEN = "https://github.com/login/oauth/access_token";
const NAME = /^[A-Za-z0-9_-]{40,50}$/;
/** What a callback's state looks like where it is of a visit here: told apart, by its shape, from one of a person's own authorisation. */
export const LINK_STATE = /^l\.([A-Za-z0-9_-]{40,50})$/;

const registry = (env: Env) => env.REGISTRY.getByName("global");
const text = (value: string) => value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** Where a form of these pages may lead: here, and (signing in) on to GitHub. */
const TO_GITHUB = "'self' https://github.com";
const gone = () => page("这个链接无法使用", "链接可能已经过期或已经处理完。需要的话，请回到群里重新发起。", 400);
/** The cookie that says which invitation this browser was last at: so that it can be brought back to it from GitHub, where the App was installed or given a repository. It says nothing else, and is good for nothing but coming back. */
const LAST = "__Host-li";
const remembering = (shown: Response, id: string): Response => {
  shown.headers.append("set-cookie", `${LAST}=${id}; Path=/; Max-Age=3600; Secure; HttpOnly; SameSite=Lax`);
  return shown;
};
/** What is said of the App not being installed over the repository, to anyone: where to install it or add the repository, and how to come back. */
/** A way out to GitHub that leaves this page where it is: in a tab of its own. (GitHub brings the browser back only where the App is set up for that; this page does not count on it.) */
const out = (to: string, words: string) => `<a href="${to}" target="_blank" rel="noopener noreferrer">${words}</a>`;
/** Going on from a page that sent them to GitHub: the same as choosing to sign in at the invitation's address. */
const onward = (id: string) => `<form method="post" action="/v1/github/link/${id}/login"><button type="submit">我已保存，继续</button></form>`;
const elsewhere = (install: string | undefined) =>
  `${install ? `可以${out(install, "去 GitHub 安装，或把这个仓库加进去")}（在新标签页打开）` : "可以先在 GitHub 上把应用装到这个仓库"}，保存后回到这一页，点下面的按钮继续`;

/**
 * One answer for everyone who is not shown the confirmation, whatever the reason. Of an invitation
 * to link, it goes on to say what can be done where the App is not installed over the repository:
 * said to everyone alike and of no repository, so that nothing is told by it. (A person's token of
 * the App sees nothing the App is not installed over, so that this is the reason cannot be known.)
 *
 * One thing can be said more plainly, to one person: whoever signed in as the very account the
 * repository is named under, where their token does not see it. Whatever is under their own
 * account is theirs to know of, so they are told that the App does not see it there, and sent
 * straight to where their own account's installation is set (if it has one).
 */
async function notYours(env: Env, invitation?: ChatLinkInvitation, why = "not_signed_in", account?: { login: string; settings?: string }): Promise<Response> {
  console.log(JSON.stringify({ chat_link_refused: why }));
  if (invitation?.kind !== "link") return page("无法在这里确认", "你没有权限确认这项绑定，或者这个仓库在这里不可用。什么都没有发生。", 403);
  const install = await installAddress(env).catch(() => undefined);
  const own = account !== undefined && why === "repo_unseen" && invitation.repo.split("/")[0] === account.login.toLowerCase();
  return remembering(
    own
      ? page(
          "还差一步：让应用看到这个仓库",
          `你登录的是 ${text(account.login)}，也就是这个仓库所在的账号。GitHub 应用现在看不到你账号下的这个仓库：通常是安装时没有选中它（也可能是聊天里把仓库名写错了）。什么都没有发生。`,
          403,
          // (Straight to the settings of the installation there is on their account, where there is one: there the
          // repository is added to what is chosen already. Where there is none, the App's own address, and the word
          // that only the repositories meant need be chosen: nothing here chooses for them.)
          account.settings
            ? `<p>可以${out(account.settings, "去 GitHub 上你账号的应用设置里选中这个仓库")}（在新标签页打开），保存后回到这一页，点下面的按钮继续。</p>${onward(invitation.id)}`
            : `<p>${elsewhere(install)}。安装时可以选"Only select repositories"，只选中需要的仓库。</p>${onward(invitation.id)}`,
          TO_GITHUB,
        )
      : page(
          "无法在这里确认",
          "你没有权限确认这项绑定，或者这个仓库在这里不可用。什么都没有发生。",
          403,
          `<p>如果你是这个仓库的管理员，可能是 GitHub 应用还没有装到这个仓库上，或者安装时没有选中它。${elsewhere(install)}。如果仓库已经选中仍然无法确认，请联系这项服务的管理员，核对这个安装是否已经接入你所在的组织。</p>${onward(invitation.id)}`,
          TO_GITHUB,
        ),
    invitation.id,
  );
}

/** Where on GitHub the installation on a person's own account is set, as GitHub tells their own token; none where their account has none, or that could not be found out. */
async function ownSettings(token: string, account: number): Promise<string | undefined> {
  const listed = await github(token, "/user/installations?per_page=100").catch(() => undefined);
  const body = (listed?.ok ? await listed.json().catch(() => null) : null) as { installations?: { id?: unknown; account?: { id?: unknown }; html_url?: unknown }[] } | null;
  const own = body?.installations?.find((each) => each.account?.id === account);
  return own && typeof own.html_url === "string" && /^https:\/\/github\.com\/settings\/installations\/\d+$/.test(own.html_url) ? own.html_url : undefined;
}

/** The address an invitation is opened at. */
export function linkAddress(env: Env, id: string): string | undefined {
  const origin = env.PUBLIC_ORIGIN?.replace(/\/+$/, "");
  return setUp(env) && origin ? `${origin}/v1/github/link/${id}` : undefined;
}

/** What is put before a chat for an invitation that is open: where to go, and for whom it is. Nothing once it is not. */
export async function linkCard(env: Env, id: string): Promise<Invitation | null> {
  const invitation = NAME.test(id) ? await registry(env).chatLinkInvitation(id) : null;
  const url = linkAddress(env, id);
  if (!invitation || !url) return null;
  // A card can be handed on: it says which chat and which repository, and what confirming does. One thing to press,
  // for whoever administers the repository and has connected their GitHub account here (see linkPressed); the
  // address under it, for everyone else. On every invitation alike, whatever is or is not known of the repository.
  const here = invitation.press ? [{ label: invitation.kind === "link" ? "确认绑定" : "确认解除", press: invitation.press, kind: "go" as const }] : [];
  const action = { label: here.length > 0 ? "按钮不能用？用链接确认（可转给仓库管理员）" : "去确认", url };
  return invitation.kind === "link"
    ? {
        title: "需要仓库管理员确认",
        text: `让群「${invitation.chat_name}」使用 GitHub 仓库 ${invitation.repo}？确认后，群里的成员（包括以后加入的）都可以让我读取这个仓库并在上面发起工作；每一次推送仍然要单独批准。`,
        action,
        ...(here.length > 0 ? { choices: here } : {}),
        note: "只有这个仓库的管理员能确认，24 小时内有效。确认后我会接着处理刚才的请求。GitHub 应用还没有装到这个仓库的话，请用链接，页面上会带你先去装好。",
      }
    : {
        title: "解除绑定需要仓库管理员确认",
        text: `解除群「${invitation.chat_name}」与 GitHub 仓库 ${invitation.repo} 的绑定？解除后，这个群不再能让我读取这个仓库或在上面发起工作。`,
        action,
        ...(here.length > 0 ? { choices: here } : {}),
        note: "只有这个仓库的管理员能确认，24 小时内有效。",
      };
}

/**
 * What an invitation's card is shown as once it is over, in words of its own: what this card came
 * to (the chat was linked by it, or the link taken away by it), or that the invitation ran out or
 * came to nothing. Said of the card and of then, never of how things stand now: the link may have
 * been taken away, or made again, since. Where what it came to is no longer kept, or cannot be
 * read just now, only that the invitation is over. Never the channel's words for an
 * authorisation, which this is not. (Asked only of a card that can no longer be used.)
 */
export async function linkEnded(env: Env, id: string): Promise<Ended | undefined> {
  if (!NAME.test(id)) return undefined;
  const over: Ended = { title: "仓库绑定邀请已结束", text: "这张卡片不需要再操作。", tone: "off" };
  const ended = await registry(env)
    .chatLinkEnded(id)
    .catch(() => null);
  if (!ended) return over;
  if (ended.outcome === "linked" || ended.outcome === "already") return { title: "已绑定", text: "这次绑定已经确认，这张卡片不需要再操作。", tone: "done" };
  if (ended.outcome === "unlinked") return { title: "已解除", text: "这次解除已经确认，这张卡片不需要再操作。", tone: "done" };
  return { title: "这张卡片已失效", text: ended.kind === "link" ? "这张卡片没有完成绑定。需要的话，请在群里重新提出。" : "这张卡片没有完成解除。需要的话，请在群里重新提出。", tone: "off" };
}

/** What is said to whoever pressed where the press settles nothing: the same words whatever the reason, and to them alone. */
const USE_THE_LINK = "没能在这里确认。请使用卡片上的链接，用 GitHub 登录后确认";

/**
 * The button on an invitation's card was pressed (see Connector.pressed). The word names the
 * invitation and nothing else; who pressed is the chat connector's word, and has to be of the
 * invitation's own tenant, app and organisation. Whether they may confirm is GitHub's to say, to
 * the authorisation they have given here themselves, asked by the object that keeps it: exactly
 * what the browser flow asks as it confirms. Then the same settlement. Anyone else is told the
 * same thing, whatever was wrong, and nothing is said to the chat of who pressed or why not.
 * Never connects an installation: that takes the page, where the one person is told so first.
 */
export async function linkPressed(env: Env, _source: string, by: Presser, press: string): Promise<Pressed | undefined> {
  if (!setUp(env) || !CHAT_LINK_PRESSED.test(press)) return undefined;
  const invitation = await registry(env).chatLinkInvitationPressed(press);
  if (!invitation || !by.person || by.tenant !== invitation.tenant || by.origin.app_id !== invitation.app_id || by.origin.tenant_key !== invitation.tenant_key) return undefined;
  // (One whose repository was not fixed as it was made is never settled by a press. It is looked into all the same,
  // as any other: what the presser sees, and how soon, says nothing of what is known of the repository.)
  const name = await grantName({ tenant: invitation.tenant, chat_app_id: invitation.app_id, tenant_key: invitation.tenant_key, open_id: by.person });
  const seen = await env.GITHUB_GRANTS.getByName(name)
    .administers(invitation)
    .catch(() => "unknown" as const);
  // Nothing is done by this press. Where the invitation was settled meanwhile (by someone else's press, or in a
  // browser), the card is one that is over, and its address would lead nowhere either: said as that, whatever
  // this press came to.
  const unsettled = async (): Promise<Pressed | undefined> => ((await registry(env).chatLinkInvitation(invitation.id)) ? { ok: false, say: USE_THE_LINK } : undefined);
  if (typeof seen === "string") return unsettled();
  const settled = await registry(env).settleChatLinkPressed(invitation.id, seen);
  if (!settled) return unsettled();
  console.log(JSON.stringify({ chat_link: settled.outcome, kind: invitation.kind, pressed: true }));
  if (settled.outcome === "full") return { ok: false, say: "这个群能绑定的仓库数量已到上限，这次没有绑定。需要的话，请先在群里解除一个" };
  if (settled.outcome === "changed") return { ok: false, say: "这项绑定在这份请求发出之后被解除并重新建立过，这次没有解除。需要的话，请在群里重新发起" };
  return { ok: true, say: settled.outcome === "unlinked" ? "已解除，这个群不再能使用这个仓库" : settled.outcome === "linked" ? "已绑定，这个群现在可以使用这个仓库" : "已经绑定过了" };
}

/** A new name for an invitation. */
export const linkName = () => random(32);

/** The cookie one visit's browser carries: named for the visit, so that several can be under way in one browser. */
const cookieOf = (visit: string) => `__Host-lv-${visit.slice(0, 16)}`;
/**
 * The visit is over, said to whoever keeps it. Where that cannot be said just now, the page is shown all the same:
 * the visit runs out by itself in a few minutes, and its token (in keeping, or given back already) with it.
 */
const ended = (env: Env, visit: string) => registry(env).endChatLinkVisit(visit).catch(() => undefined);

/** A last page of a visit: the browser is told to forget the visit's cookie with it. */
function forgetting(shown: Response, visit: string): Response {
  shown.headers.append("set-cookie", `${cookieOf(visit)}=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax`);
  return shown;
}
/** The digest of the word this browser was given for the visit, if it carries one. */
async function browserOf(request: Request, visit: string): Promise<string> {
  const word = new RegExp(`(?:^|;\\s*)${cookieOf(visit)}=([A-Za-z0-9_-]{20,100})(?:;|$)`).exec(request.headers.get("cookie") ?? "")?.[1];
  return word ? hex(word) : "";
}

/**
 * Whether, right now, the person whose token this is may confirm the invitation: the chat is the
 * organisation's own (through the app it was verified through, while that is the tenant's);
 * GitHub says to their token that they administer the repository; and the repository is the
 * tenant's, the very one (by GitHub's number for it) their token sees. With what was seen.
 */
export async function judged(env: Env, invitation: ChatLinkInvitation, token: string): Promise<{ repo_id: number; name: string; installation?: string; claims?: string } | string> {
  try {
    if ((await registry(env).feishuApp(invitation.app_id))?.tenant !== invitation.tenant) return "app_moved";
    const facts = await chatFactsFor(env, invitation.app_id, invitation.chat);
    if (chatIs(facts, invitation.tenant_key) !== "internal") return "chat_not_internal";
    const seen = await github(token, `/repos/${invitation.repo}`);
    // (Only GitHub saying there is no such repository for them is that. Trouble in asking, a token it does not take,
    // an answer that is not whole: not known. A name that has come to mean a repository called otherwise: moved.)
    if (seen.status === 404) return "repo_unseen";
    // (GitHub does not take the token it was asked with: said as that, for whoever keeps the token to act on.)
    if (seen.status === 401) return "token_refused";
    const theirs = (seen.ok ? await seen.json().catch(() => null) : null) as { id?: unknown; full_name?: unknown; permissions?: { admin?: unknown } } | null;
    if (!theirs || typeof theirs.id !== "number" || typeof theirs.full_name !== "string") return "unknown";
    if (theirs.full_name.toLowerCase() !== invitation.repo) return "repo_moved";
    if (theirs.permissions?.admin !== true) return "not_admin";
    // Taking a link away is of the very link the invitation was made for, and of the very repository that link was
    // made for, by GitHub's number: then it asks less than making one (the repository may no longer be the tenant's
    // at all, taken out of the installation since, and the link is all the more to be taken away, by whoever
    // administers that repository). A link with no such number (made by hand) says only a name, and a name can
    // come to mean another repository, with other administrators, of this tenant's or not: whoever administers
    // what the name means today is not shown to administer what was linked, and such a link is the operator's
    // to take away.
    if (invitation.kind === "unlink") {
      const link = (await registry(env).chatRepos(invitation.tenant, invitation.chat)).find((each) => each.repo === invitation.repo);
      return link && link.version === invitation.link_version && link.repo_id !== null && link.repo_id_source === "verified" && link.repo_id === theirs.id ? { repo_id: theirs.id, name: theirs.full_name } : "link_changed";
    }
    const ours = await repositoryOf(env, invitation.tenant, invitation.repo, env.GITHUB_APP_ID || env.GITHUB_APP_PRIVATE_KEY ? "read" : "write");
    if (typeof ours === "object") return ours.id === theirs.id ? { repo_id: ours.id, name: ours.name, ...(ours.installation ? { installation: ours.installation } : {}) } : "repo_moved";
    if (ours !== "not_connected") return "unknown";
    // Not under any installation of the tenant's. It may be under one that is nobody's here yet. An installation
    // brings everything it covers, now and later, and where what happens there is sent: so it is its owner's to
    // connect, and here that is shown only of a person's own account, signed in as that very account (by GitHub's
    // number). Administering one repository of an organisation's installation does not show it. One that is another
    // tenant's is not theirs to take; nor a repository an operator gave to another tenant by name.
    const linked = await registry(env).githubRepo(invitation.repo);
    if (linked && linked.tenant !== invitation.tenant) return "elsewhere";
    const over = await installationOver(env, invitation.repo);
    if (!over) return "not_connected";
    if ((await registry(env).tenantForGithubInstallation(over.id)) !== null) return "elsewhere";
    if (!over.account.personal) return "organisation_not_connected";
    const asked = await github(token, "/user");
    if (asked.status === 401) return "token_refused";
    const me = (asked.ok ? await asked.json().catch(() => null) : null) as { id?: unknown } | null;
    if (!me || typeof me.id !== "number") return "unknown";
    if (me.id !== over.account.id) return "not_the_owner";
    // (And it is that installation which covers the very repository they see, by GitHub's number.)
    if ((await covers(env, over.id, invitation.repo, theirs.id)) !== true) return "not_connected";
    return { repo_id: theirs.id, name: theirs.full_name, installation: over.id, claims: over.account.login };
  } catch {
    return "unknown";
  }
}

/** The address was opened. Nothing of what it is about is said: only that signing in comes next. */
export async function linkOpened(env: Env, id: string): Promise<Response> {
  const invitation = NAME.test(id) && setUp(env) ? await registry(env).chatLinkInvitation(id) : null;
  if (!invitation) return gone();
  const install = invitation.kind === "link" ? await installAddress(env).catch(() => undefined) : undefined;
  return remembering(
    page(
      "仓库与群的绑定",
      "有人在聊天里请求让一个群使用一个 GitHub 仓库，需要这个仓库的管理员确认。请先用 GitHub 登录：登录只用来核对你是不是这个仓库的管理员，不会保留你的授权，也不会把你的账号和任何人关联。GitHub 的授权页会列出这个应用的全部权限，那不是这次要给出的东西；核对完成后具体内容会显示给你，由你决定是否确认。",
      200,
      `<form method="post" action="/v1/github/link/${id}/login"><button type="submit">用 GitHub 登录</button></form>${install ? `<p>GitHub 应用还没有装到这个仓库上的话，可以先${out(install, "去 GitHub 安装，或把这个仓库加进去")}（在新标签页打开），保存后回到这一页登录。</p>` : ""}`,
      "'self' https://github.com",
    ),
    id,
  );
}

/**
 * Their browser is back from GitHub, where the App was installed or given a repository: it goes
 * on with the invitation it was last at, straight to signing in (which, for someone GitHub knows
 * already, shows them nothing). Nothing GitHub sends along is believed or used (it says so itself
 * of the installation's number): only this browser's own cookie says where to go on, and going on
 * is no more than opening the address and choosing to sign in would be.
 */
export async function linkResumed(request: Request, env: Env): Promise<Response> {
  const id = new RegExp(`(?:^|;\\s*)${LAST}=([A-Za-z0-9_-]{40,50})(?:;|$)`).exec(request.headers.get("cookie") ?? "")?.[1];
  if (id && setUp(env) && (await registry(env).chatLinkInvitation(id))) return linkLogin(env, id);
  return page("GitHub 上的设置已保存", "可以回到聊天里，重新打开那里的链接继续。");
}

/** They chose to sign in: one visit of the invitation begins, and their browser goes to GitHub. */
export async function linkLogin(env: Env, id: string): Promise<Response> {
  const redirect = redirectUri(env);
  if (!NAME.test(id) || !setUp(env) || !redirect) return gone();
  const visit = random(32);
  const verifier = random(48);
  // A word for this browser alone: what comes back from GitHub, and the confirmation, are taken only from the browser that carries it.
  const word = random(32);
  if (!(await registry(env).openChatLinkVisit(id, visit, verifier, await hex(word)))) return gone();
  const to = `${AUTHORIZE}?${new URLSearchParams({ client_id: env.GITHUB_CLIENT_ID!, redirect_uri: redirect, state: `l.${visit}`, code_challenge: await challengeOf(verifier), code_challenge_method: "S256" })}`;
  return new Response(null, { status: 303, headers: { location: to, "cache-control": "no-store", "referrer-policy": "no-referrer", "set-cookie": `${cookieOf(visit)}=${word}; Path=/; Max-Age=600; Secure; HttpOnly; SameSite=Lax` } });
}

/** Their browser came back from GitHub. If they may confirm, they are shown what; nothing is linked yet. */
export async function linkCallback(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const visit = LINK_STATE.exec(url.searchParams.get("state") ?? "")?.[1];
  const redirect = redirectUri(env);
  if (!visit || !setUp(env) || !redirect) return gone();
  const came = await registry(env).returnChatLinkVisit(visit, await browserOf(request, visit));
  if (!came) return gone();
  // (However it ends short of being held, the visit is over. A token that was issued is in keeping by then, and goes back with it.)
  const over = async (shown: Response) => {
    await ended(env, visit);
    return forgetting(shown, visit);
  };
  let token: string | undefined;
  try {
    const code = url.searchParams.get("code") ?? "";
    if (url.searchParams.has("error") || !/^[A-Za-z0-9_-]{1,512}$/.test(code)) return await over(page("没有登录", "你没有完成 GitHub 登录，什么都没有发生。需要时可以重新打开链接。"));
    const exchange = await fetch(TOKEN, { method: "POST", headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ client_id: env.GITHUB_CLIENT_ID!, client_secret: env.GITHUB_CLIENT_SECRET!, code, redirect_uri: redirect, code_verifier: came.verifier }), signal: AbortSignal.timeout(20_000) });
    const issued = ((await exchange.json().catch(() => null)) ?? {}) as { access_token?: unknown };
    if (!exchange.ok || typeof issued.access_token !== "string" || !issued.access_token) return await over(await notYours(env, came.invitation));
    token = issued.access_token;
    // Into keeping first, before anything else is waited for: from here it is given back whatever happens to this
    // request or to the visit. (Where it cannot be sealed, it is given back here and now, and the visit is over.)
    const sealed = await sealForVisit(env, visit, token).catch(() => undefined);
    if (sealed === undefined) {
      console.log(JSON.stringify({ chat_link_token: "not_kept", given_back: await giveBack(env, token) }));
      return await over(await notYours(env, came.invitation));
    }
    // (And where handing it into keeping is not known to have worked, the same: given back from here, with the token
    // still in hand. If it was taken in after all, whoever keeps it finds it no good when its time comes, and is done.)
    if (!(await registry(env).keepChatLinkToken(visit, sealed).then(() => true, () => false))) {
      console.log(JSON.stringify({ chat_link_token: "not_handed_over", given_back: await giveBack(env, token) }));
      return await over(await notYours(env, came.invitation));
    }
    const asked = await github(token, "/user");
    const account = (asked.ok ? await asked.json().catch(() => null) : null) as { id?: unknown; login?: unknown } | null;
    if (!account || typeof account.id !== "number" || typeof account.login !== "string" || !/^[A-Za-z0-9-]{1,39}$/.test(account.login)) return await over(await notYours(env, came.invitation));
    const judgement = await judged(env, came.invitation, token);
    if (typeof judgement === "string") return await over(await notYours(env, came.invitation, judgement, { login: account.login, ...(judgement === "repo_unseen" && came.invitation.repo.split("/")[0] === account.login.toLowerCase() ? { settings: await ownSettings(token, account.id) } : {}) }));
    const seen = judgement;
    const confirm = random(32);
    if (!(await registry(env).holdChatLinkVisit(visit, await hex(confirm), account.login, seen.repo_id, seen.claims ? seen.installation : undefined))) return await over(gone());
    const tenant = text((await registry(env).tenantName(came.invitation.tenant)) ?? came.invitation.tenant);
    // (The tenant's and the chat's names are as kept here with the invitation, never from the address, and written as plain text.)
    const chat = `「${text(came.invitation.chat_name)}」`;
    const repo = text(seen.name);
    const form = `<form method="post" action="/v1/github/link/confirm"><input type="hidden" name="visit" value="${visit}"><input type="hidden" name="confirm" value="${confirm}"><button type="submit">${came.invitation.kind === "link" ? "确认绑定" : "确认解除"}</button></form>`;
    return came.invitation.kind === "link"
      ? page(
          "确认让这个群使用这个仓库",
          `你（@${account.login}）是 ${repo} 的管理员。确认后，${tenant} 的群${chat}现在和以后的所有成员，都可以让 agent 读取 ${repo} 并在上面发起工作；改动只有经对这个仓库有写权限的人逐次批准才会推送，推送用的是应用的身份，不是你的。之后可以在群里要求解除，或由管理员解除。${seen.claims ? `你的 GitHub 账号 ${text(seen.claims)} 上安装的这个应用还没有接入任何组织：确认的同时会把这个安装整个接入 ${tenant}。从那以后，它现在和以后覆盖的每个仓库里发生的事会交给 ${tenant} 的 agent 处理：有人在 issue 或 PR 里 @ 它、CI 失败、以及开启时的 PR 自动检查（会带上工作流名、分支和提交）。${tenant} 的群要使用其中别的仓库，仍然需要这样逐个确认。以后解除这个群的绑定不会撤销安装的接入；要撤销，在 GitHub 上卸载这个应用，或联系这项服务的管理员。` : ""}这次登录只用来核对你是管理员：不保留你的授权，GitHub 设置里留下的这个应用的记录你可以自己撤销。如果你不清楚这个请求的来历（比如链接是别人转给你的），请直接关闭这个页面。`,
          200,
          form,
        )
      : page("确认解除这个群与这个仓库的绑定", `你（@${account.login}）是 ${repo} 的管理员。确认后，${tenant} 的群${chat}不再能让 agent 使用 ${repo}，正在进行的工作也会停止取得它的凭据。这次登录只用来核对你是管理员，不保留你的授权。`, 200, form);
  } catch {
    return await over(await notYours(env, came.invitation, "unknown"));
  }
}

/** They confirmed. Everything is asked again, as it is at this moment, and then it is settled in one step. */
export async function linkConfirm(request: Request, env: Env): Promise<Response> {
  const form = await request.formData().catch(() => null);
  const visit = String(form?.get("visit") ?? "");
  const confirm = String(form?.get("confirm") ?? "");
  if (!NAME.test(visit) || !/^[A-Za-z0-9_-]{20,100}$/.test(confirm) || !setUp(env)) return gone();
  const word = await hex(confirm);
  const browser = await browserOf(request, visit);
  const held = await registry(env).heldChatLinkVisit(visit, word, browser);
  if (!held) return gone();
  try {
    const seen = await judged(env, held.invitation, await openForVisit(env, visit, held.token));
    // (And the repository is the one they were shown: a name can come to mean another.)
    // (And the installation it would connect, if any, is the one they were told of.)
    if (typeof seen === "string" || seen.repo_id !== held.repo_id || (seen.claims ? seen.installation : undefined) !== (held.claim ?? undefined)) {
      await ended(env, visit);
      return forgetting(await notYours(env, held.invitation, typeof seen === "string" ? seen : "changed_since_shown"), visit);
    }
    const settled = await registry(env).settleChatLink(visit, word, browser, { repo_id: seen.repo_id, ...(seen.installation ? { installation: seen.installation } : {}), ...(seen.claims ? { claim: true } : {}), login: held.account });
    if (!settled) return (await ended(env, visit), forgetting(gone(), visit));
    console.log(JSON.stringify({ chat_link: settled.outcome, kind: held.invitation.kind, ...(settled.claimed ? { installation_connected: true } : {}) }));
    if (settled.outcome === "changed") return forgetting(page("这项绑定已经变了", "这个群与这个仓库的绑定在这份请求发出之后被解除并重新建立过，这次没有解除。需要的话，请回到群里重新发起。", 409), visit);
    if (settled.outcome === "full") return forgetting(page("这个群的绑定已满", "这个群能绑定的仓库数量已到上限，这次没有绑定。需要的话，请先在群里解除一个。", 409), visit);
    if (settled.outcome === "unlinked") return forgetting(page("已解除", "这个群不再能使用这个仓库。可以关闭这个页面。"), visit);
    return forgetting(page(settled.outcome === "linked" ? "已绑定" : "已经绑定过了", "这个群现在可以使用这个仓库。可以关闭这个页面。"), visit);
  } catch {
    await ended(env, visit);
    return forgetting(await notYours(env, held.invitation, "unknown"), visit);
  }
}
