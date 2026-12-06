import { restrictedSource } from "./github-review-source";
import { githubFetch } from "./github-call";
import { getWith, type Get } from "./github-reviewers";
import type { OperationRequest } from "./github-operation";
import type { OperationReceipt, WriteTicket } from "./github-approved-write";

export type ReviewRequest = Extract<OperationRequest["op"], { kind: "review" }>;
export type ReviewArgs = {
  kind: "review";
  verdict: ReviewRequest["verdict"];
  body: string;
  sha?: string;
};

type ReviewSource = {
  connector?: string; tool?: string; args?: string; identity?: string;
  condition?: string; generation?: number;
};

function visibleRead(repo: string, source: ReviewSource) {
  if (source.connector !== "github" || !source.args) return false;
  let args: Record<string, unknown>;
  try {
    args = JSON.parse(source.args);
  } catch {
    return false;
  }
  if (!args || typeof args.repo !== "string" || args.repo.toLowerCase() !== repo) return false;
  if (args.what === "api" && typeof args.path === "string")
    return restrictedSource(repo, args.path.split("?")[0]) === undefined;
  return (
    (args.what === "issue" && Number.isSafeInteger(args.number)) ||
    (args.what === "file" && typeof args.path === "string")
  );
}

function guardKey(source: ReviewSource) {
  if (source.connector !== "github" || typeof source.condition !== "string" || !source.condition ||
      typeof source.generation !== "number" || !Number.isSafeInteger(source.generation) || source.generation < 0) return undefined;
  return JSON.stringify([source.condition, source.generation]);
}

/** A guard can accompany an identified read. An unmatched guard, including discovery, can protect other content. */
export function visibleReviewSources(repo: string, sources: ReviewSource[]): boolean[] {
  const reads = sources.map(source => visibleRead(repo, source));
  const verified = new Set<string>();
  for (const [index, source] of sources.entries()) {
    const key = guardKey(source);
    if (reads[index] && source.tool && source.identity && key) verified.add(key);
  }
  return sources.map((source, index) => {
    if (reads[index] || "args" in source || "tool" in source || "identity" in source) return reads[index];
    const key = guardKey(source);
    return key !== undefined && verified.has(key);
  });
}

export function reviewSourcesVisible(repo: string, sources: ReviewSource[]): boolean {
  return visibleReviewSources(repo, sources).every(Boolean);
}

function matches(value: unknown, r: OperationRequest, op: ReviewRequest, ticket: WriteTicket) {
  const row = value as {
    id?: number;
    submitted_at?: string;
    state?: string;
    body?: string | null;
    user?: { id?: number };
    commit_id?: string;
    pull_request_url?: string;
  };
  if (
    !row ||
    typeof row.id !== "number" ||
    !Number.isSafeInteger(row.id) ||
    row.id <= 0 ||
    row.user?.id !== ticket.account ||
    row.commit_id !== op.head ||
    row.state !== (op.verdict === "APPROVE" ? "APPROVED" : "CHANGES_REQUESTED") ||
    (row.body ?? "") !== op.body ||
    row.pull_request_url?.toLowerCase() !==
      "https://api.github.com/repos/" + r.repo + "/pulls/" + r.number
  )
    return false;
  const at = Date.parse(String(row.submitted_at));
  return (
    Number.isFinite(at) && at >= Math.floor(ticket.started / 1000) * 1000 && at <= ticket.until
  );
}
export async function reviewReadback(
  get: Get,
  r: OperationRequest,
  op: ReviewRequest,
  t: WriteTicket,
): Promise<OperationReceipt> {
  const unknown: OperationReceipt = {
    state: "unknown",
    why: "no single matching personal review could be attributed",
  };
  if (t.credential !== "personal" || !r.personal || t.account !== r.personal.account)
    return unknown;
  const repo = await get("/repos/" + r.repo),
    pr = await get("/repos/" + r.repo + "/pulls/" + r.number);
  if (
    repo === "unreachable" ||
    repo.status !== 200 ||
    (repo.body as any)?.id !== r.repoId ||
    (repo.body as any)?.full_name?.toLowerCase() !== r.repo ||
    pr === "unreachable" ||
    pr.status !== 200 ||
    (pr.body as any)?.id !== op.id ||
    (pr.body as any)?.base?.repo?.id !== r.repoId
  )
    return unknown;
  const matchesById = new Set<number>();
  for (let page = 1; page <= 10; page++) {
    const result = await get(
      "/repos/" + r.repo + "/pulls/" + r.number + "/reviews?per_page=100&page=" + page,
    );
    if (result === "unreachable" || result.status !== 200 || !Array.isArray(result.body))
      return unknown;
    for (const row of result.body) if (matches(row, r, op, t)) matchesById.add(row.id);
    if (!result.link?.includes('rel="next"'))
      return matchesById.size === 1
        ? {
            state: "done",
            why: "one personal review matches the exact head, verdict, text and send window",
            reviewId: [...matchesById][0],
          }
        : unknown;
    if (page === 10) return unknown;
  }
  return unknown;
}
export async function sendPersonalReview(
  token: string,
  r: OperationRequest,
  op: ReviewRequest,
  t: WriteTicket,
  accepted?: () => void,
): Promise<OperationReceipt> {
  if (t.credential !== "personal" || r.installation || t.account !== r.personal?.account)
    return { state: "refused", why: "only the approved human reviewer can cast this vote" };
  try {
    const response = await githubFetch(
      "https://api.github.com/repos/" + r.repo + "/pulls/" + r.number + "/reviews",
      {
        method: "POST",
        headers: {
          authorization: "Bearer " + token,
          accept: "application/vnd.github+json",
          "content-type": "application/json",
          "user-agent": "always-on-agent",
        },
        body: JSON.stringify({ event: op.verdict, body: op.body, commit_id: op.head }),
        redirect: "error",
        signal: AbortSignal.timeout(15000),
      },
      { entry: "grant", credential: "personal" },
    );
    const result = await response.json().catch(() => null);
    if ((response.status === 200 || response.status === 201) && matches(result, r, op, t)) {
      accepted?.();
      return {
        state: "done",
        why: "GitHub confirmed the personal review on the approved commit",
        reviewId: (result as { id: number }).id,
      };
    }
    if ([400, 401, 403, 404, 405, 409, 410, 422, 429].includes(response.status))
      return {
        state: "refused",
        status: response.status,
        why: "GitHub refused the personal review",
      };
  } catch {}
  return reviewReadback(getWith(token), r, op, t);
}
