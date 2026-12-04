import type { Env } from "../env";
import { findingsOf } from "../connectors/github-pr-review";
import { reviewStanding, type ReviewBinding } from "../connectors/github-review-access";
import { reviewExecutorName, type PublishedReview } from "../connectors/github-review-executor";
import type { BrainStore } from "./store";

export type ReviewOutcome = PublishedReview | { state: "incomplete" | "restricted" | "expired" };

/** One fixed notice per run and repository, also consulted before an unpublished fallback starts. */
export const reviewRefusalKey = (run: string, repo: string) => "pr_review_refused:" + run + ":" + repo;

export function taskReview(store: BrainStore, task: string): ReviewBinding | undefined {
  const json = store.meta("pr_review:" + task);
  return json && JSON.parse(json);
}

/** A later instruction from the original requester cancels publication of the old findings, even after that turn finished. */
export function notSteered(store: BrainStore, task: string, binding: ReviewBinding): boolean {
  const since = Number(store.meta("pr_review_after:" + task));
  if (!Number.isSafeInteger(since) || since < 1) return false;
  return !store.rows(`SELECT 1 FROM inbox i JOIN tasks t ON t.id = ? AND t.session_key = i.session_key
    JOIN task_run r ON r.task_id = t.id WHERE i.id > ? AND i.source = 'feishu' AND i.kind = 'message'
    AND (json_extract(i.principal, '$.id') = ? OR i.run_id = r.run_id) LIMIT 1`, task, since, binding.who).length;
}

export async function postCheckedReview(env: Env, task: string, b: ReviewBinding, text: unknown): Promise<ReviewOutcome> {
  const proof = await env.TASKS.getByName(task).checkedReview();
  if (!proof || proof.task !== task || proof.base !== b.target.base.sha || proof.head !== b.target.head.sha || proof.text !== text) return { state: "incomplete" };
  if (proof.restricted) return { state: "restricted" };
  const findings = findingsOf(proof.text, b.target.head.sha);
  if (!findings) return { state: "incomplete" };
  const executor = env.GITHUB_GRANTS.getByName(reviewExecutorName(b));
  try {
    return await executor.postAppReview(b, task, findings);
  } catch {
    return executor.checkAppReview(b, task).catch(() => ({ state: "pending" as const }));
  }
}

export async function reviewReceiptText(env: Env, store: BrainStore, task: string): Promise<string> {
  const b = taskReview(store, task);
  const status = store.meta("pr_review_receipt:" + task);
  if (!b || !status) return "已处理";
  const standing = await reviewStanding(env, b).catch(() => "hidden" as const);
  if (standing === "hidden") return "已处理";
  const result: ReviewOutcome = JSON.parse(status);
  const label = b.target.repo + "#" + b.target.number;
  const version = b.target.head.sha.slice(0, 12);
  if (result.state === "posted") {
    const old = standing === "moved" ? "。PR 已变化，本次审阅只覆盖该提交" : "";
    return "已审阅 " + label + " 的提交 " + version + "，" + result.receipt.inline.length + " 条行内意见已贴在 PR 上" + old + "。";
  }
  if (result.state === "expired") return "发表审阅的等待已到期。";
  if (result.state === "waiting_setup" && standing === "same") return label + " 已完成提交 " + version + " 的审阅，发表权限待开通。";
  if (result.state === "setup_ready" && standing === "same") return label + " 现在可以在 PR 上发表审阅了。";
  if (result.state === "write_unavailable") return label + " 未能取得这个仓库的 PR 写入凭证，这次审阅没有发表。";
  if (result.state === "restricted") return label + " 的审阅读取了无法核实可向该 PR 读者披露的资料，本次未发表。";
  if (result.state === "pending") return label + " 提交 " + version + " 的审阅发布状态待核实。";
  if (result.state === "moved" || standing === "moved") return label + " 的审阅基于提交 " + version + "。PR 已变化，本次未发表。";
  return result.state === "incomplete" ? "未能核实对 " + label + " 提交 " + version + " 的审阅已完成，本次未发表。" : label + " 的审阅未能发表，请检查请求和 GitHub App 的 PR 写入权限。";
}
