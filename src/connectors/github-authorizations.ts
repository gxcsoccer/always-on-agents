import { parseScope } from "../events";
import { authorizationImpact } from "../workflow-api";
import { apiError, apiJson, invisible, linkIsCurrent, liveViewerAdmin, viewerChatEntry, type ConnectorViewer } from "../connector-viewer";
import { teamWorkflowsEnabled, type Env } from "../env";
import { registry } from "../registry";
import { actingFor } from "../person-identity";
import { grantName } from "./github-grant";
import { linkedGroupVisible, verifiedGithubEntry } from "./github-viewer";

const pageSize = 20;
const refPattern = /^[0-9a-f]{32}$/;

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
      id, version, key, who, link, attribution, linkGeneration:viewer.linked?.generation,
    });
    if (outcome === "missing" || (viewer.linked && !await linkIsCurrent(env,viewer))) return invisible();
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
    const basis = !teamWorkflowsEnabled(env) || viewer.role === "operator" ? undefined : await env.GITHUB_GRANTS.getByName(link.name).consoleImpactBasis(viewer.tenant,link);
    const visible = viewer.linked && !viewMembers
      ? (scope: string) => linkedGroupVisible(env, parseScope(scope), who)
      : undefined;
    return {id:link.id,authorization,affects:await authorizationImpact(env,viewer.tenant,basis,visible)};
  }));
  if (viewer.linked && !await linkIsCurrent(env,viewer)) return invisible();
  if (viewMembers && !await liveViewerAdmin(env,viewer))
    return apiError(403, "forbidden", "This entry cannot use the agent admin view.");
  if (id !== undefined) return projected[0] ? apiJson(projected[0]) : invisible();
  return apiJson({ agent: viewer.tenant, connector: "github", can:{viewMembers}, authorizations: projected.filter(row => row !== null),
    nextPage: bindings.length > pageSize ? page + 1 : null });
}
