/** A review requested from Feishu names its PR and both sides before any worker sees them. */
import { isCommitId } from "../git-object-id";
import { commentableLines, inert, literal } from "./github";

export type ReviewTarget = { state?: "open" | "merged" | "closed"; tenant: string; installation: string; repo: string; repoId: number; pullId: number; number: number; base: Revision; head: Revision };
type Revision = { repo: string; id: number; sha: string };
export type Finding = { path: string; line: number; side: "LEFT" | "RIGHT"; body: string };
export type Findings = { commit: string; summary: string; comments: Finding[]; partialReason?: string };
export type ReviewFile = { filename?: string; previous_filename?: string; status?: string; patch?: string };
export type ReviewPost = { body: string; commit_id: string; event: "COMMENT"; comments: Finding[] };
export type ReviewReceipt = { review: number; inline: number[]; partial?: true };
/** Shared hand-over fields for adapters that accept a frozen GitHub PR. */
export const githubReviewOptions = {
  review_pr: { type: ["integer", "null"], description: "When a person in Feishu explicitly asks for a review to be posted on a specific PR, give that PR number to freeze its commits and post one GitHub App COMMENT. A Feishu request such as review 下 asks to post a review. Resolve targets from their words, exact reply or the recent PRs they refer to. Hand over once per selected PR. For ambiguous targets ask which ones before starting. Use null for private feedback or other non-publishing work. Use only repository with it. The requester’s own message refs are redundant. Other people’s attachments, follow-up and publishing branches are incompatible. If posting is refused, explain why. Never silently retry with review_pr null." },
  repository: { type: ["string", "null"], description: "An https://github.com/... repository URL for the work, or null." },
} as const;

export const reviewNumber = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n > 0;

function revision(value: any): Revision | undefined {
  const repo = value?.repo;
  if (!isCommitId(value?.sha) || !reviewNumber(repo?.id) || typeof repo.full_name !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(repo.full_name) || repo.full_name.split("/").some((s: string) => s === "." || s === "..")) return;
  return { repo: repo.full_name.toLowerCase(), id: repo.id, sha: value.sha };
}

export function targetOf(tenant: string, installation: string, repo: string, id: number, number: number, body: any): ReviewTarget | undefined {
  const base = revision(body?.base);
  const head = revision(body?.head);
  const mergedAt = body?.merged_at;
  if (mergedAt != null && (typeof mergedAt !== "string" || !Number.isFinite(Date.parse(mergedAt)))) return;
  if (body?.merged !== undefined && typeof body.merged !== "boolean") return;
  if (body?.merged === false && mergedAt != null) return;
  const merged = body?.merged ?? (mergedAt === undefined ? undefined : mergedAt !== null);
  const state = body?.state === "open" && !merged ? "open"
    : body?.state === "closed" && merged !== undefined ? (merged ? "merged" : "closed") : undefined;
  if (!state || !reviewNumber(id) || !reviewNumber(number) || !reviewNumber(body?.id) || body.number !== number || base?.id !== id || base.repo !== repo.toLowerCase() || !head || head.sha.length !== base.sha.length) return;
  return { state, tenant, installation, repo: base.repo, repoId: id, pullId: body.id, number, base, head };
}

export function sameTarget(a: ReviewTarget, b: ReviewTarget | undefined): boolean {
  // Targets saved before PR state was recorded were always open.
  return !!b && (a.state ?? "open") === (b.state ?? "open") && a.tenant === b.tenant && a.installation === b.installation && a.repoId === b.repoId && a.repo === b.repo && a.pullId === b.pullId && a.number === b.number &&
    a.base.id === b.base.id && a.base.repo === b.base.repo && (a.state === "merged" || a.base.sha === b.base.sha) && a.head.id === b.head.id && a.head.repo === b.head.repo && a.head.sha === b.head.sha;
}

/** Coverage describes the frozen diff. The task, destination and commit still have to match. */
export function findingsOf(text: string, head: string): { findings: Findings; error?: never } | { error: "malformed" | "wrong_head"; findings?: never } {
  let body;
  try { body = JSON.parse(text); } catch { return { error: "malformed" }; }
  if (!isCommitId(body?.commit) || (body.complete !== undefined && typeof body.complete !== "boolean") || typeof body.summary !== "string" || !body.summary.trim() || body.summary.length > 4_000 || !Array.isArray(body.comments) || body.comments.length > 20) return { error: "malformed" };
  if (body.commit !== head) return { error: "wrong_head" };
  // Reports already in flight put their coverage reason in the summary.
  const reason = body.complete === false ? (body.coverage_reason ?? body.summary) : undefined;
  if (reason !== undefined && (typeof reason !== "string" || !reason.trim() || reason.length > 4_000)) return { error: "malformed" };
  const comments: Finding[] = [];
  for (const item of body.comments) {
    if (typeof item?.path !== "string" || !item.path || item.path.length > 300 || /[\\\x00-\x1f]/.test(item.path) || item.path.split("/").some((p: string) => !p || p === ".." || p === ".") || !reviewNumber(item.line) || (item.side !== "LEFT" && item.side !== "RIGHT") || typeof item.body !== "string" || !item.body.trim() || item.body.length > 2_000) return { error: "malformed" };
    comments.push({ path: item.path, line: item.line, side: item.side, body: item.body });
  }
  return { findings: { commit: head, summary: body.summary, comments, ...(reason ? { partialReason: reason } : {}) } };
}

export function reviewPost(found: Findings, files: ReviewFile[], complete: boolean, nonce: string): ReviewPost {
  const mappable = files.filter((f) => f.status !== "renamed" && !f.previous_filename);
  const right = commentableLines(mappable);
  const left = commentableLines(mappable, undefined, "LEFT");
  const body: string[] = [];
  if (found.partialReason) {
    const quoted = inert(found.partialReason).split(/\r\n|\r|\n/).map(line => "> " + line).join("\n");
    body.push("**Partial coverage**\n\n" + quoted);
  }
  if (found.summary !== found.partialReason) body.push(inert(found.summary));
  body.push("Reviewed commit " + literal(found.commit) + ".");
  const comments: Finding[] = [];
  for (const [i, c] of found.comments.entries()) {
    if ((c.side === "RIGHT" ? right : left).get(c.path)?.has(c.line)) {
      comments.push({ ...c, body: inert(c.body) + "\n\n<!-- aoa-review:" + nonce + ":" + i + " -->" });
      continue;
    }
    const file = files.find((f) => f.filename === c.path || f.previous_filename === c.path);
    const why = file?.status === "renamed" || file?.previous_filename ? "renamed file" : file && !file.patch ? "no textual patch" : !file && !complete ? "changed-file list incomplete" : "no such line on this side of the diff";
    body.push(literal(c.path + ":" + c.line) + " (" + c.side + ", " + why + ")\n" + inert(c.body));
  }
  body.push("<!-- aoa-review:" + nonce + " -->");
  return { body: body.join("\n\n"), commit_id: found.commit, event: "COMMENT", comments };
}

export type ReviewApi = (path: string, init?: RequestInit) => Promise<Response>;
export const pullPath = (t: ReviewTarget) => "/repos/" + t.repo + "/pulls/" + t.number;

export async function reviewPages(api: ReviewApi, path: string, max = 30): Promise<{ rows: any[]; complete: boolean }> {
  const rows: any[] = [];
  for (let page = 1; page <= max; page++) {
    const r = await api(path + "?per_page=100&page=" + page);
    if (!r.ok) throw new Error("GitHub could not verify the review listing");
    const data = await r.json();
    if (!Array.isArray(data) || data.length > 100) throw new Error("GitHub returned an incomplete review listing");
    rows.push(...data);
    if (!/rel="next"/.test(r.headers.get("link") ?? "") && data.length < 100) return { rows, complete: true };
  }
  return { rows, complete: false };
}

function own(row: any, login: string) {
  return row?.user?.type === "Bot" && typeof row.user.login === "string" && row.user.login.toLowerCase() === login;
}

export function ownInline(row: any, target: ReviewTarget, review: number, login: string, c: Finding): boolean {
  return reviewNumber(row?.id) && row.pull_request_review_id === review && own(row, login) && row.original_commit_id === target.head.sha &&
    row.path === c.path && row.side === c.side && row.original_line === c.line && row.body === c.body;
}

function matchesReview(r: any, t: ReviewTarget, post: ReviewPost, login: string) {
  const url = typeof r?.pull_request_url === "string" && /^https:\/\/api\.github\.com\/repos\/([\w.-]+\/[\w.-]+)\/pulls\/([1-9]\d*)$/.exec(r.pull_request_url);
  return url && url[1]!.toLowerCase() === t.repo && url[2] === String(t.number) &&
    reviewNumber(r.id) && r.state === "COMMENTED" && r.commit_id === t.head.sha && own(r, login) && r.body === post.body;
}

export function createdReview(row: unknown, t: ReviewTarget, post: ReviewPost, login: string): number | undefined {
  return matchesReview(row, t, post, login) ? (row as { id: number }).id : undefined;
}

export async function verifyReview(api: ReviewApi, t: ReviewTarget, post: ReviewPost, login: string, responseId?: number): Promise<ReviewReceipt | undefined> {
  const path = pullPath(t) + "/reviews";
  const matches = (r: unknown) => matchesReview(r, t, post, login);
  let id = responseId;
  if (id === undefined) {
    const list = await reviewPages(api, path);
    const ours = list.rows.filter(matches);
    if (!list.complete || ours.length !== 1) return;
    id = ours[0].id as number;
  }
  const got = await api(path + "/" + id);
  if (!got.ok) return;
  const row: any = await got.json();
  if (row?.id !== id || !matches(row)) return;
  const comments = await reviewPages(api, path + "/" + id + "/comments");
  if (!comments.complete || comments.rows.length !== post.comments.length) return;
  // The review's list can expose only a diff position. Resolve that ID at the canonical
  // comment endpoint before using its original line and side as a publication receipt.
  for (let i = 0; i < comments.rows.length; i++) {
    const item = comments.rows[i];
    if (!reviewNumber(item?.id)) return;
    if (item.original_line === undefined || item.side === undefined) {
      const response = await api("/repos/" + t.repo + "/pulls/comments/" + item.id);
      const full: any = response.ok ? await response.json() : null;
      if (full?.id !== item.id) return;
      comments.rows[i] = full;
    }
  }
  const ids: number[] = [];
  for (const comment of post.comments) {
    const matched = comments.rows.filter((item) => ownInline(item, t, id!, login, comment));
    if (matched.length !== 1 || ids.includes(matched[0].id)) return;
    ids.push(matched[0].id);
  }
  return { review: id, inline: ids };
}
