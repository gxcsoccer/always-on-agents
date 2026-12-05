import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { bindOnceApproval, type ApprovalScope } from "../src/brain/once-approvals";
import { BrainStore } from "../src/brain/store";
import { describe, expect, it, vi } from "vitest";
import {
  comparePolicy,
  evaluatePolicy,
  type PolicyInput,
  type Route,
  type Rule,
} from "../src/connector-policy";
import type { Policy, Tier } from "../src/connectors/declarations";

const caller: Route = { via: "callerReply", as: "personalOAuth" };
const provider: Route = { via: "providerReply", as: "installation" };
const call = "frozen-call";
const rule = (mode: Policy): Rule => ({ mode, revision: "v1", via: ["callerReply", "providerReply"] });
const input = (tier: Tier, mode: Policy): PolicyInput => ({
  call,
  tier,
  routes: [caller, provider],
  steering: "own",
  originalCaller: true,
  owner: "eligible",
  rules: { tool: rule(mode) },
});
const modes: Policy[] = ["never", "once", "always", "auto", "steered"];
const tiers: Tier[] = ["read", "lowWrite", "proposeHighWrite"];

describe("policy composition on a frozen call", () => {
  for (const tier of tiers)
    for (const mode of modes) {
      it(tier + " / " + mode, () => {
        const at = input(tier, mode);
        const high = tier === "proposeHighWrite";
        const optionalWait = ["once", "always", "auto"].includes(mode);
        const expected = [...(high ? ["effect"] : []), ...(optionalWait ? ["tool"] : [])];
        const result = evaluatePolicy(at);
        expect(result.pending.map((h) => h.origin)).toEqual(expected);
        expect(result.decision).toBe(expected.length ? "wait" : "allow");
        expect(evaluatePolicy({ ...at, receipt: { call: "other-call", ...caller } }).decision).toBe(
          result.decision,
        );
        expect(evaluatePolicy({ ...at, receipt: { call, ...caller } }).decision).toBe("allow");
        const steered = { ...at, steering: "other" as const };
        if (mode === "steered") {
          expect(evaluatePolicy(steered).decision).toBe("wait");
          expect(evaluatePolicy({ ...steered, originalCaller: false }).decision).toBe("refuse");
          expect(evaluatePolicy({ ...steered, receipt: { call, ...provider } }).decision).toBe("wait");
          expect(evaluatePolicy({ ...steered, receipt: { call, ...caller } }).decision).toBe("allow");
        }
        if (mode === "auto") {
          for (const verdict of ["human", "failed"] as const) {
            expect(
              evaluatePolicy({ ...at, model: { tool: { call, revision: "v1", verdict } } }).decision,
            ).toBe("wait");
            expect(
              evaluatePolicy({ ...at, routes: [], model: { tool: { call, revision: "v1", verdict } } })
                .decision,
            ).toBe("refuse");
          }
          expect(
            evaluatePolicy({ ...at, model: { tool: { call, revision: "v0", verdict: "waive" } } }).decision,
          ).toBe("wait");
          expect(
            evaluatePolicy({ ...at, model: { tool: { call, revision: "v1", verdict: "waive" } } }).decision,
          ).toBe(high ? "wait" : "allow");
        }
      });
    }

  it("keeps every outstanding layer and checks route plus executor, with no path around a veto", () => {
    const at = input("proposeHighWrite", "always");
    at.rules.deployment = rule("once");
    at.rules.agent = { ...rule("auto"), via: ["providerReply"] };
    at.rules.workflow = rule("always");
    const first = evaluatePolicy(at);
    expect(first.pending.map((h) => h.origin)).toEqual(["effect", "tool", "deployment", "agent", "workflow"]);
    expect(first.versions).toEqual({
      effect: "1",
      tool: "v1",
      deployment: "v1",
      agent: "v1",
      workflow: "v1",
    });
    for (const wrong of [caller, { ...provider, as: "personalOAuth" as const }]) {
      expect(evaluatePolicy({ ...at, receipt: { call, ...wrong } }).decision).toBe("wait");
    }
    expect(evaluatePolicy({ ...at, receipt: { call, ...provider } }).decision).toBe("allow");
    at.rules.workflow = { ...rule("always"), via: ["callerReply"] };
    expect(evaluatePolicy(at).refusals).toContain("no_common_route");
    for (const layer of ["tool", "deployment", "agent", "workflow"] as const) {
      const vetoed = evaluatePolicy({
        ...at,
        receipt: { call, ...provider },
        rules: { tool: rule("never"), [layer]: { ...rule("never"), deny: true } },
      });
      expect(vetoed.refusals).toContain(layer);
      expect(evaluatePolicy({ ...input("read", "never"), previous: vetoed }).decision).toBe("refuse");
    }
  });

  it("cannot drop a pending obligation on refresh or use a stale model waiver for another call", () => {
    const at = input("lowWrite", "always");
    at.rules.tool.via = ["callerReply"];
    const held = evaluatePolicy(at);
    const now = { ...at, previous: held, rules: { tool: { ...rule("never"), revision: "v2" } } };
    expect(evaluatePolicy(now).pending).toEqual(held.pending);
    expect(evaluatePolicy({ ...now, receipt: { call, ...provider } }).decision).toBe("wait");
    expect(evaluatePolicy({ ...now, receipt: { call, ...caller } }).decision).toBe("allow");
    expect(evaluatePolicy({ ...now, call: "other-call" }).pending).toEqual([]);
    expect(
      evaluatePolicy({
        ...input("read", "auto"),
        model: { tool: { call: "other-call", revision: "v1", verdict: "waive" } },
      }).decision,
    ).toBe("wait");
    expect(evaluatePolicy({ ...at, rules: { tool: { ...rule("always"), via: [] } } }).decision).toBe(
      "refuse",
    );
    expect(
      evaluatePolicy({ ...input("proposeHighWrite", "never"), routes: [{ ...caller, as: "anonymous" }] })
        .decision,
    ).toBe("refuse");
  });

  it("reports only a disagreement and never includes an invocation identifier", () => {
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const shadow = evaluatePolicy(input("lowWrite", "always"));
      comparePolicy("lowWrite", "wait", shadow);
      expect(log).not.toHaveBeenCalled();
      comparePolicy("lowWrite", "allow", shadow);
      expect(log).toHaveBeenCalledOnce();
      expect(JSON.parse(log.mock.calls[0][0])).toEqual({
        connector_policy: "shadow",
        tier: "lowWrite",
        live: "allow",
        shadow: "wait",
        waits: ["tool"],
        refusals: [],
      });
    } finally {
      log.mockRestore();
    }
  });
});

describe("durable once approvals", () => {
  const entry = { issuer: "local", realm: "realm", subject: "member" };
  const base: ApprovalScope = {
    ctx: { tenant: "tenant", agent: "agent", entry, person: null, event: "first", trace: "trace", place: "place", resource: "resource", definitionDigest: "definition" },
    conversation: "conversation", tool: "item.read", revision: 1,
    executor: { kind: "personalOAuth", entry, connector: "sample", account: "account", grant: "grant", generation: "1",
      place: "place", resource: "resource", basisRevision: "basis" },
  };
  const approved = { ...caller, call: "first", evidence: "human-decision" };
  it("reuses only the verified optional gate across calls and object restarts", async () => {
    await runInDurableObject(env.BRAIN.getByName("test:user:" + crypto.randomUUID()), async (_, state) => {
      const run = (scope: ApprovalScope, fields: Partial<PolicyInput> = {}) =>
        evaluatePolicy({ ...input("read", "once"), call: scope.ctx.event, ...fields, once: bindOnceApproval(new BrainStore(state), scope) });
      const next = { ...base, ctx: { ...base.ctx, event: "next" } };
      expect(run(base).decision).toBe("wait");
      for (const receipt of [{ ...approved, call: "other" }, { ...approved, evidence: "" }]) {
        run(base, { receipt });
        expect(run(next).decision).toBe("wait");
      }
      run(base, { owner: "refused", receipt: approved });
      run(base, { tier: "proposeHighWrite", receipt: approved });
      expect(run(next).decision).toBe("wait");
      expect(run(base, { receipt: approved }).decision).toBe("allow");
      run(base, { receipt: approved });
      expect(new BrainStore(state).rows<{n:number}>("SELECT COUNT(*) AS n FROM connector_once_approvals")[0].n).toBe(1);
      expect(run(next).decision).toBe("allow");
      expect(run(next, { owner: "refused" }).decision).toBe("refuse");
      expect(run(next, { tier: "proposeHighWrite" }).decision).toBe("wait");
      expect(run(next, { routes: [provider] }).decision).toBe("wait");
      expect(run(next, { rules: { tool: { ...rule("once"), revision: "v2" } } }).decision).toBe("wait");
      expect(run(next, { rules: { tool: rule("once"), workflow: rule("always") } }).pending.map(h => h.origin)).toEqual(["workflow"]);
      expect(run(next, { rules: { tool: rule("always") } }).decision).toBe("wait");
      const changes = [
        (s: ApprovalScope) => { s.ctx.tenant += "2"; }, (s: ApprovalScope) => { s.ctx.agent += "2"; },
        (s: ApprovalScope) => { s.ctx.entry = s.executor.entry = { ...entry, subject: "another" }; },
        (s: ApprovalScope) => { s.ctx.entry = s.executor.entry = { ...entry, issuer: "other" }; },
        (s: ApprovalScope) => { s.ctx.entry = s.executor.entry = { ...entry, realm: "other" }; },
        (s: ApprovalScope) => { s.conversation += "2"; }, (s: ApprovalScope) => { s.tool += "2"; },
        (s: ApprovalScope) => { s.revision++; }, (s: ApprovalScope) => { s.ctx.definitionDigest += "2"; },
        (s: ApprovalScope) => { s.ctx.place = s.executor.place = "other"; },
        (s: ApprovalScope) => { s.ctx.resource = s.executor.resource = "other"; },
        (s: ApprovalScope) => { if (s.executor.kind !== "anonymous") s.executor.generation = "2"; },
        (s: ApprovalScope) => { if (s.executor.kind !== "anonymous") s.executor.grant = "another"; },
        (s: ApprovalScope) => { s.executor.entry = { ...entry, subject: "mismatched" }; },
      ];
      for (const change of changes) {
        const altered = structuredClone(next);
        change(altered);
        expect(run(altered).decision).toBe("wait");
      }
    });
  });
});
