import { apiError, apiJson, invisible, linkIsCurrent, type ConnectorViewer } from "./connector-viewer";
import type { Affects, GrantImpact } from "./workflow-types";
import type { Env } from "./env";
import { workflowPlaces } from "./workflow-index";

type Position = { scope: string; id: string };
export async function authorizationImpact(
  env: Env,
  tenant: string,
  grant?: GrantImpact,
  visible?: (scope: string) => boolean | Promise<boolean>,
): Promise<Affects> {
  const affects: Affects = { timers: [], workflows: [] };
  if (grant)
    for await (const scope of workflowPlaces(env, tenant, { grant: grant.name })) {
      if (visible && !await visible(scope)) continue;
      const found = await env.BRAIN.getByName(scope).authorizationImpact(tenant, grant);
      affects.timers.push(...found.timers);
      affects.workflows.push(...found.workflows);
    }
  return affects;
}

function decodeCursor(value: string, tenant: string): Position | undefined {
  if (value.length > 1600) return;
  try {
    const tuple: unknown = JSON.parse(atob(value.replaceAll("-", "+").replaceAll("_", "/")));
    if (!Array.isArray(tuple) || tuple.length !== 2) return;
    const [scope, id] = tuple;
    if (
      typeof scope === "string" &&
      scope.startsWith(tenant + ":") &&
      typeof id === "string" &&
      /^[a-f0-9]{64}$/.test(id)
    )
      return { scope, id };
  } catch {
    /* A malformed cursor never selects a Brain. */
  }
}
function encodeCursor(p: Position) {
  return btoa(JSON.stringify([p.scope, p.id]))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}
export async function workflowsApi(
  request: Request,
  url: URL,
  viewer: ConnectorViewer,
  env: Env,
  path: string[],
) {
  const [id, action] = path;
  const stopping = path.length === 2 && action === "stop";
  if ((path.length > 1 && !stopping) || (id && !/^[a-f0-9]{64}$/.test(id))) return invisible();
  if (request.method !== (stopping ? "POST" : "GET"))
    return apiError(405, "method_not_allowed", stopping ? "Use POST." : "Use GET.");
  const cursors = url.searchParams.getAll("cursor");
  const pos = cursors[0] && decodeCursor(cursors[0], viewer.tenant);
  if (
    [...url.searchParams.keys()].some((k) => k !== "cursor") ||
    cursors.length > 1 ||
    (cursors.length && (id || !pos))
  )
    return apiError(400, "invalid_query", "Supply a valid list cursor.");
  // Recheck once before handing a page (or its cursor) to a linked browser.
  const visiblePage = async (body: unknown) => {
    if (viewer.linked && !await linkIsCurrent(env, viewer)) return invisible();
    return apiJson(body);
  };
  const items = [];
  let last: Position | undefined;
  for await (const scope of workflowPlaces(env, viewer.tenant, {
    id,
    from: pos ? pos.scope : undefined,
  })) {
    const brain = env.BRAIN.getByName(scope);
    if (stopping) {
      const tag = request.headers.get("If-Match"),
        key = request.headers.get("Idempotency-Key");
      if (!tag || !key)
        return apiError(428, "precondition_required", "Supply If-Match and Idempotency-Key.");
      const version = /^"([a-f0-9]{64})"$/.exec(tag)?.[1];
      if (!version || !/^[A-Za-z0-9._:-]{1,128}$/.test(key))
        return apiError(
          400,
          "invalid_precondition",
          "Supply one quoted version and a valid idempotency key.",
        );
      const outcome = await brain.consoleStop(viewer, { id, version, key });
      if (outcome === "missing") return invisible();
      if (outcome === "forbidden")
        return apiError(
          403,
          "forbidden",
          "Only the setter or an agent admin can stop this workflow.",
        );
      if (outcome === "changed")
        return apiError(412, "version_mismatch", "The workflow changed. Read it again.");
      if (outcome === "conflict")
        return apiError(409, "idempotency_conflict", "This key was used for another stop.");
      return apiJson(outcome);
    }
    const rows = await brain.consoleWorkflows(
      viewer,
      id,
      pos && pos.scope === scope ? pos.id : "",
      21 - items.length,
    );
    if (id) {
      if (!rows[0]) return invisible();
      const response = await visiblePage(rows[0]);
      if (!response.ok) return response;
      response.headers.set("ETag", '"' + rows[0].etag + '"');
      return response;
    }
    for (const row of rows) {
      if (items.length === 20) return visiblePage({ items, nextCursor: encodeCursor(last!) });
      items.push(row);
      last = { scope, id: row.id };
    }
  }
  return id ? invisible() : visiblePage({ items });
}
