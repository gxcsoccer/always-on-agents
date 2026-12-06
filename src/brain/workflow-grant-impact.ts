import type { Affects, GrantImpact, RevokedGrant } from "../workflow-types";
import { grantName } from "../connectors/github-grant";
import { delegationOf, delegationStands, writesStand } from "./delegation";
import { itemState } from "./reminder-confirm";
import { standingOfMark } from "./revisions";
import type { BrainStore } from "./store";
import { BindingControls } from "./synthetic-work";
import { bindingAuthority, sameValue } from "./workflow-definition";
import { definitions, workflowName, type Confirmed } from "./workflow-records";

export async function legacyWorkflowIndex(s: BrainStore) {
  const ids: string[] = [],
    grants = new Set<string>();
  let after = "";
  for (;;) {
    const rows = definitions(s, undefined, after);
    for (const row of rows) {
      ids.push(row.id);
      const def = JSON.parse(row.value) as Confirmed;
      for (const g of def.active.spec.grants)
        if (g.connector === "github" && g.kind === "personalOAuth") grants.add(g.grant);
    }
    if (rows.length < 100) break;
    after = rows[rows.length - 1].id;
  }
  for (const { id } of s.rows<{ id: string }>(
    "SELECT id FROM timers WHERE status='active' AND delegation IS NOT NULL",
  )) {
    const d = delegationOf(s, id);
    if (d?.connector !== "feishu" || !d.person || !d.origin?.app_id || !d.origin.tenant_key)
      continue;
    if (d.grants?.some((g) => g.basis.kind === "personal") || d.writes?.some((w) => w.basis))
      grants.add(
        await grantName({
          tenant: s.scope().tenant,
          chat_app_id: d.origin.app_id,
          tenant_key: d.origin.tenant_key,
          open_id: d.person,
        }),
      );
  }
  return { ids, grants: [...grants] };
}

export function grantImpact(
  s: BrainStore,
  tenant: string,
  grant: GrantImpact,
  revoked?: RevokedGrant,
): Affects {
  const affects: Affects = { timers: [], workflows: [] };
  if (tenant !== s.scope().tenant) return affects;
  let after = "";
  for (;;) {
    const rows = definitions(s, undefined, after);
    for (const row of rows) {
      const def = JSON.parse(row.value) as Confirmed;
      const { active } = def;
      const depends =
        active.state === "active" || (active.state === "paused" && !def.pauseAuthorization);
      if (
        depends &&
        active.spec.grants.some(
          (g) =>
            g.connector === "github" &&
            g.kind === "personalOAuth" &&
            g.grant === grant.name &&
            g.account === grant.account &&
            g.generation === grant.generation &&
            sameValue(g.entry, grant.entry),
        )
      )
        affects.workflows.push({ id: row.id, name: workflowName(s, row.id) });
    }
    if (rows.length < 100) break;
    after = rows[rows.length - 1].id;
  }
  if (revoked?.workflowsOnly) return affects;
  const generation: number = JSON.parse(grant.generation)[0];
  const accountKey = JSON.stringify([grant.name, grant.account]);
  if (revoked && Number(s.meta("timer-grant-restored:" + accountKey) ?? -1) > generation)
    return affects;
  for (const { id, note } of s.rows<{ id: string; note: string }>(
    "SELECT id,note FROM timers WHERE status='active' AND delegation IS NOT NULL AND created_at<=? ORDER BY id",
    revoked?.at ?? Number.MAX_SAFE_INTEGER,
  )) {
    const d = delegationOf(s, id);
    if (
      !d ||
      d.connector !== "feishu" ||
      d.person !== grant.entry.subject ||
      JSON.stringify([d.origin.app_id, d.origin.tenant_key]) !== grant.entry.realm
    )
      continue;
    const bound = (basis: { account: number; generation: number }) =>
      String(basis.account) === grant.account && basis.generation <= generation;
    const reads =
      delegationStands(s, id) === "live" &&
      d.grants?.some(
        (g) =>
          g.basis.kind === "personal" &&
          bound(g.basis) &&
          g.setter === d.person &&
          !g.paused &&
          !g.withdrawn &&
          (!g.confirmed_by || standingOfMark(s, g.confirmed_by) === "stands") &&
          itemState(s, id, g.repo) === "granted",
      );
    if (reads || writesStand(s, id).some((w) => w.basis && bound(w.basis)))
      affects.timers.push({ id, name: note });
  }
  return affects;
}

// All local state and the acknowledgement commit together. Replaying after a
// lost RPC response returns the first result, including names from that time.
export function pauseGrantDependents(
  s: BrainStore,
  storage: DurableObjectStorage,
  tenant: string,
  grant: GrantImpact,
  revoked: RevokedGrant,
  cleanup: (id: string) => void,
  onPause: (id: string, generation: number, def: Confirmed) => void,
  onTimerPause: (id:string)=>void,
): Affects {
  if (tenant !== s.scope().tenant) throw Error("Grant belongs to a different tenant");
  return storage.transactionSync(() => {
    const key = "workflow-revocation:" + revoked.version;
    const recorded = s.meta(key);
    if (recorded) return JSON.parse(recorded) as Affects;
    // A binding already paused on an older credential may be preparing its replacement.
    // Record the revoked generation even when no active binding needs to transition.
    const fence = "workflow-revoked-generation:" + grant.name;
    const generation = Number(JSON.parse(grant.generation)[0]);
    if (generation > Number(s.meta(fence) ?? -1)) s.setMeta(fence, String(generation));
    const affected = grantImpact(s, tenant, grant, revoked);
    const pauseReason = {
      code: "grant_revoked",
      ...(revoked.id && { authorization: { id: revoked.id, member: grant.entry.subject } }),
    };
    for (const { id } of affected.workflows) {
      const def = JSON.parse(definitions(s, id)[0].value) as Confirmed;
      const priorPause = def.active.state === "paused" && def.pauseReason !== "grant_revoked";
      const pauseAuthorization = {
        id: revoked.id,
        entry: grant.entry,
        ...(priorPause && { previousPause: def.pauseReason ?? "manual" }),
      };
      if (def.active.state === "paused") {
        s.sql.exec(
          "UPDATE team_workflows SET value=? WHERE tenant=? AND kind='definition' AND id=?",
          JSON.stringify({
            ...def,
            preview: undefined,
            pauseReason: pauseReason.code,
            pausedAt: revoked.at,
            pauseAuthorization,
          }),
          tenant,
          id,
        );
        if (!priorPause) onPause(id, def.active.generation, def);
        continue;
      }
      const authority = bindingAuthority(def.active.spec);
      const binding = JSON.stringify(["team-workflow", tenant, id]);
      const controls = new BindingControls(storage, binding, (_actor, held) =>
        sameValue(held, authority),
      );
      const receipt = controls.control(
        authority,
        binding,
        def.active.generation,
        "pause",
        (result) => {
          s.sql.exec(
            "UPDATE team_workflows SET value=? WHERE tenant=? AND kind='definition' AND id=?",
            JSON.stringify({
              ...def,
              preview: undefined,
              pauseReason: pauseReason.code,
              pausedAt: revoked.at,
              pauseAuthorization,
              active: { ...def.active, ...result },
            }),
            tenant,
            id,
          );
          onPause(id, result.generation, def);
          cleanup(id);
          return true;
        },
      );
      if (!receipt) throw Error("Workflow binding could not acknowledge revocation");
    }
    for (const { id } of affected.timers) {
      s.sql.exec(
        "CREATE TABLE IF NOT EXISTS timer_grant_pauses(timer TEXT PRIMARY KEY,owner TEXT,account TEXT,generation INTEGER)",
      );
      s.sql.exec(
        "INSERT OR REPLACE INTO timer_grant_pauses VALUES(?,?,?,?)",
        id,
        grant.name,
        grant.account,
        JSON.parse(grant.generation)[0],
      );
      s.sql.exec(
        "UPDATE timers SET status='paused',data=json_set(coalesce(data,'{}'),'$.pauseReason',json(?)) WHERE id=? AND status='active'",
        JSON.stringify({...pauseReason,at:revoked.at}),
        id,
      );
      onTimerPause(id);
    }
    s.setMeta(key, JSON.stringify(affected));
    return affected;
  });
}

export type AccountGrant = { owner: string; account: string; generation: number; mark?: string };

// A new credential on this owner can restore a previous grant automatically only
// if the provider's immutable account id still matches.
export function restoredGrant(previous: AccountGrant, current: AccountGrant) {
  if (previous.owner !== current.owner || previous.generation >= current.generation) return;
  return previous.account === current.account ? "same" : "changed";
}

// A later giving of the same account restores only reminders paused on this grant.
// An old pause RPC arriving after the restore sees the generation fence above.
export function restoreAccountTimers(
  s: BrainStore,
  tenant: string,
  owner: string,
  account: string,
  generation: number,
) {
  if (tenant !== s.scope().tenant) return;
  s.transaction(() => {
    const key = "timer-grant-restored:" + JSON.stringify([owner, account]);
    if (Number(s.meta(key) ?? -1) >= generation) return;
    s.setMeta(key, String(generation));
    if (
      !s.rows("SELECT 1 FROM sqlite_master WHERE type='table' AND name='timer_grant_pauses'").length
    )
      return;
    const current = { owner, account, generation };
    const paused = s.rows<AccountGrant & { timer: string }>(
      "SELECT timer,owner,account,generation FROM timer_grant_pauses WHERE owner=?",
      owner,
    );
    for (const row of paused) {
      if (restoredGrant(row, current) !== "same") continue;
      s.sql.exec(
        "UPDATE timers SET status='active',data=json_remove(data,'$.pauseReason') WHERE id=? AND status='paused'",
        row.timer,
      );
      s.sql.exec("DELETE FROM timer_grant_pauses WHERE timer=?", row.timer);
      s.sql.exec("DELETE FROM delegation_told WHERE timer_id=? AND kind='lapse'",row.timer);
    }
  });
}
