import { createRemoteJWKSet, jwtVerify } from "jose";
import type { Env } from "../env";
import { scopeName } from "../events";
import { registry } from "../registry";
import { digest, randomToken, SESSION_SECONDS } from "./accounts";

import { parseMemberChange } from "./members";

const googleKeys = createRemoteJWKSet(new URL("https://www.googleapis.com/oauth2/v3/certs"));
const SESSION = "__Host-aoa-session";
const LOGIN = "__Host-aoa-login";
const TOKEN = /^[a-f0-9]{64}$/;
const MESSAGE = /^(p:[a-f0-9-]{36}|a:\d{1,16})$/;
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
function cookie(request: Request, name: string): string {
  const value =
    request.headers
      .get("Cookie")
      ?.split(";")
      .map((p) => p.trim())
      .find((p) => p.startsWith(`${name}=`))
      ?.slice(name.length + 1) ?? "";
  return TOKEN.test(value) ? value : "";
}

async function login(request: Request, env: Env, credential: unknown) {
  const challenge = cookie(request, LOGIN);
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
    `${SESSION}=${session.token}; ${COOKIE}; Max-Age=${SESSION_SECONDS}`,
  );
  response.headers.append("Set-Cookie", `${LOGIN}=; ${COOKIE}; Max-Age=0`);
  return response;
}

export async function handleWeb(request: Request, env: Env, path: string[]): Promise<Response> {
  const url = new URL(request.url);
  const route = path.join("/");
  if (
    !env.PUBLIC_ORIGIN ||
    url.origin !== env.PUBLIC_ORIGIN.replace(/\/$/, "") ||
    !env.WEB_GOOGLE_CLIENT_ID
  )
    return error("此部署尚未启用网页登录。", 503);
  if (!["GET", "POST"].includes(request.method)) return error("不支持该操作。", 405);
  const post = request.method === "POST";
  if (
    post &&
    (request.headers.get("Origin") !== url.origin ||
      request.headers.get("X-AOA-Web") !== "1" ||
      request.headers.get("Content-Type")?.split(";")[0] !== "application/json")
  )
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
  const token = cookie(request, SESSION);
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
    return json({ ok: true }, 200, `${SESSION}=; ${COOKIE}; Max-Age=0`);
  }
  if (route === "invitations/accept" && post) {
    const agent =
      typeof data.invite === "string" &&
      TOKEN.test(data.invite) &&
      (await reg.acceptWebOwner(token, data.invite));
    return agent ? json({ agent }) : error("邀请无效，或当前 Google 账号与邀请不符。", 403);
  }
  if (path.length === 3 && path[0] === "agents" && path[2] === "members") {
    const change = post ? parseMemberChange(data) : undefined;
    if (change === null) return error("请检查 Gmail 地址、角色和操作。", 400);
    const result = await reg.webMembers(token, path[1], change);
    return "error" in result ? error(result.error, result.status) : json(result.directory);
  }
  if (
    path.length !== 3 ||
    path[0] !== "agents" ||
    path[2] !== "messages" ||
    !member.agents.some((a) => a.id === path[1])
  )
    return error("找不到这个页面。", 404);
  const brain = env.BRAIN.getByName(
    scopeName({ tenant: path[1], kind: "user", id: member.person }),
  );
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
    const result = await brain.webPost(
      data.id,
      data.text.trim(),
      data.replyTo as string | undefined,
    );
    return result === "accepted"
      ? json({ accepted: true }, 202)
      : error(result === "missing" ? "原消息已不可见。" : "消息标识已被使用。", 409);
  }
  const direction = url.searchParams.has("after") ? "after" : "before";
  const value = url.searchParams.get(direction);
  const cursor = value === null ? null : Number(value);
  if (cursor !== null && (!/^\d+$/.test(value!) || !Number.isSafeInteger(cursor)))
    return error("消息位置无效。", 400);
  return json(await brain.webHistory(direction, cursor));
}
