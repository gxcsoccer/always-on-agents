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
  McpWorkflowPollView,
  McpWorkflowRefineChange,
  McpWorkflowToolView,
  McpWorkflowView,
} from "./mcp-workflow-types";

interface WorkflowWebViewer {
  tenant: string;
  personId: string;
  canManageTools: boolean;
}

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

function rateLimitedResponse(retryAfterSec: number): Response {
  const res = apiError(
    429,
    "rate_limited",
    `请求过于频繁，请 ${retryAfterSec} 秒后再试。`,
  );
  const headers = new Headers(res.headers);
  headers.set("retry-after", String(retryAfterSec));
  return new Response(res.body, { status: res.status, headers });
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

function formatCatalogForModel(catalog: McpCatalogServerSummary[]): string[] {
  const enabled = catalog.filter((s) => s.enabled && s.tools.length > 0);
  return enabled.flatMap((s) =>
    s.tools.map((t) => {
      const req = t.requiredParams.length ? `; required=${t.requiredParams.join(",")}` : "";
      return `- ${s.id}/${t.toolName} (${s.label}; tier=${t.effect}${t.destructive ? ", destructive" : ""}${req}): ${t.description.slice(0, 160)}`;
    }),
  );
}

function extractModelOutputText(res: Awaited<ReturnType<typeof respond>>): string {
  return res.output
    .filter((item) => item.type === "message" && Array.isArray(item.content))
    .flatMap((item) => item.content as { type?: string; text?: string }[])
    .filter((c) => c.type === "output_text" && typeof c.text === "string")
    .map((c) => c.text ?? "")
    .join("")
    .trim();
}

function parseModelJsonObject(text: string): Record<string, unknown> | null {
  const cleaned = text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  try {
    const parsed = JSON.parse(cleaned);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    const match = /\{[\s\S]*\}/.exec(cleaned);
    if (!match) return null;
    try {
      const parsed = JSON.parse(match[0]);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  }
  return null;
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
      invalid.push(raw.trim());
      continue;
    }
    valid.push({
      qualifiedName: `${hit.serverId}__${hit.toolName}`.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64),
      serverId: hit.serverId,
      toolName: hit.toolName,
      pinnedDigest: hit.definitionDigest,
      liveDigest: hit.definitionDigest,
      digestDrifted: false,
      driftSummary: null,
      effect: hit.effect,
      destructive: hit.destructive,
      description: hit.description,
    });
  }
  return { valid, invalid };
}

type VerifiedModelDraftResult =
  | {
      ok: true;
      draft: McpWorkflowDraftInput;
      pinnedPreview: McpWorkflowToolView[];
      warnings: string[];
    }
  | {
      ok: false;
      status: number;
      code: string;
      message: string;
    };

/**
 * Deterministic host verification of a model-produced workflow JSON payload.
 * Never invents or silently substitutes tools: ungrounded tools, non-read poll tools,
 * or invalid filter structures are explicitly rejected.
 */
function verifyModelDraft(
  parsed: Record<string, unknown>,
  catalog: McpCatalogServerSummary[],
  defaults: {
    name?: string;
    markdown?: string;
    stopWhen?: string;
    language: "en" | "zh-CN";
  },
): VerifiedModelDraftResult {
  const rawTools = Array.isArray(parsed.mcpTools)
    ? parsed.mcpTools.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
    : [];

  let pollObj: Record<string, unknown> | null = null;
  if (parsed.mcpPoll !== null && parsed.mcpPoll !== undefined) {
    if (typeof parsed.mcpPoll !== "object" || Array.isArray(parsed.mcpPoll)) {
      return {
        ok: false,
        status: 422,
        code: "invalid_poll",
        message: "生成的定时检查配置格式无效，请调整描述后重试。",
      };
    }
    pollObj = parsed.mcpPoll as Record<string, unknown>;
  }

  const allRefs = [...rawTools];
  if (pollObj && typeof pollObj.serverId === "string" && typeof pollObj.toolName === "string") {
    allRefs.unshift(`${pollObj.serverId}/${pollObj.toolName}`);
  }

  const { valid, invalid } = buildPinnedPreview(allRefs, catalog);
  if (invalid.length > 0) {
    return {
      ok: false,
      status: 422,
      code: "ungrounded_tools",
      message: `生成结果引用了未接入或未启用的工具（${invalid.join("、")}），已拒绝采用。请先前往「设置 → 外部工具」接入对应服务，或改用已启用的工具重新描述。`,
    };
  }
  if (!valid.length) {
    return {
      ok: false,
      status: 422,
      code: "no_tools_selected",
      message: "未能匹配到可用的已接入外部工具，请明确说明需要读取或操作的服务后再试。",
    };
  }

  let mcpPoll: McpWorkflowPollView | null = null;
  if (pollObj) {
    const serverId = typeof pollObj.serverId === "string" ? pollObj.serverId.trim() : "";
    const toolName = typeof pollObj.toolName === "string" ? pollObj.toolName.trim() : "";
    if (!serverId || !toolName) {
      return {
        ok: false,
        status: 422,
        code: "invalid_poll",
        message: "生成的定时检查配置缺少工具名称，请调整描述后重试。",
      };
    }
    const pollHit = valid.find(
      (t) => t.serverId.toLowerCase() === serverId.toLowerCase() && t.toolName === toolName,
    );
    if (!pollHit) {
      return {
        ok: false,
        status: 422,
        code: "ungrounded_poll_tool",
        message: `定时检查引用的工具（${serverId}/${toolName}）未启用，已拒绝采用。`,
      };
    }
    if (pollHit.effect !== "read" || pollHit.destructive) {
      return {
        ok: false,
        status: 422,
        code: "unsafe_poll_tool",
        message: `定时检查只能使用只读工具，已拒绝将写入工具「${pollHit.serverId}/${pollHit.toolName}」设为定时轮询。`,
      };
    }
    const rawInterval = Number(pollObj.intervalMinutes);
    const intervalMinutes = Number.isFinite(rawInterval)
      ? Math.max(1, Math.min(1440, Math.round(rawInterval)))
      : 15;
    mcpPoll = {
      serverId: pollHit.serverId,
      toolName: pollHit.toolName,
      intervalMinutes,
      ...(pollObj.args && typeof pollObj.args === "object" && !Array.isArray(pollObj.args)
        ? { args: pollObj.args as McpWorkflowPollView["args"] }
        : {}),
    };
  }

  let filters: RoutingFilter[] = [];
  if (parsed.filters !== undefined && parsed.filters !== null) {
    if (!Array.isArray(parsed.filters)) {
      return {
        ok: false,
        status: 422,
        code: "invalid_filters",
        message: "生成的筛选规则格式无效，请重试。",
      };
    }
    if (parsed.filters.length > 0) {
      const check = validateRoutingFilters(parsed.filters as RoutingFilter[]);
      if (!check.ok) {
        return {
          ok: false,
          status: 422,
          code: "invalid_filters",
          message: `生成的筛选规则无效：${check.errors.join("；")}`,
        };
      }
      filters = parsed.filters as RoutingFilter[];
    }
  }

  const name =
    typeof parsed.name === "string" && parsed.name.trim()
      ? parsed.name.trim().replace(/[\r\n]+/g, " ").slice(0, 80)
      : defaults.name?.trim().slice(0, 80) ?? "";
  const markdown =
    typeof parsed.markdown === "string" && parsed.markdown.trim()
      ? parsed.markdown.trim()
      : defaults.markdown?.trim() ?? "";
  const stopWhen =
    typeof parsed.stopWhen === "string" && parsed.stopWhen.trim()
      ? parsed.stopWhen.trim()
      : defaults.stopWhen?.trim() ?? "收到停止指令时停止";

  if (!name || !markdown) {
    return {
      ok: false,
      status: 422,
      code: "model_output_incomplete",
      message: "未能生成完整的工作流标题或规则说明，请补充需求后重试。",
    };
  }

  const draft: McpWorkflowDraftInput = {
    name,
    markdown,
    stopWhen,
    language: defaults.language,
    filters,
    mcpPoll,
    mcpTools: valid.map((t) => `${t.serverId}/${t.toolName}`),
  };

  const warnings: string[] = [];
  if (valid.some((t) => t.effect === "proposeHighWrite" || t.destructive)) {
    warnings.push("包含高风险或破坏性外部写入，每次执行前都会停下来征求你的批准。");
  }
  return { ok: true, draft, pinnedPreview: valid, warnings };
}

type ModelCompileResult =
  | { ok: true; data: McpWorkflowCompileResponse }
  | { ok: false; status: number; code: string; message: string };

/**
 * Strictly model-first compilation with deterministic host verification.
 * Never intercepts prompts with hardcoded service regexes and never falls back to keyword heuristics.
 */
async function compileWorkflowWithModel(
  env: Env,
  prompt: string,
  catalog: McpCatalogServerSummary[],
): Promise<ModelCompileResult> {
  const enabled = catalog.filter((s) => s.enabled && s.tools.length > 0);
  if (!enabled.length) {
    return {
      ok: true,
      data: {
        outcome: "missing_capability",
        missingServices: ["外部工具（MCP）"],
        reason: "当前工作台还没有启用任何外部工具，暂时无法创建外部工具工作流。",
        suggestion: "请先前往「设置 → 外部工具」接入并启用所需服务。",
      },
    };
  }
  if (!env.OPENAI_API_KEY || !env.OPENAI_BASE_URL) {
    return {
      ok: false,
      status: 503,
      code: "model_unavailable",
      message: "当前尚未配置模型服务，暂时无法解析工作流需求。",
    };
  }

  const toolLines = formatCatalogForModel(catalog);
  const instructions = [
    "You understand a user's plain-language workflow request and produce a grounded draft strictly from the tenant's REAL enabled MCP tools.",
    "Return ONLY valid JSON with no markdown fences or commentary.",
    "SEMANTIC GROUNDING RULES:",
    "1. Understand meaning, not raw keywords. Ordinary English/Chinese words (e.g., 'linear regression', 'notion of', 'slack time', 'address') do NOT refer to external services unless the user genuinely asks to integrate with that service.",
    "2. Never invent any tool that is not in the Enabled Tools list.",
    "3. Only bind write/destructive tools (tier=lowWrite, tier=proposeHighWrite, or destructive) when the user explicitly asks to create, edit, comment, label, or modify an external system. Otherwise choose read-only tools only.",
    "4. If the user genuinely needs an external service/capability that is NOT covered by Enabled Tools, return:",
    '{"outcome":"missing_capability","missingServices":["ServiceName"],"reason":"Plain Chinese explanation"}',
    "5. Otherwise return:",
    '{"outcome":"compiled","name":"Short Chinese title (<=28 chars)","markdown":"Clear plain-language instructions","stopWhen":"Stop condition in Chinese","mcpPoll":{"serverId":"...","toolName":"...","intervalMinutes":15}|null,"filters":[{"field":"draft"|"baseRef"|"action"|"conclusion","op":"eq"|"neq"|"in","value":false|"main"|["a"]}],"mcpTools":["serverId/toolName"]}',
    "6. mcpPoll MUST be null (manual/on-demand) or reference a tier=read non-destructive tool from Enabled Tools.",
    "",
    "Enabled Tools:",
    ...toolLines,
  ].join("\n");

  let text = "";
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
    text = extractModelOutputText(res);
  } catch {
    return {
      ok: false,
      status: 502,
      code: "model_error",
      message: "模型服务暂时不可用，请稍后重试。",
    };
  }

  const parsed = parseModelJsonObject(text);
  if (!parsed) {
    return {
      ok: false,
      status: 502,
      code: "model_output_invalid",
      message: "模型返回的结果无法解析，请重新尝试或把需求写得更具体一些。",
    };
  }

  if (parsed.outcome === "missing_capability") {
    const missingServices = Array.isArray(parsed.missingServices)
      ? parsed.missingServices.map((x) => String(x).trim()).filter(Boolean)
      : ["未接入外部能力"];
    return {
      ok: true,
      data: {
        outcome: "missing_capability",
        missingServices,
        reason:
          typeof parsed.reason === "string" && parsed.reason.trim()
            ? parsed.reason.trim()
            : `当前工作台尚未接入：${missingServices.join("、")}。`,
        suggestion: "请先前往「设置 → 外部工具」完成接入，或改用当前已启用的外部工具重新描述。",
      },
    };
  }

  if (parsed.outcome !== "compiled") {
    return {
      ok: false,
      status: 422,
      code: "model_output_invalid",
      message: "未能理解这条需求，请补充希望触发的事件和要执行的操作后重试。",
    };
  }

  const verified = verifyModelDraft(parsed, catalog, {
    name: prompt.trim().replace(/\s+/g, " ").slice(0, 28),
    markdown: prompt.trim(),
    stopWhen: "收到停止指令时停止",
    language: /[\u3400-\u9fff]/u.test(prompt) ? "zh-CN" : "en",
  });
  if (!verified.ok) return verified;

  return {
    ok: true,
    data: {
      outcome: "compiled",
      draft: verified.draft,
      pinnedPreview: verified.pinnedPreview,
      warnings: verified.warnings,
      compilerMode: "model",
    },
  };
}

function formatPollHuman(poll: McpWorkflowPollView | null | undefined): string {
  if (!poll) return "按需触发（不定时轮询）";
  return `每 ${poll.intervalMinutes} 分钟检查 ${poll.serverId}/${poll.toolName}`;
}

function diffWorkflowDrafts(
  before: McpWorkflowView,
  after: McpWorkflowDraftInput,
): McpWorkflowRefineChange[] {
  const changes: McpWorkflowRefineChange[] = [];
  if (before.name !== after.name) {
    changes.push({
      field: "name",
      label: "工作流名称",
      before: before.name,
      after: after.name,
    });
  }
  const beforePollStr = formatPollHuman(before.mcpPoll);
  const afterPollStr = formatPollHuman(after.mcpPoll);
  if (beforePollStr !== afterPollStr) {
    changes.push({
      field: "mcpPoll",
      label: "检查频率",
      before: beforePollStr,
      after: afterPollStr,
    });
  }
  const beforeFilters = before.filters ?? [];
  const afterFilters = after.filters ?? [];
  if (JSON.stringify(beforeFilters) !== JSON.stringify(afterFilters)) {
    changes.push({
      field: "filters",
      label: "筛选条件",
      before: beforeFilters.length ? renderFiltersHuman(beforeFilters, "zh-CN") : "无筛选条件",
      after: afterFilters.length ? renderFiltersHuman(afterFilters, "zh-CN") : "无筛选条件",
    });
  }
  const beforeTools = before.pinnedTools.map((t) => `${t.serverId}/${t.toolName}`);
  const afterTools = after.mcpTools;
  if (JSON.stringify(beforeTools) !== JSON.stringify(afterTools)) {
    changes.push({
      field: "mcpTools",
      label: "使用工具",
      before: beforeTools.join("、") || "无",
      after: afterTools.join("、") || "无",
    });
  }
  if (before.markdown.trim() !== after.markdown.trim()) {
    changes.push({
      field: "markdown",
      label: "规则说明",
      before: before.markdown,
      after: after.markdown,
    });
  }
  if (before.stopWhen.trim() !== after.stopWhen.trim()) {
    changes.push({
      field: "stopWhen",
      label: "停止条件",
      before: before.stopWhen,
      after: after.stopWhen,
    });
  }
  return changes;
}

type ModelRefineResult =
  | {
      ok: true;
      summary: string;
      changes: McpWorkflowRefineChange[];
      patchedDraft: McpWorkflowDraftInput;
    }
  | {
      ok: false;
      status: number;
      code: string;
      message: string;
    };

/**
 * Strictly model-first natural-language workflow refinement with deterministic host verification
 * and exact field-by-field diffing.
 */
async function refineWorkflowWithModel(
  env: Env,
  wf: McpWorkflowView,
  instruction: string,
  catalog: McpCatalogServerSummary[],
): Promise<ModelRefineResult> {
  if (!env.OPENAI_API_KEY || !env.OPENAI_BASE_URL) {
    return {
      ok: false,
      status: 503,
      code: "model_unavailable",
      message: "当前尚未配置模型服务，暂时无法解析规则微调指令。",
    };
  }

  const currentDraft: McpWorkflowDraftInput = {
    name: wf.name,
    markdown: wf.markdown,
    stopWhen: wf.stopWhen,
    language: wf.language,
    filters: wf.filters,
    mcpPoll: wf.mcpPoll,
    mcpTools: wf.pinnedTools.map((t) => `${t.serverId}/${t.toolName}`),
  };

  const toolLines = formatCatalogForModel(catalog);
  const instructions = [
    "You apply a user's natural-language edit instruction to an existing external-tool workflow draft.",
    "Return ONLY valid JSON with no markdown fences or commentary.",
    "RULES:",
    "1. Preserve every untouched field from the current workflow draft unless the user's instruction asks to change it.",
    "2. Never invent any tool not in Enabled Tools. Only add write/destructive tools when explicitly requested.",
    "3. mcpPoll MUST remain null or reference a tier=read non-destructive tool from Enabled Tools.",
    "4. If the instruction requires a service/tool that is not in Enabled Tools or cannot be safely applied, return:",
    '{"outcome":"cannot_apply","reason":"Plain Chinese explanation"}',
    "5. Otherwise return the complete updated workflow draft:",
    '{"outcome":"patched","name":"...","markdown":"...","stopWhen":"...","mcpPoll":{"serverId":"...","toolName":"...","intervalMinutes":15}|null,"filters":[...],"mcpTools":["serverId/toolName"]}',
    "",
    "Current Workflow Draft:",
    JSON.stringify(currentDraft),
    "",
    "Enabled Tools:",
    ...(toolLines.length ? toolLines : ["- (none)"]),
  ].join("\n");

  let text = "";
  try {
    const res = await respond({
      baseUrl: env.OPENAI_BASE_URL,
      apiKey: env.OPENAI_API_KEY,
      model: env.BRAIN_MODEL,
      instructions,
      input: [{ role: "user", content: instruction }],
      tools: [],
      maxOutputTokens: 900,
      singleAttempt: true,
    });
    text = extractModelOutputText(res);
  } catch {
    return {
      ok: false,
      status: 502,
      code: "model_error",
      message: "模型服务暂时不可用，请稍后重试。",
    };
  }

  const parsed = parseModelJsonObject(text);
  if (!parsed) {
    return {
      ok: false,
      status: 502,
      code: "model_output_invalid",
      message: "模型返回的修改方案无法解析，请重新描述要修改的内容。",
    };
  }

  if (parsed.outcome === "cannot_apply") {
    return {
      ok: false,
      status: 422,
      code: "cannot_apply",
      message:
        typeof parsed.reason === "string" && parsed.reason.trim()
          ? parsed.reason.trim()
          : "当前无法应用这条微调指令，请确认涉及的外部工具已接入并启用。",
    };
  }

  if (parsed.outcome !== "patched") {
    return {
      ok: false,
      status: 422,
      code: "model_output_invalid",
      message: "未能理解这条微调指令，请具体说明想调整的频率、筛选条件、工具或执行规则。",
    };
  }

  const verified = verifyModelDraft(parsed, catalog, {
    name: wf.name,
    markdown: wf.markdown,
    stopWhen: wf.stopWhen,
    language: wf.language,
  });
  if (!verified.ok) return verified;

  const changes = diffWorkflowDrafts(wf, verified.draft);
  if (!changes.length) {
    return {
      ok: false,
      status: 422,
      code: "no_changes",
      message: "根据你的说明，当前规则没有需要修改的部分。请描述具体想调整的内容。",
    };
  }

  const summary = changes.map((c) => `${c.label}已更新`).join("、");
  return { ok: true, summary, changes, patchedDraft: verified.draft };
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

  // POST /mcp-workflows/compile — model-first natural-language compilation with host grounding + per-user rate limit
  if (subPath.length === 1 && subPath[0] === "compile" && method === "POST") {
    const body = await readJsonBody(request);
    const prompt = typeof body?.prompt === "string" ? body.prompt.trim() : "";
    if (!prompt || prompt.length > 4000) {
      return apiError(400, "invalid_prompt", "请用 1 至 4000 字描述你希望创建的工作流。");
    }
    const catalog = await loadCatalog(env, tenant);
    const hasEnabledTools = catalog.some((s) => s.enabled && s.tools.length > 0);
    if (hasEnabledTools) {
      const quota = await brain.consoleMcpWorkflowCheckQuota(personId);
      if (!quota.allowed) return rateLimitedResponse(quota.retryAfterSec);
    }
    const compiled = await compileWorkflowWithModel(env, prompt, catalog);
    if (!compiled.ok) return apiError(compiled.status, compiled.code, compiled.message);
    return apiJson(compiled.data);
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

  // POST /mcp-workflows/:id/dry-run — honest read-only configuration check (0 external writes)
  if (subPath.length === 2 && subPath[1] === "dry-run" && method === "POST") {
    const res = await brain.consoleMcpWorkflowDryRun(tenant, wfId);
    if (!res.ok) return apiError(res.status, res.code, res.message);
    return apiJson(res.result);
  }

  // POST /mcp-workflows/:id/refine — model-first natural-language diff preview or confirmed draft apply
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
      if (!rows[0].canControl) {
        return apiError(403, "forbidden", "只有工作流设置人或管理员可以微调规则。");
      }
      if (rows[0].status === "stopped") {
        return apiError(409, "stopped", "已停止的工作流无法修改，请新建工作流。");
      }
      const quota = await brain.consoleMcpWorkflowCheckQuota(personId);
      if (!quota.allowed) return rateLimitedResponse(quota.retryAfterSec);
      const catalog = await loadCatalog(env, tenant);
      const preview = await refineWorkflowWithModel(env, rows[0], instruction, catalog);
      if (!preview.ok) return apiError(preview.status, preview.code, preview.message);
      return apiJson({
        mode: "preview",
        summary: preview.summary,
        changes: preview.changes,
        patchedDraft: preview.patchedDraft,
      });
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
