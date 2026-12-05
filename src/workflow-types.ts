import type { Entry } from "./connectors/declarations";
import type { ScopeKind } from "./events";
import type { RunOutcome, RunReference } from "./run-panel";

export type TurnOutcome = RunOutcome;
export type WorkflowTurn = {
  at: number | null;
  trigger: string;
  outcome: TurnOutcome;
  workId: string | null;
  run?: RunReference | null;
  tokens: number | null;
};
export type WorkflowTrigger = {
  kind: "event" | "schedule" | "mixed" | "unknown";
  events: string[];
  repository?: { fullName: string };
  repositoryHidden?: true;
};
export type WorkflowPauseCode = "grant_revoked" | "budget" | "manual" | "hop_limit" | "unknown";
export type WorkflowItem = {
  id: string;
  name: string;
  playbook: string;
  status: "active" | "paused" | "stopped";
  generation: number;
  pauseReason?: { code: WorkflowPauseCode; notice?: "original_place_unavailable"; authorization?: { id: string; member: string } };
  pausedAt?: number | null;
  scope: { kind: ScopeKind; id: string; name: string };
  createdBy: { memberId: string; name?: string };
  stoppedAt?: number | null;
  stoppedBy?: { memberId: string; name?: string };
  limits: { dailyTokens: number; hopLimit: number; windowMs: number };
  usageToday: { tokens: number; turns: number };
  lastTurn?: Pick<WorkflowTurn, "at" | "outcome" | "workId" | "run">;
  trigger: WorkflowTrigger;
  runsAs: { kind: "personal" | "installation" | "public"; memberId?: string; name?: string };
  can: { stop: boolean };
};
export type WorkflowDetail = WorkflowItem & { recentTurns: WorkflowTurn[]; etag: string };

/** Known private definition, viewed with admin standing outside its source audience. */
export type OperationalWorkflowDetail = Pick<WorkflowDetail, "id" | "status" | "generation" | "etag" | "can"> & {
  view: "operational";
};
export type WorkflowDetailResponse = WorkflowDetail | OperationalWorkflowDetail;

export type Affects = {
  hasHiddenDependents?: true;
  timers: { id: string; name: string }[];
  workflows: { id: string; name: string }[];
};
/** Both previews and revoke receipts report undisclosed dependencies as a single bit. */
export function appendImpact(total: Affects, place: Affects, visible: boolean) {
  if (visible) {
    total.timers.push(...place.timers);
    total.workflows.push(...place.workflows);
  }
  if (place.hasHiddenDependents || (!visible && (place.timers.length || place.workflows.length)))
    total.hasHiddenDependents = true;
}
export type RevokedGrant = { id?: string; version: string; at: number; workflowsOnly?: true };
export type GrantImpact = { name: string; account: string; generation: string; entry: Entry };
