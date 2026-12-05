import { api } from "./api";
import type { Affects } from "../../../src/workflow-types";
export interface AuthorizationRow {
  id: string;
  authorization: {
    state: "active" | "reauthorization_required";
    kind: "personalOAuth";
    entryType: "feishu";
    linkedAt: number | null;
    lastUsedAt: number | null;
    providerLogin?: string | null;
    version?: string;
    member?: { issuer: string; realm: string; subject: string };
  };
}
export type AuthorizationList = {
  authorizations: AuthorizationRow[];
  nextPage: number | null;
  can: { viewMembers: boolean };
};
export type GrantDetail = AuthorizationRow & { affects: Affects };
export type GrantReceipt = { id: string; state: "revoked"; affects: Affects; pending?: boolean };
export type IdentityStatus = { linked_entry_kinds: string[]; chat_identity_linked: boolean };
export type Capabilities = { events: string[]; permissions: Record<string, string> };
export type ReadinessRow = {
  action: string;
  kind: "tool" | "trigger";
  label: { "zh-CN": string; en: string };
  state: "ready" | "operator" | "installation_owner" | "syncing" | "unknown";
  reason: string;
  fixLink: string | null;
  observedAt: number | null;
  required: Capabilities;
  granted: Capabilities | null;
};
export type RepositoryReadiness = {
  resource: { repository: string; id: number } | null;
  actions: ReadinessRow[];
};

export async function myAuthorizations(path: string, _: undefined, signal: AbortSignal) {
  const rows = new Map<string, AuthorizationRow>();
  let page: number | null = 1;
  while (page !== null) {
    const response: AuthorizationList = await api(
      path + (page === 1 ? "" : "?page=" + page),
      undefined,
      signal,
    );
    for (const row of response.authorizations) if (row.authorization.version) rows.set(row.id, row);
    if (response.nextPage !== null && response.nextPage <= page)
      throw new Error("授权列表页码无效。");
    page = response.nextPage;
  }
  return [...rows.values()];
}
export const readinessGroups = ["可以用", "需要设置", "还在确认", "需要个人授权"] as const;
export function groupFor(row: ReadinessRow) {
  if (row.reason === "personal_authorization_not_checked") return "需要个人授权";
  if (row.state === "operator" || row.state === "installation_owner") return "需要设置";
  return row.state === "ready" ? "可以用" : "还在确认";
}
export const reasonText: Record<string, string> = {
  requirements_met: "所需权限和事件已就绪。",
  app_configuration_missing: "需要管理员更新 GitHub App 设置。",
  installation_permissions_missing: "请仓库安装者核对授权范围。",
  awaiting_propagation: "设置已更新，正在等 GitHub 生效。",
  provider_evidence_unavailable: "暂时无法从 GitHub 确认。",
  personal_authorization_not_checked: "使用个人授权时，会再核对你的权限。",
  installation_suspended: "GitHub App 安装已停用。",
  installation_gone: "GitHub App 已移除。",
  select_repository: "请先选择仓库。",
  capability_guidance_disabled: "此工作台尚未启用可用性检查。",
  installation_evidence_unavailable: "尚无这个仓库的安装记录。",
};
export function safeFixLink(link: string | null) {
  if (!link) return undefined;
  try {
    const url = new URL(link);
    return url.protocol === "https:" && !url.username && !url.password ? url.href : undefined;
  } catch {
    return undefined;
  }
}

const permissions: Record<string, string> = {
  contents: "仓库内容",
  metadata: "仓库元数据",
  pull_requests: "拉取请求",
  issues: "议题",
  checks: "检查结果",
  actions: "工作流运行",
  statuses: "提交状态",
  members: "组织成员",
  administration: "仓库管理",
  deployments: "部署",
};
const eventNames: Record<string, string> = {
  issues: "议题变更",
  issue_comment: "议题评论",
  pull_request: "拉取请求更新",
  pull_request_review: "代码评审",
  pull_request_review_comment: "评审评论",
  push: "代码推送",
  check_run: "检查运行",
  check_suite: "检查套件",
  workflow_run: "工作流运行",
};
export function missingRequirements(row: ReadinessRow) {
  if (!row.granted) return [];
  const missing = row.required.events
    .filter((event) => !row.granted!.events.includes(event))
    .map((event) => eventNames[event] ?? "事件订阅");
  for (const [permission, level] of Object.entries(row.required.permissions)) {
    const granted = row.granted.permissions[permission];
    if (granted !== "write" && granted !== level)
      missing.push(
        (permissions[permission] ?? "仓库权限") + " · " + (level === "write" ? "读写" : "只读"),
      );
  }
  return missing;
}
