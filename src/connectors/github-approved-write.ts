import { throttledWrite } from "./github-rate-limit";
import { signedReadback, signedStands, sendSigned, type SignedInput } from "./github-signed-commit";
import { reviewReadback, sendPersonalReview, type ReviewArgs } from "./github-personal-review";
import { isCommitId } from "../git-object-id";
import { githubFetch } from "./github-call";
import { getWith, type Get } from "./github-reviewers";
import type { GitHubOperation, OperationRequest } from "./github-operation";
import type { WriteDecision } from "./github-prewrite";

type Merge = Extract<GitHubOperation, { kind: "merge" }>;
export type RequestedWrite =
  | ReviewArgs
  | { kind: "close"; object: "issue" | "pull" }
  | { kind: "merge"; method: Merge["method"]; sha?: string };
export type OperationReceipt = {
  state: "done" | "reached" | "refused" | "unknown";
  why: string;
  oid?: string;
  reviewId?: number;
  needsNewApproval?: true;
  signature?: "verified" | "unverified" | "unknown";
  status?: number;
  throttleEnded?: true;
};
/** A definite pre-send stop or an explicit throttle can release this ticket. Ambiguous delivery uses readback. */
export type SendAttempt = OperationReceipt | (Omit<OperationReceipt, "state"> & {state: "not_sent"; retryAt?: number});
export interface WriteTicket {
  credential: "personal" | "installation";
  account: number;
  started: number;
  until: number;
  /** Absent on older tickets whose send status is unknown. */
  dispatchStarted?: boolean;
}
const record = (value: unknown): Record<string, any> | undefined =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, any>)
    : undefined;

/** The ordinary API can propose only the supported effect and arguments. The executor builds the wire request itself. */
export function approvedRoute(
  method: string,
  path: string,
  body: Record<string, unknown>,
): { number: number; asked: RequestedWrite } | undefined {
  const parts = /^\/repos\/[\w.-]+\/[\w.-]+\/(issues|pulls)\/([1-9]\d*)(\/merge|\/reviews)?$/i.exec(
    path,
  );
  if (!parts || !Number.isSafeInteger(Number(parts[2]))) return;
  const number = Number(parts[2]),
    keys = Object.keys(body);
  if (method === "POST" && parts[1].toLowerCase() === "pulls" && parts[3] === "/reviews") {
    const verdict = body.event,
      text = body.body ?? "";
    if (
      keys.some((key) => !["event", "body", "commit_id"].includes(key)) ||
      (verdict !== "APPROVE" && verdict !== "REQUEST_CHANGES") ||
      typeof text !== "string" ||
      text.length > 10000 ||
      (verdict === "REQUEST_CHANGES" && !text.trim()) ||
      (body.commit_id !== undefined && !isCommitId(body.commit_id))
    )
      return;
    return {
      number,
      asked: {
        kind: "review",
        verdict,
        body: text,
        ...(typeof body.commit_id === "string" ? { sha: body.commit_id } : {}),
      },
    };
  }
  if (method === "PATCH" && !parts[3] && keys.length === 1 && body.state === "closed")
    return {
      number,
      asked: { kind: "close", object: parts[1].toLowerCase() === "issues" ? "issue" : "pull" },
    };
  if (
    method !== "PUT" ||
    parts[1].toLowerCase() !== "pulls" ||
    parts[3] !== "/merge" ||
    keys.some((k) => k !== "merge_method" && k !== "sha")
  )
    return;
  const methodName = body.merge_method ?? "merge";
  if (
    !["merge", "squash", "rebase"].includes(String(methodName)) ||
    (body.sha !== undefined && !isCommitId(body.sha))
  )
    return;
  return {
    number,
    asked: {
      kind: "merge",
      method: methodName as Merge["method"],
      ...(typeof body.sha === "string" ? { sha: body.sha } : {}),
    },
  };
}

async function objectAt(get: Get, path: string) {
  const result = await get(path);
  return result !== "unreachable" && result.status === 200 ? record(result.body) : undefined;
}

export async function freezeWrite(
  get: Get,
  repo: string,
  repoId: number,
  number: number,
  asked: RequestedWrite,
  reviewer?: number,
  phase: "proposal" | "claim" | "before_authorisation" = "proposal",
): Promise<WriteDecision<GitHubOperation, string> & { title?: string }> {
  const base = "/repos/" + repo;
  const repository = await objectAt(get, base);
  if (repository?.id !== repoId || repository.full_name?.toLowerCase() !== repo)
    return { not: "repository identity changed" };
  // GitHub's issue endpoint can return a pull request. Normalize it to its real kind and lock identity.
  let object = asked.kind === "close" ? asked.object : "pull";
  let item = await objectAt(
    get,
    base + "/" + (object === "issue" ? "issues" : "pulls") + "/" + number,
  );
  if (object === "issue" && item?.pull_request) {
    object = "pull";
    item = await objectAt(get, base + "/pulls/" + number);
  }
  // GitHub can return null while it computes mergeability after a push or base change.
  if (asked.kind === "merge") {
    for (let retry = 0; retry < 3 && item?.mergeable === null; retry++) {
      await new Promise<void>((resolve) => setTimeout(resolve, 1_000));
      item = await objectAt(get, base + "/pulls/" + number);
    }
  }
  if (
    !item ||
    item.number !== number ||
    !Number.isSafeInteger(item.id) ||
    item.id <= 0 ||
    item.state !== "open"
  )
    return { not: "the original target is unavailable or no longer open" };
  if (object === "pull" && item.base?.repo?.id !== repoId)
    return { not: "pull request belongs to another repository" };
  const title =
    typeof item.title === "string"
      ? item.title.replace(/\s+/g, " ").trim().slice(0, 200) || undefined
      : undefined;
  if (asked.kind === "review") {
    if (
      (phase !== "before_authorisation" && (!Number.isSafeInteger(reviewer) || !reviewer)) ||
      !Number.isSafeInteger(item.user?.id) ||
      item.user.id === reviewer ||
      !isCommitId(item.head?.sha) ||
      (asked.sha && asked.sha !== item.head.sha) ||
      item.merged !== false
    )
      return { not: "the personal reviewer or PR head is ineligible" };
    return {
      ok: {
        kind: "review",
        id: item.id,
        head: item.head.sha,
        verdict: asked.verdict,
        body: asked.body,
      },
      ...(title ? { title } : {}),
    };
  }
  if (asked.kind === "close")
    return { ok: { kind: "close", object, id: item.id, state: "open" }, ...(title ? { title } : {}) };
  if (
    item.draft !== false ||
    item.merged !== false ||
    (item.mergeable !== true && !(phase === "claim" && item.mergeable === null)) ||
    !isCommitId(item.head?.sha) ||
    !isCommitId(item.base?.sha) ||
    !item.head?.ref ||
    !item.base?.ref ||
    !Number.isSafeInteger(item.head?.repo?.id) ||
    (asked.sha && item.head.sha !== asked.sha)
  )
    return { not: "head, base or merge eligibility could not be confirmed" };
  const enabled =
    asked.method === "squash"
      ? repository.allow_squash_merge
      : asked.method === "rebase"
        ? repository.allow_rebase_merge
        : repository.allow_merge_commit;
  if (enabled === false) return { not: "the requested merge method is disabled" };
  return {
    ok: {
      kind: "merge",
      id: item.id,
      head: item.head.sha,
      headRef: item.head.ref,
      base: item.base.sha,
      baseRef: item.base.ref,
      method: asked.method,
      headRepo: item.head.repo.id,
    },
    ...(title ? { title } : {}),
  };
}

export async function targetStands(
  get: Get,
  r: OperationRequest,
  input?: SignedInput,
): Promise<boolean> {
  const op = r.op;
  if (op.kind === "signed") return signedStands(get, r, input);
  if (op.kind === "review") {
    if (!r.personal || r.installation) return false;
    const live = await freezeWrite(
      get,
      r.repo,
      r.repoId,
      r.number,
      { kind: "review", verdict: op.verdict, body: op.body, sha: op.head },
      r.personal.account,
    );
    return "ok" in live && JSON.stringify(live.ok) === JSON.stringify(op);
  }
  if (op.kind !== "close" && op.kind !== "merge") return false;
  const latest = await freezeWrite(
    get,
    r.repo,
    r.repoId,
    r.number,
    op.kind === "close"
      ? { kind: "close", object: op.object }
      : { kind: "merge", method: op.method, sha: op.head },
    undefined,
    "claim",
  );
  return "ok" in latest && JSON.stringify(latest.ok) === JSON.stringify(op);
}

export async function operationReadback(
  get: Get,
  r: OperationRequest,
  t: WriteTicket,
): Promise<OperationReceipt> {
  const op = r.op,
    merge = op.kind === "merge";
  if (op.kind === "signed") return signedReadback(get, r, t);
  if (op.kind === "review") return reviewReadback(get, r, op, t);
  if (!merge && op.kind !== "close") return { state: "unknown", why: "unsupported receipt" };
  const base = "/repos/" + r.repo,
    isPull = merge || op.object === "pull";
  const repo = await objectAt(get, base);
  if (repo?.id !== r.repoId || repo.full_name?.toLowerCase() !== r.repo)
    return { state: "unknown", why: "cannot verify original repository" };
  const item = await objectAt(get, base + "/" + (isPull ? "pulls" : "issues") + "/" + r.number);
  if (
    item?.id !== op.id ||
    item.number !== r.number ||
    item.state !== "closed" ||
    (merge && item.merged !== true)
  )
    return { state: "unknown", why: "GitHub has not confirmed the requested state" };
  const reached: OperationReceipt = {
    state: "reached",
    why: "the state was reached but the actor or send window cannot be attributed",
  };
  const event = merge ? "merged" : "closed";
  const matches: Record<string, any>[] = [];
  for (let page = 1; page <= 10; page++) {
    const response = await get(
      base + "/issues/" + r.number + "/timeline?per_page=100&page=" + page,
    );
    if (response === "unreachable" || response.status !== 200 || !Array.isArray(response.body))
      return reached;
    for (const row of response.body) {
      if (row?.event !== event && row?.event !== "reopened") continue;
      const when = Date.parse(row.created_at);
      if (!Number.isFinite(when)) return reached;
      if (when >= Math.floor(t.started / 1000) * 1000 && when <= t.until) matches.push(row);
    }
    if (!response.link?.includes('rel="next"')) break;
    if (page === 10) return reached;
  }
  if (matches.length !== 1 || matches[0].event !== event || matches[0].actor?.id !== t.account)
    return reached;
  if (merge) {
    const at = Date.parse(item.merged_at);
    if (
      !Number.isFinite(at) ||
      at < Math.floor(t.started / 1000) * 1000 ||
      at > t.until ||
      item.merged_by?.id !== t.account ||
      !isCommitId(item.merge_commit_sha) ||
      matches[0].commit_id !== item.merge_commit_sha
    )
      return reached;
  }
  return {
    state: "done",
    why: merge
      ? "the merge event and commit match this send window; a merge cannot be undone"
      : "the close event matches this send window",
    ...(merge ? { oid: item.merge_commit_sha } : {}),
  };
}

/** Exactly one outbound mutation. HTTP uncertainty is resolved only with reads. */
export async function sendApprovedWrite(
  token: string,
  r: OperationRequest,
  t: WriteTicket,
  input?: SignedInput,
  stillLive?: () => Promise<boolean>,
  accepted?: () => void,
): Promise<SendAttempt> {
  const op = r.op;
  if (op.kind === "signed")
    return input
      ? sendSigned(token, r, t, input, stillLive, accepted)
      : { state: "not_sent", why: "approved signed input is no longer available" };
  if (op.kind === "review") return sendPersonalReview(token, r, op, t, accepted);
  if (op.kind !== "close" && op.kind !== "merge")
    return { state: "refused", why: "unsupported operation" };
  const merge = op.kind === "merge";
  const route =
    "/repos/" +
    r.repo +
    (merge || op.object === "pull" ? "/pulls/" : "/issues/") +
    r.number +
    (merge ? "/merge" : "");
  const body = merge ? { sha: op.head, merge_method: op.method } : { state: "closed" };
  try {
    const response = await githubFetch(
      "https://api.github.com" + route,
      {
        method: merge ? "PUT" : "PATCH",
        body: JSON.stringify(body),
        headers: {
          authorization: "Bearer " + token,
          accept: "application/vnd.github+json",
          "content-type": "application/json",
          "user-agent": "always-on-agent",
        },
        redirect: "manual",
        signal: AbortSignal.timeout(15000),
      },
      { entry: "grant", credential: t.credential },
    );
    const result = record(await response.json().catch(() => null));
    if (response.status === 200 && merge && result?.merged === true && isCommitId(result.sha)) {
      accepted?.();
      return {
        state: "done",
        why: "GitHub confirmed the merge; it cannot be undone",
        oid: result.sha,
      };
    }
    if (
      response.status === 200 &&
      !merge &&
      result?.id === op.id &&
      result.number === r.number &&
      result.state === "closed"
    ) {
      accepted?.();
      const receipt = await operationReadback(getWith(token), r, t);
      return receipt.state === "done"
        ? receipt
        : { state: "reached", why: "GitHub reports closed; attribution could not be verified" };
    }
    const throttle = throttledWrite(response, result);
    if (throttle) return throttle;
    if ([400, 401, 403, 404, 405, 409, 410, 422].includes(response.status))
      return {
        state: "refused",
        status: response.status,
        why: "GitHub refused the approved operation",
      };
  } catch {}
  return operationReadback(getWith(token), r, t);
}
