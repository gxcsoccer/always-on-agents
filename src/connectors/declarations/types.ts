/** Public v1 connector SDK. The compiler and host implementation are separate from this module. */
export type Key = string;
export type Handler = string; // static adapter binding, checked by slot
export type Text = {
  en: string;
  "zh-CN": string;
};
export type Header = {
  key: Key;
  revision: number;
  label: Text;
};
export type GrantIdentity = "installation" | "personalOAuth" | "localLogin";
export type Identity = GrantIdentity | "anonymous";
export type Place = "direct" | "group" | "resourceThread";
export type Via = "callerCard" | "callerReply" | "providerReply";
export type Policy = "never" | "once" | "always" | "auto" | "steered";
export type Tier = "read" | "lowWrite" | "proposeHighWrite";
export type Schema = {
  type: "string";
  enum?: string[];
  maxLength?: number;
} | {
  type: "integer";
  minimum?: number;
  maximum?: number;
} | {
  type: "boolean";
} | {
  type: "array";
  items: Schema;
  maxItems: number;
} | {
  type: "object";
  properties: Record<Key, Schema>;
  required: Key[];
  additionalProperties: false;
};
export type Need = {
  key: Key;
  label: Text;
  reason: Text;
  events: Key[];
  permissions: Record<Key, "read" | "write">;
  when?: Handler;
};
export type Connection = Header & {
  kind: "connection";
  identities: {
    kind: GrantIdentity;
    location: "provider" | "device";
    auth: Handler;
    revoke: Handler;
    scope: Handler;
  }[];
  anonymousPublicRead?: true;
  requirements: Need[];
  observe: Handler;
  fixLink: Handler;
};
export type Gate = {
  mode: Policy;
  via: Via[];
};
export type Tool = Header & {
  kind: "tool";
  description: Text;
  input: Schema;
  output: Schema;
  connection: Key;
  needs: Key[];
  approval: Gate;
  source: Handler;
  audience: Handler;
} & ({
  tier: "read";
  identities: Identity[];
  execute: Handler;
} | {
  tier: "lowWrite";
  identities: GrantIdentity[];
  execute: Handler;
} | {
  tier: "proposeHighWrite";
  identities: GrantIdentity[];
  freeze: Handler;
  routes: {
    via: Via;
    as: GrantIdentity;
    verify: Handler;
  }[];
  recheck: Handler;
  send: Handler;
  readback: Handler;
});
export type Channel = Header & {
  kind: "channel";
  connection: Key;
  places: Place[];
  verify: Handler;
  dedupe: Handler;
  normalize: Handler;
} & ({ delivery: "none" } | {
  delivery?: never;
  routeReply: Handler;
  standing: Handler;
  deliver: Handler;
});
export type Skill = Header & {
  kind: "skill";
  description: Text;
  files: Text;
  suggestedTools: Key[];
  load: "onDemand";
};
export type Trigger = Header & {
  kind: "trigger";
  connection: Key;
  needs: Key[];
  input: Schema;
  resource: Handler;
} & ({
  source: "event";
  channel: Key;
  event: Key;
  match: Handler;
} | {
  source: "schedule";
  cadence: "once" | "recurring";
  changeProbe?: {
    readTool: Key;
    input: Schema;
    validate: Handler;
    fingerprint: Handler;
  };
});
export type Decl = Connection | Tool | Channel | Skill | Trigger;
export type Bundle = {
  schemaVersion: 1;
  connector: Key;
  declarations: Decl[];
};
export type Ref = string;
export type Json = null | boolean | number | string | Json[] | {
  [key: string]: Json;
};
export type Entry = {
  issuer: Key;
  realm: Ref;
  subject: Ref;
};
export type Ctx = {
  tenant: Ref;
  agent: Ref;
  event: Ref;
  trace: Ref;
  entry: Entry;
  person: Ref | null;
  place: Ref;
  resource: Ref;
  definitionDigest: string;
};
export type Frozen = {
  connector: Key;
  entry: Entry;
  resource: Ref;
  place: Ref;
  basisRevision: Ref;
} & ({
  kind: GrantIdentity;
  account: Ref;
  grant: Ref;
  generation: Ref;
} | {
  kind: "anonymous";
  account?: never;
  grant?: never;
  generation?: never;
});
export type Proof = {
  resource: Ref;
  revision: Ref;
  source: Ref;
  audiences: Ref[];
};
export type CapabilityFacts = {
  events: Key[];
  permissions: Record<Key, "read" | "write">;
};
export type Readiness = {
  state: "ready" | "operator" | "installation_owner" | "syncing" | "unknown";
  required: CapabilityFacts;
  granted: CapabilityFacts | null;
  observedAt: number | null;
  fixLink: string | null;
};
export type Result = {
  outcome: "done" | "reached" | "refused" | "unknown";
  evidence: Ref[];
};
export type Claim = {
  readonly ticket: Ref;
}; // resolved against durable state before sending
export type DeclarationRef = { connector: Key; key: Key; revision: number; digest: string };
export type ChannelDestination = DeclarationRef & { kind: Place };
export type BindingAuthority = { setter: Ref; place: Ref; grant: Ref };
export type BindingReceipt = { generation: number; state: "active" | "paused" | "stopped" };
export type VerifiedEvent = { connector: Key; channel: Key; event: Key; trigger: Key; resource: Ref };
export type EventBindingPort = {
  preview(authority: BindingAuthority, trigger: DeclarationRef, input: Json, destination: ChannelDestination,
    expectedGeneration: number | null): Promise<{ ref: Ref; digest: string } | undefined>;
  bind(actor: BindingAuthority, preview: Ref, digest: string, confirmation: Ref): Promise<BindingReceipt | undefined>;
  recheckBeforeHandoff(generation: number, signal: VerifiedEvent & { delivery: Ref }, place: Ref):
    Promise<"claimed" | "already_claimed" | "void" | undefined>;
  control(actor: BindingAuthority, generation: number, op: "pause" | "stop"): Promise<BindingReceipt | undefined>;
};
export type HostPorts = {
  eventBindings: EventBindingPort;
  provider(operation: Key, input: Json): Promise<{
    data: Json;
    evidence: Ref;
  }>;
  resolve(ctx: Ctx, connection: Key, eligible: Identity[]): Promise<Frozen | null>;
  stands(ctx: Ctx, frozen: Frozen): Promise<boolean>;
  readiness(ctx: Ctx, connection: Key, needs: Key[]): Promise<Readiness>;
  mayDisclose(ctx: Ctx, sources: Proof[], destination: Ref): Promise<boolean>;
  offer(ctx: Ctx, tool: Key, args: Json): Promise<Ref>;
  decide(ctx: Ctx, proposal: Ref, via: Via, evidence: Ref): Promise<Ref>;
  claim(ctx: Ctx, proposal: Ref): Promise<Claim | null>;
  settle(ctx: Ctx, claim: Claim, receipt: Result): Promise<void>;
};
export type AdapterPorts = Pick<HostPorts, "provider">;
