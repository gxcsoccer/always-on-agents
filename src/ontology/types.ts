/**
 * Core types for the ontology-driven workflow layer.
 *
 * Hard identity invariant (docs/design/person-identity.md):
 * Cross-channel personal identity (`same_person`) comes ONLY from verified `person_links`.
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
