import { runReasonText } from "../../../src/run-reason-text";
import type {
  RunOutcome,
  RunPanel,
  RunReference,
  WebRunReference,
} from "../../../src/run-panel";
import type { Attention } from "./ui/controls";

export type RunTarget = RunReference;
export type { WebRunReference, RunPanel };
export const sameRun = (a?: RunTarget | null, b?: RunTarget | null) =>
  !!a && !!b && a.turn_id === b.turn_id && a.scope === b.scope;

export type AcceptedInput = { id: string; text: string; run: RunTarget | WebRunReference };
export function awaitingHistory(
  receipts: AcceptedInput[],
  messages: { id: string; run?: RunTarget | null }[],
) {
  return receipts.filter(
    (receipt) => !messages.some((m) => m.id === receipt.id || sameRun(m.run, receipt.run)),
  );
}

const labels: Record<RunOutcome, string> = {
  deciding: "判断中",
  executing: "执行中",
  queued: "排队中",
  waiting_confirmation: "等待确认",
  waiting_grant: "等待授权",
  delivered: "已送达",
  answered: "已答复",
  delivery_unconfirmed: "送达未确认",
  partial: "部分完成",
  paused: "已暂停",
  expired: "已过期",
  unknown: "状态未知",
  no_reply: "没有回复",
  execution_error: "执行出错",
  send_failed: "发送失败",
  incomplete: "没有完成",
  ineligible: "按规则没有交办",
  no_change: "没有变化",
  nothing_to_report: "无需汇报",
  stopped: "已停止",
  merged: "已合并",
  resumed: "已恢复",
};
const levels: Partial<Record<RunOutcome, Attention>> = {
  waiting_confirmation: "wait",
  waiting_grant: "wait",
  delivery_unconfirmed: "unsure",
  expired: "unsure",
  unknown: "unsure",
  execution_error: "fail",
  send_failed: "fail",
};
const advice: Partial<Record<RunOutcome, string>> = {
  delivery_unconfirmed: "可以先到原会话核对，避免重复发送。",
  send_failed: "请检查目标渠道是否允许发送消息。",
  execution_error: "可先核对执行记录，再决定是否重新交办。",
};
export function runStatus(outcome: RunOutcome) {
  return { label: labels[outcome], level: levels[outcome] };
}
export function duration(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (!seconds) return ms > 0 ? "不到 1 秒" : "0 秒";
  if (seconds < 60) return seconds + " 秒";
  const minutes = Math.floor(seconds / 60);
  if (minutes >= 60)
    return Math.floor(minutes / 60) + " 小时" + (minutes % 60 ? " " + (minutes % 60) + " 分" : "");
  return minutes + " 分" + (seconds % 60 ? " " + (seconds % 60) + " 秒" : "");
}
export const dateTime = (at: number) =>
  new Intl.DateTimeFormat("zh-CN", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(at);
export function elapsed(
  run: Pick<WebRunReference, "ended_at" | "started_at" | "outcome">,
  now: number,
) {
  if (run.ended_at !== null) return duration(run.ended_at - run.started_at);
  if (
    ["queued", "deciding", "executing", "waiting_confirmation", "waiting_grant", "paused"].includes(
      run.outcome,
    )
  )
    return "已 " + duration(now - run.started_at);
  return undefined;
}
export function displayName(ref: { label: string; ref?: string } | null) {
  return ref?.ref === "self" || ref?.label === "Self" ? "你" : ref?.label;
}
export function verdict(panel: RunPanel) {
  let sentence = runReasonText[panel.reason_code];
  if (panel.outcome === "waiting_confirmation" || panel.outcome === "waiting_grant") {
    const who = displayName(panel.wait?.on ?? panel.subject);
    if (who) sentence = "正在等" + who + (panel.outcome === "waiting_grant" ? "授权。" : "确认。");
    if (panel.wait?.deadline_at != null) sentence += "截止到 " + dateTime(panel.wait.deadline_at) + "。";
  }
  if (panel.outcome === "stopped" && panel.stopped_by)
    sentence = displayName(panel.stopped_by) + "停止了这次处理。";
  return { ...runStatus(panel.outcome), outcome: sentence, advice: advice[panel.outcome] };
}
