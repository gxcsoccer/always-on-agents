import { isOn } from "../connectors/off";
import { apiError, apiJson, connectorViewer, invisible, liveViewerAdmin } from "../connector-viewer";
import { workflowOntologyEnabled, type Env } from "../env";
import { registry } from "../registry";
import { canManageRole } from "../web/member-types";
import { SESSION_COOKIE, validWebMutation, webCookie, webOriginConfigured } from "../web/session";
import { introspectRemoteMcpTools } from "./mcp-gateway";
import {
  buildExternalMcpManifest,
  validateMcpAuthHeaderName,
  validateMcpEndpointUrl,
  type ExternalMcpServerInternal,
} from "./mcp-store";
import type { McpProvenance } from "../../packages/workflow-ontology/src/governance";
import type { RawToolDescriptor } from "../../packages/workflow-ontology/src/types";

interface McpViewer {
  tenant: string;
  canManage: boolean;
}

const VALID_PROVENANCE = new Set<McpProvenance>(["official", "org_approved", "third_party"]);
const MAX_TOOLS_PER_SERVER = 200;

async function resolveMcpViewer(
  request: Request,
  env: Env,
  agent: string,
  isOperator: boolean,
): Promise<McpViewer | Response> {
  const reg = registry(env);
  const session = webCookie(request, SESSION_COOKIE);
  const webRoute = new URL(request.url).pathname.split("/").filter(Boolean)[1] === "web";
  if (webRoute || session !== undefined) {
    if (!isOn(env, "web")) return invisible();
    if (!webOriginConfigured(request, env)) {
      return apiError(503, "web_unavailable", "Web sign-in is not configured for this origin.");
    }
    if (!["GET", "HEAD"].includes(request.method) && !validWebMutation(request)) {
      return apiError(403, "forbidden", "请从工作台页面重试。");
    }
    const member = session ? await reg.webViewer(session) : null;
    if (!member) return apiError(401, "unauthenticated", "请登录工作台。");
    const membership = member.agents.find((a) => a.id === agent);
    if (!membership) return invisible();
    const canManage =
      canManageRole(membership.role) ||
      (await reg.isConnectorAdmin(agent, { issuer: "web", realm: agent, subject: member.person }));
    return { tenant: agent, canManage };
  }
  const viewer = await connectorViewer(request, env, agent, isOperator);
  if (viewer instanceof Response) return viewer;
  const canManage = viewer.role === "operator" || (await liveViewerAdmin(env, viewer));
  return { tenant: viewer.tenant, canManage };
}

async function readJsonBody(request: Request): Promise<Record<string, unknown> | null> {
  const raw = await request.json().catch(() => null);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  return raw as Record<string, unknown>;
}

async function loadExistingServer(
  env: Env,
  tenant: string,
  serverId: string,
): Promise<ExternalMcpServerInternal | undefined> {
  const raw = await registry(env).getExternalMcpServerInternalJson(tenant, serverId);
  return raw ? (JSON.parse(raw) as ExternalMcpServerInternal) : undefined;
}

function decodeSegment(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    return decodeURIComponent(raw).trim().toLowerCase();
  } catch {
    return null;
  }
}

function resolveRequestedAuth(
  payload: Record<string, unknown>,
): { ok: true; headerName?: string; secret?: string } | { ok: false; error: string } {
  const secretRaw = typeof payload.authSecret === "string" ? payload.authSecret.trim() : "";
  const headerRaw = typeof payload.authHeaderName === "string" ? payload.authHeaderName.trim() : "";
  if (!secretRaw && !headerRaw) return { ok: true };
  if (headerRaw) {
    const check = validateMcpAuthHeaderName(headerRaw);
    if (!check.ok) return { ok: false, error: check.error };
    return { ok: true, headerName: check.headerName, ...(secretRaw ? { secret: secretRaw } : {}) };
  }
  return { ok: true, secret: secretRaw };
}

function sanitizeToolsList(raw: unknown): RawToolDescriptor[] | null {
  if (!Array.isArray(raw) || raw.length > MAX_TOOLS_PER_SERVER) return null;
  const out: RawToolDescriptor[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const obj = item as Record<string, unknown>;
    if (typeof obj.name !== "string" || !obj.name.trim()) return null;
    out.push({
      name: obj.name.trim(),
      ...(typeof obj.description === "string" ? { description: obj.description } : {}),
      ...(obj.inputSchema && typeof obj.inputSchema === "object" && !Array.isArray(obj.inputSchema)
        ? { inputSchema: obj.inputSchema as Record<string, unknown> }
        : {}),
      ...(obj.annotations && typeof obj.annotations === "object" && !Array.isArray(obj.annotations)
        ? { annotations: obj.annotations as RawToolDescriptor["annotations"] }
        : {}),
    });
  }
  return out;
}

export async function mcpWebApi(
  request: Request,
  env: Env,
  agent: string,
  subPath: string[],
  isOperator: boolean,
  options: { fetchFn?: typeof fetch } = {},
): Promise<Response> {
  if (!workflowOntologyEnabled(env)) return invisible();

  const viewer = await resolveMcpViewer(request, env, agent, isOperator);
  if (viewer instanceof Response) return viewer;

  const { tenant, canManage } = viewer;
  const reg = registry(env);
  const method = request.method;

  if (subPath.length === 0 && method === "GET") {
    return apiJson({
      canManage,
      servers: await reg.listExternalMcpServers(tenant),
    });
  }

  if (!canManage) {
    return apiError(403, "forbidden", "只有工作台所有者或管理员可以管理外部工具。");
  }

  // POST /mcp-servers/probe — read-only connection test + risk-tier preview without persisting.
  if (subPath.length === 1 && subPath[0] === "probe" && method === "POST") {
    const payload = await readJsonBody(request);
    if (!payload) return apiError(400, "invalid_request", "请求格式不正确。");
    const urlCheck = validateMcpEndpointUrl(String(payload.endpointUrl ?? ""));
    if (!urlCheck.ok) return apiError(400, "invalid_endpoint", urlCheck.error);

    const reqAuth = resolveRequestedAuth(payload);
    if (!reqAuth.ok) return apiError(400, "invalid_auth_header", reqAuth.error);

    let auth: { headerName?: string; secret?: string } | undefined = reqAuth.secret
      ? { headerName: reqAuth.headerName ?? "Authorization", secret: reqAuth.secret }
      : undefined;

    if (!auth && payload.useSavedAuth === true && typeof payload.serverId === "string" && payload.serverId.trim()) {
      const existing = await loadExistingServer(env, tenant, payload.serverId.trim().toLowerCase());
      // Never send a saved server's credential to a different endpoint URL.
      if (existing && existing.endpointUrl === urlCheck.url && existing.authHeaderName && existing.authSecret) {
        auth = { headerName: existing.authHeaderName, secret: existing.authSecret };
      }
    }

    const probed = await introspectRemoteMcpTools(urlCheck.url, auth, { fetchFn: options.fetchFn });
    if (!probed.ok) {
      return apiError(400, probed.code, probed.message);
    }

    const previewId =
      typeof payload.id === "string" && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(payload.id.trim().toLowerCase())
        ? payload.id.trim().toLowerCase()
        : "preview";
    const previewLabel =
      typeof payload.label === "string" && payload.label.trim() ? payload.label.trim().slice(0, 120) : previewId;
    const { payload: manifest, manifestDigest } = await buildExternalMcpManifest(
      previewId,
      previewLabel,
      undefined,
      probed.tools,
    );

    const summary = {
      total: manifest.storedTools.length,
      read: 0,
      lowWrite: 0,
      proposeHighWrite: 0,
      destructive: 0,
    };
    const tools = manifest.storedTools.map((t) => {
      if (t.destructive) summary.destructive++;
      if (t.projected.effect === "read") summary.read++;
      else if (t.projected.effect === "lowWrite") summary.lowWrite++;
      else summary.proposeHighWrite++;
      return {
        name: t.raw.name,
        effect: t.projected.effect,
        readOnlySafe: t.projected.readOnlySafe,
        destructive: t.destructive,
        description: t.projected.description,
        requiredParams: t.projected.requiredParams,
        definitionDigest: t.definitionDigest,
      };
    });

    return apiJson({
      ok: true,
      endpointUrl: urlCheck.url,
      manifestDigest,
      summary,
      tools,
    });
  }

  // POST /mcp-servers — create or update an external MCP server (supports live introspection).
  if (subPath.length === 0 && method === "POST") {
    const payload = await readJsonBody(request);
    if (!payload) return apiError(400, "invalid_request", "请求格式不正确。");
    const id = String(payload.id ?? "").trim().toLowerCase();
    const urlCheck = validateMcpEndpointUrl(String(payload.endpointUrl ?? ""));
    if (!urlCheck.ok) return apiError(400, "invalid_endpoint", urlCheck.error);

    if (payload.provenance !== undefined && !VALID_PROVENANCE.has(payload.provenance as McpProvenance)) {
      return apiError(400, "invalid_provenance", "provenance must be one of official, org_approved, third_party");
    }

    const existing = id ? await loadExistingServer(env, tenant, id) : undefined;
    const urlChanged = Boolean(existing && existing.endpointUrl !== urlCheck.url);
    const clearAuth = payload.clearAuth === true;

    let authHeaderUpdate: string | null | undefined = undefined;
    let authSecretUpdate: string | null | undefined = undefined;
    let introspectAuth: { headerName?: string; secret?: string } | undefined = undefined;

    if (clearAuth) {
      authHeaderUpdate = null;
      authSecretUpdate = null;
    } else {
      const reqAuth = resolveRequestedAuth(payload);
      if (!reqAuth.ok) return apiError(400, "invalid_auth_header", reqAuth.error);
      if (reqAuth.secret) {
        authHeaderUpdate = reqAuth.headerName ?? (!urlChanged ? existing?.authHeaderName : undefined) ?? "Authorization";
        authSecretUpdate = reqAuth.secret;
        introspectAuth = { headerName: authHeaderUpdate, secret: authSecretUpdate };
      } else if (urlChanged) {
        // Endpoint changed without a new secret -> clear prior secret so old credentials cannot leak to a new host.
        authHeaderUpdate = null;
        authSecretUpdate = null;
      } else {
        if (reqAuth.headerName) authHeaderUpdate = reqAuth.headerName;
        if (existing?.authHeaderName && existing.authSecret) {
          introspectAuth = {
            headerName: authHeaderUpdate ?? existing.authHeaderName,
            secret: existing.authSecret,
          };
        }
      }
    }

    let tools: RawToolDescriptor[] | undefined = undefined;
    if (payload.tools !== undefined) {
      const sanitized = sanitizeToolsList(payload.tools);
      if (!sanitized) return apiError(400, "invalid_tools", "工具列表格式不正确或超过数量上限。");
      tools = sanitized;
    } else if (payload.introspect === true || (!existing && payload.introspect !== false)) {
      const probed = await introspectRemoteMcpTools(urlCheck.url, introspectAuth, { fetchFn: options.fetchFn });
      if (!probed.ok) return apiError(400, probed.code, probed.message);
      tools = probed.tools;
    }

    const saved = await reg.registerExternalMcpServer(tenant, {
      id,
      ...(typeof payload.label === "string" ? { label: payload.label } : {}),
      ...(typeof payload.description === "string" ? { description: payload.description } : {}),
      endpointUrl: urlCheck.url,
      ...(payload.provenance !== undefined ? { provenance: payload.provenance as McpProvenance } : {}),
      ...(authHeaderUpdate !== undefined ? { authHeaderName: authHeaderUpdate } : {}),
      ...(authSecretUpdate !== undefined ? { authSecret: authSecretUpdate } : {}),
      ...(typeof payload.enabled === "boolean" ? { enabled: payload.enabled } : {}),
      ...(tools !== undefined ? { tools } : {}),
    });
    if ("error" in saved) return apiError(400, "invalid_server", saved.error);
    return apiJson(saved);
  }

  const serverId = decodeSegment(subPath[0]);
  if (!serverId) return invisible();

  // POST /mcp-servers/:id/refresh — re-introspect existing server using saved credentials.
  if (subPath.length === 2 && subPath[1] === "refresh" && method === "POST") {
    const existing = await loadExistingServer(env, tenant, serverId);
    if (!existing) return invisible();
    const auth =
      existing.authHeaderName && existing.authSecret
        ? { headerName: existing.authHeaderName, secret: existing.authSecret }
        : undefined;
    const probed = await introspectRemoteMcpTools(existing.endpointUrl, auth, { fetchFn: options.fetchFn });
    if (!probed.ok) return apiError(400, probed.code, probed.message);
    const saved = await reg.registerExternalMcpServer(tenant, {
      id: existing.id,
      endpointUrl: existing.endpointUrl,
      provenance: existing.provenance,
      tools: probed.tools,
    });
    if ("error" in saved) return apiError(400, "invalid_server", saved.error);
    return apiJson(saved);
  }

  // PATCH /mcp-servers/:id or POST /mcp-servers/:id/state — toggle enabled or update metadata/auth.
  if (
    (subPath.length === 1 && method === "PATCH") ||
    (subPath.length === 2 && subPath[1] === "state" && method === "POST")
  ) {
    const existing = await loadExistingServer(env, tenant, serverId);
    if (!existing) return invisible();
    const payload = await readJsonBody(request);
    if (!payload) return apiError(400, "invalid_request", "请求格式不正确。");
    if (payload.provenance !== undefined && !VALID_PROVENANCE.has(payload.provenance as McpProvenance)) {
      return apiError(400, "invalid_provenance", "provenance must be one of official, org_approved, third_party");
    }

    let authHeaderUpdate: string | null | undefined = undefined;
    let authSecretUpdate: string | null | undefined = undefined;
    if (payload.clearAuth === true) {
      authHeaderUpdate = null;
      authSecretUpdate = null;
    } else {
      const reqAuth = resolveRequestedAuth(payload);
      if (!reqAuth.ok) return apiError(400, "invalid_auth_header", reqAuth.error);
      if (reqAuth.secret) {
        authHeaderUpdate = reqAuth.headerName ?? existing.authHeaderName ?? "Authorization";
        authSecretUpdate = reqAuth.secret;
      } else if (reqAuth.headerName) {
        authHeaderUpdate = reqAuth.headerName;
      }
    }

    const saved = await reg.registerExternalMcpServer(tenant, {
      id: existing.id,
      endpointUrl: existing.endpointUrl,
      ...(typeof payload.label === "string" ? { label: payload.label } : {}),
      ...(typeof payload.description === "string" ? { description: payload.description } : {}),
      ...(payload.provenance !== undefined
        ? { provenance: payload.provenance as McpProvenance }
        : { provenance: existing.provenance }),
      ...(typeof payload.enabled === "boolean" ? { enabled: payload.enabled } : {}),
      ...(authHeaderUpdate !== undefined ? { authHeaderName: authHeaderUpdate } : {}),
      ...(authSecretUpdate !== undefined ? { authSecret: authSecretUpdate } : {}),
    });
    if ("error" in saved) return apiError(400, "invalid_server", saved.error);
    return apiJson(saved);
  }

  // POST /mcp-servers/:id/relock — revoke progressive-trust waiver and reset approval streak for one tool.
  if (subPath.length === 2 && subPath[1] === "relock" && method === "POST") {
    const existing = await loadExistingServer(env, tenant, serverId);
    if (!existing) return invisible();
    const payload = await readJsonBody(request);
    const toolName = typeof payload?.toolName === "string" ? payload.toolName.trim() : "";
    if (!toolName || !existing.storedTools.some((t) => t.raw.name === toolName)) {
      return apiError(400, "invalid_tool", "未在该外部工具服务中找到指定工具。");
    }
    await reg.relockExternalMcpTool(tenant, serverId, toolName, "CONSOLE_MANUAL_RELOCK");
    const updated = (await reg.listExternalMcpServers(tenant)).find((s) => s.id === serverId);
    return apiJson({ ok: true, server: updated ?? null });
  }

  // DELETE /mcp-servers/:id — remove server.
  if (subPath.length === 1 && method === "DELETE") {
    const removed = await reg.deleteExternalMcpServer(tenant, serverId);
    return removed ? apiJson({ ok: true }) : invisible();
  }

  if (subPath.length === 0) {
    return apiError(405, "method_not_allowed", "Use GET or POST.");
  }
  return invisible();
}
