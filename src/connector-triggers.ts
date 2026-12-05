import type { Json, Schema, Trigger } from "./connectors/declarations";
import type { Immutable } from "./connectors/declarations/content";

export type TriggerDefinition = Immutable<Trigger>;
export type Definition = { connector: string; key: string; revision: number; digest: string };
export type TriggerArgs = { input: Json; schedule?: { expression: string; timeZone: string; probeInput?: Json } };
export type BoundTrigger = {
  definition: Definition;
  resource: string;
  args: TriggerArgs;
} & ({ source: "event"; channel: string; event: string } |
  { source: "schedule"; cadence: "once" | "recurring"; changeProbe?: { readTool: string; validate: string; fingerprint: string } });

export type VerifiedEvent = { connector: string; channel: string; event: string; trigger: string; resource: string };
type EventBinding = { connector: string; key: string; resource: string; channel: string; event: string };
export function eventMatches(binding: EventBinding, event: VerifiedEvent): boolean {
  return binding.connector === event.connector && binding.key === event.trigger &&
    binding.channel === event.channel && binding.event === event.event &&
    binding.resource.length > 0 && binding.resource === event.resource;
}

// Schema describes connector input, including the projection; the provider's validator additionally checks what it can read.
export function accepts(schema: Immutable<Schema>, value: Json): boolean {
  switch (schema.type) {
    case "string": return typeof value === "string" && (schema.maxLength === undefined || value.length <= schema.maxLength) &&
      (!schema.enum || schema.enum.includes(value));
    case "integer": return typeof value === "number" && Number.isSafeInteger(value) &&
      value >= (schema.minimum ?? -Infinity) && value <= (schema.maximum ?? Infinity);
    case "boolean": return typeof value === "boolean";
    case "array": return Array.isArray(value) && value.length <= schema.maxItems && value.every(item => accepts(schema.items, item));
    case "object": return value !== null && typeof value === "object" && !Array.isArray(value) &&
      schema.required.every(key => Object.hasOwn(value, key)) &&
      Object.entries(value).every(([key, item]) => Object.hasOwn(schema.properties, key) && accepts(schema.properties[key], item));
  }
}

export type ProbeObservation = { previous: string | null; current?: string; sameBasis: boolean; skips: number; active: boolean };
export function probeTurn(trigger: TriggerDefinition, observation: ProbeObservation): "skip" | "ordinary" {
  const comparable = trigger.source === "schedule" && trigger.cadence === "recurring" && trigger.changeProbe &&
    observation.active && observation.sameBasis && observation.current !== undefined && observation.current.length > 0;
  return comparable && observation.current === observation.previous && observation.skips < 6 ? "skip" : "ordinary";
}

// The last recurring tick supersedes one still pending. A task that ended consumes no new inbox entry.
export function tickDue(cadence: "once" | "recurring", ended: boolean, pending: boolean, final: boolean): boolean {
  return !ended && (cadence === "once" || final || !pending);
}

// A trigger cannot use the allowance reserved for interpreting a verified human control.
export function turnBudget(ordinaryOpen: boolean, verifiedControl: boolean, controlAvailable: boolean): "ordinary" | "control" | "defer" {
  if (ordinaryOpen) return "ordinary";
  return verifiedControl && controlAvailable ? "control" : "defer";
}

// Run the whole projection inside the guard, including lookup/decoding. Diagnostics cannot affect the owning transaction.
export function compareTrigger(site: "timer" | "probe" | "watch" | "budget", live: string | boolean,
  project: () => string | boolean, log: (event: string, fields: { site: string }) => void): void {
  let failure: string;
  try {
    if (project() === live) return;
    failure = "trigger_shadow_mismatch";
  } catch {
    failure = "trigger_shadow_error";
  }
  try { log(failure, { site }); } catch { /* diagnostic sink unavailable */ }
}
