import type { PlaceVisibility } from "./connectors/github-viewer";
import { apiError, apiJson, invisible, workflowViewer, type ConnectorViewer } from "./connector-viewer";
import { appendImpact, type Affects, type GrantImpact } from "./workflow-types";
import type { Env } from "./env";
import { registry } from "./registry";
import { backfillWorkflowPage, indexedWorkflowPlaces, workflowPlaces } from "./workflow-index";

type Position = { scope: string; id: string };
export async function authorizationImpact(
  env: Env,
  viewer: ConnectorViewer,
  grant?: GrantImpact,
  visible?: (scope: string) => Promise<PlaceVisibility>,
): Promise<Affects> {
  const tenant = viewer.tenant;
  const affects: Affects = { timers: [], workflows: [] };
  if (grant) {
    if (await backfillWorkflowPage(env, tenant)) affects.incomplete = true;
    for await (const scope of indexedWorkflowPlaces(env, tenant, { grant: grant.name })) {
      const found = await env.BRAIN.getByName(scope).authorizationImpact(
        tenant,
        grant,
        !visible || (await visible(scope)) === true,
        viewer,
      );
      if (found.timers.length) await registry(env).indexConsoleTimers(scope, found.timers.map(timer => timer.id));
      appendImpact(affects, found, true);
    }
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
function mutationPrecondition(request: Request) {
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
  return { version, key };
}

export async function stopTimerApi(request: Request, viewer: ConnectorViewer, env: Env, ref: string) {
  if (!/^[a-f0-9]{64}$/.test(ref) || viewer.entry?.issuer !== "web") return invisible();
  if (request.method !== "POST") return apiError(405,"method_not_allowed","Use POST.");
  // Malformed requests are refused before the lookup, so their answer never reveals whether a timer exists.
  const precondition = mutationPrecondition(request);
  if (precondition instanceof Response) return precondition;
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length)
    return apiError(400, "invalid_request", "Supply an empty JSON object.");
  const [candidate] = await registry(env).consoleTimerCandidates(viewer.tenant, ref, true);
  if (!candidate) return invisible();
  const outcome = await env.BRAIN.getByName(candidate.scope).consoleStopTimer(viewer, candidate.timer, precondition.version, precondition.key);
  if (outcome === "missing") return invisible();
  if (outcome === "forbidden") return apiError(403,"forbidden","Only the setter or an agent admin can stop this timer.");
  if (outcome === "unavailable") return apiError(503,"temporarily_unavailable","Group membership could not be verified.");
  if (outcome === "changed") return apiError(412, "version_mismatch", "The timer changed. Read it again.");
  if (outcome === "conflict") return apiError(409, "idempotency_conflict", "This key was used for another stop.");
  return apiJson(outcome);
}

export async function workflowsApi(
  request: Request,
  url: URL,
  viewer: ConnectorViewer,
  env: Env,
  path: string[],
) {
  const [id, action, itemRef, verb] = path;
  const stopping = path.length === 2 && action === "stop";
  const resuming =
    path.length === 4 && action === "timer-reads" && /^[a-f0-9]{64}$/.test(itemRef) && (verb === "resume" || verb === "request-prompt");
  if ((path.length > 1 && !stopping && !resuming) || (id && !/^[a-f0-9]{64}$/.test(id))) return invisible();
  const method = stopping || resuming ? "POST" : "GET";
  if (request.method !== method) return apiError(405, "method_not_allowed", "Use " + method + ".");
  const cursors = url.searchParams.getAll("cursor"),
    kinds = url.searchParams.getAll("kind");
  const kind = kinds[0],
    cursor = cursors[0];
  const timerCursor = cursor && /^timer\.([a-f0-9]{64})$/.exec(cursor)?.[1];
  const pos = cursor && !timerCursor ? decodeCursor(cursor, viewer.tenant) : undefined;
  if (
    [...url.searchParams.keys()].some((k) => k !== "kind" && k !== "cursor") ||
    kinds.length > 1 ||
    (kinds.length && (id || (kind !== "timer" && kind !== "workflow"))) ||
    cursors.length > 1 ||
    (cursors.length &&
      (id || (!pos && !timerCursor) || (kind === "timer" && pos) || (kind === "workflow" && timerCursor)))
  )
    return apiError(400, "invalid_query", "Supply a valid list cursor and kind.");
  const items: import("./workflow-types").WorkflowFeedItem[] = [];
  let last: Position | undefined;
  const db = registry(env);
  let incomplete = !id && !stopping && kind !== "workflow" && await db.scheduleTimerBackfill(viewer.tenant);
  const timerTarget = id && !stopping ? await db.consoleTimerCandidates(viewer.tenant, id, true) : undefined;
  if (kind !== "timer" && !timerCursor && !resuming && !timerTarget?.length) {
    const authority = await workflowViewer(env, viewer);
    for await (const scope of workflowPlaces(env, viewer.tenant, {
      id,
      from: pos ? pos.scope : undefined,
    })) {
      const brain = env.BRAIN.getByName(scope);
      if (stopping) {
        const precondition = mutationPrecondition(request);
        if (precondition instanceof Response) return precondition;
        const { version, key } = precondition;
        const outcome = await brain.consoleStop(authority, { id, version, key });
        if (outcome === "unavailable")
          return apiError(503, "temporarily_unavailable", "Group membership could not be verified.");
        if (outcome === "missing") return invisible();
        if (outcome === "forbidden")
          return apiError(403, "forbidden", "Only the setter or an agent admin can stop this workflow.");
        if (outcome === "changed")
          return apiError(412, "version_mismatch", "The workflow changed. Read it again.");
        if (outcome === "conflict")
          return apiError(409, "idempotency_conflict", "This key was used for another stop.");
        return apiJson(outcome);
      }
      const place = await brain.consoleWorkflows(
        authority,
        id,
        pos && pos.scope === scope ? pos.id : "",
        21 - items.length,
      );
      if (place.incomplete) {
        if (id) return apiError(503, "temporarily_unavailable", "Group membership could not be verified.");
        incomplete = true;
      }
      const rows = place.rows;
      if (id) {
        if (!rows[0]) return invisible();
        const response = apiJson(rows[0]);
        response.headers.set("ETag", '"' + rows[0].etag + '"');
        return response;
      }
      for (const row of rows) {
        if ("view" in row) continue; // Private operational details are only available by exact id.
        if (items.length === 20)
          return apiJson({ items, nextCursor: encodeCursor(last!), ...(incomplete && { incomplete: true }) });
        items.push(row);
        last = { scope, id: row.id };
      }
    }
  }
  if (kind !== "workflow" && !stopping) {
    const page = timerTarget ?? await db.consoleTimerCandidates(viewer.tenant, timerCursor || "");
    // Two candidate projections per request, including invisible rows. Resume after the last candidate inspected.
    let inspected = timerCursor || "";
    for (const candidate of page.slice(0, 2)) {
      if (!id && items.length === 20) {
        const cursor = inspected ? "timer." + inspected : encodeCursor(last!);
        return apiJson({ items, nextCursor: cursor, ...(incomplete && { incomplete: true }) });
      }
      inspected = candidate.ref;
      const brain = env.BRAIN.getByName(candidate.scope);
      if (resuming) {
        const precondition = mutationPrecondition(request);
        if (precondition instanceof Response) return precondition;
        const { version, key } = precondition;
        const body = await request.json().catch(() => null);
        if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length)
          return apiError(400, "invalid_request", "Supply an empty JSON object.");
        const input = {
          id: candidate.timer,
          version,
          key,
          itemRef,
        };
        const result = verb === "request-prompt" ? await brain.consoleRequestTimerPrompt(viewer,input) : await brain.consoleResumeTimer(viewer,input);
        if (result === "queued") return apiJson({state:"queued"},202);
        if (typeof result === "object") {
          const response = apiError(429,"rate_limited","Please wait before requesting another confirmation.");
          response.headers.set("Retry-After",String(result.retryAfter));
          return response;
        }
        if (result === "unavailable") return apiError(503, "temporarily_unavailable", "Group membership could not be verified.");
        if (result === "missing") return invisible();
        if (result === "forbidden")
          return apiError(403, "forbidden", "This read cannot be confirmed by this viewer.");
        if (result === "changed")
          return apiError(412, "version_mismatch", "Read the current timer before confirming.");
        if (result === "conflict")
          return apiError(409, "idempotency_conflict", "This key was used for another confirmation.");
        return apiJson({ state: "resumed" });
      }
      const row = await brain.consoleTimerView(viewer, candidate.timer, !!id);
      if (row === "unavailable") {
        if (id) return apiError(503, "temporarily_unavailable", "Group membership could not be verified.");
        incomplete = true;
        continue;
      }
      if (!row) continue;
      if (id && "etag" in row) {
        const response = apiJson(row);
        response.headers.set("ETag", '"' + row.etag + '"');
        return response;
      }
      items.push(row);
    }
    if (!id && page.length > 2)
      return apiJson({ items, nextCursor: "timer." + inspected, ...(incomplete && { incomplete: true }) });
  }
  return id ? invisible() : apiJson({ items, ...(incomplete && { incomplete: true }) });
}
