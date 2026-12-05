import { apiError, connectorViewer, invisible } from "./connector-viewer";
import { digest } from "./connectors/declarations/content";
import type { Env } from "./env";
import { parseScope, scopeName } from "./events";

export async function runPanelRoute(request: Request, env: Env, agent: string, id: string): Promise<Response> {
  if (env.RUN_OUTCOMES !== "record") return invisible();
  if (request.method !== "GET") return apiError(405,"method_not_allowed","Use GET.");
  const viewer = await connectorViewer(request,env,agent,false);
  if (viewer instanceof Response) return viewer;
  const scope = new URL(request.url).searchParams.get("scope");
  if (!scope || id.length > 256) return invisible();
  try {
    const address = parseScope(scope);
    if (address.tenant !== agent || scopeName(address) !== scope) return invisible();
  } catch { return invisible(); }
  const panel = await env.BRAIN.getByName(scope).readTurnPanel(id,viewer);
  if (!panel) return invisible();
  // Reauthorize and hash the admitted representation. Membership and receipt detail can change at the same outcome revision.
  const etag = '"' + panel.revision + "-" + await digest(JSON.stringify(panel)) + '"';
  const headers = {etag, "cache-control":"private, no-cache", vary:"Authorization, Cookie, X-Aoa-Viewer"};
  const matches = (request.headers.get("If-None-Match") ?? "").split(",").map(value => value.trim().replace(/^W[/]/,""));
  if (matches.includes(etag) || matches.includes("*")) return new Response(null,{status:304,headers});
  return Response.json(panel,{headers});
}
