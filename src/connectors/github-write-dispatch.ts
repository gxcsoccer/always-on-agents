import { scopeName } from "../events";
import { reposIn } from "./repos-in";
import { readingIdentity } from "./github-read";
import { evaluatePolicy, type PolicyInput } from "../connector-policy";
import { chatReadEntry, githubWriteDispatch, githubWriteMode, type GithubCatalogue } from "./github-dispatch";
import { personalExecutor } from "./github-authority-shadow";
import { grantName, nativeLowWrites, personHere, repositoryOf, redirectUri } from "./github-grant";
import type { ConnectorTool, ToolContext } from "./types";

export type LowKey = "github_create_issue" | "github_comment" | "github_ready_pr" | "github_undo" | "github_request_reviewers"
  | "labels.add" | "labels.remove" | "assignees.add" | "assignees.remove";
export type LowDeclaration = Extract<ReturnType<GithubCatalogue["write"]>, { tier: "lowWrite" }>;

export function lowPolicy(tool: LowDeclaration, call: string, own: boolean): PolicyInput {
  return { call, tier: tool.tier, routes: [{ via: "callerReply", as: "personalOAuth" }],
    rules: { tool: { mode: tool.approval.mode, via: [...tool.approval.via], revision: String(tool.revision) } },
    steering: own ? "own" : "other", originalCaller: own,
    owner: own && tool.identities.includes("personalOAuth") ? "eligible" : "refused" };
}

type Plan = { run: ConnectorTool["run"]; tool?: LowDeclaration; digest?: string };

export async function runLowWrite(key: LowKey, context: ToolContext, args: Record<string, unknown>, wire = args) {
  const mode = githubWriteMode(context.env);
  if (context.lowApproval && (mode !== "github-write" || context.delegated)) return { error: "The approval policy changed. Please ask again." };
  const native = nativeLowWrites[key];
  if (context.delegated || mode === "off") return native(context, args);
  const plan = await githubWriteDispatch<Plan>(context.env, key, () => ({ run: native }), catalog => {
    const tool = catalog.write(key);
    if (tool.tier !== "lowWrite") throw Error("expected a low write declaration");
    return { run: catalog.pins[key].nativeForOwner(catalog.binding(tool.execute, "lowWrite.execute")), tool, digest: catalog.digest };
  }, (a, b) => a.run === b.run);
  const { tool } = plan;

  if (context.lowApproval && tool?.approval.mode !== "once") return { error: "The approval policy changed. Please ask again." };
  if (key === "github_request_reviewers" && args.propose === true && !args.from_proposal) return plan.run(context, args);
  if (tool?.approval.mode === "once") {
    const gate = await onceGate(tool, plan.digest!, context, args, wire);
    if (!gate.check) return gate;
    return plan.run({ ...context, resuming: context.lowApproval ? undefined : context.resuming,
      unsteered: async forWrite => {
        const own = await context.unsteered?.(forWrite);
        return own === true ? gate.check() : own ?? false;
      } }, args);
  }
  const old = context.unsteered;
  // The legacy host ABI has callers without a steering observer. Preserve their
  // established native checks for the shipped steered rule. A new gate needs proof.
  if (!old && (!tool || (tool.approval.mode === "steered" && tool.identities.includes("personalOAuth") && tool.approval.via.includes("callerReply"))))
    return plan.run(context, args);
  // Reuse the owner's observation, including its richer transient and withdrawal states.
  // Entry and send-boundary checks both consume the reviewed policy without a second probe.
  const checked: ToolContext["unsteered"] = async forWrite => {
    const own = old ? await old(forWrite) : false;
    if (own === "later" || own === "no basis") return own;
    return githubWriteDispatch(context.env, "lowWrite.approval", () => own, catalog => {
      const reviewed = catalog.write(key);
      if (reviewed.tier !== "lowWrite") throw Error("expected a low write declaration");
      return evaluatePolicy(lowPolicy(reviewed, context.callId, own)).decision === "allow";
    });
  };
  return plan.run({ ...context, unsteered: checked }, args);
}

async function onceGate(tool: LowDeclaration, digest: string, context: ToolContext, args: Record<string, unknown>, wire: Record<string, unknown>): Promise<{ check: () => Promise<boolean> } | (Exclude<Awaited<ReturnType<NonNullable<ToolContext["githubLowPolicy"]>>>, true> & { check?: never })> {
  if (!context.githubLowPolicy || !context.sessionKey || !context.callId || await context.unsteered?.(true) !== true)
    return { error: "A current request from the original person is required for this approval." };
  const here = await personHere(context, "nothing was sent");
  if ("error" in here) return here;
  let repo = String(args.repo ?? "").trim().replace(/^https:\/\/github\.com\//i, "").replace(/\/+$/, "").toLowerCase();
  if (args.url) repo = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\//i.exec(String(args.url))?.[1]?.toLowerCase() ?? "";
  if (tool.key === "github_request_reviewers" && args.from_proposal) {
    const tuples = await context.writeTuples?.("request_reviewers");
    repo = Array.isArray(tuples) ? tuples.find(t => t.exact && t.from === args.from_proposal && t.item === Number(args.item))?.repo ?? "" : "";
  }
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return { error: "Name the repository this approval will cover." };
  const { env, scope } = context;
  const repository = await repositoryOf(env, scope.tenant, repo);
  if (typeof repository !== "object") return { error: "The repository for this approval could not be verified." };
  if (scope.kind === "chat" && repository.private && !context.said.some(message => reposIn(message.text).includes(repo))) {
    const identity = await readingIdentity(env, scope, repo, repository);
    if (identity.kind !== "chat-bound") return { error: "Name the repository in this conversation or ask in a direct chat to approve this action." };
  }
  const name = await grantName(here.who);
  const grant = env.GITHUB_GRANTS.getByName(name);
  const seen = await grant.sees(repo, repository.id);
  if (seen === "unauthorised") {
    const current = await grant.standing(), redirect = redirectUri(env);
    if (current.authorised !== false || !redirect) return { error: "GitHub authorisation could not be verified." };
    const invite = await grant.invite(here.who, redirect, current.generation, { brain: scopeName(scope), call: context.callId,
      text: context.said.map(message => message.text).join(" ").slice(0, 200), where: scope.kind === "chat" ? "chat" : "private", action: tool.label["zh-CN"] });
    if (typeof invite === "string") return { error: "The GitHub authorisation invitation is unavailable." };
    return { waiting: { on: "authorisation", subject: name, condition: "github|auth|" + name + "|" + invite.nonce,
      generation: invite.generation, until: invite.expires_at, interaction: "github." + name + "." + invite.nonce,
      githubLowApproval: true, privately: true, request: wire } };
  }
  if (typeof seen !== "object") return { error: "GitHub access to the repository could not be verified." };
  const ctx = { ...chatReadEntry(context), agent: scope.tenant, definitionDigest: digest, resource: String(repository.id) };
  const executor = personalExecutor(ctx, { ...seen, grant: name });
  const basis = { ctx, executor, tool: tool.key, revision: tool.revision, conversation: context.sessionKey };
  const result = await context.githubLowPolicy(basis, tool, repo, wire);
  if (result !== true) return result;
  return { check: async () => {
    const current = await repositoryOf(env, scope.tenant, repo);
    return typeof current === "object" && current.id === repository.id && await grant.holds(seen);
  } };
}
