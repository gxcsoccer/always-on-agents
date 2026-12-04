import type { Env } from "../env";
import { findingsOf } from "../connectors/github-pr-review";
import { reviewStanding, type ReviewBinding } from "../connectors/github-review-access";
import { reviewExecutorName, type PublishedReview } from "../connectors/github-review-executor";
import { TERMINAL_TASK, type BrainStore } from "./store";
import type { Outbox } from "./outbox";

export type ReviewOutcome = PublishedReview | { state: "incomplete"; reason?: string } | { state: "restricted" } | { state: "expired" };

/** One fixed notice per run and repository, also consulted before an unpublished fallback starts. */
export const reviewRefusalKey = (run: string, repo: string) => "pr_review_refused:" + run + ":" + repo;

type ReviewItem = { repo: string; number: number; task?: string; reason?: string; question?: number; answeredBy?: number };
export const reviewBatchKey = (run: string) => "pr_review_batch:" + run;
export function reviewItems(store: BrainStore, run: string): ReviewItem[] {
  const raw = store.meta(reviewBatchKey(run));
  return raw ? JSON.parse(raw) : [];
}

/** Capture the original Feishu destination once. The draft is released when planning and all tasks finish. */
export function recordReviewItem(store: BrainStore, enqueue: Outbox["enqueue"], run: { id: string; session_id: string }, item: ReviewItem) {
  const key = reviewBatchKey(run.id);
  store.transaction(() => {
    const items = reviewItems(store, run.id);
    if (!items.length) {
      enqueue(key, run.session_id, run.id, "已处理");
      store.sql.exec("UPDATE outbox SET status='draft' WHERE idem=? AND status='pending' AND started=0", key);
    }
    const at = items.findIndex(other => other.repo === item.repo && other.number === item.number);
    if (at < 0) items.push(item);
    else if (!items[at]!.task) items[at] = item;
    store.setMeta(key, JSON.stringify(items));
  });
}

/** Only as long as the receipt is a draft can a run still queue its first authored response. */
export function reviewMessageRefusal(store: BrainStore, run: string, text: string): string | undefined {
  const batch = store.rows<{ status: string }>("SELECT status FROM outbox WHERE idem=?", reviewBatchKey(run))[0];
  if (!batch) return;
  if (batch.status !== "draft") return "Message not queued. The review receipt has already been released or settled. Finish the turn.";
  if (store.rows("SELECT 1 FROM outbox WHERE run_id=? AND authored=1 LIMIT 1", run).length)
    return "Message not queued. A reply was already queued for this review request. Finish the turn.";
  const items = reviewItems(store, run);
  if (items.some(item => item.task) && items.some(item => item.reason && text.includes(item.reason)))
    return "Message not queued. The combined receipt will include that refusal. Send only a brief start acknowledgement.";
}

export function releaseReviewReceipts(store: BrainStore) {
  const drafts = store.rows<{ idem: string; run_id: string }>(`SELECT o.idem, o.run_id FROM outbox o
    WHERE o.status='draft' AND o.idem GLOB 'pr_review_batch:*'
    AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.id=o.run_id AND r.status='running')`);
  for (const row of drafts) {
    const items = reviewItems(store, row.run_id);
    const waiting = items.some(item => {
      if (!item.task || store.meta("pr_review_receipt:" + item.task)) return false;
      const task = store.rows<{ status: string }>("SELECT status FROM tasks WHERE id=?", item.task)[0];
      return task && !TERMINAL_TASK.has(task.status);
    });
    if (waiting) continue;
    const replies = store.rows<{ status: string }>("SELECT status FROM outbox WHERE run_id=? AND authored=1", row.run_id);
    if (replies.some(reply => ["pending", "draft", "reconciling"].includes(reply.status))) continue;
    const answered = !items.some(item => item.task) && replies.some(reply => reply.status === "sent" || reply.status === "unverified");
    store.sql.exec("UPDATE outbox SET status=?, next_at=? WHERE idem=? AND status='draft'", answered ? "void" : "pending", Date.now(), row.idem);
  }
}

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
  if (!proof) return { state: "incomplete", reason: "沙箱没有提供该任务的审阅记录" };
  if (proof.task !== task) return { state: "incomplete", reason: "沙箱审阅记录属于另一个任务" };
  if (proof.base !== b.target.base.sha || proof.head !== b.target.head.sha) return { state: "incomplete", reason: "沙箱审阅记录的 base 或 head 与冻结的提交不符" };
  if (proof.text !== text) return { state: "incomplete", reason: "任务报告与沙箱保存的审阅内容不一致" };
  if (proof.restricted) return { state: "restricted" };
  const report = findingsOf(proof.text, b.target.head.sha);
  if (report.error) return { state: "incomplete", reason: report.error === "wrong_head" ? "审阅报告中的提交与冻结的 head 不符" : "审阅报告的 JSON 格式或字段无效" };
  const executor = env.GITHUB_GRANTS.getByName(reviewExecutorName(b));
  try {
    return await executor.postAppReview(b, task, report.findings);
  } catch {
    return executor.checkAppReview(b, task).catch(() => ({ state: "pending" as const }));
  }
}

export async function reviewReceiptText(env: Env, store: BrainStore, task: string): Promise<string> {
  if (task.startsWith("pr_review_batch:")) {
    const items = reviewItems(store, task.slice("pr_review_batch:".length));
    const lines = await Promise.all(items.map(item => item.task
      ? reviewReceiptText(env, store, item.task).catch(() => "已处理")
      : item.reason ?? "已处理"));
    return [...new Set(lines)].join("\n") || "已处理";
  }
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
    const followUp = b.target.state === "merged" ? "（已合并，这些意见供后续跟进）" : b.target.state === "closed" ? "（已关闭未合并，这些意见供后续跟进）" : "";
    return "已审阅 " + label + followUp + " 的提交 " + version + (result.receipt.partial ? "（部分覆盖）" : "") + "，" + result.receipt.inline.length + " 条行内意见已贴在 PR 上" + old + "。";
  }
  if (result.state === "expired") return "发表审阅的等待已到期。";
  if (result.state === "waiting_setup" && standing === "same") return label + " 已完成提交 " + version + " 的审阅，发表权限待开通。";
  if (result.state === "setup_ready" && standing === "same") return label + " 现在可以在 PR 上发表审阅了。";
  if (result.state === "write_unavailable") return label + " 未能取得这个仓库的 PR 写入凭证，这次审阅没有发表。";
  if (result.state === "restricted") return label + " 的审阅读取了无法核实可向该 PR 读者披露的资料，本次未发表。";
  if (result.state === "pending") return label + " 提交 " + version + " 的审阅发布状态待核实。";
  if (result.state === "moved" || standing === "moved") return label + " 的审阅基于提交 " + version + "。PR 已变化，本次未发表。";
  if (result.state === "incomplete") return label + " 提交 " + version + "：" + (result.reason ?? "旧任务记录没有保存审阅失败的原因") + "，本次未发表。";
  if (result.state === "conflict") return label + " 的任务已经绑定到另一份审阅记录，本次未发表。";
  return label + " 提交 " + version + "：" + (result.reason ?? "发表流程已拒绝这次请求，记录中没有更具体的原因") + "，本次未发表。";
}
