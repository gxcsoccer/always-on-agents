import { githubWorkflowPlaybooks, playbookPaths } from "./workflow-playbooks";
import type { Bundle, Decl, GrantIdentity, Need, Schema, Text, Tool, Trigger, Via } from "../declarations";

const text = (en: string, zh: string): Text => ({ en, "zh-CN": zh });
const header = (key: string, label: Text) => ({ key, label, revision: 1 });
const connection = "account";
const channel = "repository";
const str: Schema = { type: "string" };
const number: Schema = { type: "integer", minimum: 1 };
const list = (items: Schema, maxItems: number): Schema => ({ type: "array", items, maxItems });
// Array length ceiling for legacy inputs with no tighter item-count limit.
const legacyList = (items: Schema) => list(items, 0xffffffff);
const object = (properties: Record<string, Schema>, ...required: string[]): Schema =>
  ({ type: "object", properties, required, additionalProperties: false });
const choice = (...values: string[]): Schema => ({ type: "string", enum: values });
const api = object({ repo: str, method: choice("GET"), path: str }, "repo", "path");
const apiWrite = (method: string) => object({ repo: str, method: choice(method), path: str, body: str }, "repo", "method", "path", "body");
const probe = object({ connector: choice("github"), repository: str,
  resources: list(object({ path: str, fields: list({ type: "string", maxLength: 80 }, 8), last: { type: "boolean" } }, "path", "fields", "last"), 3)
}, "connector", "repository", "resources");

function tool(key: string, label: Text, needs: string[], input: Schema) {
  return { ...header(key, label), kind: "tool" as const, description: label, connection, needs, input,
    source: "readSource", audience: "mayShow" };
}
function read(key: string, label: Text, needs: string[], input: Schema): Tool {
  return { ...tool(key, label, needs, input), tier: "read", identities: ["anonymous", "personalOAuth", "installation"],
    approval: { mode: "never", via: [] }, execute: key, output: object({ evidence: str }, "evidence") };
}
function low(key: string, label: Text, input: Schema, needs: string[] = []): Tool {
  return { ...tool(key, label, needs, input), tier: "lowWrite", identities: ["personalOAuth"],
    approval: { mode: "steered", via: ["callerReply"] }, execute: key,
    output: choice("done", "reached", "refused", "unknown") };
}
function high(key: string, label: Text, input: Schema, needs: string[], personalOnly = false): Tool {
  const routes: { via: Via; as: GrantIdentity; verify: string }[] = [
    { via: "callerCard", as: "personalOAuth", verify: "callerDecision" },
    { via: "callerReply", as: "personalOAuth", verify: "callerDecision" },
  ];
  if (!personalOnly) routes.push({ via: "providerReply", as: "installation", verify: "repositoryDecision" });
  return { ...tool(key, label, needs, input), tier: "proposeHighWrite",
    identities: personalOnly ? ["personalOAuth"] : ["personalOAuth", "installation"],
    approval: { mode: "always", via: routes.map(r => r.via) }, routes,
    freeze: key === "commit.signed" ? "freezeCommit" : "freezeOperation", recheck: "operationStands",
    send: "claimedOperation", readback: "operationReceipt", output: choice("pending", "refused") };
}

// The API facade retains its live wire schema. These fixed-effect views describe only the
// supported operations behind it. Optional legacy nulls are omitted in the v1 projection.
const tools: Tool[] = [
  read("github_read", text("Read repository information", "读取仓库信息"), ["token.read"], object({
    repo: str, what: choice("search", "issue", "file", "reviewers", "ci"), number, query: str, path: str, ref: str }, "repo", "what")),
  read("github_api", text("Read a repository API resource", "读取仓库 API 资源"), ["token.read"], api),
  low("github_create_issue", text("Open an issue", "创建议题"), object({ repo: str, title: str, body: str }, "repo", "title", "body")),
  low("github_comment", text("Comment on an issue or pull request", "评论议题或拉取请求"), object({ repo: str, number, body: str }, "repo", "number", "body")),
  low("github_undo", text("Undo a recorded change", "撤销已有回执的更改"), object({ url: str }, "url")),
  low("github_ready_pr", text("Mark a draft ready for review", "将草稿提交评审"), object({ url: str }, "url")),
  low("github_request_reviewers", text("Request reviewers", "请求评审"), object({ repo: str, number,
    reviewers: legacyList(str), team_reviewers: legacyList(str), condition: choice("none", "no_reviewer"),
    propose: { type: "boolean" }, from_proposal: str, item: number })),
  low("labels.add", text("Add labels", "添加标签"), apiWrite("POST")),
  low("labels.remove", text("Remove a label", "移除标签"), apiWrite("DELETE")),
  low("assignees.add", text("Assign people", "添加负责人"), apiWrite("POST")),
  low("assignees.remove", text("Remove assignees", "移除负责人"), apiWrite("DELETE")),
  high("review.approve", text("Propose approving a revision", "提议批准指定版本"), apiWrite("POST"), ["cap.review"], true),
  high("review.request_changes", text("Propose requesting changes", "提议要求修改"), apiWrite("POST"), ["cap.review"], true),
  high("issue.state", text("Propose closing an issue or pull request", "提议关闭议题或拉取请求"), apiWrite("PATCH"), ["token.issue-close"]),
  high("pull.merge", text("Propose merging a revision", "提议合并指定版本"), apiWrite("PUT"), ["token.merge"]),
  high("commit.signed", text("Propose a signed commit", "提议签名提交"), object({
    branch: object({ repositoryNameWithOwner: str, branchName: str }, "repositoryNameWithOwner", "branchName"),
    expectedHeadOid: str, message: object({ headline: str, body: str }, "headline"),
    fileChanges: object({ additions: legacyList(object({ path: str, contents: str }, "path", "contents")),
      deletions: legacyList(object({ path: str }, "path")) }),
  }, "branch", "expectedHeadOid", "message", "fileChanges"), ["token.signed"]),
];

export function githubTool(key: string) {
  return tools.find(tool => tool.key === key);
}

export type EventSource = { key: string; label: Text; event: string; needs: string[]; match: string };
export function githubBundle(requirements: Need[], sources: EventSource[]): Bundle {
  const triggers: Trigger[] = sources.map(s => ({
    ...header(s.key, s.label), kind: "trigger", connection, source: "event", channel, event: s.event,
    needs: s.needs, input: object({ repository: str }, "repository"), resource: "boundRepository", match: s.match,
  }));
  const declarations: Decl[] = [
    { ...header(connection, text("GitHub access", "GitHub 授权")), kind: "connection", identities: [
      { kind: "installation", location: "provider", auth: "installationAuth", revoke: "installationRevoke", scope: "installationScope" },
      { kind: "personalOAuth", location: "provider", auth: "personalAuth", revoke: "personalRevoke", scope: "personalScope" },
    ], anonymousPublicRead: true, observe: "installationFacts", fixLink: "viewerFixLink", requirements },
    ...tools,
    { ...header(channel, text("Repository discussions", "仓库讨论")), kind: "channel", connection, places: ["resourceThread"],
      verify: "verifiedWebhook", normalize: "webhookEvents", dedupe: "webhookKey", routeReply: "replyThread",
      standing: "discussionStanding", deliver: "discussionDelivery" },
    { ...header("repository-work", text("Working with a repository", "使用仓库")), kind: "skill",
      description: text("Read repository evidence and follow a change.", "查阅仓库资料并跟进变更。"),
      files: text("skills/repository.md", "skills/repository.zh-CN.md"), suggestedTools: ["github_read","github_api","github_comment"], load: "onDemand" },
    ...githubWorkflowPlaybooks.map(({key,label}) => ({
      ...header(key, label), kind: "skill" as const, description: label,
      files: playbookPaths(key), suggestedTools: ["github_read"], load: "onDemand" as const,
    })),
    ...triggers,
    ...(["once", "recurring"] as const).map((cadence): Trigger => ({
      ...header("schedule." + cadence, cadence === "once" ? text("One-time repository check", "单次检查仓库") : text("Recurring repository check", "定期检查仓库")),
      kind: "trigger", connection, source: "schedule", cadence, needs: ["token.read"], input: probe,
      resource: "boundRepository", changeProbe: { readTool: "github_api", input: probe, validate: "validateProbe", fingerprint: "probeFingerprint" },
    })),
  ];
  return { schemaVersion: 1, connector: "github", declarations };
}
