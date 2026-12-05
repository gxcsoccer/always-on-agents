import type { Binding, Json } from "./declarations";
import type { Registration } from "./declarations/compile";
import type { GitHubOperations } from "../brain/github-operations";
import { redeemGithubSend } from "./github-claimed-send";
import { githubConnector, normalize, verifySignature, commentStanding, deliverGithub } from "./github";
import { appSetup, installationState, installationAllows, covers, installAddress } from "./github-app";
import { freezeWrite, operationReadback, targetStands } from "./github-approved-write";
import { watchRequirements, type Readiness } from "./github-capabilities";
import { ciSignal } from "./github-ci-events";
import { GithubGrant, grantCallback, githubComment, githubCreateIssue, githubReadyPr, githubRequestReviewers, githubUndo } from "./github-grant";
import { reviewSourcesVisible } from "./github-personal-review";
import { classify, type Tier } from "./github-policy";
import { githubProbe } from "./github-probe";
import { apiAsked, bodyOf, githubApi, githubRead, readingIdentity, routeWrite } from "./github-read";
import { attestReviewRead } from "./github-review-source";
import { freezeSigned } from "./github-signed-commit";
import { openedOf, updateOf } from "./github-watch";
import type { ConnectorTool, ToolContext } from "./types";
import { githubBundle } from "./github/bundle";
import { githubRequirements, githubEventSources } from "./github-declaration-requirements";
import { pinGithubSlot as pin } from "./github-declaration-invocation";
import { githubAdapterDigest } from "./github-adapter-digest";
import instructions from "./github/skills/repository.md";
import instructionsZh from "./github/skills/repository.zh-CN.md";

const contracts = { read: "read", low: "lowWrite", high: "proposeHighWrite", subscribe: "trigger", app: "connection" } as const satisfies Record<Tier, string>;
export const githubDeclarationTier = (tier: Tier) => contracts[tier];
export function githubRequestDeclaration(method: string, path: string, body?: unknown) {
  const found = classify(method, path, body);
  return found.ok ? { operation: found.op.kind, contract: githubDeclarationTier(found.op.tier) } : undefined;
}

// Public schemas and executor functions continue to belong to the live connector. A
// control facade can select multiple trigger declarations according to its validated input.
const controls: Partial<Record<string, { kind: "connection" | "trigger" | "tool"; keys: string[] }>> = {
  github_api: { kind: "tool", keys: ["github_api", "github_create_issue", "github_comment", "labels.add", "labels.remove",
    "assignees.add", "assignees.remove", "pull.merge", "issue.state", "review.approve", "review.request_changes"] },
  github_disconnect: { kind: "connection", keys: ["account"] },
  github_unlink_chat: { kind: "connection", keys: ["account"] },
  github_watch_repo: { kind: "trigger", keys: githubEventSources.filter(s => s.key.startsWith("watch.")).map(s => s.key) },
  github_ci_follow: { kind: "trigger", keys: githubEventSources.filter(s => s.key.startsWith("ci.")).map(s => s.key) },
};
export function githubPublicTools() {
  return githubConnector.tools!.map(tool => ({ tool, declaration: controls[tool.name] ?? { kind: "tool" as const, keys: [tool.name] } }));
}

/** Project what the live facade can actually route. Classification alone does not
 * enable an endpoint (for example a release, a ref deletion or a signed commit). */
export function githubApiAction(repo: string, method: string, path: unknown, body?: unknown): string | undefined {
  method = method.toUpperCase();
  if (method === "GET") return typeof apiAsked(repo, path) === "string" ? undefined : "github_api";
  const routed = routeWrite(method, repo, path, bodyOf(body));
  if ("error" in routed) return;
  switch (routed.kind) {
    case "issue": return "github_create_issue";
    case "comment": return "github_comment";
    case "labels":
    case "assignees": return routed.kind + "." + routed.args.verb;
    case "high":
      if (routed.asked.kind === "close") return "issue.state";
      if (routed.asked.kind === "merge") return "pull.merge";
      return routed.asked.verdict === "APPROVE" ? "review.approve" : "review.request_changes";
  }
}

// The generic API also carries proposals and resumes. Its read slot accepts only the
// same repository-scoped GET that the scheduled reader can make.
function readApi(context: ToolContext, args: Record<string, unknown>) {
  const method = String(args.method ?? "GET").toUpperCase();
  if (context.resuming?.githubOperation || method !== "GET" || args.body != null ||
      typeof args.repo !== "string" || githubApiAction(args.repo, method, args.path) !== "github_api")
    throw new Error("expected a repository read");
  return githubApi.run(context, args);
}
function editMembers(kind: "labels" | "assignees", verb: "add" | "remove"): ConnectorTool["run"] {
  return (context, args) => {
    if (context.resuming?.githubOperation || typeof args.repo !== "string") throw new Error("expected a membership edit");
    const method = verb === "add" ? "POST" : "DELETE";
    if (args.method !== method) throw new Error("unexpected edit method");
    if (githubApiAction(args.repo, method, args.path, args.body) !== kind + "." + verb) throw new Error("unexpected edit operation");
    return githubApi.run(context, args);
  };
}

function viewerFixLink(viewer: "operator" | "installation_owner" | null, gap: Readiness["state"], observed: Awaited<ReturnType<typeof appSetup>> | Awaited<ReturnType<typeof installationState>>) {
  if (!viewer || viewer !== gap || !observed) return null;
  if ("settings" in observed) return viewer === "operator" ? observed.settings : null;
  return viewer === "installation_owner" && observed.state === "ok" ? observed.html_url ?? null : null;
}

// GitHub owns installation removal. The service can re-observe it, but an adapter
// cannot uninstall the owner's app. Personal revocation uses the exact grant generation.
async function installationRevoke() { return { outcome: "refused", evidence: [] } as const; }
const dropPersonal = (grant: Pick<GithubGrant, "drop">, generation: number) => grant.drop(generation);

export const githubPins = {
  installationAuth: pin("installationAuth", "auth", () => installAddress),
  installationRevoke: pin("installationRevoke", "revoke", () => installationRevoke),
  installationScope: pin("installationScope", "scope", () => covers),
  personalAuth: pin("personalAuth", "auth", () => grantCallback),
  personalRevoke: pin("personalRevoke", "revoke", () => dropPersonal),
  personalScope: pin("personalScope", "scope", () => GithubGrant.prototype.sees),
  installationFacts: pin("installationFacts", "observe", () => installationAllows),
  viewerFixLink: pin("viewerFixLink", "fixLink", () => viewerFixLink),
  usesInstallation: pin("usesInstallation", "when", () => readingIdentity),
  usesInstallationWebhook: pin("usesInstallationWebhook", "when", () => (kind: Parameters<typeof watchRequirements>[0], hook: boolean) => !!watchRequirements(kind, hook, false).event),
  usesPrivateInstallationRead: pin("usesPrivateInstallationRead", "when", () => (kind: Parameters<typeof watchRequirements>[0], hidden: boolean) => Object.keys(watchRequirements(kind, true, hidden).permissions).length > 0),
  readSource: pin("readSource", "source", () => attestReviewRead),
  mayShow: pin("mayShow", "audience", () => reviewSourcesVisible),
  github_read: pin("github_read", "read.execute", () => githubRead.run),
  github_api: pin("github_api", "read.execute", () => readApi),
  github_create_issue: pin("github_create_issue", "lowWrite.execute", () => githubCreateIssue.run),
  github_comment: pin("github_comment", "lowWrite.execute", () => githubComment.run),
  github_ready_pr: pin("github_ready_pr", "lowWrite.execute", () => githubReadyPr.run),
  github_request_reviewers: pin("github_request_reviewers", "lowWrite.execute", () => githubRequestReviewers.run),
  github_undo: pin("github_undo", "lowWrite.execute", () => githubUndo.run),
  "labels.add": pin("labels.add", "lowWrite.execute", () => editMembers("labels", "add")),
  "labels.remove": pin("labels.remove", "lowWrite.execute", () => editMembers("labels", "remove")),
  "assignees.add": pin("assignees.add", "lowWrite.execute", () => editMembers("assignees", "add")),
  "assignees.remove": pin("assignees.remove", "lowWrite.execute", () => editMembers("assignees", "remove")),
  freezeOperation: pin("freezeOperation", "freeze", () => freezeWrite),
  freezeCommit: pin("freezeCommit", "freeze", () => freezeSigned),
  callerDecision: pin("callerDecision", "route.verify", () => (owner: GitHubOperations, ...args: Parameters<GitHubOperations["chat"]>) => owner.chat(...args)),
  repositoryDecision: pin("repositoryDecision", "route.verify", () => (owner: GitHubOperations, ...args: Parameters<GitHubOperations["discussion"]>) => owner.discussion(...args)),
  operationStands: pin("operationStands", "recheck", () => targetStands),
  operationReceipt: pin("operationReceipt", "readback", () => operationReadback),
  verifiedWebhook: pin("verifiedWebhook", "channel.verify", () => verifySignature),
  webhookKey: pin("webhookKey", "dedupe", () => normalize),
  webhookEvents: pin("webhookEvents", "normalize", () => normalize),
  replyThread: pin("replyThread", "routeReply", () => normalize),
  discussionStanding: pin("discussionStanding", "standing", () => commentStanding),
  discussionDelivery: pin("discussionDelivery", "deliver", () => deliverGithub),
  boundRepository: pin("boundRepository", "resource", () => readingIdentity),
  openedMatch: pin("openedMatch", "match", () => openedOf),
  updateMatch: pin("updateMatch", "match", () => updateOf),
  ciMatch: pin("ciMatch", "match", () => ciSignal),
  mentionMatch: pin("mentionMatch", "match", () => normalize),
  validateProbe: pin("validateProbe", "validate", () => githubProbe.validate),
  probeFingerprint: pin("probeFingerprint", "fingerprint", () => githubProbe.fingerprint),
};

const send: Extract<Binding, {slot: "send"}> = {
  name: "claimedOperation", slot: "send", async run(owner, proposal: Json) {
    const id = proposal && typeof proposal === "object" && !Array.isArray(proposal) ? proposal.id : undefined;
    if (typeof id !== "string") return { outcome: "refused", evidence: [] };
    const receipt = await redeemGithubSend(owner, id);
    return { outcome: receipt.state, evidence: receipt.oid ? [receipt.oid] : receipt.reviewId ? [String(receipt.reviewId)] : [] };
  },
};
export const githubRegistration: Registration = {
  bundle: githubBundle(githubRequirements, githubEventSources), adapterDigest: githubAdapterDigest,
  files: { "skills/repository.md": instructions, "skills/repository.zh-CN.md": instructionsZh },
  bindings: [...Object.values(githubPins).map(p => p.binding), send],
};
