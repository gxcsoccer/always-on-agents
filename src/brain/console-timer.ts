import { placeOf } from "./reminders";
import type { Outbox } from "./outbox";
import {
  adminAttribution,
  liveViewerAdmin,
  linkIsCurrent,
  workflowViewer,
  type ConnectorViewer,
} from "../connector-viewer";
import { digest } from "../connectors/declarations/content";
import { chatFactsFor } from "../connectors/feishu-api";
import { chatIs, standsInChat } from "../connectors/feishu-docs";
import { grantName, repositoryOf } from "../connectors/github-grant";
import { readingIdentity, reminderGrant } from "../connectors/github-read";
import type { ReminderGrant } from "../connectors/types";
import { timerStopEnabled, type Env } from "../env";
import { sameEntry } from "../run-panel";
import { actingFor, ownedBy, type ViewerAttribution } from "../person-identity";
import { liveChatName } from "../person-links/directory";
import type { TimerDetail, TimerNotice, TimerReadReason, TimerRepository } from "../workflow-types";
import { directoryPilot } from "../channel-directory-config";
import { registry } from "../registry";
import { timerDetailRef } from "../timer-console-index";
import { originKey } from "../channel-directory-index";
import { timerTitle } from "./timer-title";
import { timerRuns } from "./binding-runs";
import { timerRoom } from "./channel-directory";
import { delegationOf, delegationStands } from "./delegation";
import {
  CONFIRM_FOR_MS,
  confirmConsoleItem,
  openFor,
  queueNotice,
  pauseNotice,
  sameItem,
  cancelTimerReceipt,
  stillOwed,
  timerDelegationSummary,
} from "./reminder-confirm";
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
    session_id: string | null;
  }>(
    "SELECT status,due_at,every_s,created_at,note,data,delegation,session_key,(SELECT id FROM sessions WHERE session_key=timers.session_key) AS session_id FROM timers WHERE id=? AND json_extract(data,'$.task_id') IS NULL",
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
  const target = s.rows<{ target: string | null }>(
    "SELECT target FROM timer_where WHERE timer_id=?",
    id,
  )[0]?.target;
  return { row, origin, summary, lapse, lapseStatus, target };
}

/** A timer name and its public reference have the same audience as its detail. */
export async function timerAudience(
  env: Env, viewer: ConnectorViewer, scope: ReturnType<BrainStore["scope"]>,
  origin: NonNullable<ReturnType<typeof timerRoom>>, authority: Awaited<ReturnType<typeof workflowViewer>> | undefined,
  named: { name?: string } = {}, requireMembership = false, cached = false,
) {
  if (viewer.linked && !(await linkIsCurrent(env, viewer))) return false;
  if (origin.channel !== "feishu_group")
    return (
      (origin.channel === "web" || !!authority?.who) &&
      ownedBy({ entry: viewer.entry }, origin.entry)
    );
  if (
    !requireMembership &&
    viewer.role === "agentAdmin" &&
    (await liveViewerAdmin(env, viewer))
  ) {
    const [app, org] = JSON.parse(origin.realm) as [string, string];
    if ((await registry(env).feishuApp(app))?.tenant !== scope.tenant) return false;
    const facts = await chatFactsFor(env, app, scope.id, named).catch(() => null);
    if (
      facts?.member.code === 0 &&
      facts.member.status === 200 &&
      facts.member.is_in_chat === false
    )
      return false;
    const state = facts && chatIs(facts, org);
    return state === "unknown" || !state ? "unknown" : state === "internal";
  }
  const who = authority?.who;
  if (!who || JSON.stringify([who.chat_app_id, who.tenant_key]) !== origin.realm) return false;
  const result = await standsInChat(
    env,
    who.chat_app_id,
    scope.id,
    who.open_id,
    who.tenant_key,
    named,
    undefined,
    cached,
  );
  return result === "unknown" ? "unknown" : result === "yes";
}

/** Only return a link when the same native audience can open the referenced timer. */
export async function timerDependants(
  env: Env, s: BrainStore, viewer: ConnectorViewer, timers: { id: string; name: string }[],
) {
  const visible = [];
  const authority = await workflowViewer(env, viewer);
  const checked = new Map<string, boolean>();
  for (const timer of timers) {
    const origin = timerRoom(s, timer.id);
    if (!origin) continue;
    const key = originKey(origin);
    if (!checked.has(key))
      checked.set(key, (await timerAudience(env, viewer, s.scope(), origin, authority)) === true);
    if (checked.get(key))
      visible.push({ ...timer, detailRef: await timerDetailRef(s.scopeName(), timer.id) });
  }
  return visible;
}

export async function consoleTimer(
  env: Env,
  s: BrainStore,
  viewer: ConnectorViewer,
  id: string,
  detail: boolean,
  { directoryOrigin, action = false, withoutRepositoryProbes = false }: {
    directoryOrigin?: string; action?: boolean; withoutRepositoryProbes?: boolean;
  } = {},
) {
  const scope = s.scope(),
    snap = timerSnapshot(s, id);
  if (viewer.tenant !== scope.tenant || !viewer.entry || !snap) return;
  const { row, origin, summary, lapse } = snap;
  const directory = directoryOrigin !== undefined && directoryOrigin === originKey(origin);
  if (directoryOrigin !== undefined && !directory) return;
  if (withoutRepositoryProbes && summary?.repositories.length) return "unavailable" as const;
  const authority =
    !directory || summary?.repositories.length ? await workflowViewer(env, viewer) : undefined;
  const named: { name?: string } = {};
  const member = (requireMembership = action) => directory
    ? true
    : timerAudience(env, viewer, scope, origin, authority, named, requireMembership, !detail);
  // Repository probes use the viewer’s credentials, even for a list summary.
  if (detail || summary?.repositories.length) {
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
      ? {
          issuer: "feishu",
          realm: JSON.stringify([d.origin.app_id, d.origin.tenant_key]),
          subject: d.person,
        }
      : (creator ??
        (typeof data.by === "string"
          ? { issuer: origin.channel === "web" ? "web" : "feishu", realm, subject: data.by }
          : null));
  const isSetter = sameEntry(viewer.entry, setter);
  const linkedSetter = !isSetter && ownedBy(viewer, setter);
  const owner = isSetter || linkedSetter;
  const setterInPlace =
    owner && (!detail || viewer.role !== "agentAdmin" || (await member(true)) === true);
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
    const revoked =
      item.basis === "personal" && (data.pauseReason?.code === "grant_revoked" || !!lapse);
    const paused = (item.state !== "granted" && item.state !== "cancelled") || revoked;
    const at: number | null =
      item.pause?.at ?? (revoked ? (data.pauseReason?.at ?? lapse?.at ?? null) : null);
    const pending = pauseNotice(s, id, item.repo);
    const n = paused
      ? delivery(
          pending?.status ?? (revoked ? snap.lapseStatus : null) ?? null,
          pending?.delivered ?? false,
        )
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
    let promptRef: string | undefined;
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
      const candidate = await reminderGrant(
        env,
        scope,
        d.origin,
        d.person,
        d.place,
        item.repo,
        identity,
      );
      if (typeof candidate === "object" && (!prev || prev.repo_id === candidate.repo_id)) {
        const { basis } = candidate;
        const itemRef = await digest([
          refs,
          d.created_at,
          item.repo,
          candidate.repo_id,
          JSON.stringify(basis),
        ]);
        proposals.set(itemRef, candidate);
        if (row.session_id && d.connector === "feishu") promptRef = itemRef;
        if (isSetter && prev && sameItem(prev, candidate))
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
    const chatNotice = paused && owner ? openFor(s, id, item.repo) : undefined;
    const canReply =
      chatNotice?.state === "asked" &&
      !!chatNotice.delivered &&
      chatNotice.made === d?.created_at &&
      chatNotice.place === snap.target &&
      chatNotice.setter === setter?.subject &&
      chatNotice.item.repo_id === repoId;
    let next: TimerRepository["next"] = null;
    if (paused) {
      if (!owner) next = "wait_for_other";
      else if (resume) next = "resume_here";
      else if (canReply) next = "reply_to_prompt";
      else if (chatNotice?.state === "asked" && !chatNotice.delivered) next = "wait_for_delivery";
      else next = promptRef ? "request_prompt" : "wait_for_access";
    }
    repositories.push({
      repo: item.repo,
      state: paused
        ? item.state === "pending-confirm"
          ? "pending_confirmation"
          : "paused"
        : "normal",
      reason: paused
        ? revoked
          ? "authorization_lapsed"
          : (reasons[item.pause?.why] ??
            (item.state === "unconfirmed" ? "legacy_basis_missing" : "unknown"))
        : null,
      firstPausedAt: at,
      notice: n,
      can: { resume: !!resume },
      next,
      ...(promptRef && { itemRef: promptRef }),
      ...(canReply && { promptExpiresAt: chatNotice.delivered!.at + CONFIRM_FOR_MS }),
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
    ...(incomplete && { incomplete: true as const }),
    pausedCount,
    firstPausedAt,
    notice,
  };
  const attention = !pausedCount ? null : owner ? ("viewer" as const) : ("other" as const);
  const runs = timerRuns(s, viewer, origin, id, row.session_key, detail && !action ? 20 : 1);
  const item = {
    kind: "timer" as const,
    id,
    detailRef: refs,
    name: timerTitle(row.note, data.title ?? data.summary),
    status:
      row.status === "active"
        ? ("active" as const)
        : row.status === "paused"
          ? ("paused" as const)
          : ("stopped" as const),
    ...(place && { place }),
    isSetter,
    attention,
    setter: isSetter ? { name: "我" } : null,
    schedule: {
      nextDueAt: row.status === "active" ? row.due_at : null,
      repeatEverySeconds: row.every_s,
    },
    lastRun: runs[0] ?? null,
    read,
  };
  const etag = await digest([
    refs,
    row.created_at,
    row.status,
    row.note,
    row.due_at,
    row.every_s,
    viewer.entry,
    viewer.linked?.generation ?? null,
    repositories,
    attention,
  ]);
  const web = detail && timerStopEnabled(env, scope.tenant) && viewer.entry.issuer === "web" && viewer.entry.realm === scope.tenant;
  let stopAs: "admin" | "setter" | null = null;
  if (web && setterInPlace && viewer.linked && sameEntry(viewer.linked.entry, setter) && await linkIsCurrent(env, viewer))
    stopAs = "setter";
  else if (web && viewer.role === "agentAdmin" && await liveViewerAdmin(env, viewer))
    stopAs = "admin";
  const stoppable = row.status === "active" || row.status === "paused" ||
    (row.status === "done" && stillOwed(s, id));
  const exposed: TimerDetail = {
    ...item, ...(detail && { instruction: row.note }), can: { stop: !!stopAs && stoppable }, recentRuns: runs.filter(row => row !== null),
    etag, read: { ...read, repositories },
  };
  return {
    item,
    detail: exposed,
    stopAs,
    owner,
    snapshot: JSON.stringify(snap),
    origin: originKey(origin),
    proposals,
  };
}

/** Only a chat identity attributed to this actor and already visible at the notice destination can be named there. */
async function stopActorName(env: Env, s: BrainStore, id: string, attribution: ViewerAttribution) {
  const represented = attribution.on_behalf_of ?? attribution.actor;
  const origin = timerRoom(s, id);
  if (represented.issuer !== "feishu" || !origin) return null;
  if (origin.channel === "feishu_group" ? represented.realm !== origin.realm : !sameEntry(represented, origin.entry)) return null;
  const [app, org] = JSON.parse(represented.realm) as [string, string];
  if ((await registry(env).feishuApp(app))?.tenant !== s.scope().tenant) return null;
  const name = await liveChatName(env, { app, org, subject: represented.subject }).catch(() => null);
  if (!name || /[\p{Cc}\p{Cf}]/u.test(name) || /(?:ou_|on_|oc_|cli_)[a-z0-9_-]+/i.test(name)) return null;
  if (origin.channel === "feishu_group" && await standsInChat(env, app, s.scope().id, represented.subject, org) !== "yes") return null;
  return name;
}

type TimerStop = "missing" | "forbidden" | "unavailable" | "changed" | "conflict" |
  { status: "stopped"; receipt: ReturnType<typeof cancelTimerReceipt> };

export async function stopConsoleTimer(
  env: Env, s: BrainStore, outbox: Pick<Outbox, "notify" | "notice">,
  viewer: ConnectorViewer, id: string, etag: string, key: string, retry = true,
): Promise<TimerStop> {
  if (!timerStopEnabled(env, s.scope().tenant) || viewer.entry?.issuer !== "web" || viewer.tenant !== s.scope().tenant) return "missing";
  const view = await consoleTimer(env, s, viewer, id, true);
  if (view === "unavailable") return view;
  if (!view) return "missing";
  const { stopAs } = view;
  if (!stopAs) return "forbidden";
  const attribution = stopAs === "admin" ? adminAttribution(viewer, viewer.entry) : actingFor(viewer, viewer.linked!.entry);
  const origin = timerRoom(s, id);
  if (!origin || view.origin !== originKey(origin)) return "missing";
  const receiptKey = "console_timer_stop:" + await digest([s.scopeName(), viewer.entry, viewer.linked?.generation ?? null, key]);
  const name = view.detail.can.stop ? await stopActorName(env, s, id, attribution) : null;
  const access = await timerAudience(env, viewer, s.scope(), origin, await workflowViewer(env, viewer),
    undefined, stopAs === "setter");
  if (access === "unknown") return "unavailable";
  if (!access) return "missing";
  if (!(await registry(env).hasWebMember(viewer.tenant, viewer.entry.subject))) return "missing";
  if (viewer.linked && !(await linkIsCurrent(env, viewer))) return "missing";
  if (stopAs === "admin" && !(await liveViewerAdmin(env, viewer))) return "forbidden";
  const outcome = s.transaction(() => {
    const snapshot = timerSnapshot(s, id);
    if (!snapshot || JSON.stringify(snapshot) !== view.snapshot) return "raced" as const;
    const previous = s.meta(receiptKey);
    if (previous) {
      const prior = JSON.parse(previous) as {id: string; etag: string; created: number; receipt: ReturnType<typeof cancelTimerReceipt>};
      if (prior.id !== id || prior.etag !== etag || prior.created !== snapshot.row.created_at) return "conflict" as const;
      return {status: "stopped" as const, receipt: prior.receipt};
    }
    if (!view.detail.can.stop) return "forbidden" as const;
    if (view.detail.etag !== etag) return "changed" as const;
    const receipt = cancelTimerReceipt(s, id);
    if (!receipt.cancelled) return "forbidden" as const;
    let actorLabel = name ?? (stopAs === "admin" ? "管理员" : "设置者");
    if (snapshot.target) {
      const session = snapshot.row.session_id ?? crypto.randomUUID();
      if (!snapshot.row.session_id) s.sql.exec(
        "INSERT INTO sessions(id,session_key,target,created_at,updated_at) VALUES(?,?,?,?,?)",
        session, snapshot.row.session_key, snapshot.target, Date.now(), Date.now(),
      );
      actorLabel = name ?? outbox.notice(stopAs === "admin" ? "timerAdminLabel" : "timerSetterLabel", session);
      const text = outbox.notice("timerStoppedByWeb", session).replace("{actor}", () => actorLabel);
      outbox.notify("console-timer-stop:" + id + ":" + snapshot.row.created_at, session, null,
        text, undefined, { target: snapshot.target });
    }
    s.audit("(console)", "timer.stopped", { timer: id, via: "web", role: stopAs, actorLabel, ...attribution });
    s.setMeta(receiptKey, JSON.stringify({ id, etag, created: snapshot.row.created_at, receipt }));
    return { status: "stopped" as const, receipt };
  });
  if (outcome !== "raced") return outcome;
  return retry ? stopConsoleTimer(env, s, outbox, viewer, id, etag, key, false) : "changed";
}

export type TimerResumeInput = { id: string; itemRef: string; version: string; key: string };
export async function resumeTimer(
  env: Env,
  s: BrainStore,
  viewer: ConnectorViewer,
  input: TimerResumeInput,
) {
  const view = await consoleTimer(env, s, viewer, input.id, true, { action: true });
  if (view === "unavailable") return view;
  if (!view) return "missing";
  if (!view.item.isSetter) return "forbidden";
  const receipt =
    "console_timer_resume:" +
    (await digest([
      s.scopeName(),
      input.id,
      viewer.entry,
      viewer.linked?.generation ?? null,
      input.key,
    ]));
  const request = JSON.stringify([input.version, input.itemRef]);
  if (viewer.linked && !(await linkIsCurrent(env, viewer))) return "missing";
  return s.transaction(() => {
    // Compare native state once more after the final async identity lookup.
    if (view.snapshot !== JSON.stringify(timerSnapshot(s, input.id))) return "changed";
    const prior = s.meta(receipt);
    if (prior !== undefined) return prior === request ? "resumed" : "conflict";
    if (view.detail.etag !== input.version) return "changed";
    const proposed = view.proposals.get(input.itemRef);
    const offered = view.detail.read.repositories.some(row => row.resume?.itemRef === input.itemRef);
    if (!offered || !proposed || !confirmConsoleItem(s, input.id, proposed)) return "forbidden";
    s.setMeta(receipt, request);
    s.audit("(console)", "timer.read.resumed", {
      timer: input.id,
      actor: viewer.entry,
      item: input.itemRef,
    });
    return "resumed";
  });
}

/** Request one guarded Feishu question. The authenticated chat reply is the only step that can change a grant. */
export async function requestTimerPrompt(
  env: Env,
  s: BrainStore,
  outbox: Pick<Outbox, "notify">,
  viewer: ConnectorViewer,
  id: string,
  request:
    | { key: string; itemRef: string; version: string }
    | {
        key: string;
        repository: string | null;
        session: string;
        place: string;
        requestedBy: string[];
      },
) {
  const chat = "session" in request;
  const view = await consoleTimer(env, s, viewer, id, true, { action: true });
  if (view === "unavailable") return view;
  if (!view) return "missing";
  if (!view.owner || (chat && !view.item.isSetter)) return "forbidden";
  const d = delegationOf(s, id);
  if (!d?.place || d.connector !== "feishu") return "forbidden";
  const timer = s.rows<{ session: string; target: string; firing: string | null }>(
    `SELECT sessions.id AS session,w.target,(SELECT source_id FROM inbox WHERE source='timer' AND kind='timer'
      AND json_extract(principal,'$.id')=t.id AND json_extract(data,'$.redo') IS NULL ORDER BY id DESC LIMIT 1) AS firing
      FROM timers t JOIN sessions ON sessions.session_key=t.session_key JOIN timer_where w ON w.timer_id=t.id WHERE t.id=?`,
    id,
  )[0];
  if (
    !timer ||
    timer.target !== d.place ||
    (chat && (timer.session !== request.session || placeOf(d.place) !== placeOf(request.place)))
  )
    return "forbidden";
  const receipt =
    "timer_prompt_request:" +
    (await digest([s.scopeName(), viewer.entry, viewer.linked?.generation ?? null, request.key]));
  const fingerprint = JSON.stringify(
    chat ? [id, request.repository] : [id, request.itemRef, request.version],
  );
  if (viewer.linked && !(await linkIsCurrent(env, viewer))) return "missing";
  return s.transaction(() => {
    const previous = s.meta(receipt);
    if (previous !== undefined) return previous === fingerprint ? "queued" : "conflict";
    if (
      view.snapshot !== JSON.stringify(timerSnapshot(s, id)) ||
      (!chat && view.detail.etag !== request.version)
    )
      return "changed";
    const candidates = chat
      ? [...view.proposals.values()].filter(
          (row) => !request.repository || row.repo === request.repository,
        )
      : [view.proposals.get(request.itemRef)].filter((item): item is ReminderGrant => !!item);
    if (candidates.length > 1) return "ambiguous";
    const item = candidates[0];
    if (!item) return "forbidden";
    // Shared by chat and web, scoped to the original conversation. Replays consume no additional capacity.
    const now = Date.now(),
      rateKey = "timer_prompt_rate:" + timer.session;
    const recent: { timer: string; repo: string; at: number }[] = JSON.parse(
      s.meta(rateKey) ?? "[]",
    );
    const window = recent.filter((event) => event.at > now - 3_600_000);
    const sameItemAt = Math.max(0, ...window.filter(event => event.timer === id && event.repo === item.repo).map(event => event.at));
    const oldestOfLastFive = window.map(event => event.at).sort((a,b) => b-a)[4];
    const nextAllowed = Math.max(sameItemAt + 60_000, oldestOfLastFive === undefined ? 0 : oldestOfLastFive + 3_600_000);
    if (nextAllowed > now) return {retryAfter: Math.ceil((nextAllowed-now)/1000)};
    const reason = view.detail.read.repositories.find((row) => row.repo === item.repo)?.reason;
    queueNotice(
      s,
      outbox,
      {
        timer: id,
        made: d.created_at,
        setter: d.person,
        session_id: timer.session,
        place: d.place,
        item,
        firing: timer.firing ?? "",
        ...(chat && { requestedBy: request.requestedBy }),
      },
      reason === "legacy_basis_missing"
        ? "set before its items were kept"
        : "waiting to be confirmed",
    );
    s.setMeta(rateKey, JSON.stringify([...window, { timer: id, repo: item.repo, at: now }]));
    s.setMeta(receipt, fingerprint);
    return "queued";
  });
}
