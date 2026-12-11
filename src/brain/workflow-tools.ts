import { accepts } from "../connector-triggers";
import type { Catalog } from "../connectors/declarations/compile";
import type { DeclarationRef, Frozen, Json, Schema, Tier, Tool } from "../connectors/declarations";
import type { Immutable } from "../connectors/declarations/content";
import type { ToolContext } from "../connectors/types";
import { githubApiAction, githubPublicTools } from "../connectors/github-declarations";
import { chatReadEntry, githubWriteMode } from "../connectors/github-dispatch";
import { operationContext, operationKey, personalExecutor } from "../connectors/github-authority-shadow";
import type { OperationRequest } from "../connectors/github-operation";
import { scopeName } from "../events";
import { sameValue, type WorkSpec } from "./workflow-definition";
import type { Envelope } from "./workflow-queue";

type ToolUse = {
  spec: WorkSpec;
  pin: DeclarationRef;
  args: Record<string, Json>;
  members: Envelope[];
  call: string;
};
export interface WorkflowToolHost {
  available(spec: WorkSpec, pin: DeclarationRef): Promise<boolean>;
  mayShowResult(spec: WorkSpec, pin: DeclarationRef, call: string): Promise<boolean>;
  // Resolve the actual argument target and current audience at the verified setter entry.
  context(use: ToolUse): Promise<{ context: ToolContext; grant: Frozen } | undefined>;
  // Prepared and tested patch, current head, failure and eligible approval route come from the repair owner.
  preparedRepair?(
    use: ToolUse,
  ): Promise<{ failure: string; request: OperationRequest; testedInput: Json } | undefined>;
}
// Responses strict mode requires every property to be present. Null represents an omitted optional field on the wire.
export function strictParameters(schema: Immutable<Schema>): Record<string, unknown> {
  if (schema.type === "array") return { ...schema, items: strictParameters(schema.items) };
  if (schema.type !== "object") return { ...schema };
  const properties = Object.fromEntries(
    Object.entries(schema.properties).map(([key, entry]) => [
      key,
      schema.required.includes(key)
        ? strictParameters(entry)
        : { anyOf: [strictParameters(entry), { type: "null" }] },
    ]),
  );
  return { type: "object", properties, required: Object.keys(properties), additionalProperties: false };
}
function adapterInput(schema: Immutable<Schema>, input: unknown): unknown {
  if (schema.type === "array" && Array.isArray(input)) return input.map((x) => adapterInput(schema.items, x));
  if (schema.type !== "object" || !input || Array.isArray(input) || typeof input !== "object") return input;
  return Object.fromEntries(
    Object.entries(input).flatMap(([k, v]) =>
      Object.hasOwn(schema.properties, k)
        ? v === null && !schema.required.includes(k)
          ? []
          : [[k, adapterInput(schema.properties[k], v)]]
        : [[k, v]],
    ),
  );
}
const TIER_RANK: Record<Tier, number> = {
  read: 0,
  lowWrite: 1,
  proposeHighWrite: 2,
};

export type BreakingToolReason =
  | "connector_removed"
  | "tool_removed"
  | "revision_changed"
  | "tier_escalated"
  | "identity_incompatible";

export type BreakingToolChange = {
  pin: DeclarationRef;
  reason: BreakingToolReason;
  authorizedTier: Tier;
  liveTier?: Tier;
  liveRevision?: number;
};

type ResolvedPinnedTool =
  | {
      ok: true;
      mode: "exact" | "compatible";
      pin: DeclarationRef;
      decl: Immutable<Tool>;
      name: string;
    }
  | {
      ok: false;
      change: BreakingToolChange;
    };

function grantIdentitiesCompatible(decl: Immutable<Tool>, spec: WorkSpec, connector: string): boolean {
  const grants = spec.grants.filter((g) => g.connector === connector);
  if (!grants.length) return true;
  return grants.every((g) => decl.identities.some((id) => id === g.kind));
}

/**
 * Resolves a pinned workflow tool against the live connector catalog, distinguishing
 * non-breaking connector deploys (same connector/key/revision, non-escalating tier,
 * compatible grant identities) from real breaking changes that require human re-confirmation.
 */
function resolvePinnedTool(catalog: Catalog, spec: WorkSpec, index: number): ResolvedPinnedTool {
  const pin = spec.plan.allowedTools[index];
  const authorizedTier = spec.effects[index];

  // 1. Fast path: exact bundle digest match.
  const exactBundle = catalog.bundles.find((b) => b.digest === pin.digest && b.bundle.connector === pin.connector);
  if (exactBundle) {
    const exactDecl = exactBundle.bundle.declarations.find(
      (d) => d.kind === "tool" && d.key === pin.key && d.revision === pin.revision,
    );
    if (
      exactDecl?.kind === "tool" &&
      TIER_RANK[exactDecl.tier] <= TIER_RANK[authorizedTier] &&
      grantIdentitiesCompatible(exactDecl, spec, pin.connector)
    ) {
      return { ok: true, mode: "exact", pin, decl: exactDecl, name: "tool_" + index };
    }
  }

  // 2. Connector digest upgraded: classify whether the change is non-breaking or breaking.
  const liveBundle = catalog.bundles.find((b) => b.bundle.connector === pin.connector);
  if (!liveBundle) {
    return { ok: false, change: { pin, reason: "connector_removed", authorizedTier } };
  }
  const liveDecl = liveBundle.bundle.declarations.find((d) => d.kind === "tool" && d.key === pin.key);
  if (!liveDecl || liveDecl.kind !== "tool") {
    return { ok: false, change: { pin, reason: "tool_removed", authorizedTier } };
  }
  if (liveDecl.revision !== pin.revision) {
    return {
      ok: false,
      change: {
        pin,
        reason: "revision_changed",
        authorizedTier,
        liveTier: liveDecl.tier,
        liveRevision: liveDecl.revision,
      },
    };
  }
  if (TIER_RANK[liveDecl.tier] > TIER_RANK[authorizedTier]) {
    return {
      ok: false,
      change: {
        pin,
        reason: "tier_escalated",
        authorizedTier,
        liveTier: liveDecl.tier,
        liveRevision: liveDecl.revision,
      },
    };
  }
  if (!grantIdentitiesCompatible(liveDecl, spec, pin.connector)) {
    return {
      ok: false,
      change: {
        pin,
        reason: "identity_incompatible",
        authorizedTier,
        liveTier: liveDecl.tier,
        liveRevision: liveDecl.revision,
      },
    };
  }

  // Non-breaking update (same key + same semantic revision + same/lower risk tier + compatible identities):
  // keep the workflow active seamlessly without interrupting the user.
  return {
    ok: true,
    mode: "compatible",
    pin: { ...pin, digest: liveBundle.digest },
    decl: liveDecl,
    name: "tool_" + index,
  };
}

export function pinnedTools(catalog: Catalog, spec: WorkSpec) {
  return spec.plan.allowedTools.flatMap((_pin, i) => {
    const resolved = resolvePinnedTool(catalog, spec, i);
    return resolved.ok ? [{ pin: resolved.pin, decl: resolved.decl, name: resolved.name }] : [];
  });
}

export function breakingPinnedTools(catalog: Catalog, spec: WorkSpec): BreakingToolChange[] {
  return spec.plan.allowedTools.flatMap((_pin, i) => {
    const resolved = resolvePinnedTool(catalog, spec, i);
    return resolved.ok ? [] : [resolved.change];
  });
}

export function missingPinnedTools(catalog: Catalog, spec: WorkSpec): DeclarationRef[] {
  return breakingPinnedTools(catalog, spec).map((c) => c.pin);
}

const TIER_LABEL: Record<Tier, { en: string; "zh-CN": string }> = {
  read: { en: "read-only", "zh-CN": "只读" },
  lowWrite: { en: "scoped write", "zh-CN": "低风险写入" },
  proposeHighWrite: { en: "high-impact write", "zh-CN": "高影响写入" },
};

export function formatBreakingPinSummary(changes: BreakingToolChange[], language: "en" | "zh-CN"): string {
  const zh = language === "zh-CN";
  return changes
    .map((c) => {
      switch (c.reason) {
        case "connector_removed":
          return zh ? `${c.pin.connector} 连接器已下线` : `connector ${c.pin.connector} is no longer available`;
        case "tool_removed":
          return zh ? `工具 ${c.pin.key} 已移除` : `tool ${c.pin.key} was removed`;
        case "revision_changed":
          return zh
            ? `工具 ${c.pin.key} 协议升级（v${c.pin.revision} → v${c.liveRevision ?? "?"}）`
            : `tool ${c.pin.key} upgraded from v${c.pin.revision} to v${c.liveRevision ?? "?"}`;
        case "tier_escalated":
          return zh
            ? `工具 ${c.pin.key} 风险等级提升（${TIER_LABEL[c.authorizedTier]["zh-CN"]} → ${c.liveTier ? TIER_LABEL[c.liveTier]["zh-CN"] : "更高"}）`
            : `tool ${c.pin.key} risk tier escalated (${TIER_LABEL[c.authorizedTier].en} -> ${c.liveTier ? TIER_LABEL[c.liveTier].en : "higher"})`;
        case "identity_incompatible":
          return zh
            ? `工具 ${c.pin.key} 所需授权方式已变更`
            : `tool ${c.pin.key} changed its required authorization identity`;
      }
    })
    .join(zh ? "；" : "; ");
}

// Reuse the connector's live tool description (matched by connector + key) instead of duplicating
// tool guidance here or expanding bundle.ts, which keeps short UI labels. Non-breaking implementation
// updates (same connector, key, semantic revision, and non-escalating risk tier) stay compatible
// without pausing active workflows, while breaking changes pause for human confirmation.
// Mixed read/write facades (e.g. github_api with effect "act") fall back to the narrower declaration
// description when pinned as a read-only workflow tool so write routes are not advertised.
export function workflowToolDescription(tool: ReturnType<typeof pinnedTools>[number]): string {
  if (tool.pin.connector === "github") {
    const live = githubPublicTools().find(
      ({ tool: native, declaration }) =>
        declaration.keys.includes(tool.pin.key) &&
        native.name === tool.pin.key &&
        (tool.decl.tier !== "read" || native.effect === "read"),
    );
    if (live?.tool.description) return live.tool.description;
  }
  return tool.decl.description.en;
}
export async function invokeWorkflowTool(
  host: WorkflowToolHost,
  tool: ReturnType<typeof pinnedTools>[number],
  input: unknown,
  spec: WorkSpec,
  members: Envelope[],
  call: string,
  valid: () => boolean,
  claimRepair: (failure: string) => boolean,
) {
  const denied = { error: "unavailable" };
  input = adapterInput(tool.decl.input, input);
  if (
    !input ||
    Array.isArray(input) ||
    typeof input !== "object" ||
    !accepts(tool.decl.input, input as Json) ||
    tool.pin.connector !== "github"
  )
    return denied;
  const args = input as Record<string, Json>;
  const use = { spec, pin: tool.pin, args, members, call };
  const basis = await host.context(use);
  if (
    !basis ||
    !valid() ||
    !spec.grants.some((g) => sameValue(g, basis.grant)) ||
    basis.grant.connector !== tool.pin.connector ||
    basis.context.scope.tenant !== spec.setter.tenant ||
    basis.context.person !== spec.setter.entry.subject ||
    basis.context.callId !== call ||
    (tool.decl.tier !== "read" && githubWriteMode(basis.context.env) !== "github-write")
  )
    return denied;
  const entry = chatReadEntry(basis.context);
  if (
    !sameValue(entry.entry, spec.setter.entry) ||
    entry.place !== spec.setter.place ||
    !tool.decl.identities.some((i) => i === basis.grant.kind)
  )
    return denied;
  if (tool.pin.key === "commit.signed") {
    const prepared = await host.preparedRepair?.(use);
    if (
      !prepared ||
      !valid() ||
      !sameValue(prepared.testedInput, args) ||
      !prepared.request.origin.task ||
      !members.some((e) => e.evidence === prepared.failure) ||
      operationKey(prepared.request.op) !== tool.pin.key ||
      prepared.request.origin.call !== call ||
      prepared.request.origin.person !== spec.setter.entry.subject ||
      String(prepared.request.repoId) !== basis.grant.resource
    )
      return denied;
    const request = prepared.request,
      origin = operationContext(request);
    const covers = spec.grants.filter(
      (g) =>
        g.connector === "github" &&
        g.resource === origin.resource &&
        g.place === origin.place &&
        sameValue(g.entry, origin.entry),
    );
    if (
      !covers.length ||
      (request.installation &&
        !covers.some(
          (g) =>
            g.kind === "installation" && g.grant === request.installation && g.account === request.installation,
        )) ||
      (request.personal &&
        !covers.some((g) =>
          sameValue({ ...g, basisRevision: origin.event }, personalExecutor(origin, request.personal!)),
        )) ||
      !claimRepair(prepared.failure)
    )
      return denied;
    const owner = basis.context.env.BRAIN.getByName(
      scopeName({ tenant: spec.setter.tenant, kind: "repo", id: prepared.request.repo }),
    );
    return (await owner.githubPrepareOperation(prepared.request))
      ? { state: "pending", proposal: prepared.request.id }
      : denied;
  }
  const publicTool = githubPublicTools().find(
    ({ tool: native, declaration }) =>
      declaration.keys.includes(tool.pin.key) &&
      (native.name === tool.pin.key ||
        (native.name === "github_api" &&
          typeof args.repo === "string" &&
          githubApiAction(args.repo, String(args.method ?? "GET"), args.path, args.body) === tool.pin.key)),
  );
  if (
    !publicTool ||
    (publicTool.tool.name === "github_api" &&
      githubApiAction(String(args.repo), String(args.method ?? "GET"), args.path, args.body) !== tool.pin.key)
  )
    return denied;
  const context = basis.context;
  return publicTool.tool.run(
    { ...context, writesStand: (tuple) => valid() && (context.writesStand?.(tuple) ?? false) },
    args,
  );
}
