import type { Attention } from "./ui/controls";

/** A work page is built from evidence the viewer is allowed to see. Optional evidence stays absent. */
export interface WorkSummary {
  id: string;
  title: string;
  state: string;
  author: string;
  place: string;
  worker: string;
  repository?: string;
  updatedAt: number;
  needsMe: boolean;
  message: string | null;
  askMessage: string | null;
  resultMessage?: string | null;
  replies: string[];
}

export interface Step {
  summary?: string;
  id: string;
  label: string;
  text: string;
  at: number;
  actor: string;
  changes?: { path: string; diff: string }[];
  plan?: string[];
  outputs?: string[];
}

export interface TraceSpan {
  id: string;
  traceId?: string;
  name: string;
  start: number;
  duration: number;
  state: string;
}

export interface WorkDetail extends WorkSummary {
  request: string;
  createdAt?: number;
  canAdd: boolean;
  steps: Step[];
  trace?: TraceSpan[];
  decision?: {
    id: string;
    question: string;
    options: { id: string; label: string; consequence: string; key: string }[];
  };
}

export { WORK_PAGE_SIZE } from "../../../src/web/work-list";

export function monthDay(at: number) {
  const date = new Date(at);
  const year = date.getFullYear() === new Date().getFullYear() ? "" : date.getFullYear() + " 年 ";
  return year + (date.getMonth() + 1) + " 月 " + date.getDate() + " 日";
}

export function dayOf(at: number) {
  const day = new Date(at);
  const today = new Date();
  if (day.toDateString() === today.toDateString()) return "今天";
  today.setDate(today.getDate() - 1);
  if (day.toDateString() === today.toDateString()) return "昨天";
  return monthDay(at);
}

export function calendarDateTime(at: number) {
  const date = new Date(at);
  const year = date.getFullYear() === new Date().getFullYear() ? "" : date.getFullYear() + " 年 ";
  return year + (date.getMonth() + 1) + " 月 " + date.getDate() + " 日 " + timeOf(at);
}

export function timeOf(at: number) {
  return new Intl.DateTimeFormat("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(at);
}

export function updatedLabel(at: number) {
  const day = dayOf(at);
  return day === "今天" ? timeOf(at) : day;
}

// Legacy work summaries supply display text. Turn outcomes have their own enum.
export function attentionFor(work: Pick<WorkSummary, "state" | "needsMe">): Attention | undefined {
  if (work.state === "失败") return "fail";
  if (work.state === "失去联系" || work.state === "等待启动回执") return "unsure";
  if (work.needsMe || work.state === "待确认") return "wait";
}
