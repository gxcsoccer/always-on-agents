import type { BindingReceipt, BindingAuthority, ChannelDestination, DeclarationRef, Entry, Frozen, Tier } from "../connectors/declarations";
import type { Catalog } from "../connectors/declarations/compile";
import { snapshot } from "../connectors/declarations/content";
import type { BindingOwnerPorts, TriggerProposal } from "./synthetic-work";

export type WorkScope = { kind: "team" | "group" | "repo"; ref: string };
export type WorkflowActor = { tenant: string; entry: Entry; place: string };
export type PlaybookClass = "prReview" | "ciFollowUp" | "issueTriage" | "releaseNotes" | "custom";
export type WorkLimits = {
  dailyTokens: number; windowMs: number; batch: number; queue: number; hops: number; previewMs: number;
  stepsPerTurn: number; repairsPerFailure: number; activeTurns: 1;
};
export function defaultLimits(kind: PlaybookClass): WorkLimits {
  if (!["prReview", "ciFollowUp", "issueTriage", "releaseNotes", "custom"].includes(kind)) throw Error("unknown playbook class");
  const review = kind === "prReview" || kind === "ciFollowUp";
  const custom = kind === "custom";
  return { dailyTokens: review ? 1_000_000 : custom ? 300_000 : 200_000, windowMs: review ? 10_000 : 1_000, batch: 32, queue: 256,
    hops: 3, previewMs: 900_000, stepsPerTurn: 8, repairsPerFailure: 1, activeTurns: 1 };
}
export type SkillPin = { id: string; revision: number; digest: string };
export type Revision = { pin: SkillPin; scope: WorkScope; playbook: PlaybookClass; markdown: string; limits: WorkLimits;
  source: { bundle: DeclarationRef; language: "en" | "zh-CN" } | { fork: SkillPin } | { chat: true; template?: {bundle: DeclarationRef; language: "en" | "zh-CN"} }; author: Entry };
export type WorkPlan = { triggers: TriggerProposal[]; allowedTools: DeclarationRef[]; destination: { channel: ChannelDestination; place: string }; stopWhen: string };
export type WorkSpec = { revision: Revision; plan: WorkPlan; setter: WorkflowActor; grants: Frozen[];
  effects: Tier[]; estimate: { turnsPerDay: number | null; basis: string }; expectedGeneration: number | null; expiresAt: number };

// Only the private host supplies these ports. Proofs come from the connector and delivery owners,
// never from a work proposal, its Markdown, or a caller-supplied role.
export interface WorkflowHost {
  catalog: Catalog;
  bundledClass(pin: DeclarationRef): PlaybookClass | undefined;
  access(actor: WorkflowActor, scope: WorkScope, intent: "read" | "edit" | "quota"): Promise<boolean>;
  evidence(actor: WorkflowActor, revision: Revision, plan: WorkPlan): Promise<{
    grants: Frozen[]; estimate: WorkSpec["estimate"];
  } | undefined>;
  resource: BindingOwnerPorts["resource"];
  validProbe: BindingOwnerPorts["validProbe"];
  // Check current grants and rights for the exact destination, tools and resources of this spec.
  stands(spec: WorkSpec, resource?: string): Promise<boolean>;
  // Optional tri-state standing check so transient upstream outages defer retry instead of falsely revoking.
  standsState?(spec: WorkSpec, resource?: string): Promise<"holds" | "revoked" | "unknown">;
  canControl(actor: WorkflowActor, spec: WorkSpec): Promise<boolean>;
  shown(preview: string, digest: string): Promise<{ message: string; place: string; at: number } | undefined>;
  beforeConfirm?(spec: WorkSpec): Promise<void>;
  changed?(id: string, receipt: BindingReceipt, spec: WorkSpec, reason?: string): void;
  readReply(ref: string, words: string): Promise<"allow" | "deny" | undefined>;
  currentControl?(): boolean;
  currentReply?(event: string): boolean;
  reply(event: string): Promise<{ actor: WorkflowActor; parent: string; text: string; at: number } | undefined>;
}
export const sameValue = (a: unknown, b: unknown) => JSON.stringify(snapshot(a)) === JSON.stringify(snapshot(b));
export function bindingAuthority(spec: WorkSpec): BindingAuthority {
  return { setter: JSON.stringify(snapshot(spec.setter.entry)), place: spec.setter.place, grant: JSON.stringify(snapshot(spec.grants)) };
}
export function bundleText(catalog: Catalog, pin: DeclarationRef, language: "en" | "zh-CN") {
  const manifest = catalog.bundles.find(b => b.digest === pin.digest && b.bundle.connector === pin.connector);
  const skill = manifest?.bundle.declarations.find(d => d.kind === "skill" && d.key === pin.key && d.revision === pin.revision);
  if (!manifest || skill?.kind !== "skill" || !Object.hasOwn(skill.files, language)) throw Error("unknown pinned skill");
  return manifest.files[skill.files[language]];
}
export function toolEffects(catalog: Catalog, tools: DeclarationRef[]) {
  const seen = new Set<string>();
  return tools.map(pin => {
    const bundle = catalog.bundles.find(b => b.digest === pin.digest && b.bundle.connector === pin.connector);
    const tool = bundle?.bundle.declarations.find(d => d.kind === "tool" && d.key === pin.key && d.revision === pin.revision);
    const key = JSON.stringify([pin.connector, pin.key]);
    if (tool?.kind !== "tool" || seen.has(key)) throw Error("unknown or duplicate pinned tool");
    seen.add(key);
    return tool.tier;
  });
}
