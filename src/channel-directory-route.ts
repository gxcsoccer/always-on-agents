import { apiError, apiJson, connectorViewer } from "./connector-viewer";
import type { Env } from "./env";
import { registry } from "./registry";
import { placeChannels, type Place } from "./channel-directory-types";
import type { DirectoryQuery } from "./channel-directory-pages";
import { SESSION_COOKIE, webCookie } from "./web/session";

export async function directoryRoute(
  request: Request,
  env: Env,
  tenant: string,
  route: DirectoryQuery["route"],
  groupHandle?: string,
) {
  if (request.method !== "GET") return apiError(405, "method_not_allowed", "Use GET.");
  // Authenticate before touching a pilot seat. The shared web resolver completes its live link
  // lookup inside the tenant limiter. Bearer keeps the single entry attested by its trusted backend.
  const viewer = await connectorViewer(request, env, tenant, false, async () => null);
  if (viewer instanceof Response) return viewer;
  const url = new URL(request.url),
    params = url.searchParams;
  const view = params.get("view");
  const allowed =
    route === "badge" ? [] : route === "works" ? ["view", "channel", "status", "place", "cursor", "limit"] :
    route === "workflows" ? ["place", "cursor", "limit"] :
    route === "bindings"
      ? ["kind", "place", "cursor", "limit"]
      : route === "places" && view === "search"
        ? ["view", "channel", "q", "cursor", "limit", "continue"]
        : route === "places" && view === "recent"
          ? ["view", "limit", "cursor"]
          : ["cursor", "limit"];
  const status = params.get("status");
  if (route === "works" && (view !== "all" || (status !== null && !["open","waiting","finished","issues"].includes(status)))) return apiError(400, "invalid_filter", "Invalid directory filter.");
  if ([...params.keys()].some((key) => !allowed.includes(key) || params.getAll(key).length !== 1))
    return apiError(400, "invalid_filter", "Invalid directory filter.");
  const kind = params.get("kind"),
    place = groupHandle ?? params.get("place"),
    cursor = params.get("cursor");
  if (
    (cursor !== null && (view === "recent" || cursor.length > 128 || !cursor)) ||
    (place !== null && (place.length > 128 || !place))
  )
    return apiJson({ error: "unavailable" }, 404);
  const limit = Number(params.get("limit") ?? (view === "recent" ? 2 : route === "workflows" ? 20 : 8));
  const channel = params.get("channel"),
    term = (params.get("q") ?? "").trim().normalize("NFC").toLowerCase(),
    advance = params.get("continue");
  if (
    (channel !== null && !(route === "works" && channel === "timer") && !placeChannels.some((value) => channel === value)) ||
    [...term].length > 100 ||
    (advance !== null && (advance !== "1" || cursor !== null))
  ) {
    return apiError(400, "invalid_filter", "Invalid directory filter.");
  }
  if (
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > (view === "recent" ? 2 : 20) ||
    (kind !== null && kind !== "timer" && kind !== "workflow") ||
    (route === "places" && (kind !== null || place !== null))
  )
    return apiError(400, "invalid_filter", "Invalid directory filter.");
  const web = url.pathname.startsWith("/v1/web/") || webCookie(request, SESSION_COOKIE) !== undefined;
  const query: DirectoryQuery = { route, kind, place, cursor, limit };
  if (view === "recent" || view === "search") query.view = view;
  if (view === "search") {
    query.term = term;
    if (channel) query.channel = channel as Place["channel"];
    if (advance) query.advance = true;
  }
  if (route === "works") {
    if (channel) query.channel = channel as DirectoryQuery["channel"];
    query.status = status;
  }
  const result = await registry(env).readDirectory(viewer, web, query);
  const response = apiJson(result.body, result.status);
  if (result.status === 429) response.headers.set("Retry-After", "10");
  return response;
}
