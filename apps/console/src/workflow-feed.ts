import type { Page } from "../../../src/channel-directory-types";
import type {
  TimerRepository,
  WorkflowFeedDetail,
  WorkflowFeedItem,
} from "../../../src/workflow-types";
import { api } from "./api";

type Attention = "viewer" | "other" | null;
export type WorkflowRow = WorkflowFeedItem & { attention?: Attention };
export type WorkflowPage = Page<WorkflowRow>;

export function workflowAttention(row: WorkflowRow): Attention {
  return row.attention === undefined ? "other" : row.attention;
}

export function workflowDetailRef(row: WorkflowRow): string {
  return row.kind === "timer" ? row.detailRef : row.id;
}

export function repositoryConfirmation(row: TimerRepository) {
  if (row.resumeVia === "original_entry") return { via: "original_entry" } as const;
  if (row.can.resume && row.resume) return { via: "current_entry", facts: row.resume } as const;
  return null;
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
