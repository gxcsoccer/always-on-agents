import type { BoundTrigger } from "../connector-triggers";
import type { Env } from "../env";
import type { BindingReceipt, DeclarationRef, Entry } from "../connectors/declarations";
import { digest, snapshot } from "../connectors/declarations/content";
import { shadow } from "../connector-shadow";
import { recordDurableDecision, type OperationRow } from "./durable-operations";
import { retireBindingPayloads, shadowEventBindings } from "./synthetic-work";
import { WorkflowDispatcher, type DispatchHost } from "./workflow-dispatch";
import { retireWorkflowDispatch } from "./workflow-queue";
import { bindingAuthority, bundleText, defaultLimits, sameValue, toolEffects, type Revision,
  type SkillPin, type WorkLimits, type WorkPlan, type WorkScope, type WorkSpec, type WorkflowActor, type WorkflowHost } from "./workflow-definition";

export type DisplayedWorkflow = WorkSpec & { bindings: BoundTrigger[] };
type Displayed = DisplayedWorkflow;
type Active = BindingReceipt & { spec: Displayed; confirmation: string };
export type WorkflowDefinition = { scope: WorkScope; candidate: SkillPin; active?: Active; preview?: string; deleted?: boolean; stoppedBy?:Entry; stoppedAt?:number; pauseReason?: string; pausedAt?:number; pauseAuthorization?:{id?:string;entry:Entry;previousPause?:string} };
type Definition = WorkflowDefinition;
type PreviewRecord = OperationRow & { spec: Displayed; binding: { digest: string; workflowDigest: string }; issued: number };
type Store = DurableObjectStorage;

// The caller binds one tenant's storage and verified host evidence before exposing any operation.
// Returning a disabled port also avoids creating tables or resolving declarations on the default path.
export function teamWorkflowOwner(env: Pick<Env, "TEAM_WORKFLOWS">, storage: Store, tenant: string, host: WorkflowHost) {
  let owner: Definitions | undefined;
  async function observe<T>(operation: (owner: Definitions) => Promise<T>) {
    if (env.TEAM_WORKFLOWS !== "shadow" && env.TEAM_WORKFLOWS !== "dispatch") return;
    let value: T | undefined;
    await shadow(async () => { owner ??= new Definitions(storage, tenant, host); value = await operation(owner); });
    return value;
  }
  function command<A extends unknown[], T>(run: (owner: Definitions, ...args: A) => Promise<T>) {
    return (...args: A) => observe(w => run(w, ...structuredClone(args)));
  }
  return {
    current: command((w, ...args: Parameters<Definitions["current"]>) => w.current(...args)),
    mayControl: command((w, ...args: Parameters<Definitions["mayControl"]>) => w.mayControl(...args)),
    pending: command((w, ...args: Parameters<Definitions["pending"]>) => w.pending(...args)),
    declined: command((w, ...args: Parameters<Definitions["declined"]>) => w.declined(...args)),
    draft: command((w, ...args: Parameters<Definitions["draft"]>) => w.draft(...args)),
    publish: command((w, ...args: Parameters<Definitions["publish"]>) => w.publish(...args)),
    fork: command((w, ...args: Parameters<Definitions["fork"]>) => w.fork(...args)),
    edit: command((w, actor: WorkflowActor, pin: SkillPin, markdown: string) => w.edit(actor, pin, { markdown })),
    setLimits: command((w, actor: WorkflowActor, pin: SkillPin, limits: Partial<WorkLimits>) => w.edit(actor, pin, { limits })),
    read: command((w, ...args: Parameters<Definitions["read"]>) => w.read(...args)),
    preview: command((w, ...args: Parameters<Definitions["preview"]>) => w.preview(...args)),
    confirm: command((w, ...args: Parameters<Definitions["confirm"]>) => w.confirm(...args)),
    control: command((w, ...args: Parameters<Definitions["control"]>) => w.control(...args)),
  };
}

// Connector owners bind verified events and receipts here. No public route or tool accepts these ports.
export function teamWorkflowDispatcher(env: Env, storage: Store, tenant: string, host: DispatchHost) {
  if (env.TEAM_WORKFLOWS !== "dispatch") return;
  const owner = new Definitions(storage, tenant, host);
  return new WorkflowDispatcher(env, storage, tenant, host, {
    active: id => owner.active(id), suspend: (id,generation,reason) => owner.suspend(id,generation,reason),
  });
}

export function activeWorkflow(storage: Store, tenant: string, id: string) {
  const row = storage.sql.exec<{value:string}>("SELECT value FROM team_workflows WHERE tenant=? AND kind='definition' AND id=?",tenant,id).toArray()[0];
  if (!row) return;
  const def: Definition = JSON.parse(row.value);
  return !def.deleted && def.active?.state === "active" ? def.active : undefined;
}

export async function suspendActiveWorkflow(
  env: Pick<Env, "TEAM_WORKFLOWS">,
  storage: Store,
  tenant: string,
  host: WorkflowHost,
  id: string,
  generation: number,
  reason: string,
) {
  if (env.TEAM_WORKFLOWS !== "dispatch") return;
  await new Definitions(storage, tenant, host).suspend(id, generation, reason);
}

// Used by the Brain after matching the installed grant to the paused definition.
export async function restoreWorkflowBinding(storage: Store, tenant: string, host: WorkflowHost, previous: NonNullable<WorkflowDefinition["active"]>,
  spec: WorkSpec, valid: () => boolean, committed: () => void) {
  return new Definitions(storage,tenant,host).restoreGrant(previous,spec,valid,committed);
}

class Definitions {
  constructor(private storage: Store, private tenant: string, private host: WorkflowHost) {
    storage.sql.exec("CREATE TABLE IF NOT EXISTS team_workflows (tenant TEXT, kind TEXT, id TEXT, value TEXT NOT NULL, PRIMARY KEY(tenant,kind,id))");
    // Early shadow builds retired a definition logically. Reopening that tenant finishes its deletion.
    const legacy=storage.sql.exec<{id:string;value:string}>("SELECT id,value FROM team_workflows WHERE tenant=? AND kind='definition' AND json_extract(value,'$.deleted')=1",tenant).toArray();
    for(const row of legacy) storage.transactionSync(()=>{
      const def:Definition=JSON.parse(row.value);
      if(!def.active) return;
      this.retire(row.id,def.scope,def.active.generation);
      retireBindingPayloads(storage.sql,JSON.stringify(["team-workflow",tenant,row.id]),{state:"stopped",generation:def.active.generation});
    });
  }

  private retire(id:string,scope:WorkScope,generation:number) {
    retireWorkflowDispatch(this.storage.sql,this.tenant,id);
    this.storage.sql.exec(`DELETE FROM team_workflows WHERE tenant=? AND ((kind='definition' AND id=?)
      OR (kind='revision' AND json_extract(value,'$.pin.id')=?) OR (kind='preview' AND json_extract(value,'$.spec.revision.pin.id')=?))`,this.tenant,id,id,id);
    this.put("retired",id,{scope,generation});
  }

  private get<T>(kind: string, id: string): T | undefined {
    const row = this.storage.sql.exec<{ value: string }>("SELECT value FROM team_workflows WHERE tenant=? AND kind=? AND id=?", this.tenant, kind, id).toArray()[0];
    return row && JSON.parse(row.value);
  }

  private put(kind: string, id: string, value: unknown) {
    this.storage.sql.exec("INSERT OR REPLACE INTO team_workflows VALUES (?,?,?,?)", this.tenant, kind, id, JSON.stringify(value));
  }

  private access(actor: WorkflowActor, scope: WorkScope, intent: "read" | "edit" | "quota") {
    return actor.tenant === this.tenant && !!actor.place && !!scope.ref && ["team","group","repo"].includes(scope.kind) && this.host.access(actor, scope, intent);
  }

  private revision(pin: SkillPin) {
    const rev = this.get<Revision>("revision", JSON.stringify([pin.id, pin.revision]));
    return rev && sameValue(rev.pin, pin) ? rev : undefined;
  }

  active(id: string) {
    return activeWorkflow(this.storage,this.tenant,id);
  }

  async suspend(id: string, generation: number, reason: string) {
    const active=this.active(id);
    if (!active || active.generation!==generation) return;
    await this.bindings(active.spec).controlWorkflow(bindingAuthority(active.spec),generation,"pause", receipt=>{
      const def=this.get<Definition>("definition",id);
      if (!def?.active || def.active.state!=="active" || def.active.generation!==generation) return false;
      this.put("definition",id,{...def,preview:undefined,pauseReason:reason,pausedAt:Date.now(),pauseAuthorization:undefined,active:{...def.active,...receipt}});
      this.host.changed?.(id,receipt,active.spec,reason);
      return true;
    });
  }

  private async append(id: string, content: Omit<Revision, "pin">, previous?: SkillPin) {
    const revision = (previous?.revision ?? 0) + 1;
    const pin = { id, revision, digest: await digest({ tenant: this.tenant, id, revision, content }) };
    return this.storage.transactionSync(() => {
      const def = this.get<Definition>("definition", id);
      if (previous ? !def || def.deleted || !sameValue(def.candidate, previous) : !!def) return;
      this.put("revision", JSON.stringify([id, revision]), { ...content, pin });
      this.put("definition", id, { ...def, scope: content.scope, candidate: pin, preview: undefined });
      return pin;
    });
  }

  async current(actor: WorkflowActor, id: string) {
    const def = this.get<Definition>("definition", id);
    if (!def || !await this.access(actor, def.scope, "read")) return;
    const now = this.get<Definition>("definition", id);
    if (now && !now.deleted) return { candidate: now.candidate, active: now.active, preview: now.preview };
  }

  async mayControl(actor: WorkflowActor, id: string) {
    const def = this.get<Definition>("definition", id);
    return !!def?.active && await this.access(actor, def.scope, "edit") && await this.host.canControl(actor, def.active.spec);
  }

  async pending(actor: WorkflowActor, ref: string) {
    const p = this.get<PreviewRecord>("preview", ref);
    if (!p || p.phase !== "pending" || Date.now() >= p.expires ||
        (!sameValue(actor, p.spec.setter) && !await this.host.canControl(actor, p.spec)) ||
        !await this.access(actor, p.spec.revision.scope, "edit") || !await this.host.stands(p.spec)) return false;
    const current = this.get<Definition>("definition", p.spec.revision.pin.id);
    return current?.preview === ref && !current.deleted && sameValue(current.candidate, p.spec.revision.pin);
  }

  async declined(actor: WorkflowActor, ref: string) {
    const preview = this.get<PreviewRecord>("preview", ref);
    return preview?.phase === "refused" && sameValue(preview.spec.setter, actor);
  }

  async draft(actor: WorkflowActor, scope: WorkScope, playbook: Revision["playbook"], markdown: string, request: string, template?: {bundle: DeclarationRef; language: "en" | "zh-CN"}) {
    if (!request || !markdown.trim() || markdown.length > 64_000 || !await this.access(actor, scope, "edit")) return;
    if (template && (this.host.bundledClass(template.bundle) !== playbook || bundleText(this.host.catalog, template.bundle, template.language) !== markdown)) return;
    const id = await digest({ actor, scope, request });
    const content = { scope, author: actor.entry, playbook, markdown, limits: defaultLimits(playbook), source: { chat: true as const, ...(template && {template}) } };
    const existing = this.get<Revision>("revision", JSON.stringify([id, 1]));
    if (existing) return existing.pin.digest === await digest({ tenant: this.tenant, id, revision: 1, content }) ? existing.pin : undefined;
    return this.append(id, content);
  }

  async publish(actor: WorkflowActor, scope: WorkScope, bundle: DeclarationRef, language: "en" | "zh-CN") {
    if (!await this.access(actor, scope, "edit")) return;
    const playbook = this.host.bundledClass(bundle);
    if (!playbook) return;
    return this.append(crypto.randomUUID(), { scope, playbook, author: actor.entry, limits: defaultLimits(playbook),
      source: { bundle, language }, markdown: bundleText(this.host.catalog, bundle, language) });
  }

  async read(actor: WorkflowActor, pin: SkillPin) {
    const def = this.get<Definition>("definition", pin.id);
    if (!def || !await this.access(actor, def.scope, "read")) return;
    const current = this.get<Definition>("definition", pin.id);
    const revision = this.revision(pin);
    if (current && !current.deleted && revision) {
      const active = current.active;
      return { revision, candidate: current.candidate, active: active && { generation: active.generation,
        state: active.state, skill: active.spec.revision.pin, ...(current.pauseReason && { reason:current.pauseReason }) } };
    }
  }

  async fork(actor: WorkflowActor, from: SkillPin, scope: WorkScope) {
    const source = await this.read(actor, from);
    if (!source || !await this.access(actor, scope, "edit")) return;
    // Grants, limits set by another admin, triggers and history do not travel with shared text.
    const { markdown, playbook } = source.revision;
    return this.append(crypto.randomUUID(), { scope, author: actor.entry, playbook, markdown, limits: defaultLimits(playbook), source: { fork: from } });
  }

  async edit(actor: WorkflowActor, pin: SkillPin, change: { markdown: string } | { limits: Partial<WorkLimits> }) {
    const rev = this.revision(pin);
    if (!rev || !await this.access(actor, rev.scope, "limits" in change ? "quota" : "edit")) return;
    const def = this.get<Definition>("definition", pin.id);
    if (!def || def.deleted || ("markdown" in change && def.active && !await this.host.canControl(actor, def.active.spec))) return;
    const { pin: _, ...content } = rev;
    if ("limits" in change) {
      if (Object.entries(change.limits).some(([key, value]) => !Object.hasOwn(content.limits, key) || !Number.isSafeInteger(value) ||
          value < (["dailyTokens", "repairsPerFailure", "hops"].includes(key) ? 0 : 1))) return;
      content.limits = { ...content.limits, ...change.limits };
      if (content.limits.activeTurns !== 1 || content.limits.batch > content.limits.queue) return;
    } else {
      if ("bundle" in content.source || !change.markdown.trim() || change.markdown.length > 64_000) return;
      content.markdown = change.markdown;
    }
    return this.append(pin.id, { ...content, author: actor.entry }, pin);
  }

  private bindings(spec: WorkSpec) {
    const actor = bindingAuthority(spec);
    // Event and schedule registration intents share one owner and one generation. No dispatch port is exposed here.
    return shadowEventBindings(this.storage, JSON.stringify(["team-workflow", this.tenant, spec.revision.pin.id]), {
      catalog: this.host.catalog, validProbe: this.host.validProbe,
      resource: (definition, input, held) => {
        const resource = this.host.resource(definition, input, held);
        return spec.grants.some(g => g.connector === definition.connector && g.resource === resource) ? resource : undefined;
      },
      stands: (held, resource) => sameValue(held, actor) && (!resource || spec.grants.some(g => g.resource === resource)),
      canControl: (caller, held) => caller.place === held.place,
      grantStands: (_held, resource) => this.host.stands(spec, resource), mayShow: async () => false,
    });
  }

  async preview(actor: WorkflowActor, pin: SkillPin, expectedGeneration: number | null, plan: WorkPlan, keepCurrentSetter = false) {
    const def = this.get<Definition>("definition", pin.id);
    const revision = this.revision(pin);
    if (!revision || !def || def.deleted || def.active?.state === "stopped" || !sameValue(def.candidate, pin) ||
        (def.active?.generation ?? null) !== expectedGeneration || !await this.access(actor, def.scope, "edit") ||
        !plan.destination.place || !plan.stopWhen.trim()) return;
    if (def.active && !await this.host.canControl(actor, def.active.spec)) return;
    // An equivalent editor may prepare text for the existing setter. Only that setter
    // can confirm the new grant-bound version. Takeover always resolves the editor’s own grant.
    const setter = keepCurrentSetter && def.active ? def.active.spec.setter : actor;
    if (setter.place !== actor.place || !await this.access(setter, def.scope, "edit")) return;
    const evidence = await this.host.evidence(setter, revision, plan);
    if (!evidence?.grants.length || evidence.grants.some(g => !sameValue(g.entry, setter.entry) || g.place !== setter.place || !g.resource)) return;
    const issued = Date.now();
    const spec: WorkSpec = structuredClone({ revision, plan, setter, grants: evidence.grants, effects: toolEffects(this.host.catalog, plan.allowedTools),
      estimate: evidence.estimate, expectedGeneration, expiresAt: issued + revision.limits.previewMs });
    if (!await this.host.stands(spec)) return;
    const workflowDigest = await digest(spec);
    const binding = await this.bindings(spec).prepareWorkflow(bindingAuthority(spec), plan.triggers, plan.destination.channel, expectedGeneration,
      { digest: workflowDigest, expiresAt: spec.expiresAt });
    if (!binding) return;
    const displayed = { ...spec, bindings: binding.triggers };
    const proposal = await digest(displayed);
    const ref = binding.ref;
    return this.storage.transactionSync(() => {
      const current = this.get<Definition>("definition", pin.id);
      if (!current || current.deleted || !sameValue(current.candidate, pin) || (current.active?.generation ?? null) !== expectedGeneration) return;
      this.put("preview", ref, { spec: displayed, binding: { digest: binding.digest, workflowDigest }, proposal, phase: "pending", revision: pin.revision,
        expires: spec.expiresAt, issued, winner: null } satisfies PreviewRecord);
      this.put("definition", pin.id, { ...current, preview: ref });
      return { ref, digest: proposal, spec: displayed };
    });
  }

  async confirm(ref: string, hash: string, event: string) {
    const reject = (step: string, extra?: Record<string, unknown>) => {
      console.log(JSON.stringify({ workflow_confirm_reject: step, ...(extra ?? {}) }));
      return undefined;
    };
    const shown = this.get<PreviewRecord>("preview", ref);
    if (!shown || !event || shown.proposal !== hash) return reject("preview_record_mismatch", { hasShown: !!shown });
    const { spec } = shown;
    const reply = await this.host.reply(event);
    if (!reply || !sameValue(reply.actor, spec.setter) ||
        !await this.access(reply.actor, spec.revision.scope, "edit")) return reject("reply_or_actor_mismatch", { hasReply: !!reply });
    const delivered = await this.host.shown(ref, hash);
    if (!delivered?.message || delivered.place !== reply.actor.place || reply.parent !== delivered.message ||
        !Number.isFinite(reply.at) || !Number.isFinite(delivered.at) || delivered.at < shown.issued ||
        reply.at < delivered.at || reply.at >= shown.expires || reply.at > Date.now()) {
      return reject("shown_or_time_window", {
        hasDelivered: !!delivered?.message,
        samePlace: delivered?.place === reply.actor.place,
        sameParent: reply.parent === delivered?.message,
        deliveredAfterIssued: delivered ? delivered.at >= shown.issued : false,
        replyAfterDelivered: delivered ? reply.at >= delivered.at : false,
        replyBeforeExpires: reply.at < shown.expires,
        replyNotFuture: reply.at <= Date.now(),
        skewMs: reply.at - Date.now(),
      });
    }
    const prior = this.get<{ ref: string; receipt: BindingReceipt }>("confirmation", event);
    if (prior) return prior.ref === ref ? prior.receipt : undefined;
    if (Date.now() >= shown.expires || this.get<Definition>("definition",spec.revision.pin.id)?.preview !== ref) return reject("expired_or_replaced");
    const decision = await this.host.readReply(ref, reply.text);
    if (Date.now() >= shown.expires || this.host.currentReply?.(event) === false) return reject("expired_or_not_current_after_read");
    if (decision === "deny") {
      this.storage.transactionSync(() => {
        const def = this.get<Definition>("definition", spec.revision.pin.id);
        if (!def || def.preview !== ref || this.host.currentReply?.(event) === false) return;
        this.decision(ref, shown, "veto", event);
        this.put("definition", spec.revision.pin.id, { ...def, preview: undefined });
      });
      return;
    }
    if (decision !== "allow") return reject("decision_not_allow", { decision: decision ?? null });
    const accepted = this.get<{ ref: string; receipt: BindingReceipt }>("confirmation", event);
    if (accepted) return accepted.ref === ref ? accepted.receipt : undefined;
    const current = this.get<Definition>("definition", spec.revision.pin.id);
    if (!current || current.deleted || current.preview !== ref || (current.active && !await this.host.canControl(reply.actor, current.active.spec))) return reject("current_def_mismatch");
    await this.host.beforeConfirm?.(spec);
    if (!await this.host.stands(spec)) return reject("stands_failed");
    const confirmed = await this.bindings(spec).confirmWorkflow(bindingAuthority(spec), ref, shown.binding.digest, event, shown.binding.workflowDigest, receipt => {
      const pin = spec.revision.pin;
      const def = this.get<Definition>("definition", pin.id);
      if (!def || def.deleted || def.preview !== ref || !sameValue(def.candidate, pin) ||
          (def.active?.generation ?? null) !== spec.expectedGeneration || this.get("confirmation", event)) return false;
      if (this.host.currentReply?.(event) === false || this.decision(ref, shown, "approve", event) !== "approved") return false;
      this.put("definition", pin.id, { ...def, active: { ...receipt, spec, confirmation: event }, preview: undefined, pauseReason: undefined, pausedAt:undefined, pauseAuthorization:undefined });
      this.host.changed?.(pin.id,receipt,spec);
      this.put("confirmation", event, { ref, receipt });
      return true;
    });
    if (!confirmed) return reject("binding_confirm_failed");
    return confirmed;
  }

  async restoreGrant(previous: Active, spec: WorkSpec, valid: () => boolean, committed: () => void) {
    const id = spec.revision.pin.id;
    const live = () => {
      const def = this.get<Definition>("definition",id);
      return def && !def.deleted && !def.preview && sameValue(def.candidate,previous.spec.revision.pin) && def.pauseAuthorization && def.pauseReason === "grant_revoked" &&
        def.active?.state === "paused" && def.active.generation === previous.generation &&
        sameValue(def.active.spec, previous.spec) && valid() ? def : undefined;
    };
    if (!live() || !await this.access(spec.setter,spec.revision.scope,"edit") ||
        !await this.host.canControl(spec.setter,previous.spec) || !await this.host.stands(spec)) return false;
    const bindings = this.bindings(spec);
    const workflowDigest = await digest(spec);
    const authority = bindingAuthority(spec);
    const prepared = await bindings.prepareWorkflow(authority,spec.plan.triggers,spec.plan.destination.channel,
      previous.generation,{digest:workflowDigest,expiresAt:spec.expiresAt});
    const withoutTriggerDigest = (triggers: BoundTrigger[]) =>
      triggers.map((t) => ({ ...t, definition: { ...t.definition, digest: "" } }));
    if (!prepared || !sameValue(withoutTriggerDigest(prepared.triggers), withoutTriggerDigest(previous.spec.bindings)) || !live()) return false;
    await this.host.beforeConfirm?.(spec);
    if (!await this.host.stands(spec) || !live()) return false;
    const event = JSON.stringify(["restore-grant",id,previous.generation,workflowDigest]);
    const restored = await bindings.confirmWorkflow(authority,prepared.ref,prepared.digest,event,workflowDigest,receipt => {
      const def = live();
      if (!def) return false;
      const displayed = {...spec,bindings:prepared.triggers};
      this.put("definition",id,{...def,preview:undefined,pauseReason:undefined,pauseAuthorization:undefined,pausedAt:undefined,
        active:{...previous,...receipt,spec:displayed}});
      this.host.changed?.(id,receipt,spec);
      committed();
      return true;
    });
    return !!restored;
  }

  private decision(ref: string, shown: PreviewRecord, verdict: "approve" | "veto", event: string) {
    return recordDurableDecision({
      row: id => this.get<PreviewRecord>("preview", id),
      transition: (id, phase, winner) => this.put("preview", id, { ...shown, phase, winner }),
    }, ref, verdict, event, () => {}, () => true);
  }

  async control(actor: WorkflowActor, id: string, generation: number, op: "pause" | "stop" | "delete") {
    const command = JSON.stringify([id, generation, op, actor.entry.issuer, actor.entry.realm, actor.entry.subject, actor.place]);
    const def = this.get<Definition>("definition", id);
    if (!def && op === "delete") {
      const retired = this.get<{ scope: WorkScope }>("retired", id);
      if (retired && await this.access(actor, retired.scope, "edit")) return this.get<BindingReceipt>("control", command);
    }
    if (!def?.active || !await this.access(actor, def.scope, "edit")) return;
    const active = def.active;
    if (actor.place !== active.spec.setter.place || !await this.host.canControl(actor, active.spec)) return;
    const prior = this.get<BindingReceipt>("control", command);
    if (prior) return prior;
    if (def.deleted || active.generation !== generation) return;
    const commit = (receipt: BindingReceipt) => {
      const current = this.get<Definition>("definition", id);
      if (!current?.active || current.deleted || current.active.generation !== generation || this.host.currentControl?.() === false) return false;
      if (op === "delete") {
        this.retire(id,current.scope,receipt.generation);
      } else this.put("definition", id, { ...current, preview: undefined, stoppedBy:op === "stop" ? actor.entry : undefined, stoppedAt:op === "stop" ? Date.now() : undefined, pauseReason:op === "pause" ? "manual" : undefined, pausedAt:op === "pause" ? Date.now() : undefined, pauseAuthorization:undefined, active: { ...current.active, ...receipt } });
      this.host.changed?.(id,receipt,active.spec);
      this.put("control", command, receipt);
      return true;
    };
    return this.bindings(active.spec).controlWorkflow({ ...bindingAuthority(active.spec), setter: JSON.stringify(snapshot(actor.entry)) },
      generation, op, commit);
  }
}
