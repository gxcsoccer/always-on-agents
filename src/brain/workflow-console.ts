import type { ConnectorViewer } from "../connector-viewer";
import type { Entry } from "../connectors/declarations";
import { digest, snapshot } from "../connectors/declarations/content";
import { standsInChat } from "../connectors/feishu-docs";
import { chatFactsFor } from "../connectors/feishu-api";
import { chatIs } from "../connectors/feishu-docs";
import { githubEntry, verifiedGithubEntry } from "../connectors/github-viewer";
import type { Env } from "../env";
import { registry } from "../registry";
import { delegationOf, delegationStands, writesStand } from "./delegation";
import { itemState } from "./reminder-confirm";
import { standingOfMark } from "./revisions";
import type { BrainStore } from "./store";
import { BindingControls } from "./synthetic-work";
import type { WorkflowDefinition } from "./team-workflows";
import { bindingAuthority, sameValue } from "./workflow-definition";

export type Affects = { timers: { id: string; name: string }[]; workflows: { id: string; name: string }[] };
export type GrantImpact = { name: string; account: string; generation: string; entry: Entry };
type Confirmed = WorkflowDefinition & { active: NonNullable<WorkflowDefinition["active"]> };
type Row = { id: string; value: string };
export type StopInput = { id: string; version: string; key: string };
export type StopResult = { id: string; status: "stopped"; generation: number };

function has(store: BrainStore, table: string) {
  return !!store.rows("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", table).length;
}
function definitions(s: BrainStore, id?: string, after = "", limit = 100) {
  if (!has(s, "team_workflows")) return [];
  return s.rows<Row>(`SELECT id,value FROM team_workflows WHERE tenant=? AND kind='definition' AND id>?
    AND (? IS NULL OR id=?) AND json_extract(value,'$.active.state') IS NOT NULL
    AND coalesce(json_extract(value,'$.deleted'),0)=0 ORDER BY id LIMIT ?`, s.scope().tenant, after, id ?? null, id ?? null, limit);
}
function workflowName(s: BrainStore, id: string) {
  return has(s,"workflow_chat_names") && s.rows<{name:string}>("SELECT name FROM workflow_chat_names WHERE id=?",id)[0]?.name || id;
}
function version(s: BrainStore, id: string, def: Confirmed) {
  return digest([s.scopeName(), id, def.active.generation, def.active.state, def.active.confirmation]);
}
function creator(s: BrainStore, id: string, def: Confirmed): Entry {
  const row = s.rows<{value:string}>("SELECT value FROM team_workflows WHERE tenant=? AND kind='revision' AND id=?",s.scope().tenant,JSON.stringify([id,1]))[0];
  return row ? JSON.parse(row.value).author : def.active.spec.setter.entry;
}
type Turn = { at: number | null; outcome: string; trigger: string; workId: string | null; tokens: number | null };
function activity(s: BrainStore, id: string, generation: number, limit: number) {
  const now = Date.now(), start = Math.floor(now / 86400000) * 86400000;
  const usageToday = { tokens: 0, turns: 0 };
  if (!has(s,"workflow_batches")) return { recentTurns: [] as Turn[], usageToday, budget: false };
  const args = [s.scope().tenant, id] as const;
  const marks = "FROM workflow_marks WHERE tenant=? AND binding=?";
  usageToday.tokens = Number(s.rows<{value:string}>("SELECT value " + marks + " AND kind='usage' AND key=?", ...args, new Date(now).toISOString().slice(0,10))[0]?.value ?? 0);
  // For completed pre-journal batches, release('done') stored completion + 30s in due.
  const activity = `FROM workflow_batches b LEFT JOIN workflow_marks t ON t.tenant=b.tenant AND t.binding=b.binding AND t.kind='turn' AND t.key=b.id
    WHERE b.tenant=? AND b.binding=? AND (t.key IS NOT NULL OR b.state IN ('done','running','parked') OR b.steps>0 OR b.delivery IS NOT NULL)`;
  const at = "coalesce(json_extract(t.value,'$.at'), CASE WHEN b.state='done' THEN b.due-30000 END)";
  usageToday.turns = s.rows<{n:number}>("SELECT count(*) AS n " + activity + " AND " + at + ">=? AND " + at + "<?",...args,start,start+86400000)[0].n;
  const recentTurns = s.rows<Turn>(`SELECT ${at} AS at,
      coalesce((SELECT json_extract(m.value,'$.state') FROM workflow_marks m WHERE m.tenant=b.tenant AND m.binding=b.binding AND m.kind='delivery' AND m.key=b.id AND json_extract(m.value,'$.state') IN ('delivered','refused')),
       CASE b.state WHEN 'parked' THEN 'budget' WHEN 'done' THEN 'done' ELSE 'unknown' END) AS outcome,
      coalesce((SELECT CASE WHEN count(DISTINCT json_extract(value,'$.source'))>1 THEN 'mixed' ELSE min(json_extract(value,'$.source')) END FROM workflow_envelopes WHERE batch=b.id),'unknown') AS trigger,
      coalesce((SELECT id FROM work WHERE id=b.id OR id=b.delivery ORDER BY id LIMIT 1),
       (SELECT w.id FROM github_operation_origins o JOIN work w ON w.id=o.id
        WHERE CASE WHEN json_valid(json_extract(o.proposal,'$.origin.call')) THEN json_extract(json_extract(o.proposal,'$.origin.call'),'$[0]') END=b.id ORDER BY w.created_at DESC,w.id LIMIT 1)) AS workId,
      (SELECT cast(value AS INTEGER) FROM workflow_marks m WHERE m.tenant=b.tenant AND m.binding=b.binding AND kind='turnTokens' AND key=b.id) AS tokens
    ${activity} ORDER BY at DESC,b.rowid DESC LIMIT ?`, ...args,limit);
  const budget = !!s.rows("SELECT 1 FROM workflow_batches WHERE tenant=? AND binding=? AND generation=? AND state='parked' LIMIT 1", ...args,generation).length;
  return { usageToday, recentTurns, budget };
}

// Filter in the Brain before returning names, history or the position of a visible row.
export async function workflowPage(env: Env, s: BrainStore, viewer: ConnectorViewer, id?: string, after = "", limit = 21) {
  const scope = s.scope();
  if (scope.tenant !== viewer.tenant || !viewer.entry) return [];
  let rows = definitions(s,id,after);
  if (!rows.length) return [];
  const who = await verifiedGithubEntry(env, scope.tenant, viewer.entry);
  const admin = viewer.role === "agentAdmin" && await registry(env).isConnectorAdmin(scope.tenant,viewer.entry);
  const items = [];
  let standing: boolean | undefined;
  const names = new Map<string,string>();
  const named: {name?:string} = {};
  for (;;) {

    for (const row of rows) {
      const def = JSON.parse(row.value) as Confirmed;
      const { spec, generation } = def.active;
      const by = creator(s,row.id,def);
      const owns = sameValue(spec.setter.entry,viewer.entry);
      if (!admin && !((who && owns) || (who && sameValue(viewer.entry,by)))) {
        if (!who || scope.kind !== "chat" || viewer.entry.issuer !== spec.setter.entry.issuer || viewer.entry.realm !== spec.setter.entry.realm) continue;
        standing ??= await standsInChat(env,who.chat_app_id,scope.id,who.open_id,who.tenant_key,named) === "yes";
        if (standing && named.name) names.set(spec.setter.entry.realm,named.name);
        if (!standing) continue;
      }
      if (scope.kind === "chat" && !names.has(spec.setter.entry.realm)) {
        const origin = githubEntry(viewer.tenant,spec.setter.entry);
        const label: {name?:string} = {};
        const facts = origin && await chatFactsFor(env,origin.chat_app_id,scope.id,label).catch(() => undefined);
        names.set(spec.setter.entry.realm, origin && facts && chatIs(facts,origin.tenant_key) === "internal" && label.name || scope.id);
      }
      const { usageToday, recentTurns, budget } = activity(s,row.id,generation,id ? 20 : 1);
      const limits = spec.revision.limits;
      const status = def.active.state === "active" && budget ? "paused" : def.active.state;
      const reason = def.active.state === "paused" ? def.pauseReason : budget && status === "paused" ? "budget" : undefined;
      let authorization: {id:string;member:string} | undefined;
      if (reason === "grant_revoked") for (const g of spec.grants) {
        if (g.connector !== "github" || g.kind !== "personalOAuth" || (!admin && !sameValue(g.entry,viewer.entry))) continue;
        const ref = await env.GITHUB_GRANTS.getByName(g.grant).revokedWorkflowAuthorization(g.generation);
        if (ref) { authorization = {id:ref,member:g.entry.subject}; break; }
      }
      const last = recentTurns[0];
      items.push({ id:row.id, name:workflowName(s,row.id), playbook:spec.revision.playbook, status, generation,
        ...(reason ? { pauseReason:{code:reason,...(authorization ? {authorization} : {})} } : {}), scope:{kind:scope.kind,id:scope.id,name:names.get(spec.setter.entry.realm) ?? scope.id},
        createdBy:{memberId:by.subject,name:by.subject}, limits:{dailyTokens:limits.dailyTokens,hopLimit:limits.hops,windowMs:limits.windowMs},
        usageToday, ...(last ? {lastTurn:{at:last.at,outcome:last.outcome,workId:last.workId}} : {}),
        ...(id ? { recentTurns, etag:await version(s,id,def) } : {}) });
      if (items.length >= limit) return items;
    }
    if (id || rows.length < 100) break;
    after = rows[rows.length-1].id;
    rows = definitions(s,id,after);
  }
  return items;
}

export async function stopWorkflow(env: Env, s: BrainStore, storage: DurableObjectStorage, viewer: ConnectorViewer, input: StopInput, cleanup: (id:string)=>void) {
  const { id, key, version: expected } = input;
  const row = definitions(s,id)[0];
  if (!row || !viewer.entry || viewer.tenant !== s.scope().tenant) return "missing";
  const def = JSON.parse(row.value) as Confirmed;
  const db = registry(env);
  const owner = sameValue(viewer.entry,def.active.spec.setter.entry) && await verifiedGithubEntry(env,viewer.tenant,viewer.entry);
  if (!owner && !(viewer.role === "agentAdmin" && await db.isConnectorAdmin(viewer.tenant,viewer.entry))) return "missing";
  const actor = JSON.stringify(snapshot(viewer.entry));
  const receiptKey = JSON.stringify([actor,key]);
  const receipt = () => s.rows<{value:string}>("SELECT value FROM team_workflows WHERE tenant=? AND kind='console-stop' AND id=?",viewer.tenant,receiptKey)[0];
  const prior = receipt();
  if (prior) {
    const old = JSON.parse(prior.value) as StopInput & { result:StopResult };
    return old.id === id && old.version === expected ? old.result : "conflict";
  }
  const target = JSON.stringify([s.scopeName(),id,expected]);
  const existing = await db.workflowStopKey(viewer.tenant,actor,key);
  if (existing && existing !== target) return "conflict";
  const etag = await version(s,id,def);
  if (etag !== expected || def.active.state === "stopped") return "changed";
  if (await db.workflowStopKey(viewer.tenant,actor,key,target) !== target) return "conflict";
  const committed = receipt();
  if (committed) return (JSON.parse(committed.value) as {result:StopResult}).result;
  const spec = def.active.spec;
  const authority = bindingAuthority(spec);
  const binding = JSON.stringify(["team-workflow", viewer.tenant, id]);
  const controls = new BindingControls(storage,binding,(_caller,held) => sameValue(held,authority));
  const stopped = controls.control({...authority,setter:actor},binding,def.active.generation,"stop", result => {
    const current = definitions(s,id)[0];
    if (current?.value !== row.value) return false;
    s.sql.exec("UPDATE team_workflows SET value=? WHERE tenant=? AND kind='definition' AND id=?",
      JSON.stringify({...def,preview:undefined,pauseReason:undefined,active:{...def.active,...result}}),viewer.tenant,id);
    cleanup(id);
    s.sql.exec("INSERT INTO team_workflows VALUES(?,?,?,?)",viewer.tenant,"console-stop",receiptKey,
      JSON.stringify({...input,result:{id,status:"stopped",generation:result.generation}}));
    return true;
  });
  if (!stopped || !receipt()) {
    await db.releaseWorkflowStopKey(viewer.tenant,actor,key,target);
    return "changed";
  }
  return { id, status:"stopped", generation:stopped.generation } satisfies StopResult;
}

export function grantImpact(s: BrainStore, tenant: string, grant: GrantImpact): Affects {
  const affects: Affects = {timers:[],workflows:[]};
  if (tenant !== s.scope().tenant) return affects;
  let after = "";
  for (;;) {
    const rows = definitions(s,undefined,after);
    for (const row of rows) {
      const {active} = JSON.parse(row.value) as Confirmed;
      if (active.state === "active" && active.spec.grants.some(g => g.connector === "github" && g.kind === "personalOAuth" &&
        g.grant === grant.name && g.account === grant.account && g.generation === grant.generation && sameValue(g.entry,grant.entry)))
        affects.workflows.push({id:row.id,name:workflowName(s,row.id)});
    }
    if (rows.length < 100) break;
    after = rows[rows.length-1].id;
  }
  for (const {id,note} of s.rows<{id:string;note:string}>("SELECT id,note FROM timers WHERE status='active' AND delegation IS NOT NULL ORDER BY id")) {
    const d = delegationOf(s,id);
    if (!d || d.connector !== "feishu" || d.person !== grant.entry.subject ||
        JSON.stringify([d.origin.app_id,d.origin.tenant_key]) !== grant.entry.realm) continue;
    const reads = delegationStands(s,id) === "live" && d.grants?.some(g => g.basis.kind === "personal" &&
      String(g.basis.account) === grant.account && g.setter === d.person && !g.paused && !g.withdrawn &&
      (!g.confirmed_by || standingOfMark(s,g.confirmed_by) === "stands") && itemState(s,id,g.repo) === "granted");
    if (reads || writesStand(s,id).some(w => w.basis && String(w.basis.account) === grant.account))
      affects.timers.push({id,name:note});
  }
  return affects;
}
