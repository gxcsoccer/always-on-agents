import type {
  ReasonCode,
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
const reasons: Record<ReasonCode, string> = {
  input_queued: "已收到请求，正在排队。",
  input_admitted: "助手正在判断怎样处理这条请求。",
  task_returned: "执行结果已返回，助手正在整理回复。",
  wait_resumed: "等待已结束，助手正在继续处理。",
  budget_restored: "额度已恢复，助手正在继续处理。",
  task_accepted: "执行端已接下任务，正在处理。",
  question_shown: "请求已发出，正在等确认。",
  grant_requested: "操作需要授权，正在等授权。",
  channel_accepted: "渠道已接收回复。",
  body_purged: "已留下答复记录，原文已过保留期。",
  receipt_missing: "回复已交给渠道，还没有收到送达回执。",
  part_unavailable: "只完成了部分工作。",
  budget_exhausted: "可用额度已用完，工作已暂停。",
  grant_revoked: "所需授权已撤回，工作已暂停。",
  grant_restored: "GitHub 授权已恢复，工作流已继续运行。",
  account_changed: "GitHub 账号已更换，正在等原设置人确认。",
  membership_unverified: "无法确认设置人仍是原会话成员，工作流保持暂停。",
  repository_unavailable: "当前授权无法访问工作流需要的仓库，工作流保持暂停。",
  revision_unavailable: "需要重新预览并确认连接器版本，工作流保持暂停。",
  wait_deadline: "等待期限已过，这次处理已结束。",
  missing_evidence: "现有记录不足以确定这次处理的结果。",
  conflicting_evidence: "记录之间存在冲突，暂时无法确定结果。",
  task_unconfirmed: "执行端没有确认结果。",
  reply_missing: "没有记录到回复。",
  runtime_failed: "执行端报告了错误，这次工作未能完成。",
  channel_refused: "渠道拒绝接收这条回复。",
  step_limit: "已用完可执行的步骤，工作尚未完成。",
  delegation_refused: "发起人没有这项工作的交办权限。",
  fingerprint_unchanged: "这次检查与上次相同。",
  explicit_quiet: "工作流已处理这次事件，没有向群里发消息。",
  authorized_stop: "这次处理已被停止。",
  coalesced: "这项请求已并入另一轮处理。",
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
  let sentence = reasons[panel.reason_code];
  if (panel.outcome === "waiting_confirmation" || panel.outcome === "waiting_grant") {
    const who = displayName(panel.wait?.on ?? panel.subject);
    if (who) sentence = "正在等" + who + (panel.outcome === "waiting_grant" ? "授权。" : "确认。");
    if (panel.wait?.deadline_at != null) sentence += "截止到 " + dateTime(panel.wait.deadline_at) + "。";
  }
  if (panel.outcome === "stopped" && panel.stopped_by)
    sentence = displayName(panel.stopped_by) + "停止了这次处理。";
  return { ...runStatus(panel.outcome), outcome: sentence, advice: advice[panel.outcome] };
}
