import type { Env } from "../env";
import type { WatchKind } from "../registry";

/** Rollout is explicit. Existing installations retain the #223 watch behaviour until enabled. */
export const guidanceEnabled = (env: Env) => env.GITHUB_CAPABILITY_GUIDANCE === "1";

export const TOKEN_PERMISSIONS = {
  write: { contents: "write", pull_requests: "write", issues: "write" },
  read: { contents: "read", pull_requests: "read", issues: "read" },
  public: { metadata: "read" },
  signed: { contents: "write", pull_requests: "read" },
  merge: { contents: "write", pull_requests: "read" },
  "issue-close": { issues: "write" },
  cover: { metadata: "read" },
  issues: { issues: "read" },
  pulls: { pull_requests: "read" },
  review: { pull_requests: "write" },
  answer: { issues: "write", pull_requests: "write" },
  ci: { pull_requests: "read", checks: "read" },
  actions: { actions: "read" },
  "ci-push": { contents: "write" },
  followup: { pull_requests: "read", checks: "read", statuses: "read", actions: "read" },
  "ci-repair-read": { contents: "read", pull_requests: "read" },
} as const;
export type TokenUse = keyof typeof TOKEN_PERMISSIONS;

export const WATCH_EVENTS = {
  issue: { event: "issues", permission: "issues" },
  pr: { event: "pull_request", permission: "pull_requests" },
  "issue.comment": { event: "issue_comment", permission: "issues" },
  "issue.state": { event: "issues", permission: "issues" },
  "pr.comment": { event: "issue_comment", permission: "pull_requests" },
  "pr.state": { event: "pull_request", permission: "pull_requests" },
  "pr.line": { event: "pull_request_review_comment", permission: "pull_requests" },
  "pr.request": { event: "pull_request", permission: "pull_requests" },
  "pr.review": { event: "pull_request_review", permission: "pull_requests" },
} as const satisfies Record<WatchKind, { event: string; permission: string }>;

const events = {
  issues: ["Issues", "issues"],
  pull_request: ["Pull request", "pull_requests"],
  issue_comment: ["Issue comment", "issues"],
  pull_request_review: ["Pull request review", "pull_requests"],
  pull_request_review_comment: ["Pull request review comment", "pull_requests"],
  check_run: ["Check run", "checks"],
  check_suite: ["Check suite", "checks"],
  workflow_run: ["Workflow run", "actions"],
  status: ["Status", "statuses"],
} as const;

export type AppEvent = keyof typeof events;
export const eventLabel = (event: AppEvent) => events[event][0];
type Requirements = { event?: AppEvent; permissions: Readonly<Record<string, "read" | "write">> };
const receiving = (event: AppEvent): Requirements => ({ event, permissions: { [events[event][1]]: "read" } });

export const CAPABILITIES = {
  review: { permissions: TOKEN_PERMISSIONS.review },
  push: { permissions: TOKEN_PERMISSIONS["ci-push"] },
  draft: { permissions: { ...TOKEN_PERMISSIONS["ci-push"], ...TOKEN_PERMISSIONS.review } },
  "ci.check_run": receiving("check_run"),
  "ci.check_suite": receiving("check_suite"),
  "ci.workflow_run": receiving("workflow_run"),
  "ci.status": receiving("status"),
  "mention.issue": { event: "issues", permissions: TOKEN_PERMISSIONS.answer },
  "mention.pr": { event: "pull_request", permissions: TOKEN_PERMISSIONS.answer },
  "mention.comment": { event: "issue_comment", permissions: TOKEN_PERMISSIONS.answer },
  "mention.line": { event: "pull_request_review_comment", permissions: TOKEN_PERMISSIONS.answer },
} as const satisfies Record<string, Requirements>;
export type Capability = keyof typeof CAPABILITIES;
export type Configuration = { events: readonly string[]; permissions: Readonly<Record<string, string>> };
export type Gap = { event?: AppEvent; permissions: Record<string, "read" | "write"> };
export type Readiness = { state: "ready" | "unknown" } | { state: "operator" | "installation_owner" | "syncing"; gap: Gap };

/** A repository webhook can supply the event for an ordinary watch. Private titles still require their own read. */
export function watchRequirements(kind: WatchKind, repositoryHook: boolean, privateInstallationRead: boolean): Requirements {
  const watch = WATCH_EVENTS[kind];
  const needs = repositoryHook ? { permissions: {} } : receiving(watch.event);
  return privateInstallationRead ? { ...needs, permissions: { ...needs.permissions, [watch.permission]: "read" } } : needs;
}

export function missing(needs: Requirements, seen: Configuration): Gap | undefined {
  const event = needs.event && !seen.events.includes(needs.event) ? needs.event : undefined;
  const permissions = Object.fromEntries(Object.entries(needs.permissions).filter(([key, level]) =>
    seen.permissions[key] !== "write" && seen.permissions[key] !== level));
  if (event || Object.keys(permissions).length) return { ...(event ? { event } : {}), permissions };
}

/** A pending event with all installation permissions granted calls for propagation, not another approval. */
export async function readiness(needs: Requirements, installed: Configuration, app: () => Promise<Configuration | undefined>): Promise<Readiness> {
  const gap = missing(needs, installed);
  if (!gap) return { state: "ready" };
  const declared = await app();
  if (!declared) return { state: "unknown" };
  // GitHub can briefly report an installed event or permission after its declaration was removed.
  // Report only requirements still absent at this installation.
  const registration = missing(gap, declared);
  if (registration) return { state: "operator", gap: registration };
  if (Object.keys(gap.permissions).length) return { state: "installation_owner", gap: { permissions: gap.permissions } };
  return { state: "syncing", gap };
}
