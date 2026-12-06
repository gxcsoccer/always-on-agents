import { originKey, type DirectoryOrigin } from "../channel-directory-index";
import type { WorkSummary } from "../channel-directory-types";
import type { ConnectorViewer } from "../connector-viewer";
import type { Entry } from "../connectors/declarations";
import { ownedBy } from "../person-identity";
import { runReasonText } from "../run-reason-text";
import { openOutcome, outcomeReasons, sameEntry } from "../run-panel";
import { webSessionKey } from "../web/history";
import { room, timerRoom, workflowRoom } from "./channel-directory";
import { placeOf } from "./reminders";
import type { BrainStore } from "./store";
import { canonicalTurnIdSql } from "./turn-runs";
import { has, type Confirmed } from "./workflow-records";

export type WorkKey = { kind: "task" | "turn"; id: string };
export type WorkIndexFields = Pick<WorkSummary, "source" | "status" | "updatedAt" | "startedAt"> & {
  recipient: Entry | null;
  issue: boolean;
  repository?: string;
};
type Native = WorkIndexFields &
  Pick<WorkSummary, "outcome" | "title" | "endedAt" | "run"> & {
    requester: Entry | null;
    reason: string | null;
    origin: DirectoryOrigin;
    validUntil?: number;
  };
type Task = {
  id: string;
  status: string;
  session_key: string;
  requested_by: string | null;
  created_at: number;
  updated_at: number;
  target: string;
  askTarget: string | null;
  request: string | null;
  person: string | null;
  realm: string | null;
  addressed: number | null;
};
const finished = new Set(["succeeded", "failed", "lost", "cancelled"]);
const issues = new Set([
  "unknown",
  "execution_error",
  "send_failed",
  "incomplete",
  "delivery_unconfirmed",
]);

function visibleReason(turn: { outcome: keyof typeof outcomeReasons; reason: keyof typeof runReasonText }) {
  const codes: readonly string[] = Object.hasOwn(outcomeReasons, turn.outcome) ? outcomeReasons[turn.outcome] : [];
  return codes.includes(turn.reason) ? runReasonText[turn.reason] : null;
}

function taskWork(s: BrainStore, id: string): Native | null {
  const t = s.rows<Task>(
    `SELECT t.id,t.status,t.session_key,t.requested_by,t.created_at,t.updated_at,w.target,
    i.text AS request,json_extract(i.principal,'$.id') AS person,
    CASE WHEN json_type(i.data,'$.origin.tenant_key')='text' AND json_extract(i.data,'$.origin.app_id')=json_extract(w.target,'$.address.app_id')
      THEN json_array(json_extract(i.data,'$.origin.app_id'),json_extract(i.data,'$.origin.tenant_key')) END AS realm,
    (json_extract(i.data,'$.mentioned_agent')=1 OR json_extract(i.data,'$.direct')=1) AS addressed,
    (SELECT o.target FROM outbox o WHERE o.idem=json_extract(t.pending,'$.ask') AND json_extract(o.ask,'$.id')=o.idem
      AND o.status='sent' AND o.closed IS NULL AND o.guard IS NULL AND (o.reads IS NULL OR o.reads='[]')
      AND t.status='needs_input' AND t.answering IS NULL
      AND NOT EXISTS(SELECT 1 FROM unsettled u WHERE u.ask=o.idem)
      AND NOT EXISTS(SELECT 1 FROM inbox submitted WHERE submitted.source='web' AND submitted.source_id='decision:'||o.idem)) AS askTarget
    FROM tasks t JOIN task_where w ON w.task_id=t.id LEFT JOIN task_run tr ON tr.task_id=t.id
    LEFT JOIN inbox i ON i.id=(SELECT j.id FROM inbox j WHERE j.run_id=tr.run_id AND j.session_key=t.session_key
      AND j.source=json_extract(w.target,'$.connector') AND j.kind='message' AND json_extract(j.principal,'$.kind')='human'
      AND json_extract(j.principal,'$.explicit')=1 AND coalesce(json_extract(j.principal,'$.unlinked'),0)=0
      AND json_extract(j.principal,'$.id')=t.requested_by AND j.status!='dropped'
      AND json_type(j.data,'$.card') IS NULL AND json_type(j.data,'$.routed_from') IS NULL
      AND json_type(j.data,'$.ambient') IS NULL AND json_type(j.data,'$.question') IS NULL
      AND NOT EXISTS(SELECT 1 FROM revisions r WHERE r.subject=j.source||':message:'||j.source_id AND r.deleted=1)
      AND (j.source='web' OR json_extract(j.reply_to,'$.address.chat_id')=json_extract(w.target,'$.address.chat_id'))
      ORDER BY j.id DESC LIMIT 1)
    WHERE t.id=?`,
    id,
  )[0];
  if (!t || !t.requested_by) return null;
  const target = JSON.parse(t.target),
    scope = s.scope();
  let entry: Entry;
  if (target.connector === "web" && target.address.session === webSessionKey)
    entry = { issuer: "web", realm: scope.tenant, subject: t.requested_by };
  else if (
    target.connector === "feishu" &&
    t.realm &&
    t.person &&
    t.addressed &&
    !target.address.visible_to &&
    !target.address.open_id &&
    (scope.kind !== "chat" || target.address.chat_id === scope.id)
  )
    entry = { issuer: "feishu", realm: t.realm, subject: t.person };
  else return null;
  const origin = room(s, t.session_key, entry);
  if (!origin) return null;
  const turnId =
    s.turns &&
    s.rows<{ id: string | null }>("SELECT " + canonicalTurnIdSql("task", "?") + " AS id", id)[0].id;
  const turn = turnId && s.turns?.get(turnId);
  const safe =
    turn &&
    s.stops
      .inputs(turn.id)
      .every(
        ({ entry: e }) =>
          e &&
          e.realm === entry.realm &&
          e.issuer === entry.issuer &&
          (scope.kind === "chat" || e.subject === entry.subject),
      );
  const ask = t.askTarget && JSON.parse(t.askTarget);
  const addressed =
    ask &&
    ask.connector === target.connector &&
    (placeOf(t.askTarget) === placeOf(t.target) ||
      (target.connector === "feishu" &&
        ask.address.app_id === target.address.app_id &&
        ask.address.chat_id === target.address.chat_id &&
        ask.address.visible_to === entry.subject));
  return {
    origin,
    source: origin.channel,
    requester: entry,
    reason: safe && turn ? visibleReason(turn) : null,
    title: origin.channel === "web" ? t.request?.slice(0, 100) || "网页交办的工作" : "交办的工作",
    startedAt: t.created_at,
    updatedAt: t.updated_at,
    endedAt: finished.has(t.status) ? t.updated_at : null,
    status: finished.has(t.status) ? "finished" : t.status === "needs_input" ? "waiting" : "open",
    issue: ["failed", "lost", "unconfirmed"].includes(t.status),
    recipient: addressed ? entry : null,
    outcome: safe && turn ? turn.outcome : null,
    run: safe && turn ? { turn_id: turn.id, scope: s.scopeName() } : null,
  };
}

function turnWork(s: BrainStore, id: string): Native | null {
  const turn = s.turns?.get(id);
  if (
    !turn ||
    turn.merged_into ||
    s.rows(
      `SELECT 1 FROM turn_origins o JOIN turn_runs r ON r.id=o.turn
    JOIN tasks t ON t.id=o.source WHERE o.kind='task' AND coalesce(r.merged_into,r.id)=? LIMIT 1`,
      id,
    ).length
  )
    return null;
  const members = s.rows<{ id: string; input_ref: number | null; authority: string }>(
    "SELECT id,input_ref,authority FROM turn_runs WHERE id=? OR merged_into=?",
    id,
    id,
  );
  let origin: DirectoryOrigin | null = null,
    source: WorkSummary["source"] | undefined,
    repository: string | undefined;
  let requester: Entry | null | undefined;
  for (const m of members) {
    const authority = s.turns!.authority(m, s.scope());
    const input =
      m.input_ref &&
      s.rows<{
        session_key: string;
        source: string;
        data: string;
        principal: string;
        reply_to: string;
      }>(
        "SELECT session_key,source,data,principal,reply_to FROM inbox WHERE id=? AND status!='dropped' AND NOT EXISTS(SELECT 1 FROM revisions r WHERE r.subject=inbox.source||':message:'||inbox.source_id AND r.deleted=1)",
        m.input_ref,
      )[0];
    let candidate: DirectoryOrigin | null = null,
      channel: WorkSummary["source"] | undefined;
    if (input && authority.kind === "chat" && authority.entry) {
      const d = JSON.parse(input.data ?? "{}"),
        dest = JSON.parse(input.reply_to ?? "null");
      if (
        d.card ||
        d.routed_from ||
        d.ambient ||
        d.about_question ||
        !dest ||
        dest.address.visible_to ||
        dest.address.open_id
      )
        return null;
      if (
        s.scope().kind === "chat" &&
        (!d.mentioned_agent || dest.address.chat_id !== s.scope().id)
      )
        return null;
      candidate = room(s, input.session_key, authority.entry);
      channel = candidate?.channel;
    } else if (input && authority.kind === "timer" && input.source === "timer") {
      candidate = timerRoom(s, JSON.parse(input.principal).id);
      channel = "timer";
    } else if (authority.kind === "workflow" && has(s, "workflow_batches")) {
      const row = s.rows<{ value: string; channels: string | null; resources: string | null }>(
        `SELECT d.value,
        (SELECT group_concat(DISTINCT json_extract(value,'$.source')) FROM workflow_envelopes WHERE batch=b.id) AS channels,
        (SELECT group_concat(DISTINCT json_extract(value,'$.resource')) FROM workflow_envelopes WHERE batch=b.id) AS resources
        FROM turn_origins o JOIN workflow_batches b ON b.id=o.source
        JOIN team_workflows d ON d.id=b.binding AND d.tenant=b.tenant AND d.kind='definition'
        WHERE o.turn=? AND o.kind='workflow' AND json_extract(d.value,'$.active.generation')=b.generation
        AND coalesce(json_extract(d.value,'$.deleted'),0)=0`,
        id,
      )[0];
      if (row) {
        const def = JSON.parse(row.value) as Confirmed;
        if (!ownedBy({ entry: def.active.spec.setter.entry }, authority.entry)) return null;
        candidate = workflowRoom(s, def);
        if (
          row.channels === "event" &&
          row.resources &&
          /^[1-9][0-9]*$/.test(row.resources) &&
          def.active.spec.grants.some(
            (g) => g.connector === "github" && g.resource === row.resources,
          )
        ) {
          repository = row.resources;
          channel = "github";
        } else channel = row.channels === "schedule" ? "timer" : candidate?.channel;
      }
    }
    const author = input && authority.kind === "chat" ? authority.entry : null;
    if (requester === undefined) requester = author;
    else if (!sameEntry(requester, author)) requester = null;
    if (!candidate || !channel || (origin && originKey(origin) !== originKey(candidate)))
      return null;
    origin = candidate;
    source = source && source !== channel ? origin.channel : channel;
  }
  if (!origin || !source) return null;
  const waiting = turn.outcome === "waiting_confirmation" || turn.outcome === "waiting_grant";
  const person: Entry | null = waiting && turn.subject ? JSON.parse(turn.subject) : null;
  const decision =
    person &&
    s.rows<{ until: number }>(
      `SELECT c.until FROM turn_origins o
    JOIN continuations c ON c.id=o.source WHERE o.turn=? AND o.kind='request' AND c.status='waiting'
    AND c.ended_at IS NULL AND c.until>? AND c.person=? AND EXISTS(SELECT 1 FROM outbox card
    WHERE card.interaction=c.interaction AND card.status='sent' AND card.closed IS NULL) ORDER BY c.until LIMIT 1`,
      id,
      Date.now(),
      person.subject,
    )[0];
  return {
    origin,
    source,
    repository,
    requester: requester ?? null,
    reason: visibleReason(turn),
    title: source === "timer" ? "定时运行" : "运行记录",
    outcome: turn.outcome,
    status: waiting ? "waiting" : openOutcome(turn.outcome) ? "open" : "finished",
    startedAt: turn.started,
    endedAt: turn.ended,
    updatedAt: turn.decided,
    issue: issues.has(turn.outcome),
    recipient: decision ? person : null,
    validUntil: decision?.until,
    run: s.stops.inputs(id).every((p) => p.entry !== null)
      ? { turn_id: id, scope: s.scopeName() }
      : null,
  };
}

const native = (s: BrainStore, key: WorkKey) =>
  key.kind === "turn" ? turnWork(s, key.id) : taskWork(s, key.id);

export function workIndex(s: BrainStore, key: WorkKey) {
  const row = native(s, key);
  if (!row) return { origin: null, fields: null };
  const { origin, source, status, updatedAt, startedAt, recipient, issue, repository } = row;
  return { origin, fields: { source, status, updatedAt, startedAt, recipient, issue, repository } };
}

export function projectWorks(
  s: BrainStore,
  viewer: ConnectorViewer,
  place: string,
  keys: WorkKey[],
  since: number,
) {
  if (viewer.tenant !== s.scope().tenant || !viewer.entry || keys.length > 64) return [];
  return keys.flatMap((key) => {
    const row = native(s, key);
    if (
      !row ||
      originKey(row.origin) !== place ||
      (row.startedAt ?? 0) < since ||
      (row.origin.channel !== "feishu_group" && !ownedBy({ entry: viewer.entry }, row.origin.entry))
    )
      return [];
    const { origin, requester, recipient, issue, repository, validUntil, ...work } = row;
    return [
      {
        key,
        requester,
        work: { ...work, requesterName: ownedBy(viewer, requester) ? "你" : null, id: key.id, needsMe: ownedBy(viewer, recipient) },
        issue,
        repository,
        validUntil,
      },
    ];
  });
}
