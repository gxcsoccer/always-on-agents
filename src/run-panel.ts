import type { Entry } from "./connectors/declarations";

export const runOutcomes = [
  "deciding", "executing", "queued", "waiting_confirmation", "waiting_grant",
  "delivered", "answered", "delivery_unconfirmed", "partial", "paused", "expired",
  "unknown", "no_reply", "execution_error", "send_failed", "incomplete", "ineligible",
  "no_change", "nothing_to_report", "stopped", "merged", "resumed",
] as const;
export type RunReference = { turn_id: string; scope: string };
export type RunOutcome = typeof runOutcomes[number];
export const outcomeReasons = {
  queued: ["input_queued"], deciding: ["input_admitted","task_returned","wait_resumed","budget_restored"],
  executing: ["task_accepted"], waiting_confirmation: ["question_shown","account_changed"], waiting_grant: ["grant_requested"],
  delivered: ["channel_accepted"], answered: ["body_purged"], delivery_unconfirmed: ["receipt_missing"],
  partial: ["part_unavailable"], paused: ["budget_exhausted","grant_revoked","membership_unverified","repository_unavailable","revision_unavailable"], expired: ["wait_deadline"],
  unknown: ["missing_evidence","conflicting_evidence","task_unconfirmed"], no_reply: ["reply_missing"],
  execution_error: ["runtime_failed"], send_failed: ["channel_refused"], incomplete: ["step_limit"],
  ineligible: ["delegation_refused"], no_change: ["fingerprint_unchanged"],
  nothing_to_report: ["explicit_quiet"], resumed: ["grant_restored"], stopped: ["authorized_stop"], merged: ["coalesced"],
} as const satisfies Record<RunOutcome, readonly string[]>;
export type ReasonCode = typeof outcomeReasons[RunOutcome][number];
export type WebRunReference = RunReference & { outcome: RunOutcome; reason_code: ReasonCode; started_at: number; ended_at: number | null };
export type Stage = "inbound" | "assistant" | "executor" | "receipt";
export type ReasonSubject = { kind: "person" | "workflow" | "authorization"; label: string; ref?: string };
export type Evidence = { kind: "repository" | "pull_request" | "issue" | "commit" | "check" | "output"; label: string; ref?: string }
  | { kind: "count"; label: string; value: number; total?: number };
export type AttemptReceipt = { channel: string; at: number } & (
  { state: "accepted" | "unconfirmed" } | { state: "refused"; reason_code: "channel_refused" }
);
type DisplayRef = {label:string; ref?:string};
export type PanelStep = {
  trace_id: string; span_id: string; stage: Stage; state: "done" | "active" | "problem";
  duration_ms: number | null; detail_hidden: boolean; evidence: Evidence[];
  title: string; summary: string | null; started_at: number; ended_at: number | null; output_ref?: string;
  /** What the step is, for the trace's colours: a model call, a tool call, or receiving and sending. */
  kind: StepKind;
  /** Technical view only: the model, its token counts, and what went into and came out of the step. */
  detail?: StepDetail;
};
export type StepKind = "model" | "tool" | "io";
/** Why a step's content is not shown: it held what is not to be read again from here. "outside": text a
 * connector gave (a document, a repository); "history": the conversation's record, read back; "personal": work
 * done in one person's name where several people talk; "recalled": a message in it was taken back since;
 * "private": its answer was kept to the person it was for; "unsettled": its run has not ended normally (it is under
 * way, waiting to be tried again, was stopped, or was given up), so what it may show is not decided. */
export type WithheldReason = "outside" | "history" | "personal" | "recalled" | "private" | "unsettled";
/** A kept part's size; its text is read a piece at a time. */
export type PartSize = { chars: number; truncated: boolean };
export type StepDetail = { model?: string; input_tokens?: number; output_tokens?: number; cached_input_tokens?: number; input?: PartSize; output?: PartSize; withheld?: WithheldReason };
/** Viewer-scoped display fields can be absent or hidden: subject, title, origin.label,
 * requested_by, repository, stopped_by and wait.on. A trimmed step may expose only its
 * operation title and an empty evidence list. Neither implies the underlying fact is absent. */
export type RunPanel = {
  turn_id: string; outcome: RunOutcome; reason_code: ReasonCode; subject: ReasonSubject | null;
  title: string | null; origin: {kind:TurnAuthority["kind"]; label:string|null; ref?:string};
  requested_by: DisplayRef | null; repository: string | null; ended_at: number | null;
  wait: {deadline_at:number|null; on:DisplayRef|null} | null;
  stopped_by: DisplayRef|null; stopped_at:number|null; merged_into:string|null;
  decided_at: number; started_at: number; revision: number; root_trace_id: string | null;
  not_reached: Stage[]; can: { stop: boolean };
  deliveries: { outbound_ref: string; receipt: AttemptReceipt | null; attempts: {
    attempt_ref: string; receipt: AttemptReceipt | null;
  }[] }[];
  steps: PanelStep[];
  technical_detail?: { ref: string };
};
export type TurnAuthority = { kind: "chat" | "workflow" | "timer" | "event"; entry: Entry | null };
export function sameEntry(a: Entry | null, b: Entry | null): boolean {
  return !!a && !!b && a.issuer === b.issuer && a.realm === b.realm && a.subject === b.subject;
}

const active: RunOutcome[] = ["queued","deciding","executing","paused","waiting_confirmation","waiting_grant"];
export function openOutcome(state: RunOutcome) { return active.includes(state); }

/** Evidence is checked by the source owner. These edges keep late or repeated owner callbacks from reopening work. */
export function canTransition(from: RunOutcome, to: RunOutcome, checkpoint?: RunOutcome, reason?: ReasonCode): boolean {
  if (from === to) return false;
  if (openOutcome(from) && (to === "stopped" || to === "unknown")) return true;
  if (from === "unknown") return (to === "deciding" && reason === "input_admitted") || to === checkpoint || ["delivered","delivery_unconfirmed","send_failed","execution_error","incomplete","partial","no_reply","no_change","nothing_to_report","ineligible","merged","expired"].includes(to);
  if (from === "delivery_unconfirmed") return to === "delivered" || to === "send_failed";
  if (from === "delivered") return to === "answered";
  if (from === "queued") return ["deciding","merged","paused"].includes(to);
  if (from === "paused") return to === checkpoint && openOutcome(to);
  if (from === "waiting_confirmation" || from === "waiting_grant") return ["deciding","expired","paused"].includes(to);
  return (from === "deciding" || from === "executing") && !["queued","merged","answered","expired"].includes(to);
}
