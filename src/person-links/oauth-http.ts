import { isOn } from "../connectors/off";
import type { Env } from "../env";
import { registry } from "../registry";
import { SESSION_COOKIE, webCookie, webOriginConfigured } from "../web/session";
import { callbackPath, refusalText } from "./oauth";

const statuses = {
  disabled: 404,
  expired: 410,
  session: 403,
  organization: 403,
  conflict: 409,
  not_ready: 503,
  exchange: 502,
  limited: 429,
} as const;
const headers = {
  "cache-control": "private, no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};
const accountPage = (tenant: string) => "/a/" + encodeURIComponent(tenant) + "/settings/account";

export function oauthResult(result: { ok: boolean; error?: keyof typeof refusalText; why?: string }, tenant: string) {
  const error = result.error;
  if (error && typeof result.why === "string") console.log(JSON.stringify({ identity_link_not_ready: result.why }));
  return Response.json(
    error ? { error, message: refusalText[error], restart_url: accountPage(tenant) } : result,
    {
      status: !error ? 200 : statuses[error],
      headers,
    },
  );
}

export async function oauthCallback(request: Request, env: Env) {
  const url = new URL(request.url);
  if (
    !isOn(env, "feishu") ||
    !env.PERSON_IDENTITY_LINKING?.split(/[\s,]+/).some(Boolean) ||
    request.method !== "GET" ||
    !webOriginConfigured(request, env) ||
    url.protocol !== "https:" ||
    url.pathname !== callbackPath
  )
    return Response.json({ error: "not_found" }, { status: 404, headers });
  const session = webCookie(request, SESSION_COOKIE);
  const state = url.searchParams.get("state"),
    code = url.searchParams.get("code");
  const result = !session
    ? { ok: false as const, error: "session" as const }
    : !state ||
        url.searchParams.getAll("state").length !== 1 ||
        url.searchParams.getAll("code").length > 1 ||
        (code?.length ?? 0) > 4096
      ? { ok: false as const, error: "expired" as const }
      : await registry(env)
          .identityOAuthCallback(state, code ?? "", session)
          .catch(() => ({ ok: false as const, error: "not_ready" as const }));
  if (!result.ok && result.error === "disabled")
    return Response.json({ error: "not_found" }, { status: 404, headers });
  if (!result.ok) {
    const tenant = "tenant" in result && typeof result.tenant === "string" ? result.tenant : undefined;
    const restart = tenant ? '<a href="' + accountPage(tenant) + '">重新开始关联</a>' : '<a href="/">返回工作台</a>';
    const page =
      '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>账号关联</title><p>' +
      refusalText[result.error] +
      "</p>" + restart + "</html>";
    return new Response(page, {
      status: statuses[result.error],
      headers: {
        ...headers,
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": "default-src 'none'; base-uri 'none'; frame-ancestors 'none'",
      },
    });
  }
  const settings = new URL(
    accountPage(result.tenant),
    url.origin,
  );
  settings.searchParams.set("identity_channel", "feishu");
  settings.searchParams.set("identity_attempt", result.attempt);
  return new Response(null, {
    status: 303,
    headers: { ...headers, location: settings.toString() },
  });
}
