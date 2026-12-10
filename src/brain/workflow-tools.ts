import { accepts } from "../connector-triggers";
import type { Catalog } from "../connectors/declarations/compile";
import type { DeclarationRef, Frozen, Json, Schema } from "../connectors/declarations";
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
export function pinnedTools(catalog: Catalog, spec: WorkSpec) {
  return spec.plan.allowedTools.flatMap((pin, i) => {
    const bundle = catalog.bundles.find((b) => b.digest === pin.digest && b.bundle.connector === pin.connector);
    const decl = bundle?.bundle.declarations.find(
      (d) => d.kind === "tool" && d.key === pin.key && d.revision === pin.revision,
    );
    return decl?.kind === "tool" && decl.tier === spec.effects[i] ? [{ pin, decl, name: "tool_" + i }] : [];
  });
}
export function missingPinnedTools(catalog: Catalog, spec: WorkSpec): DeclarationRef[] {
  return spec.plan.allowedTools.filter((pin, i) => {
    const bundle = catalog.bundles.find((b) => b.digest === pin.digest && b.bundle.connector === pin.connector);
    const decl = bundle?.bundle.declarations.find(
      (d) => d.kind === "tool" && d.key === pin.key && d.revision === pin.revision,
    );
    return !(decl?.kind === "tool" && decl.tier === spec.effects[i]);
  });
}
const WORKFLOW_TOOL_HINTS: Record<string, string> = {
  github_read:
    'Read GitHub repository data. Use what="reviewers" with PR number to list changed files (files[]) and CODEOWNERS; what="file" with path and ref (e.g. headSha) to read a file or list a directory; what="issue" with number to read PR/issue description and comments; what="ci" with number for check runs; what="search" with query to search issues/PRs.',
  github_api:
    "Read a repository GitHub REST API resource (GET only). Pass repo and canonical path starting with /repos/owner/name/ (e.g. /repos/owner/name/pulls/{number}/files).",
  github_comment:
    "Post a regular comment on a GitHub issue or pull request. Pass repo, number, and markdown body.",
};
export function workflowToolDescription(tool: ReturnType<typeof pinnedTools>[number]): string {
  return WORKFLOW_TOOL_HINTS[tool.pin.key] ?? tool.decl.description.en;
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
