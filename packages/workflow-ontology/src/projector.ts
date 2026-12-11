/**
 * Generalized, connector-agnostic Asset Projector & Workflow Compiler.
 *
 * Works over ANY MCP server (`tools/list`, `resources/list`), Agent Skill manifest, CLI toolset,
 * or `always-on-agents` Connector Declaration with ZERO hardcoded business connector logic.
 *
 * Design principles:
 *  - Fail-closed risk tiering: highest matching risk wins (`proposeHighWrite` > `lowWrite` > `read`);
 *    unrecognized/ambiguous tools default to `proposeHighWrite`.
 *  - Grounded projection: every discovered `OntologyObject` and `OntologyLink` must pass L1 guards
 *    (`validateOntologyObject` / `validateProposedLink`) with `>=1 trusted_internal` evidence.
 *  - Plain-language previews: zero technical jargon (no Trigger/Action/Agent/Gate words).
 */

import { digest } from "./digest";
import { renderFiltersHuman, validateRoutingFilters } from "./filters";
import { validateOntologyObject, validateProposedLink } from "./guard";
import type {
  AssetSourceInput,
  CapabilityEffectTier,
  OntologyLink,
  OntologyObject,
  OntologyObjectInput,
  OntologySnapshot,
  ProbeSuggestion,
  ProjectedCapability,
  ProjectedSource,
  ProposedLinkInput,
  RawToolDescriptor,
  WorkflowCompileInput,
  WorkflowCompileResult,
} from "./types";

const HIGH_WRITE_VERBS = new Set([
  "delete",
  "del",
  "remove",
  "rm",
  "destroy",
  "drop",
  "purge",
  "revoke",
  "merge",
  "approve",
  "reject",
  "publish",
  "deploy",
  "release",
  "transfer",
  "grant",
  "invite",
  "kick",
  "ban",
  "archive",
  "close",
  "reopen",
  "send",
  "reply",
  "broadcast",
  "notify",
  "urgent",
  "buzz",
  "submit",
  "execute",
  "exec",
  "run",
  "trigger",
  "bash",
  "shell",
  "login",
  "logout",
  "uninstall",
  "install",
  "cancel",
  "stop",
  "kill",
  "revert",
  "rollback",
  "disable",
  "enable",
  "wipe",
  "truncate",
  "overwrite",
  "reset",
  "cleanup",
  "push",
]);

/** Unambiguous destructive stems that escalate even when inflected mid-description (e.g. "Permanently deletes ..."). */
const DESTRUCTIVE_STEMS = new Set([
  "delete",
  "remove",
  "destroy",
  "drop",
  "purge",
  "wipe",
  "truncate",
  "overwrite",
  "revoke",
  "transfer",
  "merge",
  "kill",
  "ban",
  "kick",
  "uninstall",
  "rollback",
  "revert",
  "disable",
]);

/** Nouns that escalate a scoped write verb (e.g. `create_role`, `update_permission`) to `proposeHighWrite`. */
const SENSITIVE_NOUNS = new Set([
  "permission",
  "permissions",
  "perm",
  "advperm",
  "role",
  "roles",
  "secret",
  "secrets",
  "token",
  "tokens",
  "auth",
  "credential",
  "credentials",
]);

const LOW_WRITE_VERBS = new Set([
  "create",
  "add",
  "update",
  "edit",
  "patch",
  "set",
  "write",
  "put",
  "post",
  "append",
  "insert",
  "assign",
  "unassign",
  "move",
  "copy",
  "rename",
  "upload",
  "import",
  "save",
  "mark",
  "pin",
  "unpin",
  "star",
  "subscribe",
  "unsubscribe",
  "sync",
  "upsert",
  "sort",
  "format",
  "resize",
  "freeze",
  "replace",
  "fill",
  "clear",
  "react",
  "modify",
  "apply",
]);

/** Tokens that act as nouns in read calls (`base_record_list`, `list_comments`) but writes when standalone (`github_comment`). */
const AMBIGUOUS_LOW_WRITE_TOKENS = new Set([
  "new",
  "comment",
  "label",
  "labels",
  "tag",
  "tags",
  "record",
  "draft",
]);

const READ_VERBS = new Set([
  "get",
  "list",
  "ls",
  "search",
  "find",
  "read",
  "fetch",
  "view",
  "query",
  "status",
  "inspect",
  "describe",
  "meta",
  "metadata",
  "info",
  "agenda",
  "lookup",
  "diff",
  "compare",
  "download",
  "show",
  "count",
  "stats",
  "summary",
  "whoami",
  "tree",
  "children",
  "freebusy",
  "discover",
  "browse",
  "cat",
  "head",
  "tail",
  "preview",
]);

const PROBE_SIGNAL_TOKENS = new Set([
  "list",
  "ls",
  "search",
  "find",
  "meta",
  "metadata",
  "info",
  "get",
  "fetch",
  "read",
  "query",
  "tree",
  "children",
  "inspect",
  "describe",
  "status",
  "lookup",
  "agenda",
  "discover",
  "browse",
  "view",
]);

function stemEnglishVerb(token: string): string {
  if (token.length >= 5 && token.endsWith("ies")) return token.slice(0, -3) + "y";
  if (token.length >= 5 && /(?:sh|ch|x|z)es$/.test(token)) return token.slice(0, -2);
  if (token.length >= 4 && token.endsWith("s") && !token.endsWith("ss") && token !== "news" && token !== "status") {
    return token.slice(0, -1);
  }
  return token;
}

function tokenizeName(raw: string): string[] {
  return raw
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function requiredParamsFromSchema(schema?: Record<string, unknown>): string[] {
  if (!schema || typeof schema !== "object") return [];
  const req = schema.required;
  if (!Array.isArray(req)) return [];
  return req.filter((v): v is string => typeof v === "string" && v.trim().length > 0);
}

/**
 * Deterministic, fail-closed capability risk classifier for arbitrary MCP/Skill/CLI tools.
 * Never depends on hardcoded business vendor names.
 */
export function classifyCapabilityEffect(tool: RawToolDescriptor): {
  effect: CapabilityEffectTier;
  reason: string;
} {
  if (tool.effect) {
    return { effect: tool.effect, reason: "declared_effect" };
  }
  if (tool.annotations?.destructiveHint === true) {
    return { effect: "proposeHighWrite", reason: "mcp_destructive_hint" };
  }

  const nameTokens = tokenizeName(tool.name);
  const descTokens = tool.description ? tokenizeName(tool.description.slice(0, 240)) : [];
  const hasSensitiveNoun = (tokens: string[]) => tokens.some((t) => SENSITIVE_NOUNS.has(t));

  // 1. Unambiguous high-impact verbs in the tool name always win (even over self-reported readOnlyHint).
  for (const t of nameTokens) {
    if (HIGH_WRITE_VERBS.has(t)) {
      return { effect: "proposeHighWrite", reason: `name_high_write_verb:${t}` };
    }
  }
  // 2. Unambiguous write verbs (escalated to proposeHighWrite when touching roles/permissions/secrets).
  for (const t of nameTokens) {
    if (LOW_WRITE_VERBS.has(t)) {
      if (hasSensitiveNoun(nameTokens)) {
        return { effect: "proposeHighWrite", reason: `name_sensitive_write:${t}` };
      }
      return { effect: "lowWrite", reason: `name_low_write_verb:${t}` };
    }
  }
  // 3. Explicit read verbs (so nouns like `record` in `base_record_list` or `role` in `base_role_list` stay read-only).
  for (const t of nameTokens) {
    if (READ_VERBS.has(t)) {
      return { effect: "read", reason: `name_read_verb:${t}` };
    }
  }
  // 4. Standalone noun-verbs without a read verb (e.g. `github_comment`, `ontology_record_feedback`).
  for (const t of nameTokens) {
    if (AMBIGUOUS_LOW_WRITE_TOKENS.has(t)) {
      return { effect: "lowWrite", reason: `name_low_write_action:${t}` };
    }
  }

  // Secondary pass over concise description if the tool name itself is opaque.
  // Normalize 3rd-person singular prose verbs at the start of the description ("Deletes ...",
  // "Modifies ...", "Lists ...") and unambiguous destructive stems anywhere in the description.
  const leadDesc = descTokens.length > 0 ? stemEnglishVerb(descTokens[0]) : "";
  if (leadDesc && HIGH_WRITE_VERBS.has(leadDesc)) {
    return { effect: "proposeHighWrite", reason: `desc_lead_high_write_verb:${leadDesc}` };
  }
  for (const t of descTokens) {
    const stemmed = stemEnglishVerb(t);
    if (HIGH_WRITE_VERBS.has(t) || DESTRUCTIVE_STEMS.has(stemmed)) {
      return { effect: "proposeHighWrite", reason: `desc_high_write_verb:${stemmed}` };
    }
  }
  if (leadDesc && LOW_WRITE_VERBS.has(leadDesc)) {
    return {
      effect: hasSensitiveNoun(descTokens) ? "proposeHighWrite" : "lowWrite",
      reason: `desc_lead_write_verb:${leadDesc}`,
    };
  }
  for (const t of descTokens) {
    if (LOW_WRITE_VERBS.has(t)) {
      return {
        effect: hasSensitiveNoun(descTokens) ? "proposeHighWrite" : "lowWrite",
        reason: `desc_write_verb:${t}`,
      };
    }
  }
  if (leadDesc && READ_VERBS.has(leadDesc)) {
    return { effect: "read", reason: `desc_lead_read_verb:${leadDesc}` };
  }
  for (const t of descTokens) {
    if (READ_VERBS.has(t)) {
      return { effect: "read", reason: `desc_read_verb:${t}` };
    }
  }

  // Self-reported MCP readOnlyHint is strictly a last-resort tie-breaker for opaque names/descriptions
  // with zero write signals (and never qualifies a tool as an automatic discovery probe on its own).
  if (tool.annotations?.readOnlyHint === true) {
    return { effect: "read", reason: "mcp_read_only_hint_opaque" };
  }

  // Fail closed: unknown operations require explicit human approval until proven read-only.
  return { effect: "proposeHighWrite", reason: "unknown_fail_closed" };
}

export function projectAssetSource(input: AssetSourceInput): ProjectedSource {
  const sourceId = input.id.trim().toLowerCase();
  const capabilities: ProjectedCapability[] = [];
  const seenKeys = new Set<string>();

  for (const tool of input.tools) {
    const key = tool.name?.trim();
    if (!key || seenKeys.has(key)) continue;
    seenKeys.add(key);

    const { effect, reason } = classifyCapabilityEffect(tool);
    const readOnlySafe = effect === "read";
    const requiredParams = requiredParamsFromSchema(tool.inputSchema);
    const tokens = tokenizeName(key);
    const probeCandidate =
      readOnlySafe &&
      requiredParams.length <= 3 &&
      tokens.some((t) => PROBE_SIGNAL_TOKENS.has(t));

    capabilities.push({
      key,
      sourceId,
      effect,
      effectReason: reason,
      readOnlySafe,
      probeCandidate,
      description: (tool.description ?? "").trim().slice(0, 320),
      requiredParams,
    });
  }

  return {
    id: sourceId,
    kind: input.kind,
    label: input.label?.trim() || input.id.trim(),
    ...(input.description?.trim() ? { description: input.description.trim().slice(0, 320) } : {}),
    capabilities,
    resources: (input.resources ?? []).filter((r) => Boolean(r?.uri?.trim())),
    triggers: (input.triggers ?? []).filter((t) => Boolean(t?.key?.trim())),
  };
}

/**
 * Generates an ordered read-only discovery probe plan from arbitrary projected sources.
 * Zero-required-param enumeration tools and MCP resources come first so cold-start discovery
 * can bootstrap real workspace objects without guessing IDs.
 */
export function planReadOnlyProbes(sources: ProjectedSource[]): ProbeSuggestion[] {
  const suggestions: ProbeSuggestion[] = [];

  for (const src of sources) {
    for (const res of src.resources) {
      suggestions.push({
        sourceId: src.id,
        kind: "resource",
        target: res.uri,
        requiredParams: [],
        reason: res.description?.trim() || `Read MCP resource ${res.name ?? res.uri}`,
      });
    }
    for (const cap of src.capabilities) {
      if (!cap.probeCandidate) continue;
      suggestions.push({
        sourceId: src.id,
        kind: "tool",
        target: cap.key,
        requiredParams: cap.requiredParams,
        reason: cap.description || `Read-only discovery probe (${cap.effectReason})`,
      });
    }
  }

  // Sort: resources & 0-param discovery probes first, then fewest required params, then deterministic key order.
  suggestions.sort((a, b) => {
    if (a.requiredParams.length !== b.requiredParams.length) {
      return a.requiredParams.length - b.requiredParams.length;
    }
    if (a.kind !== b.kind) return a.kind === "resource" ? -1 : 1;
    return `${a.sourceId}:${a.target}`.localeCompare(`${b.sourceId}:${b.target}`);
  });

  return suggestions;
}

export interface ProjectWorkspaceResult {
  snapshot: OntologySnapshot;
  rejectedObjects: { input: OntologyObjectInput; errors: string[] }[];
  rejectedLinks: { input: ProposedLinkInput; errors: string[] }[];
}

export async function projectWorkspaceSnapshot(params: {
  workspaceId: string;
  sources: AssetSourceInput[];
  objects?: OntologyObjectInput[];
  links?: (OntologyLink | ProposedLinkInput)[];
  rawSourceByCallId?: ReadonlyMap<string, string>;
  onlineAcceptRate?: number;
  now?: number;
}): Promise<ProjectWorkspaceResult> {
  const now = params.now ?? Date.now();
  const projectedSources = params.sources.map(projectAssetSource).sort((a, b) => a.id.localeCompare(b.id));
  const probePlan = planReadOnlyProbes(projectedSources);

  const objectMap = new Map<string, OntologyObject>();
  const rejectedObjects: { input: OntologyObjectInput; errors: string[] }[] = [];
  for (const rawObj of params.objects ?? []) {
    const check = validateOntologyObject(rawObj, now, params.rawSourceByCallId);
    if (!check.accepted || !check.object) {
      rejectedObjects.push({ input: rawObj, errors: check.errors });
      continue;
    }
    objectMap.set(check.object.id, check.object);
  }
  const objects = [...objectMap.values()].sort((a, b) => a.id.localeCompare(b.id));

  const linkMap = new Map<string, OntologyLink>();
  const rejectedLinks: { input: ProposedLinkInput; errors: string[] }[] = [];
  for (const rawLink of params.links ?? []) {
    if ("id" in rawLink && "status" in rawLink && "lastVerifiedAt" in rawLink) {
      // Already-stored link: still re-validate relation & evidence invariants fail-closed.
      const check = validateProposedLink(
        {
          from: rawLink.from,
          relation: rawLink.relation,
          to: rawLink.to,
          scopeNote: rawLink.scopeNote,
          confidence: rawLink.confidence,
          evidence: rawLink.evidence,
          discoveredBy: rawLink.discoveredBy,
        },
        rawLink.lastVerifiedAt,
        params.rawSourceByCallId,
      );
      if (check.accepted) {
        linkMap.set(rawLink.id, rawLink);
      } else {
        rejectedLinks.push({
          input: {
            from: rawLink.from,
            relation: rawLink.relation,
            to: rawLink.to,
            scopeNote: rawLink.scopeNote,
            confidence: rawLink.confidence,
            evidence: rawLink.evidence,
            discoveredBy: rawLink.discoveredBy,
          },
          errors: check.errors,
        });
      }
      continue;
    }

    const check = validateProposedLink(rawLink, now, params.rawSourceByCallId);
    if (!check.accepted || !check.link) {
      rejectedLinks.push({ input: rawLink, errors: check.errors });
      continue;
    }
    linkMap.set(check.link.id, check.link);
  }
  const links = [...linkMap.values()].sort((a, b) => a.id.localeCompare(b.id));

  const connectedIds = new Set<string>();
  const staleLinkIds: string[] = [];
  for (const l of links) {
    if (l.status === "stale") staleLinkIds.push(l.id);
    if (l.status === "verified" || l.status === "proposed") {
      connectedIds.add(l.from);
      connectedIds.add(l.to);
    }
  }
  const unlinkedObjectIds = objects.filter((o) => !connectedIds.has(o.id)).map((o) => o.id);

  const canonicalPayload = {
    schemaVersion: 1,
    workspaceId: params.workspaceId,
    sources: projectedSources.map((s) => ({
      id: s.id,
      kind: s.kind,
      capabilities: s.capabilities.map((c) => ({ key: c.key, effect: c.effect })),
      triggers: s.triggers.map((t) => t.key),
    })),
    objects: objects.map((o) => ({ id: o.id, objectType: o.objectType, label: o.label, audience: o.audience })),
    links: links.map((l) => ({ id: l.id, status: l.status, confidence: l.confidence })),
  };
  const snapDigest = (await digest(canonicalPayload)).slice(0, 16);

  return {
    snapshot: {
      schemaVersion: 1,
      workspaceId: params.workspaceId,
      generatedAt: new Date(now).toISOString(),
      digest: snapDigest,
      sources: projectedSources,
      objects,
      links,
      probePlan,
      health: {
        totalSources: projectedSources.length,
        totalCapabilities: projectedSources.reduce((n, s) => n + s.capabilities.length, 0),
        totalObjects: objects.length,
        totalLinks: links.length,
        linkedObjects: objects.length - unlinkedObjectIds.length,
        unlinkedObjectIds,
        staleLinkIds,
        ...(params.onlineAcceptRate !== undefined ? { onlineAcceptRate: params.onlineAcceptRate } : {}),
      },
    },
    rejectedObjects,
    rejectedLinks,
  };
}

/**
 * Compiles and validates a workflow plan against a projected OntologySnapshot:
 *  - Validates 0-token routing filters (fail-closed on unknown fields/PII).
 *  - Checks every requested tool against registered asset capabilities & risk tiers.
 *  - Surfaces `proposeHighWrite` tools requiring per-action human approval.
 *  - Attaches relevant grounded `OntologyLink`s (ignoring `stale` and `rejected` edges!).
 *  - Computes deterministic semantic IR digest and plain-language preview.
 */
export async function compileWorkflowFromSnapshot(
  snapshot: OntologySnapshot,
  input: WorkflowCompileInput,
): Promise<WorkflowCompileResult> {
  const errors: string[] = [];
  const warnings: string[] = [];
  const language = input.language ?? (/[\u3400-\u9fff]/u.test(`${input.name} ${input.instructions}`) ? "zh-CN" : "en");
  const zh = language === "zh-CN";

  if (!input.name?.trim()) errors.push("MISSING_NAME: workflow name is required");
  if (!input.targetObjectId?.trim()) errors.push("MISSING_TARGET: targetObjectId is required");
  if (!input.instructions?.trim()) errors.push("MISSING_INSTRUCTIONS: workflow instructions are required");
  if (!input.stopWhen?.trim()) errors.push("MISSING_STOP_WHEN: explicit stop condition is required");
  if (!Array.isArray(input.tools) || input.tools.length === 0) errors.push("MISSING_TOOLS: at least one tool is required");
  if ((!Array.isArray(input.triggers) || input.triggers.length === 0) && !input.schedule?.trim()) {
    errors.push("MISSING_TRIGGER: at least one trigger event or schedule is required");
  }

  const filters = input.filters ?? [];
  const filterCheck = validateRoutingFilters(filters);
  if (!filterCheck.ok) errors.push(...filterCheck.errors);

  const capIndex = new Map<string, ProjectedCapability>();
  for (const src of snapshot.sources) {
    for (const cap of src.capabilities) {
      capIndex.set(cap.key, cap);
      capIndex.set(`${src.id}:${cap.key}`, cap);
    }
  }

  const toolTiers: WorkflowCompileResult["toolTiers"] = [];
  const requiresPerActionApproval: string[] = [];
  const unsupportedTools: string[] = [];

  for (const t of input.tools ?? []) {
    const cap = capIndex.get(t);
    if (!cap) {
      toolTiers.push({ tool: t, effect: "unknown" });
      unsupportedTools.push(t);
    } else {
      toolTiers.push({ tool: t, sourceId: cap.sourceId, effect: cap.effect });
      if (cap.effect === "proposeHighWrite") requiresPerActionApproval.push(t);
    }
  }

  if (unsupportedTools.length > 0) {
    errors.push(
      zh
        ? `UNSUPPORTED_TOOLS: 当前已接入资产不支持所选能力（${unsupportedTools.join("、")}），请改为已投影的可用能力或先接入对应工具。`
        : `UNSUPPORTED_TOOLS: requested capabilities (${unsupportedTools.join(", ")}) are not registered in the current ontology snapshot.`,
    );
  }

  const targetObj = snapshot.objects.find((o) => o.id === input.targetObjectId);
  if (!targetObj) {
    warnings.push(
      zh
        ? `目标对象 ${input.targetObjectId} 尚未在当前工作区 Ontology 快照中观测到，请先执行只读探针确认。`
        : `Target object ${input.targetObjectId} has not been observed in the current ontology snapshot yet.`,
    );
  }

  const destObj = input.destinationObjectId
    ? snapshot.objects.find((o) => o.id === input.destinationObjectId)
    : undefined;

  // Gather active (verified or proposed) links touching target or destination; warn on stale links.
  const scopeIds = new Set<string>([input.targetObjectId, ...(input.destinationObjectId ? [input.destinationObjectId] : [])]);
  const relatedLinks: OntologyLink[] = [];
  for (const link of snapshot.links) {
    if (!scopeIds.has(link.from) && !scopeIds.has(link.to)) continue;
    if (link.status === "stale") {
      warnings.push(
        zh
          ? `关联关系「${link.from} ${link.relation} ${link.to}」已标记过期（stale），未自动带入，建议重新核验。`
          : `Link "${link.from} ${link.relation} ${link.to}" is marked stale and was excluded pending re-verification.`,
      );
      continue;
    }
    if (link.status === "verified" || link.status === "proposed") {
      relatedLinks.push(link);
    }
  }

  if (errors.length > 0) {
    return {
      ok: false,
      errors,
      warnings,
      toolTiers,
      requiresPerActionApproval,
      unsupportedTools,
      relatedLinks,
    };
  }

  const irDigest = (
    await digest({
      name: input.name.trim(),
      targetObjectId: input.targetObjectId.trim(),
      destinationObjectId: input.destinationObjectId?.trim() ?? null,
      triggers: [...(input.triggers ?? [])].sort(),
      schedule: input.schedule?.trim() ?? null,
      timeZone: input.timeZone?.trim() ?? null,
      filters,
      tools: [...input.tools].sort(),
      instructions: input.instructions.trim(),
      stopWhen: input.stopWhen.trim(),
      ontologyLinkIds: relatedLinks.map((l) => l.id).sort(),
    })
  ).slice(0, 16);

  const lines: string[] = [];
  if (zh) {
    lines.push(`工作流预览 · ${input.name.trim()} · #${irDigest}`);
    lines.push("");
    lines.push(input.instructions.trim());
    lines.push("");
    lines.push(`目标范围：${targetObj ? `${targetObj.label}（${targetObj.id}）` : input.targetObjectId}`);
    if (destObj || input.destinationObjectId) {
      lines.push(`汇报去向：${destObj ? `${destObj.label}（${destObj.id}）` : input.destinationObjectId}`);
    }
    const whenParts: string[] = [];
    if (input.triggers.length) whenParts.push(input.triggers.join("、"));
    if (input.schedule) whenParts.push(`定时 ${input.schedule}${input.timeZone ? `（${input.timeZone}）` : ""}`);
    lines.push(`何时运行：${whenParts.join("；")}`);
    if (filters.length) lines.push(`筛选条件：${renderFiltersHuman(filters, "zh-CN")}`);
    if (relatedLinks.length) {
      const linkSummary = relatedLinks
        .slice(0, 6)
        .map((l) => `${l.from} → ${l.relation} → ${l.to}${l.scopeNote ? `（${l.scopeNote}）` : ""}`)
        .join("；");
      lines.push(`自动关联依据：${linkSummary}`);
    }
    const capSummary = toolTiers
      .map((t) =>
        t.effect === "read"
          ? `${t.tool}（只读）`
          : t.effect === "lowWrite"
            ? `${t.tool}（低风险写入）`
            : `${t.tool}（高影响操作·需逐次确认）`,
      )
      .join("、");
    lines.push(`能力范围：${capSummary}`);
    lines.push(`停止条件：${input.stopWhen.trim()}`);
    if (requiresPerActionApproval.length) {
      lines.push(`安全保护：高影响操作（${requiresPerActionApproval.join("、")}）不会自动执行，每次触发前都会单独请你确认。`);
    }
    lines.push("确认启用吗？直接回复「同意」或「拒绝」即可。");
  } else {
    lines.push(`Workflow Preview · ${input.name.trim()} · #${irDigest}`);
    lines.push("");
    lines.push(input.instructions.trim());
    lines.push("");
    lines.push(`Scope: ${targetObj ? `${targetObj.label} (${targetObj.id})` : input.targetObjectId}`);
    if (destObj || input.destinationObjectId) {
      lines.push(`Report to: ${destObj ? `${destObj.label} (${destObj.id})` : input.destinationObjectId}`);
    }
    const whenParts: string[] = [];
    if (input.triggers.length) whenParts.push(input.triggers.join(", "));
    if (input.schedule) whenParts.push(`schedule ${input.schedule}${input.timeZone ? ` (${input.timeZone})` : ""}`);
    lines.push(`When it runs: ${whenParts.join("; ")}`);
    if (filters.length) lines.push(`Filters: ${renderFiltersHuman(filters, "en")}`);
    if (relatedLinks.length) {
      const linkSummary = relatedLinks
        .slice(0, 6)
        .map((l) => `${l.from} -> ${l.relation} -> ${l.to}${l.scopeNote ? ` (${l.scopeNote})` : ""}`)
        .join("; ");
      lines.push(`Grounded links: ${linkSummary}`);
    }
    const capSummary = toolTiers
      .map((t) =>
        t.effect === "read"
          ? `${t.tool} (read-only)`
          : t.effect === "lowWrite"
            ? `${t.tool} (scoped write)`
            : `${t.tool} (high-impact · requires per-action approval)`,
      )
      .join(", ");
    lines.push(`Capabilities: ${capSummary}`);
    lines.push(`Stop condition: ${input.stopWhen.trim()}`);
    if (requiresPerActionApproval.length) {
      lines.push(
        `Safety guard: high-impact capabilities (${requiresPerActionApproval.join(", ")}) require per-action human approval.`,
      );
    }
    lines.push("Reply to confirm or decline.");
  }

  return {
    ok: true,
    errors: [],
    warnings,
    irDigest,
    toolTiers,
    requiresPerActionApproval,
    unsupportedTools: [],
    relatedLinks,
    previewText: lines.join("\n"),
  };
}
