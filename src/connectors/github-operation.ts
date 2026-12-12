import type { Env } from "../env";
import { parseScope, type Target } from "../events";
import { registry } from "../registry";
import { isCommitId } from "../git-object-id";
import {
  interpretReply,
  liveWriter,
  pristine,
  commentIntegrity,
  pullComments,
  questionPlace,
  type CiComment,
} from "./github-ci-approval";

export type GitHubOperation =
  | { kind: "close"; object: "issue" | "pull"; id: number; state: "open" }
  | {
      kind: "merge";
      id: number;
      head: string;
      headRef: string;
      headRepo: number;
      base: string;
      baseRef: string;
      method: "merge" | "squash" | "rebase";
    }
  | {
      kind: "review";
      id: number;
      head: string;
      verdict: "APPROVE" | "REQUEST_CHANGES";
      body: string;
    }
  | {
      kind: "signed";
      ref: string;
      head: string;
      title: string;
      message: string;
      files: { path: string; action: "add" | "modify" | "delete"; digest: string | null }[];
    };

export interface PersonalRoute {
  grant: string;
  generation: number;
  account: number;
  login?: string;
  mark: string;
}
export interface OperationRequest {
  id: string;
  repo: string;
  repoId: number;
  number: number;
  title?: string;
  op: GitHubOperation;
  place?: { private: boolean; link?:string; reader?:PersonalRoute };
  origin: {
    run?: string;
    turnId?: string;
    brain: string;
    session: string;
    person: string;
    app: string;
    org: string;
    target: Target;
    basis: string[];
    call: string;
    task?: string;
  };
  personal?: PersonalRoute;
  installation?: string;
}
/** A first-authorisation wait holds only the original proposal. It confers no right to execute it. */
export interface OperationAuth {
  id: string;
  repo: string;
  repoId: number;
  number: number;
  origin: OperationRequest["origin"];
  place: { private: boolean; link?: string };
  target?: GitHubOperation;
  asked: import("./github-approved-write").RequestedWrite | { kind: "signed" };
}
export type OperationDecision =
  | { via: "feishu"; account: number; event: string }
  | { via: "github"; account: number; reply: CiComment };
export const REASK = "还没收到你的决定，请再点一次或直接回复同意/拒绝";
export const DAY = 24 * 60 * 60_000;
export const REASK_AFTER = 5 * 60_000;
const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;
export const validGithubLogin = (value: unknown): value is string =>
  typeof value === "string" && GITHUB_LOGIN.test(value);

export function operationQuestion(r: OperationRequest, channel: "feishu" | "github") {
  const op = r.op;
  if (channel === "feishu") {
    const place =
      r.repo + (r.number > 0 ? " #" + r.number : "") + (r.title?.trim() ? " · " + r.title.trim() : "");
    const what =
      op.kind === "close"
        ? "操作：关闭 " + (op.object === "issue" ? "Issue" : "PR")
        : op.kind === "merge"
          ? "操作：合并 PR（" +
            { merge: "Merge", squash: "Squash", rebase: "Rebase" }[op.method] +
            "）\n分支：" +
            op.headRef +
            " (" +
            op.head.slice(0, 7) +
            ") → " +
            op.baseRef +
            " (" +
            op.base.slice(0, 7) +
            ")"
          : op.kind === "review"
            ? "操作：提交代码评审 · " +
              (op.verdict === "APPROVE" ? "批准（Approve）" : "请求修改（Request changes）") +
              "（" +
              op.head.slice(0, 7) +
              "）" +
              (op.body.trim() ? "\n评审意见：" + op.body : "")
            : "操作：签名提交到分支 " +
              op.ref.replace(/^refs\/heads\//, "") +
              "（基于 " +
              op.head.slice(0, 7) +
              "）\n提交说明：" +
              op.title +
              (op.message.trim() ? "\n" + op.message : "") +
              "\n变更文件：\n" +
              op.files
                .map(
                  (f) =>
                    "- " +
                    { add: "新增", modify: "修改", delete: "删除" }[f.action] +
                    " " +
                    f.path,
                )
                .join("\n");
    const login = validGithubLogin(r.personal?.login) ? r.personal.login : undefined;
    const actor = login ? "@" + login : "你的 GitHub 个人账号";
    return [place, what, "执行账号：" + actor, "确认执行这次操作吗？"].join("\n");
  }
  const place = r.repo + (r.number > 0 ? " #" + r.number : "");
  const what =
    op.kind === "close"
      ? "关闭 " + (op.object === "issue" ? "issue" : "PR") + " · ID " + op.id + " · open → closed"
      : op.kind === "merge"
        ? "合并 PR · " +
          op.method +
          "\n" +
          "repo ID " + op.headRepo + " / " + op.headRef +
          " @ " +
          op.head +
          " → " +
          op.baseRef +
          " @ " +
          op.base
        : op.kind === "review"
          ? "提交个人评审 · " + op.verdict + "\nHead " + op.head + "\n" + op.body
          : "签名提交 · " +
            op.ref +
            " @ " +
            op.head +
            "\n" +
            op.title +
            "\n" +
            op.message +
            "\n" +
            op.files
              .map(
                (f) =>
                  f.action + " " + JSON.stringify(f.path) + (f.digest ? " sha256:" + f.digest : ""),
              )
              .join("\n");
  return [place, what, "执行身份：仓库 GitHub App", "是否同意这一次操作？", "请求 " + r.id].join("\n");
}

export function validOperation(r: OperationRequest) {
  const pos = (v: number) => Number.isSafeInteger(v) && v > 0;
  if (
    !/^gh-op:[a-f0-9]{64}$/.test(r.id) ||
    !/^[\w.-]+\/[\w.-]+$/.test(r.repo) ||
    r.repo !== r.repo.toLowerCase() ||
    !pos(r.repoId) ||
    (r.title !== undefined && (typeof r.title !== "string" || r.title.length > 300))
  )
    return false;
  if (
    !r.origin.basis.length ||
    r.origin.basis.length > 50 ||
    !r.origin.basis.every((s) => /^feishu:message:[\w-]{1,100}$/.test(s))
  )
    return false;
  if ((!r.personal && !r.installation) || (r.installation && !/^[1-9]\d*$/.test(r.installation)))
    return false;
  if (
    r.personal &&
    !(
      pos(r.personal.account) &&
      Number.isSafeInteger(r.personal.generation) &&
      r.personal.generation >= 0 &&
      /^[a-f0-9]{64}$/.test(r.personal.grant) &&
      (r.personal.login === undefined || validGithubLogin(r.personal.login)) &&
      r.personal.mark
    )
  )
    return false;
  const op = r.op;
  if (op.kind === "signed") {
    return (
      (pos(r.number) || (r.number === 0 && !r.installation)) &&
      isCommitId(op.head) &&
      op.ref.startsWith("refs/heads/") &&
      op.files.length > 0 &&
      new Set(op.files.map((f) => f.path)).size === op.files.length &&
      op.files.every((f) =>
        f.action === "delete" ? f.digest === null : /^[a-f0-9]{64}$/.test(f.digest ?? ""),
      )
    );
  }
  if (!pos(r.number) || !pos(op.id)) return false;
  if (op.kind === "review")
    return (
      !r.installation &&
      !!r.personal &&
      isCommitId(op.head) &&
      typeof op.body==="string" && op.body.length<=10000 && (op.verdict==="APPROVE" || op.verdict==="REQUEST_CHANGES" && !!op.body.trim())
    );
  if (op.kind === "close") return op.state === "open" && ["issue", "pull"].includes(op.object);
  return (
    op.kind === "merge" &&
    isCommitId(op.head) &&
    isCommitId(op.base) &&
    Number.isSafeInteger(op.headRepo) && op.headRepo > 0 &&
    !!op.headRef &&
    !!op.baseRef &&
    ["merge", "rebase", "squash"].includes(op.method)
  );
}

/** Missing deliveries can veto. Only a signed creation whose original body is still on GitHub can approve. */
export async function verifyOperationDiscussion(
  env: Env,
  token: string,
  r: OperationRequest,
  question: CiComment,
  signed: CiComment[],
) {
  if (
    !r.installation ||
    !question.bot ||
    question.appId !== env.GITHUB_APP_ID ||
    question.body !== operationQuestion(r, "github") ||
    question.url.toLowerCase() !== questionPlace(r)
  )
    return { state: "invalid" } as const;
  const integrity = await commentIntegrity(token, r, question);
  if (integrity === null) return {state: "unknown"} as const;
  if (!integrity) return {state: "invalid"} as const;
  const comments = await pullComments(token, r);
  const index = comments?.findIndex((c) => c.id === question.id) ?? -1;
  if (!comments || index < 0) return { state: "unknown" } as const;
  const context = comments.slice(0, index).map((c) => c.body);
  const approvals = new Map<number, CiComment[]>();
  for (const reply of comments.slice(index + 1)) {
    if (!reply.bot) {
      const writer = await liveWriter(token, r.repo, reply.login, reply.account);
      if (writer === "unknown") return { state: "unknown" } as const;
      if (
        writer ||
        (await registry(env).resolveIdentity(
          parseScope(r.origin.brain).tenant,
          "github",
          String(reply.account),
        ))
      ) {
        const decision = await interpretReply(env, question.body, context, reply.body, "operation");
        if (decision === "unreadable") return { state: "unknown" } as const;
        if (decision === "veto" || decision === "stop") return { state: "veto" } as const;
        if (decision !== "approve") approvals.delete(reply.account);
        if (
          writer &&
          decision === "approve" &&
          signed.some(
            (s) =>
              s.id === reply.id &&
              s.node === reply.node &&
              s.account === reply.account &&
              s.body === reply.body,
          ) &&
          (await pristine(token, r, reply))
        )
          approvals.set(reply.account, [...(approvals.get(reply.account) ?? []), reply]);
      }
    }
    context.push(reply.body);
  }
  for (const [account, replies] of approvals) {
    const writer = await liveWriter(token, r.repo, replies[0].login, account);
    if (writer === "unknown") return { state: "unknown" } as const;
    if (!writer) approvals.delete(account);
  }
  return { state: "clear", approvals: [...approvals.values()].flat() } as const;
}
