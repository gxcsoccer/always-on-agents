import type { TimerDetail, TimerListItem, TimerRepository } from "../../../src/workflow-types";
import { dateTime } from "./run-status";

export const day = (at: number) =>
  new Intl.DateTimeFormat("zh-CN", { month: "long", day: "numeric" }).format(at);

export function timerState(timer: TimerListItem) {
  if (timer.status === "stopped") return "已停止";
  if (timer.status === "paused") return "定时已暂停";
  if (timer.read.state === "partly_paused") return "部分仓库暂停检查";
  if (timer.read.state === "all_paused") return "仓库读取已暂停";
  return "运行中";
}

export function timerHeadline(timer: TimerDetail) {
  if (
    timer.status === "active" &&
    timer.read.state === "all_paused" &&
    timer.read.repositories.some(
      (r) =>
        r.next === "resume_here" || r.next === "reply_to_prompt" || r.next === "request_prompt",
    )
  )
    return "待确认，未检查";
  return timerState(timer);
}

export function timerExplanation(timer: TimerDetail) {
  if (timer.status !== "active") return undefined;
  const { state, pausedCount, totalCount, incomplete } = timer.read;
  if (state === "normal") return undefined;
  if (state === "partly_paused")
    return (
      "有 " + pausedCount + " 个仓库暂停检查，其余 " + (totalCount - pausedCount) + " 个仍可读取。"
    );
  return (incomplete ? "当前列出的仓库" : "这个定时要检查的仓库") + "均已暂停读取。";
}

const reasons: Record<NonNullable<TimerRepository["reason"]>, string> = {
  authorization_lapsed: "所用的 GitHub 授权已失效。",
  authorization_refused: "所用的 GitHub 授权已被拒绝。",
  account_changed: "GitHub 账号已更换。",
  repository_unavailable: "当前授权无法访问这个仓库。",
  repository_identity_changed: "仓库的身份已变化。",
  repository_became_private: "仓库已转为私有。",
  installation_changed: "GitHub 应用安装已变化。",
  chat_binding_changed: "原会话关联的仓库已变化。",
  confirmation_withdrawn: "原有的读取确认已撤回。",
  legacy_basis_missing: "设定时没有记录这个仓库的读取确认。",
  basis_changed: "仓库的读取方式已变化。",
  awaiting_confirmation: "读取这个仓库需要确认。",
  unknown: "暂时无法确定读取暂停的原因。",
};
export function repositoryExplanation(repo: TimerRepository) {
  if (repo.state === "normal") return undefined;
  const next =
    repo.next === "reply_to_prompt"
      ? "请在原会话回复确认" +
        (repo.promptExpiresAt ? "，有效期至 " + dateTime(repo.promptExpiresAt) : "") +
        "。"
      : repo.next === "wait_for_delivery"
        ? "正在等待原会话收到确认请求。"
        : repo.next === "wait_for_other"
          ? "等待设定人处理。"
          : repo.next === "wait_for_access"
            ? "恢复仓库访问权限后再检查。"
            : "";
  return [repo.reason && reasons[repo.reason], next].filter(Boolean).join("");
}

export function timerSchedule(timer: TimerListItem) {
  const { repeatEverySeconds: period, nextDueAt } = timer.schedule;
  const repeat =
    period === null
      ? "单次定时"
      : period % 86400 === 0
        ? "每 " + period / 86400 + " 天"
        : period % 3600 === 0
          ? "每 " + period / 3600 + " 小时"
          : period % 60 === 0
            ? "每 " + period / 60 + " 分钟"
            : "每 " + period + " 秒";
  return [
    repeat === "每 1 天" ? "每天" : repeat,
    nextDueAt !== null && "下次 " + dateTime(nextDueAt),
    timer.place?.name,
  ]
    .filter(Boolean)
    .join(" · ");
}
