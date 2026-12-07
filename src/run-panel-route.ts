import { apiError, apiJson, connectorViewer, invisible } from "./connector-viewer";
import { digest } from "./connectors/declarations/content";
import type { Env } from "./env";
import { parseScope, scopeName } from "./events";
import { directoryPilot } from "./channel-directory-config";
import { ownedBy } from "./person-identity";

export async function runPanelRoute(request: Request, env: Env, agent: string, id: string, stop = false, technical = false): Promise<Response> {
  const missing=technical?()=>apiJson({error:"unavailable"},404):invisible;
  if (env.RUN_OUTCOMES !== "record") return missing();
  const method = stop ? "POST" : "GET";
  if (request.method !== method) return apiError(405,"method_not_allowed",`Use ${method}.`);
  const viewer = await connectorViewer(request,env,agent,false);
  if (viewer instanceof Response) return viewer;
  const scope = new URL(request.url).searchParams.get("scope");
  if (!scope || id.length > 256) return missing();
  let own: boolean;
  try {
    const address = parseScope(scope);
    if (address.tenant !== agent || scopeName(address) !== scope) return missing();
    // A person's own private conversation: its technical view is offered to that person whatever the group pilot says.
    // The Brain still decides who that is (the conversation's person, whose every input the turn answers); an admin, or
    // anyone else, gets no technical view of it from here.
    own = address.kind === "user";
  } catch { return missing(); }
  const brain = env.BRAIN.getByName(scope);
  if (stop) {
    const body = await request.json<{expected_revision?: number}>().catch(() => null);
    const expected = body?.expected_revision;
    if (!Number.isSafeInteger(expected) || expected! < 1) return apiError(400,"invalid_revision","Supply the positive expected_revision.");
    const result = await brain.stopTurn(id,viewer,expected!);
    if (!result) return invisible();
    return apiJson(result.panel,result.result === "stale" ? 409 : 200);
  }
  const pilot = directoryPilot(env,agent);
  const detailOn = own || (pilot?.mode === "read" && !!pilot.groupMessages && pilot.viewers.some(seat => ownedBy(viewer,seat)));
  if (technical && !detailOn) return missing();
  const prefix = new URL(request.url).pathname.startsWith("/v1/web/") ? "/v1/web" : "/v1";
  const ref = detailOn
    ? prefix + "/agents/" + encodeURIComponent(agent) + "/runs/" + encodeURIComponent(id) + "/technical?scope=" + encodeURIComponent(scope)
    : undefined;
  const params = new URL(request.url).searchParams, span = params.get("span"), part = params.get("part");
  if (technical && (span !== null || part !== null)) {
    // One piece of one step's input or output, read as its sources stand now.
    const offset = Number(params.get("offset") ?? "0");
    if (!ref || !span || span.length > 64 || (part !== "input" && part !== "output") || !Number.isSafeInteger(offset) || offset < 0) return missing();
    const piece = await brain.readStepPart(id,viewer,ref,span,part,offset);
    return piece ? apiJson(piece) : missing();
  }
  const panel = await brain.readTurnPanel(id,viewer,ref,technical);
  if (technical) {
    if (!panel?.technical_detail) return apiJson({error:"unavailable"},404);
    return apiJson({turn_id:panel.turn_id,scope,outcome:panel.outcome,reason_code:panel.reason_code,
      started_at:panel.started_at,ended_at:panel.ended_at,steps:panel.steps,deliveries:panel.deliveries});
  }
  if (!panel) return invisible();
  // Reauthorize and hash the admitted representation. Membership and receipt detail can change at the same outcome revision.
  const etag = '"' + panel.revision + "-" + await digest(JSON.stringify(panel)) + '"';
  const headers = {etag, "cache-control":"private, no-cache", vary:"Authorization, Cookie, X-Aoa-Viewer"};
  const matches = (request.headers.get("If-None-Match") ?? "").split(",").map(value => value.trim().replace(/^W[/]/,""));
  if (matches.includes(etag) || matches.includes("*")) return new Response(null,{status:304,headers});
  return Response.json(panel,{headers});
}
