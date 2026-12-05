import { linkIsCurrent, liveViewerAdmin, viewerChatEntry, type ConnectorViewer } from "../connector-viewer";
import { actingFor, ownedBy, type ViewerAttribution } from "../person-identity";
import { grantName, repositoryOf } from "../connectors/github-grant";
import type { OperationalWorkflowDetail, WorkflowDetail, WorkflowItem, WorkflowTrigger } from "../workflow-types";
import type { Entry } from "../connectors/declarations";
import { digest, snapshot } from "../connectors/declarations/content";
import { standsInChat } from "../connectors/feishu-docs";
import { chatFactsFor } from "../connectors/feishu-api";
import { chatIs } from "../connectors/feishu-docs";
import { githubEntry, verifiedGithubEntry, workflowPlaceVisible } from "../connectors/github-viewer";
import { teamWorkflowsEnabled, type Env } from "../env";
import { registry } from "../registry";
import type { BrainStore } from "./store";
import { BindingControls } from "./synthetic-work";
import { activity, parkedWorkflow } from "./workflow-activity";
import { definitions, has, workflowName, type Confirmed } from "./workflow-records";
import { bindingAuthority, sameValue } from "./workflow-definition";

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
type ViewerAuthority = {
  viewer: ConnectorViewer;
  chat: Entry | null;
  admin: boolean;
  who: Awaited<ReturnType<typeof verifiedGithubEntry>>;
};
async function viewerAuthority(env: Env, viewer: ConnectorViewer): Promise<ViewerAuthority> {
  const chat = viewerChatEntry(viewer);
  const who = await verifiedGithubEntry(env, viewer.tenant, chat);
  return { viewer, chat, who, admin: await liveViewerAdmin(env,viewer) };
}
function canControl(authority: ViewerAuthority, setter: Entry) {
  return authority.admin || (!!authority.who && ownedBy(authority.viewer, setter));
}
async function visibleRepository(
  env: Env,
  tenant: string,
  authority: ViewerAuthority,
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

// Filter in the Brain before returning names, history or the position of a visible row.
export async function workflowPage(
  env: Env,
  s: BrainStore,
  viewer: ConnectorViewer,
  id?: string,
  after = "",
  limit = 21,
) {
  const scope = s.scope();
  if (scope.tenant !== viewer.tenant || !viewer.entry) return [];
  let rows = definitions(s, id, after);
  if (!rows.length) return [];
  const authority = await viewerAuthority(env, viewer);
  const { who, admin, chat } = authority;
  // The web session has no consent to open chat DMs in stage A.
  if (!await workflowPlaceVisible(env, scope, viewer, who, admin)) {
    if (!id || !admin || scope.kind !== "user") return [];
    // A known definition can be stopped without disclosing its place or admitting a run listing.
    const def = JSON.parse(rows[0].value) as Confirmed;
    const { state, generation } = def.active;
    const parked = state === "active" && has(s, "workflow_batches") && parkedWorkflow(s, id, generation);
    return [{
      view: "operational", id, status: parked ? "paused" : state, generation,
      etag: await version(s, id, def), can: { stop: state !== "stopped" },
    } satisfies OperationalWorkflowDetail];
  }
  const repos = new Map<string, { fullName: string } | undefined>();
  const items: (WorkflowItem & Partial<Pick<WorkflowDetail, "etag" | "recentTurns">>)[] = [];
  let standing: boolean | undefined = viewer.linked && !admin ? true : undefined;
  const names = new Map<string, string>();
  const named: { name?: string } = {};
  for (;;) {
    for (const row of rows) {
      const def = JSON.parse(row.value) as Confirmed;
      const { spec, generation } = def.active;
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
        standing ??=
          (await standsInChat(
            env,
            who.chat_app_id,
            scope.id,
            who.open_id,
            who.tenant_key,
            named,
          )) === "yes";
        if (standing && named.name) names.set(spec.setter.entry.realm, named.name);
        if (!standing) continue;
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
      const status = def.active.state === "active" && parked ? "paused" : def.active.state;
      const reason =
        def.active.state === "paused"
          ? (def.pauseReason ?? "manual")
          : parked && status === "paused"
            ? "budget"
            : undefined;
      const pauseCode =
        reason === "manual" ||
        reason === "grant_revoked" ||
        reason === "hop_limit" ||
        reason === "budget"
          ? reason
          : "unknown";
      const record = def.pauseAuthorization;
      const authorization =
        reason === "grant_revoked" && record?.id && (admin || ownedBy(viewer, record.entry))
          ? { id: record.id, member: record.entry.subject }
          : undefined;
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
        ...(reason
          ? {
              pauseReason: { code: pauseCode, ...(authorization ? { authorization } : {}),
                ...(reason === "grant_revoked" && (admin || sameValue(spec.setter.entry, viewer.entry)) &&
                  s.meta("workflow-missing-notice:" + row.id) === String(generation) &&
                  { notice: "original_place_unavailable" as const }) },
              pausedAt:
                def.active.state === "paused" ? (def.pausedAt ?? null) : (parked?.at ?? null),
            }
          : {}),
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
      if (items.length >= limit) return items;
    }
    if (id || rows.length < 100) break;
    after = rows[rows.length - 1].id;
    rows = definitions(s, id, after);
  }
  return items;
}

export async function stopWorkflow(
  env: Env,
  s: BrainStore,
  storage: DurableObjectStorage,
  viewer: ConnectorViewer,
  input: StopInput,
  cleanup: (id: string) => void,
) {
  const { id, key, version: expected } = input;
  if (!viewer.entry || viewer.tenant !== s.scope().tenant || !has(s, "team_workflows"))
    return "missing";
  const db = registry(env);
  const role = await viewerAuthority(env, viewer);
  const scope = s.scope();
  const sourceMember = await workflowPlaceVisible(env, scope, viewer, role.who, role.admin);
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
    if (represented && (!ownedBy(viewer,represented) || !await linkIsCurrent(env,viewer))) return "missing";
    if (old.id === id && (old.asAdmin ? role.admin : !!role.who))
      return old.version === expected ? old.result : "conflict";
  }
  if (!def) return "missing";
  if (!canControl(role, def.active.spec.setter.entry))
    return (await workflowPage(env, s, viewer, id)).length ? "forbidden" : "missing";
  const target = JSON.stringify([s.scopeName(), id, expected]);
  const existing = await db.workflowStopKey(viewer.tenant, actor, key);
  if (existing && existing !== target) return "conflict";
  const etag = await version(s, id, def);
  if (etag !== expected || def.active.state === "stopped") return "changed";
  if ((await db.workflowStopKey(viewer.tenant, actor, key, target)) !== target) return "conflict";
  const setter = def.active.spec.setter.entry;
  const asOwner = sourceMember && !!role.who && ownedBy(viewer,setter);
  const attribution = asOwner ? actingFor(viewer,setter) : {actor:viewer.entry};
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
