import type { Entry } from "./connectors/declarations";

export const runOutcomes = [
  "deciding", "executing", "queued", "waiting_confirmation", "waiting_grant",
  "delivered", "answered", "delivery_unconfirmed", "partial", "paused", "expired",
  "unknown", "no_reply", "execution_error", "send_failed", "incomplete", "ineligible",
  "no_change", "nothing_to_report", "stopped", "merged",
] as const;
export type RunOutcome = typeof runOutcomes[number];
export type Stage = "inbound" | "assistant" | "executor" | "receipt";
export type ReasonSubject = { kind: "person" | "workflow" | "authorization"; label: string; ref?: string };
export type Evidence = { kind: "repository" | "count" | "output"; label: string; ref?: string };
export type AttemptReceipt = { state: "accepted" | "unconfirmed" | "refused"; at: number };
export type PanelStep = {
  trace_id: string; span_id: string; stage: Stage; state: "done" | "active" | "problem";
  duration_ms: number | null; detail_hidden: boolean; evidence: Evidence[];
  title: string; summary: string | null; started_at: number; ended_at: number | null; output_ref?: string;
};
export type RunPanel = {
  turn_id: string; outcome: RunOutcome; reason_code: string; subject: ReasonSubject | null;
  decided_at: number; started_at: number; revision: number; root_trace_id: string | null;
  not_reached: Stage[]; can: { stop: boolean };
  deliveries: { outbound_ref: string; receipt: AttemptReceipt | null; attempts: {
    attempt_ref: string; receipt: AttemptReceipt | null;
  }[] }[];
  steps: PanelStep[];
};
export type TurnAuthority = { kind: "chat" | "workflow" | "timer" | "event"; entry: Entry | null };
export function sameEntry(a: Entry | null, b: Entry | null): boolean {
  return !!a && !!b && a.issuer === b.issuer && a.realm === b.realm && a.subject === b.subject;
}

const active: RunOutcome[] = ["queued","deciding","executing","paused","waiting_confirmation","waiting_grant"];
export function openOutcome(state: RunOutcome) { return active.includes(state); }

/** Evidence is checked by the source owner. These edges keep late or repeated owner callbacks from reopening work. */
export function canTransition(from: RunOutcome, to: RunOutcome): boolean {
  if (from === to) return false;
  if (openOutcome(from) && (to === "stopped" || to === "unknown")) return true;
  if (from === "unknown") return to !== "answered";
  if (from === "delivery_unconfirmed") return to === "delivered" || to === "send_failed";
  if (from === "delivered") return to === "answered";
  if (from === "queued") return ["deciding","merged","paused"].includes(to);
  if (from === "paused") return openOutcome(to);
  if (from === "waiting_confirmation" || from === "waiting_grant") return ["deciding","expired","paused"].includes(to);
  return (from === "deciding" || from === "executing") && !["queued","merged","answered","expired"].includes(to);
}
