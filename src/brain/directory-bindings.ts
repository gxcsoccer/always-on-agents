import { viewerChatEntry, type ConnectorViewer } from "../connector-viewer";
import { originKey, type DirectoryOrigin } from "../channel-directory-index";
import type { BindingSummary } from "../channel-directory-types";
import type { Entry } from "../connectors/declarations";
import { teamWorkflowsEnabled, type Env } from "../env";
import { ownedBy } from "../person-identity";
import type { RunOutcome } from "../run-panel";
import { timerRoom, workflowRoom } from "./channel-directory";
import type { BrainStore } from "./store";
import { canonicalTurnIdSql } from "./turn-runs";
import { activity } from "./workflow-activity";
import { workflowStanding } from "./workflow-console";
import { definitions, workflowName, type Confirmed } from "./workflow-records";

export type BindingKey = { kind: "timer" | "workflow"; id: string };
export type OwnerSummary = Omit<BindingSummary, "place">;

function runSummary(
  s: BrainStore,
  viewer: ConnectorViewer,
  origin: DirectoryOrigin,
  last?: { at: number | null; outcome: RunOutcome; run?: { turn_id: string; scope: string } | null },
  timer?: { id: string; session: string },
): BindingSummary["lastRun"] {
  if (!last || last.at === null) return null;
  if (!last.run) return { at: last.at, outcome: last.outcome, run: null };
  const row = s.turns?.get(last.run.turn_id);
  if (!row || last.run.scope !== s.scopeName()) return null;
  const authority = s.turns!.authority(row, s.scope());
  // A coalesced turn can have inputs from multiple conversations. Check the native participants.
  const participants = s.stops.inputs(row.id);
  const samePlace = (entry: Entry | null) =>
    origin.channel === "feishu_group"
      ? entry?.issuer === "feishu" && entry.realm === origin.realm
      : ownedBy({ entry: origin.entry }, entry);
  if (!participants.every((p) => samePlace(p.entry)) || !samePlace(authority.entry)) {
    // An ordinary timer may have no delegated identity. Its own firing still has a visible
    // outcome, but provides no panel reference unless every input is admitted by native policy.
    if (!timer || !participants.length) return null;
    const matched = s.rows<{ n: number }>(
      `SELECT count(*) AS n FROM turn_runs r JOIN inbox i ON i.id=r.input_ref
      WHERE (r.id=? OR r.merged_into=?) AND i.source='timer' AND i.kind='timer' AND i.session_key=?
      AND json_extract(i.principal,'$.id')=?`,
      row.id,
      row.id,
      timer.session,
      timer.id,
    )[0].n;
    return matched === participants.length ? { at: last.at, outcome: last.outcome, run: null } : null;
  }
  const reachable =
    viewer.role === "agentAdmin" ||
    (origin.channel === "feishu_group"
      ? viewerChatEntry(viewer)?.realm === origin.realm
      : ownedBy({ entry: viewer.entry }, origin.entry));
  return { at: last.at, outcome: last.outcome, run: reachable ? last.run : null };
}

/** The registry supplies candidate keys. Re-derive the owning audience from the native row before projecting it. */
export function projectBindings(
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
      const timer = s.rows<{ note: string; status: string; delegation: string | null; session_key: string }>(
        "SELECT note,status,delegation,session_key FROM timers WHERE id=?",
        id,
      )[0];
      const delegated = timer.delegation && JSON.parse(timer.delegation);
      const setter =
        delegated?.connector === "feishu" &&
        delegated.person &&
        delegated.origin?.app_id &&
        delegated.origin.tenant_key
          ? {
              issuer: "feishu",
              realm: JSON.stringify([delegated.origin.app_id, delegated.origin.tenant_key]),
              subject: delegated.person,
            }
          : null;
      const last =
        s.turns &&
        s.rows<{ at: number; outcome: RunOutcome; turn_id: string }>(
          `SELECT r.decided AS at,r.outcome,r.id AS turn_id
        FROM inbox i JOIN turn_runs r ON r.id=${canonicalTurnIdSql("inbound", "cast(i.id AS TEXT)")}
        WHERE i.source='timer' AND i.kind='timer' AND i.session_key=? AND json_extract(i.principal,'$.id')=?
        ORDER BY i.id DESC LIMIT 1`,
          timer.session_key,
          id,
        )[0];
      rows.push({
        kind,
        id,
        name: origin.channel === "feishu_group" ? "定时任务" : timer.note.slice(0, 160) || "定时任务",
        setter: ownedBy(viewer, setter) ? { name: "我" } : null,
        standing: timer.status === "active" ? "active" : timer.status === "paused" ? "paused" : "stopped",
        lastRun: runSummary(
          s,
          viewer,
          origin,
          last && { ...last, run: { turn_id: last.turn_id, scope: s.scopeName() } },
          { id, session: timer.session_key },
        ),
      });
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
