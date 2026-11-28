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
 *     asked again at that moment), and given back to GitHub when the visit is over.
 *   - At the moment of confirming everything is asked again: the invitation, that the chat is
 *     still the organisation's own, that they still administer the same repository, and that the
 *     repository is still one of the tenant's.
 */
import type { Env } from "../env";
import { chatFactsFor } from "./feishu-api";
import { chatIs } from "./feishu-docs";
import { challengeOf, grantsKey, open, random, seal } from "./feishu-grant";
import { github, hex, page, redirectUri, repositoryOf, setUp } from "./github-grant";
import type { ChatLinkInvitation } from "../registry";

const AUTHORIZE = "https://github.com/login/oauth/authorize";
const TOKEN = "https://github.com/login/oauth/access_token";
const NAME = /^[A-Za-z0-9_-]{40,50}$/;
/** What a callback's state looks like where it is of a visit here: told apart, by its shape, from one of a person's own authorisation. */
export const LINK_STATE = /^l\.([A-Za-z0-9_-]{40,50})$/;

const registry = (env: Env) => env.REGISTRY.getByName("global");
const text = (value: string) => value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const gone = () => page("这个链接无法使用", "链接可能已经过期或已经处理完。需要的话，请回到群里重新发起。", 400);
/** One answer for everyone who is not shown the confirmation, whatever the reason. */
const notYours = () => page("无法在这里确认", "你没有权限确认这项绑定，或者这个仓库在这里不可用。什么都没有发生。", 403);

/** The address an invitation is opened at. */
export function linkAddress(env: Env, id: string): string | undefined {
  const origin = env.PUBLIC_ORIGIN?.replace(/\/+$/, "");
  return setUp(env) && origin ? `${origin}/v1/github/link/${id}` : undefined;
}

/** A new name for an invitation. */
export const linkName = () => random(32);

async function key(env: Env, visit: string): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey("raw", new TextEncoder().encode(grantsKey(env)!), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: new TextEncoder().encode("always-on-agents chat link visit"), info: new TextEncoder().encode(visit) }, material, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

/** Gives a token back to GitHub: it was for one look, and is not kept. Tried once; it runs out by itself otherwise. */
async function giveBack(env: Env, token: string): Promise<void> {
  await fetch(`https://api.github.com/applications/${env.GITHUB_CLIENT_ID}/token`, {
    method: "DELETE",
    headers: { authorization: `Basic ${btoa(`${env.GITHUB_CLIENT_ID}:${env.GITHUB_CLIENT_SECRET}`)}`, accept: "application/vnd.github+json", "user-agent": "always-on-agent", "content-type": "application/json" },
    body: JSON.stringify({ access_token: token }),
    signal: AbortSignal.timeout(10_000),
  }).catch(() => undefined);
}

/**
 * Whether, right now, the person whose token this is may confirm the invitation: the chat is the
 * organisation's own (through the app it was verified through, while that is the tenant's);
 * GitHub says to their token that they administer the repository; and the repository is the
 * tenant's, the very one (by GitHub's number for it) their token sees. With what was seen.
 */
async function judged(env: Env, invitation: ChatLinkInvitation, token: string): Promise<{ repo_id: number; name: string; installation?: string } | undefined> {
  try {
    if ((await registry(env).feishuApp(invitation.app_id))?.tenant !== invitation.tenant) return undefined;
    const facts = await chatFactsFor(env, invitation.app_id, invitation.chat);
    if (chatIs(facts, invitation.tenant_key) !== "internal") return undefined;
    const seen = await github(token, `/repos/${invitation.repo}`);
    const theirs = (seen.ok ? await seen.json().catch(() => null) : null) as { id?: unknown; full_name?: unknown; permissions?: { admin?: unknown } } | null;
    if (!theirs || typeof theirs.id !== "number" || typeof theirs.full_name !== "string" || theirs.full_name.toLowerCase() !== invitation.repo || theirs.permissions?.admin !== true) return undefined;
    const ours = await repositoryOf(env, invitation.tenant, invitation.repo, env.GITHUB_APP_ID || env.GITHUB_APP_PRIVATE_KEY ? "read" : "write");
    if (typeof ours !== "object" || ours.id !== theirs.id) return undefined;
    return { repo_id: ours.id, name: ours.name, ...(ours.installation ? { installation: ours.installation } : {}) };
  } catch {
    return undefined;
  }
}

/** The address was opened. Nothing of what it is about is said: only that signing in comes next. */
export async function linkOpened(env: Env, id: string): Promise<Response> {
  if (!NAME.test(id) || !setUp(env) || !(await registry(env).chatLinkInvitation(id))) return gone();
  return page(
    "仓库与群的绑定",
    "有人在聊天里请求让一个群使用一个 GitHub 仓库，需要这个仓库的管理员确认。请先用 GitHub 登录：登录只用来核对你是不是这个仓库的管理员，不会保留你的授权，也不会把你的账号和任何人关联。GitHub 的授权页会列出这个应用的全部权限，那不是这次要给出的东西；核对完成后具体内容会显示给你，由你决定是否确认。",
    200,
    `<form method="post" action="/v1/github/link/${id}/login"><button type="submit">用 GitHub 登录</button></form>`,
    "'self' https://github.com",
  );
}

/** They chose to sign in: one visit of the invitation begins, and their browser goes to GitHub. */
export async function linkLogin(env: Env, id: string): Promise<Response> {
  const redirect = redirectUri(env);
  if (!NAME.test(id) || !setUp(env) || !redirect) return gone();
  const visit = random(32);
  const verifier = random(48);
  if (!(await registry(env).openChatLinkVisit(id, visit, verifier))) return gone();
  const to = `${AUTHORIZE}?${new URLSearchParams({ client_id: env.GITHUB_CLIENT_ID!, redirect_uri: redirect, state: `l.${visit}`, code_challenge: await challengeOf(verifier), code_challenge_method: "S256" })}`;
  return new Response(null, { status: 303, headers: { location: to, "cache-control": "no-store", "referrer-policy": "no-referrer" } });
}

/** Their browser came back from GitHub. If they may confirm, they are shown what; nothing is linked yet. */
export async function linkCallback(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const visit = LINK_STATE.exec(url.searchParams.get("state") ?? "")?.[1];
  const redirect = redirectUri(env);
  if (!visit || !setUp(env) || !redirect) return gone();
  const came = await registry(env).returnChatLinkVisit(visit);
  if (!came) return gone();
  const over = async (shown: Response, token?: string) => {
    await registry(env).dropChatLinkVisit(visit);
    if (token) await giveBack(env, token);
    return shown;
  };
  let token: string | undefined;
  try {
    const code = url.searchParams.get("code") ?? "";
    if (url.searchParams.has("error") || !/^[A-Za-z0-9_-]{1,512}$/.test(code)) return await over(page("没有登录", "你没有完成 GitHub 登录，什么都没有发生。需要时可以重新打开链接。"));
    const exchange = await fetch(TOKEN, { method: "POST", headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ client_id: env.GITHUB_CLIENT_ID!, client_secret: env.GITHUB_CLIENT_SECRET!, code, redirect_uri: redirect, code_verifier: came.verifier }), signal: AbortSignal.timeout(20_000) });
    const issued = ((await exchange.json().catch(() => null)) ?? {}) as { access_token?: unknown };
    if (!exchange.ok || typeof issued.access_token !== "string" || !issued.access_token) return await over(notYours());
    token = issued.access_token;
    const asked = await github(token, "/user");
    const account = (asked.ok ? await asked.json().catch(() => null) : null) as { login?: unknown } | null;
    if (!account || typeof account.login !== "string" || !/^[A-Za-z0-9-]{1,39}$/.test(account.login)) return await over(notYours(), token);
    const seen = await judged(env, came.invitation, token);
    if (!seen) return await over(notYours(), token);
    const confirm = random(32);
    if (!(await registry(env).holdChatLinkVisit(visit, await seal(await key(env, visit), token, visit), await hex(confirm), account.login, seen.repo_id))) return await over(gone(), token);
    const tenant = text((await registry(env).tenantName(came.invitation.tenant)) ?? came.invitation.tenant);
    // (The tenant's and the chat's names are as kept here with the invitation, never from the address, and written as plain text.)
    const chat = came.invitation.chat_name ? `「${text(came.invitation.chat_name)}」` : "（发起请求的那个群）";
    const repo = text(seen.name);
    const form = `<form method="post" action="/v1/github/link/confirm"><input type="hidden" name="visit" value="${visit}"><input type="hidden" name="confirm" value="${confirm}"><button type="submit">${came.invitation.kind === "link" ? "确认绑定" : "确认解除"}</button></form>`;
    return came.invitation.kind === "link"
      ? page(
          "确认让这个群使用这个仓库",
          `你（@${account.login}）是 ${repo} 的管理员。确认后，${tenant} 的群${chat}现在和以后的所有成员，都可以让 agent 读取 ${repo} 并在上面发起工作；改动只有经对这个仓库有写权限的人逐次批准才会推送，推送用的是应用的身份，不是你的。之后可以在群里要求解除，或由管理员解除。这次登录只用来核对你是管理员：不保留你的授权，GitHub 设置里留下的这个应用的记录你可以自己撤销。如果你不清楚这个请求的来历（比如链接是别人转给你的），请直接关闭这个页面。`,
          200,
          form,
        )
      : page("确认解除这个群与这个仓库的绑定", `你（@${account.login}）是 ${repo} 的管理员。确认后，${tenant} 的群${chat}不再能让 agent 使用 ${repo}，正在进行的工作也会停止取得它的凭据。这次登录只用来核对你是管理员，不保留你的授权。`, 200, form);
  } catch {
    return await over(notYours(), token);
  }
}

/** They confirmed. Everything is asked again, as it is at this moment, and then it is settled in one step. */
export async function linkConfirm(request: Request, env: Env): Promise<Response> {
  const form = await request.formData().catch(() => null);
  const visit = String(form?.get("visit") ?? "");
  const confirm = String(form?.get("confirm") ?? "");
  if (!NAME.test(visit) || !/^[A-Za-z0-9_-]{20,100}$/.test(confirm) || !setUp(env)) return gone();
  const word = await hex(confirm);
  const held = await registry(env).heldChatLinkVisit(visit, word);
  if (!held) return gone();
  let token: string | undefined;
  try {
    token = await open(await key(env, visit), held.token, visit);
    const seen = await judged(env, held.invitation, token);
    // (And the repository is the one they were shown: a name can come to mean another.)
    if (!seen || seen.repo_id !== held.repo_id) {
      await registry(env).dropChatLinkVisit(visit);
      return notYours();
    }
    const settled = await registry(env).settleChatLink(visit, word, { repo_id: seen.repo_id, ...(seen.installation ? { installation: seen.installation } : {}), login: held.account });
    if (!settled) return gone();
    console.log(JSON.stringify({ chat_link: settled.outcome, kind: held.invitation.kind }));
    if (settled.outcome === "full") return page("这个群的绑定已满", "这个群能绑定的仓库数量已到上限，这次没有绑定。需要的话，请先在群里解除一个。", 409);
    if (settled.outcome === "unlinked") return page("已解除", "这个群不再能使用这个仓库。可以关闭这个页面。");
    return page(settled.outcome === "linked" ? "已绑定" : "已经绑定过了", "这个群现在可以使用这个仓库。可以关闭这个页面；群里还在等待的请求会接着处理。");
  } catch {
    await registry(env).dropChatLinkVisit(visit);
    return notYours();
  } finally {
    if (token) await giveBack(env, token);
  }
}
