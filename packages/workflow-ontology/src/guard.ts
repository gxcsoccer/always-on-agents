/**
 * Deterministic L1 security & grounding guards for Ontology objects and operational links.
 *
 * Security invariants enforced deterministically (0 tokens, fail-closed):
 *  1. `same_person` is HARD-REJECTED: cross-channel personal identity links come exclusively
 *     from verified OAuth/DM `person_links`, never from model or agent inference.
 *  2. Every link and discovered object requires >=1 evidence item from a `trusted_internal` source;
 *     `untrusted_external`-only evidence (e.g. public issues or external chats) is always rejected.
 *  3. When `rawSourceByCallId` is supplied, every evidence quote is checked for verbatim substring
 *     grounding against the actual tool output from that discovery run.
 */

import {
  OPERATIONAL_RELATIONS,
  type LinkEvidence,
  type OntologyAudience,
  type OntologyLink,
  type OntologyObject,
  type OntologyObjectInput,
  type OperationalRelation,
  type ProposedLinkInput,
} from "./types";

const ALLOWED_RELATIONS = new Set<string>(OPERATIONAL_RELATIONS);
const ALLOWED_AUDIENCES = new Set<OntologyAudience>(["private", "team", "public"]);
const CANONICAL_SEGMENT = /^[a-z0-9][a-z0-9._:@/-]{0,199}$/i;

export interface LinkValidationResult {
  accepted: boolean;
  link?: OntologyLink;
  errors: string[];
}

export interface ObjectValidationResult {
  accepted: boolean;
  object?: OntologyObject;
  errors: string[];
}

export function linkIdFor(from: string, relation: OperationalRelation, to: string, scopeNote?: string): string {
  return `${from}|${relation}|${to}${scopeNote ? `|${scopeNote}` : ""}`;
}

export function objectIdFor(source: string, objectType: string, key: string): string {
  const cleanSource = source.trim().toLowerCase();
  const cleanType = objectType.trim().toLowerCase().replace(new RegExp(`^${cleanSource.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.`), "");
  const cleanKey = key.trim();
  return `${cleanSource}:${cleanType}/${cleanKey}`;
}

function validateEvidenceList(
  evidence: unknown,
  rawSourceByCallId?: ReadonlyMap<string, string>,
): { errors: string[]; normalized: LinkEvidence[] } {
  const errors: string[] = [];
  const normalized: LinkEvidence[] = [];

  if (!Array.isArray(evidence) || evidence.length === 0) {
    return {
      errors: ["MISSING_EVIDENCE: requires at least one grounded evidence item"],
      normalized,
    };
  }

  let hasTrusted = false;
  for (const rawEv of evidence) {
    const ev = rawEv as Partial<LinkEvidence> | null;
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
      if (raw === undefined) {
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
      quote: ev.quote.slice(0, 240),
    });
  }

  if (!hasTrusted && errors.length === 0) {
    errors.push(
      "UNTRUSTED_EVIDENCE_ONLY: untrusted_external sources (e.g. public issues) cannot establish operational ontology entries on their own",
    );
  }

  return { errors, normalized };
}

export function validateProposedLink(
  input: ProposedLinkInput,
  now: number,
  rawSourceByCallId?: ReadonlyMap<string, string>,
): LinkValidationResult {
  const errors: string[] = [];

  if (input.relation === "same_person") {
    errors.push(
      "IDENTITY_LINK_FORBIDDEN: same_person must come exclusively from verified person_links (OAuth/DM challenge), never from inference",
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

  const relation = input.relation as OperationalRelation;
  const scopeNote = input.scopeNote?.trim() || undefined;
  return {
    accepted: true,
    errors: [],
    link: {
      id: linkIdFor(input.from, relation, input.to, scopeNote),
      from: input.from,
      relation,
      to: input.to,
      ...(scopeNote ? { scopeNote } : {}),
      confidence: Math.round(conf * 100) / 100,
      status: "proposed",
      evidence: evCheck.normalized,
      discoveredBy: input.discoveredBy,
      lastVerifiedAt: now,
      contradictionCount: 0,
    },
  };
}

export function validateOntologyObject(
  input: OntologyObjectInput,
  now: number,
  rawSourceByCallId?: ReadonlyMap<string, string>,
): ObjectValidationResult {
  const errors: string[] = [];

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
  if (input.meta !== undefined && (typeof input.meta !== "object" || input.meta === null || Array.isArray(input.meta))) {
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
      ...(input.meta ? { meta: input.meta } : {}),
      evidence: evCheck.normalized,
      lastObservedAt: now,
    },
  };
}
