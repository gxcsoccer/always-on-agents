/**
 * Runtime-agnostic core types for the portable Workflow Ontology layer.
 *
 * Shared directly by:
 *  - `always-on-agents` Cloudflare Workers runtime (`src/ontology/`)
 *  - Portable cross-harness MCP server, Pi extension, and Agent Skill (`packages/workflow-ontology/`)
 *
 * Hard identity invariant:
 * Cross-channel personal identity (`same_person`) comes ONLY from verified OAuth/DM `person_links`.
 * Models and the Agentic Linker may ONLY propose the 6 non-identity operational relations below.
 */

export const OPERATIONAL_RELATIONS = [
  "owns",
  "reports_to_channel",
  "tracks_issues_in",
  "monitors_service",
  "documented_in",
  "member_of",
] as const;

export type OperationalRelation = (typeof OPERATIONAL_RELATIONS)[number];

export type TrustLevel = "trusted_internal" | "untrusted_external";

export type LinkStatus = "verified" | "proposed" | "rejected" | "stale";

export interface LinkEvidence {
  toolCallId: string;
  toolName: string;
  trustLevel: TrustLevel;
  quote: string;
}

export interface OntologyLink {
  id: string;
  from: string;
  relation: OperationalRelation;
  to: string;
  scopeNote?: string;
  confidence: number;
  status: LinkStatus;
  evidence: LinkEvidence[];
  discoveredBy: "deterministic_host" | "discovery_agent" | "runtime_observation" | "human";
  lastVerifiedAt: number;
  contradictionCount: number;
}

export interface ProposedLinkInput {
  from: string;
  relation: string;
  to: string;
  scopeNote?: string;
  confidence: number;
  evidence: LinkEvidence[];
  discoveredBy: OntologyLink["discoveredBy"];
}

export interface OnlineFeedbackEvent {
  at: number;
  linkId: string;
  kind: "accepted_as_is" | "human_override" | "delivery_or_assign_failed";
  actor: string;
  overrideTo?: string;
  note?: string;
}

export interface OnlineHealthMetrics {
  totalObservations: number;
  acceptedAsIsCount: number;
  overrideOrFailureCount: number;
  onlineAcceptRate: number;
  staleLinksTriggered: string[];
}

/**
 * Strictly non-PII, non-body structural routing attributes carried on WorkflowFact
 * when WORKFLOW_ONTOLOGY is enabled. Titles, bodies, authors and credentials stay at the provider.
 */
export interface RoutingFact {
  draft?: boolean;
  baseRef?: string;
  action?: string;
  conclusion?: string;
}

export type RoutingFilterField = keyof RoutingFact;
export type RoutingFilterOp = "eq" | "neq" | "in";

export interface RoutingFilter {
  field: RoutingFilterField;
  op: RoutingFilterOp;
  value: boolean | string | string[];
}

// ---------------------------------------------------------------------------
// Phase 2: Generalized cross-harness asset introspection & snapshot types
// ---------------------------------------------------------------------------

/** Aligns with `src/connector-policy.ts` effect tiers (`read` | `lowWrite` | `proposeHighWrite`). */
export type CapabilityEffectTier = "read" | "lowWrite" | "proposeHighWrite";

export type AssetSourceKind = "mcp" | "skill" | "connector" | "cli";

export type OntologyAudience = "private" | "team" | "public";

export interface RawToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface RawToolDescriptor {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: RawToolAnnotations;
  /** Optional explicit effect tier supplied by connector declarations. */
  effect?: CapabilityEffectTier;
}

export interface RawResourceDescriptor {
  uri: string;
  name?: string;
  description?: string;
  mimeType?: string;
}

export interface RawTriggerDescriptor {
  key: string;
  description?: string;
}

export interface AssetSourceInput {
  /** Stable identifier for the asset source (e.g. "mcp:linear", "skill:lark-doc", "connector:github"). */
  id: string;
  kind: AssetSourceKind;
  label?: string;
  description?: string;
  tools: RawToolDescriptor[];
  resources?: RawResourceDescriptor[];
  triggers?: RawTriggerDescriptor[];
}

export interface ProjectedCapability {
  key: string;
  sourceId: string;
  effect: CapabilityEffectTier;
  effectReason: string;
  readOnlySafe: boolean;
  probeCandidate: boolean;
  description: string;
  requiredParams: string[];
}

export interface ProbeSuggestion {
  sourceId: string;
  kind: "tool" | "resource";
  target: string;
  requiredParams: string[];
  reason: string;
}

export interface ProjectedSource {
  id: string;
  kind: AssetSourceKind;
  label: string;
  description?: string;
  capabilities: ProjectedCapability[];
  resources: RawResourceDescriptor[];
  triggers: RawTriggerDescriptor[];
}

export interface OntologyObjectRef {
  source: string;
  kind: "object";
  key: string;
}

export interface OntologyObjectInput {
  /** Canonical ID "<source>:<objectType>/<key>" or derived automatically from ref + objectType. */
  id?: string;
  source: string;
  objectType: string;
  key: string;
  label: string;
  audience: OntologyAudience;
  meta?: Record<string, unknown>;
  evidence: LinkEvidence[];
}

export interface OntologyObject {
  id: string;
  ref: OntologyObjectRef;
  objectType: string;
  label: string;
  audience: OntologyAudience;
  meta?: Record<string, unknown>;
  evidence: LinkEvidence[];
  lastObservedAt: number;
}

export interface OntologySnapshotHealth {
  totalSources: number;
  totalCapabilities: number;
  totalObjects: number;
  totalLinks: number;
  linkedObjects: number;
  unlinkedObjectIds: string[];
  staleLinkIds: string[];
  onlineAcceptRate?: number;
}

export interface OntologySnapshot {
  schemaVersion: 1;
  workspaceId: string;
  generatedAt: string;
  digest: string;
  sources: ProjectedSource[];
  objects: OntologyObject[];
  links: OntologyLink[];
  probePlan: ProbeSuggestion[];
  health: OntologySnapshotHealth;
}

export interface WorkflowCompileInput {
  name: string;
  /** Target canonical object ID (e.g. "github:repo/org/app" or "feishu:bitable/bascn123"). */
  targetObjectId: string;
  /** Optional reporting destination object ID (e.g. "feishu:chat/oc_123"). */
  destinationObjectId?: string;
  triggers: string[];
  schedule?: string | null;
  timeZone?: string | null;
  filters?: RoutingFilter[];
  tools: string[];
  instructions: string;
  stopWhen: string;
  language?: "en" | "zh-CN";
}

export interface WorkflowCompileResult {
  ok: boolean;
  errors: string[];
  warnings: string[];
  irDigest?: string;
  toolTiers: { tool: string; sourceId?: string; effect: CapabilityEffectTier | "unknown" }[];
  requiresPerActionApproval: string[];
  unsupportedTools: string[];
  relatedLinks: OntologyLink[];
  previewText?: string;
}
