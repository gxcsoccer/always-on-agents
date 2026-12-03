/**
 * One policy for every call to GitHub (RFC #257, docs/design/github-integration.zh-CN.md §3–§4): what a request does
 * (its operation, by effect and not by path), how much it matters (its tier), and with which credential it may go, by
 * one table. Step 1 only observes: every call is classified and the verdict logged next to what really happened, and
 * nothing is refused on its account (§14 step 1). Later steps enforce the same functions.
 *
 * Coarse on purpose. What cannot be told for certain is "unknown", which enforcement turns down; nothing here guesses
 * a request into a lower tier than its words allow.
 */

export type Tier = "read" | "low" | "high" | "subscribe" | "app";

/** A request as GitHub would carry it out: which operation, on which repository or object, at which tier. */
export type Operation = {
  kind: string;
  tier: Tier;
  /** owner/name in lower case, where the request is of one repository. */
  repo?: string;
  /** The path with every value taken out: what may be logged (§11). */
  route: string;
};

export type Classified = { ok: true; op: Operation } | { ok: false; route: string; why: string };

type Rule = { method: string; path: RegExp; route: string; kind: string; tier: Tier; body?: (body: unknown) => { kind: string; tier: Tier } | undefined };

const R = "/repos/(?<owner>[^/]+)/(?<name>[^/]+)";
const rule = (method: string, path: string, route: string, kind: string, tier: Tier, body?: Rule["body"]): Rule => ({ method, path: new RegExp(`^${path}$`, "i"), route, kind, tier, ...(body ? { body } : {}) });

/** A review's effect is in its body, not its path (§4.1): COMMENT is low; APPROVE and REQUEST_CHANGES are high. */
const reviewEvent = (body: unknown): { kind: string; tier: Tier } | undefined => {
  const event = body && typeof body === "object" ? (body as { event?: unknown }).event : undefined;
  if (event === undefined || event === "COMMENT") return { kind: "review.comment", tier: "low" };
  if (event === "APPROVE") return { kind: "review.approve", tier: "high" };
  if (event === "REQUEST_CHANGES") return { kind: "review.request_changes", tier: "high" };
  return undefined;
};

/** An issue or pull request edited: closing or reopening is high (§12-2); title, body, labels and the like are low. */
const issueEdit = (body: unknown): { kind: string; tier: Tier } | undefined => {
  if (!body || typeof body !== "object" || Array.isArray(body)) return undefined;
  const fields = Object.keys(body);
  if (fields.includes("state") || fields.includes("state_reason")) return { kind: "issue.state", tier: "high" };
  const low = new Set(["title", "body", "labels", "assignees", "assignee", "milestone"]);
  if (fields.every((each) => low.has(each))) return { kind: "issue.edit", tier: "low" };
  // A pull request's base changed is not an edit of words: it changes what would be merged.
  return undefined;
};

/** The REST operations known (§4.1). Anything else is unknown. Reads of a repository are one rule; writes are each named. */
const RULES: Rule[] = [
  // Writes, named one by one. More specific paths first.
  rule("POST", `${R}/issues/\\d+/comments`, "/repos/{repo}/issues/{n}/comments", "comment.create", "low"),
  rule("PATCH", `${R}/issues/comments/\\d+`, "/repos/{repo}/issues/comments/{id}", "comment.edit", "low"),
  rule("DELETE", `${R}/issues/comments/\\d+`, "/repos/{repo}/issues/comments/{id}", "comment.delete", "low"),
  rule("POST", `${R}/issues/\\d+/labels`, "/repos/{repo}/issues/{n}/labels", "labels.add", "low"),
  rule("PUT", `${R}/issues/\\d+/labels`, "/repos/{repo}/issues/{n}/labels", "labels.set", "low"),
  rule("DELETE", `${R}/issues/\\d+/labels(/[^/]+)?`, "/repos/{repo}/issues/{n}/labels", "labels.remove", "low"),
  rule("POST", `${R}/issues/\\d+/assignees`, "/repos/{repo}/issues/{n}/assignees", "assignees.add", "low"),
  rule("DELETE", `${R}/issues/\\d+/assignees`, "/repos/{repo}/issues/{n}/assignees", "assignees.remove", "low"),
  rule("PATCH", `${R}/issues/\\d+`, "/repos/{repo}/issues/{n}", "issue.edit", "low", issueEdit),
  rule("POST", `${R}/issues`, "/repos/{repo}/issues", "issue.create", "low"),
  rule("POST", `${R}/pulls/\\d+/requested_reviewers`, "/repos/{repo}/pulls/{n}/requested_reviewers", "reviewers.request", "low"),
  rule("DELETE", `${R}/pulls/\\d+/requested_reviewers`, "/repos/{repo}/pulls/{n}/requested_reviewers", "reviewers.remove", "low"),
  rule("POST", `${R}/pulls/\\d+/comments`, "/repos/{repo}/pulls/{n}/comments", "review.inline_comment", "low"),
  rule("POST", `${R}/pulls/\\d+/reviews`, "/repos/{repo}/pulls/{n}/reviews", "review", "high", reviewEvent),
  rule("POST", `${R}/pulls/\\d+/reviews/\\d+/events`, "/repos/{repo}/pulls/{n}/reviews/{id}/events", "review", "high", reviewEvent),
  rule("PUT", `${R}/pulls/\\d+/merge`, "/repos/{repo}/pulls/{n}/merge", "pull.merge", "high"),
  rule("PATCH", `${R}/pulls/\\d+`, "/repos/{repo}/pulls/{n}", "pull.edit", "low", issueEdit),
  rule("POST", `${R}/pulls`, "/repos/{repo}/pulls", "pull.create", "low"),
  rule("POST", `${R}/actions/runs/\\d+/rerun-failed-jobs`, "/repos/{repo}/actions/runs/{id}/rerun-failed-jobs", "actions.rerun_failed", "high"),
  rule("POST", `${R}/actions/runs/\\d+/rerun`, "/repos/{repo}/actions/runs/{id}/rerun", "actions.rerun", "high"),
  rule("POST", `${R}/actions/jobs/\\d+/rerun`, "/repos/{repo}/actions/jobs/{id}/rerun", "actions.rerun_job", "high"),
  rule("POST", `${R}/actions/workflows/[^/]+/dispatches`, "/repos/{repo}/actions/workflows/{id}/dispatches", "actions.dispatch", "high"),
  rule("POST", `${R}/releases`, "/repos/{repo}/releases", "release.create", "high"),
  rule("DELETE", `${R}/git/refs/.+`, "/repos/{repo}/git/refs/{ref}", "ref.delete", "high"),
  // Reads of a repository: anything it holds, with GET.
  rule("GET", `${R}(/.*)?`, "/repos/{repo}/…", "repo.read", "read"),
  // Reads that are of no one repository (§4.1, discovery).
  rule("GET", "/search/(repositories|issues|code|commits)", "/search/{kind}", "search", "read"),
  rule("GET", "/(user|user/repos|user/installations|installation/repositories)", "/user…", "discover", "read"),
  rule("GET", "/(orgs|users)/[^/]+/repos", "/{owner}/repos", "discover", "read"),
  rule("GET", "/orgs/[^/]+/teams/[^/]+(/.*)?", "/orgs/{org}/teams/{team}…", "team.read", "read"),
  rule("GET", "/users/[^/]+", "/users/{login}", "user.read", "read"),
  // The App's own business: its installations and their tokens. Never a request on anyone's behalf.
  rule("GET", "/app(/.*)?", "/app…", "app", "app"),
  rule("POST", "/app/installations/\\d+/access_tokens", "/app/installations/{id}/access_tokens", "app.token", "app"),
];

/** Classifies a REST request by its method, path and (for the few whose effect is in the body) its body. */
export function classifyRest(method: string, path: string, body?: unknown): Classified {
  const clean = path.split("?")[0]!.replace(/\/+$/, "") || "/";
  const upper = method.toUpperCase();
  for (const each of RULES) {
    if (each.method !== upper) continue;
    const found = each.path.exec(clean);
    if (!found) continue;
    const repo = found.groups?.owner && found.groups?.name ? `${found.groups.owner}/${found.groups.name}`.toLowerCase() : undefined;
    const effect = each.body ? each.body(body) : { kind: each.kind, tier: each.tier };
    if (!effect) return { ok: false, route: each.route, why: "the effect of this request cannot be told from its body" };
    return { ok: true, op: { kind: effect.kind, tier: effect.tier, route: each.route, ...(repo ? { repo } : {}) } };
  }
  return { ok: false, route: `${upper} ${templateOf(clean)}`, why: "not an operation the policy knows" };
}

/** A path with its values taken out, for the log: owner, name, numbers and long hex go. */
function templateOf(path: string): string {
  return path
    .replace(/^\/repos\/[^/]+\/[^/]+/i, "/repos/{repo}")
    .replace(/\/\d+(?=\/|$)/g, "/{n}")
    .replace(/\/[0-9a-f]{7,40}(?=\/|$)/gi, "/{sha}");
}

/** The GraphQL mutation fields known, by what they do (§4.1). Only these may be the one write field of a mutation. */
const MUTATIONS: Record<string, { kind: string; tier: Tier }> = {
  addComment: { kind: "comment.create", tier: "low" },
  addLabelsToLabelable: { kind: "labels.add", tier: "low" },
  removeLabelsFromLabelable: { kind: "labels.remove", tier: "low" },
  addAssigneesToAssignable: { kind: "assignees.add", tier: "low" },
  removeAssigneesFromAssignable: { kind: "assignees.remove", tier: "low" },
  requestReviews: { kind: "reviewers.request", tier: "low" },
  markPullRequestReadyForReview: { kind: "pull.ready", tier: "low" },
  convertPullRequestToDraft: { kind: "pull.draft", tier: "low" },
  createCommitOnBranch: { kind: "commit.signed", tier: "high" },
  mergePullRequest: { kind: "pull.merge", tier: "high" },
  closeIssue: { kind: "issue.state", tier: "high" },
  reopenIssue: { kind: "issue.state", tier: "high" },
  closePullRequest: { kind: "issue.state", tier: "high" },
  reopenPullRequest: { kind: "issue.state", tier: "high" },
};

/**
 * Classifies a GraphQL document (§4.1), coarsely: exactly one operation; a query is a read; a mutation must have
 * exactly one top-level field, known by name, with no alias and no fragment spread at the top. Anything else
 * (several operations, a subscription, fragments at the top of a mutation, an unknown field, text that cannot be
 * read) is not classified.
 */
export function classifyGraphql(document: unknown): Classified {
  const route = "POST /graphql";
  if (typeof document !== "string" || document.length === 0 || document.length > 100_000) return { ok: false, route, why: "no document to read" };
  const tokens = tokenize(document);
  if (!tokens) return { ok: false, route, why: "the document cannot be read" };
  // Top-level definitions: each starts at depth 0 with a keyword or a bare selection set.
  const definitions: { keyword: string; start: number }[] = [];
  let depth = 0;
  // A keyword's definition is waiting for its selection set: its "{" opens it and is not a definition of its own.
  let pending = false;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (depth === 0) {
      if (token === "query" || token === "mutation" || token === "subscription" || token === "fragment") {
        definitions.push({ keyword: token, start: i });
        pending = true;
      } else if (token === "{") {
        // A bare selection set is a query (shorthand).
        if (!pending) definitions.push({ keyword: "query", start: i - 1 });
        pending = false;
      }
    }
    if (token === "{") depth++;
    else if (token === "}") depth--;
    if (depth < 0) return { ok: false, route, why: "the document cannot be read" };
  }
  if (depth !== 0) return { ok: false, route, why: "the document cannot be read" };
  const operations = definitions.filter((each) => each.keyword !== "fragment");
  if (operations.length !== 1) return { ok: false, route, why: "a document must have exactly one operation" };
  const operation = operations[0]!;
  if (operation.keyword === "query") return { ok: true, op: { kind: "graphql.query", tier: "read", route } };
  if (operation.keyword !== "mutation") return { ok: false, route, why: "only queries and mutations are known" };
  if (definitions.length !== 1) return { ok: false, route, why: "a mutation may not come with fragments" };
  const fields = topFields(tokens, operation.start);
  if (!fields) return { ok: false, route, why: "the document cannot be read" };
  if (fields.length !== 1) return { ok: false, route, why: "a mutation may have exactly one write field" };
  const field = fields[0]!;
  if (field.alias || field.spread) return { ok: false, route, why: "a mutation's field may not be aliased or spread" };
  const known = MUTATIONS[field.name];
  if (!known) return { ok: false, route, why: "not a mutation the policy knows" };
  return { ok: true, op: { kind: known.kind, tier: known.tier, route: `${route} ${field.name}` } };
}

/** Punctuators and names, with strings, block strings and comments taken out. Undefined where it cannot be read. */
function tokenize(text: string): string[] | undefined {
  const out: string[] = [];
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    if (/\s|,/.test(c) || c === "﻿") { i++; continue; }
    if (c === "#") { while (i < text.length && text[i] !== "\n") i++; continue; }
    if (text.startsWith('"""', i)) {
      const end = text.indexOf('"""', i + 3);
      if (end < 0) return undefined;
      out.push("$str"); i = end + 3; continue;
    }
    if (c === '"') {
      i++;
      while (i < text.length && text[i] !== '"') { if (text[i] === "\\") i++; if (text[i] === "\n") return undefined; i++; }
      if (i >= text.length) return undefined;
      out.push("$str"); i++; continue;
    }
    if (text.startsWith("...", i)) { out.push("..."); i += 3; continue; }
    if ("{}()[]:!$@=|&".includes(c)) { out.push(c); i++; continue; }
    const name = /^[_A-Za-z][_0-9A-Za-z]*/.exec(text.slice(i));
    if (name) { out.push(name[0]); i += name[0].length; continue; }
    const number = /^-?\d+(\.\d+)?([eE][+-]?\d+)?/.exec(text.slice(i));
    if (number) { out.push("$num"); i += number[0].length; continue; }
    return undefined;
  }
  return out;
}

/** The fields at the top of the selection set of the operation starting at `start`: name, whether aliased or a spread. */
function topFields(tokens: string[], start: number): { name: string; alias: boolean; spread: boolean }[] | undefined {
  let i = start + 1;
  // Skip the operation's name, variables and directives up to its selection set.
  let paren = 0;
  while (i < tokens.length && !(tokens[i] === "{" && paren === 0)) {
    if (tokens[i] === "(") paren++;
    else if (tokens[i] === ")") paren--;
    i++;
  }
  if (tokens[i] !== "{") return undefined;
  i++;
  const fields: { name: string; alias: boolean; spread: boolean }[] = [];
  let depth = 0;
  for (; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token === "{" || token === "(") { depth++; continue; }
    if (token === "}" || token === ")") {
      if (depth === 0) break;
      depth--;
      continue;
    }
    if (depth !== 0) continue;
    if (token === "...") { fields.push({ name: tokens[i + 1] ?? "", alias: false, spread: true }); i++; continue; }
    if (token === "@") { i++; continue; } // a directive's name
    if (/^[_A-Za-z]/.test(token)) {
      if (tokens[i + 1] === ":") { fields.push({ name: tokens[i + 2] ?? "", alias: true, spread: false }); i += 2; continue; }
      fields.push({ name: token, alias: false, spread: false });
    }
  }
  return fields;
}

/** Classifies a request to api.github.com of either kind. */
export function classify(method: string, path: string, body?: unknown): Classified {
  if (path.split("?")[0] === "/graphql" && method.toUpperCase() === "POST") {
    const query = body && typeof body === "object" ? (body as { query?: unknown }).query : undefined;
    return classifyGraphql(query);
  }
  return classifyRest(method, path, body);
}

// --- §3.1, the one credential table ---

export type CredentialKind = "anonymous" | "installation" | "personal";
export type Place =
  | { kind: "dm" }
  | { kind: "internal_group"; linked: string[] }
  | { kind: "external_group" }
  | { kind: "repo_conversation"; repo: string }
  | { kind: "unattended"; chosen: CredentialKind };

export type CredentialFacts = {
  /** The repository's visibility, where the request is of one. */
  visibility?: "public" | "private";
  /** Whether the tenant's installation covers it (the personal path to a private repository needs it). */
  covered?: boolean;
  /** Whether the requester has a live personal grant. */
  personal?: boolean;
  /** Whether the requester's identity may be used now (§4.2: the run was not steered). */
  unsteered?: boolean;
};

export type Choice = { use: CredentialKind } | { refuse: string };

/**
 * The credential a request goes with (§3.1): one choice per cell, and a failure stops rather than reaching for a
 * stronger identity. High-impact writes also need approval (§6), which is not decided here.
 */
export function credentialFor(op: Operation, place: Place, facts: CredentialFacts): Choice {
  if (op.tier === "app") return { use: "installation" };
  const repo = op.repo;
  const personal = (): Choice => {
    if (!facts.personal) return { refuse: "needs the requester's own authorisation" };
    if (facts.unsteered === false) return { refuse: "another person's message joined this run: ask the requester to confirm" };
    if (op.tier === "read" && facts.visibility === "private" && facts.covered === false) return { refuse: "the repository is not connected to the organisation" };
    return { use: "personal" };
  };
  switch (place.kind) {
    case "external_group":
      if (op.tier === "read" && (facts.visibility === "public" || !repo)) return { use: "anonymous" };
      return { refuse: "nothing private and no writes in a chat with people from outside" };
    case "repo_conversation":
      if (repo && repo !== place.repo.toLowerCase()) return { refuse: "a repository conversation acts only on its own repository" };
      return { use: "installation" };
    case "unattended":
      if (op.tier === "high") return { refuse: "high-impact writes are never delegated" };
      return { use: place.chosen };
    case "internal_group":
      if (repo && place.linked.map((each) => each.toLowerCase()).includes(repo) && op.tier === "read") return { use: "installation" };
      if (op.tier === "read" && (facts.visibility === "public" || (!repo && op.kind !== "discover"))) return { use: "anonymous" };
      return personal();
    case "dm":
      if (op.tier === "read" && (facts.visibility === "public" || (!repo && op.kind !== "discover"))) return { use: "anonymous" };
      return personal();
  }
}

// --- §11, the audit (step 1: shadow) ---

export type CallRecord = {
  entry: "brain" | "grant" | "sandbox" | "event" | "app";
  method: string;
  path: string;
  body?: unknown;
  /** Which credential really went with it. */
  /** Which credential really went with it ("token" where the caller did not say which kind). */
  credential: CredentialKind | "app" | "token";
  status?: number;
};

/** What the log says of one call: metadata only (no query values, no bodies, no tokens). */
export function shadowOf(call: CallRecord): Record<string, unknown> {
  const verdict = classify(call.method, call.path, call.body);
  return {
    github_policy: "shadow",
    entry: call.entry,
    method: call.method.toUpperCase(),
    route: verdict.ok ? verdict.op.route : verdict.route,
    kind: verdict.ok ? verdict.op.kind : null,
    tier: verdict.ok ? verdict.op.tier : null,
    would: verdict.ok ? "classify" : "refuse",
    ...(verdict.ok ? {} : { why: verdict.why }),
    credential: call.credential,
    ...(call.status !== undefined ? { status: call.status } : {}),
  };
}
