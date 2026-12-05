import type { AdapterPorts, Binding, Bundle, Schema, Text } from "../../../../src/connectors/declarations";

const label: Text = { en: "Sample", "zh-CN": "示例" };
const input: Schema = { type: "object", properties: { item: { type: "integer", minimum: 1 } },
  required: ["item"], additionalProperties: false };
export const bundle: Bundle = { connector: "sample", schemaVersion: 1, declarations: [
  { kind: "connection", key: "access", revision: 1, label, identities: [], anonymousPublicRead: true,
    requirements: [{ key: "visible", label, reason: label, events: [], permissions: {} },
      { key: "receive", label, reason: label, events: ["changed"], permissions: {} }],
    observe: "observed", fixLink: "repair" },
  { kind: "tool", key: "item.read", revision: 1, label, description: label,
    connection: "access", tier: "read", needs: ["visible"], identities: ["anonymous"],
    input, output: { type: "string" }, approval: { mode: "never", via: [] },
    source: "evidence", audience: "visibleTo", execute: "read" },
  { kind: "skill", key: "explain", revision: 1, label, description: label, load: "onDemand",
    suggestedTools: ["item.read"], files: { en: "skills/read.md", "zh-CN": "skills/read.zh.md" } },
  { kind: "channel", key: "updates", revision: 1, label, connection: "access", places: ["resourceThread"],
    verify: "verifyEvent", dedupe: "key", normalize: "events", routeReply: "destination", standing: "standing", deliver: "deliver" },
  { kind: "trigger", key: "item.changed", revision: 1, label, connection: "access", needs: ["receive"],
    input, source: "event", resource: "item", channel: "updates", event: "changed", match: "matches" },
  { kind: "trigger", key: "item.check", revision: 1, label, connection: "access", needs: ["visible"],
    input, source: "schedule", cadence: "recurring", resource: "item",
    changeProbe: { readTool: "item.read", input, validate: "projection", fingerprint: "fingerprint" } },
] };

export const bindings = [
  { name: "observed", slot: "observe", run: async () => ({ permissions: {}, events: [] }) },
  { name: "repair", slot: "fixLink", run: async () => null },
  { name: "evidence", slot: "source", run: async (_ports, ctx, _account, evidence) =>
      ({ resource: ctx.resource, revision: ctx.definitionDigest, source: evidence, audiences: [ctx.place] }) },
  { name: "visibleTo", slot: "audience", run: async (_ports, _ctx, sources, destination) =>
      sources.every(source => source.audiences.includes(destination)) },
  { name: "read", slot: "read.execute", run: async (ports, _ctx, _account, args) => (await ports.provider("item.read", args)).data },
  { name: "verifyEvent", slot: "channel.verify", run: async (_ports, event) => event },
  { name: "key", slot: "dedupe", run: async (_ports, event) => JSON.stringify(event) },
  { name: "events", slot: "normalize", run: async (_ports, event) => [event] },
  { name: "destination", slot: "routeReply", run: async (_ports, _event, place) => place },
  { name: "standing", slot: "standing", run: async () => false },
  { name: "deliver", slot: "deliver", run: async () => ({ outcome: "refused", evidence: [] }) },
  { name: "item", slot: "resource", run: async (_ports, ctx) => ctx.resource },
  { name: "matches", slot: "match", run: async () => false },
  { name: "projection", slot: "validate", run: async () => true },
  { name: "fingerprint", slot: "fingerprint", run: async () => undefined },
] satisfies Binding[];

export const files = { "skills/read.md": "Read the selected item.", "skills/read.zh.md": "读取所选条目。" };

type Assert<T extends true> = T;
type OnlyProviderExit = Assert<keyof AdapterPorts extends "provider" ? true : false>;
