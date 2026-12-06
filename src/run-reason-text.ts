import { outcomeReasons, type ReasonCode, type RunOutcome } from "./run-panel";

export const runReasonText: Record<ReasonCode, string> = {
  input_queued: "已收到请求，正在排队。",
  input_admitted: "正在判断怎样处理这条请求。",
  task_returned: "执行结果已返回，正在整理回复。",
  wait_resumed: "等待已结束，正在继续处理。",
  budget_restored: "额度已恢复，正在继续处理。",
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

export function recordedReasonText(outcome: RunOutcome, reason: string) {
  const codes: readonly string[] = Object.hasOwn(outcomeReasons, outcome) ? outcomeReasons[outcome] : [];
  return codes.includes(reason) ? runReasonText[reason as ReasonCode] : null;
}
