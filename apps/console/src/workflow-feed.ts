import type { Page } from "../../../src/channel-directory-types";
import type {
  TimerDetail,
  TimerListItem,
  TimerRepository,
  WorkflowFeedDetail,
  WorkflowFeedItem,
} from "../../../src/workflow-types";
import { api, apiResponse } from "./api";

type Attention = TimerListItem["attention"];
export type WorkflowRow = WorkflowFeedItem & { attention?: Attention };
export type WorkflowPage = Page<WorkflowRow>;

export function workflowAttention(row: WorkflowRow): Attention {
  return row.attention === undefined ? "other" : row.attention;
}

export function workflowDetailRef(row: WorkflowRow): string {
  return row.kind === "timer" ? row.detailRef : row.id;
}

export function timerRepositoryAction(row: TimerRepository) {
  if (row.next === "resume_here" && row.resume)
    return { kind: "resume", itemRef: row.resume.itemRef, facts: row.resume } as const;
  if ((row.next === "request_prompt" || row.next === "reply_to_prompt") && row.itemRef)
    return { kind: "request-prompt", itemRef: row.itemRef } as const;
  return null;
}

type TimerActionKind = NonNullable<ReturnType<typeof timerRepositoryAction>>["kind"];

/** Reuse the displayed revision and the key for this user attempt, including after a lost response. */
export async function submitTimerRepositoryAction(
  agent: string,
  timer: TimerDetail,
  repository: string,
  intent: TimerActionKind,
  key: string,
  signal: AbortSignal,
): Promise<"queued" | "resumed"> {
  const row = timer.read.repositories.find((item) => item.repo === repository);
  const action = row && timerRepositoryAction(row);
  if (action?.kind !== intent) throw new Error("当前记录无法执行这个操作，请刷新后再试。");
  const path = [
    "agents",
    agent,
    "workflows",
    timer.detailRef,
    "timer-reads",
    action.itemRef,
    intent,
  ]
    .map(encodeURIComponent)
    .join("/");
  const { data, status } = await apiResponse<{ state?: string }>(path, {}, signal, {
    method: "POST",
    headers: { "If-Match": '"' + timer.etag + '"', "Idempotency-Key": key },
  });
  if (intent === "request-prompt" && status === 202 && data?.state === "queued") return "queued";
  if (intent === "resume" && status === 200 && data?.state === "resumed") return "resumed";
  throw new Error("暂时无法确认操作结果，请刷新查看当前状态。");
}

export function readWorkflowDetail(agent: string, ref: string, signal: AbortSignal) {
  return api<WorkflowFeedDetail>(
    "agents/" + encodeURIComponent(agent) + "/workflows/" + encodeURIComponent(ref),
    undefined,
    signal,
  );
}

export async function readWorkflowPage(
  agent: string,
  cursor: string | null,
  signal: AbortSignal,
): Promise<WorkflowPage> {
  const path = "agents/" + encodeURIComponent(agent) + "/workflows";
  const seen = new Set<string>();
  let incomplete = false;
  for (;;) {
    signal.throwIfAborted();
    const query = cursor ? "?" + new URLSearchParams({ cursor }) : "";
    if (cursor) seen.add(cursor);
    const page = await api<WorkflowPage>(path + query, undefined, signal);
    if (page.incomplete) incomplete = true;
    if (page.items.length || !page.nextCursor) {
      return incomplete ? { ...page, incomplete: true } : page;
    }
    // A page may consist entirely of candidates outside the viewer's scope.
    if (seen.has(page.nextCursor)) throw new Error("工作流分页未能继续。");
    cursor = page.nextCursor;
  }
}

/** Timer candidates arrive two at a time. Fill a list page without exhausting a large directory on every refresh. */
export async function readWorkflowListPage(agent: string, cursor: string | null, signal: AbortSignal): Promise<WorkflowPage> {
  const items: WorkflowRow[] = [];
  const seen = new Set<string>();
  let incomplete = false;
  for (;;) {
    if (cursor) seen.add(cursor);
    const page = await readWorkflowPage(agent, cursor, signal);
    items.push(...page.items);
    incomplete ||= !!page.incomplete;
    const next = page.nextCursor;
    if (!next?.startsWith("timer.") || items.length > 18) {
      return { items, ...(next && { nextCursor: next }), ...(incomplete && { incomplete: true }) };
    }
    if (seen.has(next)) throw new Error("工作流分页未能继续。");
    cursor = next;
  }
}
