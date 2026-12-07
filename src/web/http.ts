import { isOn } from "../connectors/off";
import { oauthResult } from "../person-links/oauth-http";
import { redirectUri } from "../person-links/oauth";
import { createRemoteJWKSet, jwtVerify } from "jose";
import type { Env } from "../env";
import { scopeName } from "../events";
import { registry } from "../registry";
import { digest, randomToken, SESSION_SECONDS } from "./accounts";
import { linkCodes, parseLinkCommand } from "../person-links/flow-types";
import { webLinkRoute } from "../person-links/web";
import { privateChatPage } from "../person-links/history-page";
import { historyEnabled, linkingEnabled } from "../person-links/types";
import { SESSION_COOKIE, WEB_TOKEN, validWebMutation, webCookie, webOriginConfigured } from "./session";

import { workSpan } from "../work-trace";
import { parseMemberChange } from "./members";

const googleKeys = createRemoteJWKSet(new URL("https://www.googleapis.com/oauth2/v3/certs"));
const LOGIN = "__Host-aoa-login";
const MESSAGE = /^(p:(?:decision:ask:)?[a-f0-9-]{36}(?::\d{1,16})?|a:\d{1,16})$/;
const COOKIE = "Path=/; HttpOnly; Secure; SameSite=Lax";

function json(data: unknown, status = 200, cookie?: string) {
  const headers = new Headers({
    "Cache-Control": "no-store",
    Vary: "Cookie",
    "X-Content-Type-Options": "nosniff",
  });
  if (cookie) headers.set("Set-Cookie", cookie);
  return Response.json(data, { status, headers });
}
const error = (message: string, status: number) => json({ error: message }, status);
async function login(request: Request, env: Env, credential: unknown) {
  const challenge = webCookie(request, LOGIN);
  if (
    !challenge ||
    !env.WEB_GOOGLE_CLIENT_ID ||
    typeof credential !== "string" ||
    credential.length > 16000
  )
    return error("请重新用 Google 登录。", 401);
  let identity;
  try {
    const { payload } = await jwtVerify(credential, googleKeys, {
      issuer: ["https://accounts.google.com", "accounts.google.com"],
      audience: env.WEB_GOOGLE_CLIENT_ID,
      algorithms: ["RS256"],
      requiredClaims: ["sub", "iat", "exp", "nonce", "email"],
      maxTokenAge: "10 min",
    });
    if (
      payload.nonce !== (await digest(challenge)) ||
      !payload.sub ||
      payload.email_verified !== true ||
      typeof payload.email !== "string" ||
      (payload.azp && payload.azp !== env.WEB_GOOGLE_CLIENT_ID)
    )
      return error("Google 账号验证失败。", 401);
    identity = {
      sub: payload.sub,
      email: payload.email,
      nonce: String(payload.nonce),
      expires: payload.exp! * 1000,
    };
  } catch {
    return error("Google 登录未完成，请重试。", 401);
  }
  const session = await registry(env).openWebSession(identity);
  if (!session) return error("登录请求已失效，请重试。", 401);
  if ("denied" in session)
    return error("这个 Google 账号尚未获邀。请让工作台管理员添加你的 Gmail，或换用受邀账号。", 403);
  const response = json(
    { ok: true },
    200,
    `${SESSION_COOKIE}=${session.token}; ${COOKIE}; Max-Age=${SESSION_SECONDS}`,
  );
  response.headers.append("Set-Cookie", `${LOGIN}=; ${COOKIE}; Max-Age=0`);
  return response;
}

export async function handleWeb(request: Request, env: Env, path: string[]): Promise<Response> {
  const url = new URL(request.url);
  const route = path.join("/");
  if (!webOriginConfigured(request, env))
    return error("此部署尚未启用网页登录。", 503);
  if (!["GET", "POST"].includes(request.method)) return error("不支持该操作。", 405);
  const post = request.method === "POST";
  if (post && !validWebMutation(request))
    return error("请从工作台页面重试。", 403);
  const data = post
    ? ((await request.json().catch(() => null)) as Record<string, unknown> | null)
    : {};
  if (!data || typeof data !== "object" || Array.isArray(data))
    return error("请求格式不正确。", 400);
  if (route === "challenge" && post) {
    const secret = randomToken();
    return json(
      { clientId: env.WEB_GOOGLE_CLIENT_ID, nonce: await digest(secret) },
      200,
      `${LOGIN}=${secret}; ${COOKIE}; Max-Age=600`,
    );
  }
  if (route === "login" && post) return login(request, env, data.credential);
  const token = webCookie(request, SESSION_COOKIE) ?? "";
  const reg = registry(env);
  const member = token
    ? route === "session" && !post
      ? await reg.refreshWebSession(token)
      : await reg.webViewer(token)
    : null;
  if (!member) return error("请登录工作台。", 401);
  if (route === "session" && !post) return json({ email: member.email, agents: member.agents });
  if (route === "logout" && post) {
    await reg.closeWebSession(token);
    return json({ ok: true }, 200, `${SESSION_COOKIE}=; ${COOKIE}; Max-Age=0`);
  }
  if (route === "invitations/accept" && post) {
    const agent =
      typeof data.invite === "string" &&
      WEB_TOKEN.test(data.invite) &&
      (await reg.acceptWebOwner(token, data.invite));
    return agent ? json({ agent }) : error("邀请无效，或当前 Google 账号与邀请不符。", 403);
  }
  if (path.length === 3 && path[0] === "agents" && path[2] === "members") {
    const change = post ? parseMemberChange(data) : undefined;
    if (change === null) return error("请检查 Gmail 地址、角色和操作。", 400);
    const result = await reg.webMembers(token, path[1], change);
    return "error" in result ? error(result.error, result.status) : json(result.directory);
  }
  if (path[0] !== "agents" || !member.agents.some((a) => a.id === path[1]))
    return error("找不到这个页面。", 404);
  if (path[2] === "identity" && path[3] === "oauth") {
    if (!linkingEnabled(env,path[1]) || !isOn(env,"feishu")) return json({error:"linking_unavailable"},404);
    const implicitStart=post && path.length===5 && path[4]==="start";
    if (!implicitStart && (path.length!==6 || path[4]!=="feishu")) return json({error:"not_found"},404);
    const action=implicitStart ? "start" : path[5];
    if (!post && action==="config") {
      const config=await reg.identityOAuthConfig(path[1],token);
      return config ? json({redirect_uri:redirectUri(env),...config}) : json({error:"not_found"},404);
    }
    if (post && action==="start" && data.channel===undefined && (data.installation===undefined || typeof data.installation==="string"))
      return oauthResult(await reg.identityOAuthStart(path[1],token,data.installation), path[1]);
    const id=post ? data.attempt : url.searchParams.get("attempt");
    if (post && action==="cancel" && typeof id==="string" && /^[0-9a-f-]{36}$/.test(id)) return oauthResult(await reg.identityOAuthCancel(path[1],id,token), path[1]);
    if (typeof id==="string" && /^[0-9a-f-]{36}$/.test(id) && action===(post?"confirm":"confirmation"))
      return oauthResult(await reg.identityOAuthConfirm(path[1],id,token,post,post && data.private_history === true), path[1]);
    return json({error:"invalid_link_request"},400);
  }
  if (path[2] === "identity") return webLinkRoute(env,path[1],token,request,path.slice(3),data);
  const brain = env.BRAIN.getByName(
    scopeName({ tenant: path[1], kind: "user", id: member.person }),
  );
  const uuid = /^[a-f\d]{8}(-[a-f\d]{4}){3}-[a-f\d]{12}$/;
  if (path[2] === "works") {
    if (path.length === 3 && !post) {
      const page = Number(url.searchParams.get("page") ?? 0);
      if (!Number.isSafeInteger(page) || page < 0) return error("工作页码无效。", 400);
      return json({ works: await brain.webWorks(page) });
    }
    const id = path[3];
    if (!uuid.test(id)) return error("找不到这件工作。", 404);
    if (path.length === 4 && !post) {
      const work = await brain.webWork(id);
      return work ? json(work) : error("找不到这件工作。", 404);
    }
    if (path.length === 5 && post && path[4] === "notes") {
      if (
        typeof data.id !== "string" ||
        !uuid.test(data.id) ||
        typeof data.text !== "string" ||
        !data.text.trim() ||
        data.text.length > 4000
      )
        return error("请填写 1 至 4000 字的补充。", 400);
      const receipt = await brain.webWorkNote(id, data.id, data.text.trim());
      if (receipt === "missing") return error("找不到这件工作。", 404);
      if (receipt === "waiting") return error("沙盒正在启动，请稍后再补充。", 409);
      if (receipt === "unconfirmed") return error("暂时无法确认沙盒是否接收了补充，请重试。", 503);
      return receipt === "taken"
        ? json({ taken: true })
        : error(
            receipt === "closed" ? "工作已结束，未接收补充。" : "补充标识与已有内容不同。",
            409,
          );
    }
    if (path.length === 5 && post && path[4] === "decision") {
      if (
        typeof data.question !== "string" ||
        !data.question.startsWith("ask:" + id + ":") ||
        !/^\d{1,16}$/.test(data.question.slice(("ask:" + id + ":").length)) ||
        data.question.length > 90 ||
        (data.option !== "allow" && data.option !== "deny")
      )
        return error("请从当前问题选择一个选项。", 400);
      const receipt = await brain.webWorkDecision(id, data.question, data.option);
      return receipt === "accepted"
        ? json({ accepted: true }, 202)
        : error(
            receipt === "missing" ? "找不到这件工作。" : receipt === "stopped" ? "这轮工作已停止，审批已关闭。" : "这个问题已变化，请查看最新状态。",
            receipt === "missing" ? 404 : 409,
          );
    }
    return error("找不到这个页面。", 404);
  }
  if (!post && path[2] === "channels" && path[3] === "feishu" && path[4] === "private" &&
      (path.length === 5 || (path.length === 6 && path[5] === "messages")) && historyEnabled(env,path[1])) {
    const direction = url.searchParams.has("after") ? "after" : "before";
    const page = await privateChatPage(env,path[1],member.person,token,direction,url.searchParams.get(direction),path.length === 5);
    return json(page.body,page.status);
  }
  if (path.length !== 3 || path[2] !== "messages") return error("找不到这个页面。", 404);
  if (post) {
    if (
      typeof data.text !== "string" ||
      !data.text.trim() ||
      data.text.length > 16000 ||
      typeof data.id !== "string" ||
      !/^[a-f\d]{8}(-[a-f\d]{4}){3}-[a-f\d]{12}$/.test(data.id) ||
      (data.replyTo !== undefined &&
        (typeof data.replyTo !== "string" || !MESSAGE.test(data.replyTo)))
    )
      return error("请检查消息和引用。", 400);
    const messageId = data.id,
      text = data.text.trim();
    const link = linkingEnabled(env, path[1]) && parseLinkCommand(text);
    const codes=linkingEnabled(env,path[1]) ? linkCodes(text) : [];
    if (link || (codes.length && await reg.knownLinkCodes(path[1],codes))) {
      if (!link || link.kind !== "unlink" || data.replyTo) return error("请在身份关联页面操作，口令只发给飞书助手私聊。", 400);
      const result = await reg.personLinkWeb(path[1], token, link);
      return result.status === 200 ? json({ accepted: true }, 202) : error("这次关联已失效。", result.status);
    }
    const result = await workSpan("web.message", { "aoa.message.id": messageId }, async () =>
      brain.webPost(messageId, text, data.replyTo as string | undefined),
    );
    return typeof result === "object"
      ? json(result, 202)
      : error(result === "missing" ? "原消息已不可见。" : "消息标识已被使用。", 409);
  }
  const direction = url.searchParams.has("after") ? "after" : "before";
  const value = url.searchParams.get(direction);
  const cursor = value === null ? null : Number(value);
  if (cursor !== null && (!/^\d+$/.test(value!) || !Number.isSafeInteger(cursor)))
    return error("消息位置无效。", 400);
  return json(await brain.webHistory(direction, cursor));
}
