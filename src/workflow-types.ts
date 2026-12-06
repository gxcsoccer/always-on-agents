import type { Entry } from "./connectors/declarations";
import type { ScopeKind } from "./events";
import type { BindingSummary, Place } from "./channel-directory-types";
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

export type TimerReadReason =
  | "legacy_basis_missing" | "authorization_lapsed" | "authorization_refused" | "account_changed"
  | "repository_unavailable" | "repository_identity_changed" | "repository_became_private"
  | "installation_changed" | "chat_binding_changed" | "confirmation_withdrawn"
  | "awaiting_confirmation" | "basis_changed" | "unknown";
export type TimerNotice = "none" | "queued" | "delivered" | "undelivered" | "unverified";
export type TimerReadSummary = {
  incomplete?: true;
  state: "normal" | "partly_paused" | "all_paused";
  firstPausedAt: number | null;
  notice: TimerNotice;
  pausedCount: number;
  totalCount: number;
};
export type TimerRepository = {
  repo: string;
  state: "normal" | "paused" | "pending_confirmation";
  reason: TimerReadReason | null;
  firstPausedAt: number | null;
  notice: TimerNotice;
  can: { resume: boolean };
  next: "resume_here" | "reply_to_prompt" | "request_prompt" | "wait_for_delivery" | "wait_for_access" | "wait_for_other" | null;
  promptExpiresAt?: number;
  itemRef?: string;
  resume: null | { itemRef: string; basis: "public" | "chat_installation" | "personal"; repoId: number; accountLogin?: string };
};
export type TimerListItem = {
  kind: "timer"; id: string; detailRef: string; name: string; status: WorkflowItem["status"];
  attention: "viewer" | "other" | null;
  setter: BindingSummary["setter"]; isSetter: boolean; place?: Place; lastRun: BindingSummary["lastRun"];
  schedule: { nextDueAt: number | null; repeatEverySeconds: number | null };
  read: TimerReadSummary;
};
export type TimerDetail = TimerListItem & { instruction?: string; can: { stop: boolean }; recentRuns: NonNullable<TimerListItem["lastRun"]>[]; etag: string; read: TimerReadSummary & { repositories: TimerRepository[] } };
export type WorkflowFeedItem = TimerListItem | (WorkflowItem & { kind?: "workflow" });
export type WorkflowFeedDetail = TimerDetail | (WorkflowDetailResponse & { kind?: "workflow" });

export type Affects = {
  incomplete?: true;
  hasHiddenDependents?: true;
  timers: { id: string; name: string; detailRef?: string }[];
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
