/**
 * The one policy for calls to GitHub (RFC #257 §3–§4, step 1): operations by effect, GraphQL read coarsely, the one
 * credential table, and the shadow record.
 */
import { describe, expect, it } from "vitest";
import { classify, classifyGraphql, classifyRest, credentialFor, shadowOf, type Operation } from "../src/connectors/github-policy";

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
  });

  it("does not know a write it has no rule for, and an edit whose fields it cannot place", () => {
    expect(classifyRest("PUT", "/repos/a/b/collaborators/x").ok).toBe(false);
    expect(classifyRest("DELETE", "/repos/a/b").ok).toBe(false);
    expect(classifyRest("PATCH", "/repos/a/b/pulls/1", { base: "main" }).ok).toBe(false);
  });

  it("logs a route with the values taken out", () => {
    const found = classifyRest("PUT", "/repos/secret-org/secret-repo/collaborators/someone");
    expect(found.ok).toBe(false);
    expect(found.route).not.toMatch(/secret/);
    expect(op("GET", "/repos/secret-org/secret-repo/issues/12").route).toBe("/repos/{repo}/…");
  });
});

describe("GraphQL, read coarsely (§4.1)", () => {
  it("takes one query, named or not, as a read", () => {
    expect(classifyGraphql("query Q($n: Int!) { repository(owner: \"a\", name: \"b\") { issue(number: $n) { title } } }")).toMatchObject({ ok: true, op: { kind: "graphql.query", tier: "read" } });
    expect(classifyGraphql("{ viewer { login } }")).toMatchObject({ ok: true, op: { tier: "read" } });
    // A field named like a keyword, inside a selection, is a field.
    expect(classifyGraphql("query { search(query: \"mutation\", type: ISSUE, first: 1) { issueCount } }")).toMatchObject({ ok: true });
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
    expect(credentialFor(write("a/b"), { kind: "repo_conversation", repo: "a/b" }, {})).toEqual({ use: "installation" });
    expect(credentialFor(write("a/c"), { kind: "repo_conversation", repo: "a/b" }, {})).toMatchObject({ refuse: expect.any(String) });
    expect(credentialFor(read("a/b"), { kind: "external_group" }, { visibility: "private" })).toMatchObject({ refuse: expect.any(String) });
    expect(credentialFor(read("a/b"), { kind: "external_group" }, { visibility: "public" })).toEqual({ use: "anonymous" });
  });

  it("never delegates a high-impact write to something unattended, and keeps the credential chosen at set time", () => {
    expect(credentialFor(merge("a/b"), { kind: "unattended", chosen: "personal" }, {})).toMatchObject({ refuse: expect.any(String) });
    expect(credentialFor(read("a/b"), { kind: "unattended", chosen: "installation" }, {})).toEqual({ use: "installation" });
  });
});

describe("the shadow record (§11, step 1)", () => {
  it("says what the policy would decide, with metadata only", () => {
    const record = shadowOf({ entry: "grant", method: "post", path: "/repos/acme/core/issues/5/comments", body: { body: "private words" }, credential: "personal", status: 201 });
    expect(record).toMatchObject({ github_policy: "shadow", entry: "grant", method: "POST", route: "/repos/{repo}/issues/{n}/comments", kind: "comment.create", tier: "low", would: "classify", credential: "personal", status: 201 });
    expect(JSON.stringify(record)).not.toMatch(/private words|acme|core/);
  });

  it("marks what enforcement would refuse", () => {
    const record = shadowOf({ entry: "sandbox", method: "DELETE", path: "/repos/acme/core", credential: "installation" });
    expect(record).toMatchObject({ would: "refuse", kind: null });
    expect(JSON.stringify(record)).not.toMatch(/acme|core/);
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
