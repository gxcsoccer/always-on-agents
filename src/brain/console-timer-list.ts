import { originKey, type DirectoryOrigin } from "../channel-directory-index";
import { directoryPilot } from "../channel-directory-config";
import { workflowViewer, type ConnectorViewer } from "../connector-viewer";
import type { Env } from "../env";
import { ownedBy } from "../person-identity";
import { registry } from "../registry";
import { timerWindowSize } from "../timer-console-index";
import type { TimerListItem } from "../workflow-types";
import { timerRoom } from "./channel-directory";
import { consoleTimer, timerAudience, timerSnapshot } from "./console-timer";
import { delegationOf } from "./delegation";
import type { BrainStore } from "./store";

export type TimerCandidate = { id: string; origin: DirectoryOrigin; repositories: boolean };
export type ListedTimer = TimerListItem | "unavailable";

/** Local native facts let the feed skip stale references before spending a live proof. */
export function timerCandidates(s: BrainStore, viewer: ConnectorViewer, ids: string[]): TimerCandidate[] {
  if (s.scope().tenant !== viewer.tenant || !viewer.entry || ids.length > timerWindowSize) return [];
  const result: TimerCandidate[] = [];
  for (const id of ids) {
    const origin = timerRoom(s, id);
    if (!origin || (origin.channel !== "feishu_group" && !ownedBy({ entry: viewer.entry }, origin.entry))) continue;
    const d = delegationOf(s, id);
    result.push({ id, origin, repositories: !!(d?.repos.length || d?.grants?.length) });
  }
  return result;
}

/** Recheck native ownership and use one late audience proof for simple timers in the same room. */
export async function consoleTimerBatch(env: Env, s: BrainStore, viewer: ConnectorViewer, candidates: TimerCandidate[]) {
  const rows = new Map<string, ListedTimer>();
  const current = new Map(timerCandidates(s, viewer, candidates.map(row => row.id)).map(row => [row.id, row]));
  const groups = new Map<string, { origin: DirectoryOrigin; items: { item: TimerListItem; snapshot: string }[] }>();
  for (const candidate of candidates) {
    const { id } = candidate, live = current.get(id);
    if (!live) continue;
    const key = originKey(live.origin);
    if (key !== originKey(candidate.origin) || live.repositories !== candidate.repositories) {
      rows.set(id, "unavailable");
      continue;
    }
    // A repository read retains the independent before/after checks made with the viewer's credentials.
    const view = await consoleTimer(env, s, viewer, id, false,
      live.repositories ? {} : { directoryOrigin: key, withoutRepositoryProbes: true });
    if (view === "unavailable") rows.set(id, view);
    else if (view && live.repositories) rows.set(id, view.item);
    else if (view) {
      const group = groups.get(key);
      if (group) group.items.push(view);
      else groups.set(key, { origin: live.origin, items: [view] });
    }
  }
  if (!groups.size) return rows;
  const authority = await workflowViewer(env, viewer);
  for (const [key, { origin, items }] of groups) {
    const named: { name?: string } = {};
    const access = await timerAudience(env, viewer, s.scope(), origin, authority, named, false, true);
    if (access !== true) {
      if (access === "unknown") for (const { item } of items) rows.set(item.id, "unavailable");
      continue;
    }
    const name = origin.channel === "feishu_group" ? named.name || "飞书群" : origin.channel === "web" ? "我的网页会话" : "我的飞书私聊";
    const place = directoryPilot(env, viewer.tenant)?.mode === "read"
      ? await registry(env).consoleTimerPlace(viewer, s.scopeName(), key, name) : undefined;
    for (const { item, snapshot } of items) {
      if (JSON.stringify(timerSnapshot(s, item.id)) === snapshot) rows.set(item.id, { ...item, ...(place && { place }) });
    }
  }
  return rows;
}
