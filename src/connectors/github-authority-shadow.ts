import { bindAuthority } from "../connector-authority";
import { comparePolicy, evaluatePolicy, type Decision, type Route } from "../connector-policy";
import { parseScope } from "../events";
import type { Ctx, Frozen, Identity } from "./declarations";
import { githubTool } from "./github/bundle";
import { githubAdapterDigest } from "./github-adapter-digest";
import type { OperationDecision, OperationRequest, PersonalRoute } from "./github-operation";

export function operationContext(r: OperationRequest): Ctx {
  const tenant = parseScope(r.origin.brain).tenant;
  return {
    tenant,
    agent: tenant,
    event: r.id,
    trace: r.origin.call,
    definitionDigest: githubAdapterDigest,
    entry: {
      issuer: "feishu",
      realm: JSON.stringify([r.origin.app, r.origin.org]),
      subject: r.origin.person,
    },
    person: null,
    place: JSON.stringify([r.origin.brain, r.origin.session]),
    resource: String(r.repoId),
  };
}

export function personalExecutor(
  ctx: Ctx,
  observation: Pick<PersonalRoute, "grant" | "generation" | "account" | "mark">,
): Frozen {
  return {
    connector: "github",
    entry: { ...ctx.entry },
    resource: ctx.resource,
    place: ctx.place,
    basisRevision: ctx.event,
    kind: "personalOAuth",
    account: String(observation.account),
    grant: observation.grant,
    generation: JSON.stringify([observation.generation, observation.mark]),
  };
}

/** Reuse the grant owner's single sees() result, including its push permission and rotation mark. */
export async function comparePersonalStanding(
  r: OperationRequest,
  current: (Omit<PersonalRoute, "grant"> & { push: boolean }) | null,
  live: boolean,
) {
  if (!r.personal) return;
  const ctx = operationContext(r);
  const observation = current?.push ? personalExecutor(ctx, { ...current, grant: r.personal.grant }) : null;
  const ports = bindAuthority(ctx, "github", "account", { executor: () => observation });
  const selected = await ports.resolve(ctx, "account", ["personalOAuth"]);
  const stands = !!selected && (await ports.stands(ctx, personalExecutor(ctx, r.personal)));
  if (stands !== live)
    console.warn(JSON.stringify({ connector_authority: "shadow", port: "stands", live, shadow: stands }));
}

export function operationKey(op: OperationRequest["op"] | import("./github-approved-write").RequestedWrite) {
  switch (op.kind) {
    case "close":
      return "issue.state";
    case "merge":
      return "pull.merge";
    case "signed":
      return "commit.signed";
    case "review":
      return op.verdict === "APPROVE" ? "review.approve" : "review.request_changes";
  }
}

/** At offer, and again after the claim owner's live rechecks. A winner never comes from tool input. */
export function observeOperation(
  r: OperationRequest,
  winner: OperationDecision | undefined,
  live: Decision,
  denied = false,
) {
  const tool = githubTool(operationKey(r.op));
  if (tool?.tier !== "proposeHighWrite") return;
  const shadow = operationPolicy(tool, r, winner, denied);
  comparePolicy(tool.tier, live, shadow);
}

type High = Extract<ReturnType<import("./github-dispatch").GithubCatalogue["write"]>, { tier: "proposeHighWrite" }>;

export function operationPolicy(tool: High, r: OperationRequest, winner: OperationDecision | undefined, denied = false) {
  const routes = tool.routes.filter((route) =>
    tool.identities.some(identity => identity === route.as) && (route.as === "personalOAuth" ? !!r.personal : route.as === "installation" && !!r.installation),
  );
  let receipt: Route | undefined;
  if (
    winner?.via === "feishu" &&
    typeof winner.event === "string" &&
    winner.event &&
    winner.account === r.personal?.account
  ) {
    receipt = { via: winner.event.startsWith("card:") ? "callerCard" : "callerReply", as: "personalOAuth" };
  } else if (
    winner?.via === "github" &&
    winner.reply?.id &&
    winner.reply.account === winner.account &&
    r.installation
  ) {
    receipt = { via: "providerReply", as: "installation" };
  }
  return evaluatePolicy({
    call: r.id,
    tier: tool.tier,
    routes,
    rules: { tool: { mode: tool.approval.mode, via: [...tool.approval.via], revision: String(tool.revision) } },
    owner: denied ? "refused" : "eligible",
    originalCaller: !!r.origin.person,
    steering: "unknown",
    receipt: receipt && { call: r.id, ...receipt },
  });
}

/** Compare only the observed gate. The caller retains its original return value and dispatch. */
export function observeOrdinary(
  key: string,
  call: string,
  identity: Identity | undefined,
  own: boolean,
  live: Decision,
) {
  const tool = githubTool(key);
  if (!tool || tool.tier === "proposeHighWrite") return;
  const eligible = identity && (tool.identities as Identity[]).includes(identity);
  const shadow = evaluatePolicy({
    call,
    tier: tool.tier,
    owner: eligible ? "eligible" : "refused",
    routes: identity ? [{ via: "callerReply", as: identity }] : [],
    rules: { tool: { ...tool.approval, revision: String(tool.revision) } },
    steering: own ? "own" : "other",
    originalCaller: !!identity,
  });
  comparePolicy(tool.tier, live, shadow);
}
