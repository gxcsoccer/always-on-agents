import { adminAttribution, linkIsCurrent, liveViewerAdmin, type WorkflowViewer } from "../connector-viewer";
import { actingFor, ownedBy, type ViewerAttribution } from "../person-identity";
import { grantName, repositoryOf } from "../connectors/github-grant";
import type { OperationalWorkflowDetail, WorkflowDetail, WorkflowItem, WorkflowTrigger } from "../workflow-types";
import type { Entry } from "../connectors/declarations";
import { digest, snapshot } from "../connectors/declarations/content";
import { standsInChat } from "../connectors/feishu-docs";
import { chatFactsFor } from "../connectors/feishu-api";
import { chatIs } from "../connectors/feishu-docs";
import { githubEntry, workflowPlaceVisible } from "../connectors/github-viewer";
import { teamWorkflowsEnabled, type Env } from "../env";
import { registry } from "../registry";
import type { BrainStore } from "./store";
import { BindingControls } from "./synthetic-work";
import { activity, parkedWorkflow } from "./workflow-activity";
import { originKey } from "../channel-directory-index";
import { workflowRoom } from "./channel-directory";
import { definitions, has, workflowName, type Confirmed } from "./workflow-records";
import { bindingAuthority, sameValue } from "./workflow-definition";

export type ProvenWorkflowPlace = { origin: string; name: string };
export type StopInput = { id: string; version: string; key: string };
export type StopResult = { id: string; status: "stopped"; generation: number };

function version(s: BrainStore, id: string, def: Confirmed) {
  return digest([
    s.scopeName(),
    id,
    def.active.generation,
    def.active.state,
    def.active.confirmation,
  ]);
}
function creator(s: BrainStore, id: string, def: Confirmed): Entry {
  const row = s.rows<{ value: string }>(
    "SELECT value FROM team_workflows WHERE tenant=? AND kind='revision' AND id=?",
    s.scope().tenant,
    JSON.stringify([id, 1]),
  )[0];
  return row ? JSON.parse(row.value).author : def.active.spec.setter.entry;
}
function canControl(authority: WorkflowViewer, setter: Entry) {
  return authority.admin || (!!authority.who && ownedBy(authority.viewer, setter));
}
async function visibleRepository(
  env: Env,
  tenant: string,
  authority: WorkflowViewer,
  name: string,
  id: string,
) {
  const repo = await repositoryOf(env, tenant, name, "viewer");
  if (typeof repo !== "object" || String(repo.id) !== id) return;
  if (repo.private && !authority.admin) {
    if (!authority.who) return;
    const personal = env.GITHUB_GRANTS.getByName(await grantName(authority.who));
    if (typeof (await personal.sees(repo.name, repo.id)) !== "object") return;
  }
  const db = registry(env);
  const current = repo.installation
    ? await db.tenantForGithubInstallation(repo.installation)
    : (await db.githubRepo(repo.name))?.tenant;
  return current === tenant ? { fullName: repo.name } : undefined;
}

/** Native pause details have the same audience on both list surfaces. */
export function workflowStanding(s: BrainStore, id: string, def: Confirmed, parked: {at:number|null}|undefined, viewer: WorkflowViewer["viewer"], admin: boolean) {
  const status = def.active.state === "active" && parked ? "paused" : def.active.state;
  const reason = def.active.state === "paused" ? (def.pauseReason ?? "manual") : parked && status === "paused" ? "budget" : undefined;
  if (!reason) return {status};
  const code = reason === "manual" || reason === "grant_revoked" || reason === "hop_limit" || reason === "budget" ? reason : "unknown";
  const record = def.pauseAuthorization;
  const authorization = reason === "grant_revoked" && record?.id && (admin || ownedBy(viewer,record.entry))
    ? {id:record.id,member:record.entry.subject} : undefined;
  const notice = reason === "grant_revoked" && (admin || ownedBy({entry:viewer.entry},def.active.spec.setter.entry)) &&
    s.meta("workflow-missing-notice:"+id) === String(def.active.generation);
  const pauseReason: WorkflowItem["pauseReason"] = {code,...(authorization && {authorization}),...(notice && {notice:"original_place_unavailable"})};
  return {status,pauseReason,pausedAt:def.active.state==="paused" ? def.pausedAt ?? null : parked?.at ?? null};
}

// Filter in the Brain before returning names, history or the position of a visible row.
export async function workflowPage(
  env: Env,
  s: BrainStore,
  authority: WorkflowViewer,
  id?: string,
  after = "",
  limit = 21,
  place?: ProvenWorkflowPlace,
) {
  const scope = s.scope();
  const { viewer, who, admin, chat } = authority;
  if (scope.tenant !== viewer.tenant || !viewer.entry) return {rows:[], incomplete:false};
  let rows = definitions(s, id, after);
  if (!rows.length) return {rows:[], incomplete:false};
  // The directory has checked live group membership. Private scopes still require the primary entry.
  const provenGroup = place && !id && scope.kind === "chat";
  const visible = provenGroup || (await workflowPlaceVisible(env, scope, viewer, who, admin));
  if (visible === "unknown") return {rows:[], incomplete:true};
  if (!visible) {
    if (!id || !admin || scope.kind !== "user") return {rows:[], incomplete:false};
    // A known definition can be stopped without disclosing its place or admitting a run listing.
    const def = JSON.parse(rows[0].value) as Confirmed;
    const { state, generation } = def.active;
    const parked = state === "active" && has(s, "workflow_batches") && parkedWorkflow(s, id, generation);
    return {rows:[{
      view: "operational", id, status: parked ? "paused" : state, generation,
      etag: await version(s, id, def), can: { stop: state !== "stopped" },
    } satisfies OperationalWorkflowDetail], incomplete:false};
  }
  const repos = new Map<string, { fullName: string } | undefined>();
  const items: (WorkflowItem & Partial<Pick<WorkflowDetail, "etag" | "recentTurns">>)[] = [];
  let standing: Awaited<ReturnType<typeof standsInChat>> | undefined = provenGroup || (viewer.linked && !admin) ? "yes" : undefined;
  let incomplete = false;
  const names = new Map<string, string>();
  const named: { name?: string } = {};
  for (;;) {
    for (const row of rows) {
      const def = JSON.parse(row.value) as Confirmed;
      const { spec, generation } = def.active;
      if (place) {
        const origin = workflowRoom(s, def);
        if (!origin || originKey(origin) !== place.origin) continue;
        if (provenGroup) names.set(spec.setter.entry.realm, place.name);
      }
      const by = creator(s, row.id, def);
      const owns = ownedBy(viewer, spec.setter.entry);
      if (!admin && !((who && owns) || (who && ownedBy(viewer, by)))) {
        if (
          !who ||
          scope.kind !== "chat" ||
          chat?.issuer !== spec.setter.entry.issuer ||
          chat.realm !== spec.setter.entry.realm
        )
          continue;
        standing ??= await standsInChat(env, who.chat_app_id, scope.id, who.open_id, who.tenant_key, named);
        if (standing === "unknown") incomplete = true;
        if (standing !== "yes") continue;
        if (named.name) names.set(spec.setter.entry.realm, named.name);
      }
      if (scope.kind === "chat" && !names.has(spec.setter.entry.realm)) {
        const origin = githubEntry(viewer.tenant, spec.setter.entry);
        const label: { name?: string } = {};
        const facts =
          origin &&
          (await chatFactsFor(env, origin.chat_app_id, scope.id, label).catch(() => undefined));
        names.set(
          spec.setter.entry.realm,
          (origin && facts && chatIs(facts, origin.tenant_key) === "internal" && label.name) ||
            scope.id,
        );
      }
      const { usageToday, recentTurns, parked } = activity(s, row.id, generation, id ? 20 : 1, teamWorkflowsEnabled(env));
      const limits = spec.revision.limits;
      const {status,pauseReason,pausedAt} = workflowStanding(s,row.id,def,parked,viewer,admin);
      const bindings = spec.bindings ?? [];
      const events = [
        ...new Set(bindings.flatMap((t) => (t.source === "event" ? [t.definition.key] : []))),
      ];
      const timed = bindings.some((t) => t.source === "schedule");
      const trigger: WorkflowTrigger = {
        kind: timed ? (events.length ? "mixed" : "schedule") : events.length ? "event" : "unknown",
        events,
      };
      const grant = spec.grants[0];
      // The chat owner stores [repository, installation] in the frozen evidence. Other producers may use opaque evidence.
      let repoName: unknown;
      try {
        const tuple = JSON.parse(grant.basisRevision);
        if (Array.isArray(tuple)) repoName = tuple[0];
      } catch {
        /* Historical evidence may have no repository label. */
      }
      if (typeof repoName === "string" && /^[a-zA-Z0-9-]+\/[a-zA-Z0-9_.-]+$/.test(repoName)) {
        const key = JSON.stringify([repoName, grant.resource]);
        if (!repos.has(key))
          repos.set(
            key,
            await visibleRepository(env, scope.tenant, authority, repoName, grant.resource),
          );
        trigger.repository = repos.get(key);
      }
      if (!trigger.repository) trigger.repositoryHidden = true;
      const personal = grant.kind === "personalOAuth" || grant.kind === "localLogin";
      const runsAs: WorkflowItem["runsAs"] = {
        kind: personal ? "personal" : grant.kind === "anonymous" ? "public" : "installation",
      };
      if (personal && (admin || ownedBy(viewer, grant.entry))) {
        runsAs.memberId = grant.entry.subject;
      }
      const last = recentTurns[0];
      items.push({
        id: row.id,
        name: workflowName(s, row.id),
        playbook: spec.revision.playbook,
        status,
        generation,
        trigger,
        runsAs,
        can: { stop: def.active.state !== "stopped" && canControl(authority, spec.setter.entry) },
        ...(pauseReason ? {pauseReason,pausedAt} : {}),
        scope: {
          kind: scope.kind,
          id: scope.id,
          name: names.get(spec.setter.entry.realm) ?? scope.id,
        },
        createdBy: { memberId: by.subject },
        limits: {
          dailyTokens: limits.dailyTokens,
          hopLimit: limits.hops,
          windowMs: limits.windowMs,
        },
        ...(status === "stopped"
          ? {
              stoppedAt: def.stoppedAt ?? null,
              ...(def.stoppedBy && (admin || ownedBy(viewer, def.stoppedBy))
                ? { stoppedBy: { memberId: def.stoppedBy.subject } }
                : {}),
            }
          : {}),
        usageToday,
        ...(last ? { lastTurn: { at: last.at, outcome: last.outcome, workId: last.workId, ...(last.run !== undefined && { run: last.run }) } } : {}),
        ...(id ? { recentTurns, etag: await version(s, id, def) } : {}),
      });
      if (items.length >= limit) return {rows:items, incomplete};
    }
    if (id || rows.length < 100) break;
    after = rows[rows.length - 1].id;
    rows = definitions(s, id, after);
  }
  return {rows:items, incomplete};
}

export async function stopWorkflow(
  env: Env,
  s: BrainStore,
  storage: DurableObjectStorage,
  role: WorkflowViewer,
  input: StopInput,
  cleanup: (id: string) => void,
) {
  const { id, key, version: expected } = input;
  const {viewer} = role;
  if (!viewer.entry || viewer.tenant !== s.scope().tenant || !has(s, "team_workflows"))
    return "missing";
  const db = registry(env);
  const scope = s.scope();
  const sourceMember = await workflowPlaceVisible(env, scope, viewer, role.who, role.admin);
  if (sourceMember === "unknown") return "unavailable";
  if (!sourceMember && !(role.admin && scope.kind === "user")) return "missing";
  const actor = JSON.stringify(snapshot(viewer.entry));
  const receiptKey = JSON.stringify([actor, key]);
  const receipt = () =>
    s.rows<{ value: string }>(
      "SELECT value FROM team_workflows WHERE tenant=? AND kind='console-stop' AND id=?",
      viewer.tenant,
      receiptKey,
    )[0];
  const prior = receipt();
  const row = definitions(s, id)[0];
  const def = row && (JSON.parse(row.value) as Confirmed | undefined);
  if (prior) {
    const old = JSON.parse(prior.value) as StopInput & { result: StopResult; asAdmin?: boolean; attribution?: ViewerAttribution };
    const represented = old.attribution?.on_behalf_of;
    if (old.id === id) {
      if (represented && !ownedBy(viewer,represented)) return "missing";
      const admitted = old.asAdmin ? await liveViewerAdmin(env,viewer) :
        !!role.who && (!represented || await linkIsCurrent(env,viewer));
      if (admitted) return old.version === expected ? old.result : "conflict";
    }
  }
  if (!def) return "missing";
  if (!canControl(role, def.active.spec.setter.entry)) {
    const page = await workflowPage(env, s, role, id);
    if (page.incomplete) return "unavailable";
    return page.rows.length ? "forbidden" : "missing";
  }
  const target = JSON.stringify([s.scopeName(), id, expected]);
  const existing = await db.workflowStopKey(viewer.tenant, actor, key);
  if (existing && existing !== target) return "conflict";
  const etag = await version(s, id, def);
  if (etag !== expected || def.active.state === "stopped") return "changed";
  if ((await db.workflowStopKey(viewer.tenant, actor, key, target)) !== target) return "conflict";
  const setter = def.active.spec.setter.entry;
  const asOwner = sourceMember && !!role.who && ownedBy(viewer,setter);
  const attribution = asOwner ? actingFor(viewer,setter) : adminAttribution(viewer,viewer.entry);
  const authorized = asOwner ? (!attribution.on_behalf_of || await linkIsCurrent(env,viewer)) : await liveViewerAdmin(env,viewer);
  if (!authorized) {
    await db.releaseWorkflowStopKey(viewer.tenant, actor, key, target);
    return "missing";
  }
  const committed = receipt();
  if (committed) return (JSON.parse(committed.value) as { result: StopResult }).result;
  const spec = def.active.spec;
  const authority = bindingAuthority(spec);
  const binding = JSON.stringify(["team-workflow", viewer.tenant, id]);
  const controls = new BindingControls(storage, binding, (_caller, held) =>
    sameValue(held, authority),
  );
  const stopped = controls.control(
    { ...authority, setter: actor },
    binding,
    def.active.generation,
    "stop",
    (result) => {
      const current = definitions(s, id)[0];
      if (current?.value !== row.value) return false;
      s.sql.exec("DELETE FROM meta WHERE key IN (?,?,?,?)","workflow-missing-notice:"+id,"workflow-chat-context:"+id,"workflow-grant-prompt:"+id,"workflow-grant-notices:"+id);
      s.sql.exec(
        "UPDATE team_workflows SET value=? WHERE tenant=? AND kind='definition' AND id=?",
        JSON.stringify({
          ...def,
          preview: undefined,
          pauseReason: undefined,
          pausedAt: undefined,
          pauseAuthorization: undefined,
          stoppedBy: viewer.entry,
          stoppedAt: Date.now(),
          active: { ...def.active, ...result },
        }),
        viewer.tenant,
        id,
      );
      cleanup(id);
      s.sql.exec(
        "INSERT INTO team_workflows VALUES(?,?,?,?)",
        viewer.tenant,
        "console-stop",
        receiptKey,
        JSON.stringify({
          ...input,
          asAdmin: !asOwner,
          attribution,
          result: { id, status: "stopped", generation: result.generation },
        }),
      );
      return true;
    },
  );
  if (!stopped || !receipt()) {
    await db.releaseWorkflowStopKey(viewer.tenant, actor, key, target);
    return "changed";
  }
  return { id, status: "stopped", generation: stopped.generation } satisfies StopResult;
}
