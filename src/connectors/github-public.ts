/** Match GitHub's current public repository by canonical name and immutable number. */
export function publicRepoId(body: unknown, repo: string): number | undefined {
  const found = body as { id?: unknown; full_name?: unknown; private?: unknown; visibility?: unknown } | null;
  if (found?.private !== false || (found.visibility !== undefined && found.visibility !== "public")) return;
  if (typeof found.full_name !== "string" || found.full_name.toLowerCase() !== repo.toLowerCase()) return;
  if (typeof found.id === "number" && Number.isSafeInteger(found.id) && found.id > 0) return found.id;
}

/** What of a public repository's issues and pull requests is read with the credential that is allowed nothing: the list, one of them, the comments on one or on all. */
export const OPEN_TO_ANYONE = /^\/repos\/[^/]+\/[^/]+\/(?:issues|pulls)(?:\/\d+(?:\/comments)?|\/comments(?:\/\d+)?)?$/i;

/** The named repository's public content. Other API routes can expose account-specific
 * information even for a public repository. Never use the public-read shortcut for those. */
export function publicContentPath(path: string): boolean {
  const url = new URL(path, "https://api.github.com");
  if (OPEN_TO_ANYONE.test(url.pathname) || /^\/repos\/[^/]+\/[^/]+\/pulls\/\d+\/(?:reviews|files|commits)$/.test(url.pathname)) {
    return [...url.searchParams.keys()].every((key) => ["page", "per_page", "state", "sort", "direction"].includes(key));
  }
  return /^\/repos\/[^/]+\/[^/]+\/(?:readme|contents(?:\/.*)?)$/.test(url.pathname) && [...url.searchParams.keys()].every((key) => key === "ref");
}

/** What GitHub says of issues, with the values of their fields taken out, however deep they are listed: those can be for some to see and not for others. */
export function withoutIssueFields(value: unknown): unknown {
  return publicFields(value, false);
}

/** Inline review comments can belong to an unsubmitted review. Their REST records have no submission state. */
export function inlineReviewComments(path: string): boolean {
  return /^\/repos\/[^/]+\/[^/]+\/pulls\/(?:\d+\/)?comments(?:\/|$)/i.test(path.split("?")[0]!);
}

/** A personal API response may include the viewer's draft reviews, private fork details and download credentials. */
export function groupPublicBody(path: string, body: unknown): unknown {
  if (/^\/repos\/[^/]+\/[^/]+\/pulls\/\d+\/reviews$/i.test(path.split("?")[0]!)) {
    if (!Array.isArray(body)) return null;
    body = body.filter((review) => typeof review?.submitted_at === "string" && review.submitted_at.length > 0 && review.state !== "PENDING");
  }
  return publicFields(body, true);
}

function nonPublic(value: unknown): boolean {
  const repo = value as { private?: boolean; visibility?: string } | null;
  return repo?.private === true || repo?.visibility === "private" || repo?.visibility === "internal";
}

/** A reader of the target can see its own private base/head. An authenticated PR response can
 * also include a different private fork and viewer-only metadata. Strip those before review. */
export function reviewReaderBody(value: unknown, repo: string): unknown {
  return publicFields(value, true, repo);
}

function publicFields(value: unknown, group: boolean, repo?: string): unknown {
  if (Array.isArray(value)) return value.map((item) => publicFields(item, group, repo));
  if (!value || typeof value !== "object") return value;
  const row = value as Record<string, unknown>;
  // A PR head includes its fork's label and branch alongside the repository object.
  const hidden = (v: unknown) => {
    if (!nonPublic(v)) return false;
    const name = (v as { full_name?: unknown }).full_name;
    return !repo || typeof name !== "string" || name.toLowerCase() !== repo;
  };
  if (group && (hidden(row) || hidden(row.repo))) return null;
  const entries = Object.entries(row).filter(([key]) => !/^issue_field/i.test(key) && !(group && (["permissions", "download_url", "temp_clone_token"].includes(key) || (repo && key === "security_and_analysis"))));
  return Object.fromEntries(entries.map(([key, field]) => [key, publicFields(field, group, repo)]));
}
