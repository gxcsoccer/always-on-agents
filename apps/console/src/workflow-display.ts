import type { WorkflowItem, WorkflowPauseCode } from "../../../src/workflow-types";

export const workflowPageTitle = "工作流";
const pauseReasons: Record<WorkflowPauseCode, string> = {
  grant_revoked: "所用授权已撤销",
  budget: "已达到用量上限",
  manual: "已手动暂停",
  hop_limit: "已达到步骤上限",
  unknown: "暂停原因尚未确认",
};
const triggers = {
  event: "事件触发",
  schedule: "定时触发",
  mixed: "事件与定时触发",
  unknown: "触发方式未记录",
};
export const events: Record<string, string> = {
  pull_request: "Pull Request 更新",
  "watch.pr.review": "Pull Request 评审更新",
  check_run: "检查结果更新",
  issues: "Issue 更新",
  issue_comment: "Issue 评论",
  schedule: "定时触发",
};
export const count = (n: number) => n.toLocaleString("zh-CN");
export const identity = (item: WorkflowItem) =>
  item.runsAs.kind === "installation"
    ? "GitHub App"
    : item.runsAs.kind === "public"
      ? "公开访问"
      : item.runsAs.name || "个人授权";
export const state = (item: Pick<WorkflowItem, "status">) =>
  item.status === "stopped" ? "已停止" : item.status === "paused" ? "已暂停" : "已启用";
export const why = (item: WorkflowItem) =>
  item.status === "paused" ? pauseReasons[item.pauseReason?.code ?? "unknown"] : undefined;
export const pauseNotice = (item: WorkflowItem) =>
  item.status === "paused" && item.pauseReason?.notice === "original_place_unavailable"
    ? "原会话不可用，暂停通知未送达"
    : undefined;
export function trigger(item: WorkflowItem, list?: { groupChannel?: string }) {
  const detail = [...new Set(item.trigger.events.flatMap((e) => (events[e] ? [events[e]] : [])))];
  const kind = item.trigger.kind;
  const repository = item.trigger.repository?.fullName;
  if (list) {
    const label = kind === "event" ? "事件" : kind === "schedule" ? "定时" : triggers[kind];
    const place = item.scope.kind === "chat"
      ? (list.groupChannel ?? "") + "群 " + item.scope.name : item.scope.name;
    return [...new Set([label, ...detail, repository, place].filter(Boolean))].join(" · ");
  }
  return [!detail.length || kind === "mixed" ? triggers[kind] : null, detail.join("、"), repository]
    .filter(Boolean).join(" · ");
}
export function usage(item: WorkflowItem) {
  const limit = item.limits.dailyTokens,
    used = item.usageToday.tokens;
  const percent = limit > 0 ? Math.floor((used / limit) * 100) : null;
  return {
    label: percent === null ? "今日用量" : "今天已用 " + percent + "%",
    detail: count(used) + " / " + count(limit) + " · " + count(item.usageToday.turns) + " 次运行",
    atLimit: limit > 0 && used >= limit,
  };
}
