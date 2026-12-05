import type { Entry } from "./connectors/declarations";
import type { ScopeKind } from "./events";

// Replace this alias with the canonical RunOutcome import when the logical run owner lands.
// Public read contract. The logical run owner may add outcomes (see the reply-run outcomes RFC).
export type TurnOutcome =
  | "delivered"
  | "delivery_unconfirmed"
  | "send_failed"
  | "execution_error"
  | "executing"
  | "incomplete"
  | "nothing_to_report"
  | "merged"
  | "paused"
  | "unknown"
  | (string & {});
export type WorkflowTurn = {
  at: number | null;
  trigger: string;
  outcome: TurnOutcome;
  workId: string | null;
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
  pauseReason?: { code: WorkflowPauseCode; authorization?: { id: string; member: string } };
  pausedAt?: number | null;
  scope: { kind: ScopeKind; id: string; name: string };
  createdBy: { memberId: string; name?: string };
  stoppedAt?: number | null;
  stoppedBy?: { memberId: string; name?: string };
  limits: { dailyTokens: number; hopLimit: number; windowMs: number };
  usageToday: { tokens: number; turns: number };
  lastTurn?: Pick<WorkflowTurn, "at" | "outcome" | "workId">;
  trigger: WorkflowTrigger;
  runsAs: { kind: "personal" | "installation" | "public"; memberId?: string; name?: string };
  can: { stop: boolean };
};
export type WorkflowDetail = WorkflowItem & { recentTurns: WorkflowTurn[]; etag: string };

export type Affects = {
  timers: { id: string; name: string }[];
  workflows: { id: string; name: string }[];
};
export type RevokedGrant = { id: string; version: string; at: number };
export type GrantImpact = { name: string; account: string; generation: string; entry: Entry };
