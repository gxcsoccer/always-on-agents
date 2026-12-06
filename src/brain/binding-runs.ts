import { viewerChatEntry, type ConnectorViewer } from "../connector-viewer";
import type { DirectoryOrigin } from "../channel-directory-index";
import type { BindingSummary } from "../channel-directory-types";
import type { Entry } from "../connectors/declarations";
import { ownedBy } from "../person-identity";
import type { RunOutcome } from "../run-panel";
import type { BrainStore } from "./store";
import { canonicalTurnIdSql } from "./turn-runs";

export function runSummary(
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

/** Each firing points to a native turn. Coalesced firings share one outcome and audience. */
export function timerRuns(
  s: BrainStore, viewer: ConnectorViewer, origin: DirectoryOrigin,
  id: string, session: string, limit: number,
) {
  if (!s.turns) return [];
  const rows = s.rows<{ at: number; outcome: RunOutcome; turn_id: string }>(
    `SELECT r.decided AS at,r.outcome,r.id AS turn_id
     FROM inbox i JOIN turn_runs r ON r.id=${canonicalTurnIdSql("inbound", "cast(i.id AS TEXT)")}
     WHERE i.source='timer' AND i.kind='timer' AND i.session_key=? AND json_extract(i.principal,'$.id')=?
     ORDER BY i.id DESC LIMIT ?`, session, id, limit,
  );
  const seen = new Set<string>();
  return rows.flatMap(row => {
    if (seen.has(row.turn_id)) return [];
    seen.add(row.turn_id);
    return [runSummary(s, viewer, origin,
      { ...row, run: { turn_id: row.turn_id, scope: s.scopeName() } }, { id, session })];
  });
}
