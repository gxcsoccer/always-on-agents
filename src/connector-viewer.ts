import type { Entry } from "./connectors/declarations";
import type { Env } from "./env";
import { registry } from "./registry";

export type ConnectorViewer = { tenant: string; entry: Entry | null; role: "member" | "agentAdmin" | "operator" };
export const viewerHeader = "X-Aoa-Viewer";

export function apiJson(data: unknown, status = 200): Response {
  return Response.json(data, { status, headers: { "cache-control": "private, no-store", "vary": "Authorization, X-Aoa-Viewer" } });
}
export function apiError(status: number, code: string, message: string) {
  return apiJson({ error: { code, message } }, status);
}
export const invisible = () => apiError(404, "not_found", "Resource not found.");
const record = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);
export function isViewerEntry(x: unknown): x is Entry {
  return record(x) && Object.keys(x).length === 3 && ["issuer","realm","subject"].every(k =>
    typeof x[k] === "string" && x[k].trim() === x[k] && x[k].length > 0 && x[k].length <= 256 && !/[\u0000-\u001f\u007f]/.test(x[k]));
}

/** Tenant keys belong to a trusted backend. It attests the signed-in entry. An
 * admin assertion only selects privileges recorded for that exact entry by the operator. */
export async function connectorViewer(request: Request, env: Env, agent: string, isOperator: boolean): Promise<ConnectorViewer | Response> {
  const db = registry(env);
  if (isOperator) {
    if (!await db.hasConnectorAgent(agent)) return invisible();
    return { tenant: agent, role: "operator", entry: null };
  }
  const auth = /^Bearer ([^\s]+)$/i.exec(request.headers.get("Authorization") ?? "");
  const tenant = auth && await db.authenticate(auth[1]);
  if (!tenant) return apiError(401, "unauthenticated", "A server credential is required.");
  if (tenant !== agent) return invisible(); // One deployed agent per tenant, identified by the stored tenant id.
  let assertion: unknown;
  try { assertion = JSON.parse(request.headers.get(viewerHeader) ?? "null"); } catch { /* Invalid assertions fail closed. */ }
  if (!record(assertion) || !isViewerEntry(assertion.entry) || Object.keys(assertion).some(k => k !== "entry" && k !== "viewerRole") ||
    (assertion.viewerRole !== undefined && assertion.viewerRole !== "member" && assertion.viewerRole !== "agentAdmin"))
    return apiError(400, "invalid_viewer", "Supply the verified viewer entry.");
  const role = assertion.viewerRole === "agentAdmin" ? "agentAdmin" : "member";
  if (role === "agentAdmin" && !await db.isConnectorAdmin(tenant, assertion.entry))
    return apiError(403, "forbidden", "This entry cannot use the agent admin view.");
  return { tenant, entry: assertion.entry, role };
}
