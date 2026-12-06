import { parseScope } from "../events";
import { authorizationImpact } from "../workflow-api";
import { apiError, apiJson, invisible, linkIsCurrent, liveViewerAdmin, viewerChatEntry, type ConnectorViewer } from "../connector-viewer";
import { teamWorkflowsEnabled, type Env } from "../env";
import { registry } from "../registry";
import { actingFor } from "../person-identity";
import { grantName } from "./github-grant";
import { verifiedGithubEntry, workflowPlaceVisible } from "./github-viewer";

const pageSize = 20;
const refPattern = /^[0-9a-f]{32}$/;

/** Authorize discovery here and verify the native panel audience at the point of disclosure. */
async function recentAuthorizationUses(env: Env, viewer: ConnectorViewer, link: {id:string; name:string; account:string; binding:string}, visible: (scope: string) => Promise<boolean | "unknown">) {
  if (env.RUN_OUTCOMES !== "record" || !viewer.entry) return [];
  const grant = env.GITHUB_GRANTS.getByName(link.name);
  const snapshot = await grant.consoleRunUses(viewer.tenant, link.id, link);
  if (!snapshot?.items.length) return [];
  const admitted = [];
  const places = new Map<string, boolean>();
  for (const use of snapshot.items) {
    if (parseScope(use.run.scope).tenant !== viewer.tenant) continue;
    if (!places.has(use.run.scope))
      places.set(use.run.scope, (await visible(use.run.scope)) === true);
    if (!places.get(use.run.scope)) continue;
    const panel = await env.BRAIN.getByName(use.run.scope).readTurnPanel(use.run.turn_id, viewer).catch(() => null);
    if (panel) admitted.push(use);
  }
  if (!admitted.length || (viewer.linked && !await linkIsCurrent(env,viewer)) ||
      (viewer.role === "agentAdmin" && !await liveViewerAdmin(env,viewer))) return [];
  const current = await grant.consoleRunUses(viewer.tenant, link.id, link);
  if (!current || current.version !== snapshot.version) return [];
  return admitted.filter(use => current.items.some(row => row.at === use.at &&
    row.run.turn_id === use.run.turn_id && row.run.scope === use.run.scope));
}

export async function githubAuthorizations(request: Request, url: URL, viewer: ConnectorViewer, env: Env, id?: string) {
  if (id !== undefined && !refPattern.test(id)) return invisible();
  const pages = url.searchParams.getAll("page");
  if ([...url.searchParams.keys()].some(k => k !== "page") || pages.length > 1 ||
      (pages.length && (id !== undefined || !/^[1-9]\d{0,6}$/.test(pages[0]))))
    return apiError(400, "invalid_query", "Use a positive page number on the list.");
  const db = registry(env);
  const chat = viewerChatEntry(viewer);
  const who = await verifiedGithubEntry(env, viewer.tenant, chat);
  const ownName = who && await grantName(who);
  if (request.method === "DELETE" && id !== undefined) {
    if (!chat || !who || !ownName) return invisible();
    const tag = request.headers.get("If-Match");
    const key = request.headers.get("Idempotency-Key");
    if (!tag || !key) return apiError(428, "precondition_required", "Supply If-Match and Idempotency-Key.");
    const version = /^"([0-9a-f]{64})"$/.exec(tag)?.[1];
    if (!version || !/^[A-Za-z0-9._:-]{1,128}$/.test(key)) return apiError(400, "invalid_precondition", "Supply one quoted version and a valid idempotency key.");
    const [link] = await db.githubAuthorizationBindings(viewer.tenant, { id, owner: ownName });
    // The owner's DO also knows completed revocations after the index row is removed.
    const owner = env.GITHUB_GRANTS.getByName(ownName);
    const attribution = actingFor(viewer,chat);
    const outcome = await owner.revokeAuthorization({
      id, version, key, who, link, attribution, linkGeneration:viewer.linked?.generation, admin: viewer.role === "agentAdmin",
    });
    if (outcome === "missing") return invisible();
    if (outcome === "changed") return apiError(412, "version_mismatch", "The authorization changed. Read it again.");
    if (outcome === "key_conflict") return apiError(409, "idempotency_conflict", "This key was used for another revocation.");
    return apiJson({ id, state: "revoked", ...outcome });
  }

  const page = Number(pages[0] ?? 1);
  const viewMembers = viewer.role === "agentAdmin";
  const ownerOnly = viewer.role === "member";
  const bindings = ownerOnly && !ownName ? [] : await db.githubAuthorizationBindings(viewer.tenant,
    { id, owner: ownerOnly ? ownName : undefined, offset: (page - 1) * pageSize });
  const projected = await Promise.all(bindings.slice(0, pageSize).map(async link => {
    const authorization = await env.GITHUB_GRANTS.getByName(link.name).authorizationView(
      viewer.tenant, link.id, link, ownName === link.name ? who : undefined, viewMembers);
    if (!authorization) return null;
    if (id === undefined) return {id:link.id,authorization};
    const basis = !teamWorkflowsEnabled(env) ? undefined : await env.GITHUB_GRANTS.getByName(link.name).consoleImpactBasis(viewer.tenant,link);
    const visible = (scope: string) => workflowPlaceVisible(env, parseScope(scope), viewer, who, viewMembers);
    const affects = await authorizationImpact(env,viewer.tenant,basis,visible);
    return {id:link.id,authorization,affects,recentUses:await recentAuthorizationUses(env,viewer,link,visible)};
  }));
  if (id !== undefined) return projected[0] ? apiJson(projected[0]) : invisible();
  return apiJson({ agent: viewer.tenant, connector: "github", can:{viewMembers}, authorizations: projected.filter(row => row !== null),
    nextPage: bindings.length > pageSize ? page + 1 : null });
}
