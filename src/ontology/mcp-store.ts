/**
 * Registry DO persistence for tenant-scoped external MCP servers, digest-pinned tool
 * manifests, D5 progressive-trust ledgers, and read-only Delta Poller watermarks.
 *
 * Lives in the multi-tenant Registry DO (`src/registry.ts`) alongside `OntologyLinksStore`
 * and `PersonLinks` because external MCP servers and trust records span scopes within a tenant.
 *
 * Security invariants:
 *  - SSRF-safe endpoint validation: only public HTTPS hostnames are accepted (no IP literals,
 *    no loopback/private/metadata addresses, no `.local`/`.internal`, no embedded credentials).
 *  - Secret isolation: `auth_secret` is NEVER returned in public list/get views.
 *  - Automatic Rug-Pull Re-Lock: refreshing a manifest compares every tool's canonical SHA-256
 *    `definitionDigest`; any change immediately revokes progressive waivers and resets approvals.
 *  - Destructive Lock: destructive tools can NEVER be granted a progressive-trust waiver.
 */

import {
  isDestructiveTool,
  toolDefinitionDigest,
  type McpProvenance,
  type ProgressiveTrustRecord,
} from "../../packages/workflow-ontology/src/governance";
import { projectAssetSource } from "../../packages/workflow-ontology/src/projector";
import {
  retrieveRelevantTools,
  type RetrievalOptions,
  type RetrievalResult,
} from "../../packages/workflow-ontology/src/retrieval";
import type { DeltaWatermark } from "../../packages/workflow-ontology/src/delta-poller";
import type {
  ProjectedCapability,
  ProjectedSource,
  RawToolDescriptor,
} from "../../packages/workflow-ontology/src/types";

export interface StoredMcpTool {
  raw: RawToolDescriptor;
  projected: ProjectedCapability;
  definitionDigest: string;
  destructive: boolean;
}

export interface ExternalMcpServerInput {
  id: string;
  label?: string;
  description?: string;
  endpointUrl: string;
  provenance?: McpProvenance;
  authHeaderName?: string | null;
  authSecret?: string | null;
  enabled?: boolean;
  tools?: RawToolDescriptor[];
}

export interface ExternalMcpServerPublic {
  id: string;
  sourceId: string;
  label: string;
  description?: string;
  endpointUrl: string;
  provenance: McpProvenance;
  authHeaderName?: string;
  hasAuthSecret: boolean;
  enabled: boolean;
  manifestDigest: string;
  tools: {
    name: string;
    effect: ProjectedCapability["effect"];
    readOnlySafe: boolean;
    destructive: boolean;
    description: string;
    requiredParams: string[];
    definitionDigest: string;
    trust?: ProgressiveTrustRecord;
  }[];
  createdAt: number;
  updatedAt: number;
}

export interface ExternalMcpServerInternal {
  id: string;
  tenant: string;
  sourceId: string;
  label: string;
  description?: string;
  endpointUrl: string;
  provenance: McpProvenance;
  authHeaderName?: string;
  authSecret?: string;
  enabled: boolean;
  manifestDigest: string;
  storedTools: StoredMcpTool[];
  projectedSource: ProjectedSource;
  createdAt: number;
  updatedAt: number;
}

export interface ManifestRefreshResult {
  server: ExternalMcpServerPublic;
  relockedTools: { toolName: string; oldDigest: string; newDigest: string }[];
}

const VALID_SERVER_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const VALID_PROVENANCE = new Set<McpProvenance>(["official", "org_approved", "third_party"]);
const FORBIDDEN_AUTH_HEADERS = new Set([
  "host",
  "content-length",
  "transfer-encoding",
  "connection",
  "content-type",
  "accept",
  "user-agent",
]);
const VALID_HEADER_NAME = /^[A-Za-z][A-Za-z0-9-]{0,63}$/;

export function validateMcpAuthHeaderName(raw: string): { ok: true; headerName: string } | { ok: false; error: string } {
  const h = String(raw ?? "").trim();
  if (!VALID_HEADER_NAME.test(h) || FORBIDDEN_AUTH_HEADERS.has(h.toLowerCase())) {
    return { ok: false, error: `invalid or disallowed authHeaderName: ${h}` };
  }
  return { ok: true, headerName: h };
}

export async function buildExternalMcpManifest(
  id: string,
  label: string,
  description: string | undefined,
  rawTools: RawToolDescriptor[],
): Promise<{ payload: StoredManifestPayload; manifestDigest: string }> {
  const sourceId = `mcp:${id}`;
  const projectedSource = projectAssetSource({
    id: sourceId,
    kind: "mcp",
    label,
    ...(description ? { description } : {}),
    tools: rawTools,
  });
  const capByKey = new Map(projectedSource.capabilities.map((c) => [c.key, c]));
  const storedTools: StoredMcpTool[] = [];
  for (const raw of rawTools) {
    const projected = capByKey.get(raw.name);
    if (!projected) continue;
    const definitionDigest = await toolDefinitionDigest(raw);
    storedTools.push({
      raw,
      projected,
      definitionDigest,
      destructive: isDestructiveTool(raw),
    });
  }
  storedTools.sort((a, b) => a.raw.name.localeCompare(b.raw.name));
  const manifestDigest = await toolDefinitionDigest({
    name: `manifest:${sourceId}`,
    description: storedTools.map((t) => `${t.raw.name}:${t.definitionDigest}`).join("|"),
  });
  return {
    payload: { projectedSource, storedTools },
    manifestDigest,
  };
}

/**
 * Validates that an external MCP server URL is a safe public HTTPS endpoint.
 * Rejects non-HTTPS schemes, embedded credentials, single-label hostnames,
 * private/local domains, and ALL raw IPv4/IPv6/numeric literals (preventing IP-encoding SSRF bypasses).
 */
export function validateMcpEndpointUrl(raw: string): { ok: true; url: string } | { ok: false; error: string } {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed || trimmed.length > 1024) {
    return { ok: false, error: "endpointUrl must be a non-empty HTTPS URL (<= 1024 chars)" };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: "endpointUrl is not a valid URL" };
  }
  if (parsed.protocol !== "https:") {
    return { ok: false, error: "endpointUrl must use https://" };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: "endpointUrl must not embed credentials" };
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase().replace(/\.$/, "");
  if (!host || !host.includes(".")) {
    return { ok: false, error: "endpointUrl must use a fully-qualified public domain name" };
  }
  // Reject IPv6 colons, IPv4 dotted quads, and hex/octal/decimal integer IP encodings.
  if (host.includes(":") || /^[\d.]+$/.test(host) || /^0x[0-9a-f]+$/i.test(host)) {
    return { ok: false, error: "endpointUrl must not use a raw IP address" };
  }
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".home.arpa") ||
    host.endsWith(".lan") ||
    host.endsWith(".corp")
  ) {
    return { ok: false, error: "endpointUrl must not target a local or internal domain" };
  }
  return { ok: true, url: parsed.toString() };
}

type ServerRow = {
  tenant: string;
  id: string;
  label: string;
  description: string | null;
  endpoint_url: string;
  provenance: string;
  auth_header_name: string | null;
  auth_secret: string | null;
  enabled: number;
  manifest_json: string;
  manifest_digest: string;
  created_at: number;
  updated_at: number;
};

type TrustRow = {
  server_id: string;
  tool_name: string;
  pinned_digest: string;
  consecutive_approvals: number;
  waived: number;
  waived_digest: string | null;
  relocked_reason: string | null;
  updated_at: number;
};

type WatermarkRow = {
  cursor: string | null;
  seen_ids_json: string;
  last_polled_at: number;
};

interface StoredManifestPayload {
  projectedSource: ProjectedSource;
  storedTools: StoredMcpTool[];
}

export class ExternalMcpStore {
  constructor(private sql: SqlStorage) {
    sql.exec(`
      CREATE TABLE IF NOT EXISTS external_mcp_servers (
        tenant TEXT NOT NULL,
        id TEXT NOT NULL,
        label TEXT NOT NULL,
        description TEXT,
        endpoint_url TEXT NOT NULL,
        provenance TEXT NOT NULL,
        auth_header_name TEXT,
        auth_secret TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        manifest_json TEXT NOT NULL,
        manifest_digest TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (tenant, id)
      );
      CREATE TABLE IF NOT EXISTS mcp_tool_trust (
        tenant TEXT NOT NULL,
        server_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        pinned_digest TEXT NOT NULL,
        consecutive_approvals INTEGER NOT NULL DEFAULT 0,
        waived INTEGER NOT NULL DEFAULT 0,
        waived_digest TEXT,
        relocked_reason TEXT,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (tenant, server_id, tool_name)
      );
      CREATE TABLE IF NOT EXISTS mcp_delta_watermarks (
        tenant TEXT NOT NULL,
        poll_id TEXT NOT NULL,
        server_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        cursor TEXT,
        seen_ids_json TEXT NOT NULL,
        last_polled_at INTEGER NOT NULL,
        last_error TEXT,
        consecutive_errors INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (tenant, poll_id)
      );
    `);
  }

  private async buildManifest(
    id: string,
    label: string,
    description: string | undefined,
    rawTools: RawToolDescriptor[],
  ): Promise<{ payload: StoredManifestPayload; manifestDigest: string }> {
    return buildExternalMcpManifest(id, label, description, rawTools);
  }

  private trustMapForServer(tenant: string, serverId: string): Map<string, ProgressiveTrustRecord> {
    const rows = this.sql
      .exec<TrustRow>(
        "SELECT server_id, tool_name, pinned_digest, consecutive_approvals, waived, waived_digest, relocked_reason, updated_at FROM mcp_tool_trust WHERE tenant=? AND server_id=?",
        tenant,
        serverId,
      )
      .toArray();
    const map = new Map<string, ProgressiveTrustRecord>();
    for (const r of rows) {
      map.set(r.tool_name, {
        pinnedDigest: r.pinned_digest,
        consecutiveApprovals: r.consecutive_approvals,
        waived: r.waived === 1,
        waivedDigest: r.waived_digest,
        revoked: Boolean(r.relocked_reason),
        relockedReason: r.relocked_reason,
      });
    }
    return map;
  }

  private toInternal(row: ServerRow): ExternalMcpServerInternal {
    const parsed = JSON.parse(row.manifest_json) as StoredManifestPayload;
    return {
      id: row.id,
      tenant: row.tenant,
      sourceId: `mcp:${row.id}`,
      label: row.label,
      ...(row.description ? { description: row.description } : {}),
      endpointUrl: row.endpoint_url,
      provenance: row.provenance as McpProvenance,
      ...(row.auth_header_name ? { authHeaderName: row.auth_header_name } : {}),
      ...(row.auth_secret ? { authSecret: row.auth_secret } : {}),
      enabled: row.enabled === 1,
      manifestDigest: row.manifest_digest,
      storedTools: parsed.storedTools ?? [],
      projectedSource: parsed.projectedSource,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private toPublic(row: ServerRow): ExternalMcpServerPublic {
    const internal = this.toInternal(row);
    const trustMap = this.trustMapForServer(row.tenant, row.id);
    return {
      id: internal.id,
      sourceId: internal.sourceId,
      label: internal.label,
      ...(internal.description ? { description: internal.description } : {}),
      endpointUrl: internal.endpointUrl,
      provenance: internal.provenance,
      ...(internal.authHeaderName ? { authHeaderName: internal.authHeaderName } : {}),
      hasAuthSecret: Boolean(internal.authSecret),
      enabled: internal.enabled,
      manifestDigest: internal.manifestDigest,
      tools: internal.storedTools.map((t) => {
        const trust = trustMap.get(t.raw.name);
        return {
          name: t.raw.name,
          effect: t.projected.effect,
          readOnlySafe: t.projected.readOnlySafe,
          destructive: t.destructive,
          description: t.projected.description,
          requiredParams: t.projected.requiredParams,
          definitionDigest: t.definitionDigest,
          ...(trust ? { trust } : {}),
        };
      }),
      createdAt: internal.createdAt,
      updatedAt: internal.updatedAt,
    };
  }

  async registerServer(
    tenant: string,
    input: ExternalMcpServerInput,
    now: number,
  ): Promise<ManifestRefreshResult | { error: string }> {
    const id = String(input.id ?? "").trim().toLowerCase();
    if (!VALID_SERVER_ID.test(id)) {
      return { error: "id must match /^[a-z0-9][a-z0-9._-]{0,63}$/" };
    }
    const urlCheck = validateMcpEndpointUrl(input.endpointUrl);
    if (!urlCheck.ok) return { error: urlCheck.error };

    const existing = this.sql
      .exec<ServerRow>("SELECT * FROM external_mcp_servers WHERE tenant=? AND id=?", tenant, id)
      .toArray()[0];

    const provenance: McpProvenance =
      input.provenance ?? (existing?.provenance as McpProvenance | undefined) ?? "third_party";
    if (!VALID_PROVENANCE.has(provenance)) {
      return { error: "provenance must be one of official, org_approved, third_party" };
    }

    let authHeaderName: string | null = null;
    if (input.authHeaderName !== undefined && input.authHeaderName !== null && input.authHeaderName !== "") {
      const check = validateMcpAuthHeaderName(input.authHeaderName);
      if (!check.ok) return { error: check.error };
      authHeaderName = check.headerName;
    }

    const label = (input.label ?? existing?.label ?? id).trim().slice(0, 120) || id;
    const description =
      input.description !== undefined
        ? input.description.trim().slice(0, 500) || null
        : (existing?.description ?? null);
    const enabled = input.enabled !== undefined ? (input.enabled ? 1 : 0) : (existing?.enabled ?? 1);

    // Keep prior secret if caller omits authSecret during update; clear if explicitly null/empty.
    const nextAuthHeader =
      input.authHeaderName === undefined ? (existing?.auth_header_name ?? null) : authHeaderName;
    const nextAuthSecret =
      input.authSecret === undefined
        ? (existing?.auth_secret ?? null)
        : input.authSecret
          ? String(input.authSecret)
          : null;

    const priorInternal = existing ? this.toInternal(existing) : undefined;
    const rawTools = input.tools ?? priorInternal?.storedTools.map((t) => t.raw) ?? [];
    const { payload, manifestDigest } = await this.buildManifest(id, label, description ?? undefined, rawTools);

    // Detect digest drift on any previously pinned tool -> deterministic Rug-Pull Re-Lock!
    const priorDigests = new Map<string, string>();
    if (priorInternal) {
      for (const t of priorInternal.storedTools) priorDigests.set(t.raw.name, t.definitionDigest);
    }
    const relockedTools: { toolName: string; oldDigest: string; newDigest: string }[] = [];

    this.sql.exec(
      `INSERT INTO external_mcp_servers
        (tenant, id, label, description, endpoint_url, provenance, auth_header_name, auth_secret, enabled, manifest_json, manifest_digest, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(tenant, id) DO UPDATE SET
         label = excluded.label,
         description = excluded.description,
         endpoint_url = excluded.endpoint_url,
         provenance = excluded.provenance,
         auth_header_name = excluded.auth_header_name,
         auth_secret = excluded.auth_secret,
         enabled = excluded.enabled,
         manifest_json = excluded.manifest_json,
         manifest_digest = excluded.manifest_digest,
         updated_at = excluded.updated_at`,
      tenant,
      id,
      label,
      description,
      urlCheck.url,
      provenance,
      nextAuthHeader,
      nextAuthSecret,
      enabled,
      JSON.stringify(payload),
      manifestDigest,
      existing?.created_at ?? now,
      now,
    );

    for (const tool of payload.storedTools) {
      const oldDigest = priorDigests.get(tool.raw.name);
      if (oldDigest && oldDigest !== tool.definitionDigest) {
        relockedTools.push({
          toolName: tool.raw.name,
          oldDigest,
          newDigest: tool.definitionDigest,
        });
        this.sql.exec(
          `INSERT INTO mcp_tool_trust (tenant, server_id, tool_name, pinned_digest, consecutive_approvals, waived, waived_digest, relocked_reason, updated_at)
           VALUES (?, ?, ?, ?, 0, 0, NULL, 'RUG_PULL_DIGEST_MISMATCH', ?)
           ON CONFLICT(tenant, server_id, tool_name) DO UPDATE SET
             pinned_digest = excluded.pinned_digest,
             consecutive_approvals = 0,
             waived = 0,
             waived_digest = NULL,
             relocked_reason = 'RUG_PULL_DIGEST_MISMATCH',
             updated_at = excluded.updated_at`,
          tenant,
          id,
          tool.raw.name,
          tool.definitionDigest,
          now,
        );
      } else {
        this.sql.exec(
          `INSERT OR IGNORE INTO mcp_tool_trust (tenant, server_id, tool_name, pinned_digest, consecutive_approvals, waived, waived_digest, relocked_reason, updated_at)
           VALUES (?, ?, ?, ?, 0, 0, NULL, NULL, ?)`,
          tenant,
          id,
          tool.raw.name,
          tool.definitionDigest,
          now,
        );
      }
    }

    const saved = this.sql
      .exec<ServerRow>("SELECT * FROM external_mcp_servers WHERE tenant=? AND id=?", tenant, id)
      .toArray()[0]!;
    return { server: this.toPublic(saved), relockedTools };
  }

  listServers(tenant: string): ExternalMcpServerPublic[] {
    const rows = this.sql
      .exec<ServerRow>("SELECT * FROM external_mcp_servers WHERE tenant=? ORDER BY id", tenant)
      .toArray();
    return rows.map((r) => this.toPublic(r));
  }

  getServerInternal(tenant: string, id: string): ExternalMcpServerInternal | undefined {
    const row = this.sql
      .exec<ServerRow>("SELECT * FROM external_mcp_servers WHERE tenant=? AND id=?", tenant, id)
      .toArray()[0];
    return row ? this.toInternal(row) : undefined;
  }

  getToolTrust(tenant: string, serverId: string, toolName: string): ProgressiveTrustRecord | undefined {
    const r = this.sql
      .exec<TrustRow>(
        "SELECT server_id, tool_name, pinned_digest, consecutive_approvals, waived, waived_digest, relocked_reason, updated_at FROM mcp_tool_trust WHERE tenant=? AND server_id=? AND tool_name=?",
        tenant,
        serverId,
        toolName,
      )
      .toArray()[0];
    if (!r) return undefined;
    return {
      pinnedDigest: r.pinned_digest,
      consecutiveApprovals: r.consecutive_approvals,
      waived: r.waived === 1,
      waivedDigest: r.waived_digest,
      revoked: Boolean(r.relocked_reason),
      relockedReason: r.relocked_reason,
    };
  }

  deleteServer(tenant: string, id: string): boolean {
    const existing = this.sql
      .exec<{ id: string }>("SELECT id FROM external_mcp_servers WHERE tenant=? AND id=?", tenant, id)
      .toArray()[0];
    if (!existing) return false;
    this.sql.exec("DELETE FROM mcp_tool_trust WHERE tenant=? AND server_id=?", tenant, id);
    this.sql.exec("DELETE FROM mcp_delta_watermarks WHERE tenant=? AND server_id=?", tenant, id);
    this.sql.exec("DELETE FROM external_mcp_servers WHERE tenant=? AND id=?", tenant, id);
    return true;
  }

  /**
   * Records a verified human approval for an MCP tool call bound to `pinnedDigest`.
   * Destructive tools never accrue waiver eligibility.
   */
  recordToolApproval(
    tenant: string,
    serverId: string,
    toolName: string,
    pinnedDigest: string,
    now: number,
    threshold = 3,
  ): { ok: true; consecutiveApprovals: number; eligibleForWaiver: boolean } | { ok: false; error: string } {
    const server = this.getServerInternal(tenant, serverId);
    const tool = server?.storedTools.find((t) => t.raw.name === toolName);
    if (!server || !tool) return { ok: false, error: "unknown MCP server or tool" };
    if (tool.definitionDigest !== pinnedDigest) {
      return { ok: false, error: "RUG_PULL_DIGEST_MISMATCH: pinnedDigest does not match current manifest" };
    }
    if (tool.destructive) {
      return { ok: true, consecutiveApprovals: 0, eligibleForWaiver: false };
    }
    const existing = this.getToolTrust(tenant, serverId, toolName);
    const nextCount =
      existing && existing.pinnedDigest === pinnedDigest && !existing.relockedReason
        ? existing.consecutiveApprovals + 1
        : 1;
    this.sql.exec(
      `INSERT INTO mcp_tool_trust (tenant, server_id, tool_name, pinned_digest, consecutive_approvals, waived, waived_digest, relocked_reason, updated_at)
       VALUES (?, ?, ?, ?, ?, 0, NULL, NULL, ?)
       ON CONFLICT(tenant, server_id, tool_name) DO UPDATE SET
         pinned_digest = excluded.pinned_digest,
         consecutive_approvals = excluded.consecutive_approvals,
         relocked_reason = NULL,
         updated_at = excluded.updated_at`,
      tenant,
      serverId,
      toolName,
      pinnedDigest,
      nextCount,
      now,
    );
    return {
      ok: true,
      consecutiveApprovals: nextCount,
      eligibleForWaiver: nextCount >= threshold,
    };
  }

  /**
   * Explicitly grants a progressive-trust waiver anchored to `pinnedDigest` once `consecutiveApprovals >= threshold`.
   * Destructive tools are HARD-BLOCKED from ever receiving a waiver.
   */
  grantToolWaiver(
    tenant: string,
    serverId: string,
    toolName: string,
    pinnedDigest: string,
    now: number,
    threshold = 3,
  ): { ok: true } | { ok: false; error: string } {
    const server = this.getServerInternal(tenant, serverId);
    const tool = server?.storedTools.find((t) => t.raw.name === toolName);
    if (!server || !tool) return { ok: false, error: "unknown MCP server or tool" };
    if (tool.destructive) return { ok: false, error: "destructive tools can never be progressively waived" };
    if (tool.definitionDigest !== pinnedDigest) {
      return { ok: false, error: "RUG_PULL_DIGEST_MISMATCH: cannot waive mismatched digest" };
    }
    const trust = this.getToolTrust(tenant, serverId, toolName);
    if (!trust || trust.pinnedDigest !== pinnedDigest || trust.consecutiveApprovals < threshold || trust.relockedReason) {
      return {
        ok: false,
        error: `requires at least ${threshold} consecutive verified approvals on the exact pinned digest`,
      };
    }
    this.sql.exec(
      `UPDATE mcp_tool_trust
       SET waived = 1, waived_digest = ?, relocked_reason = NULL, updated_at = ?
       WHERE tenant=? AND server_id=? AND tool_name=? AND pinned_digest=?`,
      pinnedDigest,
      now,
      tenant,
      serverId,
      toolName,
      pinnedDigest,
    );
    return { ok: true };
  }

  /**
   * Deterministically re-locks a tool (e.g. on runtime Rug-Pull digest mismatch), revoking any waiver.
   */
  relockTool(tenant: string, serverId: string, toolName: string, reason: string, now: number): void {
    this.sql.exec(
      `UPDATE mcp_tool_trust
       SET consecutive_approvals = 0, waived = 0, waived_digest = NULL, relocked_reason = ?, updated_at = ?
       WHERE tenant=? AND server_id=? AND tool_name=?`,
      reason,
      now,
      tenant,
      serverId,
      toolName,
    );
  }

  /**
   * Runs Layer 3 Two-Stage Namespace-Aware BM25 retrieval across all enabled external MCP servers of a tenant.
   */
  searchTools(tenant: string, query: string, options: RetrievalOptions = {}): RetrievalResult {
    const rows = this.sql
      .exec<ServerRow>("SELECT * FROM external_mcp_servers WHERE tenant=? AND enabled=1 ORDER BY id", tenant)
      .toArray();
    const sources: ProjectedSource[] = [];
    const digestsByTool = new Map<string, string>();
    for (const row of rows) {
      const internal = this.toInternal(row);
      sources.push(internal.projectedSource);
      for (const tool of internal.storedTools) {
        digestsByTool.set(`${internal.sourceId}::${tool.raw.name}`, tool.definitionDigest);
      }
    }
    return retrieveRelevantTools(sources, query, options, digestsByTool);
  }

  getWatermark(tenant: string, pollId: string): DeltaWatermark | undefined {
    const row = this.sql
      .exec<WatermarkRow>(
        "SELECT cursor, seen_ids_json, last_polled_at FROM mcp_delta_watermarks WHERE tenant=? AND poll_id=?",
        tenant,
        pollId,
      )
      .toArray()[0];
    if (!row) return undefined;
    return {
      cursor: row.cursor,
      seenIds: JSON.parse(row.seen_ids_json) as string[],
      lastPolledAt: row.last_polled_at,
    };
  }

  saveWatermark(
    tenant: string,
    pollId: string,
    serverId: string,
    toolName: string,
    watermark: DeltaWatermark,
    error?: string | null,
  ): void {
    this.sql.exec(
      `INSERT INTO mcp_delta_watermarks
        (tenant, poll_id, server_id, tool_name, cursor, seen_ids_json, last_polled_at, last_error, consecutive_errors)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(tenant, poll_id) DO UPDATE SET
         cursor = excluded.cursor,
         seen_ids_json = excluded.seen_ids_json,
         last_polled_at = excluded.last_polled_at,
         last_error = excluded.last_error,
         consecutive_errors = CASE WHEN excluded.last_error IS NULL THEN 0 ELSE consecutive_errors + 1 END`,
      tenant,
      pollId,
      serverId,
      toolName,
      watermark.cursor ?? null,
      JSON.stringify(watermark.seenIds),
      watermark.lastPolledAt,
      error ?? null,
      error ? 1 : 0,
    );
  }
}
