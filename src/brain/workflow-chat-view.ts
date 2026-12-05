import type { Catalog } from "../connectors/declarations/compile";
import type { DeclarationRef } from "../connectors/declarations";
import type { BoundTrigger } from "../connector-triggers";
import type { PlaybookClass, WorkSpec } from "./workflow-definition";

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
  schedule?: string | null;
  timeZone?: string | null;
  tools?: string[] | null;
  stopWhen?: string | null;
  language?: "en" | "zh-CN" | null;
};
export type ChatDraft = {
  name: string;
  playbook: PlaybookClass;
  repository: string;
  markdown: string;
  events: string[];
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

export function workflowDecision(words: string): "allow" | "deny" | undefined {
  const normalized = words
    .trim()
    .replace(/[.!。！]+$/u, "")
    .trim()
    .toLowerCase();
  if (
    [
      "yes",
      "ok",
      "okay",
      "agree",
      "confirm",
      "approve",
      "go ahead",
      "yes, please",
      "looks good",
      "use this version",
      "同意",
      "确认",
      "可以",
      "好的",
      "好",
      "就按这版",
      "按这版执行",
      "就这么办",
      "批准",
    ].includes(normalized)
  )
    return "allow";
  if (["no", "decline", "deny", "reject", "cancel", "不同意", "拒绝", "取消", "不要", "不要执行"].includes(normalized))
    return "deny";
}

export function renderWorkflow(
  name: string,
  spec: WorkSpec & { bindings: BoundTrigger[] },
  language: ChatDraft["language"],
  mode: string,
) {
  const zh = language === "zh-CN";
  const line = (en: string, cn: string, value: string) => (zh ? cn + "：" : en + ": ") + value;
  const grant = spec.grants
    .map((g) =>
      g.kind === "anonymous"
        ? zh
          ? "公开读取"
          : "public read"
        : g.kind === "personalOAuth"
          ? (zh ? "设置人个人授权，账号 " : "setter’s personal grant, account ") + g.account
          : (zh ? "当前会话的仓库安装授权 " : "this chat’s repository installation ") + g.account,
    )
    .join(", ");
  const triggers = spec.bindings
    .map((t) =>
      t.source === "event"
        ? t.definition.key + " (" + t.event + ")"
        : t.args.schedule!.expression + " · " + t.args.schedule!.timeZone,
    )
    .join(", ");
  const repos = [...new Set(spec.bindings.map((t) => (t.args.input as { repository: string }).repository))];
  const tiers = {
    read: zh ? "读取" : "read",
    lowWrite: zh ? "可修改仓库" : "can change repository data",
    proposeHighWrite: zh ? "提出操作，需另行审批" : "propose a change requiring separate approval",
  };
  const effects = spec.plan.allowedTools.map((t, i) => t.key + " (" + tiers[spec.effects[i]] + ")").join(", ");
  const estimate = spec.estimate.turnsPerDay === null ? (zh ? "未知" : "unknown") : String(spec.estimate.turnsPerDay);
  return [
    (zh ? "工作流预览 · " : "Workflow preview · ") + name + " · v" + spec.revision.pin.revision,
    spec.revision.markdown,
    line("Scope / resources", "范围 / 仓库", (zh ? "本对话 · " : "this conversation · ") + repos.join(", ")),
    line("Triggers", "触发条件", triggers),
    line(
      "Destination",
      "发送到",
      zh ? "仅当前对话，内容对这里的成员可见" : "only this conversation, visible to its members",
    ),
    line("Acts for", "执行身份", spec.setter.entry.subject + " · " + grant),
    line("Tools / effects", "工具 / 可能的操作", effects),
    line("Stop when", "停止条件", spec.plan.stopWhen),
    line("Estimated turns/day", "预计每日轮数", estimate + " · " + spec.estimate.basis),
    line("UTC daily token ceiling", "UTC 每日 token 上限", String(spec.revision.limits.dailyTokens)),
    zh
      ? "高影响操作逐次另行审批。接管使用新设置人的授权，原有待批操作不会转移。"
      : "High-impact actions require separate approval. Takeover uses the new setter’s grant. Pending approvals stay with the original requester.",
    mode === "shadow"
      ? zh
        ? "当前为影子模式，确认后记录版本，暂不执行。"
        : "Shadow mode records the confirmed generation. It has no dispatcher."
      : "",
    zh ? "需要立即停止时可发送「停止工作流 " + name + "」。" : "To stop directly, send “stop workflow " + name + "”.",
    zh ? "要启用这一版吗？请直接回复同意或拒绝。" : "Activate this version? Reply yes or no.",
  ]
    .filter(Boolean)
    .join("\n\n");
}
