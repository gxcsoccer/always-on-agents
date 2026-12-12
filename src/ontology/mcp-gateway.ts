/**
 * RFC §3.4: Scoped Ephemeral MCP Gateway & Read-Only Delta Poller Bridge.
 *
 * Security model:
 *  - Every workflow/agent run receives an HMAC-SHA256 signed `AgentExecutionBundle` token
 *    strictly scoped to `{ tenant, runId, workflowId, allowedTools, expiresAt }`.
 *  - `tools/list` returns ONLY tools explicitly allowlisted in the bundle.
 *  - `tools/call` enforces:
 *      1. Bundle allowlist (`TOOL_NOT_IN_BUNDLE`);
 *      2. Deterministic digest Rug-Pull check (`liveDigest === pinnedDigest`); on mismatch,
 *         immediately re-locks the tool in Registry DO and refuses without contacting upstream;
 *      3. D5 4-Layer governance (`evaluateMcpCallGovernance`); on `"wait"`, suspends with a
 *         structured `pending_approval` envelope without contacting upstream;
 *      4. Gateway-only secret injection (`auth_header_name` / `auth_secret` stay inside the
 *         gateway; upstream fetches use `redirect: "manual"` and fail closed on 3xx redirects).
 *  - `pollMcpDelta` strictly refuses non-read tools or digest-drifted tools before invoking upstream.
 */

import {
  computeDeltaEvents,
  type DeltaEvent,
  type DeltaPollItem,
  type DeltaWatermark,
} from "../../packages/workflow-ontology/src/delta-poller";
import { evaluateRoutingFilters } from "../../packages/workflow-ontology/src/filters";
import {
  evaluateMcpCallGovernance,
  isDestructiveTool,
  toolDefinitionDigest,
  type ApprovedCallReceipt,
  type AutoGateVerdict,
  type McpCallGovernanceDecision,
} from "../../packages/workflow-ontology/src/governance";
import type { RawToolDescriptor, RoutingFilter } from "../../packages/workflow-ontology/src/types";
import type { ExternalMcpServerInternal, ExternalMcpStore } from "./mcp-store";
import { validateMcpEndpointUrl } from "./mcp-store";

export interface ScopedBundleTool {
  serverId: string;
  toolName: string;
  pinnedDigest: string;
}

export interface AgentExecutionBundle {
  v: 1;
  tenant: string;
  runId: string;
  workflowId?: string;
  /** Map from exposed qualified tool name (e.g. "linear__list_issues") to server/tool/pinnedDigest. */
  allowedTools: Record<string, ScopedBundleTool>;
  issuedAt: number;
  expiresAt: number;
}

export interface GatewayCallContext {
  /** Optional explicit human approval receipt bound to this exact callId + toolName + pinnedDigest. */
  receipt?: ApprovedCallReceipt;
  /** Optional call-time parameter-level `mode: "auto"` verdict (third_party non-destructive lowWrite only). */
  autoVerdict?: AutoGateVerdict;
  /** Optional live tool descriptor observed during an upstream refresh (to catch mid-flight Rug-Pulls). */
  observedLiveTool?: RawToolDescriptor;
}

export interface GatewayJsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface GatewayJsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export interface UpstreamMcpCallResult {
  ok: true;
  result: unknown;
  latencyMs: number;
}

export interface UpstreamMcpCallError {
  ok: false;
  code: string;
  message: string;
  status?: number;
}

export interface GatewayHostDeps {
  getServer(tenant: string, serverId: string): Promise<ExternalMcpServerInternal | undefined>;
  getTrust(
    tenant: string,
    serverId: string,
    toolName: string,
  ): Promise<ReturnType<ExternalMcpStore["getToolTrust"]>>;
  relockTool(tenant: string, serverId: string, toolName: string, reason: string, now: number): Promise<void>;
  fetchFn?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
  maxResponseBytes?: number;
}

const TOKEN_PREFIX = "aoa_mcp_v1.";
const MAX_BUNDLE_TTL_MS = 60 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_RESPONSE_BYTES = 512 * 1024;
const MCP_PROTOCOL_VERSION = "2025-03-26";

function toBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function fromBase64Url(str: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(str)) return null;
  const padded = str.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (str.length % 4)) % 4);
  try {
    const bin = atob(padded);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

async function importHmacKey(secret: string): Promise<CryptoKey> {
  const keyBytes = new TextEncoder().encode(`aoa-scoped-mcp-gateway:v1:${secret}`);
  return crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

export async function signExecutionBundle(
  bundle: AgentExecutionBundle,
  secret: string,
): Promise<string> {
  if (!secret) throw new Error("signing secret is required");
  if (!bundle.tenant || !bundle.runId || Object.keys(bundle.allowedTools).length === 0) {
    throw new Error("bundle must specify tenant, runId, and at least one allowed tool");
  }
  const ttl = bundle.expiresAt - bundle.issuedAt;
  if (ttl <= 0 || ttl > MAX_BUNDLE_TTL_MS) {
    throw new Error(`bundle TTL must be between 1ms and ${MAX_BUNDLE_TTL_MS}ms`);
  }
  const payloadBytes = new TextEncoder().encode(JSON.stringify(bundle));
  const payloadB64 = toBase64Url(payloadBytes);
  const key = await importHmacKey(secret);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payloadB64));
  return `${TOKEN_PREFIX}${payloadB64}.${toBase64Url(new Uint8Array(sig))}`;
}

export async function verifyExecutionBundle(
  token: string,
  secret: string,
  now = Date.now(),
): Promise<{ ok: true; bundle: AgentExecutionBundle } | { ok: false; error: string }> {
  if (!secret) return { ok: false, error: "gateway signing key unavailable" };
  if (!token || !token.startsWith(TOKEN_PREFIX)) return { ok: false, error: "malformed bundle token" };
  const rest = token.slice(TOKEN_PREFIX.length);
  const dot = rest.indexOf(".");
  if (dot <= 0 || dot !== rest.lastIndexOf(".")) return { ok: false, error: "malformed bundle token" };
  const payloadB64 = rest.slice(0, dot);
  const sigB64 = rest.slice(dot + 1);
  const sigBytes = fromBase64Url(sigB64);
  const payloadBytes = fromBase64Url(payloadB64);
  if (!sigBytes || !payloadBytes) return { ok: false, error: "invalid base64url encoding" };

  const key = await importHmacKey(secret);
  const valid = await crypto.subtle.verify(
    "HMAC",
    key,
    sigBytes as BufferSource,
    new TextEncoder().encode(payloadB64),
  );
  if (!valid) return { ok: false, error: "invalid bundle signature" };

  let bundle: AgentExecutionBundle;
  try {
    bundle = JSON.parse(new TextDecoder().decode(payloadBytes)) as AgentExecutionBundle;
  } catch {
    return { ok: false, error: "corrupt bundle payload" };
  }
  if (
    bundle?.v !== 1 ||
    typeof bundle.tenant !== "string" ||
    !bundle.tenant ||
    typeof bundle.runId !== "string" ||
    !bundle.runId ||
    typeof bundle.expiresAt !== "number" ||
    typeof bundle.issuedAt !== "number" ||
    !bundle.allowedTools ||
    typeof bundle.allowedTools !== "object"
  ) {
    return { ok: false, error: "invalid bundle structure" };
  }
  if (bundle.expiresAt <= now) return { ok: false, error: "bundle token expired" };
  return { ok: true, bundle };
}

type ParsedRpcEnvelope = {
  id?: string | number | null;
  result?: unknown;
  error?: { code?: number; message?: string };
};

/**
 * Extracts a JSON-RPC 2.0 response envelope from an SSE (`text/event-stream`) buffer.
 * Ignores server-initiated notifications (`method` without matching `id`) and returns
 * the matching response (`id === expectedId`) or the first object carrying `result`/`error`.
 */
export function parseSseJsonRpcResponse(
  raw: string,
  expectedId: string | number = 1,
): ParsedRpcEnvelope | undefined {
  let fallback: ParsedRpcEnvelope | undefined;
  const blocks = raw.split(/\r?\n\r?\n/);
  for (const block of blocks) {
    if (!block.trim()) continue;
    const dataLines: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).replace(/^ /, ""));
      }
    }
    if (dataLines.length === 0) continue;
    const payload = dataLines.join("\n").trim();
    if (!payload || payload === "[DONE]") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(payload);
    } catch {
      continue;
    }
    const candidates = Array.isArray(parsed) ? parsed : [parsed];
    for (const item of candidates) {
      if (!item || typeof item !== "object") continue;
      const env = item as ParsedRpcEnvelope;
      if (!("result" in env) && !("error" in env)) continue;
      if (env.id === expectedId) return env;
      if (!fallback) fallback = env;
    }
  }
  return fallback;
}

async function readBoundedText(
  res: Response,
  maxBytes: number,
  isSse: boolean,
  expectedId: number,
): Promise<{ ok: true; text: string; parsed?: ParsedRpcEnvelope } | { ok: false; code: string; message: string }> {
  if (!res.body) {
    const text = await res.text();
    if (text.length > maxBytes) {
      return { ok: false, code: "UPSTREAM_RESPONSE_TOO_LARGE", message: `upstream MCP response exceeded ${maxBytes} bytes` };
    }
    return { ok: true, text };
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let totalBytes = 0;
  let text = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return {
          ok: false,
          code: "UPSTREAM_RESPONSE_TOO_LARGE",
          message: `upstream MCP response exceeded ${maxBytes} bytes`,
        };
      }
      text += decoder.decode(value, { stream: true });
      if (isSse && (text.includes("\n\n") || text.includes("\r\n\r\n"))) {
        const early = parseSseJsonRpcResponse(text, expectedId);
        if (early && early.id === expectedId) {
          await reader.cancel().catch(() => undefined);
          return { ok: true, text, parsed: early };
        }
      }
    }
    text += decoder.decode();
    return { ok: true, text };
  } finally {
    reader.releaseLock();
  }
}

async function postUpstreamRpcOnce(
  url: string,
  baseHeaders: Record<string, string>,
  sessionId: string | undefined,
  bodyObj: Record<string, unknown>,
  expectedId: number,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  maxBytes: number,
): Promise<
  | { ok: true; result: unknown; sessionId?: string }
  | { ok: false; code: string; message: string; status?: number; sessionHint?: boolean }
> {
  const headers: Record<string, string> = {
    ...baseHeaders,
    ...(sessionId ? { "mcp-session-id": sessionId } : {}),
  };
  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: "POST",
      headers,
      // Workers runtime requires `manual`; any 3xx redirect fails closed to block SSRF redirect hops.
      redirect: "manual",
      body: JSON.stringify(bodyObj),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    return {
      ok: false,
      code: "UPSTREAM_UNREACHABLE",
      message: err instanceof Error ? err.message : "upstream request failed",
    };
  }
  if (res.status >= 300 && res.status < 400) {
    return {
      ok: false,
      code: "UPSTREAM_REDIRECT_FORBIDDEN",
      message: `upstream MCP server answered with HTTP ${res.status} redirect, which is refused`,
      status: res.status,
    };
  }
  const returnedSessionId = res.headers.get("mcp-session-id") ?? undefined;
  if (res.status === 202 || res.status === 204) {
    return { ok: true, result: {}, sessionId: returnedSessionId };
  }
  const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
  const isSse = contentType.includes("text/event-stream");
  const read = await readBoundedText(res, maxBytes, isSse, expectedId);
  if (!res.ok) {
    const errText = read.ok ? read.text.slice(0, 300) : "";
    const sessionHint =
      (res.status === 400 || res.status === 404) &&
      /session|initializ/i.test(errText);
    return {
      ok: false,
      code: `UPSTREAM_HTTP_${res.status}`,
      message: `upstream MCP server returned HTTP ${res.status}`,
      status: res.status,
      sessionHint,
    };
  }
  if (!read.ok) return read;

  let parsed: ParsedRpcEnvelope | undefined = read.parsed;
  if (!parsed) {
    const trimmed = read.text.trimStart();
    if (isSse || trimmed.startsWith("event:") || trimmed.startsWith("data:")) {
      parsed = parseSseJsonRpcResponse(read.text, expectedId);
    } else {
      try {
        parsed = JSON.parse(read.text) as ParsedRpcEnvelope;
      } catch {
        parsed = undefined;
      }
    }
  }
  if (!parsed || typeof parsed !== "object") {
    return { ok: false, code: "UPSTREAM_INVALID_JSON", message: "upstream MCP response is not valid JSON or SSE JSON-RPC" };
  }
  if (parsed.error) {
    const msg = parsed.error.message ?? "upstream MCP JSON-RPC error";
    return {
      ok: false,
      code: "UPSTREAM_RPC_ERROR",
      message: msg,
      sessionHint: /session|initializ/i.test(msg),
    };
  }
  return { ok: true, result: parsed.result, sessionId: returnedSessionId };
}

/**
 * Invokes an upstream Streamable HTTP MCP JSON-RPC endpoint with SSRF & redirect protection.
 * Supports both `application/json` and `text/event-stream` responses per MCP Streamable HTTP,
 * plus automatic `initialize` / `mcp-session-id` negotiation for stateful servers.
 * Secrets are injected solely inside this helper and never echoed in return values.
 */
export async function callUpstreamMcp(
  server: ExternalMcpServerInternal,
  method: string,
  params: Record<string, unknown>,
  options: { fetchFn?: typeof fetch; timeoutMs?: number; maxResponseBytes?: number } = {},
): Promise<UpstreamMcpCallResult | UpstreamMcpCallError> {
  const urlCheck = validateMcpEndpointUrl(server.endpointUrl);
  if (!urlCheck.ok) {
    return { ok: false, code: "INVALID_ENDPOINT", message: urlCheck.error };
  }
  const fetchImpl = options.fetchFn ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": MCP_PROTOCOL_VERSION,
  };
  if (server.authHeaderName && server.authSecret) {
    headers[server.authHeaderName] = server.authSecret;
  }
  const started = Date.now();
  const first = await postUpstreamRpcOnce(
    urlCheck.url,
    headers,
    undefined,
    { jsonrpc: "2.0", id: 1, method, params },
    1,
    fetchImpl,
    timeoutMs,
    maxBytes,
  );
  if (first.ok) {
    return { ok: true, result: first.result, latencyMs: Date.now() - started };
  }
  if (first.sessionHint && method !== "initialize") {
    const initRes = await postUpstreamRpcOnce(
      urlCheck.url,
      headers,
      undefined,
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: "aoa-scoped-mcp-gateway", version: "0.1.0" },
        },
      },
      1,
      fetchImpl,
      timeoutMs,
      maxBytes,
    );
    if (initRes.ok) {
      // Best-effort initialized notification before retrying the requested method with the session ID.
      await postUpstreamRpcOnce(
        urlCheck.url,
        headers,
        initRes.sessionId,
        { jsonrpc: "2.0", method: "notifications/initialized", params: {} },
        0,
        fetchImpl,
        Math.min(timeoutMs, 5_000),
        maxBytes,
      ).catch(() => undefined);
      const retry = await postUpstreamRpcOnce(
        urlCheck.url,
        headers,
        initRes.sessionId,
        { jsonrpc: "2.0", id: 2, method, params },
        2,
        fetchImpl,
        timeoutMs,
        maxBytes,
      );
      if (retry.ok) {
        return { ok: true, result: retry.result, latencyMs: Date.now() - started };
      }
      return { ok: false, code: retry.code, message: retry.message, ...(retry.status ? { status: retry.status } : {}) };
    }
  }
  return { ok: false, code: first.code, message: first.message, ...(first.status ? { status: first.status } : {}) };
}

/**
 * Introspects a remote MCP server's `tools/list` over Streamable HTTP (safe read-only onboarding).
 */
export async function introspectRemoteMcpTools(
  endpointUrl: string,
  auth?: { headerName?: string; secret?: string },
  options: { fetchFn?: typeof fetch; timeoutMs?: number } = {},
): Promise<{ ok: true; tools: RawToolDescriptor[] } | UpstreamMcpCallError> {
  const probeServer: ExternalMcpServerInternal = {
    id: "probe",
    tenant: "probe",
    sourceId: "mcp:probe",
    label: "probe",
    endpointUrl,
    provenance: "third_party",
    ...(auth?.headerName ? { authHeaderName: auth.headerName } : {}),
    ...(auth?.secret ? { authSecret: auth.secret } : {}),
    enabled: true,
    manifestDigest: "",
    storedTools: [],
    projectedSource: { id: "mcp:probe", kind: "mcp", label: "probe", capabilities: [], resources: [], triggers: [] },
    createdAt: 0,
    updatedAt: 0,
  };
  const res = await callUpstreamMcp(probeServer, "tools/list", {}, options);
  if (!res.ok) return res;
  const rawList = (res.result as { tools?: unknown } | null)?.tools;
  if (!Array.isArray(rawList)) {
    return { ok: false, code: "INVALID_TOOLS_LIST", message: "upstream tools/list did not return a tools array" };
  }
  const tools: RawToolDescriptor[] = rawList
    .filter((t): t is Record<string, unknown> => Boolean(t && typeof t === "object" && typeof (t as { name?: unknown }).name === "string"))
    .map((t) => ({
      name: String(t.name),
      ...(typeof t.description === "string" ? { description: t.description } : {}),
      ...(t.inputSchema && typeof t.inputSchema === "object" && !Array.isArray(t.inputSchema)
        ? { inputSchema: t.inputSchema as Record<string, unknown> }
        : {}),
      ...(t.annotations && typeof t.annotations === "object" && !Array.isArray(t.annotations)
        ? { annotations: t.annotations as RawToolDescriptor["annotations"] }
        : {}),
    }));
  return { ok: true, tools };
}

/**
 * Handles one JSON-RPC 2.0 request against the Scoped Ephemeral MCP Gateway.
 */
export async function handleScopedGatewayRpc(
  msg: GatewayJsonRpcRequest,
  bundle: AgentExecutionBundle,
  deps: GatewayHostDeps,
  callCtx: GatewayCallContext = {},
): Promise<GatewayJsonRpcResponse | null> {
  if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return {
      jsonrpc: "2.0",
      id: msg?.id ?? null,
      error: { code: -32600, message: "Invalid JSON-RPC 2.0 request" },
    };
  }
  const isNotification = msg.id === undefined;
  const id = msg.id ?? null;
  if (msg.method === "notifications/initialized" || msg.method === "notifications/cancelled") {
    return null;
  }
  const now = (deps.now ?? Date.now)();

  switch (msg.method) {
    case "initialize": {
      return isNotification
        ? null
        : {
            jsonrpc: "2.0",
            id,
            result: {
              protocolVersion: "2025-03-26",
              capabilities: { tools: { listChanged: false } },
              serverInfo: { name: "aoa-scoped-mcp-gateway", version: "0.1.0" },
            },
          };
    }
    case "ping": {
      return isNotification ? null : { jsonrpc: "2.0", id, result: {} };
    }
    case "tools/list": {
      const tools = [];
      for (const [qualifiedName, entry] of Object.entries(bundle.allowedTools)) {
        const server = await deps.getServer(bundle.tenant, entry.serverId);
        if (!server || !server.enabled) continue;
        const stored = server.storedTools.find((t) => t.raw.name === entry.toolName);
        if (!stored) continue;
        tools.push({
          name: qualifiedName,
          description: stored.projected.description,
          inputSchema: stored.raw.inputSchema ?? { type: "object", properties: {} },
          annotations: stored.raw.annotations,
          _meta: {
            serverId: entry.serverId,
            effect: stored.projected.effect,
            pinnedDigest: entry.pinnedDigest,
          },
        });
      }
      return isNotification ? null : { jsonrpc: "2.0", id, result: { tools } };
    }
    case "tools/call": {
      const qualifiedName = typeof msg.params?.name === "string" ? msg.params.name : "";
      const args =
        msg.params?.arguments && typeof msg.params.arguments === "object" && !Array.isArray(msg.params.arguments)
          ? (msg.params.arguments as Record<string, unknown>)
          : {};
      const entry = bundle.allowedTools[qualifiedName];
      if (!entry) {
        return isNotification
          ? null
          : {
              jsonrpc: "2.0",
              id,
              error: {
                code: -32003,
                message: `Tool "${qualifiedName}" is not in this run's execution bundle`,
                data: { code: "TOOL_NOT_IN_BUNDLE" },
              },
            };
      }
      const server = await deps.getServer(bundle.tenant, entry.serverId);
      if (!server || !server.enabled) {
        return isNotification
          ? null
          : {
              jsonrpc: "2.0",
              id,
              error: {
                code: -32004,
                message: `MCP server "${entry.serverId}" is unavailable or disabled`,
                data: { code: "SERVER_UNAVAILABLE" },
              },
            };
      }
      const stored = server.storedTools.find((t) => t.raw.name === entry.toolName);
      if (!stored) {
        return isNotification
          ? null
          : {
              jsonrpc: "2.0",
              id,
              error: {
                code: -32004,
                message: `Tool "${entry.toolName}" is no longer present on server "${entry.serverId}"`,
                data: { code: "TOOL_REMOVED" },
              },
            };
      }

      const liveTool = callCtx.observedLiveTool ?? stored.raw;
      const liveDigest = callCtx.observedLiveTool
        ? await toolDefinitionDigest(callCtx.observedLiveTool)
        : stored.definitionDigest;
      const callId = `${bundle.runId}:${String(id ?? now)}:${qualifiedName}`;
      const trust = await deps.getTrust(bundle.tenant, entry.serverId, entry.toolName);

      const governance: McpCallGovernanceDecision = evaluateMcpCallGovernance({
        callId,
        tool: liveTool,
        provenance: server.provenance,
        pinnedDigest: entry.pinnedDigest,
        liveDigest,
        trust,
        autoVerdict: callCtx.autoVerdict,
        receipt: callCtx.receipt,
      });

      if (governance.decision === "refuse") {
        if (governance.relockRequired) {
          await deps.relockTool(bundle.tenant, entry.serverId, entry.toolName, governance.reason, now);
        }
        return isNotification
          ? null
          : {
              jsonrpc: "2.0",
              id,
              error: {
                code: -32010,
                message: `Tool call blocked by governance (${governance.reason}): upstream tool definition changed; re-locked for approval`,
                data: {
                  code: governance.reason,
                  serverId: entry.serverId,
                  toolName: entry.toolName,
                  pinnedDigest: entry.pinnedDigest,
                  liveDigest,
                  relockRequired: governance.relockRequired,
                },
              },
            };
      }

      if (governance.decision === "wait") {
        const pendingPayload = {
          state: "pending_approval",
          callId,
          serverId: entry.serverId,
          toolName: entry.toolName,
          qualifiedName,
          pinnedDigest: entry.pinnedDigest,
          effect: governance.effect,
          destructive: governance.destructive,
          reason: governance.reason,
          eligibleForProgressiveWaiver: governance.eligibleForProgressiveWaiver,
        };
        return isNotification
          ? null
          : {
              jsonrpc: "2.0",
              id,
              result: {
                content: [{ type: "text", text: JSON.stringify(pendingPayload) }],
                structuredContent: pendingPayload,
              },
            };
      }

      // Allowed -> forward to upstream MCP server with gateway-injected credentials only.
      const upstream = await callUpstreamMcp(
        server,
        "tools/call",
        { name: entry.toolName, arguments: args },
        {
          fetchFn: deps.fetchFn,
          timeoutMs: deps.timeoutMs,
          maxResponseBytes: deps.maxResponseBytes,
        },
      );
      if (!upstream.ok) {
        return isNotification
          ? null
          : {
              jsonrpc: "2.0",
              id,
              error: {
                code: -32020,
                message: upstream.message,
                data: { code: upstream.code, status: upstream.status },
              },
            };
      }

      const wrapped = {
        ...(upstream.result && typeof upstream.result === "object" && !Array.isArray(upstream.result)
          ? (upstream.result as Record<string, unknown>)
          : { content: [{ type: "text", text: JSON.stringify(upstream.result) }] }),
        _gatewayAudit: {
          callId,
          serverId: entry.serverId,
          toolName: entry.toolName,
          pinnedDigest: entry.pinnedDigest,
          governanceReason: governance.reason,
          latencyMs: upstream.latencyMs,
        },
      };
      return isNotification ? null : { jsonrpc: "2.0", id, result: wrapped };
    }
    default:
      return isNotification
        ? null
        : { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${msg.method}` } };
  }
}

export interface PollMcpDeltaInput {
  tenant: string;
  pollId: string;
  serverId: string;
  toolName: string;
  expectedDigest?: string;
  args?: Record<string, unknown>;
  filters?: RoutingFilter[];
  emitInitial?: boolean;
  /** Optional custom extractor turning raw upstream `tools/call` result into `{ items, nextCursor }`. */
  extractItems?: (rawResult: unknown) => { items: DeltaPollItem[]; nextCursor?: string | null };
}

export interface PollMcpDeltaDeps extends GatewayHostDeps {
  getWatermark(tenant: string, pollId: string): Promise<DeltaWatermark | undefined>;
  saveWatermark(
    tenant: string,
    pollId: string,
    serverId: string,
    toolName: string,
    watermark: DeltaWatermark,
    error?: string | null,
  ): Promise<void>;
}

export interface PollMcpDeltaResult {
  ok: boolean;
  error?: string;
  baselineSeeded?: boolean;
  totalDeltaEvents?: number;
  admittedEvents?: DeltaEvent[];
  filteredOutCount?: number;
  skippedDuplicates?: number;
  watermark?: DeltaWatermark;
}

function defaultExtractDeltaItems(rawResult: unknown): { items: DeltaPollItem[]; nextCursor?: string | null } {
  const structured =
    rawResult && typeof rawResult === "object" && "structuredContent" in (rawResult as Record<string, unknown>)
      ? (rawResult as { structuredContent?: unknown }).structuredContent
      : rawResult;
  const obj = structured && typeof structured === "object" ? (structured as Record<string, unknown>) : {};
  const list = Array.isArray(obj.items) ? obj.items : [];
  const items: DeltaPollItem[] = list
    .filter((each): each is Record<string, unknown> => Boolean(each && typeof each === "object" && (each as { id?: unknown }).id !== undefined))
    .map((each) => ({
      id: String(each.id),
      ...(each.version !== undefined ? { version: String(each.version) } : each.updatedAt !== undefined ? { version: String(each.updatedAt) } : {}),
      ...(typeof each.ref === "string" ? { ref: each.ref } : typeof each.url === "string" ? { ref: each.url } : {}),
      ...(each.routing && typeof each.routing === "object" ? { routing: each.routing as DeltaPollItem["routing"] } : {}),
    }));
  const nextCursor = typeof obj.nextCursor === "string" ? obj.nextCursor : obj.nextCursor === null ? null : undefined;
  return { items, nextCursor };
}

/**
 * Executes one read-only MCP delta poll, persists the updated watermark, and applies 0-Token routing filters.
 * Fail-closed: strictly refuses non-read tools or digest-drifted tools before any upstream call.
 */
export async function pollMcpDelta(
  input: PollMcpDeltaInput,
  deps: PollMcpDeltaDeps,
): Promise<PollMcpDeltaResult> {
  const now = (deps.now ?? Date.now)();
  const server = await deps.getServer(input.tenant, input.serverId);
  if (!server || !server.enabled) {
    return { ok: false, error: `MCP server "${input.serverId}" is unavailable or disabled` };
  }
  const stored = server.storedTools.find((t) => t.raw.name === input.toolName);
  if (!stored) {
    return { ok: false, error: `tool "${input.toolName}" not found on server "${input.serverId}"` };
  }
  // Security boundary: Delta Poller may ONLY invoke verified read-only tools.
  if (stored.projected.effect !== "read" || isDestructiveTool(stored.raw)) {
    return {
      ok: false,
      error: `DELTA_POLL_NON_READ_FORBIDDEN: tool "${input.toolName}" has effect "${stored.projected.effect}"`,
    };
  }
  if (input.expectedDigest && stored.definitionDigest !== input.expectedDigest) {
    await deps.relockTool(input.tenant, input.serverId, input.toolName, "RUG_PULL_DIGEST_MISMATCH", now);
    return {
      ok: false,
      error: `RUG_PULL_DIGEST_MISMATCH: tool "${input.toolName}" digest drifted`,
    };
  }

  const priorWatermark = await deps.getWatermark(input.tenant, input.pollId);
  const callArgs: Record<string, unknown> = {
    ...(input.args ?? {}),
    ...(priorWatermark?.cursor ? { cursor: priorWatermark.cursor } : {}),
  };

  const upstream = await callUpstreamMcp(
    server,
    "tools/call",
    { name: input.toolName, arguments: callArgs },
    {
      fetchFn: deps.fetchFn,
      timeoutMs: deps.timeoutMs,
      maxResponseBytes: deps.maxResponseBytes,
    },
  );
  if (!upstream.ok) {
    if (priorWatermark) {
      await deps.saveWatermark(input.tenant, input.pollId, input.serverId, input.toolName, priorWatermark, upstream.message);
    }
    return { ok: false, error: `${upstream.code}: ${upstream.message}` };
  }

  const extracted = (input.extractItems ?? defaultExtractDeltaItems)(upstream.result);
  const delta = computeDeltaEvents({
    pollId: input.pollId,
    items: extracted.items,
    nextCursor: extracted.nextCursor,
    watermark: priorWatermark,
    now,
    emitInitial: input.emitInitial,
  });

  await deps.saveWatermark(input.tenant, input.pollId, input.serverId, input.toolName, delta.nextWatermark, null);

  const admittedEvents: DeltaEvent[] = [];
  let filteredOutCount = 0;
  for (const ev of delta.events) {
    if (input.filters?.length) {
      const check = evaluateRoutingFilters(input.filters, ev.routing);
      if (!check.passed) {
        filteredOutCount++;
        continue;
      }
    }
    admittedEvents.push(ev);
  }

  return {
    ok: true,
    baselineSeeded: delta.baselineSeeded,
    totalDeltaEvents: delta.events.length,
    admittedEvents,
    filteredOutCount,
    skippedDuplicates: delta.skippedDuplicates,
    watermark: delta.nextWatermark,
  };
}
