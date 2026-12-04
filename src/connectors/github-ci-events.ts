import { readCiObjectId } from "../git-object-id";
/** A signed delivery is a reason to read GitHub. Its conclusion alone never changes a PR. */
export const CI_EVENTS = new Set(["check_run", "check_suite", "workflow_run", "status"]);
export const CI_PR_ACTIONS = new Set(["opened", "reopened", "synchronize", "closed", "ready_for_review", "converted_to_draft", "edited"]);
export const positiveId = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const failed = new Set(["failure", "error", "timed_out", "action_required", "startup_failure", "cancelled", "stale"]);
export const ciFailure = (state: string) => failed.has(state);

export interface CiSignal {
  source: string;
  object: number;
  repoId: number;
  head: string;
  state: string;
  attempt: number;
  context: string;
  revision: string;
  hints: number[];
}

export function ciSignal(type: string, p: Record<string, any>): CiSignal | undefined {
  if (!CI_EVENTS.has(type) || !positiveId(p.repository?.id)) return;
  const status = type === "status";
  const item = status ? p : p[type];
  if (!item || (!status && (p.action !== "completed" || item.status !== "completed"))) return;
  const head = readCiObjectId(status ? p.sha : item.head_sha);
  const state = status ? p.state : item.conclusion;
  if (
    !head ||
    !positiveId(item.id) ||
    typeof state !== "string" ||
    !state ||
    (status && !["pending", "success", "error", "failure"].includes(state))
  )
    return;
  if (status && (typeof p.context !== "string" || !p.context || p.context.length > 255)) return;
  const attempt = type === "workflow_run" ? item.run_attempt : 0;
  if (type === "workflow_run" && !positiveId(attempt)) return;
  const hints = Array.isArray(item.pull_requests)
    ? [...new Set<number>(item.pull_requests.map((pr: any) => pr?.number).filter(positiveId))]
    : [];
  return {
    source: type,
    object: item.id,
    repoId: p.repository.id,
    head,
    state,
    attempt,
    context: status ? p.context : "",
    revision: String(item.completed_at ?? item.updated_at ?? item.created_at ?? ""),
    hints,
  };
}

export function ciKey(tenant: string, s: CiSignal): string {
  return JSON.stringify([tenant, s.repoId, s.source, s.object, s.head, s.attempt, s.context, s.state, s.revision]);
}

/** Pin a PR head only when any accompanying base uses the same object format. */
export function ciPullHead(headSha: unknown, baseSha?: unknown): string | undefined {
  const head = readCiObjectId(headSha);
  if (head && (baseSha === undefined || readCiObjectId(baseSha, head.length))) return head;
}

export function ciPull(p: any, repoId: number) {
  const head = ciPullHead(p?.head?.sha, p?.base?.sha);
  if (!positiveId(p?.number) || p.base?.repo?.id !== repoId || p.head?.repo?.id !== repoId || !head || p.state !== "open") return;
  return { number: p.number as number, head, ref: p.head.ref as unknown, automatic: p.draft === false && p.user?.type === "User" };
}
