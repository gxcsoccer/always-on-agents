/** A review receipt names only a category. Unknown/old records stay restricted. */
export const RESTRICTED_SOURCE = {
  advisory: "安全公告或私密漏洞报告",
  draft_release: "草稿或尚未核实已发布的发行版本",
  draft_review: "尚未核实已提交的审阅或行内意见",
  environment: "环境配置或部署记录",
  secret: "密钥或变量配置",
  security: "仓库的受限安全信息",
  other_repo: "另一个仓库中未能核实为公开的内容",
  unverified: "无法核实可向该 PR 读者披露的资料",
} as const;
export type RestrictedSource = keyof typeof RESTRICTED_SOURCE;
export function sourceCategory(value: unknown): RestrictedSource {
  return typeof value === "string" && Object.hasOwn(RESTRICTED_SOURCE, value) ? value as RestrictedSource : "unverified";
}

/** The proxy supplies the effective search repository, whether the actual read was anonymous,
 * and the state found in the response. The guest supplies none of these attestations. */
export type ReviewRead = { repo: string; anonymous?: boolean; published?: boolean; submitted?: boolean };
const reviewResource = /^pulls\/\d+\/reviews(?:\/\d+)?$/;
const inlineResource = /^(?:pulls\/(?:\d+\/)?comments(?:\/\d+)?|pulls\/\d+\/reviews\/\d+\/comments)$/;

/** Only the release/review parent state distinguishes drafts from ordinary reader-visible material. */
export async function attestReviewRead(path: string, source: ReviewRead, json: () => Promise<any>, parent: (url: string) => Promise<any>): Promise<ReviewRead> {
  const route = path.replace(/^\/repos\/[^/]+\/[^/]+\//, "");
  if (/^releases(?:$|\/(?:\d+|latest|tags\/[^/]+)$)/.test(route)) {
    const data = await json();
    const rows = Array.isArray(data) ? data : [data];
    return { ...source, published: rows.every(r => r?.draft === false && typeof r.published_at === "string" && r.published_at.length > 0) };
  }
  if (!reviewResource.test(route) && !inlineResource.test(route)) return source;
  if (source.anonymous) return { ...source, submitted: true };
  const data = await json();
  if (data == null) return source;
  const rows = Array.isArray(data) ? data : [data];
  const submitted = (r: any) => typeof r?.submitted_at === "string" && !!r.submitted_at && ["COMMENTED","APPROVED","CHANGES_REQUESTED","DISMISSED"].includes(r.state);
  if (reviewResource.test(route)) return { ...source, submitted: rows.every(submitted) };
  // An inline comment has no submission status. Verify each distinct parent on its named PR.
  const prefix = "https://api.github.com/repos/" + source.repo + "/pulls/";
  const match = /^pulls\/(\d+)\/reviews\/(\d+)\/comments$/.exec(route);
  const parents = new Set<string>();
  for (const row of rows) {
    const pull = match?.[1] ?? (typeof row?.pull_request_url === "string" && row.pull_request_url.startsWith(prefix) ? row.pull_request_url.slice(prefix.length) : "");
    const review = match?.[2] ?? String(row?.pull_request_review_id);
    if (!/^\d+$/.test(pull) || !/^\d+$/.test(review)) return source;
    parents.add(prefix + pull + "/reviews/" + review);
    if (parents.size > 8) return source;
  }
  for (const url of parents) {
    const review = await parent(url).catch(() => undefined);
    if (!submitted(review) || String(review.id) !== url.split("/").at(-1)) return source;
  }
  return { ...source, submitted: true };
}

export function restrictedSource(target: string, path: string, proof?: ReviewRead): RestrictedSource | undefined {
  const match = /^\/repos\/([\w.-]+\/[\w.-]+)\/(.+)$/.exec(path);
  const repo = match?.[1]?.toLowerCase() ?? proof?.repo;
  if (!repo || (proof && repo !== proof.repo)) return "unverified";
  const route = match?.[2] ?? "";
  if (/^(?:security-advisories|private-vulnerability-reporting)(?:\/|$)/.test(route)) return "advisory";
  if (/^(?:environments|deployments)(?:\/|$)/.test(route)) return "environment";
  if (/^(?:actions|codespaces|dependabot)\/(?:secrets|variables)(?:\/|$)/.test(route)) return "secret";
  if (/^(?:code-scanning|secret-scanning|dependabot|vulnerability-alerts|security-and-analysis)(?:\/|$)/.test(route)) return "security";
  if (repo !== target && !proof?.anonymous) return "other_repo";
  if (path === "/search/issues" || path === "git-upload-pack") return proof ? undefined : "unverified";
  if (/^releases(?:\/|$)/.test(route)) return proof?.published ? undefined : "draft_release";
  if (reviewResource.test(route) || inlineResource.test(route)) return proof?.submitted ? undefined : "draft_review";
  // Maintain reader-visible resource families here. A newly introduced permission-specific
  // subresource under a public family does not acquire that family's audience automatically.
  if (/^(?:contents(?:\/.*)?|readme|license|git\/(?:blobs|trees|commits|ref|refs|tags)\/.+|commits(?:\/[\w.-]+)?|compare\/.+|branches(?:\/[\w.-]+)?|tags)$/.test(route)) return;
  if (/^(?:issues(?:\/\d+(?:\/(?:comments|labels))?|\/comments(?:\/\d+)?)?|pulls(?:\/\d+(?:\/(?:files|commits))?)?|labels(?:\/[^/]+)?|milestones(?:\/\d+)?)$/.test(route)) return;
  if (/^(?:commits\/[^/]+\/(?:check-runs|check-suites|status|statuses)|check-runs\/\d+(?:\/annotations)?|check-suites\/\d+(?:\/check-runs)?|statuses\/[^/]+)$/.test(route)) return;
  if (/^actions\/(?:runs(?:\/\d+(?:\/(?:jobs|logs)|\/attempts\/\d+(?:\/(?:jobs|logs))?)?)?|jobs\/\d+(?:\/logs)?|workflows\/[^/]+\/runs)$/.test(route)) return;
  return "unverified";
}
