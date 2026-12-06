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
export type WorkflowPage = Page<WorkflowRow> & { requestLimitReached?: true };

export function workflowAttention(row: Pick<WorkflowRow, "id" | "attention">): Attention {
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

// The server may return only two candidates, or none visible to the viewer, per request.
const maxPageRequests = 10;

async function readWorkflowPages(
  agent: string, cursor: string | null, signal: AbortSignal, fillTimerList: boolean,
  publish?: (page: WorkflowPage) => void,
): Promise<WorkflowPage> {
  const path = "agents/" + encodeURIComponent(agent) + "/workflows";
  const items: WorkflowRow[] = [];
  const seen = new Set<string>();
  let incomplete = false;
  for (let request = 1; ; request++) {
    signal.throwIfAborted();
    const query = cursor ? "?" + new URLSearchParams({ cursor }) : "";
    if (cursor) seen.add(cursor);
    const page = await api<Page<WorkflowRow>>(path + query, undefined, signal);
    signal.throwIfAborted();
    items.push(...page.items);
    incomplete ||= !!page.incomplete;
    const next = page.nextCursor;
    if (!next) return { items, ...(incomplete && { incomplete: true }) };
    if (seen.has(next)) throw new Error("工作流分页未能继续。");
    const filled = items.length > 0 && (!fillTimerList || !next.startsWith("timer.") || items.length >= 19);
    if (filled || request === maxPageRequests) {
      return {
        items, nextCursor: next,
        ...((incomplete || (!fillTimerList && request === maxPageRequests)) && { incomplete: true }),
        ...(fillTimerList && !filled && { requestLimitReached: true }),
      };
    }
    publish?.({ items: items.slice(), nextCursor: next, ...(incomplete && { incomplete: true }) });
    cursor = next;
  }
}

export function readWorkflowPage(agent: string, cursor: string | null, signal: AbortSignal) {
  return readWorkflowPages(agent, cursor, signal, false);
}

export function readWorkflowListPage(agent: string, cursor: string | null, signal: AbortSignal, publish?: (page: WorkflowPage) => void) {
  return readWorkflowPages(agent, cursor, signal, true, publish);
}
