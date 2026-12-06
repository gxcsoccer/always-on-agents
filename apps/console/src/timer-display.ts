import type { TimerDetail, TimerListItem, TimerRepository } from "../../../src/workflow-types";
import type { Place } from "../../../src/channel-directory-types";
import type { RunOutcome } from "../../../src/run-panel";
import { timeOf } from "./work";
import { calendarDay } from "./workflow-date";

const monthDay = (at: number) => {
  const date = new Date(at);
  const year = date.getFullYear() !== new Date().getFullYear() ? date.getFullYear() + " 年 " : "";
  return year + (date.getMonth() + 1) + " 月 " + date.getDate() + " 日";
};
export const day = monthDay;
export const runDate = (at: number) => calendarDay(at) + " " + timeOf(at);

export function timerPlace(place: Place | undefined, chatChannel?: string) {
  if (!place) return undefined;
  if (place.channel === "feishu_group") return (chatChannel ?? "") + "群「" + place.name + "」";
  if (place.channel === "feishu_dm") return (chatChannel ?? "") + "私聊";
  return place.name;
}

export function runSentence(outcome: RunOutcome): string {
  const sentences: Record<RunOutcome, string> = {
    deciding: "正在判断如何处理。",
    executing: "正在执行这次定时任务。",
    queued: "这次运行正在排队。",
    waiting_confirmation: "正在等待确认。",
    waiting_grant: "正在等待授权。",
    delivered: "这次运行的回复已送达。",
    answered: "这次运行已生成答复。",
    delivery_unconfirmed: "这次回复的送达状态仍待确认。",
    partial: "这次运行只完成了部分工作。",
    paused: "这次运行已暂停。",
    expired: "等待已过期。",
    unknown: "这次运行的结果尚未确认。",
    no_reply: "这次运行没有留下回复。",
    execution_error: "这次运行执行出错。",
    send_failed: "这次运行发送回复失败。",
    incomplete: "这次运行没有完成。",
    ineligible: "按规则未交办工作。",
    no_change: "这次检查没有发现变化。",
    nothing_to_report: "这次运行无需汇报。",
    stopped: "这次运行已停止。",
    merged: "这次运行已并入另一轮。",
    resumed: "这次运行已恢复。",
  };
  return sentences[outcome];
}

export function timerState(timer: TimerListItem) {
  if (timer.status === "stopped") return "已停止";
  if (timer.status === "paused") return "定时已暂停";
  if (timer.read.state === "partly_paused") return "部分仓库暂停检查";
  if (timer.read.state === "all_paused") return "仓库读取已暂停";
  return "运行中";
}

export function timerHeadline(timer: TimerDetail) {
  if (timer.status === "active" && timer.read.incomplete && timer.read.state === "all_paused") {
    return "可见仓库暂停检查";
  }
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

export function timerExplanation(timer: TimerDetail, place?: string) {
  if (timer.status !== "active" || timer.read.state === "normal") return undefined;
  const { state, repositories, incomplete } = timer.read;
  const timing =
    timer.schedule.repeatEverySeconds === 86400 ? "它仍设为每天运行。" : "定时仍按原计划启用。";
  const paused = repositories.filter((repo) => repo.state !== "normal");
  const normal = repositories.filter((repo) => repo.state === "normal");
  const sole = paused.length === 1 ? paused[0] : undefined;
  const since = sole?.firstPausedAt == null ? "" : "从 " + day(sole.firstPausedAt) + "起";
  const scope = sole
    ? sole.repo + " " + since + "暂停读取，无法检查这个仓库。"
    : (incomplete ? "当前列出的仓库" : "需要检查的仓库") + "均已暂停读取。";
  const next =
    sole?.next === "reply_to_prompt"
      ? "你在" + (place ?? "原会话") + "里回复确认后，便可恢复读取。"
      : "";
  if (state === "partly_paused") {
    const visible = normal.length === 1 ? normal[0].repo : normal.length + " 个仓库";
    return (
      timing +
      "目前仍可读取 " +
      visible +
      "。" +
      (sole ? scope : paused.length + " 个仓库已暂停读取。")
    );
  }
  return timing + scope + next;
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
export function repositoryExplanation(repo: TimerRepository, place?: string) {
  if (repo.state === "normal") return undefined;
  if (repo.next === "reply_to_prompt")
    return (
      "在" +
      (place ?? "原会话") +
      "里回复那条确认后恢复" +
      (repo.promptExpiresAt
        ? "，" + monthDay(repo.promptExpiresAt) + " " + timeOf(repo.promptExpiresAt) + " 前有效。"
        : "。")
    );
  const next =
    repo.next === "wait_for_delivery"
      ? "正在等待原会话收到确认请求。"
      : repo.next === "wait_for_other"
        ? "等待设定人处理。"
        : repo.next === "wait_for_access"
          ? "恢复仓库访问权限后再检查。"
          : "";
  return [repo.reason && reasons[repo.reason], next].filter(Boolean).join("");
}

export function timerSchedule(timer: TimerListItem, place?: string) {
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
  const tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  const dueDay =
    nextDueAt !== null && tomorrow.toDateString() === new Date(nextDueAt).toDateString()
      ? "明天"
      : nextDueAt !== null
        ? calendarDay(nextDueAt)
        : "";
  return [
    "定时",
    period === 86400 ? "每天" + (nextDueAt !== null ? " " + timeOf(nextDueAt) : "") : repeat,
    nextDueAt !== null && "下次 " + (period === 86400 ? dueDay : runDate(nextDueAt)),
    place,
  ]
    .filter(Boolean)
    .join(" · ");
}
