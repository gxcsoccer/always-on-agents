import type { Env } from "../env";
import { registry } from "../registry";
import { linkingEnabled } from "./types";
import { unavailable, type BrowserAction } from "./flow-types";

function response(result: { status: number; body: object; generation?: number }): Response {
  const headers = new Headers({
    "cache-control": "private, no-store",
    vary: "Cookie",
    "x-content-type-options": "nosniff",
  });
  if (result.generation !== undefined) headers.set("etag", '"' + result.generation + '"');
  return Response.json(result.body, { status: result.status, headers });
}

/** The caller has authenticated the browser session, checked tenant membership, and checked CSRF on mutations. */
export async function webLinkRoute(
  env: Env,
  tenant: string,
  session: string,
  request: Request,
  tail: string[],
  data: Record<string, unknown>,
): Promise<Response> {
  const post = request.method === "POST";
  if (!linkingEnabled(env, tenant))
    return response(
      !post && !tail.length
        ? { status: 200, body: unavailable }
        : { status: 404, body: { error: "linking_unavailable" } },
    );
  const url = new URL(request.url);
  const generation = data.generation ?? Number(/^"(\d+)"$/.exec(request.headers.get("if-match") ?? "")?.[1]);
  const attempt = post ? data.attempt : url.searchParams.get("attempt");
  const validAttempt =
    typeof attempt === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(attempt);
  let action: BrowserAction | undefined;
  const path = tail.join("/");
  if (!post && path === "") action = { kind: "status" };
  if (post && path === "code") action = { kind: "issue" };
  if (!post && path === "challenge" && (attempt === null || validAttempt))
    action = { kind: "challenge", attempt: attempt ?? undefined };
  if (post && (path === "confirm" || path === "cancel") && validAttempt) action = { kind: path, attempt, ...(path === "confirm" && data.private_history === true && {history:true}) };
  if (post && typeof generation === "number" && Number.isSafeInteger(generation) && generation > 0) {
    if (path === "history" && typeof data.enabled === "boolean") action = { kind: "history", generation, enabled:data.enabled };
    if (path === "unlink") action = { kind: "unlink", generation };
    if (
      path === "admin/remove" &&
      typeof data.link === "string" &&
      /^[a-f0-9-]{36}$/.test(data.link) &&
      data.generation === generation
    )
      action = { kind: "remove", link: data.link, generation };
  }
  if (!post && path === "admin") {
    const after = Number(url.searchParams.get("after") ?? 0);
    if (Number.isSafeInteger(after) && after >= 0) action = { kind: "list", after };
  }
  if (!action) return response({ status: 400, body: { error: "invalid_link_request" } });
  return response(
    await registry(env).personLinkWeb(tenant, session, action, request.headers.get("cf-connecting-ip") ?? ""),
  );
}
