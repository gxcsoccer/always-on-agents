#!/usr/bin/env node
// Generated from packages/workflow-ontology/src/mcp-cli.ts — run `node packages/workflow-ontology/scripts/build-mcp.mjs` to update.

// packages/workflow-ontology/src/mcp-cli.ts
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline";

// packages/workflow-ontology/src/digest.ts
function snapshot(value, ancestors = /* @__PURE__ */ new Set()) {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "object" || !value) throw new TypeError("expected JSON data");
  if (ancestors.has(value)) throw new TypeError("cyclic data");
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      if (Reflect.ownKeys(value).length !== value.length + 1) throw new TypeError("invalid JSON array");
      const items = [];
      for (let i = 0; i < value.length; i++) {
        const field = Object.getOwnPropertyDescriptor(value, String(i));
        if (!field || !("value" in field)) throw new TypeError("invalid JSON array element");
        items.push(snapshot(field.value, ancestors));
      }
      return items;
    }
    const proto = Object.getPrototypeOf(value);
    if (proto !== null && proto !== Object.prototype) throw new TypeError("expected a plain object");
    const result = /* @__PURE__ */ Object.create(null);
    const keys = Object.keys(value).sort();
    if (keys.length !== Reflect.ownKeys(value).length) throw new TypeError("non-JSON object key");
    for (const key of keys) {
      const field = Object.getOwnPropertyDescriptor(value, key);
      if (!("value" in field) || ["__proto__", "prototype", "constructor"].includes(key))
        throw new TypeError("unsupported JSON property " + key);
      result[key] = snapshot(field.value, ancestors);
    }
    return result;
  } finally {
    ancestors.delete(value);
  }
}
async function digest(data) {
  const bytes = new TextEncoder().encode(JSON.stringify(snapshot(data)));
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join("");
}

// packages/workflow-ontology/src/filters.ts
var VALID_FIELDS = /* @__PURE__ */ new Set(["draft", "baseRef", "action", "conclusion"]);
var VALID_OPS = /* @__PURE__ */ new Set(["eq", "neq", "in"]);
var MAX_FILTERS = 8;
function validateRoutingFilters(filters) {
  if (!Array.isArray(filters)) return { ok: false, errors: ["filters must be an array"] };
  if (filters.length > MAX_FILTERS) return { ok: false, errors: [`at most ${MAX_FILTERS} routing filters are supported`] };
  const errors = [];
  for (let i = 0; i < filters.length; i++) {
    const raw = filters[i];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      errors.push(`filter[${i}] must be an object`);
      continue;
    }
    const f = raw;
    if (typeof f.field !== "string" || !VALID_FIELDS.has(f.field)) {
      errors.push(`filter[${i}].field "${String(f.field)}" is not a supported routing field`);
      continue;
    }
    if (typeof f.op !== "string" || !VALID_OPS.has(f.op)) {
      errors.push(`filter[${i}].op "${String(f.op)}" is not a supported operator`);
      continue;
    }
    if (f.field === "draft") {
      if (f.op === "in" || typeof f.value !== "boolean") {
        errors.push(`filter[${i}] on "draft" requires eq/neq with a boolean value`);
      }
    } else if (f.op === "in") {
      if (!Array.isArray(f.value) || !f.value.length || f.value.length > 16 || f.value.some((v) => typeof v !== "string" || !v.trim())) {
        errors.push(`filter[${i}] with op "in" requires a non-empty string array (max 16)`);
      }
    } else if (typeof f.value !== "string" || !f.value.trim() || f.value.length > 120) {
      errors.push(`filter[${i}] on "${f.field}" requires a non-empty string value`);
    }
  }
  return { ok: errors.length === 0, errors };
}
function renderFiltersHuman(filters, language) {
  const zh = language === "zh-CN";
  return filters.map((f) => {
    if (f.field === "draft") {
      const wantDraft = f.op === "eq" ? f.value === true : f.value === false;
      return wantDraft ? zh ? "\u4EC5\u8349\u7A3F PR" : "draft PRs only" : zh ? "\u6392\u9664\u8349\u7A3F PR" : "non-draft PRs only";
    }
    if (f.field === "baseRef") {
      const val2 = Array.isArray(f.value) ? f.value.join(" / ") : String(f.value);
      if (f.op === "neq") return zh ? `\u6392\u9664\u76EE\u6807\u5206\u652F ${val2}` : `excluding base branch ${val2}`;
      return zh ? `\u76EE\u6807\u5206\u652F\u4E3A ${val2}` : `targeting branch ${val2}`;
    }
    if (f.field === "conclusion") {
      const val2 = Array.isArray(f.value) ? f.value.join(" / ") : String(f.value);
      return f.op === "neq" ? zh ? `\u68C0\u67E5\u7ED3\u679C\u4E0D\u4E3A ${val2}` : `check conclusion != ${val2}` : zh ? `\u68C0\u67E5\u7ED3\u679C\u4E3A ${val2}` : `check conclusion is ${val2}`;
    }
    const val = Array.isArray(f.value) ? f.value.join(" / ") : String(f.value);
    return f.op === "neq" ? zh ? `\u52A8\u4F5C\u4E0D\u4E3A ${val}` : `action != ${val}` : zh ? `\u52A8\u4F5C\u4E3A ${val}` : `action is ${val}`;
  }).join(" \xB7 ");
}

// packages/workflow-ontology/src/types.ts
var OPERATIONAL_RELATIONS = [
  "owns",
  "reports_to_channel",
  "tracks_issues_in",
  "monitors_service",
  "documented_in",
  "member_of"
];

// packages/workflow-ontology/src/guard.ts
var ALLOWED_RELATIONS = new Set(OPERATIONAL_RELATIONS);
var ALLOWED_AUDIENCES = /* @__PURE__ */ new Set(["private", "team", "public"]);
var CANONICAL_SEGMENT = /^[a-z0-9][a-z0-9._:@/-]{0,199}$/i;
function linkIdFor(from, relation, to, scopeNote) {
  return `${from}|${relation}|${to}${scopeNote ? `|${scopeNote}` : ""}`;
}
function objectIdFor(source, objectType, key) {
  const cleanSource = source.trim().toLowerCase();
  const cleanType = objectType.trim().toLowerCase().replace(new RegExp(`^${cleanSource.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.`), "");
  const cleanKey = key.trim();
  return `${cleanSource}:${cleanType}/${cleanKey}`;
}
function validateEvidenceList(evidence, rawSourceByCallId) {
  const errors = [];
  const normalized = [];
  if (!Array.isArray(evidence) || evidence.length === 0) {
    return {
      errors: ["MISSING_EVIDENCE: requires at least one grounded evidence item"],
      normalized
    };
  }
  let hasTrusted = false;
  for (const rawEv of evidence) {
    const ev = rawEv;
    if (!ev || !ev.toolCallId?.trim() || !ev.toolName?.trim() || !ev.quote?.trim()) {
      errors.push("INCOMPLETE_EVIDENCE: evidence requires toolCallId, toolName and quote");
      continue;
    }
    if (ev.trustLevel !== "trusted_internal" && ev.trustLevel !== "untrusted_external") {
      errors.push(`INVALID_TRUST_LEVEL: "${String(ev.trustLevel)}" must be trusted_internal or untrusted_external`);
      continue;
    }
    if (rawSourceByCallId) {
      const raw = rawSourceByCallId.get(ev.toolCallId);
      if (raw === void 0) {
        errors.push(`UNKNOWN_TOOL_CALL_ID: "${ev.toolCallId}" was not executed in this discovery run`);
        continue;
      }
      const normRaw = raw.toLowerCase().replace(/\s+/g, " ");
      const normQuote = ev.quote.toLowerCase().replace(/\s+/g, " ").trim();
      if (normQuote.length < 3 || !normRaw.includes(normQuote)) {
        errors.push(`UNGROUNDED_QUOTE: quote "${ev.quote.slice(0, 60)}" not found in output of ${ev.toolCallId}`);
        continue;
      }
    }
    if (ev.trustLevel === "trusted_internal") hasTrusted = true;
    normalized.push({
      toolCallId: ev.toolCallId.trim(),
      toolName: ev.toolName.trim(),
      trustLevel: ev.trustLevel,
      quote: ev.quote.slice(0, 240)
    });
  }
  if (!hasTrusted && errors.length === 0) {
    errors.push(
      "UNTRUSTED_EVIDENCE_ONLY: untrusted_external sources (e.g. public issues) cannot establish operational ontology entries on their own"
    );
  }
  return { errors, normalized };
}
function validateProposedLink(input, now, rawSourceByCallId) {
  const errors = [];
  if (input.relation === "same_person") {
    errors.push(
      "IDENTITY_LINK_FORBIDDEN: same_person must come exclusively from verified person_links (OAuth/DM challenge), never from inference"
    );
  } else if (!ALLOWED_RELATIONS.has(input.relation)) {
    errors.push(`INVALID_RELATION: "${input.relation}" is not one of the 6 allowed operational relations`);
  }
  if (!input.from || !input.to || input.from === input.to) {
    errors.push("INVALID_ENDPOINTS: from and to must be distinct non-empty canonical object IDs");
  }
  const conf = Number(input.confidence);
  if (!Number.isFinite(conf) || conf < 0 || conf > 1) {
    errors.push("INVALID_CONFIDENCE: confidence must be between 0 and 1");
  }
  const evCheck = validateEvidenceList(input.evidence, rawSourceByCallId);
  errors.push(...evCheck.errors);
  if (errors.length > 0) return { accepted: false, errors };
  const relation = input.relation;
  const scopeNote = input.scopeNote?.trim() || void 0;
  return {
    accepted: true,
    errors: [],
    link: {
      id: linkIdFor(input.from, relation, input.to, scopeNote),
      from: input.from,
      relation,
      to: input.to,
      ...scopeNote ? { scopeNote } : {},
      confidence: Math.round(conf * 100) / 100,
      status: "proposed",
      evidence: evCheck.normalized,
      discoveredBy: input.discoveredBy,
      lastVerifiedAt: now,
      contradictionCount: 0
    }
  };
}
function validateOntologyObject(input, now, rawSourceByCallId) {
  const errors = [];
  if (!input.source?.trim() || !CANONICAL_SEGMENT.test(input.source.trim())) {
    errors.push("INVALID_SOURCE: source must be a non-empty canonical identifier");
  }
  if (!input.objectType?.trim() || !CANONICAL_SEGMENT.test(input.objectType.trim())) {
    errors.push("INVALID_OBJECT_TYPE: objectType must be a non-empty identifier (e.g. github.repo, feishu.doc)");
  }
  if (!input.key?.trim() || input.key.trim().length > 240) {
    errors.push("INVALID_KEY: key must be a non-empty string (<= 240 chars)");
  }
  if (!input.label?.trim() || input.label.trim().length > 240) {
    errors.push("INVALID_LABEL: label must be a non-empty human-readable name (<= 240 chars)");
  }
  if (!ALLOWED_AUDIENCES.has(input.audience)) {
    errors.push(`INVALID_AUDIENCE: "${String(input.audience)}" must be private, team, or public`);
  }
  if (input.meta !== void 0 && (typeof input.meta !== "object" || input.meta === null || Array.isArray(input.meta))) {
    errors.push("INVALID_META: meta must be a plain object when provided");
  }
  const evCheck = validateEvidenceList(input.evidence, rawSourceByCallId);
  errors.push(...evCheck.errors);
  if (errors.length > 0) return { accepted: false, errors };
  const source = input.source.trim().toLowerCase();
  const objectType = input.objectType.trim().toLowerCase();
  const key = input.key.trim();
  const id = input.id?.trim() || objectIdFor(source, objectType, key);
  return {
    accepted: true,
    errors: [],
    object: {
      id,
      ref: { source, kind: "object", key },
      objectType,
      label: input.label.trim(),
      audience: input.audience,
      ...input.meta ? { meta: input.meta } : {},
      evidence: evCheck.normalized,
      lastObservedAt: now
    }
  };
}

// packages/workflow-ontology/src/projector.ts
var HIGH_WRITE_VERBS = /* @__PURE__ */ new Set([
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
  "push"
]);
var DESTRUCTIVE_STEMS = /* @__PURE__ */ new Set([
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
  "disable"
]);
var SENSITIVE_NOUNS = /* @__PURE__ */ new Set([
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
  "credentials"
]);
var LOW_WRITE_VERBS = /* @__PURE__ */ new Set([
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
  "apply"
]);
var AMBIGUOUS_LOW_WRITE_TOKENS = /* @__PURE__ */ new Set([
  "new",
  "comment",
  "label",
  "labels",
  "tag",
  "tags",
  "record",
  "draft"
]);
var READ_VERBS = /* @__PURE__ */ new Set([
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
  "preview"
]);
var PROBE_SIGNAL_TOKENS = /* @__PURE__ */ new Set([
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
  "view"
]);
function stemEnglishVerb(token) {
  if (token.length >= 5 && token.endsWith("ies")) return token.slice(0, -3) + "y";
  if (token.length >= 5 && /(?:sh|ch|x|z)es$/.test(token)) return token.slice(0, -2);
  if (token.length >= 4 && token.endsWith("s") && !token.endsWith("ss") && token !== "news" && token !== "status") {
    return token.slice(0, -1);
  }
  return token;
}
function tokenizeName(raw) {
  return raw.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}
function requiredParamsFromSchema(schema) {
  if (!schema || typeof schema !== "object") return [];
  const req = schema.required;
  if (!Array.isArray(req)) return [];
  return req.filter((v) => typeof v === "string" && v.trim().length > 0);
}
function classifyCapabilityEffect(tool) {
  if (tool.effect) {
    return { effect: tool.effect, reason: "declared_effect" };
  }
  if (tool.annotations?.destructiveHint === true) {
    return { effect: "proposeHighWrite", reason: "mcp_destructive_hint" };
  }
  const nameTokens = tokenizeName(tool.name);
  const descTokens = tool.description ? tokenizeName(tool.description.slice(0, 240)) : [];
  const hasSensitiveNoun = (tokens) => tokens.some((t) => SENSITIVE_NOUNS.has(t));
  for (const t of nameTokens) {
    if (HIGH_WRITE_VERBS.has(t)) {
      return { effect: "proposeHighWrite", reason: `name_high_write_verb:${t}` };
    }
  }
  for (const t of nameTokens) {
    if (LOW_WRITE_VERBS.has(t)) {
      if (hasSensitiveNoun(nameTokens)) {
        return { effect: "proposeHighWrite", reason: `name_sensitive_write:${t}` };
      }
      return { effect: "lowWrite", reason: `name_low_write_verb:${t}` };
    }
  }
  for (const t of nameTokens) {
    if (READ_VERBS.has(t)) {
      return { effect: "read", reason: `name_read_verb:${t}` };
    }
  }
  for (const t of nameTokens) {
    if (AMBIGUOUS_LOW_WRITE_TOKENS.has(t)) {
      return { effect: "lowWrite", reason: `name_low_write_action:${t}` };
    }
  }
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
      reason: `desc_lead_write_verb:${leadDesc}`
    };
  }
  for (const t of descTokens) {
    if (LOW_WRITE_VERBS.has(t)) {
      return {
        effect: hasSensitiveNoun(descTokens) ? "proposeHighWrite" : "lowWrite",
        reason: `desc_write_verb:${t}`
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
  if (tool.annotations?.readOnlyHint === true) {
    return { effect: "read", reason: "mcp_read_only_hint_opaque" };
  }
  return { effect: "proposeHighWrite", reason: "unknown_fail_closed" };
}
function projectAssetSource(input) {
  const sourceId = input.id.trim().toLowerCase();
  const capabilities = [];
  const seenKeys = /* @__PURE__ */ new Set();
  for (const tool of input.tools) {
    const key = tool.name?.trim();
    if (!key || seenKeys.has(key)) continue;
    seenKeys.add(key);
    const { effect, reason } = classifyCapabilityEffect(tool);
    const readOnlySafe = effect === "read";
    const requiredParams = requiredParamsFromSchema(tool.inputSchema);
    const tokens = tokenizeName(key);
    const probeCandidate = readOnlySafe && requiredParams.length <= 3 && tokens.some((t) => PROBE_SIGNAL_TOKENS.has(t));
    capabilities.push({
      key,
      sourceId,
      effect,
      effectReason: reason,
      readOnlySafe,
      probeCandidate,
      description: (tool.description ?? "").trim().slice(0, 320),
      requiredParams
    });
  }
  return {
    id: sourceId,
    kind: input.kind,
    label: input.label?.trim() || input.id.trim(),
    ...input.description?.trim() ? { description: input.description.trim().slice(0, 320) } : {},
    capabilities,
    resources: (input.resources ?? []).filter((r) => Boolean(r?.uri?.trim())),
    triggers: (input.triggers ?? []).filter((t) => Boolean(t?.key?.trim()))
  };
}
function planReadOnlyProbes(sources) {
  const suggestions = [];
  for (const src of sources) {
    for (const res of src.resources) {
      suggestions.push({
        sourceId: src.id,
        kind: "resource",
        target: res.uri,
        requiredParams: [],
        reason: res.description?.trim() || `Read MCP resource ${res.name ?? res.uri}`
      });
    }
    for (const cap of src.capabilities) {
      if (!cap.probeCandidate) continue;
      suggestions.push({
        sourceId: src.id,
        kind: "tool",
        target: cap.key,
        requiredParams: cap.requiredParams,
        reason: cap.description || `Read-only discovery probe (${cap.effectReason})`
      });
    }
  }
  suggestions.sort((a, b) => {
    if (a.requiredParams.length !== b.requiredParams.length) {
      return a.requiredParams.length - b.requiredParams.length;
    }
    if (a.kind !== b.kind) return a.kind === "resource" ? -1 : 1;
    return `${a.sourceId}:${a.target}`.localeCompare(`${b.sourceId}:${b.target}`);
  });
  return suggestions;
}
async function projectWorkspaceSnapshot(params) {
  const now = params.now ?? Date.now();
  const projectedSources = params.sources.map(projectAssetSource).sort((a, b) => a.id.localeCompare(b.id));
  const probePlan = planReadOnlyProbes(projectedSources);
  const objectMap = /* @__PURE__ */ new Map();
  const rejectedObjects = [];
  for (const rawObj of params.objects ?? []) {
    const check = validateOntologyObject(rawObj, now, params.rawSourceByCallId);
    if (!check.accepted || !check.object) {
      rejectedObjects.push({ input: rawObj, errors: check.errors });
      continue;
    }
    objectMap.set(check.object.id, check.object);
  }
  const objects = [...objectMap.values()].sort((a, b) => a.id.localeCompare(b.id));
  const linkMap = /* @__PURE__ */ new Map();
  const rejectedLinks = [];
  for (const rawLink of params.links ?? []) {
    if ("id" in rawLink && "status" in rawLink && "lastVerifiedAt" in rawLink) {
      const check2 = validateProposedLink(
        {
          from: rawLink.from,
          relation: rawLink.relation,
          to: rawLink.to,
          scopeNote: rawLink.scopeNote,
          confidence: rawLink.confidence,
          evidence: rawLink.evidence,
          discoveredBy: rawLink.discoveredBy
        },
        rawLink.lastVerifiedAt,
        params.rawSourceByCallId
      );
      if (check2.accepted) {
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
            discoveredBy: rawLink.discoveredBy
          },
          errors: check2.errors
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
  const connectedIds = /* @__PURE__ */ new Set();
  const staleLinkIds = [];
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
      triggers: s.triggers.map((t) => t.key)
    })),
    objects: objects.map((o) => ({ id: o.id, objectType: o.objectType, label: o.label, audience: o.audience })),
    links: links.map((l) => ({ id: l.id, status: l.status, confidence: l.confidence }))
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
        ...params.onlineAcceptRate !== void 0 ? { onlineAcceptRate: params.onlineAcceptRate } : {}
      }
    },
    rejectedObjects,
    rejectedLinks
  };
}
async function compileWorkflowFromSnapshot(snapshot2, input) {
  const errors = [];
  const warnings = [];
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
  const capIndex = /* @__PURE__ */ new Map();
  for (const src of snapshot2.sources) {
    for (const cap of src.capabilities) {
      capIndex.set(cap.key, cap);
      capIndex.set(`${src.id}:${cap.key}`, cap);
    }
  }
  const toolTiers = [];
  const requiresPerActionApproval = [];
  const unsupportedTools = [];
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
      zh ? `UNSUPPORTED_TOOLS: \u5F53\u524D\u5DF2\u63A5\u5165\u8D44\u4EA7\u4E0D\u652F\u6301\u6240\u9009\u80FD\u529B\uFF08${unsupportedTools.join("\u3001")}\uFF09\uFF0C\u8BF7\u6539\u4E3A\u5DF2\u6295\u5F71\u7684\u53EF\u7528\u80FD\u529B\u6216\u5148\u63A5\u5165\u5BF9\u5E94\u5DE5\u5177\u3002` : `UNSUPPORTED_TOOLS: requested capabilities (${unsupportedTools.join(", ")}) are not registered in the current ontology snapshot.`
    );
  }
  const targetObj = snapshot2.objects.find((o) => o.id === input.targetObjectId);
  if (!targetObj) {
    warnings.push(
      zh ? `\u76EE\u6807\u5BF9\u8C61 ${input.targetObjectId} \u5C1A\u672A\u5728\u5F53\u524D\u5DE5\u4F5C\u533A Ontology \u5FEB\u7167\u4E2D\u89C2\u6D4B\u5230\uFF0C\u8BF7\u5148\u6267\u884C\u53EA\u8BFB\u63A2\u9488\u786E\u8BA4\u3002` : `Target object ${input.targetObjectId} has not been observed in the current ontology snapshot yet.`
    );
  }
  const destObj = input.destinationObjectId ? snapshot2.objects.find((o) => o.id === input.destinationObjectId) : void 0;
  const scopeIds = /* @__PURE__ */ new Set([input.targetObjectId, ...input.destinationObjectId ? [input.destinationObjectId] : []]);
  const relatedLinks = [];
  for (const link of snapshot2.links) {
    if (!scopeIds.has(link.from) && !scopeIds.has(link.to)) continue;
    if (link.status === "stale") {
      warnings.push(
        zh ? `\u5173\u8054\u5173\u7CFB\u300C${link.from} ${link.relation} ${link.to}\u300D\u5DF2\u6807\u8BB0\u8FC7\u671F\uFF08stale\uFF09\uFF0C\u672A\u81EA\u52A8\u5E26\u5165\uFF0C\u5EFA\u8BAE\u91CD\u65B0\u6838\u9A8C\u3002` : `Link "${link.from} ${link.relation} ${link.to}" is marked stale and was excluded pending re-verification.`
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
      relatedLinks
    };
  }
  const irDigest = (await digest({
    name: input.name.trim(),
    targetObjectId: input.targetObjectId.trim(),
    destinationObjectId: input.destinationObjectId?.trim() ?? null,
    triggers: [...input.triggers ?? []].sort(),
    schedule: input.schedule?.trim() ?? null,
    timeZone: input.timeZone?.trim() ?? null,
    filters,
    tools: [...input.tools].sort(),
    instructions: input.instructions.trim(),
    stopWhen: input.stopWhen.trim(),
    ontologyLinkIds: relatedLinks.map((l) => l.id).sort()
  })).slice(0, 16);
  const lines = [];
  if (zh) {
    lines.push(`\u5DE5\u4F5C\u6D41\u9884\u89C8 \xB7 ${input.name.trim()} \xB7 #${irDigest}`);
    lines.push("");
    lines.push(input.instructions.trim());
    lines.push("");
    lines.push(`\u76EE\u6807\u8303\u56F4\uFF1A${targetObj ? `${targetObj.label}\uFF08${targetObj.id}\uFF09` : input.targetObjectId}`);
    if (destObj || input.destinationObjectId) {
      lines.push(`\u6C47\u62A5\u53BB\u5411\uFF1A${destObj ? `${destObj.label}\uFF08${destObj.id}\uFF09` : input.destinationObjectId}`);
    }
    const whenParts = [];
    if (input.triggers.length) whenParts.push(input.triggers.join("\u3001"));
    if (input.schedule) whenParts.push(`\u5B9A\u65F6 ${input.schedule}${input.timeZone ? `\uFF08${input.timeZone}\uFF09` : ""}`);
    lines.push(`\u4F55\u65F6\u8FD0\u884C\uFF1A${whenParts.join("\uFF1B")}`);
    if (filters.length) lines.push(`\u7B5B\u9009\u6761\u4EF6\uFF1A${renderFiltersHuman(filters, "zh-CN")}`);
    if (relatedLinks.length) {
      const linkSummary = relatedLinks.slice(0, 6).map((l) => `${l.from} \u2192 ${l.relation} \u2192 ${l.to}${l.scopeNote ? `\uFF08${l.scopeNote}\uFF09` : ""}`).join("\uFF1B");
      lines.push(`\u81EA\u52A8\u5173\u8054\u4F9D\u636E\uFF1A${linkSummary}`);
    }
    const capSummary = toolTiers.map(
      (t) => t.effect === "read" ? `${t.tool}\uFF08\u53EA\u8BFB\uFF09` : t.effect === "lowWrite" ? `${t.tool}\uFF08\u4F4E\u98CE\u9669\u5199\u5165\uFF09` : `${t.tool}\uFF08\u9AD8\u5F71\u54CD\u64CD\u4F5C\xB7\u9700\u9010\u6B21\u786E\u8BA4\uFF09`
    ).join("\u3001");
    lines.push(`\u80FD\u529B\u8303\u56F4\uFF1A${capSummary}`);
    lines.push(`\u505C\u6B62\u6761\u4EF6\uFF1A${input.stopWhen.trim()}`);
    if (requiresPerActionApproval.length) {
      lines.push(`\u5B89\u5168\u4FDD\u62A4\uFF1A\u9AD8\u5F71\u54CD\u64CD\u4F5C\uFF08${requiresPerActionApproval.join("\u3001")}\uFF09\u4E0D\u4F1A\u81EA\u52A8\u6267\u884C\uFF0C\u6BCF\u6B21\u89E6\u53D1\u524D\u90FD\u4F1A\u5355\u72EC\u8BF7\u4F60\u786E\u8BA4\u3002`);
    }
    lines.push("\u786E\u8BA4\u542F\u7528\u5417\uFF1F\u76F4\u63A5\u56DE\u590D\u300C\u540C\u610F\u300D\u6216\u300C\u62D2\u7EDD\u300D\u5373\u53EF\u3002");
  } else {
    lines.push(`Workflow Preview \xB7 ${input.name.trim()} \xB7 #${irDigest}`);
    lines.push("");
    lines.push(input.instructions.trim());
    lines.push("");
    lines.push(`Scope: ${targetObj ? `${targetObj.label} (${targetObj.id})` : input.targetObjectId}`);
    if (destObj || input.destinationObjectId) {
      lines.push(`Report to: ${destObj ? `${destObj.label} (${destObj.id})` : input.destinationObjectId}`);
    }
    const whenParts = [];
    if (input.triggers.length) whenParts.push(input.triggers.join(", "));
    if (input.schedule) whenParts.push(`schedule ${input.schedule}${input.timeZone ? ` (${input.timeZone})` : ""}`);
    lines.push(`When it runs: ${whenParts.join("; ")}`);
    if (filters.length) lines.push(`Filters: ${renderFiltersHuman(filters, "en")}`);
    if (relatedLinks.length) {
      const linkSummary = relatedLinks.slice(0, 6).map((l) => `${l.from} -> ${l.relation} -> ${l.to}${l.scopeNote ? ` (${l.scopeNote})` : ""}`).join("; ");
      lines.push(`Grounded links: ${linkSummary}`);
    }
    const capSummary = toolTiers.map(
      (t) => t.effect === "read" ? `${t.tool} (read-only)` : t.effect === "lowWrite" ? `${t.tool} (scoped write)` : `${t.tool} (high-impact \xB7 requires per-action approval)`
    ).join(", ");
    lines.push(`Capabilities: ${capSummary}`);
    lines.push(`Stop condition: ${input.stopWhen.trim()}`);
    if (requiresPerActionApproval.length) {
      lines.push(
        `Safety guard: high-impact capabilities (${requiresPerActionApproval.join(", ")}) require per-action human approval.`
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
    previewText: lines.join("\n")
  };
}

// packages/workflow-ontology/src/retrieval.ts
var CJK_RE = /[\u4e00-\u9fff\u3400-\u4dbf]/;
function tokenizeForSearch(text) {
  const tokens = [];
  const spaced = text.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase();
  const asciiMatches = spaced.match(/[a-z0-9]+/g);
  if (asciiMatches) {
    for (const word of asciiMatches) {
      if (word.length >= 2 || /^\d+$/.test(word)) tokens.push(word);
    }
  }
  let run = "";
  const flushRun = () => {
    if (!run) return;
    for (let i = 0; i < run.length; i++) {
      tokens.push(run[i]);
      if (i + 1 < run.length) tokens.push(run.slice(i, i + 2));
    }
    run = "";
  };
  for (const ch of spaced) {
    if (CJK_RE.test(ch)) run += ch;
    else flushRun();
  }
  flushRun();
  return tokens;
}
function flattenSources(sources, digestsByTool) {
  const entries = [];
  for (const source of sources) {
    for (const capability of source.capabilities) {
      const qualified = `${source.id}::${capability.key}`;
      entries.push({
        sourceId: source.id,
        sourceLabel: source.label,
        sourceDescription: source.description,
        capability,
        definitionDigest: digestsByTool?.get(qualified) ?? digestsByTool?.get(capability.key)
      });
    }
  }
  return entries;
}
function retrieveRelevantTools(sources, query, options = {}, digestsByTool) {
  const topK = Math.max(1, Math.min(100, options.topK ?? 24));
  const maxNamespaces = Math.max(1, options.maxNamespaces ?? 6);
  const minPerNamespace = Math.max(1, options.minPerNamespace ?? 2);
  const allowedEffects = options.effects ? new Set(options.effects) : void 0;
  const allowedSources = options.sourceIds ? new Set(options.sourceIds) : void 0;
  const allEntries = flattenSources(sources, digestsByTool).filter((entry) => {
    if (allowedEffects && !allowedEffects.has(entry.capability.effect)) return false;
    if (allowedSources && !allowedSources.has(entry.sourceId)) return false;
    return true;
  });
  if (allEntries.length === 0) {
    return { query, totalIndexed: 0, matchedNamespaces: [], tools: [], estimatedTokens: 0 };
  }
  const queryTokens = [...new Set(tokenizeForSearch(query))];
  const k1 = 1.5;
  const b = 0.75;
  const docs = allEntries.map((entry) => {
    const tf = /* @__PURE__ */ new Map();
    const addWeighted = (text, weight) => {
      for (const token of tokenizeForSearch(text)) {
        tf.set(token, (tf.get(token) ?? 0) + weight);
      }
    };
    addWeighted(entry.capability.key, 2.5);
    addWeighted(entry.sourceId, 2);
    addWeighted(entry.sourceLabel, 2);
    if (entry.sourceDescription) addWeighted(entry.sourceDescription, 1);
    addWeighted(entry.capability.description, 1.2);
    for (const p of entry.capability.requiredParams) addWeighted(p, 1);
    let length = 0;
    for (const v of tf.values()) length += v;
    return { entry, tf, length: Math.max(1, length) };
  });
  const N = docs.length;
  const avgdl = docs.reduce((sum, d) => sum + d.length, 0) / N;
  const df = /* @__PURE__ */ new Map();
  for (const doc of docs) {
    for (const term of doc.tf.keys()) {
      df.set(term, (df.get(term) ?? 0) + 1);
    }
  }
  const scored = docs.map((doc) => {
    let score = 0;
    for (const term of queryTokens) {
      const freq = doc.tf.get(term) ?? 0;
      if (freq === 0) continue;
      const nq = df.get(term) ?? 0;
      const idf = Math.log(1 + (N - nq + 0.5) / (nq + 0.5));
      score += idf * (freq * (k1 + 1) / (freq + k1 * (1 - b + b * (doc.length / avgdl))));
    }
    return { entry: doc.entry, score };
  });
  const byNs = /* @__PURE__ */ new Map();
  for (const item of scored) {
    const list = byNs.get(item.entry.sourceId) ?? [];
    list.push(item);
    byNs.set(item.entry.sourceId, list);
  }
  for (const list of byNs.values()) {
    list.sort((a, b2) => b2.score - a.score || a.entry.capability.key.localeCompare(b2.entry.capability.key));
  }
  const nsRanks = [...byNs.entries()].map(([sourceId, items]) => {
    const top3 = items.slice(0, 3);
    const maxScore = top3[0]?.score ?? 0;
    const meanTop3 = top3.reduce((sum, x) => sum + x.score, 0) / Math.max(1, top3.length);
    const nsScore = maxScore * 0.7 + meanTop3 * 0.3;
    return { sourceId, score: nsScore, items };
  }).filter((ns) => queryTokens.length === 0 ? true : ns.score > 0).sort((a, b2) => b2.score - a.score || a.sourceId.localeCompare(b2.sourceId));
  const activeNamespaces = (nsRanks.length > 0 ? nsRanks : [...byNs.entries()].map(([sourceId, items]) => ({ sourceId, score: 0, items }))).slice(
    0,
    maxNamespaces
  );
  const selected = [];
  const chosenKeys = /* @__PURE__ */ new Set();
  const nsSelectedCount = /* @__PURE__ */ new Map();
  const pushTool = (item, stage) => {
    const id = `${item.entry.sourceId}::${item.entry.capability.key}`;
    if (chosenKeys.has(id) || selected.length >= topK) return false;
    chosenKeys.add(id);
    nsSelectedCount.set(item.entry.sourceId, (nsSelectedCount.get(item.entry.sourceId) ?? 0) + 1);
    selected.push({
      sourceId: item.entry.sourceId,
      sourceLabel: item.entry.sourceLabel,
      key: item.entry.capability.key,
      effect: item.entry.capability.effect,
      readOnlySafe: item.entry.capability.readOnlySafe,
      description: item.entry.capability.description,
      requiredParams: item.entry.capability.requiredParams,
      ...item.entry.definitionDigest ? { definitionDigest: item.entry.definitionDigest } : {},
      score: Math.round(item.score * 1e3) / 1e3,
      stage
    });
    return true;
  };
  const quotaPerNs = Math.min(minPerNamespace, Math.max(1, Math.floor(topK / Math.max(1, activeNamespaces.length))));
  for (let round = 0; round < quotaPerNs && selected.length < topK; round++) {
    for (const ns of activeNamespaces) {
      const candidate = ns.items[round];
      if (!candidate) continue;
      if (queryTokens.length > 0 && candidate.score <= 0) continue;
      pushTool(candidate, "namespace_quota");
    }
  }
  const globalOrder = [...scored].sort(
    (a, b2) => b2.score - a.score || a.entry.capability.key.localeCompare(b2.entry.capability.key)
  );
  for (const item of globalOrder) {
    if (selected.length >= topK) break;
    if (queryTokens.length > 0 && item.score <= 0 && selected.length > 0) break;
    pushTool(item, "global_bm25");
  }
  const estimatedTokens = Math.ceil(
    selected.reduce(
      (chars, t) => chars + t.sourceId.length + t.key.length + t.description.length + t.requiredParams.join(",").length + 48,
      0
    ) / 4
  );
  return {
    query,
    totalIndexed: allEntries.length,
    matchedNamespaces: activeNamespaces.map((ns) => ({
      sourceId: ns.sourceId,
      score: Math.round(ns.score * 1e3) / 1e3,
      selected: nsSelectedCount.get(ns.sourceId) ?? 0
    })),
    tools: selected,
    estimatedTokens
  };
}

// packages/workflow-ontology/src/mcp-server.ts
var SERVER_INFO = {
  name: "workflow-ontology",
  version: "0.2.0"
};
var SERVER_INSTRUCTIONS = "Portable workflow ontology engine: introspect arbitrary MCP/Skill/CLI/Connector tool manifests into risk-tiered capabilities and read-only probe plans, validate discovered workspace objects and cross-channel operational links (rejecting inferred same_person identity links and untrusted-only evidence; note that in standalone MCP mode where the caller supplies trustLevel and rawSourceByCallId, grounding checks are advisory unless a host harness populates them out-of-band), compile plain-language workflows with 0-token routing filters, and track drift feedback.";
var SUPPORTED_PROTOCOL_VERSIONS = /* @__PURE__ */ new Set(["2024-11-05", "2025-03-26", "2025-06-18", "2026-07-28"]);
var MCP_TOOLS = [
  {
    name: "ontology_register_assets",
    description: "Register arbitrary MCP server, Agent Skill, CLI, or Connector manifests. Classifies every tool into fail-closed risk tiers (read / lowWrite / proposeHighWrite) and returns an ordered safe read-only discovery probe plan.",
    inputSchema: {
      type: "object",
      required: ["sources"],
      properties: {
        sources: {
          type: "array",
          description: "Asset source manifests (tools, optional resources and triggers).",
          items: {
            type: "object",
            required: ["id", "kind", "tools"],
            properties: {
              id: { type: "string", description: "Stable source ID, e.g. 'mcp:linear', 'skill:lark-doc', 'connector:github'." },
              kind: { type: "string", enum: ["mcp", "skill", "connector", "cli"] },
              label: { type: "string" },
              description: { type: "string" },
              tools: {
                type: "array",
                items: {
                  type: "object",
                  required: ["name"],
                  properties: {
                    name: { type: "string" },
                    description: { type: "string" },
                    inputSchema: { type: "object" },
                    effect: { type: "string", enum: ["read", "lowWrite", "proposeHighWrite"] },
                    annotations: {
                      type: "object",
                      properties: {
                        readOnlyHint: { type: "boolean" },
                        destructiveHint: { type: "boolean" },
                        idempotentHint: { type: "boolean" },
                        openWorldHint: { type: "boolean" }
                      }
                    }
                  }
                }
              },
              resources: {
                type: "array",
                items: {
                  type: "object",
                  required: ["uri"],
                  properties: {
                    uri: { type: "string" },
                    name: { type: "string" },
                    description: { type: "string" },
                    mimeType: { type: "string" }
                  }
                }
              },
              triggers: {
                type: "array",
                items: {
                  type: "object",
                  required: ["key"],
                  properties: {
                    key: { type: "string" },
                    description: { type: "string" }
                  }
                }
              }
            }
          }
        }
      }
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  {
    name: "ontology_project_objects",
    description: "Validate and persist real workspace objects discovered from read-only probes (e.g. GitHub repos, Feishu chats/docs/bitables, Linear teams, Sentry projects). Checks trusted_internal evidence and optional verbatim quotes against rawSourceByCallId (advisory when caller-supplied over standalone MCP; enforced security boundary only when supplied out-of-band by a host harness).",
    inputSchema: {
      type: "object",
      required: ["objects"],
      properties: {
        objects: {
          type: "array",
          items: {
            type: "object",
            required: ["source", "objectType", "key", "label", "audience", "evidence"],
            properties: {
              id: { type: "string" },
              source: { type: "string" },
              objectType: { type: "string" },
              key: { type: "string" },
              label: { type: "string" },
              audience: { type: "string", enum: ["private", "team", "public"] },
              meta: { type: "object" },
              evidence: {
                type: "array",
                items: {
                  type: "object",
                  required: ["toolCallId", "toolName", "trustLevel", "quote"],
                  properties: {
                    toolCallId: { type: "string" },
                    toolName: { type: "string" },
                    trustLevel: { type: "string", enum: ["trusted_internal", "untrusted_external"] },
                    quote: { type: "string" }
                  }
                }
              }
            }
          }
        },
        rawSourceByCallId: {
          type: "object",
          description: "Optional map of toolCallId -> raw tool output text for deterministic verbatim quote grounding.",
          additionalProperties: { type: "string" }
        }
      }
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  {
    name: "ontology_propose_links",
    description: "Validate and persist cross-channel operational links. Rejects `same_person` identity guesses, untrusted_external-only evidence, and ungrounded quotes. Allowed relations: owns, reports_to_channel, tracks_issues_in, monitors_service, documented_in, member_of. Note: when called directly by a model over standalone MCP, trustLevel and rawSourceByCallId are self-attested (advisory); enforcement against prompt injection requires a host harness to stamp trust levels and capture raw tool outputs out-of-band.",
    inputSchema: {
      type: "object",
      required: ["links"],
      properties: {
        links: {
          type: "array",
          items: {
            type: "object",
            required: ["from", "relation", "to", "confidence", "evidence", "discoveredBy"],
            properties: {
              from: { type: "string" },
              relation: { type: "string", enum: [...OPERATIONAL_RELATIONS] },
              to: { type: "string" },
              scopeNote: { type: "string" },
              confidence: { type: "number", minimum: 0, maximum: 1 },
              discoveredBy: {
                type: "string",
                enum: ["deterministic_host", "discovery_agent", "runtime_observation", "human"]
              },
              evidence: {
                type: "array",
                items: {
                  type: "object",
                  required: ["toolCallId", "toolName", "trustLevel", "quote"],
                  properties: {
                    toolCallId: { type: "string" },
                    toolName: { type: "string" },
                    trustLevel: { type: "string", enum: ["trusted_internal", "untrusted_external"] },
                    quote: { type: "string" }
                  }
                }
              }
            }
          }
        },
        rawSourceByCallId: {
          type: "object",
          description: "Optional map of toolCallId -> raw tool output text for deterministic verbatim quote grounding.",
          additionalProperties: { type: "string" }
        }
      }
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  {
    name: "ontology_query",
    description: "Read-only query over the current workspace ontology. Defaults to compact 'summary' (source counts, objects, links, health) to stay token-efficient on 100+ tool workspaces; pass view='snapshot' for full capability lists and probePlan.",
    inputSchema: {
      type: "object",
      properties: {
        view: {
          type: "string",
          enum: ["summary", "snapshot", "objects", "links", "health"],
          default: "summary"
        },
        source: { type: "string" },
        objectType: { type: "string" },
        relation: { type: "string", enum: [...OPERATIONAL_RELATIONS] },
        from: { type: "string" },
        to: { type: "string" },
        statuses: {
          type: "array",
          items: { type: "string", enum: ["verified", "proposed", "rejected", "stale"] }
        }
      }
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  {
    name: "ontology_compile_workflow",
    description: "Validate 0-token routing filters and requested tool capabilities against registered assets, flag proposeHighWrite actions needing per-action approval, bind non-stale ontology links, compute semantic IR digest, and generate a plain-language human preview.",
    inputSchema: {
      type: "object",
      required: ["name", "targetObjectId", "triggers", "tools", "instructions", "stopWhen"],
      properties: {
        name: { type: "string" },
        targetObjectId: { type: "string" },
        destinationObjectId: { type: "string" },
        triggers: { type: "array", items: { type: "string" } },
        schedule: { type: ["string", "null"] },
        timeZone: { type: ["string", "null"] },
        filters: {
          type: "array",
          items: {
            type: "object",
            required: ["field", "op", "value"],
            properties: {
              field: { type: "string", enum: ["draft", "baseRef", "action", "conclusion"] },
              op: { type: "string", enum: ["eq", "neq", "in"] },
              value: {}
            }
          }
        },
        tools: { type: "array", items: { type: "string" } },
        instructions: { type: "string" },
        stopWhen: { type: "string" },
        language: { type: "string", enum: ["en", "zh-CN"] }
      }
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  {
    name: "ontology_record_feedback",
    description: "Record online human confirmation, override, or delivery failure on operational links. Promotes accepted links to verified and automatically marks links stale after 2 human overrides or a delivery/assign failure for self-healing.",
    inputSchema: {
      type: "object",
      required: ["events"],
      properties: {
        events: {
          type: "array",
          items: {
            type: "object",
            required: ["linkId", "kind", "actor"],
            properties: {
              at: { type: "number" },
              linkId: { type: "string" },
              kind: { type: "string", enum: ["accepted_as_is", "human_override", "delivery_or_assign_failed"] },
              actor: { type: "string" },
              overrideTo: { type: "string" },
              note: { type: "string" }
            }
          }
        }
      }
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false
    }
  },
  {
    name: "ontology_search_tools",
    description: "Two-stage namespace-aware BM25 search across registered workspace capabilities. Reserves fair per-namespace quotas so large MCP servers never starve smaller specialist servers, returning a token-budgeted Top-K set.",
    inputSchema: {
      type: "object",
      required: ["query"],
      properties: {
        query: { type: "string", description: "Natural-language task or capability query (English or Chinese)." },
        topK: { type: "number", minimum: 1, maximum: 100, description: "Max tools to return (default 24)." },
        maxNamespaces: { type: "number", minimum: 1, maximum: 20, description: "Max namespaces granted fair floor quota (default 6)." },
        minPerNamespace: { type: "number", minimum: 1, maximum: 10, description: "Guaranteed floor slots per matched namespace (default 2)." },
        effects: {
          type: "array",
          items: { type: "string", enum: ["read", "lowWrite", "proposeHighWrite"] },
          description: "Optional filter by risk tier."
        },
        sourceIds: {
          type: "array",
          items: { type: "string" },
          description: "Optional filter by source IDs."
        }
      }
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  }
];
function toRawSourceMap(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return void 0;
  const map = /* @__PURE__ */ new Map();
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === "string") map.set(k, v);
  }
  return map;
}
var WorkflowOntologyMcpServer = class {
  constructor(store2) {
    this.store = store2;
  }
  store;
  async handleMessage(msg) {
    if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
      return {
        jsonrpc: "2.0",
        id: msg?.id ?? null,
        error: { code: -32600, message: "Invalid JSON-RPC 2.0 request" }
      };
    }
    const isNotification = msg.id === void 0;
    const id = msg.id ?? null;
    if (msg.method === "notifications/initialized" || msg.method === "notifications/cancelled") {
      return null;
    }
    try {
      let result;
      switch (msg.method) {
        case "initialize": {
          const requested = typeof msg.params?.protocolVersion === "string" ? msg.params.protocolVersion : "2025-03-26";
          const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requested) ? requested : "2025-03-26";
          result = {
            protocolVersion,
            capabilities: {
              tools: { listChanged: false },
              resources: { subscribe: false, listChanged: false }
            },
            serverInfo: SERVER_INFO,
            instructions: SERVER_INSTRUCTIONS
          };
          break;
        }
        case "server/discover": {
          result = {
            supportedVersions: ["2026-07-28", "2025-06-18", "2025-03-26", "2024-11-05"],
            capabilities: {
              tools: { listChanged: false },
              resources: { subscribe: false, listChanged: false }
            },
            instructions: SERVER_INSTRUCTIONS,
            _meta: {
              "io.modelcontextprotocol/serverInfo": SERVER_INFO
            }
          };
          break;
        }
        case "ping": {
          result = {};
          break;
        }
        case "tools/list": {
          result = { tools: MCP_TOOLS };
          break;
        }
        case "tools/call": {
          const name = typeof msg.params?.name === "string" ? msg.params.name : "";
          const args = msg.params?.arguments ?? {};
          result = await this.callTool(name, args);
          break;
        }
        case "resources/list": {
          result = {
            resources: [
              {
                uri: "ontology://workspace/snapshot",
                name: `Workspace Ontology Snapshot (${this.store.workspaceId})`,
                description: "Current projected sources, grounded workspace objects, operational links, and probe plan.",
                mimeType: "application/json"
              },
              {
                uri: "ontology://workspace/health",
                name: `Workspace Ontology Health (${this.store.workspaceId})`,
                description: "Coverage, unlinked objects, stale drift links, and online accept rate.",
                mimeType: "application/json"
              }
            ]
          };
          break;
        }
        case "resources/read": {
          const uri = typeof msg.params?.uri === "string" ? msg.params.uri : "";
          const snap = await this.store.snapshot();
          if (uri === "ontology://workspace/snapshot") {
            result = {
              contents: [{ uri, mimeType: "application/json", text: JSON.stringify(snap, null, 2) }]
            };
          } else if (uri === "ontology://workspace/health") {
            result = {
              contents: [{ uri, mimeType: "application/json", text: JSON.stringify(snap.health, null, 2) }]
            };
          } else {
            return isNotification ? null : { jsonrpc: "2.0", id, error: { code: -32002, message: `Unknown resource URI: ${uri}` } };
          }
          break;
        }
        default:
          return isNotification ? null : { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${msg.method}` } };
      }
      return isNotification ? null : { jsonrpc: "2.0", id, result };
    } catch (err) {
      return isNotification ? null : {
        jsonrpc: "2.0",
        id,
        error: {
          code: -32603,
          message: err instanceof Error ? err.message : String(err)
        }
      };
    }
  }
  async callTool(name, args) {
    const ok = (payload, isError = false) => ({
      content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
      structuredContent: payload,
      ...isError ? { isError: true } : {}
    });
    switch (name) {
      case "ontology_register_assets": {
        const sources = Array.isArray(args.sources) ? args.sources : [];
        if (sources.length === 0) {
          return ok({ error: "sources must be a non-empty array of AssetSourceInput" }, true);
        }
        const registered = this.store.registerSources(sources);
        const snap = await this.store.snapshot();
        return ok({
          workspaceId: this.store.workspaceId,
          snapshotDigest: snap.digest,
          projectedSources: registered.projected,
          probePlan: registered.probePlan
        });
      }
      case "ontology_project_objects": {
        const objects = Array.isArray(args.objects) ? args.objects : [];
        const rawMap = toRawSourceMap(args.rawSourceByCallId);
        const res = this.store.upsertObjects(objects, Date.now(), rawMap);
        const snap = await this.store.snapshot();
        return ok({
          workspaceId: this.store.workspaceId,
          snapshotDigest: snap.digest,
          acceptedCount: res.accepted.length,
          rejectedCount: res.rejected.length,
          accepted: res.accepted,
          rejected: res.rejected
        });
      }
      case "ontology_propose_links": {
        const links = Array.isArray(args.links) ? args.links : [];
        const rawMap = toRawSourceMap(args.rawSourceByCallId);
        const res = this.store.upsertProposedLinks(links, Date.now(), rawMap);
        const snap = await this.store.snapshot();
        return ok({
          workspaceId: this.store.workspaceId,
          snapshotDigest: snap.digest,
          acceptedCount: res.accepted.length,
          rejectedCount: res.rejected.length,
          accepted: res.accepted,
          rejected: res.rejected
        });
      }
      case "ontology_query": {
        const view = typeof args.view === "string" ? args.view : "summary";
        if (view === "objects") {
          return ok({
            workspaceId: this.store.workspaceId,
            objects: this.store.listObjects({
              source: typeof args.source === "string" ? args.source : void 0,
              objectType: typeof args.objectType === "string" ? args.objectType : void 0
            })
          });
        }
        if (view === "links") {
          return ok({
            workspaceId: this.store.workspaceId,
            links: this.store.listLinks({
              relation: typeof args.relation === "string" ? args.relation : void 0,
              from: typeof args.from === "string" ? args.from : void 0,
              to: typeof args.to === "string" ? args.to : void 0,
              statuses: Array.isArray(args.statuses) ? args.statuses : void 0
            })
          });
        }
        const snap = await this.store.snapshot();
        if (view === "health") {
          return ok({ workspaceId: this.store.workspaceId, snapshotDigest: snap.digest, health: snap.health });
        }
        if (view === "summary") {
          return ok({
            schemaVersion: snap.schemaVersion,
            workspaceId: snap.workspaceId,
            digest: snap.digest,
            sources: snap.sources.map((s) => ({
              id: s.id,
              kind: s.kind,
              label: s.label,
              capabilityCounts: {
                read: s.capabilities.filter((c) => c.effect === "read").length,
                lowWrite: s.capabilities.filter((c) => c.effect === "lowWrite").length,
                proposeHighWrite: s.capabilities.filter((c) => c.effect === "proposeHighWrite").length
              },
              triggers: s.triggers.map((t) => t.key)
            })),
            objects: snap.objects,
            links: snap.links,
            health: snap.health
          });
        }
        return ok(snap);
      }
      case "ontology_compile_workflow": {
        const snap = await this.store.snapshot();
        const compiled = await compileWorkflowFromSnapshot(snap, args);
        return ok(compiled, !compiled.ok);
      }
      case "ontology_search_tools": {
        const query = typeof args.query === "string" ? args.query : "";
        const snap = await this.store.snapshot();
        const result = retrieveRelevantTools(snap.sources, query, {
          ...typeof args.topK === "number" ? { topK: args.topK } : {},
          ...typeof args.maxNamespaces === "number" ? { maxNamespaces: args.maxNamespaces } : {},
          ...typeof args.minPerNamespace === "number" ? { minPerNamespace: args.minPerNamespace } : {},
          ...Array.isArray(args.effects) ? { effects: args.effects } : {},
          ...Array.isArray(args.sourceIds) ? { sourceIds: args.sourceIds.filter((s) => typeof s === "string") } : {}
        });
        return ok({ workspaceId: this.store.workspaceId, snapshotDigest: snap.digest, ...result });
      }
      case "ontology_record_feedback": {
        const rawEvents = Array.isArray(args.events) ? args.events : [];
        const now = Date.now();
        const events = rawEvents.filter(
          (e) => Boolean(e && typeof e.linkId === "string" && typeof e.kind === "string" && typeof e.actor === "string")
        ).map((e) => ({
          at: typeof e.at === "number" && Number.isFinite(e.at) ? e.at : now,
          linkId: e.linkId,
          kind: e.kind,
          actor: e.actor,
          ...typeof e.overrideTo === "string" ? { overrideTo: e.overrideTo } : {},
          ...typeof e.note === "string" ? { note: e.note } : {}
        }));
        const health = this.store.recordFeedback(events);
        const snap = await this.store.snapshot();
        return ok({
          workspaceId: this.store.workspaceId,
          snapshotDigest: snap.digest,
          health,
          staleLinks: this.store.listLinks({ statuses: ["stale"] })
        });
      }
      default:
        return ok({ error: `Unknown tool: ${name}` }, true);
    }
  }
};

// packages/workflow-ontology/src/store.ts
var PortableOntologyStore = class {
  workspaceId;
  sources = /* @__PURE__ */ new Map();
  objects = /* @__PURE__ */ new Map();
  links = /* @__PURE__ */ new Map();
  feedback = [];
  persistence;
  constructor(workspaceId2 = "default", persistence2) {
    this.workspaceId = workspaceId2;
    this.persistence = persistence2;
    const loaded = persistence2?.load();
    if (loaded && loaded.schemaVersion === 1) {
      for (const s of loaded.sources ?? []) this.sources.set(s.id.trim().toLowerCase(), s);
      for (const o of loaded.objects ?? []) this.objects.set(o.id, o);
      for (const l of loaded.links ?? []) this.links.set(l.id, l);
      this.feedback = [...loaded.feedback ?? []];
    }
  }
  flush() {
    if (!this.persistence) return;
    this.persistence.save(this.serialize());
  }
  serialize() {
    return {
      schemaVersion: 1,
      workspaceId: this.workspaceId,
      sources: [...this.sources.values()],
      objects: [...this.objects.values()],
      links: [...this.links.values()],
      feedback: [...this.feedback]
    };
  }
  registerSources(inputs) {
    const projected = [];
    for (const raw of inputs) {
      const id = raw.id?.trim().toLowerCase();
      if (!id) continue;
      this.sources.set(id, { ...raw, id });
      projected.push(projectAssetSource({ ...raw, id }));
    }
    this.flush();
    const allProjected = [...this.sources.values()].map(projectAssetSource);
    const probePlan = allProjected.flatMap((s) => {
      const out = [];
      for (const r of s.resources) {
        out.push({
          sourceId: s.id,
          kind: "resource",
          target: r.uri,
          requiredParams: [],
          reason: r.description?.trim() || `Read resource ${r.name ?? r.uri}`
        });
      }
      for (const c of s.capabilities) {
        if (!c.probeCandidate) continue;
        out.push({
          sourceId: s.id,
          kind: "tool",
          target: c.key,
          requiredParams: c.requiredParams,
          reason: c.description || `Read-only discovery probe (${c.effectReason})`
        });
      }
      return out;
    });
    probePlan.sort((a, b) => {
      if (a.requiredParams.length !== b.requiredParams.length) return a.requiredParams.length - b.requiredParams.length;
      if (a.kind !== b.kind) return a.kind === "resource" ? -1 : 1;
      return `${a.sourceId}:${a.target}`.localeCompare(`${b.sourceId}:${b.target}`);
    });
    return { projected, probePlan };
  }
  upsertObjects(inputs, now = Date.now(), rawSourceByCallId) {
    const accepted = [];
    const rejected = [];
    for (const input of inputs) {
      const check = validateOntologyObject(input, now, rawSourceByCallId);
      if (!check.accepted || !check.object) {
        rejected.push({ input, errors: check.errors });
        continue;
      }
      this.objects.set(check.object.id, check.object);
      accepted.push(check.object);
    }
    if (accepted.length > 0) this.flush();
    return { accepted, rejected };
  }
  upsertProposedLinks(inputs, now = Date.now(), rawSourceByCallId) {
    const accepted = [];
    const rejected = [];
    for (const input of inputs) {
      const check = validateProposedLink(input, now, rawSourceByCallId);
      if (!check.accepted || !check.link) {
        rejected.push({ input, errors: check.errors });
        continue;
      }
      const existing = this.links.get(check.link.id);
      const nextStatus = existing?.status === "verified" ? "verified" : "proposed";
      const nextContradictions = existing?.status === "stale" ? 0 : existing?.contradictionCount ?? 0;
      const stored = {
        ...check.link,
        status: nextStatus,
        contradictionCount: nextContradictions,
        lastVerifiedAt: now
      };
      this.links.set(stored.id, stored);
      accepted.push(stored);
    }
    if (accepted.length > 0) this.flush();
    return { accepted, rejected };
  }
  listLinks(filter) {
    return [...this.links.values()].filter((l) => {
      if (filter?.relation && l.relation !== filter.relation) return false;
      if (filter?.from && l.from !== filter.from) return false;
      if (filter?.to && l.to !== filter.to) return false;
      if (filter?.statuses?.length && !filter.statuses.includes(l.status)) return false;
      return true;
    }).sort((a, b) => b.confidence - a.confidence || b.lastVerifiedAt - a.lastVerifiedAt);
  }
  listObjects(filter) {
    return [...this.objects.values()].filter((o) => {
      if (filter?.source && o.ref.source !== filter.source.toLowerCase()) return false;
      if (filter?.objectType && o.objectType !== filter.objectType.toLowerCase()) return false;
      return true;
    }).sort((a, b) => a.id.localeCompare(b.id));
  }
  recordFeedback(events) {
    const staleTriggered = /* @__PURE__ */ new Set();
    for (const ev of events) {
      this.feedback.push(ev);
      const existing = this.links.get(ev.linkId);
      if (!existing) continue;
      if (ev.kind === "accepted_as_is") {
        this.links.set(ev.linkId, {
          ...existing,
          status: "verified",
          lastVerifiedAt: ev.at,
          contradictionCount: 0
        });
      } else {
        const nextCount = existing.contradictionCount + 1;
        const markStale = ev.kind === "delivery_or_assign_failed" || nextCount >= 2;
        this.links.set(ev.linkId, {
          ...existing,
          status: markStale ? "stale" : existing.status,
          contradictionCount: nextCount
        });
        if (markStale) staleTriggered.add(ev.linkId);
      }
    }
    if (events.length > 0) this.flush();
    let acceptedAsIsCount = 0;
    let overrideOrFailureCount = 0;
    for (const ev of this.feedback) {
      if (ev.kind === "accepted_as_is") acceptedAsIsCount++;
      else overrideOrFailureCount++;
    }
    const totalObservations = acceptedAsIsCount + overrideOrFailureCount;
    return {
      totalObservations,
      acceptedAsIsCount,
      overrideOrFailureCount,
      onlineAcceptRate: totalObservations > 0 ? acceptedAsIsCount / totalObservations : 1,
      staleLinksTriggered: [...staleTriggered]
    };
  }
  async snapshot(now = Date.now()) {
    let accepted = 0;
    let overrides = 0;
    for (const ev of this.feedback) {
      if (ev.kind === "accepted_as_is") accepted++;
      else overrides++;
    }
    const total = accepted + overrides;
    const { snapshot: snapshot2 } = await projectWorkspaceSnapshot({
      workspaceId: this.workspaceId,
      sources: [...this.sources.values()],
      objects: [...this.objects.values()].map((o) => ({
        id: o.id,
        source: o.ref.source,
        objectType: o.objectType,
        key: o.ref.key,
        label: o.label,
        audience: o.audience,
        meta: o.meta,
        evidence: o.evidence
      })),
      links: [...this.links.values()],
      onlineAcceptRate: total > 0 ? accepted / total : void 0,
      now
    });
    return snapshot2;
  }
};

// packages/workflow-ontology/src/mcp-cli.ts
function parseArgs(argv) {
  let workspaceId2 = process.env.WORKFLOW_ONTOLOGY_WORKSPACE?.trim() || "default";
  let statePath2 = process.env.WORKFLOW_ONTOLOGY_STATE?.trim() || void 0;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if ((arg === "--workspace" || arg === "-w") && argv[i + 1]) {
      workspaceId2 = argv[++i].trim() || workspaceId2;
    } else if ((arg === "--state" || arg === "-s") && argv[i + 1]) {
      statePath2 = argv[++i].trim() || void 0;
    }
  }
  return { workspaceId: workspaceId2, statePath: statePath2 ? resolve(statePath2) : void 0 };
}
function createJsonFilePersistence(filePath) {
  return {
    load() {
      if (!existsSync(filePath)) return void 0;
      try {
        return JSON.parse(readFileSync(filePath, "utf8"));
      } catch (err) {
        const backupPath = `${filePath}.corrupt-${Date.now()}`;
        try {
          renameSync(filePath, backupPath);
          process.stderr.write(
            `[workflow-ontology-mcp] failed to load state from ${filePath}: ${err instanceof Error ? err.message : String(err)}; moved aside to ${backupPath}
`
          );
        } catch (renameErr) {
          process.stderr.write(
            `[workflow-ontology-mcp] failed to load state from ${filePath}: ${err instanceof Error ? err.message : String(err)} (backup failed: ${renameErr instanceof Error ? renameErr.message : String(renameErr)})
`
          );
        }
        return void 0;
      }
    },
    save(state) {
      mkdirSync(dirname(filePath), { recursive: true });
      const tmp = `${filePath}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", "utf8");
      renameSync(tmp, filePath);
    }
  };
}
var { workspaceId, statePath } = parseArgs(process.argv.slice(2));
var persistence = statePath ? createJsonFilePersistence(statePath) : void 0;
var store = new PortableOntologyStore(workspaceId, persistence);
var server = new WorkflowOntologyMcpServer(store);
var rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
var chain = Promise.resolve();
rl.on("line", (rawLine) => {
  const line = rawLine.trim();
  if (!line) return;
  chain = chain.then(async () => {
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      const errResp = {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error: invalid JSON" }
      };
      process.stdout.write(JSON.stringify(errResp) + "\n");
      return;
    }
    const response = await server.handleMessage(parsed);
    if (response) {
      process.stdout.write(JSON.stringify(response) + "\n");
    }
  });
});
rl.on("close", () => {
  chain.finally(() => process.exit(0));
});
