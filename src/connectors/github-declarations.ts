import type { Binding, Json } from "./declarations";
import type { Registration } from "./declarations/compile";
import { callerDecision, repositoryDecision } from "./github-high-dispatch";
import { redeemGithubSend } from "./github-claimed-send";
import { githubConnector, normalize, verifySignature, commentStanding, nativeGithubDelivery } from "./github";
import { appSetup, installationState, installationAllows, covers, installAddress } from "./github-app";
import { freezeWrite, operationReadback, targetStands } from "./github-approved-write";
import { watchRequirements, type Readiness } from "./github-capabilities";
import { ciSignal } from "./github-ci-events";
import { GithubGrant, nativeLowWrites, grantCallback, githubComment, githubCreateIssue, githubReadyPr, githubRequestReviewers, githubUndo } from "./github-grant";
import { reviewSourcesVisible } from "./github-personal-review";
import { classify, type Tier } from "./github-policy";
import { githubProbe } from "./github-probe";
import { apiAsked, bodyOf, githubApi, nativeApiRead, nativeGithubRead, readingIdentity, routeWrite } from "./github-read";
import { attestReviewRead } from "./github-review-source";
import { freezeSigned } from "./github-signed-commit";
import { openedOf, updateOf } from "./github-watch";
import type { ConnectorTool, ToolContext } from "./types";
import { githubBundle } from "./github/bundle";
import { githubRequirements, githubEventSources } from "./github-declaration-requirements";
import { pinGithubSlot as pin, pinGithubDispatch } from "./github-declaration-invocation";
import { githubAdapterDigest } from "./github-adapter-digest";
import instructions from "./github/skills/repository.md";
import instructionsZh from "./github/skills/repository.zh-CN.md";

import { githubWorkflowFiles } from "./github/workflow-playbooks";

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
  github_read: pinGithubDispatch("github_read", "read.execute", () => nativeGithubRead),
  github_api: pinGithubDispatch("github_api", "read.execute", () => nativeApiRead),
  github_create_issue: pinGithubDispatch("github_create_issue", "lowWrite.execute", () => githubCreateIssue.run, () => nativeLowWrites["github_create_issue"]),
  github_comment: pinGithubDispatch("github_comment", "lowWrite.execute", () => githubComment.run, () => nativeLowWrites["github_comment"]),
  github_ready_pr: pinGithubDispatch("github_ready_pr", "lowWrite.execute", () => githubReadyPr.run, () => nativeLowWrites["github_ready_pr"]),
  github_request_reviewers: pinGithubDispatch("github_request_reviewers", "lowWrite.execute", () => githubRequestReviewers.run, () => nativeLowWrites["github_request_reviewers"]),
  github_undo: pinGithubDispatch("github_undo", "lowWrite.execute", () => githubUndo.run, () => nativeLowWrites["github_undo"]),
  "labels.add": pinGithubDispatch("labels.add", "lowWrite.execute", () => editMembers("labels", "add"), () => nativeLowWrites["labels.add"]),
  "labels.remove": pinGithubDispatch("labels.remove", "lowWrite.execute", () => editMembers("labels", "remove"), () => nativeLowWrites["labels.remove"]),
  "assignees.add": pinGithubDispatch("assignees.add", "lowWrite.execute", () => editMembers("assignees", "add"), () => nativeLowWrites["assignees.add"]),
  "assignees.remove": pinGithubDispatch("assignees.remove", "lowWrite.execute", () => editMembers("assignees", "remove"), () => nativeLowWrites["assignees.remove"]),
  freezeOperation: pinGithubDispatch("freezeOperation", "freeze", () => freezeWrite),
  freezeCommit: pinGithubDispatch("freezeCommit", "freeze", () => freezeSigned),
  callerDecision: pinGithubDispatch("callerDecision", "route.verify", () => callerDecision),
  repositoryDecision: pinGithubDispatch("repositoryDecision", "route.verify", () => repositoryDecision),
  operationStands: pinGithubDispatch("operationStands", "recheck", () => targetStands),
  operationReceipt: pinGithubDispatch("operationReceipt", "readback", () => operationReadback),
  verifiedWebhook: pin("verifiedWebhook", "channel.verify", () => verifySignature),
  webhookKey: pin("webhookKey", "dedupe", () => normalize),
  webhookEvents: pinGithubDispatch("webhookEvents", "normalize", () => normalize),
  replyThread: pin("replyThread", "routeReply", () => normalize),
  discussionStanding: pinGithubDispatch("discussionStanding", "standing", () => commentStanding),
  discussionDelivery: pinGithubDispatch("discussionDelivery", "deliver", () => nativeGithubDelivery),
  boundRepository: pin("boundRepository", "resource", () => readingIdentity),
  openedMatch: pinGithubDispatch("openedMatch", "match", () => openedOf),
  updateMatch: pinGithubDispatch("updateMatch", "match", () => updateOf),
  ciMatch: pin("ciMatch", "match", () => ciSignal),
  mentionMatch: pin("mentionMatch", "match", () => normalize),
  validateProbe: pinGithubDispatch("validateProbe", "validate", () => githubProbe.validate),
  probeFingerprint: pinGithubDispatch("probeFingerprint", "fingerprint", () => githubProbe.fingerprint),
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
  files: { "skills/repository.md": instructions, "skills/repository.zh-CN.md": instructionsZh,
    ...githubWorkflowFiles,
  },
  bindings: [...Object.values(githubPins).map(p => p.binding), send],
};
