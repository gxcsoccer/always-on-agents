import { liveViewerAdmin, linkIsCurrent, workflowViewer, type ConnectorViewer } from "../connector-viewer";
import { digest } from "../connectors/declarations/content";
import { chatFactsFor } from "../connectors/feishu-api";
import { chatIs, standsInChat } from "../connectors/feishu-docs";
import { grantName, repositoryOf } from "../connectors/github-grant";
import { readingIdentity, reminderGrant } from "../connectors/github-read";
import type { ReminderGrant } from "../connectors/types";
import type { Env } from "../env";
import { sameEntry } from "../run-panel";
import { ownedBy } from "../person-identity";
import type { TimerDetail, TimerNotice, TimerReadReason, TimerRepository } from "../workflow-types";
import { directoryPilot } from "../channel-directory-config";
import { registry } from "../registry";
import { timerDetailRef } from "../timer-console-index";
import { originKey } from "../channel-directory-index";
import { timerLastRun } from "./binding-runs";
import { timerRoom } from "./channel-directory";
import { delegationOf, delegationStands } from "./delegation";
import { confirmConsoleItem, pauseNotice, sameItem, timerDelegationSummary } from "./reminder-confirm";
import type { BrainStore } from "./store";

const reasons: Record<string, TimerReadReason> = {
  "set before its items were kept": "legacy_basis_missing",
  "its confirmation was taken back": "confirmation_withdrawn",
  "waiting to be confirmed": "awaiting_confirmation",
  "no longer public": "repository_became_private",
  "name moved": "repository_identity_changed",
  "chat link changed": "chat_binding_changed",
  "chat link gone": "chat_binding_changed",
  "not the organisation's": "installation_changed",
  "another account": "account_changed",
  "cannot read it now": "repository_unavailable",
  "authorisation refused": "authorization_refused",
  "would be read another way": "basis_changed",
  "how it would be read changed since the last notice": "basis_changed",
};
function delivery(status: string | null, delivered: boolean): TimerNotice {
  if (delivered || status === "sent") return "delivered";
  if (status === "unverified") return "unverified";
  if (status === "dead" || status === "void") return "undelivered";
  return status === null ? "none" : "queued";
}

export function timerSnapshot(s: BrainStore, id: string) {
  const row = s.rows<{
    status: string;
    due_at: number;
    every_s: number | null;
    created_at: number;
    note: string;
    data: string | null;
    delegation: string | null;
    session_key: string;
  }>(
    "SELECT status,due_at,every_s,created_at,note,data,delegation,session_key FROM timers WHERE id=? AND json_extract(data,'$.task_id') IS NULL",
    id,
  )[0];
  if (!row) return;
  const origin = timerRoom(s, id);
  if (!origin) return;
  const summary = timerDelegationSummary(s, id, row.status);
  const lapse = s.rows<{ at: number }>(
    "SELECT min(at) AS at FROM delegation_told WHERE timer_id=? AND kind='lapse' HAVING count(*)>0",
    id,
  )[0];
  const lapseKey = lapse && s.meta("timer_lapse_notice:" + id);
  const lapseStatus = lapseKey
    ? s.rows<{ status: string }>("SELECT status FROM outbox WHERE idem=?", lapseKey)[0]?.status
    : null;
  const target = s.rows<{ target: string | null }>("SELECT target FROM timer_where WHERE timer_id=?", id)[0]
    ?.target;
  return { row, origin, summary, lapse, lapseStatus, target };
}

export async function consoleTimer(
  env: Env,
  s: BrainStore,
  viewer: ConnectorViewer,
  id: string,
  detail: boolean,
  directoryOrigin?: string,
  action = false,
) {
  const scope = s.scope(),
    snap = timerSnapshot(s, id);
  if (viewer.tenant !== scope.tenant || !viewer.entry || !snap) return;
  const { row, origin, summary, lapse } = snap;
  const directory = directoryOrigin !== undefined && directoryOrigin === originKey(origin);
  const authority = !directory || summary?.repositories.length ? await workflowViewer(env, viewer) : undefined;
  const named: { name?: string } = {};
  const member = async (requireMembership = action) => {
    if (directory) return true; // The directory validates this exact audience after collecting every native row.
    if (viewer.linked && !(await linkIsCurrent(env, viewer))) return false;
    if (origin.channel !== "feishu_group")
      return (origin.channel === "web" || !!authority?.who) && ownedBy({ entry: viewer.entry }, origin.entry);
    if (!requireMembership && viewer.role === "agentAdmin" && await liveViewerAdmin(env,viewer)) {
      const [app, org]=JSON.parse(origin.realm) as [string,string];
      if ((await registry(env).feishuApp(app))?.tenant !== scope.tenant) return false;
      const facts = await chatFactsFor(env,app,scope.id,named).catch(() => null);
      if (facts?.member.code === 0 && facts.member.status === 200 && facts.member.is_in_chat === false) return false;
      const state = facts && chatIs(facts,org);
      return state === "unknown" || !state ? "unknown" : state === "internal";
    }
    const who = authority?.who;
    if (!who || JSON.stringify([who.chat_app_id, who.tenant_key]) !== origin.realm) return false;
    const result = await standsInChat(env, who.chat_app_id, scope.id, who.open_id, who.tenant_key, named, undefined, !detail);
    return result === "unknown" ? "unknown" : result === "yes";
  };
  if (detail) {
    const access = await member();
    if (access === "unknown") return "unavailable" as const;
    if (!access) return;
  }
  const d = delegationOf(s, id);
  const creator = JSON.parse(s.meta("timer_creator:" + id) ?? "null");
  const data = JSON.parse(row.data ?? "{}");
  const realm = origin.channel === "feishu_group" ? origin.realm : origin.entry.realm;
  const setter =
    d?.person && d.connector === "feishu"
      ? { issuer: "feishu", realm: JSON.stringify([d.origin.app_id, d.origin.tenant_key]), subject: d.person }
      : (creator ??
        (typeof data.by === "string"
          ? { issuer: origin.channel === "web" ? "web" : "feishu", realm, subject: data.by }
          : null));
  const isSetter = sameEntry(viewer.entry, setter);
  const linkedSetter = !isSetter && ownedBy(viewer, setter);
  const setterInPlace = isSetter && (!detail || viewer.role!=="agentAdmin" || (await member(true)) === true);
  const refs = await timerDetailRef(s.scopeName(), id);
  const repositories: TimerRepository[] = [];
  let incomplete = false,
    visibleCount = 0,
    pausedCount = 0,
    firstPausedAt: number | null = null,
    notice: TimerNotice = "none";
  const proposals = new Map<string, ReminderGrant>();
  const current = summary?.repositories ?? [];
  for (const item of current) {
    const prev = d?.grants?.find((g) => g.repo === item.repo);
    const revoked = item.basis === "personal" && (data.pauseReason?.code === "grant_revoked" || !!lapse);
    const paused = (item.state !== "granted" && item.state !== "cancelled") || revoked;
    const at: number | null =
      item.pause?.at ?? (revoked ? (data.pauseReason?.at ?? lapse?.at ?? null) : null);
    const pending = pauseNotice(s, id, item.repo);
    const n = paused
      ? delivery(pending?.status ?? (revoked ? snap.lapseStatus : null) ?? null, pending?.delivered ?? false)
      : "none";
    const connected = await repositoryOf(env, scope.tenant, item.repo, "viewer");
    const identity = await readingIdentity(env, scope, item.repo, connected, true);
    const repoId =
      identity.kind === "undetermined"
        ? undefined
        : typeof identity.repository === "object"
          ? identity.repository.id
          : identity.kind === "public"
            ? identity.id
            : undefined;
    let visible = identity.kind === "public" && repoId !== undefined;
    if (!visible && repoId !== undefined && authority?.who) {
      const grant = env.GITHUB_GRANTS.getByName(await grantName(authority.who));
      const visibleTo = await grant.sees(item.repo, repoId);
      visible = typeof visibleTo === "object" && (await grant.holds(visibleTo));
    }
    if (prev && repoId !== prev.repo_id) visible = false;
    if (!visible) {
      incomplete = true;
      continue;
    }
    visibleCount++;
    if (paused) {
      pausedCount++;
      if (pausedCount === 1 || (at !== null && (firstPausedAt === null || at < firstPausedAt))) {
        firstPausedAt = at;
        notice = n;
      }
    }
    if (!detail) continue;
    let resume: TimerRepository["resume"] = null;
    if (
      paused &&
      setterInPlace &&
      d &&
      d.place &&
      d.place === snap.target &&
      (row.status === "active" ||
        (row.status === "done" &&
          row.every_s === null &&
          !!s.rows(
            "SELECT 1 FROM inbox WHERE source='timer' AND kind='timer' AND json_extract(principal,'$.id')=? AND json_extract(data,'$.redo') IS NULL LIMIT 1",
            id,
          ).length)) &&
      delegationStands(s, id, d.created_at) === "live"
    ) {
      const candidate = await reminderGrant(env, scope, d.origin, d.person, d.place, item.repo, identity);
      if (typeof candidate === "object" && (!prev || sameItem(prev, candidate))) {
        const { basis } = candidate;
        const itemRef = await digest([
          refs,
          d.created_at,
          item.repo,
          candidate.repo_id,
          JSON.stringify(basis),
        ]);
        proposals.set(itemRef, candidate);
        resume = {
          itemRef,
          basis:
            basis.kind === "anonymous"
              ? "public"
              : basis.kind === "chat-bound"
                ? "chat_installation"
                : "personal",
          repoId: candidate.repo_id,
          ...(basis.kind === "personal" && basis.login ? { accountLogin: basis.login } : {}),
        };
      }
    }
    repositories.push({
      repo: item.repo,
      state: paused ? (item.state === "pending-confirm" ? "pending_confirmation" : "paused") : "normal",
      reason: paused
        ? revoked
          ? "authorization_lapsed"
          : (reasons[item.pause?.why] ?? (item.state === "unconfirmed" ? "legacy_basis_missing" : "unknown"))
        : null,
      firstPausedAt: at,
      notice: n,
      can: { resume: !!resume },
      ...(linkedSetter && paused && {resumeVia: "original_entry" as const}),
      resume,
    });
  }
  const finalAccess = await member();
  if (finalAccess === "unknown") return "unavailable" as const;
  if (!finalAccess) return;
  const pilot = directoryPilot(env, viewer.tenant);
  const place =
    !directory && pilot?.mode === "read"
      ? await registry(env).consoleTimerPlace(
          viewer,
          s.scopeName(),
          originKey(origin),
          origin.channel === "feishu_group"
            ? named.name || "飞书群"
            : origin.channel === "web"
              ? "我的网页会话"
              : "我的飞书私聊",
        )
      : undefined;
  if (JSON.stringify(snap) !== JSON.stringify(timerSnapshot(s, id))) return;
  const read = {
    state: !pausedCount
      ? ("normal" as const)
      : pausedCount === visibleCount
        ? ("all_paused" as const)
        : ("partly_paused" as const),
    totalCount: visibleCount,
    ...(incomplete && {incomplete: true as const}),
    pausedCount,
    firstPausedAt,
    notice,
  };
  const item = {
    kind: "timer" as const,
    id,
    detailRef: refs,
    name: row.note.slice(0, 160) || "定时任务",
    status:
      row.status === "active"
        ? ("active" as const)
        : row.status === "paused"
          ? ("paused" as const)
          : ("stopped" as const),
    ...(place && { place }),
    isSetter,
    setter: isSetter ? { name: "我" } : null,
    schedule: { nextDueAt: row.status === "active" ? row.due_at : null, repeatEverySeconds: row.every_s },
    lastRun: timerLastRun(s, viewer, origin, id, row.session_key),
    read,
  };
  const etag = await digest([
    refs,
    row.created_at, row.status, row.note, row.due_at, row.every_s,
    viewer.entry,
    viewer.linked?.generation ?? null,
    repositories,
  ]);
  const exposed: TimerDetail = { ...item, etag, read: { ...read, repositories } };
  return { item, detail: exposed, snapshot: JSON.stringify(snap), origin: originKey(origin), proposals };
}

export type TimerResumeInput = { id: string; itemRef: string; version: string; key: string };
export async function resumeTimer(env: Env, s: BrainStore, viewer: ConnectorViewer, input: TimerResumeInput) {
  const view = await consoleTimer(env, s, viewer, input.id, true, undefined, true);
  if (view === "unavailable") return view;
  if (!view) return "missing";
  if (!view.item.isSetter) return "forbidden";
  const receipt =
    "console_timer_resume:" +
    (await digest([s.scopeName(), input.id, viewer.entry, viewer.linked?.generation ?? null, input.key]));
  const request = JSON.stringify([input.version, input.itemRef]);
  if (viewer.linked && !(await linkIsCurrent(env, viewer))) return "missing";
  return s.transaction(() => {
    // Compare native state once more after the final async identity lookup.
    if (view.snapshot !== JSON.stringify(timerSnapshot(s, input.id))) return "changed";
    const prior = s.meta(receipt);
    if (prior !== undefined) return prior === request ? "resumed" : "conflict";
    if (view.detail.etag !== input.version) return "changed";
    const proposed = view.proposals.get(input.itemRef);
    if (!proposed || !confirmConsoleItem(s, input.id, proposed)) return "forbidden";
    s.setMeta(receipt, request);
    s.audit("(console)", "timer.read.resumed", {
      timer: input.id,
      actor: viewer.entry,
      item: input.itemRef,
    });
    return "resumed";
  });
}
