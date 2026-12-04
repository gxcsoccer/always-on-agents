import type { Env } from "../env";
import { githubTokenFor } from "./github-app";
import { guidanceEnabled } from "./github-capabilities";
import { registry } from "../registry";
import { headersFor } from "./github-grant";
import { reviewEnabled, reviewStanding, type ReviewBinding } from "./github-review-access";
import { createdReview, findingsOf, ownInline, pullPath, reviewPages, reviewPost, verifyReview, type Findings, type ReviewApi, type ReviewPost, type ReviewReceipt } from "./github-pr-review";

export type PublishedReview = { state: "posted"; receipt: ReviewReceipt } | { state: "retryable" | "waiting_setup" | "setup_ready" | "pending" | "moved" | "refused" | "write_unavailable" | "conflict"; reason?: string };

/** Interpret the verified report against the frozen GitHub target and reconcile an uncertain write. */
export async function publishReviewReport(env: Env, b: ReviewBinding, task: string, text: string): Promise<PublishedReview | { state: "incomplete"; reason: string }> {
  const report = findingsOf(text, b.target.head.sha);
  if (report.error) return { state: "incomplete", reason: report.error === "wrong_head" ? "审阅报告中的提交与冻结的 head 不符" : "审阅报告的 JSON 格式或字段无效" };
  const executor = env.GITHUB_GRANTS.getByName(reviewExecutorName(b));
  try {
    return await executor.postAppReview(b, task, report.findings);
  } catch {
    return executor.checkAppReview(b, task).catch(() => ({ state: "pending" as const }));
  }
}

/** Compare the registered adapter's current evidence to the immutable GitHub publication.
 * The connector alone interprets the report format and owns all GitHub readback. */
export async function readPublishedReport(env: Env, binding: ReviewBinding, task: string, receipt: ReviewReceipt, text: string) {
  const expected = findingsOf(text, binding.target.head.sha);
  if (!expected.findings) return;
  const saved = await env.GITHUB_GRANTS.getByName(reviewExecutorName(binding)).readPublishedReview(binding, task, receipt);
  if (saved && JSON.stringify(saved) === JSON.stringify(expected.findings)) return saved;
}

type RecordOfReview = { binding: ReviewBinding; findings: Findings; nonce: string; phase: "planned" | "sending" | "refused" | "write_unavailable" | "moved"; login: string; setupVersion?:string; reason?: string; post?: ReviewPost; receipt?: ReviewReceipt; responseId?: number; undo?: Record<number, "sending" | "removed"> };
export const reviewExecutorName = (b: ReviewBinding) => ["pr-review", b.target.tenant, b.target.installation, b.target.repoId].join(":");
export type InstallationClaim = (input: { grant: string; brain: string; call: string; check: () => Promise<boolean>; claim: (txn: DurableObjectTransaction, at: number) => Promise<boolean> }, send: () => Promise<Response>) => Promise<{ sent: Response } | { not: string }>;

async function apiFor(env: Env, b: ReviewBinding, write: boolean): Promise<ReviewApi | undefined> {
  const t = b.target;
  const got = await githubTokenFor(env, t.tenant, t.repo, write ? "review" : "pulls", t.installation, t.repoId);
  if (!got || got.installation !== t.installation) return;
  return (path, init) => fetch("https://api.github.com" + path, { ...init, redirect: "manual", headers: { ...headersFor(got.token), ...(init?.body ? { "content-type": "application/json" } : {}) }, signal: AbortSignal.timeout(15_000) });
}

/** A lost response, process restart or concurrent caller can reconcile a claimed operation, never send it a second time. */
export async function publishReview(env: Env, storage: DurableObjectStorage, b: ReviewBinding, task: string, findings: Findings, claim: InstallationClaim, resuming = false): Promise<PublishedReview> {
  const key = "review:" + task;
  const login = env.GITHUB_BOT_HANDLE && /^[a-zA-Z0-9-]+$/.test(env.GITHUB_BOT_HANDLE) ? env.GITHUB_BOT_HANDLE.toLowerCase() + "[bot]" : undefined;
  if (!login) return { state: "refused", reason: "没有配置有效的 GitHub App 发表身份" };
  if (findings.commit !== b.target.head.sha) return { state: "refused", reason: "待发表的报告与冻结的 head 不符" };
  const record = await storage.transaction(async (txn) => {
    const saved = await txn.get<RecordOfReview>(key);
    if (saved) return saved;
    if (!reviewEnabled(env)) return;
    const fresh: RecordOfReview = { binding: b, findings, nonce: crypto.randomUUID(), phase: "planned", login };
    await txn.put(key, fresh);
    return fresh;
  });
  if (!record) return { state: "refused", reason: "GitHub 审阅发表功能已关闭" };
  if (JSON.stringify(record.binding) !== JSON.stringify(b) || JSON.stringify(record.findings) !== JSON.stringify(findings) || record.login !== login) return { state: "conflict" };
  if (record.receipt) return { state: "posted", receipt: record.receipt };
  if (record.phase !== "planned" && record.phase !== "sending") return { state: record.phase, reason: record.reason };
  const save = async (change: Partial<RecordOfReview>) => storage.transaction(async (txn) => {
    const current = await txn.get<RecordOfReview>(key);
    if (current) await txn.put(key, { ...current, ...change });
  });
  const stopPlanned = (phase: "moved" | "refused" | "write_unavailable", reason?: string) => storage.transaction(async (txn): Promise<PublishedReview> => {
    const current = await txn.get<RecordOfReview>(key);
    if (current?.receipt) return { state: "posted", receipt: current.receipt };
    if (current?.phase === "sending") return { state: "pending" };
    if (current && current.phase !== "planned") return { state: current.phase, reason: current.reason };
    if (current) await txn.put(key, { ...current, phase, reason });
    return { state: phase, reason };
  });
  const read = await apiFor(env, b, false);
  if (!read) return stopPlanned("refused", "未能取得读取该 PR 的安装凭证");
  let post = record.post;
  let id = record.responseId;
  if (record.phase === "planned") {
    if (!reviewEnabled(env)) return stopPlanned("refused", "GitHub 审阅发表功能已关闭");
    const standing = await reviewStanding(env, b);
    if (standing !== "same") return stopPlanned(standing === "moved" ? "moved" : "refused", "发表前无法验证请求人仍能查看此 PR");
    if (record.setupVersion && !guidanceEnabled(env)) return stopPlanned("refused", "原先等待的 GitHub App 权限配置流程已关闭");
    // A repeated worker report cannot claim a delayed publication before the Brain records the wait.
    if (record.setupVersion && !resuming) return { state: "waiting_setup" };
    let setupVersion = record.setupVersion;
    if (guidanceEnabled(env)) {
      const { tenant, repo, repoId, installation } = b.target;
      const version = await registry(env).githubSetupVersion(tenant,installation);
      if (!version || (record.setupVersion && version !== record.setupVersion)) return stopPlanned("refused", "GitHub App 安装配置与原先记录的版本不符");
      setupVersion = version;
      const requester = resuming ? undefined : { scope: b.brain, person: b.who, app: b.app, org: b.org };
      const setup = await registry(env).githubSetupFor({tenant, repo, id:repoId, installation, version}, ["review"], requester);
      if (!setup.review) return stopPlanned("refused", "当前安装配置没有可用的审阅发表权限");
      if (setup.review.state !== "ready") {
        if (!record.setupVersion) await save({setupVersion:version});
        return {state:"waiting_setup"};
      }
    }
    const files = findings.comments.length ? await reviewPages(read, pullPath(b.target) + "/files") : { rows: [], complete: true };
    post = reviewPost(findings, files.rows, files.complete, record.nonce);
    const mapped = await reviewStanding(env, b);
    if (mapped !== "same") return stopPlanned(mapped === "moved" ? "moved" : "refused", "定位行内意见后无法验证请求人仍能查看此 PR");
    const write = await apiFor(env, b, true);
    if (!write) return stopPlanned("write_unavailable");
    let last: Awaited<ReturnType<typeof reviewStanding>> = "same";
    const result = await claim({
      grant: reviewExecutorName(b), brain: b.brain, call: "pr-review:" + task,
      check: async () => { last = await reviewStanding(env, b); return reviewEnabled(env) && last === "same" && (!setupVersion || setupVersion === await registry(env).githubSetupVersion(b.target.tenant,b.target.installation)); },
      claim: async (txn) => {
        const current = await txn.get<RecordOfReview>(key);
        if (current?.phase !== "planned" || !reviewEnabled(env)) return false;
        await txn.put(key, { ...current, phase: "sending", post });
        return true;
      },
    }, () => write(pullPath(b.target) + "/reviews", { method: "POST", body: JSON.stringify(post) }));
    if ("not" in result) {
      if (result.not === "not_yet" || result.not === "claimed") return reconcileAppReview(env, storage, b, task);
      return stopPlanned(String(last) === "moved" ? "moved" : "refused", "发表前的请求与权限校验未通过");
    }
    if (!result.sent.ok) {
      if ([400, 401, 403, 404, 422].includes(result.sent.status)) {
        const reason = `GitHub 拒绝发表这次审阅（HTTP ${result.sent.status}）`;
        await save({ phase: "refused", reason });
        return { state: "refused", reason };
      }
      return { state: "pending" };
    }
    const answer: any = await result.sent.json().catch(() => null);
    id = createdReview(answer, b.target, post, login);
    if (!id) return { state: "pending" };
    await save({ responseId: id });
  }
  if (!post) return { state: "pending" };
  const receipt = await verifyReview(read, b.target, post, login, id);
  if (!receipt) return { state: "pending" };
  if (record.findings.partialReason) receipt.partial = true;
  await save({ receipt });
  return { state: "posted", receipt };
}

/** Reuse only the exact verified findings captured before the first attempt. */
export async function resumeReview(env: Env, storage: DurableObjectStorage, b: ReviewBinding, task: string, claim: InstallationClaim) {
  const original = await storage.get<RecordOfReview>("review:" + task);
  if (!guidanceEnabled(env)) return { state: "refused" as const, reason: "原先等待的 GitHub App 权限配置流程已关闭" };
  if (!original || JSON.stringify(original.binding) !== JSON.stringify(b)) return { state: "refused" as const, reason: "没有与原请求匹配的审阅发表记录" };
  if (original.phase === "sending" || original.receipt) return reconcileAppReview(env, storage, b, task);
  if (!original.setupVersion) return { state: "refused" as const, reason: "没有保存等待发表时的 GitHub App 安装版本" };
  if (b.afterSetup !== "post") {
    const {tenant,repo,repoId,installation} = b.target;
    const standing = await reviewStanding(env,b);
    if (standing !== "same") return {state:standing === "moved" ? "moved" as const : "refused" as const, reason: "恢复发表前无法验证请求人仍能查看此 PR"};
    const setup = await registry(env).githubSetupFor({tenant,repo,id:repoId,installation,version:original.setupVersion},["review"]);
    if (!setup.review) return {state:"refused" as const, reason: "当前安装配置没有可用的审阅发表权限"};
    return {state:setup.review?.state === "ready" ? "setup_ready" as const : "waiting_setup" as const};
  }
  return publishReview(env, storage, b, task, original.findings, claim, true);
}

/** Reads only the immutable report that produced this verified publication. A changed or deleted
 * review/comment cannot supply a new quotation under the old receipt. Never return sandbox attachments. */
export async function publishedFindings(env: Env, storage: DurableObjectStorage, binding: ReviewBinding, task: string, receipt: ReviewReceipt) {
  if (await reviewStanding(env, binding) === "hidden") return;
  const op = await storage.get<RecordOfReview>("review:" + task);
  if (!op?.post || !op.receipt || JSON.stringify(op.binding) !== JSON.stringify(binding) ||
      JSON.stringify(op.receipt) !== JSON.stringify(receipt) || op.post.commit_id !== binding.target.head.sha) return;
  const api = await apiFor(env, binding, false);
  const now = api && await verifyReview(api, binding.target, op.post, op.login, receipt.review);
  if (!now || JSON.stringify(now.inline) !== JSON.stringify(receipt.inline) || await reviewStanding(env, binding) === "hidden") return;
  return op.findings;
}

/** Recovery uses the record actually claimed and can run with new publications disabled. */
export async function reconcileAppReview(env: Env, storage: DurableObjectStorage, b: ReviewBinding, task: string): Promise<PublishedReview> {
  const key = "review:" + task;
  const op = await storage.get<RecordOfReview>(key);
  if (!op || JSON.stringify(op.binding) !== JSON.stringify(b)) return { state: "refused", reason: "没有与原请求匹配的审阅发表记录" };
  if (op.receipt) return { state: "posted", receipt: op.receipt };
  if (op.phase !== "sending") return { state: op.phase === "planned" ? "retryable" : op.phase, reason: op.reason };
  if (!op.post) return { state: "refused", reason: "发表记录缺少可供 GitHub 对账的原始审阅内容" };
  const read = await apiFor(env, b, false);
  const receipt = read && await verifyReview(read, b.target, op.post, op.login, op.responseId);
  if (!receipt) return { state: "pending" };
  if (op.findings.partialReason) receipt.partial = true;
  await storage.transaction(async (txn) => {
    const fresh = await txn.get<RecordOfReview>(key);
    if (fresh) await txn.put(key, { ...fresh, receipt });
  });
  return { state: "posted", receipt };
}

export async function removeReviewComment(env: Env, storage: DurableObjectStorage, b: ReviewBinding, task: string, id: number, call: string, claim: InstallationClaim): Promise<"removed" | "gone" | "refused" | "pending"> {
  const key = "review:" + task;
  const op = await storage.get<RecordOfReview>(key);
  if (!op?.receipt || !op.post || JSON.stringify(op.binding) !== JSON.stringify(b)) return "refused";
  const at = op.receipt.inline.indexOf(id);
  if (at < 0) return "refused";
  if (op.undo?.[id] === "removed") return "removed";
  if (!reviewEnabled(env) || await reviewStanding(env, b) !== "same") return "refused";
  const read = await apiFor(env, b, false);
  const path = "/repos/" + b.target.repo + "/pulls/comments/" + id;
  if (!read) return "refused";
  const expected = op.post.comments[at]!;
  const review = op.receipt.review;
  const owner = async (): Promise<"ours" | "gone" | "refused"> => {
    const response = await read(path);
    if (response.status === 404) return "gone";
    const inline = response.ok ? await response.json() as { id?: number } : undefined;
    return inline?.id === id && ownInline(inline, b.target, review, op.login, expected) ? "ours" : "refused";
  };
  const found = await owner();
  if (found !== "ours") return found;
  if (op.undo?.[id] === "sending") return "pending";
  const write = await apiFor(env, b, true);
  if (!write) return "refused";
  const result = await claim({ grant: reviewExecutorName(b), brain: b.brain, call, check: async () => reviewEnabled(env) && await reviewStanding(env, b) === "same" && await owner() === "ours",
    claim: async (txn) => {
      const current = await txn.get<RecordOfReview>(key);
      if (!current?.receipt || current.undo?.[id]) return false;
      await txn.put(key, { ...current, undo: { ...current.undo, [id]: "sending" } });
      return true;
    },
  }, () => write(path, { method: "DELETE" })).catch(() => undefined);
  if (result && "not" in result) return result.not === "claimed" || result.not === "not_yet" ? "pending" : "refused";
  if (result?.sent.status !== 204) {
    const saved = await storage.get<RecordOfReview>(key);
    if (!saved?.undo?.[id]) return "refused";
    // Also covers GitHub taking the deletion and the response getting lost.
    return await owner().catch(() => undefined) === "gone" ? "gone" : "pending";
  }
  await storage.transaction(async (txn) => {
    const current = await txn.get<RecordOfReview>(key);
    if (current) await txn.put(key, { ...current, undo: { ...current.undo, [id]: "removed" } });
  });
  return "removed";
}
