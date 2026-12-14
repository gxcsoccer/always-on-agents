import { isOn } from "../connectors/off";
import { apiError, apiJson, connectorViewer, invisible, liveViewerAdmin } from "../connector-viewer";
import { workflowOntologyActive, type Env } from "../env";
import { scopeName } from "../events";
import { respond } from "../model/openai";
import { registry } from "../registry";
import { canManageRole } from "../web/member-types";
import { SESSION_COOKIE, validWebMutation, webCookie, webOriginConfigured } from "../web/session";
import { renderFiltersHuman, validateRoutingFilters } from "./filters";
import type { RoutingFilter } from "./types";
import type {
  McpCatalogServerSummary,
  McpCatalogToolSummary,
  McpWorkflowCompileResponse,
  McpWorkflowDraftInput,
  McpWorkflowRefineChange,
  McpWorkflowToolView,
  McpWorkflowView,
} from "./mcp-workflow-types";

interface WorkflowWebViewer {
  tenant: string;
  personId: string;
  canManageTools: boolean;
}

const KNOWN_SERVICES: { name: string; pattern: RegExp; matchServer: RegExp }[] = [
  { name: "Jira", pattern: /\bjira\b/i, matchServer: /jira/i },
  { name: "Slack", pattern: /\bslack\b/i, matchServer: /slack/i },
  { name: "Datadog", pattern: /\bdatadog\b/i, matchServer: /datadog/i },
  { name: "PagerDuty", pattern: /\bpagerduty\b/i, matchServer: /pagerduty/i },
  { name: "Notion", pattern: /\bnotion\b/i, matchServer: /notion/i },
  { name: "Linear", pattern: /\blinear\b/i, matchServer: /linear/i },
  { name: "Sentry", pattern: /\bsentry\b/i, matchServer: /sentry/i },
  { name: "Stripe", pattern: /\bstripe\b/i, matchServer: /stripe/i },
  { name: "Cloudflare Docs", pattern: /\bcloudflare\b/i, matchServer: /cloudflare/i },
  { name: "DeepWiki", pattern: /\bdeepwiki\b/i, matchServer: /deepwiki/i },
  { name: "Context7", pattern: /\bcontext7\b/i, matchServer: /context7/i },
];

async function resolveWorkflowWebViewer(
  request: Request,
  env: Env,
  agent: string,
  isOperator: boolean,
): Promise<WorkflowWebViewer | Response> {
  const reg = registry(env);
  const session = webCookie(request, SESSION_COOKIE);
  const webRoute = new URL(request.url).pathname.split("/").filter(Boolean)[1] === "web";
  if (webRoute || session !== undefined) {
    if (!isOn(env, "web")) return invisible();
    if (!webOriginConfigured(request, env)) {
      return apiError(503, "web_unavailable", "Web sign-in is not configured for this origin.");
    }
    if (!["GET", "HEAD"].includes(request.method) && !validWebMutation(request)) {
      return apiError(403, "forbidden", "请从工作台页面重试。");
    }
    const member = session ? await reg.webViewer(session) : null;
    if (!member) return apiError(401, "unauthenticated", "请登录工作台。");
    const membership = member.agents.find((a) => a.id === agent);
    if (!membership) return invisible();
    const canManageTools =
      canManageRole(membership.role) ||
      (await reg.isConnectorAdmin(agent, { issuer: "web", realm: agent, subject: member.person }));
    return { tenant: agent, personId: member.person, canManageTools };
  }
  const viewer = await connectorViewer(request, env, agent, isOperator);
  if (viewer instanceof Response) return viewer;
  const canManageTools = viewer.role === "operator" || (await liveViewerAdmin(env, viewer));
  return { tenant: viewer.tenant, personId: viewer.entry?.subject ?? "operator", canManageTools };
}

async function readJsonBody(request: Request): Promise<Record<string, unknown> | null> {
  const raw = await request.json().catch(() => null);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  return raw as Record<string, unknown>;
}

async function loadCatalog(env: Env, tenant: string): Promise<McpCatalogServerSummary[]> {
  const servers = await registry(env).listExternalMcpServers(tenant);
  return servers.map((s) => ({
    id: s.id,
    label: s.label,
    ...(s.description ? { description: s.description } : {}),
    enabled: s.enabled,
    tools: s.tools.map((t) => ({
      serverId: s.id,
      serverLabel: s.label,
      toolName: t.name,
      description: t.description,
      effect: t.effect,
      destructive: t.destructive,
      readOnlySafe: t.readOnlySafe,
      requiredParams: t.requiredParams,
      definitionDigest: t.definitionDigest,
    })),
  }));
}

function detectMissingServices(prompt: string, catalog: McpCatalogServerSummary[]): string[] {
  const enabledServers = catalog.filter((s) => s.enabled);
  const missing: string[] = [];
  for (const svc of KNOWN_SERVICES) {
    if (!svc.pattern.test(prompt)) continue;
    const connected = enabledServers.some(
      (s) => svc.matchServer.test(s.id) || svc.matchServer.test(s.label),
    );
    if (!connected) missing.push(svc.name);
  }
  return missing;
}

function parseIntervalMinutes(text: string): number | null {
  const minMatch = /(?:每|every)\s*(\d+)\s*(?:分钟|min(?:ute)?s?)/i.exec(text);
  if (minMatch) return Math.max(1, Math.min(1440, Number(minMatch[1])));
  const hourMatch = /(?:每|every)\s*(\d+)?\s*(?:小时|钟头|hour)/i.exec(text);
  if (hourMatch) return Math.max(1, Math.min(1440, (Number(hourMatch[1]) || 1) * 60));
  if (/每天|每日|daily/i.test(text)) return 1440;
  return null;
}

function extractFiltersFromText(text: string): RoutingFilter[] {
  const filters: RoutingFilter[] = [];
  if (/排除草稿|非草稿|忽略草稿|exclude\s+draft|non-draft/i.test(text)) {
    filters.push({ field: "draft", op: "eq", value: false });
  }
  if (/仅.*主分支|只.*main|\bmain\s*分支|\bbaseRef\s*=\s*main/i.test(text)) {
    filters.push({ field: "baseRef", op: "eq", value: "main" });
  }
  if (/仅.*失败|检查失败|ci\s*失败|conclusion.*failure/i.test(text)) {
    filters.push({ field: "conclusion", op: "eq", value: "failure" });
  }
  return filters;
}

function buildPinnedPreview(
  refs: string[],
  catalog: McpCatalogServerSummary[],
): { valid: McpWorkflowToolView[]; invalid: string[] } {
  const enabledTools = new Map<string, McpCatalogToolSummary>();
  for (const s of catalog) {
    if (!s.enabled) continue;
    for (const t of s.tools) {
      enabledTools.set(`${s.id}/${t.toolName}`.toLowerCase(), t);
    }
  }
  const valid: McpWorkflowToolView[] = [];
  const invalid: string[] = [];
  const seen = new Set<string>();
  for (const raw of refs) {
    const key = raw.trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const hit = enabledTools.get(key);
    if (!hit) {
      invalid.push(raw);
      continue;
    }
    valid.push({
      qualifiedName: `${hit.serverId}__${hit.toolName}`.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64),
      serverId: hit.serverId,
      toolName: hit.toolName,
      pinnedDigest: hit.definitionDigest,
      liveDigest: hit.definitionDigest,
      digestDrifted: false,
      effect: hit.effect,
      destructive: hit.destructive,
      description: hit.description,
    });
  }
  return { valid, invalid };
}

function heuristicCompile(
  prompt: string,
  catalog: McpCatalogServerSummary[],
): McpWorkflowCompileResponse {
  const enabled = catalog.filter((s) => s.enabled && s.tools.length > 0);
  const missing = detectMissingServices(prompt, catalog);
  if (missing.length) {
    return {
      outcome: "missing_capability",
      missingServices: missing,
      reason: `当前工作台尚未接入或启用：${missing.join("、")}。为保证零幻觉与安全边界，不会捏造未接入的工具。`,
      suggestion: "请先前往「设置 → 外部工具」完成接入，或改用当前已启用的外部工具重新描述。",
    };
  }
  if (!enabled.length) {
    return {
      outcome: "missing_capability",
      missingServices: ["外部工具（MCP）"],
      reason: "当前工作台还没有启用任何外部工具，暂时无法为外部系统编译工作流。",
      suggestion: "前往「设置 → 外部工具」一键接入 Cloudflare Docs、DeepWiki、Sentry 或 Linear 后即可创建。",
    };
  }

  const lower = prompt.toLowerCase();
  const matchedServers = enabled.filter(
    (s) =>
      lower.includes(s.id.toLowerCase()) ||
      lower.includes(s.label.toLowerCase()) ||
      s.tools.some((t) => lower.includes(t.toolName.toLowerCase())),
  );
  const targetServers = matchedServers.length ? matchedServers : [enabled[0]];

  const chosenRefs: string[] = [];
  let pollCandidate: McpCatalogToolSummary | undefined;
  const wantsWrite = /创建|新建|建单|打标|写入|修改|更新|提交|回复|create|add|update|write/i.test(prompt);

  for (const srv of targetServers) {
    const readTools = srv.tools.filter((t) => t.effect === "read" && !t.destructive);
    const preferredRead =
      readTools.find((t) => /list|search|alert|issue|query|get|read/i.test(t.toolName)) ?? readTools[0];
    if (preferredRead) {
      chosenRefs.push(`${srv.id}/${preferredRead.toolName}`);
      if (!pollCandidate) pollCandidate = preferredRead;
    }
    if (wantsWrite) {
      const writeTool = srv.tools.find(
        (t) => t.effect !== "read" && !t.destructive && (/create|add|comment|update|label/i.test(t.toolName) || true),
      );
      if (writeTool) chosenRefs.push(`${srv.id}/${writeTool.toolName}`);
    }
  }

  if (!chosenRefs.length && enabled[0].tools[0]) {
    chosenRefs.push(`${enabled[0].id}/${enabled[0].tools[0].toolName}`);
  }

  const interval = parseIntervalMinutes(prompt) ?? (/定时|巡检|监控|盯|检查|轮询|poll|watch|check/i.test(prompt) ? 15 : null);
  const mcpPoll =
    interval && pollCandidate
      ? { serverId: pollCandidate.serverId, toolName: pollCandidate.toolName, intervalMinutes: interval }
      : null;

  const filters = extractFiltersFromText(prompt);
  const labelSummary = targetServers.map((s) => s.label).join(" → ");
  const cleanPrompt = prompt.trim().replace(/\s+/g, " ");
  const guessedName =
    cleanPrompt.length <= 24
      ? cleanPrompt.replace(/[。！!.？?]+$/g, "")
      : `${labelSummary} 自动巡检`;

  const draft: McpWorkflowDraftInput = {
    name: guessedName.slice(0, 60),
    markdown: cleanPrompt,
    stopWhen: "收到停止指令时停止",
    language: /[\u3400-\u9fff]/u.test(cleanPrompt) ? "zh-CN" : "en",
    filters,
    mcpPoll,
    mcpTools: chosenRefs,
  };
  const { valid } = buildPinnedPreview(chosenRefs, catalog);
  const warnings: string[] = [];
  if (valid.some((t) => t.effect === "proposeHighWrite" || t.destructive)) {
    warnings.push("包含高风险或破坏性外部写入，每次执行前都会停下来征求你的批准。");
  }
  return { outcome: "compiled", draft, pinnedPreview: valid, warnings, compilerMode: "heuristic" };
}

async function compileWithModelOrHeuristic(
  env: Env,
  prompt: string,
  catalog: McpCatalogServerSummary[],
): Promise<McpWorkflowCompileResponse> {
  const missing = detectMissingServices(prompt, catalog);
  if (missing.length) {
    return {
      outcome: "missing_capability",
      missingServices: missing,
      reason: `当前工作台尚未接入或启用：${missing.join("、")}。为保证零幻觉与安全边界，不会捏造未接入的工具。`,
      suggestion: "请先前往「设置 → 外部工具」完成接入，或改用当前已启用的外部工具重新描述。",
    };
  }
  const enabled = catalog.filter((s) => s.enabled && s.tools.length > 0);
  if (!enabled.length) return heuristicCompile(prompt, catalog);
  if (!env.OPENAI_API_KEY || !env.OPENAI_BASE_URL) return heuristicCompile(prompt, catalog);

  const toolLines = enabled.flatMap((s) =>
    s.tools.map(
      (t) =>
        `- ${s.id}/${t.toolName} (${s.label}; tier=${t.effect}${t.destructive ? ", destructive" : ""}): ${t.description.slice(0, 140)}`,
    ),
  );

  const instructions = [
    "You compile a user's plain-language workflow request strictly against the tenant's REAL enabled MCP tools.",
    "Return ONLY valid JSON with no markdown fences.",
    "ZERO-HALLUCINATION RULE: Never invent any tool not in the Enabled Tools list. If the request clearly requires a service/tool that is missing, return:",
    '{"outcome":"missing_capability","missingServices":["ServiceName"],"reason":"Plain Chinese explanation"}',
    "Otherwise return:",
    '{"outcome":"compiled","name":"Short Chinese title (<=28 chars)","markdown":"Clear plain-language instructions","stopWhen":"Stop condition in Chinese","mcpPoll":{"serverId":"...","toolName":"...","intervalMinutes":15}|null,"filters":[{"field":"draft"|"baseRef"|"action"|"conclusion","op":"eq"|"neq"|"in","value":false|"main"|["a"]}],"mcpTools":["serverId/toolName"]}',
    "mcpPoll.toolName MUST be a tier=read non-destructive tool from the list (or null if manual/on-demand).",
    "",
    "Enabled Tools:",
    ...toolLines,
  ].join("\n");

  try {
    const res = await respond({
      baseUrl: env.OPENAI_BASE_URL,
      apiKey: env.OPENAI_API_KEY,
      model: env.BRAIN_MODEL,
      instructions,
      input: [{ role: "user", content: prompt }],
      tools: [],
      maxOutputTokens: 900,
      singleAttempt: true,
    });
    const text = res.output
      .filter((item) => item.type === "message" && Array.isArray(item.content))
      .flatMap((item) => item.content as { type?: string; text?: string }[])
      .filter((c) => c.type === "output_text" && typeof c.text === "string")
      .map((c) => c.text ?? "")
      .join("")
      .trim();

    const jsonMatch = /\{[\s\S]*\}/.exec(text);
    if (!jsonMatch) return heuristicCompile(prompt, catalog);
    const parsed = JSON.parse(jsonMatch[0]) as Record<string, unknown>;

    if (parsed.outcome === "missing_capability") {
      const missingServices = Array.isArray(parsed.missingServices)
        ? parsed.missingServices.map((x) => String(x)).filter(Boolean)
        : ["未接入外部能力"];
      return {
        outcome: "missing_capability",
        missingServices,
        reason: typeof parsed.reason === "string" && parsed.reason.trim()
          ? parsed.reason.trim()
          : `当前工作台尚未接入：${missingServices.join("、")}。`,
        suggestion: "请先前往「设置 → 外部工具」完成接入后再重新编译。",
      };
    }

    const rawTools = Array.isArray(parsed.mcpTools) ? parsed.mcpTools.map((x) => String(x)) : [];
    const pollObj =
      parsed.mcpPoll && typeof parsed.mcpPoll === "object" && !Array.isArray(parsed.mcpPoll)
        ? (parsed.mcpPoll as Record<string, unknown>)
        : null;
    if (pollObj?.serverId && pollObj?.toolName) {
      rawTools.unshift(`${String(pollObj.serverId)}/${String(pollObj.toolName)}`);
    }
    const { valid, invalid } = buildPinnedPreview(rawTools, catalog);
    // Reject hallucinated model tool names instead of silently trusting them.
    if (!valid.length || invalid.length > 0) {
      return heuristicCompile(prompt, catalog);
    }

    let mcpPoll: McpWorkflowDraftInput["mcpPoll"] = null;
    if (pollObj?.serverId && pollObj?.toolName) {
      const pollHit = valid.find(
        (t) =>
          t.serverId.toLowerCase() === String(pollObj.serverId).toLowerCase() &&
          t.toolName === String(pollObj.toolName) &&
          t.effect === "read" &&
          !t.destructive,
      );
      if (pollHit) {
        mcpPoll = {
          serverId: pollHit.serverId,
          toolName: pollHit.toolName,
          intervalMinutes: Math.max(1, Math.min(1440, Math.round(Number(pollObj.intervalMinutes) || 15))),
        };
      }
    }

    let filters: RoutingFilter[] = [];
    if (Array.isArray(parsed.filters)) {
      const check = validateRoutingFilters(parsed.filters as RoutingFilter[]);
      if (check.ok) filters = parsed.filters as RoutingFilter[];
    }

    const draft: McpWorkflowDraftInput = {
      name: typeof parsed.name === "string" && parsed.name.trim() ? parsed.name.trim().slice(0, 80) : prompt.slice(0, 28),
      markdown: typeof parsed.markdown === "string" && parsed.markdown.trim() ? parsed.markdown.trim() : prompt.trim(),
      stopWhen: typeof parsed.stopWhen === "string" && parsed.stopWhen.trim() ? parsed.stopWhen.trim() : "收到停止指令时停止",
      language: /[\u3400-\u9fff]/u.test(prompt) ? "zh-CN" : "en",
      filters,
      mcpPoll,
      mcpTools: valid.map((t) => `${t.serverId}/${t.toolName}`),
    };
    const warnings: string[] = [];
    if (valid.some((t) => t.effect === "proposeHighWrite" || t.destructive)) {
      warnings.push("包含高风险或破坏性外部写入，每次执行前都会停下来征求你的批准。");
    }
    return { outcome: "compiled", draft, pinnedPreview: valid, warnings, compilerMode: "model" };
  } catch {
    return heuristicCompile(prompt, catalog);
  }
}

function buildRefinePreview(
  wf: McpWorkflowView,
  instruction: string,
  catalog: McpCatalogServerSummary[],
): { summary: string; changes: McpWorkflowRefineChange[]; patchedDraft: McpWorkflowDraftInput } {
  const clean = instruction.trim();
  const patchedDraft: McpWorkflowDraftInput = {
    name: wf.name,
    markdown: wf.markdown,
    stopWhen: wf.stopWhen,
    language: wf.language,
    filters: wf.filters.slice(),
    mcpPoll: wf.mcpPoll ? { ...wf.mcpPoll } : null,
    mcpTools: wf.pinnedTools.map((t) => `${t.serverId}/${t.toolName}`),
  };
  const changes: McpWorkflowRefineChange[] = [];

  const newInterval = parseIntervalMinutes(clean);
  if (newInterval && patchedDraft.mcpPoll && newInterval !== patchedDraft.mcpPoll.intervalMinutes) {
    changes.push({
      field: "mcpPoll",
      label: "轮询频率",
      before: `每 ${patchedDraft.mcpPoll.intervalMinutes} 分钟检查一次`,
      after: `每 ${newInterval} 分钟检查一次`,
    });
    patchedDraft.mcpPoll = { ...patchedDraft.mcpPoll, intervalMinutes: newInterval };
  }

  if (/清空筛选|移除筛选|不要筛选/i.test(clean) && patchedDraft.filters?.length) {
    changes.push({
      field: "filters",
      label: "前置筛选",
      before: renderFiltersHuman(patchedDraft.filters, "zh-CN"),
      after: "无前置筛选",
    });
    patchedDraft.filters = [];
  } else {
    const addedFilters = extractFiltersFromText(clean).filter(
      (f) => !(patchedDraft.filters ?? []).some((e) => e.field === f.field && e.op === f.op && JSON.stringify(e.value) === JSON.stringify(f.value)),
    );
    if (addedFilters.length) {
      const prevText = patchedDraft.filters?.length ? renderFiltersHuman(patchedDraft.filters, "zh-CN") : "无前置筛选";
      patchedDraft.filters = [...(patchedDraft.filters ?? []), ...addedFilters];
      changes.push({
        field: "filters",
        label: "前置筛选",
        before: prevText,
        after: renderFiltersHuman(patchedDraft.filters, "zh-CN"),
      });
    }
  }

  // Allow adding a newly referenced enabled read-only tool cleanly via natural language.
  const enabled = catalog.filter((s) => s.enabled);
  for (const srv of enabled) {
    const mentioned =
      clean.toLowerCase().includes(srv.id.toLowerCase()) || clean.toLowerCase().includes(srv.label.toLowerCase());
    if (!mentioned) continue;
    const alreadyHasServer = patchedDraft.mcpTools.some((ref) => ref.toLowerCase().startsWith(srv.id.toLowerCase() + "/"));
    if (alreadyHasServer) continue;
    const readTool = srv.tools.find((t) => t.effect === "read" && !t.destructive);
    if (readTool) {
      const ref = `${srv.id}/${readTool.toolName}`;
      changes.push({
        field: "mcpTools",
        label: "绑定外部工具",
        before: patchedDraft.mcpTools.join("、"),
        after: [...patchedDraft.mcpTools, ref].join("、"),
      });
      patchedDraft.mcpTools = [...patchedDraft.mcpTools, ref];
    }
  }

  if (!changes.length || /简报|静默|汇报|只输出|不超过|限制|补充|增加|改成|改为|要求/.test(clean)) {
    const nextMarkdown = `${patchedDraft.markdown.replace(/[。.]$/, "")}；${clean.replace(/[。.]$/, "")}。`;
    if (nextMarkdown !== patchedDraft.markdown) {
      changes.push({
        field: "markdown",
        label: "执行说明",
        before: patchedDraft.markdown,
        after: nextMarkdown,
      });
      patchedDraft.markdown = nextMarkdown;
    }
  }

  const summary = changes.map((c) => `${c.label}已更新`).join("、") || "已生成规则微调预览";
  return { summary, changes, patchedDraft };
}

export async function mcpWorkflowWebApi(
  request: Request,
  env: Env,
  agent: string,
  subPath: string[],
  isOperator: boolean,
): Promise<Response> {
  if (!workflowOntologyActive(env)) return invisible();

  const viewer = await resolveWorkflowWebViewer(request, env, agent, isOperator);
  if (viewer instanceof Response) return viewer;

  const { tenant, personId, canManageTools } = viewer;
  const method = request.method;
  const brain = env.BRAIN.getByName(scopeName({ tenant, kind: "user", id: personId }));

  // GET /mcp-workflows — list user's MCP workflows + enabled MCP tool catalog
  if (subPath.length === 0 && method === "GET") {
    const [workflows, catalog] = await Promise.all([
      brain.consoleMcpWorkflowList(tenant, personId, undefined, canManageTools),
      loadCatalog(env, tenant),
    ]);
    return apiJson({ canManageTools, workflows, catalog });
  }

  // POST /mcp-workflows/compile — grounded zero-hallucination natural-language compilation (no persistence)
  if (subPath.length === 1 && subPath[0] === "compile" && method === "POST") {
    const body = await readJsonBody(request);
    const prompt = typeof body?.prompt === "string" ? body.prompt.trim() : "";
    if (!prompt || prompt.length > 4000) {
      return apiError(400, "invalid_prompt", "请用 1 至 4000 字描述你希望安溥执行的工作流。");
    }
    const catalog = await loadCatalog(env, tenant);
    const compiled = await compileWithModelOrHeuristic(env, prompt, catalog);
    return apiJson(compiled);
  }

  // POST /mcp-workflows — create & activate a confirmed workflow
  if (subPath.length === 0 && method === "POST") {
    const body = await readJsonBody(request);
    if (!body) return apiError(400, "invalid_request", "请求格式不正确。");
    const draft = (body.draft && typeof body.draft === "object" ? body.draft : body) as McpWorkflowDraftInput;
    const res = await brain.consoleMcpWorkflowCreate(tenant, personId, draft);
    if (!res.ok) return apiError(res.status, res.code, res.message);
    return apiJson({ workflow: res.workflow }, 201);
  }

  const wfId = subPath[0];
  if (!wfId || !/^mcpwf_[a-f0-9]{16}$/.test(wfId)) return invisible();

  // GET /mcp-workflows/:id — single workflow detail
  if (subPath.length === 1 && method === "GET") {
    const rows = await brain.consoleMcpWorkflowList(tenant, personId, wfId, canManageTools);
    if (!rows[0]) return invisible();
    const catalog = await loadCatalog(env, tenant);
    return apiJson({ workflow: rows[0], catalog, canManageTools });
  }

  // POST /mcp-workflows/:id/dry-run — 0-external-write step-by-step verification
  if (subPath.length === 2 && subPath[1] === "dry-run" && method === "POST") {
    const res = await brain.consoleMcpWorkflowDryRun(tenant, wfId);
    if (!res.ok) return apiError(res.status, res.code, res.message);
    return apiJson(res.result);
  }

  // POST /mcp-workflows/:id/refine — natural-language diff preview or direct draft apply
  if (subPath.length === 2 && subPath[1] === "refine" && method === "POST") {
    const body = await readJsonBody(request);
    if (!body) return apiError(400, "invalid_request", "请求格式不正确。");
    const mode = body.mode === "apply" ? "apply" : "preview";
    if (mode === "preview") {
      const instruction = typeof body.instruction === "string" ? body.instruction.trim() : "";
      if (!instruction || instruction.length > 1000) {
        return apiError(400, "invalid_instruction", "请填写 1 至 1000 字的微调说明。");
      }
      const rows = await brain.consoleMcpWorkflowList(tenant, personId, wfId, canManageTools);
      if (!rows[0]) return invisible();
      const catalog = await loadCatalog(env, tenant);
      const preview = buildRefinePreview(rows[0], instruction, catalog);
      return apiJson({ mode: "preview", ...preview });
    }
    const patchedDraft = body.draft as McpWorkflowDraftInput | undefined;
    if (!patchedDraft || typeof patchedDraft !== "object") {
      return apiError(400, "invalid_draft", "缺少待应用的工作流配置。");
    }
    const res = await brain.consoleMcpWorkflowRefine(tenant, personId, wfId, patchedDraft, canManageTools);
    if (!res.ok) return apiError(res.status, res.code, res.message);
    return apiJson({ mode: "apply", workflow: res.workflow, previousDraft: res.previousDraft });
  }

  // POST /mcp-workflows/:id/state — pause / resume / stop
  if (subPath.length === 2 && subPath[1] === "state" && method === "POST") {
    const body = await readJsonBody(request);
    const action = body?.action;
    if (action !== "pause" && action !== "resume" && action !== "stop") {
      return apiError(400, "invalid_action", "仅支持 pause、resume 或 stop 操作。");
    }
    const res = await brain.consoleMcpWorkflowState(tenant, personId, wfId, action, canManageTools);
    if (!res.ok) return apiError(res.status, res.code, res.message);
    return apiJson({ workflow: res.workflow });
  }

  // POST /mcp-workflows/:id/approvals/:callId — approve or deny pending external write
  if (subPath.length === 3 && subPath[1] === "approvals" && method === "POST") {
    const callId = decodeURIComponent(subPath[2]);
    const body = await readJsonBody(request);
    const decision = body?.decision;
    if (decision !== "allow" && decision !== "deny") {
      return apiError(400, "invalid_decision", "请选择批准或拒绝。");
    }
    const res = await brain.consoleMcpWorkflowResolveApproval(tenant, personId, wfId, callId, decision);
    if (!res.ok) return apiError(res.status, res.code, res.message);
    return apiJson({ state: res.state, message: res.message, workflow: res.workflow });
  }

  return invisible();
}
