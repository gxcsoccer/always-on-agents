import type { AdapterPorts, CapabilityFacts, Ctx, Frozen, Handler, Json, Proof, Ref, Result, Via } from "./types";

// These are slot payloads. The host wrapper owns ingress verification, secrets and the final decision.
type Slots = {
  auth: [[ctx: Ctx], Ref | "pending" | "refused"];
  revoke: [[ctx: Ctx, account: Frozen], Result];
  scope: [[ctx: Ctx, account: Frozen], Json];
  observe: [[ctx: Ctx, resource: Ref], CapabilityFacts | null];
  fixLink: [[ctx: Ctx, gap: Ref], string | null];
  when: [[ctx: Ctx, resource: Ref], boolean];
  source: [[ctx: Ctx, account: Frozen, evidence: Ref], Proof];
  audience: [[ctx: Ctx, sources: Proof[], destination: Ref], boolean];
  "read.execute": [[ctx: Ctx, account: Frozen, input: Json, call: Ref], Json];
  "lowWrite.execute": [[ctx: Ctx, account: Frozen, input: Json, call: Ref], Result];
  freeze: [[ctx: Ctx, input: Json, candidates: Frozen[]], Json];
  "route.verify": [[ctx: Ctx, proposal: Json, decision: Ref], Via | null];
  recheck: [[ctx: Ctx, proposal: Json, account: Frozen], boolean];
  send: [[proposal: Json], Result | { outcome: "not_sent"; evidence: Ref[] }];
  readback: [[proposal: Json, evidence: Ref[]], Result];
  "channel.verify": [[verifiedPayload: Json, source: Ref], Json | null];
  dedupe: [[delivery: Json], string];
  normalize: [[delivery: Json], Json[]];
  routeReply: [[delivery: Json, place: Ref], Ref | null];
  standing: [[ctx: Ctx, destination: Ref, sources: Proof[]], boolean];
  deliver: [[ctx: Ctx, destination: Ref, payload: Json, call: Ref], Result];
  resource: [[ctx: Ctx, input: Json], Ref];
  match: [[event: Json, resource: Ref, revision: number], boolean];
  validate: [[input: Json, readTool: Ref], boolean];
  fingerprint: [[input: Json], string | undefined];
};
export type Slot = keyof Slots;
export type Binding = {
  [S in Slot]: { name: Handler; slot: S; run: (ports: AdapterPorts, ...args: Slots[S][0]) => Promise<Slots[S][1]> }
}[Slot];
