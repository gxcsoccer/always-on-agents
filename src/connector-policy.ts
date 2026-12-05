import type { Gate, Identity, Policy, Tier, Via } from "./connectors/declarations";

export type Decision = "allow" | "wait" | "refuse";
export type Route = { via: Via; as: Identity };
type Layer = "tool" | "deployment" | "agent" | "workflow";
type Origin = Layer | "effect";
export type Rule = Gate & { revision: string; deny?: true };
type Hold = { origin: Origin; revision: string; mode: Policy | "proposal"; routes: Route[] };
export type PolicyResult = {
  call: string;
  decision: Decision;
  pending: Hold[];
  refusals: string[];
  versions: Partial<Record<Origin, string>>;
};

/** The owner supplies the exact immutable call reference and verified evidence for it.
 * Model advice can waive only the gate which requested it. No model or provider runs here. */
export interface PolicyInput {
  call: string;
  tier: Tier;
  routes: Route[];
  rules: { tool: Rule } & Partial<Record<Exclude<Layer, "tool">, Rule>>;
  steering: "own" | "other" | "unknown";
  originalCaller: boolean;
  model?: Partial<Record<Layer, { call: string; revision: string; verdict: "waive" | "human" | "failed" }>>;
  owner: "eligible" | "refused";
  receipt?: Route & { call: string };
  // In-memory holds for this same frozen proposal before a policy refresh.
  previous?: PolicyResult;
}

const sameRoute = (left: Route, right: Route) => left.as === right.as && left.via === right.via;
const layers: Layer[] = ["tool", "deployment", "agent", "workflow"];

export function evaluatePolicy(input: PolicyInput): PolicyResult {
  const { call, receipt } = input;
  const holds: Hold[] = [];
  const refusals = input.previous?.call === call ? [...input.previous.refusals] : [];
  const versions: PolicyResult["versions"] = {};
  if (!call || input.owner === "refused") refusals.push("authority");
  if (input.tier === "proposeHighWrite") {
    versions.effect = "1";
    holds.push({
      origin: "effect",
      revision: "1",
      mode: "proposal",
      routes: input.routes.filter((route) => route.as !== "anonymous"),
    });
  }
  for (const layer of layers) {
    const rule = input.rules[layer];
    if (!rule) continue;
    versions[layer] = rule.revision;
    if (rule.deny) refusals.push(layer);
    const advice = input.model?.[layer];
    if (
      rule.mode === "never" ||
      (rule.mode === "auto" &&
        advice?.verdict === "waive" &&
        advice.call === call &&
        advice.revision === rule.revision) ||
      (rule.mode === "steered" && input.steering === "own")
    )
      continue;
    if (rule.mode === "steered" && !input.originalCaller) refusals.push(layer);
    // A verified decision is per call. Until 1C owns durable once approvals, once is always.
    holds.push({
      origin: layer,
      revision: rule.revision,
      mode: rule.mode,
      routes: input.routes.filter(
        (route) => rule.via.includes(route.via) && (rule.mode !== "steered" || route.via !== "providerReply"),
      ),
    });
  }
  if (input.previous?.call === call) {
    for (const prior of input.previous.pending) {
      const same = holds.find(
        (h) => h.origin === prior.origin && h.revision === prior.revision && h.mode === prior.mode,
      );
      if (same) same.routes = same.routes.filter((r) => prior.routes.some((p) => sameRoute(r, p)));
      else holds.push(prior);
    }
  }
  const eligible = input.routes.filter((route) =>
    holds.every((h) => h.routes.some((r) => sameRoute(r, route))),
  );
  if (holds.length && !eligible.length) refusals.push("no_common_route");
  const satisfied = !!receipt && receipt.call === call && eligible.some((r) => sameRoute(r, receipt));
  const pending = satisfied ? [] : holds.map((h) => ({ ...h, routes: h.routes.map((r) => ({ ...r })) }));
  return {
    call,
    decision: refusals.length ? "refuse" : pending.length ? "wait" : "allow",
    pending,
    refusals: [...new Set(refusals)],
    versions,
  };
}

/** Disagreements only. Neither subjects nor call references belong in shared logs. */
export function comparePolicy(tier: Tier, live: Decision, result: PolicyResult) {
  if (live === result.decision) return;
  try {
    console.warn(
      JSON.stringify({
        connector_policy: "shadow",
        tier,
        live,
        shadow: result.decision,
        waits: result.pending.map((h) => h.origin),
        refusals: result.refusals,
      }),
    );
  } catch {
    // A telemetry sink cannot hold or abort a native operation.
  }
}
