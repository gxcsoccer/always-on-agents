import type { Catalog } from "../connectors/declarations/compile";
import type { DeclarationRef } from "../connectors/declarations";
import type { BoundTrigger } from "../connector-triggers";
import type { PlaybookClass, WorkSpec } from "./workflow-definition";
import { renderFiltersHuman } from "../ontology/filters";
import type { RoutingFilter } from "../ontology/types";

export const playbooks = {
  prReview: "pr-review",
  ciFollowUp: "ci-follow-up",
  issueTriage: "issue-triage",
  releaseNotes: "release-notes",
} as const;
export type ChatOperation = "list" | "create" | "edit" | "takeover" | "pause" | "resume" | "stop" | "delete" | "answer";
export type WorkflowWords = {
  operation: ChatOperation;
  name?: string | null;
  playbook?: PlaybookClass | null;
  repository?: string | null;
  markdown?: string | null;
  events?: string[] | null;
  filters?: RoutingFilter[] | null;
  schedule?: string | null;
  timeZone?: string | null;
  tools?: string[] | null;
  mcpTools?: string[] | null;
  mcpPoll?: {
    serverId: string;
    toolName: string;
    intervalMinutes?: number | null;
    argsJson?: string | null;
  } | null;
  stopWhen?: string | null;
  language?: "en" | "zh-CN" | null;
};
export type ChatDraft = {
  name: string;
  playbook: PlaybookClass;
  repository: string;
  markdown: string;
  events: string[];
  filters?: RoutingFilter[];
  ontologyLinkIds?: string[];
  ontologyNotes?: string[];
  irDigest?: string;
  schedule: string | null;
  timeZone: string | null;
  tools: string[];
  stopWhen: string;
  language: "en" | "zh-CN";
};

export function workflowPin(catalog: Catalog, connector: string, kind: string, key: string): DeclarationRef {
  const bundle = catalog.bundles.find((b) => b.bundle.connector === connector);
  const item = bundle?.bundle.declarations.find((d) => d.kind === kind && d.key === key);
  if (!bundle || !item) throw Error("Unknown workflow " + kind + ": " + key);
  return { connector, key, revision: item.revision, digest: bundle.digest };
}

// The supported five-field schedule can be explained and priced before confirmation.
export function scheduledTurns(expression: string) {
  const parts = expression.trim().split(/\s+/);
  if (
    parts.length !== 5 ||
    parts[2] !== "*" ||
    parts[3] !== "*" ||
    !["*", "1-5", "1", "2", "3", "4", "5", "6", "0"].includes(parts[4])
  )
    return;
  function count(part: string, limit: number) {
    if (part === "*") return limit;
    if (/^\*\/[1-9]\d?$/.test(part) && Number(part.slice(2)) <= limit) return Math.ceil(limit / Number(part.slice(2)));
    if (/^\d{1,2}$/.test(part) && Number(part) < limit) return 1;
    return 0;
  }
  const perDay = count(parts[0], 60) * count(parts[1], 24);
  return perDay ? perDay * (parts[4] === "*" ? 1 : parts[4] === "1-5" ? 5 / 7 : 1 / 7) : undefined;
}



const HUMAN_TRIGGERS: Record<string, { en: string; "zh-CN": string }> = {
  "watch.pr": { en: "New pull request", "zh-CN": "新建 PR" },
  "watch.pr.state": { en: "PR state change (incl. ready for review)", "zh-CN": "PR 状态变更（含草稿转正）" },
  "watch.pr.review": { en: "PR review submitted", "zh-CN": "PR 收到评审" },
  "watch.pr.comment": { en: "PR comment", "zh-CN": "PR 新评论" },
  "watch.pr.line": { en: "PR inline review comment", "zh-CN": "PR 代码行评论" },
  "watch.pr.request": { en: "PR review requested", "zh-CN": "PR 请求评审" },
  "watch.issue": { en: "New issue", "zh-CN": "新建 Issue" },
  "watch.issue.comment": { en: "Issue comment", "zh-CN": "Issue 新评论" },
  "watch.issue.state": { en: "Issue state change", "zh-CN": "Issue 状态变更" },
  "ci.check_run": { en: "CI check run", "zh-CN": "CI 检查结果" },
  "ci.check_suite": { en: "CI check suite", "zh-CN": "CI 检查套件" },
  "ci.workflow_run": { en: "GitHub Actions run", "zh-CN": "Actions 流水线结果" },
};

const HUMAN_TOOLS: Record<string, { en: string; "zh-CN": string }> = {
  github_read: { en: "Read repository & PR details (read-only)", "zh-CN": "读取仓库与 PR 内容（只读）" },
  github_api: { en: "Read GitHub API (read-only)", "zh-CN": "读取 GitHub 接口（只读）" },
  github_comment: { en: "Post GitHub comments", "zh-CN": "在 GitHub 发表评论" },
};

export function renderWorkflow(
  name: string,
  spec: WorkSpec & { bindings: BoundTrigger[] },
  language: ChatDraft["language"],
  mode: string,
  extras?: Pick<ChatDraft, "filters" | "ontologyNotes"> & { plain?: boolean },
) {
  const zh = language === "zh-CN";
  const plain = Boolean(extras?.plain || extras?.filters?.length || extras?.ontologyNotes?.length);
  const line = (en: string, cn: string, value: string) => (zh ? cn + "：" : en + ": ") + value;
  const grant = spec.grants
    .map((g) =>
      g.kind === "anonymous"
        ? zh
          ? plain
            ? "公开只读"
            : "公开读取"
          : "public read"
        : g.kind === "personalOAuth"
          ? plain
            ? zh
              ? "你本人的 GitHub 授权"
              : "your personal GitHub grant"
            : (zh ? "设置人个人授权，账号 " : "setter’s personal grant, account ") + g.account
          : plain
            ? zh
              ? "本群已验证的仓库授权"
              : "this chat’s verified repository grant"
            : (zh ? "当前会话的仓库安装授权 " : "this chat’s repository installation ") + g.account,
    )
    .join(", ");
  const triggers = spec.bindings
    .map((t) =>
      t.source === "event"
        ? plain
          ? (HUMAN_TRIGGERS[t.definition.key]?.[language] ?? t.event)
          : t.definition.key + " (" + t.event + ")"
        : t.args.schedule!.expression + " · " + t.args.schedule!.timeZone,
    )
    .join(zh ? "、" : ", ");
  const repos = [...new Set(spec.bindings.map((t) => (t.args.input as { repository: string }).repository))];
  const tiers = {
    read: zh ? "读取" : "read",
    lowWrite: zh ? "可修改仓库" : "can change repository data",
    proposeHighWrite: zh ? "提出操作，需另行审批" : "propose a change requiring separate approval",
  };
  const effects = spec.plan.allowedTools
    .map((t, i) =>
      plain && HUMAN_TOOLS[t.key] ? HUMAN_TOOLS[t.key][language] : t.key + " (" + tiers[spec.effects[i]] + ")",
    )
    .join(zh ? "、" : ", ");
  const hasWrites = spec.effects.some((e) => e !== "read");
  const estimate = spec.estimate.turnsPerDay === null ? (zh ? "未知" : "unknown") : String(spec.estimate.turnsPerDay);
  return [
    (zh ? "工作流预览 · " : "Workflow preview · ") + name + " · v" + spec.revision.pin.revision,
    spec.revision.markdown,
    line("Scope / resources", "范围 / 仓库", (zh ? "本对话 · " : "this conversation · ") + repos.join(", ")),
    line("Triggers", "何时触发", triggers),
    extras?.filters?.length ? line("Filters (0-token)", "筛选条件", renderFiltersHuman(extras.filters, language)) : "",
    extras?.ontologyNotes?.length ? line("Context links", "自动关联依据", extras.ontologyNotes.join(zh ? "；" : "; ")) : "",
    line(
      "Destination",
      "汇报到",
      zh ? "仅当前对话，内容对本群成员可见" : "only this conversation, visible to its members",
    ),
    plain
      ? line("Authorization", "权限来源", grant)
      : line("Acts for", "执行身份", spec.setter.entry.subject + " · " + grant),
    line("Tools / effects", "能力范围", effects),
    line("Stop when", "停止条件", spec.plan.stopWhen),
    !plain ? line("Estimated turns/day", "预计每日轮数", estimate + " · " + spec.estimate.basis) : "",
    !plain ? line("UTC daily token ceiling", "UTC 每日 token 上限", String(spec.revision.limits.dailyTokens)) : "",
    !plain || hasWrites
      ? zh
        ? "高影响操作逐次另行审批。接管使用新设置人的授权，原有待批操作不会转移。"
        : "High-impact actions require separate approval. Takeover uses the new setter’s grant. Pending approvals stay with the original requester."
      : "",
    mode === "shadow"
      ? zh
        ? "当前为影子模式，确认后记录版本，暂不执行。"
        : "Shadow mode records the confirmed generation. It has no dispatcher."
      : "",
    zh ? "需要停止时可发「停止工作流 " + name + "」。" : "To stop directly, send “stop workflow " + name + "”.",
    zh ? "确认启用吗？直接回复「同意」或「拒绝」即可。" : "Activate this version? Reply yes or no.",
  ]
    .filter(Boolean)
    .join("\n\n");
}
