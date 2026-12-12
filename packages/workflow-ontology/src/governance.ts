/**
 * RFC §3.1 + §4 D5: Smart 4-Layer External MCP Risk Governance & Deterministic Rug-Pull Guard.
 *
 * Pure TypeScript, zero Node/Workers-only imports — shared by both Cloudflare Workers
 * (`src/ontology/mcp-gateway.ts`) and portable cross-harness tools (`packages/workflow-ontology/`).
 *
 * Hard security invariants (fail-closed, 0 tokens):
 *  1. Digest Rug-Pull Guard: any call where `liveDigest !== pinnedDigest` is IMMEDIATELY refused
 *     with `RUG_PULL_DIGEST_MISMATCH` and triggers deterministic re-lock (`relockRequired: true`).
 *  2. Destructive Lock: destructive tools (by `destructiveHint` or destructive verb/stem or sensitive
 *     permission/credential noun) can NEVER be progressively waived or bypassed by model `auto` advice.
 *  3. High-Write Boundary: model `mode: "auto"` advice (`verdict: "waive"`) can only waive `lowWrite`
 *     tools on `third_party` servers — it NEVER bypasses `proposeHighWrite`.
 *  4. Progressive Trust Anchoring: a non-destructive progressive waiver applies ONLY while
 *     `waiver.waived && !waiver.revoked && waiver.waivedDigest === pinnedDigest && waiver.consecutiveApprovals >= threshold`.
 */

import { digest, type Json } from "./digest";
import { classifyCapabilityEffect } from "./projector";
import type { CapabilityEffectTier, RawToolDescriptor } from "./types";

export type McpProvenance = "official" | "org_approved" | "third_party";

export interface ProgressiveTrustRecord {
  pinnedDigest: string;
  consecutiveApprovals: number;
  waived: boolean;
  waivedDigest?: string | null;
  revoked?: boolean;
  relockedReason?: string | null;
}

export interface ApprovedCallReceipt {
  callId: string;
  toolName: string;
  pinnedDigest: string;
}

export interface AutoGateVerdict {
  callId: string;
  pinnedDigest: string;
  verdict: "waive" | "human" | "failed";
  reason?: string;
}

export interface McpCallGovernanceInput {
  callId: string;
  tool: RawToolDescriptor;
  provenance: McpProvenance;
  pinnedDigest: string;
  liveDigest: string;
  trust?: ProgressiveTrustRecord | null;
  /** Default: 3 consecutive verified approvals on the exact same pinned digest. */
  progressiveThreshold?: number;
  /** Call-time parameter-level `mode: "auto"` model verdict (only applicable to non-destructive third_party lowWrite). */
  autoVerdict?: AutoGateVerdict | null;
  /** Explicit human approval receipt bound to this exact callId + toolName + pinnedDigest. */
  receipt?: ApprovedCallReceipt | null;
}

export type McpGovernanceReason =
  | "READ_ONLY"
  | "TRUSTED_SOURCE_LOW_WRITE"
  | "EXPLICIT_CALL_APPROVAL"
  | "PROGRESSIVE_TRUST_WAIVER"
  | "AUTO_GATE_WAIVED"
  | "RUG_PULL_DIGEST_MISMATCH"
  | "DESTRUCTIVE_REQUIRES_APPROVAL"
  | "HIGH_WRITE_REQUIRES_APPROVAL"
  | "THIRD_PARTY_WRITE_REQUIRES_APPROVAL";

export interface McpCallGovernanceDecision {
  decision: "allow" | "wait" | "refuse";
  reason: McpGovernanceReason;
  effect: CapabilityEffectTier;
  destructive: boolean;
  relockRequired: boolean;
  eligibleForProgressiveWaiver: boolean;
}

const DESTRUCTIVE_WORDS = new Set([
  "delete",
  "del",
  "remove",
  "rm",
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
  "bash",
  "shell",
  "exec",
  "execute",
]);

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

const DESTRUCTIVE_DESC_PATTERN =
  /\b(?:delete|deletes|deleted|deleting|remove|removes|removed|removing|destroy|destroys|destroyed|destroying|drop|drops|dropped|dropping|purge|purges|purged|wipe|wipes|wiped|truncate|truncates|overwrite|overwrites|revoke|revokes|revoked|transfer|transfers|merge|merges|merged|kill|kills|ban|bans|kick|kicks|uninstall|uninstalls|rollback|revert|reverts|disable|disables|disabled)\b/i;

function splitIdentifierTokens(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .map((t) => t.toLowerCase())
    .filter(Boolean);
}

/**
 * Canonical SHA-256 digest of an MCP tool's behavioral contract (`name`, `description`,
 * `inputSchema`, `annotations`). Any silent upstream mutation changes this digest deterministically.
 */
export function toolDefinitionDigest(tool: RawToolDescriptor): Promise<string> {
  const payload = {
    name: tool.name,
    description: (tool.description ?? "").trim(),
    inputSchema: (tool.inputSchema ?? {}) as Json,
    annotations: {
      readOnlyHint: tool.annotations?.readOnlyHint ?? null,
      destructiveHint: tool.annotations?.destructiveHint ?? null,
      idempotentHint: tool.annotations?.idempotentHint ?? null,
      openWorldHint: tool.annotations?.openWorldHint ?? null,
    },
  };
  return digest(payload);
}

/**
 * Deterministic check for destructive or privilege-altering tools.
 * Destructive tools can NEVER receive progressive-trust waivers or auto-gate waivers.
 */
export function isDestructiveTool(tool: RawToolDescriptor): boolean {
  if (tool.annotations?.destructiveHint === true) return true;
  const tokens = splitIdentifierTokens(tool.name);
  if (tokens.some((t) => DESTRUCTIVE_WORDS.has(t))) return true;
  const { effect } = classifyCapabilityEffect(tool);
  if (effect !== "read" && tokens.some((t) => SENSITIVE_NOUNS.has(t))) return true;
  if (tool.description && DESTRUCTIVE_DESC_PATTERN.test(tool.description)) return true;
  return false;
}

function receiptMatches(
  receipt: ApprovedCallReceipt | null | undefined,
  callId: string,
  toolName: string,
  pinnedDigest: string,
): boolean {
  return Boolean(
    receipt &&
      callId &&
      receipt.callId === callId &&
      receipt.toolName === toolName &&
      receipt.pinnedDigest === pinnedDigest,
  );
}

function progressiveWaiverActive(
  trust: ProgressiveTrustRecord | null | undefined,
  pinnedDigest: string,
  threshold: number,
): boolean {
  return Boolean(
    trust &&
      trust.waived &&
      !trust.revoked &&
      !trust.relockedReason &&
      trust.pinnedDigest === pinnedDigest &&
      trust.waivedDigest === pinnedDigest &&
      trust.consecutiveApprovals >= threshold,
  );
}

/**
 * Evaluates a single external MCP tool call against the 4-layer D5 governance model.
 */
export function evaluateMcpCallGovernance(input: McpCallGovernanceInput): McpCallGovernanceDecision {
  const threshold = Math.max(1, input.progressiveThreshold ?? 3);
  const { effect } = classifyCapabilityEffect(input.tool);
  const destructive = isDestructiveTool(input.tool);

  // Layer 0 (highest priority): deterministic Rug-Pull digest check.
  if (!input.pinnedDigest || !input.liveDigest || input.liveDigest !== input.pinnedDigest) {
    return {
      decision: "refuse",
      reason: "RUG_PULL_DIGEST_MISMATCH",
      effect: "proposeHighWrite",
      destructive,
      relockRequired: true,
      eligibleForProgressiveWaiver: false,
    };
  }

  // Layer 1: read-only tools are always allowed once digest matches.
  if (effect === "read" && !destructive) {
    return {
      decision: "allow",
      reason: "READ_ONLY",
      effect,
      destructive: false,
      relockRequired: false,
      eligibleForProgressiveWaiver: false,
    };
  }

  // Explicit per-call human approval bound to exact callId + toolName + pinnedDigest satisfies any non-rug-pulled gate.
  if (receiptMatches(input.receipt, input.callId, input.tool.name, input.pinnedDigest)) {
    return {
      decision: "allow",
      reason: "EXPLICIT_CALL_APPROVAL",
      effect,
      destructive,
      relockRequired: false,
      eligibleForProgressiveWaiver: !destructive,
    };
  }

  // Layer 2: destructive tools are NEVER eligible for progressive waiver or auto-gate waive.
  if (destructive) {
    return {
      decision: "wait",
      reason: "DESTRUCTIVE_REQUIRES_APPROVAL",
      effect: "proposeHighWrite",
      destructive: true,
      relockRequired: false,
      eligibleForProgressiveWaiver: false,
    };
  }

  // Layer 3: non-destructive lowWrite depends on source provenance.
  if (effect === "lowWrite") {
    if (input.provenance === "official" || input.provenance === "org_approved") {
      return {
        decision: "allow",
        reason: "TRUSTED_SOURCE_LOW_WRITE",
        effect,
        destructive: false,
        relockRequired: false,
        eligibleForProgressiveWaiver: false,
      };
    }
    // third_party lowWrite: allow if digest-pinned progressive waiver holds OR call-time `mode: "auto"` waived this exact call.
    if (progressiveWaiverActive(input.trust, input.pinnedDigest, threshold)) {
      return {
        decision: "allow",
        reason: "PROGRESSIVE_TRUST_WAIVER",
        effect,
        destructive: false,
        relockRequired: false,
        eligibleForProgressiveWaiver: true,
      };
    }
    if (
      input.autoVerdict &&
      input.autoVerdict.verdict === "waive" &&
      input.autoVerdict.callId === input.callId &&
      input.autoVerdict.pinnedDigest === input.pinnedDigest
    ) {
      return {
        decision: "allow",
        reason: "AUTO_GATE_WAIVED",
        effect,
        destructive: false,
        relockRequired: false,
        eligibleForProgressiveWaiver: true,
      };
    }
    return {
      decision: "wait",
      reason: "THIRD_PARTY_WRITE_REQUIRES_APPROVAL",
      effect,
      destructive: false,
      relockRequired: false,
      eligibleForProgressiveWaiver: true,
    };
  }

  // Layer 4: non-destructive proposeHighWrite — NEVER bypassed by autoVerdict; only digest-pinned progressive waiver or explicit receipt.
  if (progressiveWaiverActive(input.trust, input.pinnedDigest, threshold)) {
    return {
      decision: "allow",
      reason: "PROGRESSIVE_TRUST_WAIVER",
      effect,
      destructive: false,
      relockRequired: false,
      eligibleForProgressiveWaiver: true,
    };
  }

  return {
    decision: "wait",
    reason: "HIGH_WRITE_REQUIRES_APPROVAL",
    effect,
    destructive: false,
    relockRequired: false,
    eligibleForProgressiveWaiver: true,
  };
}
