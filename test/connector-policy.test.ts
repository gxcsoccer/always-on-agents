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
