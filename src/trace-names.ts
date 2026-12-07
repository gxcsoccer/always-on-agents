/**
 * Span names and the words people see for them, kept in one place.
 *
 * Operation and attribute names follow the OpenTelemetry GenAI semantic conventions v0.1.0
 * (Development status: names can still change, and only this module should need to follow them).
 * https://opentelemetry.io/docs/specs/semconv/gen-ai/gen-ai-spans/
 */
export const GEN_AI = {
  chat: "chat",
  executeTool: "execute_tool",
  model: "gen_ai.request.model",
  inputTokens: "gen_ai.usage.input_tokens",
  cachedInputTokens: "gen_ai.usage.cache_read.input_tokens",
  outputTokens: "gen_ai.usage.output_tokens",
  tool: "gen_ai.tool.name",
} as const;

/** How a step ended, in words a tool's answer supports: never the answer itself. */
export const AOA_DISPOSITION = "aoa.disposition";
/** What a model call chose to do next: the declared tools it called, in order; empty when it ended the turn. */
export const AOA_NEXT = "aoa.next";
export type Disposition = "done" | "refused" | "deferred" | "failed" | "discarded" | "interrupted";
export const UNKNOWN_TOOL = "unknown";

export const chatSpanName = (model: string) => `${GEN_AI.chat} ${model}`;
export const toolSpanName = (tool: string) => `${GEN_AI.executeTool} ${tool}`;

/** What the person sees for a tool call. Fixed words only: never arguments, results or resource names. */
const TOOL_WORDS: Record<string, string> = {
  send_message: "发出回复",
  send_review: "发布评审",
  hand_over: "交给执行端",
  tell_work: "补充给执行端",
  work_status: "查看工作进展",
  cancel_work: "停止工作",
  answer_task: "回答执行端的问题",
  clarify: "向你确认",
  stop: "停止",
  cancel_request: "撤回请求",
  set_timer: "设定定时任务",
  cancel_timer: "取消定时任务",
  list_timers: "查看定时任务",
  request_timer_confirmation: "请你确认定时任务",
  confirm_reminder: "确认提醒",
  team_workflow: "处理工作流",
  memory_read: "查看记忆",
  memory_list: "查看记忆",
  memory_write: "记下",
  memory_delete: "删除记忆",
  read_history: "翻看聊天记录",
  read_side_chat: "翻看旁聊记录",
  reply_scope_set: "设定回复范围",
  resolve_review_targets: "确定要评审的内容",
  list_repo_watches: "查看关注的仓库",
  budget_reply: "说明用量",
  github_read: "读取 GitHub",
  github_api: "调用 GitHub",
  github_comment: "在 GitHub 上评论",
  github_create_issue: "在 GitHub 上建 issue",
  github_ready_pr: "把 PR 标为可评审",
  github_request_reviewers: "请人评审 PR",
  github_ci_follow: "关注 CI",
  github_watch_repo: "关注仓库",
  github_undo: "撤销 GitHub 上的操作",
  github_disconnect: "断开 GitHub",
  github_unlink_chat: "解除群和仓库的关联",
  feishu_read_document: "读取文档",
  doubao_ask: "询问豆包",
};

/** Read from a tool's answer by its documented shape, without keeping the answer. */
export function toolDisposition(output: string): Disposition {
  let v: unknown;
  try { v = JSON.parse(output); } catch { return "done"; }
  if (!v || typeof v !== "object" || Array.isArray(v)) return "done";
  const o = v as Record<string, unknown>;
  if ("put_off" in o || "waiting" in o) return "deferred";
  if (o.ok === false) return "refused";
  if ("error" in o) return "failed";
  return "done";
}

/** An attempt key that holds no provider text: FNV-1a over the call id, scoped to the run. */
export function toolAttempt(run: string, callId: string): string {
  let h = 0xcbf29ce484222325n;
  for (const c of new TextEncoder().encode(callId)) h = ((h ^ BigInt(c)) * 0x100000001b3n) & 0xffffffffffffffffn;
  return `tool:${run}:${h.toString(16)}`;
}

export function toolWords(tool: string): string {
  return TOOL_WORDS[tool] ?? "使用工具";
}

/** The step title for a recorded span, by its operation; null keeps the stored operation. */
export function stepWords(operation: string, attributes: Record<string, unknown>): string | null {
  if (operation === GEN_AI.chat) return "思考";
  if (operation === GEN_AI.executeTool && attributes[GEN_AI.tool] === "send_message") return "发出回复";
  if (operation === GEN_AI.executeTool && typeof attributes[GEN_AI.tool] === "string") return toolWords(attributes[GEN_AI.tool] as string);
  if (operation === "send") return "发出回复";
  return null;
}

/** The words for what a model call chose: "接着：查看记忆、发出回复", or "结束" when it called nothing. */
export function nextWords(next: unknown): string | null {
  if (!Array.isArray(next)) return null;
  if (!next.length) return "结束";
  const words = [...new Set(next.map((tool) => tool === "send_message" ? "发出回复" : toolWords(String(tool))))];
  return "接着：" + words.join("、");
}
