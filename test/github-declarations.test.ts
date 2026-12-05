import { describe, expect, it, vi } from "vitest";
import { declarationBundles } from "../src/agent.config";
import { compileCatalog } from "../src/connectors/declarations/compile";
import type { AdapterPorts, Binding, Connection, Ctx, Frozen, Tool, Trigger } from "../src/connectors/declarations";
import { toolsOn } from "../src/connectors";
import { CAPABILITIES, TOKEN_PERMISSIONS, WATCH_EVENTS, watchRequirements } from "../src/connectors/github-capabilities";
import { githubRegistration, githubPublicTools, githubRequestDeclaration, githubDeclarationTier, githubPins, githubApiAction } from "../src/connectors/github-declarations";
import { githubProbe } from "../src/connectors/github-probe";
import { githubConnector } from "../src/connectors/github";
import { classify, type Tier } from "../src/connectors/github-policy";
import type { ToolContext } from "../src/connectors/types";
import type { Env } from "../src/env";

const declarations = githubRegistration.bundle.declarations;
const connection = declarations.find((d): d is Connection => d.kind === "connection")!;
const actions = declarations.filter((d): d is Tool => d.kind === "tool");
const triggers = declarations.filter((d): d is Trigger => d.kind === "trigger");
const repo = "sample/repo";
const path = "/repos/" + repo;
const ports: AdapterPorts = { provider: vi.fn(async () => { throw Error("unexpected provider call"); }) };
const ctx = {} as Ctx, account = {} as Frozen;
const contracts = { read: "read", low: "lowWrite", high: "proposeHighWrite", subscribe: "trigger", app: "connection" } as const;

describe("GitHub declaration catalogue", () => {
  it("compiles five declaration kinds and pins the same digest across set permutations", async () => {
    const entry = (await compileCatalog(declarationBundles)).bundles.find(b => b.bundle.connector === "github")!;
    expect(new Set(entry.bundle.declarations.map(d => d.kind)).size).toBe(5);
    const bundle = structuredClone(githubRegistration.bundle);
    for (const d of bundle.declarations) {
      if ("needs" in d) d.needs.reverse();
      if ("identities" in d) d.identities.reverse();
      if (d.kind === "connection") d.requirements.reverse();
      if (d.kind === "tool" && d.tier === "proposeHighWrite") d.routes.reverse();
    }
    const reordered = await compileCatalog([{ ...githubRegistration, bundle }]);
    expect(reordered.bundles[0].digest).toBe(entry.digest);
    expect(entry.adapterDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(entry.bundle.declarations.filter(d => d.kind === "tool" && d.tier === "proposeHighWrite").every(d => !("execute" in d))).toBe(true);
  });

  it("keeps all public tools and their original schemas and maps controls to the right kind", () => {
    const names = ["github_read", "github_api", "github_create_issue", "github_comment", "github_undo", "github_ready_pr",
      "github_request_reviewers", "github_disconnect", "github_unlink_chat", "github_watch_repo", "github_ci_follow"];
    const publicTools = githubPublicTools();
    expect(publicTools.map(p => p.tool.name)).toEqual(names);
    for (const { tool, declaration } of publicTools) {
      expect(tool).toBe(githubConnector.tools!.find(old => old.name === tool.name));
      expect(declaration.keys.length).toBeGreaterThan(0);
      for (const key of declaration.keys) expect(declarations.some(d => d.kind === declaration.kind && d.key === key)).toBe(true);
    }
    expect(publicTools.find(p => p.tool.name === "github_api")!.tool.parameters).toMatchObject({
      method: { enum: ["GET", "POST", "PATCH", "PUT", "DELETE"] }, body: { type: ["string", "null"] },
    });
    expect(publicTools.find(p => p.tool.name === "github_watch_repo")!.declaration.kind).toBe("trigger");
    expect(publicTools.find(p => p.tool.name === "github_disconnect")!.declaration.kind).toBe("connection");
  });

  it("keeps runtime dispatch, response and public schema identical with the catalogue present or absent", async () => {
    const deployment = declarationBundles as (typeof githubRegistration)[];
    const dispatch = async () => {
      const tool = toolsOn({} as Env, "github").find(t => t.name === "github_api")!;
      const response = await tool.run({ delegated: {} } as ToolContext, { method: "DELETE", repo, path: path + "/git/refs/test" });
      return { response, schema: tool.parameters };
    };
    const withCatalogue = await dispatch();
    const previous = deployment.splice(0);
    try {
      expect(await dispatch()).toEqual(withCatalogue);
      expect(withCatalogue.response).toEqual({ error: expect.stringContaining("reminder only reads") });
    } finally { deployment.push(...previous); }
  });

  it("maps every classifier tier, including internal subscriptions and installation operations", () => {
    for (const [tier, contract] of Object.entries(contracts)) expect(githubDeclarationTier(tier as Tier)).toBe(contract);
    expect(githubRequestDeclaration("GET", "/app")).toEqual({ operation: "app", contract: "connection" });
    expect(githubRequestDeclaration("POST", "/graphql", { query: "{ viewer { login } }" })?.contract).toBe("read");
    expect(githubRequestDeclaration("POST", "/graphql", { query: "mutation { createCommitOnBranch { commit { oid } } }" })?.contract).toBe("proposeHighWrite");
    expect(githubRequestDeclaration("POST", "/not-a-route")).toBeUndefined();
  });

  it.each([
    ["GET", "/issues/1", null, "github_api"], ["POST", "/issues", { title: "a", body: "b" }, "github_create_issue"],
    ["POST", "/issues/1/comments", { body: "a" }, "github_comment"], ["POST", "/issues/1/labels", { labels: ["x"] }, "labels.add"],
    ["DELETE", "/issues/1/labels/x", null, "labels.remove"], ["POST", "/issues/1/assignees", { assignees: ["x"] }, "assignees.add"],
    ["DELETE", "/issues/1/assignees", { assignees: ["x"] }, "assignees.remove"], ["PATCH", "/issues/1", { state: "closed" }, "issue.state"],
    ["PUT", "/pulls/1/merge", {}, "pull.merge"], ["POST", "/pulls/1/reviews", { event: "APPROVE" }, "review.approve"],
    ["POST", "/pulls/1/reviews", { event: "REQUEST_CHANGES", body: "change" }, "review.request_changes"],
  ] as const)("uses the shipped API route for %s %s", (method, suffix, body, key) => {
    const found = classify(method, path + suffix, body);
    expect(found.ok).toBe(true);
    expect(githubApiAction(repo, method, path + suffix, body)).toBe(key);
    expect(githubApiAction(repo, method.toLowerCase(), path + suffix, JSON.stringify(body))).toBe(key);
    expect(actions.find(action => action.key === key)!.tier).toBe(found.ok && contracts[found.op.tier]);
    expect(githubPublicTools().find(p => p.tool.name === "github_api")!.declaration.keys).toContain(key);
  });

  it("leaves classified but unsupported actions unavailable through the public API", () => {
    for (const [method, suffix, body] of [
      ["DELETE", "/git/refs/heads/old", {}], ["POST", "/releases", {}], ["PATCH", "/issues/3", { state: "open" }],
    ] as const) {
      expect(githubRequestDeclaration(method, path + suffix, body)?.contract).toBe("proposeHighWrite");
      expect(githubApiAction(repo, method, path + suffix, body)).toBeUndefined();
    }
    expect(githubApiAction(repo, "POST", "/graphql", { query: "mutation { mergePullRequest { clientMutationId } }" })).toBeUndefined();
  });

  it("preserves classifier tiers even for effects served by another entry point", () => {
    const cases: [Tier, string, string, unknown?][] = [
      ["read","GET","/search/issues"], ["read","GET","/user/repos"], ["read","GET","/users/sample"], ["read","GET","/orgs/sample/teams/core"],
      ["read","HEAD",path], ["read","GET","/repositories/1"], ["app","POST","/app/installations/1/access_tokens"],
      ["low","PATCH",path+"/issues/comments/1"], ["high","DELETE",path+"/issues/comments/1"], ["low","PUT",path+"/issues/1/labels"],
      ["low","PATCH",path+"/issues/1",{title:"test"}], ["low","POST",path+"/pulls/1/requested_reviewers"],
      ["low","DELETE",path+"/pulls/1/requested_reviewers"], ["low","POST",path+"/pulls/1/comments"],
      ["low","POST",path+"/pulls/1/reviews",{}], ["low","POST",path+"/pulls/1/reviews/2/events",{event:"COMMENT"}],
      ["low","POST",path+"/pulls",{draft:true}], ["high","POST",path+"/actions/runs/1/rerun-failed-jobs"],
      ["high","POST",path+"/actions/runs/1/rerun"], ["high","POST",path+"/actions/jobs/1/rerun"],
      ["high","POST",path+"/actions/workflows/build/dispatches"],
    ];
    for (const [tier, method, route, body] of cases)
      expect(githubRequestDeclaration(method, route, body)?.contract, method + " " + route).toBe(contracts[tier]);
    const mutations = {
      low: ["addComment","addLabelsToLabelable","removeLabelsFromLabelable","addAssigneesToAssignable",
        "removeAssigneesFromAssignable","requestReviews","markPullRequestReadyForReview","convertPullRequestToDraft"],
      high: ["createCommitOnBranch","mergePullRequest","closeIssue","reopenIssue","closePullRequest","reopenPullRequest"],
    } as const;
    for (const tier of ["low","high"] as const) for (const field of mutations[tier]) {
      expect(githubRequestDeclaration("POST", "/graphql", { query: "mutation { " + field + " { clientMutationId } }" })?.contract).toBe(contracts[tier]);
    }
  });

  it("contains every deployed token and capability requirement, including conditional watch facts", () => {
    const needs = new Map(connection.requirements.map(n => [n.key, n]));
    for (const [use, permissions] of Object.entries(TOKEN_PERMISSIONS))
      expect(needs.get("token." + use)).toMatchObject({ events: [], permissions, when: "usesInstallation" });
    for (const [use, cap] of Object.entries(CAPABILITIES))
      expect(needs.get("cap." + use)).toMatchObject({ events: "event" in cap && cap.event ? [cap.event] : [], permissions: cap.permissions });
    for (const kind of Object.keys(WATCH_EVENTS) as (keyof typeof WATCH_EVENTS)[]) {
      const trigger = triggers.find(t => t.key === "watch." + kind)!;
      expect(trigger.source === "event" && trigger.event).toBe(WATCH_EVENTS[kind].event);
      for (const hook of [false, true]) for (const privateRead of [false, true]) {
        const included = trigger.needs.map(k => needs.get(k)!).filter(n =>
          n.when === "usesInstallationWebhook" ? !hook : n.when === "usesPrivateInstallationRead" && privateRead);
        const expected = watchRequirements(kind, hook, privateRead);
        expect(included.flatMap(n => n.events)).toEqual(expected.event ? [expected.event] : []);
        expect(Object.assign({}, ...included.map(n => n.permissions))).toEqual(expected.permissions);
      }
    }
  });

  it("keeps the timer's original validator, read capability and fingerprint implementation", async () => {
    const probe = { connector: "github", repository: repo, resources: [{ path: path + "/issues/4", fields: ["state"], last: false }] };
    for (const t of triggers.filter(t => t.source === "schedule")) expect(t.changeProbe?.readTool).toBe(githubProbe.readTool);
    const pin = githubPins.validateProbe;
    const invoke = () => pin.forOwner(async (validate, _, readTool) => readTool === githubProbe.readTool && validate(probe));
    expect(await pin.binding.run(invoke(), probe, "github_api")).toBe(true);
    expect(await pin.binding.run(invoke(), probe, "github_comment")).toBe(false);
    const fingerprint = githubPins.probeFingerprint;
    const owner = fingerprint.forOwner(async native => {
      expect(native).toBe(githubProbe.fingerprint);
      return native({} as Parameters<typeof native>[0], probe);
    });
    expect(await fingerprint.binding.run(owner, probe)).toBeUndefined();
  });

  it("rejects unowned, reused, wrong-slot and JSON-shaped invocations and never enters a generic provider", async () => {
    const low = githubPins.github_comment, read = githubPins.github_api;
    const send = githubRegistration.bindings.find((b): b is Extract<Binding, {slot:"send"}> => b.slot === "send")!;
    const owner = low.forOwner(async native => {
      expect(native).toBe(githubConnector.tools!.find(t => t.name === "github_comment")!.run);
      return { outcome: "refused", evidence: [] };
    });
    await expect(low.binding.run(ports, ctx, account, {}, "call")).rejects.toThrow(/owner/);
    await expect(read.binding.run(owner, ctx, account, {}, "call")).rejects.toThrow(/owner/);
    for (const fake of [owner, ports, { ticket: "claimed" }, "claimed", null])
      expect(await send.run(fake as AdapterPorts, { id: "op", ticket: "claimed" })).toEqual({ outcome: "refused", evidence: [] });
    await expect(owner.provider("send", {})).rejects.toThrow();
    expect(await low.binding.run(owner, ctx, account, {}, "call")).toEqual({ outcome: "refused", evidence: [] });
    await expect(low.binding.run(owner, ctx, account, {}, "call")).rejects.toThrow(/owner/);
    const invalid = read.forOwner(async readOnly => { await readOnly({} as ToolContext, { method: "POST", path, repo }); return null; });
    await expect(read.binding.run(invalid, ctx, account, {}, "call")).rejects.toThrow(/repository read/);
    expect(ports.provider).not.toHaveBeenCalled();
  });
});
