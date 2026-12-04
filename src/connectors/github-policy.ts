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
  /** owner/name in lower case, where the request is of one repository named so. */
  repo?: string;
  /** The repository's id, where the request names it by id (/repositories/{id}/…). */
  repoId?: number;
  /** The path with every value taken out: what may be logged (§11). */
  route: string;
};

export type Classified = { ok: true; op: Operation } | { ok: false; route: string; why: string };

type Rule = { method: string; path: RegExp; route: string; kind: string; tier: Tier; body?: (body: unknown) => { kind: string; tier: Tier } | undefined };

const R = "/repos/(?<owner>[^/]+)/(?<name>[^/]+)";
const rule = (method: string, path: string, route: string, kind: string, tier: Tier, body?: Rule["body"]): Rule => ({ method, path: new RegExp(`^${path}$`, "i"), route, kind, tier, ...(body ? { body } : {}) });

/**
 * A review's effect is in its body, not its path (§4.1): COMMENT is low; APPROVE and REQUEST_CHANGES are high. A
 * review created with no event is PENDING (a draft only its author sees), not a comment; a body that cannot be read is
 * not classified.
 */
const reviewEvent = (body: unknown): { kind: string; tier: Tier } | undefined => {
  if (!body || typeof body !== "object" || Array.isArray(body)) return undefined;
  const event = (body as { event?: unknown }).event;
  if (event === undefined) return { kind: "review.pending", tier: "low" };
  return submitted(event);
};

/** Submitting a pending review: the event is required, and says what it does. */
const reviewSubmit = (body: unknown): { kind: string; tier: Tier } | undefined =>
  body && typeof body === "object" && !Array.isArray(body) ? submitted((body as { event?: unknown }).event) : undefined;

const submitted = (event: unknown): { kind: string; tier: Tier } | undefined => {
  if (event === "COMMENT") return { kind: "review.comment", tier: "low" };
  if (event === "APPROVE") return { kind: "review.approve", tier: "high" };
  if (event === "REQUEST_CHANGES") return { kind: "review.request_changes", tier: "high" };
  return undefined;
};

/** Only a draft pull request is a low-impact write (§4.1); one that is not said to be a draft is not classified. */
const pullCreate = (body: unknown): { kind: string; tier: Tier } | undefined =>
  body && typeof body === "object" && (body as { draft?: unknown }).draft === true ? { kind: "pull.create_draft", tier: "low" } : undefined;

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
  // Any deletion is high (§4.1). Taking back a comment of our own is a separate inverse operation of the executor (§5).
  rule("DELETE", `${R}/issues/comments/\\d+`, "/repos/{repo}/issues/comments/{id}", "comment.delete", "high"),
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
  rule("POST", `${R}/pulls/\\d+/reviews/\\d+/events`, "/repos/{repo}/pulls/{n}/reviews/{id}/events", "review", "high", reviewSubmit),
  rule("PUT", `${R}/pulls/\\d+/merge`, "/repos/{repo}/pulls/{n}/merge", "pull.merge", "high"),
  rule("PATCH", `${R}/pulls/\\d+`, "/repos/{repo}/pulls/{n}", "pull.edit", "low", issueEdit),
  rule("POST", `${R}/pulls`, "/repos/{repo}/pulls", "pull.create", "low", pullCreate),
  rule("POST", `${R}/actions/runs/\\d+/rerun-failed-jobs`, "/repos/{repo}/actions/runs/{id}/rerun-failed-jobs", "actions.rerun_failed", "high"),
  rule("POST", `${R}/actions/runs/\\d+/rerun`, "/repos/{repo}/actions/runs/{id}/rerun", "actions.rerun", "high"),
  rule("POST", `${R}/actions/jobs/\\d+/rerun`, "/repos/{repo}/actions/jobs/{id}/rerun", "actions.rerun_job", "high"),
  rule("POST", `${R}/actions/workflows/[^/]+/dispatches`, "/repos/{repo}/actions/workflows/{id}/dispatches", "actions.dispatch", "high"),
  rule("POST", `${R}/releases`, "/repos/{repo}/releases", "release.create", "high"),
  rule("DELETE", `${R}/git/refs/.+`, "/repos/{repo}/git/refs/{ref}", "ref.delete", "high"),
  // Reads of a repository: anything it holds, with GET.
  rule("GET", `${R}(/.*)?`, "/repos/{repo}/…", "repo.read", "read"),
  rule("HEAD", `${R}(/.*)?`, "/repos/{repo}/…", "repo.read", "read"),
  // The same, by the repository's id (as watches read): which repository it is, the id says, not the path's words.
  rule("GET", "/repositories/(?<id>\\d+)(/.*)?", "/repositories/{id}/…", "repo.read", "read"),
  // Reads that are of no one repository (§4.1, discovery).
  rule("GET", "/search/(repositories|issues|code|commits)", "/search/{kind}", "search", "read"),
  rule("HEAD", "/search/(repositories|issues|code|commits)", "/search/{kind}", "search", "read"),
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
    const repoId = found.groups?.id ? Number(found.groups.id) : undefined;
    const effect = each.body ? each.body(body) : { kind: each.kind, tier: each.tier };
    if (!effect) return { ok: false, route: each.route, why: "the effect of this request cannot be told from its body" };
    return { ok: true, op: { kind: effect.kind, tier: effect.tier, route: each.route, ...(repo ? { repo } : {}), ...(repoId !== undefined ? { repoId } : {}) } };
  }
  // (Nothing of an unknown path is logged: any part of it may be a name, a file's path or a branch, §11.)
  return { ok: false, route: UNKNOWN_ROUTE, why: "not an operation the policy knows" };
}

/** What the log says of the path of a request the policy does not know: a fixed value, whatever the path was. */
export const UNKNOWN_ROUTE = "{unknown}";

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
 * Classifies a GraphQL document (§4.1). The whole document is parsed first (the executable grammar of the GraphQL
 * spec: operations, fragments, selection sets, arguments, variables, directives, values); one that does not parse is
 * not classified. Then: exactly one operation; a query is a read; a mutation is the only definition and has exactly
 * one top-level field, known by name, with no alias, and not a fragment. Anything else is not classified.
 */
export function classifyGraphql(document: unknown): Classified {
  const route = "POST /graphql";
  if (typeof document !== "string" || document.length === 0 || document.length > 100_000) return { ok: false, route, why: "no document to read" };
  const tokens = tokenize(document);
  const parsed = tokens ? parseDocument(tokens) : undefined;
  if (!parsed) return { ok: false, route, why: "the document cannot be read" };
  const operations = parsed.filter((each) => each.type !== "fragment");
  if (operations.length !== 1) return { ok: false, route, why: "a document must have exactly one operation" };
  const operation = operations[0]!;
  if (operation.type === "query") return { ok: true, op: { kind: "graphql.query", tier: "read", route } };
  if (operation.type !== "mutation") return { ok: false, route, why: "only queries and mutations are known" };
  if (parsed.length !== 1) return { ok: false, route, why: "a mutation may not come with fragments" };
  if (operation.selections.length !== 1) return { ok: false, route, why: "a mutation may have exactly one write field" };
  const field = operation.selections[0]!;
  if (field.kind !== "field" || field.alias) return { ok: false, route, why: "a mutation's field may not be aliased or a fragment" };
  // (Only the table's own names: nothing a plain object carries for every name, such as "constructor" or "toString".)
  const known = Object.hasOwn(MUTATIONS, field.name) ? MUTATIONS[field.name] : undefined;
  if (!known) return { ok: false, route, why: "not a mutation the policy knows" };
  return { ok: true, op: { kind: known.kind, tier: known.tier, route: `${route} ${field.name}` } };
}

type Token = { t: "punct" | "name" | "value"; v: string };
type Selection = { kind: "field"; name: string; alias: boolean } | { kind: "spread" } | { kind: "inline" };
type Definition = { type: "query" | "mutation" | "subscription" | "fragment"; selections: Selection[] };

/**
 * GraphQL's lexical tokens (spec §2.1): punctuators, names, and values (strings, block strings, numbers) as one token
 * each. Ignored: the spec's whitespace (tab, space), line terminators (LF, CR, CRLF), commas, comments, the BOM.
 * Undefined for anything else, or a string not closed on its line.
 */
function tokenize(text: string): Token[] | undefined {
  const out: Token[] = [];
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    if (c === " " || c === "\t" || c === "\n" || c === "\r" || c === "," || c === "﻿") { i++; continue; }
    if (c === "#") { while (i < text.length && text[i] !== "\n" && text[i] !== "\r") i++; continue; }
    if (text.startsWith('"""', i)) {
      i += 3;
      for (;;) {
        if (i >= text.length) return undefined;
        if (text.charCodeAt(i) < 0x20 && !"\t\n\r".includes(text[i]!)) return undefined;
        if (text.startsWith('\\"""', i)) { i += 4; continue; }
        if (text.startsWith('"""', i)) { i += 3; break; }
        i++;
      }
      out.push({ t: "value", v: "$str" });
      continue;
    }
    if (c === '"') {
      i++;
      for (;;) {
        if (i >= text.length || text[i] === "\n" || text[i] === "\r") return undefined;
        // No control character but tab in a string (spec §2.9.4).
        if (text.charCodeAt(i) < 0x20 && text[i] !== "\t") return undefined;
        if (text[i] === "\\") {
          const length = escapeLength(text, i + 1);
          if (length === 0) return undefined;
          i += 1 + length;
          continue;
        }
        if (text[i] === '"') { i++; break; }
        i++;
      }
      out.push({ t: "value", v: "$str" });
      continue;
    }
    if (text.startsWith("...", i)) { out.push({ t: "punct", v: "..." }); i += 3; continue; }
    if ("{}()[]:!$@=|&".includes(c)) { out.push({ t: "punct", v: c }); i++; continue; }
    const name = /^[_A-Za-z][_0-9A-Za-z]*/.exec(text.slice(i, i + 1024));
    if (name) { out.push({ t: "name", v: name[0] }); i += name[0].length; continue; }
    const number = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?(?![_A-Za-z.\d])/.exec(text.slice(i, i + 1024));
    if (number) { out.push({ t: "value", v: "$num" }); i += number[0].length; continue; }
    return undefined;
  }
  return out;
}

/**
 * How long an escape after a backslash at `at` is, or 0 where it is not one the spec has (§2.9.4): \" \\ \/ \b \f \n
 * \r \t; \uXXXX, a Unicode scalar value, or a leading surrogate followed at once by \uXXXX of a trailing one; \u{X…},
 * a Unicode scalar value (at most 10FFFF, never a surrogate).
 */
function escapeLength(text: string, at: number): number {
  if (/["\\/bfnrt]/.test(text[at] ?? "")) return 1;
  if (text[at] !== "u") return 0;
  const braced = /^\{([0-9A-Fa-f]{1,8})\}/.exec(text.slice(at + 1, at + 11));
  if (braced) {
    const value = parseInt(braced[1]!, 16);
    return value <= 0x10ffff && !(value >= 0xd800 && value <= 0xdfff) ? 1 + braced[0].length : 0;
  }
  const fixed = /^[0-9A-Fa-f]{4}/.exec(text.slice(at + 1, at + 5));
  if (!fixed) return 0;
  const value = parseInt(fixed[0], 16);
  if (value >= 0xdc00 && value <= 0xdfff) return 0;
  if (value >= 0xd800 && value <= 0xdbff) {
    const trail = /^\\u([0-9A-Fa-f]{4})/.exec(text.slice(at + 5, at + 11));
    const low = trail ? parseInt(trail[1]!, 16) : -1;
    return low >= 0xdc00 && low <= 0xdfff ? 11 : 0;
  }
  return 5;
}

/** The executable definitions of a document (spec §2.2–§2.12), or undefined where it does not parse. */
function parseDocument(tokens: Token[]): Definition[] | undefined {
  let i = 0;
  const fail = (): never => { throw new Error("parse"); };
  const peek = (v?: string, t?: Token["t"]) => { const k = tokens[i]; return !!k && (v === undefined || k.v === v) && (t === undefined || k.t === t); };
  const punct = (v: string) => (peek(v, "punct") ? (i++, true) : false);
  const expect = (v: string) => { if (!punct(v)) fail(); };
  const name = (): string => { const k = tokens[i]; if (!k || k.t !== "name") fail(); i++; return k!.v; };
  let depth = 0;
  const deeper = () => { if (++depth > 64) fail(); };
  const value = (constant: boolean): void => {
    deeper();
    if (punct("$")) { if (constant) fail(); name(); }
    else if (punct("[")) { while (!punct("]")) value(constant); }
    else if (punct("{")) { while (!punct("}")) { name(); expect(":"); value(constant); } }
    else if (peek(undefined, "value") || peek(undefined, "name")) i++;
    else fail();
    depth--;
  };
  const args = () => { if (punct("(")) { if (punct(")")) fail(); while (!punct(")")) { name(); expect(":"); value(false); } } };
  const directives = (constant: boolean) => { while (punct("@")) { name(); if (punct("(")) { if (punct(")")) fail(); while (!punct(")")) { name(); expect(":"); value(constant); } } } };
  const type = (): void => { deeper(); if (punct("[")) { type(); expect("]"); } else name(); punct("!"); depth--; };
  const selectionSet = (): Selection[] => {
    deeper();
    expect("{");
    const out: Selection[] = [];
    do {
      if (punct("...")) {
        if (peek("on", "name")) { i++; name(); directives(false); selectionSet(); out.push({ kind: "inline" }); }
        else if (peek("{") || peek("@")) { directives(false); selectionSet(); out.push({ kind: "inline" }); }
        else { name(); directives(false); out.push({ kind: "spread" }); }
        continue;
      }
      let field = name();
      let alias = false;
      if (punct(":")) { field = name(); alias = true; }
      args();
      directives(false);
      if (peek("{", "punct")) selectionSet();
      out.push({ kind: "field", name: field, alias });
    } while (!punct("}"));
    depth--;
    return out;
  };
  try {
    const definitions: Definition[] = [];
    while (i < tokens.length) {
      if (peek("{", "punct")) { definitions.push({ type: "query", selections: selectionSet() }); continue; }
      const keyword = name();
      if (keyword === "fragment") {
        if (name() === "on") fail();
        if (name() !== "on") fail();
        name();
        directives(false);
        definitions.push({ type: "fragment", selections: selectionSet() });
        continue;
      }
      if (keyword !== "query" && keyword !== "mutation" && keyword !== "subscription") fail();
      if (peek(undefined, "name")) name();
      if (punct("(")) {
        if (punct(")")) fail();
        while (!punct(")")) { expect("$"); name(); expect(":"); type(); if (punct("=")) value(true); directives(true); }
      }
      directives(false);
      definitions.push({ type: keyword as Definition["type"], selections: selectionSet() });
    }
    return definitions.length > 0 ? definitions : undefined;
  } catch {
    return undefined;
  }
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
  | { kind: "public_only" } // No verified audience identity for this public read.
  | { kind: "repo_conversation"; repo: string }
  /** `chosen`: the credential chosen when it was set, where a record of that exists; none, where it does not. */
  | { kind: "unattended"; chosen?: CredentialKind };

export type CredentialFacts = {
  /** The repository's visibility, where the request is of one. Undefined: not known. */
  visibility?: "public" | "private";
  /** Whether the tenant's installation covers it (the personal path to a private repository needs it). */
  covered?: boolean;
  /** A content read whose route is eligible for public-only authentication. */
  publicContent?: boolean;
  /** The requester was verified as a current member of this internal group. */
  member?: boolean;
  /** Whether the requester has a live personal grant. */
  personal?: boolean;
  /** Whether the requester's identity may be used now (§4.2: the run was not steered). */
  unsteered?: boolean;
  /** In a repository conversation: whether whoever asked has write access to that repository, checked now. */
  writer?: boolean;
};

/** One credential; or refused, with why; or not decidable from what is known (a fact it rests on is missing). */
export type Choice = { use: CredentialKind } | { refuse: string } | { unknown: string };

/**
 * The credential a request goes with (§3.1): one choice per cell, and a failure stops rather than reaching for a
 * stronger identity. Where a fact the cell rests on is not known, the answer is "unknown", never a guess either way.
 * High-impact writes also need approval (§6), which is not decided here.
 */
export function credentialFor(op: Operation, place: Place, facts: CredentialFacts): Choice {
  if (op.tier === "app") return { use: "installation" };
  if (op.tier === "subscribe") return { unknown: "subscriptions are decided by the watch's own basis (§7)" };
  const repo = op.repo;
  // Of a repository by id only, which one it is (and so whether it is linked here) is not known from the request.
  if (op.repoId !== undefined && place.kind !== "unattended") return { unknown: "the repository is named by id" };
  const anyRepo = repo !== undefined;
  const personal = (): Choice => {
    if (facts.personal === false) return { refuse: "needs the requester's own authorisation" };
    if (facts.unsteered === false) return { refuse: "another person's message joined this run: ask the requester to confirm" };
    if (op.tier === "read" && anyRepo && facts.visibility === "private" && facts.covered === false) return { refuse: "the repository is not connected to the organisation" };
    if (facts.personal === undefined) return { unknown: "whether the requester has authorised is not known" };
    if (facts.unsteered === undefined) return { unknown: "whether another person joined this run is not known" };
    if (op.tier === "read" && anyRepo && facts.visibility === "private" && facts.covered !== true) return { unknown: "whether the repository is connected to the organisation is not known" };
    return { use: "personal" };
  };
  // A read of one repository whose visibility is not known cannot be placed in a column.
  if (op.tier === "read" && anyRepo && facts.visibility === undefined && place.kind !== "repo_conversation" && place.kind !== "unattended") {
    const linked = place.kind === "internal_group" && place.linked.map((each) => each.toLowerCase()).includes(repo);
    if (!linked) return { unknown: "the repository's visibility is not known" };
  }
  const discovery = op.kind === "search" || op.kind === "discover";
  switch (place.kind) {
    case "public_only":
      return op.tier === "read" && facts.visibility === "public" ? { use: "anonymous" } : { refuse: "only verified public reads are available" };
    case "external_group":
      if (op.tier === "read" && (facts.visibility === "public" || (!anyRepo && op.kind === "search"))) return { use: "anonymous" };
      return { refuse: "nothing private and no writes in a chat with people from outside" };
    case "repo_conversation":
      if (anyRepo && repo !== place.repo.toLowerCase()) return { refuse: "a repository conversation acts only on its own repository" };
      // Any write there (low, or high under §6(b)) needs whoever asked to have write access to the repository, checked now.
      if (op.tier === "low" || op.tier === "high") {
        if (facts.writer === false) return { refuse: "whoever asked cannot write to this repository" };
        if (facts.writer === undefined) return { unknown: "whether whoever asked can write to this repository is not known" };
      }
      return { use: "installation" };
    case "unattended":
      if (op.tier === "high") return { refuse: "high-impact writes are never delegated" };
      if (discovery) return { refuse: "nothing is searched unattended" };
      // Low-impact writes only in the setter's own name, within what was delegated (§3.1, §4.4).
      if (place.chosen === undefined) return { unknown: "the credential chosen when it was set is not on record" };
      if (op.tier === "low") return place.chosen === "personal" ? personal() : { refuse: "unattended writes go only in the setter's own name" };
      return { use: place.chosen };
    case "internal_group":
      if (anyRepo && place.linked.map((each) => each.toLowerCase()).includes(repo) && op.tier === "read") return { use: "installation" };
      if (anyRepo && op.tier === "read" && facts.visibility === "public" && facts.publicContent && facts.member && facts.personal && facts.unsteered) return { use: "personal" };
      if (op.tier === "read" && (facts.visibility === "public" || (!anyRepo && op.kind === "search"))) return { use: "anonymous" };
      return personal();
    case "dm":
      if (op.tier === "read" && facts.visibility === "public" && facts.publicContent) {
        if (facts.covered) return { use: "installation" };
        if (facts.personal && facts.unsteered) return { use: "personal" };
      }
      if (op.tier === "read" && (facts.visibility === "public" || (!anyRepo && op.kind === "search"))) return { use: "anonymous" };
      return personal();
  }
}

// --- §11, the audit (step 1: shadow) ---

export type CallRecord = {
  entry: "brain" | "grant" | "sandbox" | "event" | "app";
  method: string;
  path: string;
  body?: unknown;
  /** Which credential really went with it ("token" where the caller did not say which kind). */
  credential: CredentialKind | "app" | "token";
  status?: number;
  /**
   * Where and for whom, from trusted context only (never from the request): what the expected decision rests on.
   * `repo`: the one repository a request with no repository in its path (a search) was confined to by the caller.
   * Used for the decision only; never logged.
   */
  context?: { place: Place; facts: CredentialFacts; repo?: string };
};

/**
 * What the log says of one call: metadata only (no query values, no bodies, no tokens, no names). Next to what really
 * went, what the policy would have decided: the operation, and the credential the table expects from trusted context
 * ("unknown" where there is no such context or a fact is missing). Nothing is refused on its account.
 */
export function shadowOf(call: CallRecord): Record<string, unknown> {
  const verdict = classify(call.method, call.path, call.body);
  // A search the caller confined to one repository is decided as of that repository (§3.1: by the repository it is of).
  const op = verdict.ok && verdict.op.repo === undefined && verdict.op.kind === "search" && call.context?.repo ? { ...verdict.op, repo: call.context.repo.toLowerCase() } : verdict.ok ? verdict.op : undefined;
  const expected: Choice | undefined = op && call.context ? credentialFor(op, call.context.place, call.context.facts) : undefined;
  const expectation = !verdict.ok
    ? { expected: "refuse", expected_why: verdict.why }
    : !expected
      ? { expected: "unknown", expected_why: "no trusted context given for this call" }
      : "use" in expected
        ? { expected: expected.use }
        : "refuse" in expected
          ? { expected: "refuse", expected_why: expected.refuse }
          : { expected: "unknown", expected_why: expected.unknown };
  const agrees = expectation.expected === "unknown" || call.credential === "token" ? null : "use" in (expected ?? {}) ? (expected as { use: string }).use === call.credential : false;
  return {
    github_policy: "shadow",
    entry: call.entry,
    method: call.method.toUpperCase(),
    route: verdict.ok ? verdict.op.route : verdict.route,
    kind: verdict.ok ? verdict.op.kind : null,
    tier: verdict.ok ? verdict.op.tier : null,
    place: call.context?.place.kind ?? null,
    credential: call.credential,
    ...expectation,
    // Whether what really went is what the table expects: null where that is not known; false where it would be refused.
    agrees,
    ...(call.status !== undefined ? { status: call.status } : {}),
  };
}
