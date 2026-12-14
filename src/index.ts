import { oauthCallback } from "./person-links/oauth-http";
import { workspacePageAgent, matchConsoleRoute } from "./web/console-routes";
/**
 * The Worker entry: a stateless ingress. It authenticates, works out which tenant and scope a
 * request belongs to, and hands it to that scope's Brain. It holds no state and does no work itself,
 * so it can answer webhooks quickly.
 */
import { connector, connectors, isOn } from "./connectors";
import { apiError, apiJson, connectorViewer, invisible, isViewerEntry } from "./connector-viewer";
import { githubAuthorizations } from "./connectors/github-authorizations";
import { runPanelRoute } from "./run-panel-route";
import { directoryPilot, worksMode } from "./channel-directory-config";
import { directoryRoute } from "./channel-directory-route";
import { stopTimerApi, workflowsApi } from "./workflow-api";
import { githubReadiness } from "./connectors/github-readiness";
import { timerStopEnabled, workflowOntologyEnabled, type Env } from "./env";
import { registry } from "./registry";
import type { ExternalMcpServerInternal } from "./ontology/mcp-store";
import {
  handleScopedGatewayRpc,
  introspectRemoteMcpTools,
  signExecutionBundle,
  verifyExecutionBundle,
  type AgentExecutionBundle,
  type GatewayJsonRpcRequest,
  type ScopedBundleTool,
} from "./ontology/mcp-gateway";
import { mcpWebApi } from "./ontology/mcp-web-api";
import { mcpWorkflowWebApi } from "./ontology/mcp-workflow-web-api";
import { parseMemberChange } from "./web/members";
import { DEFAULT_LIMITS, LEAST, MODEL_CALL_RESERVE, MOST } from "./limits";

export { BrainAgent } from "./brain/agent";
export { Registry } from "./registry";
export { FeishuGrant } from "./connectors/feishu-grant";
export { DoubaoGrant } from "./connectors/doubao";
export { GithubGrant } from "./connectors/github-grant";
export { FeishuLink } from "./connectors/feishu-link";
export { Outbound } from "./workers/sandbox/outbound";
export { DirectoryBackupGateway, TaskSandbox } from "./workers/sandbox/task";

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname.split("/").filter(Boolean);
    try {
      if (url.pathname === "/healthz") return json({ ok: true });
      if (url.pathname === "/v1/identity/feishu/oauth/callback") return await oauthCallback(request,env);
      const knownPage = matchConsoleRoute(url.pathname);
      const missingPage = !knownPage && workspacePageAgent(url.pathname) && acceptsHtml(request);
      if (env.ASSETS && (request.method === "GET" || request.method === "HEAD") && (knownPage || missingPage)) {
        // Each release names a different script. An old shell validator must not select a
        // 304 for the new deep link, or the browser can request a bundle that was retired.
        const asset = await env.ASSETS.fetch(new Request(new URL("/", url), { method: request.method }));
        const shell = new Response(asset.body, missingPage && asset.ok ? { status: 404, headers: asset.headers } : asset);
        if (missingPage) shell.headers.append("Vary", "Accept");
        shell.headers.set("Cache-Control", "no-store");
        shell.headers.delete("ETag");
        shell.headers.delete("Last-Modified");
        return shell;
      }
      if (path[0] !== "v1") return json({ error: "not found" }, 404);

      const directoryBase = path[1] === "web" && path[2] === "agents" ? 3 : path[1] === "agents" ? 2 : -1;
      const collection = path[directoryBase + 1];
      if (directoryBase > 0 && path.length === directoryBase + 2 && (collection === "places" || collection === "bindings") &&
          directoryPilot(env,path[directoryBase])?.mode === "read") {
        try { return await directoryRoute(request,env,path[directoryBase],collection); }
        catch { return apiJson({error:"temporarily_unavailable"},503); }
      }
      if (directoryBase > 0 && collection === "places" && path.length === directoryBase + 4 &&
          path[directoryBase + 3] === "messages") {
        const pilot = directoryPilot(env,path[directoryBase]);
        if (pilot?.mode === "read" && pilot.groupMessages) {
          try { return await directoryRoute(request, env, path[directoryBase], "messages", path[directoryBase + 2]); }
          catch { return apiJson({error:"temporarily_unavailable"},503); }
        }
      }
      if (directoryBase > 0 && collection === "workflows" && path.length === directoryBase + 2 && url.searchParams.has("place")) {
        if (directoryPilot(env, path[directoryBase])?.mode !== "read") return apiJson({ error: "unavailable" }, 404);
        try { return await directoryRoute(request, env, path[directoryBase], "workflows"); }
        catch { return apiJson({ error: "temporarily_unavailable" }, 503); }
      }
      if (directoryBase>0 && collection==="works" && ((path.length===directoryBase+2 && url.searchParams.get("view")==="all") ||
          (path.length===directoryBase+3 && path[directoryBase+2]==="badge"))) {
        if (directoryPilot(env,path[directoryBase])?.mode!=="read" || worksMode(env,path[directoryBase])!=="read")
          return apiJson({error:"unavailable"},404);
        try {return await directoryRoute(request,env,path[directoryBase],path.length===directoryBase+2?"works":"badge");}
        catch {return apiJson({error:"temporarily_unavailable"},503);}
      }
      if (directoryBase === 3 && collection === "timers" && path.length === 7 && path[6] === "stop") {
        if (!timerStopEnabled(env, path[3])) return invisible();
        try {
          const viewer = await connectorViewer(request, env, path[3], false);
          if (viewer instanceof Response) return viewer;
          return await stopTimerApi(request, viewer, env, path[5]);
        } catch { return apiError(503,"temporarily_unavailable","Timer information is temporarily unavailable."); }
      }
      // Both URL forms use the same handlers. Keep the original request for authentication.
      if (path[1] === "web" && path[2] === "agents" && ["connectors", "workflows", "runs", "mcp-servers", "mcp-workflows"].includes(path[4]))
        path.splice(1, 1);
      if (path[1] === "admin") {
        if (!env.ADMIN_KEY || !(await sameSecret(bearer(request), env.ADMIN_KEY))) return json({ error: "missing or wrong admin key" }, 401);
        // Awaited here, so that something going wrong in it is answered as that below, not left to the platform.
        return await admin(request, env, path.slice(2), url);
      }
      if (path[1] === "agents" && path[3] === "runs" && (path.length === 5 || (path.length === 6 && ["stop","technical"].includes(path[5])))) {
        try {
          return await runPanelRoute(request,env,path[2],path[4],path[5] === "stop",path[5] === "technical");
        } catch {
          return apiError(503,"temporarily_unavailable","Run information is temporarily unavailable.");
        }
      }
      if (path[1] === "agents" && path[3] === "workflows") {
        try {
          const viewer = await connectorViewer(request,env,path[2],false);
          if (viewer instanceof Response) return viewer;
          return await workflowsApi(request,url,viewer,env,path.slice(4));
        } catch {
          return apiError(503,"temporarily_unavailable","Workflow information is temporarily unavailable.");
        }
      }
      if (path[1] === "agents" && path[3] === "mcp-servers") {
        try {
          const operator =
            /^Bearer /i.test(request.headers.get("authorization") ?? "") &&
            !!env.ADMIN_KEY &&
            (await sameSecret(bearer(request), env.ADMIN_KEY));
          return await mcpWebApi(request, env, path[2], path.slice(4), operator);
        } catch {
          return apiError(503, "temporarily_unavailable", "外部工具服务暂时不可用，请稍后重试。");
        }
      }
      if (path[1] === "agents" && path[3] === "mcp-workflows") {
        try {
          const operator =
            /^Bearer /i.test(request.headers.get("authorization") ?? "") &&
            !!env.ADMIN_KEY &&
            (await sameSecret(bearer(request), env.ADMIN_KEY));
          return await mcpWorkflowWebApi(request, env, path[2], path.slice(4), operator);
        } catch {
          return apiError(503, "temporarily_unavailable", "工作流服务暂时不可用，请稍后重试。");
        }
      }
      if (path[1] === "agents" && path[3] === "connectors") {
        const readiness = path[5] === "readiness" && path.length === 6;
        const authorizations = path[5] === "authorizations" && (path.length === 6 || path.length === 7);
        if ((!readiness && !authorizations) || path[4] !== "github" || !isOn(env, "github")) return invisible();
        const detail = authorizations && path.length === 7;
        if (request.method !== "GET" && !(detail && request.method === "DELETE"))
          return apiError(405, "method_not_allowed", detail ? "Use GET or DELETE." : "Use GET.");
        try {
          const operator = /^Bearer /i.test(request.headers.get("authorization") ?? "") && !!env.ADMIN_KEY && await sameSecret(bearer(request), env.ADMIN_KEY);
          const viewer = await connectorViewer(request, env, path[2], operator);
          if (viewer instanceof Response) return viewer;
          return readiness ? await githubReadiness(url, viewer, env) : await githubAuthorizations(request, url, viewer, env, path[6]);
        } catch {
          return apiError(503, "temporarily_unavailable", "Connector information is temporarily unavailable.");
        }
      }
      if (path[1] === "mcp" && path[2] === "gateway" && path.length === 3) {
        if (!workflowOntologyEnabled(env)) return json({ error: "not found" }, 404);
        if (request.method !== "POST") return json({ error: "use POST" }, 405);
        const secret = env.GRANTS_KEY || env.ADMIN_KEY || "";
        const verified = await verifyExecutionBundle(bearer(request), secret);
        if (!verified.ok) return json({ error: verified.error }, 401);
        let msg: GatewayJsonRpcRequest;
        try {
          msg = (await request.json()) as GatewayJsonRpcRequest;
        } catch {
          return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400);
        }
        const reg = registry(env);
        const reply = await handleScopedGatewayRpc(msg, verified.bundle, {
          getServer: async (t, sid) => {
            const raw = await reg.getExternalMcpServerInternalJson(t, sid);
            return raw ? (JSON.parse(raw) as ExternalMcpServerInternal) : undefined;
          },
          getTrust: (t, sid, tool) => reg.getExternalMcpToolTrust(t, sid, tool),
          relockTool: (t, sid, tool, reason) => reg.relockExternalMcpTool(t, sid, tool, reason),
        });
        return reply === null ? new Response(null, { status: 204 }) : json(reply);
      }
      // Everything else under /v1/<name>/ belongs to the connector of that name.
      const owner = connector(path[1] ?? "");
      if (owner?.http && isOn(env, owner.name)) return await owner.http(request, env, path.slice(2), { defer: (work) => ctx.waitUntil(work) });
      return json({ error: "not found" }, 404);
    } catch (err) {
      console.log(JSON.stringify({ request_failed: String(err), path: url.pathname }));
      return json({ error: err instanceof Error ? err.message : String(err) }, 500);
    }
  },
  /** Every minute: each connector's own upkeep. One failing does not stop the others. */
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    for (const each of connectors) {
      if (each.scheduled && isOn(env, each.name)) ctx.waitUntil(each.scheduled(env).catch((err) => console.log(JSON.stringify({ scheduled_failed: String(err).slice(0, 300), connector: each.name }))));
    }
  },
} satisfies ExportedHandler<Env>;

function acceptsHtml(request: Request): boolean {
  let html = 0;
  let json = 0;
  for (const range of (request.headers.get("Accept") ?? "").toLowerCase().split(",")) {
    const [type, ...options] = range.trim().split(/\s*;\s*/);
    const q = Number(options.find((option) => option.startsWith("q="))?.slice(2) ?? 1);
    if (q > 0 && q <= 1) {
      if (type === "text/html") html = Math.max(html, q);
      if (type === "application/json") json = Math.max(json, q);
    }
  }
  return html > 0 && html >= json;
}

async function admin(request: Request, env: Env, path: string[], url: URL): Promise<Response> {
  const method = request.method;
  const body = async () => ((await request.json().catch(() => ({}))) ?? {}) as Record<string, any>;

  if (method === "GET" && path.length === 2 && path[0] === "registry" && path[1] === "status")
    return apiJson(await registry(env).status());

  if (path.length === 3 && path[0] === "tenants" && path[2] === "connector-admins" && method === "PUT") {
    if (!await registry(env).hasConnectorAgent(path[1])) return invisible();
    const payload = await body();
    if (Object.keys(payload).length !== 1 || !Array.isArray(payload.entries) || payload.entries.length > 100 || !payload.entries.every(isViewerEntry))
      return apiError(400, "invalid_entries", "Supply at most 100 verified entries.");
    await registry(env).setConnectorAdmins(path[1], payload.entries);
    return apiJson({ updated: true });
  }
  if (path.length === 3 && path[0] === "tenants" && path[2] === "web-members" && (method === "GET" || method === "POST")) {
    if (!env.WEB_GOOGLE_CLIENT_ID || !env.PUBLIC_ORIGIN || !isOn(env, "web")) return json({ error: "web sign-in is not configured" }, 503);
    const change = method === "POST" ? parseMemberChange(await body()) : undefined;
    if (change === null) return json({ error: "invalid member action, Gmail or role" }, 400);
    const result = await registry(env).adminWebMembers(path[1], change);
    return Response.json("error" in result ? { error: result.error } : result.directory, {
      status: "error" in result ? result.status : 200, headers: { "Cache-Control": "no-store" },
    });
  }
  if (path[0] === "tenants" && path.length === 3 && path[2] === "web-owner-invitation" && method === "POST") {
    const { email } = await body();
    if (!env.PUBLIC_ORIGIN || !env.WEB_GOOGLE_CLIENT_ID || !isOn(env, "web")) return json({ error: "web sign-in is not configured" }, 503);
    if (typeof email !== "string" || email.length > 254 || !/^[a-z0-9.+_-]+@gmail\.com$/i.test(email)) return json({ error: "the pilot owner needs a Gmail address" }, 400);
    const token = await registry(env).inviteWebOwner(path[1], email);
    if (!token) return json({ error: "tenant missing or already claimed" }, 409);
    const invite = new URL("/", env.PUBLIC_ORIGIN);
    invite.hash = "invite=" + token;
    return Response.json({ invitation: invite.href }, { status: 201, headers: { "Cache-Control": "no-store" } });
  }
  if (path[0] === "tenants" && path.length === 1 && method === "POST") {
    const { id, name } = await body();
    return json(await registry(env).createTenant(String(id ?? ""), String(name ?? id ?? "")), 201);
  }
  // What a tenant may use: read, and set by figure (null: back to the default; not named: left as it is).
  // With it: which of the figures were set for this tenant, the defaults, and the most each may be.
  if (path[0] === "tenants" && path[2] === "limits" && path.length === 3) {
    const told = (found: { limits: unknown; overrides: unknown }) => json({ ...found, defaults: DEFAULT_LIMITS, least: LEAST, most: MOST, least_tenant_daily_tokens: MODEL_CALL_RESERVE });
    if (method === "GET") {
      const found = await registry(env).limits(path[1]);
      return found ? told(found) : json({ error: "no such tenant" }, 404);
    }
    if (method === "PUT" || method === "POST" || method === "PATCH") {
      // Not what `body` makes of it: a body that cannot be read, or is not an object, is a mistake and changes nothing.
      const change = (await request.json().catch(() => undefined)) as unknown;
      if (change === undefined || change === null || typeof change !== "object" || Array.isArray(change)) return json({ error: "limits are given as a JSON object of figures" }, 400);
      const made = await registry(env).setLimits(path[1], change);
      return "error" in made ? json({ error: made.error }, made.missing ? 404 : 400) : told(made);
    }
  }
  // Whom of whoever runs this service a card is put before when the GitHub App itself lacks something (#223): may be nobody.
  if (path[0] === "operator-contacts" && path.length === 1) {
    if (method === "GET") return json({ contacts: await registry(env).operatorContacts() });
    if (method === "POST" || method === "PUT") {
      const { contacts } = await body();
      if (!Array.isArray(contacts)) return json({ error: "contacts is a list of { connector: \"feishu\", app_id, open_id }" }, 400);
      try {
        await registry(env).setOperatorContacts(contacts.map((each: any) => ({ connector: String(each?.connector ?? "feishu"), app_id: String(each?.app_id ?? ""), open_id: String(each?.open_id ?? "") })));
      } catch (err) {
        return json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
      return json({ contacts: await registry(env).operatorContacts() });
    }
  }
  // What the branches the tenant's sandbox work pushes to begin with (null: back to the default, agent/).
  // A tenant's working hours, within which updates of watched repositories are said (RFC #231 §8).
  if (path[0] === "tenants" && path[2] === "watch-hours" && path.length === 3) {
    if (method === "GET") return json({ hours: await registry(env).watchHours(path[1]) });
    if (method === "PUT" || method === "POST") {
      const made = await registry(env).setWatchHours(path[1], (await body()).hours);
      return "error" in made ? json(made, 400) : json(made);
    }
  }
  if (path[0] === "tenants" && path[2] === "branch-prefix" && path.length === 3) {
    if (method === "GET") return json({ prefix: (await registry(env).branchPrefix(path[1])) ?? null });
    if (method === "POST" || method === "PUT") {
      const { prefix } = await body();
      if (prefix !== null && typeof prefix !== "string") return json({ error: "prefix is a string, or null for the default" }, 400);
      const made = await registry(env).setBranchPrefix(path[1], prefix);
      return "error" in made ? json(made, made.error === "no such tenant" ? 404 : 400) : json(made);
    }
  }
  if (path[0] === "tenants" && path[2] === "chat-repos" && method === "POST") {
    const { chat, repo, unlink } = await body();
    // A repository: one more the chat may work on (or, with `unlink`, one fewer). None: none at all any more.
    // (Taking one away names it: with none named, nothing is taken away, least of all every one.)
    if (unlink !== undefined && unlink !== false) {
      if (unlink !== true || typeof repo !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(repo)) return json({ error: "to take one away, name it: unlink is true and repo is owner/name" }, 400);
      const unlinked = await registry(env).unlinkChatRepo(path[1], String(chat ?? ""), repo);
      return json({ ok: true, unlinked, repos: (await registry(env).chatRepos(path[1], String(chat ?? ""))).map((each) => each.repo) });
    }
    // (None at all is asked for outright, with repo given as null: one left out is a mistake, and takes nothing away.)
    if (repo !== null && typeof repo !== "string") return json({ error: "repo is owner/name, or null to take every one away" }, 400);
    await registry(env).linkChatRepo(path[1], String(chat ?? ""), repo, { by: "(operator)" });
    return json({ ok: true, repos: (await registry(env).chatRepos(path[1], String(chat ?? ""))).map((each) => each.repo) });
  }
  if (path[0] === "tenants" && path[2] === "identities" && method === "POST") {
    const { provider, external_id, user_id } = await body();
    await registry(env).linkIdentity(path[1], String(provider), String(external_id), String(user_id));
    return json({ ok: true });
  }
  if (path[0] === "tenants" && path[2] === "mcp-servers") {
    if (!workflowOntologyEnabled(env)) return json({ error: "workflow ontology is disabled" }, 404);
    const tenant = path[1];
    const reg = registry(env);
    if (path.length === 3 && method === "GET") {
      return json({ servers: await reg.listExternalMcpServers(tenant) });
    }
    if (path.length === 3 && method === "POST") {
      const payload = await body();
      let tools = Array.isArray(payload.tools) ? payload.tools : undefined;
      if (!tools && payload.introspect === true) {
        const probed = await introspectRemoteMcpTools(String(payload.endpointUrl ?? ""), {
          ...(typeof payload.authHeaderName === "string" ? { headerName: payload.authHeaderName } : {}),
          ...(typeof payload.authSecret === "string" ? { secret: payload.authSecret } : {}),
        });
        if (!probed.ok) return json({ error: probed.message, code: probed.code }, 400);
        tools = probed.tools;
      }
      const saved = await reg.registerExternalMcpServer(tenant, {
        id: String(payload.id ?? ""),
        ...(typeof payload.label === "string" ? { label: payload.label } : {}),
        ...(typeof payload.description === "string" ? { description: payload.description } : {}),
        endpointUrl: String(payload.endpointUrl ?? ""),
        ...(payload.provenance ? { provenance: payload.provenance } : {}),
        ...(payload.authHeaderName !== undefined ? { authHeaderName: payload.authHeaderName } : {}),
        ...(payload.authSecret !== undefined ? { authSecret: payload.authSecret } : {}),
        ...(typeof payload.enabled === "boolean" ? { enabled: payload.enabled } : {}),
        ...(tools ? { tools } : {}),
      });
      return "error" in saved ? json(saved, 400) : json(saved);
    }
    if (path.length === 4 && path[3] === "search" && method === "POST") {
      const payload = await body();
      const result = await reg.searchExternalMcpTools(tenant, String(payload.query ?? ""), {
        ...(typeof payload.topK === "number" ? { topK: payload.topK } : {}),
        ...(typeof payload.maxNamespaces === "number" ? { maxNamespaces: payload.maxNamespaces } : {}),
        ...(typeof payload.minPerNamespace === "number" ? { minPerNamespace: payload.minPerNamespace } : {}),
        ...(Array.isArray(payload.effects) ? { effects: payload.effects } : {}),
        ...(Array.isArray(payload.sourceIds) ? { sourceIds: payload.sourceIds } : {}),
      });
      return json(result);
    }
    if (path.length === 4 && path[3] === "bundle" && method === "POST") {
      const payload = await body();
      const secret = env.GRANTS_KEY || env.ADMIN_KEY || "";
      const runId = String(payload.runId ?? "").trim();
      const requested = Array.isArray(payload.tools) ? payload.tools : [];
      if (!runId || requested.length === 0) {
        return json({ error: "runId and a non-empty tools list are required" }, 400);
      }
      const ttlMs = Math.min(3_600_000, Math.max(10_000, Number(payload.ttlSeconds ?? 900) * 1000));
      const allowedTools: Record<string, ScopedBundleTool> = {};
      for (const spec of requested) {
        const serverId = String(spec?.serverId ?? "").trim().toLowerCase();
        const toolName = String(spec?.toolName ?? "").trim();
        const qualifiedName = String(spec?.qualifiedName ?? `${serverId}__${toolName}`).trim();
        const rawServer = await reg.getExternalMcpServerInternalJson(tenant, serverId);
        const server = rawServer ? (JSON.parse(rawServer) as ExternalMcpServerInternal) : undefined;
        const found = server?.enabled ? server.storedTools.find((t) => t.raw.name === toolName) : undefined;
        if (!found) {
          return json({ error: `unknown or disabled tool: ${serverId}/${toolName}` }, 400);
        }
        allowedTools[qualifiedName] = { serverId, toolName, pinnedDigest: found.definitionDigest };
      }
      const now = Date.now();
      const bundle: AgentExecutionBundle = {
        v: 1,
        tenant,
        runId,
        ...(typeof payload.workflowId === "string" && payload.workflowId ? { workflowId: payload.workflowId } : {}),
        allowedTools,
        issuedAt: now,
        expiresAt: now + ttlMs,
      };
      const token = await signExecutionBundle(bundle, secret);
      return json({ token, bundle });
    }
    if (path.length === 4 && method === "DELETE") {
      const removed = await reg.deleteExternalMcpServer(tenant, decodeURIComponent(path[3]));
      return removed ? json({ ok: true }) : json({ error: "not found" }, 404);
    }
    if (path.length === 5 && path[4] === "trust" && method === "POST") {
      const serverId = decodeURIComponent(path[3]);
      const payload = await body();
      const action = String(payload.action ?? "");
      const toolName = String(payload.toolName ?? "");
      const pinnedDigest = String(payload.pinnedDigest ?? "");
      if (action === "approve") {
        const res = await reg.recordExternalMcpToolApproval(tenant, serverId, toolName, pinnedDigest);
        return res.ok ? json(res) : json(res, 400);
      }
      if (action === "waive") {
        const res = await reg.grantExternalMcpToolWaiver(tenant, serverId, toolName, pinnedDigest);
        return res.ok ? json(res) : json(res, 400);
      }
      if (action === "relock") {
        await reg.relockExternalMcpTool(tenant, serverId, toolName, String(payload.reason ?? "MANUAL_RELOCK"));
        return json({ ok: true });
      }
      return json({ error: "action must be approve, waive, or relock" }, 400);
    }
  }

  // Which scopes there are: each says so of itself when it wakes (see Registry.noteScope).
  // What is listed has said so since this was there to be told; one that is not listed may still be there, asleep.
  if (path[0] === "scopes" && path.length === 1 && method === "GET") {
    const given = (name: string) => url.searchParams.get(name);
    if (given("tenant") === "" || given("kind") === "" || (given("limit") !== null && !(/^\d{1,3}$/.test(given("limit")!) && Number(given("limit")) >= 1 && Number(given("limit")) <= 500))) return json({ error: "tenant and kind, where given, are names; limit a number up to 500" }, 400);
    const page = await registry(env).scopes({ ...(given("tenant") ? { tenant: given("tenant")! } : {}), ...(given("kind") ? { kind: given("kind")! } : {}), ...(given("after") ? { after: given("after")! } : {}), ...(given("limit") ? { limit: Number(given("limit")) } : {}) });
    return new Response(JSON.stringify(page), { headers: { "content-type": "application/json", "cache-control": "no-store" } });
  }
  if (path[0] === "scopes" && path[1]) {
    const brain = env.BRAIN.getByName(decodeURIComponent(path[1]));
    if (path.length === 2 && method === "GET") return json(await brain.inspect());
    if (path[2] === "mcp-workflows" && path[3] === "tick" && path.length === 4 && method === "POST") {
      if (!workflowOntologyEnabled(env)) return json({ error: "workflow ontology is disabled" }, 404);
      const payload = (await body().catch(() => ({}))) as { forceAll?: unknown };
      const forceAll = payload.forceAll !== false;
      return json(await brain.tickMcpWorkflows(forceAll));
    }
    if (path[2] === "memory" && method === "GET") return json({ content: await brain.readMemory(url.searchParams.get("path") ?? "") });
    // Timers by name, also ones long ended: what each is for, before an operator lets go of anything of theirs.
    if (path[2] === "timers" && path.length === 3 && method === "GET") {
      const ids = (url.searchParams.get("ids") ?? "").split(",").filter((each) => each !== "");
      // (A name that cannot be one is a mistake, and nothing is told for the rest: taking stock by a part would pass for the whole.)
      if (ids.length === 0 || ids.length > 200 || ids.some((each) => each.length > 300)) return json({ error: "name the timers: ids=<id>,<id>" }, 400);
      const mode = url.searchParams.get("delegation");
      if (mode !== null && mode !== "summary") return json({ error: "unknown timer delegation view" }, 400);
      return json({ timers: await brain.timersNamed(ids, mode === "summary") });
    }
    // What waits there and will never be worth doing, let go of by name: see BrainAgent.drop.
    if (path[2] === "drop" && path.length === 3 && method === "POST") {
      const { sessions = [], timers = [], source, kind, up_to } = await body();
      const names = (value: unknown): value is string[] => Array.isArray(value) && value.length <= 500 && value.every((each) => typeof each === "string" && each !== "" && each.length <= 300);
      if (!names(sessions) || !names(timers) || sessions.length + timers.length === 0) return json({ error: "give the conversations whose waiting notifications are dropped (sessions) and the timers to cancel (timers), each a list of names" }, 400);
      // Which notifications, said exactly: of one source and kind, and no later than where stock was taken.
      const which = sessions.length === 0 ? undefined : { source, kind, up_to };
      if (which && (typeof source !== "string" || typeof kind !== "string" || !Number.isSafeInteger(up_to) || up_to < 1 || kind === "message" || ["timer", "request", "worker"].includes(source))) {
        return json({ error: "with sessions, say which notifications: their source and kind (a connector's own, never people's messages or what the system tells itself) and up_to, the last event counted when stock was taken (see `waiting` in the scope's state)" }, 400);
      }
      return json(await brain.drop(sessions, timers, which as { source: string; kind: string; up_to: number } | undefined));
    }
  }

  if (path[0] === "tasks" && /^[0-9a-f-]{36}$/.test(path[1] ?? "")) {
    const task = env.TASKS.getByName(path[1]);
    if (path.length === 2 && method === "GET") return json(await task.status());
    if (path[2] === "probe" && method === "POST") return json(await task.probe());
    if (path[2] === "kill-container" && method === "POST") return json(await task.killContainer());
    if (path[2] === "files" && method === "GET" && (path[3] === "events" || path[3] === "hooks" || path[3] === "stderr")) {
      return new Response(await task.readFiles(path[3]), { headers: { "content-type": "text/plain; charset=utf-8" } });
    }
  }
  // Setting up a connector is that connector's own business.
  for (const each of connectors) {
    const response = await each.admin?.({ method, path, url, body }, env);
    if (response) return response;
  }
  return json({ error: "not found" }, 404);
}

function bearer(request: Request): string {
  return request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
}

/** Compares digests, so the comparison takes the same time wherever the inputs differ. */
async function sameSecret(given: string, expected: string): Promise<boolean> {
  const digest = async (text: string) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  const [a, b] = await Promise.all([digest(given), digest(expected)]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data, null, 2), { status, headers: { "content-type": "application/json; charset=utf-8" } });
}
