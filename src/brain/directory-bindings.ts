import { type ConnectorViewer } from "../connector-viewer";
import { originKey, type DirectoryOrigin } from "../channel-directory-index";
import type { BindingSummary } from "../channel-directory-types";
import { teamWorkflowsEnabled, type Env } from "../env";
import { ownedBy } from "../person-identity";
import { timerRoom, workflowRoom } from "./channel-directory";
import type { BrainStore } from "./store";
import { runSummary } from "./binding-runs";
import { consoleTimer } from "./console-timer";
import { activity } from "./workflow-activity";
import { workflowStanding } from "./workflow-console";
import { definitions, workflowName, type Confirmed } from "./workflow-records";

export type BindingKey = { kind: "timer" | "workflow"; id: string };
export type OwnerSummary = Omit<BindingSummary, "place">;

/** The registry supplies candidate keys. Re-derive the owning audience from the native row before projecting it. */
export async function projectBindings(
  s: BrainStore,
  env: Env,
  viewer: ConnectorViewer,
  requestedOrigin: string,
  keys: BindingKey[],
) {
  if (s.scope().tenant !== viewer.tenant || !viewer.entry || keys.length > 48) return [];
  const rows: OwnerSummary[] = [];
  const admits = (origin: DirectoryOrigin | null): origin is DirectoryOrigin =>
    !!origin &&
    requestedOrigin === originKey(origin) &&
    (origin.channel === "feishu_group" || ownedBy({ entry: viewer.entry }, origin.entry));
  for (const { kind, id } of keys) {
    if (kind === "timer") {
      const origin = timerRoom(s, id);
      if (!admits(origin)) continue;
      const projected = await consoleTimer(env,s,viewer,id,false,{ directoryOrigin: requestedOrigin });
      if (!projected || projected === "unavailable") continue;
      const { name, setter, status: standing, lastRun, detailRef, schedule, isSetter, attention, read } = projected.item;
      rows.push({ kind, id, name, setter, standing, lastRun, detailRef, schedule, isSetter, attention, read });
    } else {
      const row = definitions(s, id)[0];
      if (!row) continue;
      const def: Confirmed = JSON.parse(row.value),
        origin = workflowRoom(s, def);
      if (!admits(origin)) continue;
      const { recentTurns, usageToday, parked } = activity(
        s,
        id,
        def.active.generation,
        1,
        teamWorkflowsEnabled(env),
      );
      const { status, pauseReason } = workflowStanding(
        s,
        id,
        def,
        parked,
        viewer,
        viewer.role === "agentAdmin",
      );
      rows.push({
        kind,
        id,
        name: workflowName(s, id),
        standing: status,
        setter: ownedBy(viewer, def.active.spec.setter.entry) ? { name: "我" } : null,
        ...(pauseReason && { pauseReason }),
        budget: { dailyTokens: def.active.spec.revision.limits.dailyTokens, usedToday: usageToday.tokens },
        lastRun: runSummary(s, viewer, origin, recentTurns[0]),
      });
    }
  }
  return rows;
}
