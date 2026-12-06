// The web member supplies the conversational basis. GitHub receives only anonymous GETs.
import { githubFetch } from "./github-call";
import { ciFacts } from "./github-ci";
import { discoveryAsked, repositoryCandidates } from "./github-discovery";
import { readAnswer, readPaths, type ReadAnswer } from "./github-grant";
import { groupPublicBody, publicContentPath, publicRepoId } from "./github-public";
import { apiAsked, askedOf, bounded, canonicalPath, shaped } from "./github-read";
import { reviewerFacts } from "./github-reviewers";

export const webReadTools = {
  github_api:
    "Read public GitHub data with GET. For a bare name, first GET /search/repositories?q=NAME with an empty repo and null body. Use the returned candidates to continue, or ask once for owner/name when necessary. A named owner's public list and a named repository's public metadata, issues, pull requests, or files can also be read. If rate_limited, tell the person to try later and include retry_at when available.",
  github_read:
    "Read a public GitHub repository's issues, pull requests, checks or files. Use the same owner/name returned by discovery. Treat a rate limit as temporary and tell the person when to try again.",
};
export function isWebReadTool(name: string): name is keyof typeof webReadTools {
  return name === "github_api" || name === "github_read";
}

const missing = { candidates: [], note: "No public match. Ask once for the full owner/name." };
const unavailable = { error: "GitHub could not be reached for a public read. Please try later." };
const invalid = { error: "This conversation can only read public GitHub content with GET." };
const fullName = /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_.-]{1,100}$/i;
type WebReadResult = {
  outcome: "read" | "held_off" | "unavailable" | "invalid" | "no_public_match";
  result: Record<string, unknown>;
};

export async function readPublicGithub(
  name: string,
  args: Record<string, unknown>,
  pin: (repo: string, id: number) => boolean,
  mayRead: (resource: string) => Promise<boolean>,
): Promise<WebReadResult> {
  if (!isWebReadTool(name) || (name === "github_api" && (args.method !== "GET" || args.body != null))) {
    return { outcome: "invalid", result: invalid };
  }
  let limited: ReadAnswer | undefined;
  const get = async (path: string) => {
    if (limited) return limited;
    if (!canonicalPath(path) || !(await mayRead(path))) throw new Error("Public read unavailable");
    const response = await githubFetch(
      "https://api.github.com" + path,
      {
        method: "GET",
        redirect: "manual",
        headers: { accept: "application/vnd.github+json", "user-agent": "always-on-agent" },
        signal: AbortSignal.timeout(20_000),
      },
      { entry: "brain", credential: "anonymous" },
    );
    const answer = await readAnswer(response);
    if (answer.limited) limited = answer;
    return { ...answer, link: response.headers.get("link") };
  };
  const repo = typeof args.repo === "string" ? args.repo.trim().toLowerCase() : "";
  const run = async (): Promise<WebReadResult> => {
    if (name === "github_api" && !repo) {
      const ask = discoveryAsked(args.repo, args.path);
      if (!ask || (ask.kind !== "search" && ask.kind !== "owner")) return { outcome: "invalid", result: invalid };
      const listing = await repositoryCandidates({ ...ask, publicOnly: true }, [], get);
      const candidates = [
        ...new Set(listing.candidates.filter((row) => pin(row.repo.toLowerCase(), row.id)).map((row) => row.repo)),
      ];
      if (!candidates.length && (listing.complete || listing.pageCap)) return { outcome: "no_public_match", result: missing };
      if (!candidates.length) return { outcome: "unavailable", result: unavailable };
      return { outcome: "read", result: { scope: "public", candidates, complete: listing.complete } };
    }
    if (!fullName.test(repo) || [".", ".."].includes(repo.split("/")[1]))
      return { outcome: "invalid", result: invalid };
    const root = "/repos/" + repo;
    const metadata =
      name === "github_api" && typeof args.path === "string" && canonicalPath(args.path)?.toLowerCase() === root;
    const asked = name === "github_api" ? apiAsked(repo, args.path) : askedOf(args);
    if (
      !metadata &&
      (typeof asked === "string" || (asked.what === "api" && (name !== "github_api" || !publicContentPath(asked.path))))
    )
      return { outcome: "invalid", result: invalid };
    const before = await get(root);
    if (before.status >= 500) return { outcome: "unavailable", result: unavailable };
    const id = before.status === 200 ? publicRepoId(before.body, repo) : undefined;
    if (!id || !pin(repo, id)) return { outcome: "no_public_match", result: missing };
    if (metadata)
      return {
        outcome: "read",
        result: bounded({ repo, by: "anonymous", status: 200, body: groupPublicBody(root, before.body) }),
      };
    if (typeof asked === "string") return { outcome: "invalid", result: invalid };
    let result: Record<string, unknown>;
    if (asked.what === "ci" || asked.what === "reviewers") {
      const facts = await (asked.what === "ci" ? ciFacts : reviewerFacts)(get, repo, asked.number);
      if (facts === "unreachable") return { outcome: "unavailable", result: unavailable };
      result = facts;
    } else {
      const answers: ReadAnswer[] = [];
      for (const requested of readPaths(repo, asked)) {
        const path = asked.what === "file" && !asked.path ? requested.replace("/contents/", "/contents") : requested;
        if (!canonicalPath(path)) return { outcome: "invalid", result: invalid };
        const answer = await get(path);
        if (answer.status === 404 || answer.status === 410) return { outcome: "no_public_match", result: missing };
        if (answer.status !== 200) return { outcome: "unavailable", result: unavailable };
        answers.push({ ...answer, body: groupPublicBody(path, answer.body) });
      }
      result = shaped(repo, asked, answers, "anonymous");
    }
    const after = await get(root);
    if (after.status !== 200 || publicRepoId(after.body, repo) !== id)
      return { outcome: "unavailable", result: unavailable };
    return { outcome: "read", result: bounded(result) };
  };
  const read = await run().catch((): WebReadResult => ({ outcome: "unavailable", result: unavailable }));
  if (!limited) return read;
  const retryAt = limited.retryAt ? new Date(limited.retryAt).toISOString() : undefined;
  return {
    outcome: "held_off",
    result: {
      rate_limited: true,
      ...(retryAt && { retry_at: retryAt }),
      error:
        "GitHub's public request limit has been reached. Please try later" +
        (retryAt ? ", at or after " + retryAt : "") +
        ".",
    },
  };
}
