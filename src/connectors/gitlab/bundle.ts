import type { Bundle, Schema, Text } from "../declarations";

const label = (en: string, zh: string): Text => ({ en, "zh-CN": zh });
const connection = "projectAccess";
const read = "mergeRequest.read";
const changed = "mergeRequest.changed";
const projectRead = label("Read a project as the connected account", "使用已授权账号读取项目");
const projectHook = label("Observe merge request events for the project", "接收项目的合并请求事件");
const describeRead = label("Read one merge request", "读取一条合并请求");
const positive: Schema = { type: "integer", minimum: 1 };
const input: Schema = { type: "object", properties: { project: positive, iid: positive },
  required: ["project", "iid"], additionalProperties: false };
const string: Schema = { type: "string" };

export const gitlabBundle: Bundle = { schemaVersion: 1, connector: "gitlab", declarations: [
  { kind: "connection", key: connection, revision: 1, label: projectRead,
    identities: [{ kind: "personalOAuth", location: "provider", auth: "personal", scope: "scope", revoke: "revoke" }],
    requirements: [
      { key: "read", label: projectRead, reason: projectRead, events: [], permissions: { project: "read" } },
      { key: "hook", label: projectHook, reason: projectHook, events: [changed], permissions: {} },
    ], observe: "facts", fixLink: "fixLink" },
  { kind: "tool", key: read, revision: 1, label: describeRead, description: describeRead,
    connection, needs: ["read"], tier: "read", identities: ["personalOAuth"], approval: { mode: "never", via: [] },
    execute: "read", source: "source", audience: "audience", input,
    output: { type: "object", properties: { title: string, description: string, revision: string, evidence: string },
      required: ["title", "description", "revision", "evidence"], additionalProperties: false } },
  { kind: "channel", key: "projectEvents", revision: 1, label: projectHook, connection, places: ["resourceThread"],
    verify: "projectHook", dedupe: "deliveryKey", normalize: "passive", routeReply: "noRoute",
    standing: "noStanding", deliver: "noDelivery" },
  { kind: "skill", key: "summariseChanges", revision: 1, label: label("Summarise changes", "总结变更"),
    description: label("Summarise the selected merge request", "总结指定合并请求"),
    files: label("skills/changes.md", "skills/changes.zh-CN.md"), suggestedTools: [read], load: "onDemand" },
  { kind: "trigger", key: changed, revision: 1, label: label("Merge request changed", "合并请求更新"),
    connection, needs: ["hook", "read"], source: "event", channel: "projectEvents",
    event: changed, input, resource: "mergeRequest", match: "changed" },
] };
