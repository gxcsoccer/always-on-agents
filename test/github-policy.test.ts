/**
 * The one policy for calls to GitHub (RFC #257 §3–§4, step 1): operations by effect, GraphQL read coarsely, the one
 * credential table, and the shadow record.
 */
import { describe, expect, it } from "vitest";
import { classify, classifyGraphql, classifyRest, credentialFor, shadowOf, UNKNOWN_ROUTE, type Operation } from "../src/connectors/github-policy";

const op = (method: string, path: string, body?: unknown): Operation => {
  const found = classify(method, path, body);
  if (!found.ok) throw new Error(`not classified: ${found.why}`);
  return found.op;
};

describe("operations, by effect and not by path (§4.1)", () => {
  it.each([
    ["GET", "/repos/Acme/Core/pulls/5", undefined, "repo.read", "read"],
    ["GET", "/repos/acme/core/actions/runs/1/jobs?per_page=100", undefined, "repo.read", "read"],
    ["POST", "/repos/acme/core/issues/5/comments", { body: "x" }, "comment.create", "low"],
    ["POST", "/repos/acme/core/issues", { title: "x" }, "issue.create", "low"],
    ["POST", "/repos/acme/core/issues/5/labels", { labels: ["bug"] }, "labels.add", "low"],
    ["PATCH", "/repos/acme/core/issues/5", { title: "new" }, "issue.edit", "low"],
    ["PATCH", "/repos/acme/core/issues/5", { state: "closed" }, "issue.state", "high"],
    ["PATCH", "/repos/acme/core/pulls/5", { state: "open" }, "issue.state", "high"],
    ["POST", "/repos/acme/core/pulls/5/requested_reviewers", { reviewers: ["bob"] }, "reviewers.request", "low"],
    ["PUT", "/repos/acme/core/pulls/5/merge", { merge_method: "squash" }, "pull.merge", "high"],
    ["POST", "/repos/acme/core/actions/runs/9/rerun-failed-jobs", undefined, "actions.rerun_failed", "high"],
    ["DELETE", "/repos/acme/core/git/refs/heads/x", undefined, "ref.delete", "high"],
    // Any deletion is high, a comment's too (taking back our own is the executor's inverse operation, §5).
    ["DELETE", "/repos/acme/core/issues/comments/9", undefined, "comment.delete", "high"],
    ["POST", "/repos/acme/core/pulls", { title: "x", head: "h", base: "main", draft: true }, "pull.create_draft", "low"],
    ["HEAD", "/repos/acme/core/contents/secret/file.txt", undefined, "repo.read", "read"],
    ["HEAD", "/search/issues?q=x", undefined, "search", "read"],
    ["GET", "/repositories/42/issues/5", undefined, "repo.read", "read"],
    ["GET", "/search/repositories?q=x", undefined, "search", "read"],
    ["POST", "/app/installations/3/access_tokens", {}, "app.token", "app"],
  ])("%s %s is %s (%s)", (method, path, body, kind, tier) => {
    const found = op(method, path, body);
    expect(found.kind).toBe(kind);
    expect(found.tier).toBe(tier);
  });

  it("names the repository in lower case", () => expect(op("GET", "/repos/Acme/Core/issues/1").repo).toBe("acme/core"));

  it("tells the same review path apart by what its body asks", () => {
    expect(op("POST", "/repos/a/b/pulls/1/reviews", { event: "COMMENT", body: "x" })).toMatchObject({ kind: "review.comment", tier: "low" });
    expect(op("POST", "/repos/a/b/pulls/1/reviews", { event: "APPROVE" })).toMatchObject({ kind: "review.approve", tier: "high" });
    expect(op("POST", "/repos/a/b/pulls/1/reviews", { event: "REQUEST_CHANGES" })).toMatchObject({ kind: "review.request_changes", tier: "high" });
    expect(classifyRest("POST", "/repos/a/b/pulls/1/reviews", { event: "DISMISS" }).ok).toBe(false);
    // With no event GitHub makes a PENDING review, seen by its author only: not a comment.
    expect(op("POST", "/repos/a/b/pulls/1/reviews", { body: "x" })).toMatchObject({ kind: "review.pending", tier: "low" });
    // A body that cannot be read is not taken as anything.
    expect(classifyRest("POST", "/repos/a/b/pulls/1/reviews", undefined).ok).toBe(false);
    // Submitting a pending review says what it does, or is not classified.
    expect(op("POST", "/repos/a/b/pulls/1/reviews/3/events", { event: "APPROVE" })).toMatchObject({ kind: "review.approve", tier: "high" });
    expect(classifyRest("POST", "/repos/a/b/pulls/1/reviews/3/events", {}).ok).toBe(false);
  });

  it("takes only a draft pull request as a low-impact write", () => {
    expect(classifyRest("POST", "/repos/a/b/pulls", { title: "x", head: "h", base: "main" }).ok).toBe(false);
    expect(classifyRest("POST", "/repos/a/b/pulls", { draft: false }).ok).toBe(false);
    expect(classifyRest("POST", "/repos/a/b/pulls", undefined).ok).toBe(false);
  });

  it("knows a repository read by id, without a name", () => {
    expect(op("GET", "/repositories/42/pulls/5")).toMatchObject({ repoId: 42, route: "/repositories/{id}/…" });
    expect(op("GET", "/repositories/42/pulls/5").repo).toBeUndefined();
  });

  it("does not know a write it has no rule for, and an edit whose fields it cannot place", () => {
    expect(classifyRest("PUT", "/repos/a/b/collaborators/x").ok).toBe(false);
    expect(classifyRest("DELETE", "/repos/a/b").ok).toBe(false);
    expect(classifyRest("PATCH", "/repos/a/b/pulls/1", { base: "main" }).ok).toBe(false);
  });

  it("logs a route with the values taken out, and a fixed value for any path it does not know", () => {
    const found = classifyRest("PUT", "/repos/secret-org/secret-repo/collaborators/someone");
    expect(found.ok).toBe(false);
    expect(found.route).toBe(UNKNOWN_ROUTE);
    expect(classifyRest("GET", "/secret-org/some-file-name").route).toBe(UNKNOWN_ROUTE);
    expect(op("GET", "/repos/secret-org/secret-repo/issues/12").route).toBe("/repos/{repo}/…");
  });
});

describe("GraphQL, read coarsely (§4.1)", () => {
  it("takes one query, named or not, as a read", () => {
    expect(classifyGraphql("query Q($n: Int!) { repository(owner: \"a\", name: \"b\") { issue(number: $n) { title } } }")).toMatchObject({ ok: true, op: { kind: "graphql.query", tier: "read" } });
    expect(classifyGraphql("{ viewer { login } }")).toMatchObject({ ok: true, op: { tier: "read" } });
    // A field named like a keyword, inside a selection, is a field.
    expect(classifyGraphql("query { search(query: \"mutation\", type: ISSUE, first: 1) { issueCount } }")).toMatchObject({ ok: true });
    // Every escape the spec has.
    expect(classifyGraphql("query { search(query: \"\\\" \\\\ \\/ \\b \\f \\n \\r \\t \\u00e9 \\u{1F600}\") { issueCount } }")).toMatchObject({ ok: true, op: { tier: "read" } });
    // A surrogate pair, a supplementary character braced, and the last scalar value.
    expect(classifyGraphql("query { search(query: \"\\uD83D\\uDE00 \\u{1F600} \\u{10FFFF} \\uFFFF\") { issueCount } }")).toMatchObject({ ok: true, op: { tier: "read" } });
    // Line endings of every kind, comments, block strings, fragments, directives, lists and objects.
    expect(classifyGraphql("# a\r\nquery Q($n: [Int!]! = [1, 2]) @x {\r  repository(owner: \"a\", name: \"b\") { ...F @include(if: true) ... on Repository { id } }\r\n}\rfragment F on Repository { description(f: {a: [\"\"\"x\\\"\"\"y\"\"\"]}) }")).toMatchObject({ ok: true, op: { tier: "read" } });
  });

  it("places a mutation by its one known field", () => {
    expect(classifyGraphql("mutation($id: ID!) { addComment(input: {subjectId: $id, body: \"x\"}) { clientMutationId } }")).toMatchObject({ ok: true, op: { kind: "comment.create", tier: "low" } });
    expect(classifyGraphql("mutation { mergePullRequest(input: {pullRequestId: \"x\"}) { pullRequest { id } } }")).toMatchObject({ ok: true, op: { kind: "pull.merge", tier: "high" } });
  });

  it.each([
    ["two write fields, each allowed alone", "mutation { addComment(input: {}) { clientMutationId } addLabelsToLabelable(input: {}) { clientMutationId } }"],
    ["two operations", "query A { viewer { login } } mutation B { addComment(input: {}) { clientMutationId } }"],
    ["a subscription", "subscription { x }"],
    ["an alias at the top of a mutation", "mutation { c: addComment(input: {}) { clientMutationId } }"],
    ["a fragment spread at the top of a mutation", "mutation { ...F } fragment F on Mutation { addComment(input: {}) { clientMutationId } }"],
    ["an unknown mutation", "mutation { deleteRepository(input: {}) { clientMutationId } }"],
    ["text that cannot be read", "mutation { addComment(input: {body: \"unterminated }"],
    ["nothing", ""],
    ["a query with no selection set", "query"],
    ["a named query with no selection set", "query Q($a: Int)"],
    ["an unclosed selection set", "query { viewer { login }"],
    ["an argument with no value", "query { viewer(x:) { login } }"],
    ["a mutation hidden in an inline fragment", "mutation { ... on Mutation { addComment(input: {}) { clientMutationId } } }"],
    ["a string broken by a carriage return", "query { search(query: \"a\rb\") { issueCount } }"],
    ["a comment that ends at a carriage return, then a second operation", "query { viewer { login } } # x\rmutation { addComment(input: {}) { clientMutationId } }"],
    ["a character GraphQL does not allow", "query { viewer { login } } \u00a0"],
    ["a fragment named on", "query { ...on } fragment on on X { a }"],
    // Names every plain object carries are not mutations the table knows.
    ["an inherited name: constructor", "mutation { constructor { x } }"],
    ["an inherited name: toString", "mutation { toString }"],
    ["an inherited name: __proto__", "mutation { __proto__ { x } }"],
    ["an inherited name: hasOwnProperty", "mutation { hasOwnProperty(x: 1) { y } }"],
    // Escapes the spec does not have, and control characters in strings.
    ["an invalid escape", "query { search(query: \"a\\qb\") { issueCount } }"],
    ["a short unicode escape", "query { search(query: \"\\u12\") { issueCount } }"],
    ["a control character in a string", "query { search(query: \"a\u0001b\") { issueCount } }"],
    ["a code point beyond 10FFFF", "query { search(query: \"\\u{110000}\") { issueCount } }"],
    ["a surrogate written braced", "query { search(query: \"\\u{D800}\") { issueCount } }"],
    ["a lone leading surrogate", "query { search(query: \"\\uD83D\") { issueCount } }"],
    ["a leading surrogate followed by no trailing one", "query { search(query: \"\\uD83D\\u0041\") { issueCount } }"],
    ["a lone trailing surrogate", "query { search(query: \"\\uDE00\") { issueCount } }"],
    ["a control character in a block string", "query { search(query: \"\"\"a\u0001b\"\"\") { issueCount } }"],
  ])("does not classify %s", (_name, document) => expect(classifyGraphql(document).ok).toBe(false));

  it("routes POST /graphql through the document", () => {
    expect(classify("POST", "/graphql", { query: "{ viewer { login } }" })).toMatchObject({ ok: true, op: { tier: "read" } });
    expect(classify("POST", "/graphql", { query: 42 }).ok).toBe(false);
  });
});

describe("the one credential table (§3.1)", () => {
  const read = (repo: string) => ({ kind: "repo.read", tier: "read" as const, route: "", repo });
  const write = (repo: string) => ({ kind: "comment.create", tier: "low" as const, route: "", repo });
  const merge = (repo: string) => ({ kind: "pull.merge", tier: "high" as const, route: "", repo });

  it("reads a public repository anonymously in a chat not linked to it, and in a DM", () => {
    expect(credentialFor(read("a/b"), { kind: "dm" }, { visibility: "public" })).toEqual({ use: "anonymous" });
    expect(credentialFor(read("a/b"), { kind: "internal_group", linked: [] }, { visibility: "public" })).toEqual({ use: "anonymous" });
  });

  it("selects a personal public read only for the verified member of an unbound internal group", () => {
    const group = { kind: "internal_group" as const, linked: [] };
    const facts = { visibility: "public" as const, publicContent: true, member: true, personal: true, unsteered: true };
    expect(credentialFor(read("a/b"), group, facts)).toEqual({ use: "personal" });
    for (const key of ["member", "personal", "unsteered", "publicContent"]) {
      expect(credentialFor(read("a/b"), group, { ...facts, [key]: false })).toEqual({ use: "anonymous" });
    }
  });

  it("reads a chat's linked repository with that installation, and no other repository with it", () => {
    expect(credentialFor(read("a/b"), { kind: "internal_group", linked: ["A/B"] }, { visibility: "private" })).toEqual({ use: "installation" });
    // Another private repository in the same chat: the personal path and its conditions, never the installation.
    expect(credentialFor(read("a/c"), { kind: "internal_group", linked: ["a/b"] }, { visibility: "private", covered: true, personal: false })).toEqual({ refuse: expect.any(String) });
    expect(credentialFor(read("a/c"), { kind: "internal_group", linked: ["a/b"] }, { visibility: "private", covered: true, personal: true, unsteered: true })).toEqual({ use: "personal" });
  });

  it("never reaches for a stronger identity when the personal one cannot be used", () => {
    expect(credentialFor(read("a/b"), { kind: "dm" }, { visibility: "private", covered: true, personal: false })).toMatchObject({ refuse: expect.any(String) });
    expect(credentialFor(write("a/b"), { kind: "internal_group", linked: ["a/b"] }, { personal: false })).toMatchObject({ refuse: expect.any(String) });
  });

  it("does not use the requester's identity once another person's message joined the run", () => {
    expect(credentialFor(write("a/b"), { kind: "dm" }, { personal: true, unsteered: false })).toMatchObject({ refuse: expect.stringContaining("confirm") });
  });

  it("reads a private repository personally only where the organisation has connected it", () => {
    expect(credentialFor(read("a/b"), { kind: "dm" }, { visibility: "private", covered: false, personal: true, unsteered: true })).toMatchObject({ refuse: expect.stringContaining("connected") });
  });

  it("keeps a repository conversation to its own repository, and an external chat to public reads", () => {
    // A low-impact write there needs whoever asked to have write access, checked now; not known is not a yes.
    expect(credentialFor(write("a/b"), { kind: "repo_conversation", repo: "a/b" }, { writer: true })).toEqual({ use: "installation" });
    expect(credentialFor(write("a/b"), { kind: "repo_conversation", repo: "a/b" }, { writer: false })).toMatchObject({ refuse: expect.any(String) });
    expect(credentialFor(write("a/b"), { kind: "repo_conversation", repo: "a/b" }, {})).toMatchObject({ unknown: expect.any(String) });
    // A high-impact write there too (§6(b)): never without the asker's write access.
    expect(credentialFor(merge("a/b"), { kind: "repo_conversation", repo: "a/b" }, { writer: false })).toMatchObject({ refuse: expect.any(String) });
    expect(credentialFor(merge("a/b"), { kind: "repo_conversation", repo: "a/b" }, {})).toMatchObject({ unknown: expect.any(String) });
    expect(credentialFor(merge("a/b"), { kind: "repo_conversation", repo: "a/b" }, { writer: true })).toEqual({ use: "installation" });
    expect(credentialFor(write("a/c"), { kind: "repo_conversation", repo: "a/b" }, {})).toMatchObject({ refuse: expect.any(String) });
    expect(credentialFor(read("a/b"), { kind: "external_group" }, { visibility: "private" })).toMatchObject({ refuse: expect.any(String) });
    expect(credentialFor(read("a/b"), { kind: "external_group" }, { visibility: "public" })).toEqual({ use: "anonymous" });
  });

  it("never delegates a high-impact write to something unattended, and keeps the credential chosen at set time", () => {
    expect(credentialFor(merge("a/b"), { kind: "unattended", chosen: "personal" }, {})).toMatchObject({ refuse: expect.any(String) });
    expect(credentialFor(read("a/b"), { kind: "unattended", chosen: "installation" }, {})).toEqual({ use: "installation" });
  });

  it("searches nothing unattended, and writes unattended only in the setter's own name", () => {
    const search = { kind: "search", tier: "read" as const, route: "" };
    expect(credentialFor(search, { kind: "unattended", chosen: "installation" }, {})).toMatchObject({ refuse: expect.any(String) });
    expect(credentialFor(write("a/b"), { kind: "unattended", chosen: "installation" }, {})).toMatchObject({ refuse: expect.any(String) });
    expect(credentialFor(write("a/b"), { kind: "unattended", chosen: "personal" }, { personal: true, unsteered: true })).toEqual({ use: "personal" });
  });

  it("compares an unattended read only with the credential on record from when it was set", () => {
    expect(credentialFor(read("a/b"), { kind: "unattended" }, { visibility: "private" })).toMatchObject({ unknown: expect.stringContaining("not on record") });
    expect(credentialFor({ kind: "search", tier: "read", route: "" }, { kind: "unattended" }, {})).toMatchObject({ refuse: expect.any(String) });
  });

  it("says unknown, never a guess, where a fact the cell rests on is missing", () => {
    // A private repository whose connection to the organisation is not verified.
    expect(credentialFor(read("a/b"), { kind: "dm" }, { visibility: "private", personal: true, unsteered: true })).toMatchObject({ unknown: expect.stringContaining("connected") });
    // Visibility not known.
    expect(credentialFor(read("a/b"), { kind: "dm" }, { personal: true, unsteered: true, covered: true })).toMatchObject({ unknown: expect.any(String) });
    // Whether the requester has authorised, or whether the run was steered, not known.
    expect(credentialFor(write("a/b"), { kind: "dm" }, { unsteered: true })).toMatchObject({ unknown: expect.any(String) });
    expect(credentialFor(write("a/b"), { kind: "dm" }, { personal: true })).toMatchObject({ unknown: expect.any(String) });
    // A repository named by id only: whether it is linked here is not known from the request.
    expect(credentialFor({ kind: "repo.read", tier: "read", route: "", repoId: 4 }, { kind: "internal_group", linked: ["a/b"] }, {})).toMatchObject({ unknown: expect.any(String) });
  });
});

describe("the shadow record (§11, step 1)", () => {
  it("says what the policy would decide, with metadata only", () => {
    const record = shadowOf({ entry: "grant", method: "post", path: "/repos/acme/core/issues/5/comments", body: { body: "private words" }, credential: "personal", status: 201 });
    expect(record).toMatchObject({ github_policy: "shadow", entry: "grant", method: "POST", route: "/repos/{repo}/issues/{n}/comments", kind: "comment.create", tier: "low", credential: "personal", status: 201 });
    expect(JSON.stringify(record)).not.toMatch(/private words|acme|core/);
  });

  it("without trusted context, expects nothing: unknown", () => {
    expect(shadowOf({ entry: "brain", method: "GET", path: "/repos/a/b/issues/1", credential: "anonymous" })).toMatchObject({ expected: "unknown", agrees: null, place: null });
  });

  it("with trusted context, sets the credential that went next to the one the table expects", () => {
    const linked = { place: { kind: "internal_group" as const, linked: ["a/b"] }, facts: { visibility: "private" as const } };
    expect(shadowOf({ entry: "brain", method: "GET", path: "/repos/a/b/issues/1", credential: "installation", context: linked })).toMatchObject({ place: "internal_group", expected: "installation", agrees: true });
    expect(shadowOf({ entry: "brain", method: "GET", path: "/repos/a/b/issues/1", credential: "personal", context: linked })).toMatchObject({ expected: "installation", agrees: false });
    // The table would refuse: what went disagrees, whatever it was.
    const outside = { place: { kind: "external_group" as const }, facts: { visibility: "private" as const } };
    expect(shadowOf({ entry: "brain", method: "GET", path: "/repos/a/b/issues/1", credential: "installation", context: outside })).toMatchObject({ expected: "refuse", agrees: false });
    // A token of a kind not named: not known whether it agrees.
    expect(shadowOf({ entry: "brain", method: "GET", path: "/repos/a/b/issues/1", credential: "token", context: linked })).toMatchObject({ agrees: null });
  });

  it("decides a search the caller confined to one repository as of that repository, and never logs which", () => {
    const linked = { place: { kind: "internal_group" as const, linked: ["acme/core"] }, facts: { visibility: "private" as const }, repo: "acme/core" };
    const search = shadowOf({ entry: "brain", method: "GET", path: "/search/issues", credential: "installation", context: linked });
    expect(search).toMatchObject({ kind: "search", place: "internal_group", expected: "installation", agrees: true });
    expect(JSON.stringify(search)).not.toMatch(/acme|core/);
    const timer = shadowOf({ entry: "brain", method: "GET", path: "/search/issues", credential: "installation", context: { ...linked, place: { kind: "unattended", chosen: "installation" } } });
    expect(timer).toMatchObject({ place: "unattended", expected: "refuse", agrees: false });
  });

  it("marks what enforcement would refuse", () => {
    const record = shadowOf({ entry: "sandbox", method: "DELETE", path: "/repos/acme/core", credential: "installation" });
    expect(record).toMatchObject({ expected: "refuse", kind: null, route: UNKNOWN_ROUTE, agrees: false });
    expect(JSON.stringify(record)).not.toMatch(/acme|core/);
  });

  it.each([
    ["HEAD", "/repos/acme/core/contents/sekrit-plan.md"],
    ["GET", "/repos/acme/core/git/ref/heads/sekrit-branch"],
    ["PUT", "/repos/acme/core/contents/sekrit-plan.md"],
    ["DELETE", "/repos/acme/core/issues/5/labels/sekrit-label"],
    ["GET", "/orgs/acme/teams/sekrit-team/members"],
    ["GET", "/users/sekrit-login"],
    ["GET", "/orgs/sekrit-org/repos"],
    ["POST", "/repos/acme/core/actions/workflows/sekrit.yml/dispatches"],
    ["DELETE", "/repos/acme/core/git/refs/heads/sekrit-branch"],
    ["GET", "/sekrit/anything/at/all"],
    ["PATCH", "/repos/acme/core/pulls/sekrit"],
  ])("puts no part of the path's own words in the log: %s %s", (method, path) => {
    const line = JSON.stringify(shadowOf({ entry: "sandbox", method, path, credential: "installation", status: 200 }));
    expect(line).not.toMatch(/sekrit|acme|core/);
  });
});

describe("the one way out to api.github.com (step 1: no behaviour change)", async () => {
  const { githubFetch } = await import("../src/connectors/github-call");
  const { vi, afterEach } = await import("vitest");
  afterEach(() => vi.unstubAllGlobals());

  it("sends exactly what it was given and hands back GitHub's answer, logging metadata only", async () => {
    const seen: { url: string; init?: RequestInit }[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => (seen.push({ url, init }), new Response("{}", { status: 201 })));
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const init = { method: "POST", headers: { authorization: "Bearer t" }, body: JSON.stringify({ body: "private words" }) };
    const answer = await githubFetch("https://api.github.com/repos/acme/core/issues/5/comments", init, { entry: "grant", credential: "personal" });
    expect(answer.status).toBe(201);
    expect(seen).toEqual([{ url: "https://api.github.com/repos/acme/core/issues/5/comments", init }]);
    const lines = log.mock.calls.map((each) => String(each[0])).filter((each) => each.includes("github_policy"));
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({ github_policy: "shadow", kind: "comment.create", tier: "low", credential: "personal", status: 201 });
    expect(lines[0]).not.toMatch(/private words|acme|Bearer/);
    log.mockRestore();
  });

  it("passes any other address straight through, unlogged", async () => {
    vi.stubGlobal("fetch", async () => new Response("ok"));
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    await githubFetch("https://github.com/acme/core.git/info/refs", undefined, { entry: "sandbox" });
    expect(log.mock.calls.filter((each) => String(each[0]).includes("github_policy"))).toHaveLength(0);
    log.mockRestore();
  });

  it("tells an anonymous call from one with a token where the caller did not say", async () => {
    vi.stubGlobal("fetch", async () => new Response("[]"));
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    await githubFetch("https://api.github.com/repos/a/b/pulls", { headers: {} }, { entry: "brain" });
    await githubFetch("https://api.github.com/repos/a/b/pulls", { headers: { authorization: "Bearer x" } }, { entry: "brain" });
    const credentials = log.mock.calls.map((each) => String(each[0])).filter((each) => each.includes("github_policy")).map((each) => JSON.parse(each).credential);
    expect(credentials).toEqual(["anonymous", "token"]);
    log.mockRestore();
  });

  it("never fails a call because of the log", async () => {
    vi.stubGlobal("fetch", async () => new Response("{}"));
    const log = vi.spyOn(console, "log").mockImplementation(() => { throw new Error("log broke"); });
    await expect(githubFetch("https://api.github.com/user", undefined, { entry: "brain" })).resolves.toBeInstanceOf(Response);
    log.mockRestore();
  });
});
