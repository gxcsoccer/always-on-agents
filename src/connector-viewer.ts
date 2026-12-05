import type { Entry } from "./connectors/declarations";
import type { Env } from "./env";
import { registry } from "./registry";
import { verifiedGithubEntry } from "./connectors/github-viewer";
import { actingFor, resolveViewerEntries, type LookupViewerLink, type ViewerIdentity } from "./person-identity";
import { liveLinkGeneration, viewerLinkLookup } from "./person-links/lookup";
import { isOn } from "./connectors/off";
import { SESSION_COOKIE, validWebMutation, webCookie, webOriginConfigured } from "./web/session";

export type ConnectorViewer = ViewerIdentity & { tenant: string; role: "member" | "agentAdmin" | "operator"; adminViaLink?: true };
/** The chat account may supply evidence for a read, or ownership for a stop/revoke. */
export function viewerChatEntry(viewer: ConnectorViewer): Entry | null {
  if (viewer.entry?.issuer === "feishu") return viewer.entry;
  return viewer.linked?.entry.issuer === "feishu" ? viewer.linked.entry : null;
}

export async function linkIsCurrent(env: Env, viewer: ConnectorViewer): Promise<boolean> {
  return !!viewer.entry && !!viewer.linked &&
    await liveLinkGeneration(env, viewer.tenant, viewer.entry) === viewer.linked.generation;
}

export async function liveViewerAdmin(env: Env, viewer: ConnectorViewer, current = linkIsCurrent): Promise<boolean> {
  if (viewer.role !== "agentAdmin" || !viewer.entry) return false;
  const admin = viewer.adminViaLink ? viewer.linked?.entry : viewer.entry;
  return !!admin && await registry(env).isConnectorAdmin(viewer.tenant, admin) &&
    (!viewer.adminViaLink || await current(env, viewer));
}

export function adminAttribution(viewer: ConnectorViewer, actor: Entry) {
  return viewer.adminViaLink && viewer.linked ? actingFor(viewer, viewer.linked.entry) : {actor};
}

/** Construct once for all the places that contribute to one workflow page. */
export async function workflowViewer(env: Env, viewer: ConnectorViewer) {
  const chat = viewerChatEntry(viewer);
  return {viewer, chat, admin:viewer.role === "agentAdmin", who:await verifiedGithubEntry(env, viewer.tenant, chat)};
}
export type WorkflowViewer = Awaited<ReturnType<typeof workflowViewer>>;

export const viewerHeader = "X-Aoa-Viewer";

export function apiJson(data: unknown, status = 200): Response {
  return Response.json(data, { status, headers: { "cache-control": "private, no-store", "vary": "Authorization, Cookie, X-Aoa-Viewer" } });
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

async function webSessionViewer(db: ReturnType<typeof registry>, agent: string, session: string | undefined, lookupViewerLink?: LookupViewerLink): Promise<ConnectorViewer | Response> {
  const member = session && await db.webViewer(session);
  if (!member) return apiError(401, "unauthenticated", "Sign in to the workbench.");
  if (!member.agents.some(a => a.id === agent)) return invisible();
  return webEntryViewer(db,agent,{ issuer: "web", realm: agent, subject: member.person },lookupViewerLink);
}

export async function webEntryViewer(db: Pick<ReturnType<typeof registry>,"isConnectorAdmin">, agent: string, primary: Entry, lookupViewerLink?: LookupViewerLink): Promise<ConnectorViewer> {
  const [entry, linked] = await resolveViewerEntries(agent, primary, lookupViewerLink);
  const nativeAdmin = await db.isConnectorAdmin(agent, entry);
  const inherited = !nativeAdmin && linked && await db.isConnectorAdmin(agent, linked.entry);
  return { tenant: agent, entry, ...(linked && {linked}), ...(inherited && {adminViaLink:true}),
    role: nativeAdmin || inherited ? "agentAdmin" : "member" };
}

/** Tenant keys belong to a trusted backend. It attests the signed-in entry. An
 * admin assertion only selects privileges recorded for that exact entry by the operator. */
export async function connectorViewer(request: Request, env: Env, agent: string, isOperator: boolean, lookupViewerLink?: LookupViewerLink): Promise<ConnectorViewer | Response> {
  const db = registry(env);
  const session = webCookie(request, SESSION_COOKIE);
  const webRoute = new URL(request.url).pathname.split("/").filter(Boolean)[1] === "web";
  if (webRoute || session !== undefined) {
    if (!isOn(env, "web")) return invisible();
    if (!webOriginConfigured(request, env)) return apiError(503, "web_unavailable", "Web sign-in is not configured for this origin.");
    if (!["GET", "HEAD"].includes(request.method) && !validWebMutation(request))
      return apiError(403, "forbidden", "Submit this request from the workbench.");
    return webSessionViewer(db, agent, session, lookupViewerLink ?? viewerLinkLookup(env));
  }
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
