import { apiError, apiJson, connectorViewer } from "./connector-viewer";
import type { Env } from "./env";
import { registry } from "./registry";
import type { DirectoryQuery } from "./channel-directory-pages";
import { SESSION_COOKIE, webCookie } from "./web/session";

export async function directoryRoute(
  request: Request,
  env: Env,
  tenant: string,
  route: DirectoryQuery["route"],
) {
  if (request.method !== "GET") return apiError(405, "method_not_allowed", "Use GET.");
  // Authenticate before touching a pilot seat. The shared web resolver completes its live link
  // lookup inside the tenant limiter. Bearer keeps the single entry attested by its trusted backend.
  const viewer = await connectorViewer(request, env, tenant, false, async () => null);
  if (viewer instanceof Response) return viewer;
  const url = new URL(request.url),
    params = url.searchParams;
  const allowed = route === "bindings" ? ["kind", "place", "cursor", "limit"] : ["cursor", "limit"];
  if ([...params.keys()].some((key) => !allowed.includes(key) || params.getAll(key).length !== 1))
    return apiError(400, "invalid_filter", "Invalid directory filter.");
  const kind = params.get("kind"),
    place = params.get("place"),
    cursor = params.get("cursor");
  if (
    (cursor !== null && (cursor.length > 128 || !cursor)) ||
    (place !== null && (place.length > 128 || !place))
  )
    return apiJson({ error: "unavailable" }, 404);
  const limit = Number(params.get("limit") ?? 8);
  if (
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 20 ||
    (kind !== null && kind !== "timer" && kind !== "workflow") ||
    (route === "places" && (kind !== null || place !== null))
  )
    return apiError(400, "invalid_filter", "Invalid directory filter.");
  const web = url.pathname.startsWith("/v1/web/") || webCookie(request, SESSION_COOKIE) !== undefined;
  const result = await registry(env).readDirectory(viewer, web, { route, kind, place, cursor, limit });
  const response = apiJson(result.body, result.status);
  if (result.status === 429) response.headers.set("Retry-After", "10");
  return response;
}
