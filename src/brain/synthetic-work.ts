import { accepts, eventMatches, type BoundTrigger, type Definition, type TriggerArgs, type VerifiedEvent } from "../connector-triggers";
import { compileDestination, type Catalog } from "../connectors/declarations/compile";
import { digest, snapshot } from "../connectors/declarations/content";
import { pinnedTrigger } from "../registered-triggers";
import { shadow } from "../connector-shadow";
import type { BindingAuthority as Authority, BindingReceipt as Receipt, ChannelDestination, EventBindingPort, Json } from "../connectors/declarations";

// Opaque references supplied by the synthetic owner after verifying the entry, destination and grant generation.
export type TriggerProposal = { definition: Definition; args: TriggerArgs };
type Spec = { authority: Authority; destination?: ChannelDestination; triggers: BoundTrigger[]; expectedGeneration: number | null; expiresAt: number; workflowDigest?: string };
type Live = Receipt & { spec: Spec };
type Signal = ({ source: "event"; delivery: string } & VerifiedEvent) |
  { source: "schedule"; definition: Definition; binding: number; intendedAt: number };
export type BindingOwnerPorts = {
  catalog: Catalog;
  // These resolve the reviewed adapter's resource and probe validator under this frozen authority.
  resource(definition: Definition, input: Json, authority: Authority): string | undefined;
  validProbe(definition: Definition, input: Json, resource: string, authority: Authority): boolean;
  stands(authority: Authority, resource?: string): boolean;
  canControl(actor: Authority, authority: Authority): boolean;
};
export interface WorkHooks {
  preview(authority: Authority, triggers: TriggerProposal[], expectedGeneration: number | null): Promise<{ ref: string; digest: string; spec: Spec }>;
  activate(actor: Authority, preview: string, digest: string, confirmation: string): Receipt | undefined;
  control(actor: Authority, binding: string, generation: number, op: "pause" | "stop"): Receipt | undefined;
}

function sameRef(a: Definition, b: Definition): boolean {
  return a.connector === b.connector && a.key === b.key && a.digest === b.digest && a.revision === b.revision;
}

export function retireBindingPayloads(db: SqlStorage,binding: string,receipt: Receipt) {
  db.exec("DELETE FROM synthetic_work WHERE json_extract(key,'$[0]')=? AND (json_extract(key,'$[1]')='live' OR json_extract(key,'$[1]') LIKE 'preview:%' OR json_extract(key,'$[1]') LIKE 'fire:%')", binding);
  db.exec("INSERT OR REPLACE INTO synthetic_work VALUES(?,?)", JSON.stringify([binding,"retired"]),JSON.stringify(receipt));
}

// One object's storage owns one synthetic binding, its queue and receipts.
// There are no network, alarm or dispatch capabilities. Restarting the owner reopens the same SQLite records.
export class BindingControls {
  constructor(protected storage: DurableObjectStorage, readonly binding: string, private allowed: BindingOwnerPorts["canControl"]) {}

  protected get<T>(key: string): T | undefined {
    const row = this.storage.sql.exec<{ value: string }>("SELECT value FROM synthetic_work WHERE key=?", JSON.stringify([this.binding, key])).toArray()[0];
    return row && JSON.parse(row.value);
  }

  protected put(key: string, value: unknown) {
    this.storage.sql.exec("INSERT OR REPLACE INTO synthetic_work (key,value) VALUES (?,?)", JSON.stringify([this.binding, key]), JSON.stringify(value));
  }

  control(actor: Authority, binding: string, generation: number, op: "pause" | "stop" | "delete", commit?: (receipt: Receipt) => boolean): Receipt | undefined {
    return this.storage.transactionSync(() => {
      const live = this.get<Live>("live");
      if (!live || !!live.spec.workflowDigest !== !!commit || (op === "delete" && !commit) || binding !== this.binding || actor.place !== live.spec.authority.place ||
          !this.allowed(actor, live.spec.authority)) return;
      const key = JSON.stringify(["control", actor.setter, generation, op]);
      const prior = this.get<Receipt>(key);
      if (prior) return prior;
      if (generation !== live.generation || (live.state === "stopped" && op !== "delete") || (op === "pause" && live.state === "paused")) return;
      const receipt: Receipt = { generation: generation + Number(live.state !== "stopped"), state: op === "pause" ? "paused" : "stopped" };
      if (commit && !commit(receipt)) return;
      if (op === "delete") {
        retireBindingPayloads(this.storage.sql,this.binding,receipt);
      } else this.put("live", { ...live, ...receipt });
      this.put(key, receipt);
      return receipt;
    });
  }

}

export class SyntheticWork extends BindingControls implements WorkHooks {
  constructor(storage: DurableObjectStorage, binding: string, private ports: BindingOwnerPorts) {
    super(storage, binding, (actor, authority) => ports.canControl(actor, authority));
    storage.sql.exec("CREATE TABLE IF NOT EXISTS synthetic_work (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  }

  private bind({ definition, args }: TriggerProposal, authority: Authority): BoundTrigger {
    const trigger = pinnedTrigger(this.ports.catalog, definition);
    if (!accepts(trigger.input, args.input)) throw Error("invalid trigger input");
    const resource = this.ports.resource(definition, args.input, authority);
    if (!resource || !this.ports.stands(authority, resource)) throw Error("unbound resource");
    const bound = { definition, args, resource };
    if (trigger.source === "event") {
      if (args.schedule !== undefined) throw Error("event cannot have a schedule");
      return { ...bound, source: "event", event: trigger.event, channel: trigger.channel };
    }
    if (!args.schedule?.expression.trim() || !args.schedule.timeZone) throw Error("missing schedule");
    new Intl.DateTimeFormat("en", { timeZone: args.schedule.timeZone });
    const input = args.schedule.probeInput;
    const probe = trigger.changeProbe;
    if (input !== undefined && (!probe || !accepts(probe.input, input) || !this.ports.validProbe(definition, input, resource, authority)))
      throw Error("invalid change probe");
    return { ...bound, source: "schedule", cadence: trigger.cadence,
      ...(input !== undefined && probe && { changeProbe: { readTool: probe.readTool, validate: probe.validate, fingerprint: probe.fingerprint } }) };
  }

  async preview(authority: Authority, proposals: TriggerProposal[], expectedGeneration: number | null,
    event?: { destination: ChannelDestination; grantStands: HandoffChecks["grantStands"]; workflow?: { digest: string; expiresAt: number } }) {
    if (event) compileDestination(this.ports.catalog, event.destination);
    if (!this.ports.stands(authority) || !proposals.length) throw Error("ineligible preview");
    if ((this.get<Live>("live")?.generation ?? null) !== expectedGeneration) throw Error("stale generation");
    const triggers = proposals.map(p => this.bind(p, authority));
    if (event && !event.workflow && (triggers.length !== 1 || triggers[0].source !== "event")) throw Error("expected one event trigger");
    const keys = triggers.map(t => JSON.stringify(snapshot([t.definition, t.args])));
    if (new Set(keys).size !== keys.length) throw Error("duplicate trigger binding");
    const spec: Spec = structuredClone({ authority, ...(event && { destination: event.destination }), triggers, expectedGeneration, ...(event?.workflow && { workflowDigest: event.workflow.digest }), expiresAt: event?.workflow?.expiresAt ?? Date.now() + 600_000 });
    if (event) for (const resource of new Set(triggers.map(t => t.resource))) {
      if (!await event.grantStands(spec.authority, resource)) throw Error("grant no longer stands");
    }
    const hash = await digest({ binding: this.binding, spec });
    const ref = crypto.randomUUID();
    if (spec.workflowDigest && this.get("retired")) throw Error("retired workflow");
    this.put("preview:" + ref, { hash, spec });
    return { ref, digest: hash, spec };
  }

  activate(actor: Authority, preview: string, hash: string, confirmation: string, commit?: (receipt: Receipt) => boolean): Receipt | undefined {
    return this.storage.transactionSync(() => {
      const shown = this.get<{ hash: string; spec: Spec }>("preview:" + preview);
      if (!shown || shown.hash !== hash || !confirmation) return;
      const spec = shown.spec;
      if (!!spec.workflowDigest !== !!commit) return;
      if (actor.setter !== spec.authority.setter || actor.place !== spec.authority.place ||
          actor.grant !== spec.authority.grant || !this.ports.stands(spec.authority)) return;
      const key = "activation:" + confirmation;
      const prior = this.get<{ hash: string; receipt: Receipt }>(key);
      if (prior) return prior.hash === hash ? prior.receipt : undefined;
      if (spec.destination) {
        compileDestination(this.ports.catalog, spec.destination);
        for (const trigger of spec.triggers) pinnedTrigger(this.ports.catalog, trigger.definition);
      }
      if (spec.triggers.some(t => !this.ports.stands(spec.authority, t.resource))) return;
      const live = this.get<Live>("live");
      if (spec.expiresAt <= Date.now() || (live?.generation ?? null) !== spec.expectedGeneration ||
          (live && (actor.place !== live.spec.authority.place || !this.ports.canControl(actor, live.spec.authority)))) return;
      const receipt: Receipt = { generation: (spec.expectedGeneration ?? 0) + 1, state: "active" };
      if (commit && !commit(receipt)) return;
      this.put("live", { ...receipt, spec });
      this.put(key, { hash, receipt });
      return receipt;
    });
  }

  enqueue(generation: number, signal: Signal): string | undefined {
    return this.storage.transactionSync(() => {
      const live = this.get<Live>("live");
      if (!live || live.state !== "active" || live.generation !== generation || !this.ports.stands(live.spec.authority)) return;
      const matching = live.spec.triggers.filter((t, index) => this.ports.stands(live.spec.authority, t.resource) && (signal.source === "event"
        ? t.source === "event" && eventMatches({ ...t.definition, resource: t.resource, channel: t.channel, event: t.event }, signal)
        : t.source === "schedule" && index === signal.binding && sameRef(t.definition, signal.definition) && Number.isSafeInteger(signal.intendedAt)));
      if (!matching.length || (signal.source === "event" && !signal.delivery)) return;
      const key = JSON.stringify(signal.source === "event" ? ["event", generation, signal.connector, signal.channel, signal.delivery] :
        ["tick", generation, signal.binding, signal.intendedAt]);
      const resources = [...new Set(matching.map(t => t.resource))];
      if (!this.get("fire:" + key)) this.put("fire:" + key, { generation, resources, claimed: false });
      return key;
    });
  }

  async bindEvent(actor: Authority, preview: string, hash: string, confirmation: string, checks: HandoffChecks, workflow?: { digest: string; commit(receipt: Receipt): boolean }) {
    const shown = this.get<{ hash: string; spec: Spec }>("preview:" + preview);
    if (!shown?.spec.destination || shown.hash !== hash || !confirmation || shown.spec.workflowDigest !== workflow?.digest) return;
    const { authority, triggers } = shown.spec;
    if (actor.setter !== authority.setter || actor.grant !== authority.grant || actor.place !== authority.place) return;
    for (const resource of new Set(triggers.map(t => t.resource))) if (!await checks.grantStands(authority, resource)) return;
    return this.activate(actor, preview, hash, confirmation, workflow?.commit);
  }

  async recheckEvent(generation: number, signal: VerifiedEvent & { delivery: string }, place: string, checks: HandoffChecks) {
    const live = this.get<Live>("live");
    if (!live?.spec.destination || live.spec.authority.place !== place || live.generation !== generation) return "void";
    compileDestination(this.ports.catalog, live.spec.destination);
    for (const trigger of live.spec.triggers) pinnedTrigger(this.ports.catalog, trigger.definition);
    const key = this.enqueue(generation, { ...signal, source: "event" });
    if (!key) return "void";
    if (this.get<{ claimed: boolean }>("fire:" + key)?.claimed) return "already_claimed";

    const { authority, destination } = live.spec;
    const { resource } = signal;
    if (!await checks.grantStands(authority, resource) || !await checks.mayShow(authority, resource, destination) ||
        !await checks.grantStands(authority, resource)) return "void";
    return this.claim(key);
  }

  // Claim and control are synchronous transactions in the same owner. A claim already won keeps its receipt.
  claim(key: string): "claimed" | "already_claimed" | "void" {
    return this.storage.transactionSync(() => {
      const fire = this.get<{ generation: number; resources: string[]; claimed: boolean }>("fire:" + key);
      if (!fire) return "void";
      if (fire.claimed) return "already_claimed";
      const live = this.get<Live>("live");
      if (!live || live.state !== "active" || fire.generation !== live.generation || !this.ports.stands(live.spec.authority) ||
          fire.resources.some(resource => !this.ports.stands(live.spec.authority, resource))) return "void";
      this.put("fire:" + key, { ...fire, claimed: true });
      return "claimed";
    });
  }
}

type HandoffChecks = {
  grantStands(authority: Authority, resource: string): Promise<boolean>;
  mayShow(authority: Authority, resource: string, destination: ChannelDestination): Promise<boolean>;
};

export interface WorkflowBindingPort extends EventBindingPort {
  controlWorkflow(actor: Authority, generation: number, op: "pause" | "stop" | "delete", commit: (receipt: Receipt) => boolean): Promise<Receipt | undefined>;
  prepareWorkflow(authority: Authority, proposals: TriggerProposal[], destination: ChannelDestination, generation: number | null,
    workflow: { digest: string; expiresAt: number }): Promise<{ ref: string; digest: string; triggers: BoundTrigger[] } | undefined>;
  confirmWorkflow(actor: Authority, ref: string, hash: string, event: string, workflowDigest: string,
    commit: (receipt: Receipt) => boolean): Promise<Receipt | undefined>;
}

// Only shadow receipts can leave this port. It never enqueues a live Brain event.
export function shadowEventBindings(storage: DurableObjectStorage, binding: string,
  ports: Omit<BindingOwnerPorts, "validProbe"> & Partial<Pick<BindingOwnerPorts, "validProbe">> & HandoffChecks): WorkflowBindingPort {
  let owner: SyntheticWork;
  async function observe<T>(use: (work: SyntheticWork) => T | Promise<T>) {
    let result: T | undefined;
    await shadow(async () => {
      owner ??= new SyntheticWork(storage, binding, { ...ports, validProbe: ports.validProbe ?? (() => false) });
      result = await use(owner);
    });
    return result;
  }
  return {
    controlWorkflow: (actor, generation, op, commit) => observe(work => work.control(actor, binding, generation, op, commit)),
    prepareWorkflow: (actor, proposals, destination, generation, workflow) => observe(async work => {
      const { ref, digest, spec } = await work.preview(actor, proposals, generation, { destination, grantStands: ports.grantStands, workflow });
      return { ref, digest, triggers: spec.triggers };
    }),
    confirmWorkflow: (actor, ref, hash, event, digest, commit) => observe(work =>
      work.bindEvent(actor, ref, hash, event, ports, { digest, commit })),
    preview: (authority, definition, input, destination, generation) => observe(async work => {
      const { ref, digest } = await work.preview(authority, [{ definition, args: { input } }], generation,
        { destination, grantStands: ports.grantStands });
      return { ref, digest };
    }),
    bind: (actor, preview, digest, confirmation) => observe(work => work.bindEvent(actor, preview, digest, confirmation, ports)),
    recheckBeforeHandoff: (generation, signal, place) => observe(work => work.recheckEvent(generation, signal, place, ports)),
    control: (actor, generation, op) => observe(work => work.control(actor, binding, generation, op)),
  };
}
