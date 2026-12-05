import { apiError, apiJson, connectorViewer, invisible } from "./connector-viewer";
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
  return panel ? apiJson(panel) : invisible();
}
