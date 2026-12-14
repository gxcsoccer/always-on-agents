import type { RoutingFilter } from "../../../src/ontology/types";
import type {
  McpCatalogServerSummary,
  McpCatalogToolSummary,
  McpWorkflowCompileResponse,
  McpWorkflowDraftInput,
  McpWorkflowDryRunResponse,
  McpWorkflowListResponse,
  McpWorkflowRefineApplyResponse,
  McpWorkflowRefinePreviewResponse,
  McpWorkflowToolView,
  McpWorkflowView,
} from "../../../src/ontology/mcp-workflow-types";
import { api, ApiError } from "./api";
import type { Attention } from "./ui/controls";

export const MCP_WORKFLOW_ID_RE = /^mcpwf_[a-f0-9]{16}$/;

export function isMcpWorkflowId(id?: string): id is string {
  return Boolean(id && MCP_WORKFLOW_ID_RE.test(id));
}

function basePath(agent: string) {
  return "agents/" + encodeURIComponent(agent) + "/mcp-workflows";
}

export async function listMcpWorkflows(
  agent: string,
  signal?: AbortSignal,
): Promise<{ available: boolean; data?: McpWorkflowListResponse }> {
  try {
    const data = await api<McpWorkflowListResponse>(basePath(agent), undefined, signal);
    if (!data || !Array.isArray(data.workflows) || !Array.isArray(data.catalog)) {
      return { available: false };
    }
    return { available: true, data };
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) {
      return { available: false };
    }
    throw err;
  }
}

export function readMcpWorkflow(agent: string, id: string, signal?: AbortSignal) {
  return api<{ workflow: McpWorkflowView; catalog: McpCatalogServerSummary[]; canManageTools: boolean }>(
    basePath(agent) + "/" + encodeURIComponent(id),
    undefined,
    signal,
  );
}

export function compileMcpWorkflow(agent: string, prompt: string, signal?: AbortSignal) {
  return api<McpWorkflowCompileResponse>(basePath(agent) + "/compile", { prompt }, signal);
}

export function createMcpWorkflow(agent: string, draft: McpWorkflowDraftInput, signal?: AbortSignal) {
  return api<{ workflow: McpWorkflowView }>(basePath(agent), { draft }, signal);
}

export function dryRunMcpWorkflow(agent: string, id: string, signal?: AbortSignal) {
  return api<McpWorkflowDryRunResponse>(
    basePath(agent) + "/" + encodeURIComponent(id) + "/dry-run",
    {},
    signal,
  );
}

export function previewMcpWorkflowRefine(
  agent: string,
  id: string,
  instruction: string,
  signal?: AbortSignal,
) {
  return api<McpWorkflowRefinePreviewResponse>(
    basePath(agent) + "/" + encodeURIComponent(id) + "/refine",
    { mode: "preview", instruction },
    signal,
  );
}

export function applyMcpWorkflowRefine(
  agent: string,
  id: string,
  draft: McpWorkflowDraftInput,
  signal?: AbortSignal,
) {
  return api<McpWorkflowRefineApplyResponse>(
    basePath(agent) + "/" + encodeURIComponent(id) + "/refine",
    { mode: "apply", draft },
    signal,
  );
}

export function setMcpWorkflowState(
  agent: string,
  id: string,
  action: "pause" | "resume" | "stop",
  signal?: AbortSignal,
) {
  return api<{ workflow: McpWorkflowView }>(
    basePath(agent) + "/" + encodeURIComponent(id) + "/state",
    { action },
    signal,
  );
}

export function resolveMcpWorkflowApproval(
  agent: string,
  id: string,
  callId: string,
  decision: "allow" | "deny",
  signal?: AbortSignal,
) {
  return api<{ state: string; message: string; workflow: McpWorkflowView }>(
    basePath(agent) + "/" + encodeURIComponent(id) + "/approvals/" + encodeURIComponent(callId),
    { decision },
    signal,
  );
}

// ---------------------------------------------------------------------------
// O2U-v1 Deterministic Display & Projection Helpers
// ---------------------------------------------------------------------------

export const FILTER_PRESETS: { key: string; label: string; filter: RoutingFilter }[] = [
  { key: "draft_false", label: "排除草稿", filter: { field: "draft", op: "eq", value: false } },
  { key: "base_main", label: "仅主分支 main", filter: { field: "baseRef", op: "eq", value: "main" } },
  { key: "conclusion_fail", label: "仅检查失败时", filter: { field: "conclusion", op: "eq", value: "failure" } },
];

export function formatFilterLabel(filter: RoutingFilter): string {
  if (filter.field === "draft" && filter.op === "eq" && filter.value === false) return "排除草稿";
  if (filter.field === "draft" && filter.op === "eq" && filter.value === true) return "仅草稿";
  if (filter.field === "baseRef" && filter.op === "eq") return `目标分支 = ${String(filter.value)}`;
  if (filter.field === "conclusion" && filter.op === "eq" && filter.value === "failure") return "仅检查失败";
  if (filter.field === "action" && filter.op === "eq") return `动作 = ${String(filter.value)}`;
  const val = Array.isArray(filter.value) ? filter.value.join(" / ") : String(filter.value);
  return `${filter.field} ${filter.op} ${val}`;
}

export function mcpWorkflowStatusView(wf: McpWorkflowView): { text: string; attention?: Attention } {
  if (wf.status === "stopped") return { text: "已停止" };
  if (wf.pendingApprovals.length > 0) {
    return {
      text: wf.pendingApprovals.length > 1 ? `${wf.pendingApprovals.length} 项待你批准` : "等你批准写入",
      attention: "wait",
    };
  }
  if (wf.status === "paused") {
    if (wf.pauseReason === "rug_pull_digest_mismatch") {
      return { text: "工具变更，已暂停", attention: "unsure" };
    }
    return { text: "已暂停", attention: "unsure" };
  }
  if (wf.pinnedTools.some((t) => t.digestDrifted)) {
    return { text: "工具定义有变化", attention: "unsure" };
  }
  return { text: "运行中" };
}

export function mcpWorkflowTriggerLabel(wf: Pick<McpWorkflowView, "mcpPoll">): string {
  if (!wf.mcpPoll) return "按需触发";
  return `每 ${wf.mcpPoll.intervalMinutes} 分钟检查 ${wf.mcpPoll.serverId}/${wf.mcpPoll.toolName}`;
}

export function toolRiskDisplay(tool: Pick<McpWorkflowToolView, "effect" | "destructive" | "trust" | "digestDrifted">): {
  label: string;
  level?: Attention;
} {
  if (tool.destructive) return { label: "破坏性操作 · 每次需确认", level: "fail" };
  if (tool.digestDrifted) return { label: "定义有变化 · 需确认", level: "unsure" };
  if (tool.effect === "read") return { label: "只读 · 自动执行" };
  if (tool.trust?.waived) return { label: "已开启自动放行" };
  if (tool.trust?.relockedReason) return { label: "已恢复需确认", level: "unsure" };
  if (tool.effect === "lowWrite") return { label: "写入 · 需确认", level: "unsure" };
  return { label: "高风险写入 · 每次先问你", level: "wait" };
}

export function buildAccountabilityLine(
  wf: Pick<McpWorkflowView, "pinnedTools" | "destinationLabel" | "mcpPoll">,
  isDraft: boolean,
): string {
  const reads = wf.pinnedTools.filter((t) => t.effect === "read").map((t) => `${t.serverId}/${t.toolName}`);
  const writes = wf.pinnedTools.filter((t) => t.effect !== "read").map((t) => `${t.serverId}/${t.toolName}`);
  const parts = [
    isDraft ? "确认启用前不会创建任何定时任务或修改外部系统" : "由你设定 · 通过工作台代理调用外部工具（密钥不会暴露给模型）",
    reads.length ? `只读工具：${reads.join("、")}` : "",
    writes.length ? `写入工具（需你确认）：${writes.join("、")}` : "仅只读，不会修改外部系统",
    `汇报到「${wf.destinationLabel}」`,
  ];
  return parts.filter(Boolean).join(" · ") + "。";
}

export function buildReadonlyOntologyIr(wf: {
  name: string;
  generation?: number;
  markdown: string;
  stopWhen: string;
  filters: RoutingFilter[];
  mcpPoll: McpWorkflowView["mcpPoll"];
  pinnedTools: McpWorkflowToolView[];
  destinationLabel: string;
}): string {
  return JSON.stringify(
    {
      schema: "workflow-ontology-ir/v2",
      name: wf.name,
      generation: wf.generation ?? 1,
      trigger: wf.mcpPoll
        ? {
            kind: "poll",
            toolRef: `${wf.mcpPoll.serverId}/${wf.mcpPoll.toolName}`,
            intervalMinutes: wf.mcpPoll.intervalMinutes,
          }
        : { kind: "manual" },
      routingFilters: wf.filters,
      capabilities: wf.pinnedTools.map((t) => ({
        ref: `${t.serverId}/${t.toolName}`,
        effect: t.effect,
        destructive: t.destructive,
        pinnedDigest: t.pinnedDigest,
      })),
      delivery: { destination: wf.destinationLabel },
      stopWhen: wf.stopWhen,
    },
    null,
    2,
  );
}

export interface ContextualStarter {
  id: string;
  title: string;
  tag: string;
  prompt: string;
}

export function buildContextualStarters(catalog: McpCatalogServerSummary[]): ContextualStarter[] {
  const enabled = catalog.filter((s) => s.enabled && s.tools.length > 0);
  const starters: ContextualStarter[] = [];

  for (const srv of enabled) {
    const readTool = srv.tools.find((t) => t.effect === "read" && !t.destructive);
    const writeTool = srv.tools.find((t) => t.effect !== "read" && !t.destructive);
    if (readTool && writeTool) {
      starters.push({
        id: `srv-${srv.id}`,
        title: `${srv.label} 定时巡检与写入确认`,
        tag: `每 15 分钟 · ${srv.label}`,
        prompt: `每 15 分钟检查一次 ${srv.label}（${srv.id}/${readTool.toolName}），排除草稿后归纳关键变化；需要时申请调用 ${srv.id}/${writeTool.toolName} 处理，并在我的网页私聊同步简报。`,
      });
    } else if (readTool) {
      starters.push({
        id: `srv-${srv.id}`,
        title: `${srv.label} 只读巡检简报`,
        tag: `只读 · ${srv.label}`,
        prompt: `每 30 分钟使用 ${srv.label}（${srv.id}/${readTool.toolName}）检查关键文档或仓库最新变化，只提取真正有实质影响的 3 条结论汇报给我。`,
      });
    }
    if (starters.length >= 3) break;
  }

  starters.push({
    id: "demo-missing",
    title: "体验未接入服务的提醒（Jira / Slack）",
    tag: "工具核验",
    prompt: "Jira 一有 P1 新工单就马上同步发到 Slack 的 #oncall 频道，并自动在 Datadog 建一个监控看板。",
  });

  return starters;
}

export function allEnabledReadTools(catalog: McpCatalogServerSummary[]): McpCatalogToolSummary[] {
  return catalog
    .filter((s) => s.enabled)
    .flatMap((s) => s.tools.filter((t) => t.effect === "read" && !t.destructive));
}

export function allEnabledTools(catalog: McpCatalogServerSummary[]): McpCatalogToolSummary[] {
  return catalog.filter((s) => s.enabled).flatMap((s) => s.tools);
}
