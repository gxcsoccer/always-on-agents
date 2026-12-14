import type { CapabilityEffectTier, RoutingFilter } from "./types";

/**
 * Shared console/API contract for External MCP Ontology Workflows (MVP).
 * Imported by both Workers (`src/ontology/`) and Console (`apps/console/src/`).
 */

export type McpJsonPrimitive = string | number | boolean | null;
export type McpJsonObject = { [key: string]: McpJsonPrimitive | McpJsonPrimitive[] | McpJsonObject };

export interface McpWorkflowPollView {
  serverId: string;
  toolName: string;
  intervalMinutes: number;
  args?: McpJsonObject;
}

export interface McpWorkflowToolView {
  qualifiedName: string;
  serverId: string;
  toolName: string;
  pinnedDigest: string;
  liveDigest?: string | null;
  digestDrifted?: boolean;
  /** Plain-language summary of what changed when upstream definition drifted (e.g. read -> write). */
  driftSummary?: string | null;
  effect: CapabilityEffectTier;
  destructive: boolean;
  description: string;
  trust?: {
    consecutiveApprovals: number;
    waived: boolean;
    relockedReason: string | null;
  };
}

export interface McpWorkflowRunView {
  id: string;
  outcome: string;
  eventCount: number;
  at: number;
}

export interface McpWorkflowApprovalView {
  callId: string;
  workflowId: string;
  serverId: string;
  toolName: string;
  pinnedDigest: string;
  arguments: McpJsonObject;
  destructive: boolean;
  status: string;
  promptText: string;
  createdAt: number;
  resolvedAt: number | null;
}

export interface McpWorkflowView {
  id: string;
  name: string;
  status: "preview" | "active" | "paused" | "stopped";
  pauseReason: string | null;
  generation: number;
  markdown: string;
  stopWhen: string;
  language: "en" | "zh-CN";
  filters: RoutingFilter[];
  mcpPoll: McpWorkflowPollView | null;
  pinnedTools: McpWorkflowToolView[];
  nextPollAt: number | null;
  createdAt: number;
  updatedAt: number;
  destinationLabel: string;
  filterSkipCount: number;
  runs: McpWorkflowRunView[];
  pendingApprovals: McpWorkflowApprovalView[];
  canControl: boolean;
}

export interface McpCatalogToolSummary {
  serverId: string;
  serverLabel: string;
  toolName: string;
  description: string;
  effect: CapabilityEffectTier;
  destructive: boolean;
  readOnlySafe: boolean;
  requiredParams: string[];
  definitionDigest: string;
}

export interface McpCatalogServerSummary {
  id: string;
  label: string;
  description?: string;
  enabled: boolean;
  tools: McpCatalogToolSummary[];
}

export interface McpWorkflowListResponse {
  canManageTools: boolean;
  workflows: McpWorkflowView[];
  catalog: McpCatalogServerSummary[];
}

export interface McpWorkflowDraftInput {
  name: string;
  markdown: string;
  stopWhen: string;
  language?: "en" | "zh-CN";
  filters?: RoutingFilter[];
  mcpPoll?: McpWorkflowPollView | null;
  /** Tool references in "serverId/toolName" format. */
  mcpTools: string[];
}

export type McpWorkflowCompileResponse =
  | {
      outcome: "compiled";
      draft: McpWorkflowDraftInput;
      pinnedPreview: McpWorkflowToolView[];
      warnings: string[];
      compilerMode: "model";
    }
  | {
      outcome: "missing_capability";
      missingServices: string[];
      reason: string;
      suggestion: string;
    };

export interface McpWorkflowDryRunStep {
  step: string;
  title: string;
  kind: "ok" | "gate" | "warn";
  detail: string;
  durationMs: number;
}

export interface McpWorkflowDryRunResponse {
  ok: true;
  externalWrites: 0;
  steps: McpWorkflowDryRunStep[];
  digestDriftedTools: string[];
  summary: string;
}

export interface McpWorkflowRefineChange {
  field: "name" | "markdown" | "stopWhen" | "mcpPoll" | "filters" | "mcpTools";
  label: string;
  before: string;
  after: string;
}

export interface McpWorkflowRefinePreviewResponse {
  mode: "preview";
  summary: string;
  changes: McpWorkflowRefineChange[];
  patchedDraft: McpWorkflowDraftInput;
}

export interface McpWorkflowRefineApplyResponse {
  mode: "apply";
  workflow: McpWorkflowView;
  previousDraft: McpWorkflowDraftInput;
}
