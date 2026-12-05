import type { Binding, Bundle, ChannelDestination, Decl, Schema, Slot } from "./index";
import { digest, freeze, snapshot, type Immutable } from "./content";
import { validateBundle } from "./validate";

/** The build supplies the SHA-256 of the reviewed executable artifact. Functions are never stringified. */
export type Registration = {
  bundle: Bundle;
  adapterDigest: string;
  bindings: readonly Binding[];
  files: Readonly<Record<string, string>>;
};
type ManifestEntry = {
  bundle: Bundle;
  adapterDigest: string;
  bindings: { name: string; slot: Slot }[];
  files: Record<string, string>;
};
export type Catalog = Immutable<{ digest: string; bundles: (ManifestEntry & { digest: string })[] }>;

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
// These arrays describe membership, not preference. Approval routes are alternatives
// identified by (via, as); the host checks the decision, never the position in this list.
// Canonicalize only the validated snapshot; input property names may themselves be "enum" or "needs".
function canonicalSchema(schema: Schema): void {
  if (schema.type === "string") schema.enum?.sort(compare);
  if (schema.type === "array") canonicalSchema(schema.items);
  if (schema.type === "object") {
    schema.required.sort(compare);
    Object.values(schema.properties).forEach(canonicalSchema);
  }
}
function canonicalDeclaration(d: Decl): void {
  if ("input" in d) canonicalSchema(d.input);
  if ("needs" in d) d.needs.sort(compare);
  switch (d.kind) {
    case "connection":
      d.identities.sort((a, b) => compare(a.kind, b.kind));
      d.requirements.sort((a, b) => compare(a.key, b.key));
      for (const need of d.requirements) need.events.sort(compare);
      break;
    case "tool":
      canonicalSchema(d.output);
      d.identities.sort(compare);
      d.approval.via.sort(compare);
      if (d.tier === "proposeHighWrite") d.routes.sort((a, b) => compare(a.via,b.via) || compare(a.as,b.as));
      break;
    case "channel": d.places.sort(compare); break;
    case "skill": d.suggestedTools.sort(compare); break;
    case "trigger":
      if (d.source === "schedule" && d.changeProbe) canonicalSchema(d.changeProbe.input);
      break;
  }
}
function unique<T>(items: readonly T[], key: (item: T) => string, label: string): Map<string, T> {
  const result = new Map<string, T>();
  for (const item of items) {
    const name = key(item);
    if (result.has(name)) throw new Error("duplicate " + label + ": " + name);
    result.set(name, item);
  }
  return result;
}
function filePath(path: string): void {
  if (/[\\:%?#\u0000-\u001f]/u.test(path) || path.split("/").some(part => !part || part === "." || part === ".."))
    throw new Error("invalid bundle file path: " + path);
}

function checkedEntry(registration: Registration): ManifestEntry {
  const { adapterDigest, bindings } = registration;
  for (const key of Object.keys(registration)) {
    if (!["bundle", "adapterDigest", "files", "bindings"].includes(key)) throw new Error("unknown registration field: " + key);
  }
  if (typeof adapterDigest !== "string" || !/^[0-9a-f]{64}$/.test(adapterDigest)) throw new Error("invalid adapter digest");
  const bundle: unknown = snapshot(registration.bundle);
  validateBundle(bundle);
  const files = snapshot(registration.files);
  if (!files || typeof files !== "object" || Array.isArray(files)) throw new Error("invalid bundle files");
  for (const [path, contents] of Object.entries(files)) {
    filePath(path);
    if (typeof contents !== "string") throw new Error("expected text file: " + path);
  }
  const handlers = unique(bindings, binding => binding.name, "handler");
  for (const binding of bindings) {
    if (Object.keys(binding).some(k => !["name", "slot", "run"].includes(k)))
      throw new Error("unknown binding field: " + binding.name);
  }
  const used = new Set<string>();
  const usedFiles = new Set<string>();
  function bind(name: string, slot: Slot): void {
    const found = handlers.get(name);
    if (!found || found.slot !== slot || typeof found.run !== "function")
      throw new Error("expected " + slot + " handler: " + name);
    used.add(name);
  }

  // Unqualified references name one active revision in this bundle. Older catalogues remain addressable by digest.
  const keyOf = (d: Decl) => JSON.stringify([d.kind, d.key]);
  const declarations = unique(bundle.declarations, keyOf, "declaration");
  function ref<K extends Decl["kind"]>(kind: K, key: string): Extract<Decl, { kind: K }> {
    const item = declarations.get(JSON.stringify([kind, key]));
    if (!item) throw new Error("unresolved " + kind + " reference: " + key);
    return item as Extract<Decl, { kind: K }>;
  }

  for (const d of bundle.declarations) {
    if ("connection" in d) {
      const connection = ref("connection", d.connection);
      if ("needs" in d) {
        for (const need of d.needs) {
          if (!connection.requirements.some(r => r.key === need)) throw new Error("unknown requirement: " + need);
        }
      }
      if (d.kind === "tool") {
        if (!d.identities.length) throw new Error("no eligible identity: " + d.key);
        for (const identity of d.identities) {
          if (identity === "anonymous" ? !connection.anonymousPublicRead : !connection.identities.some(i => i.kind === identity))
            throw new Error("unregistered identity: " + identity);
        }
      }
    }
    canonicalDeclaration(d);
    switch (d.kind) {
      case "connection":
        unique(d.identities, i => i.kind, "identity");
        unique(d.requirements, r => r.key, "requirement");
        for (const i of d.identities) {
          if (i.location !== (i.kind === "localLogin" ? "device" : "provider"))
            throw new Error("identity location mismatch: " + i.kind);
          bind(i.auth, "auth");
          bind(i.revoke, "revoke");
          bind(i.scope, "scope");
        }
        for (const requirement of d.requirements) if (requirement.when) bind(requirement.when, "when");
        bind(d.observe, "observe");
        bind(d.fixLink, "fixLink");
        break;
      case "tool":
        bind(d.source, "source");
        bind(d.audience, "audience");
        if (d.tier !== "proposeHighWrite") {
          bind(d.execute, d.tier === "read" ? "read.execute" : "lowWrite.execute");
          break;
        }
        if (!d.routes.length) throw new Error("proposal has no eligible approval route: " + d.key);
        unique(d.routes, r => JSON.stringify([r.via, r.as]), "approval route");
        for (const route of d.routes) {
          if (!d.approval.via.includes(route.via) || !d.identities.includes(route.as))
            throw new Error("ineligible proposal route: " + d.key);
          bind(route.verify, "route.verify");
        }
        bind(d.freeze, "freeze");
        bind(d.recheck, "recheck");
        bind(d.send, "send");
        bind(d.readback, "readback");
        break;
      case "channel":
        if (!d.places.length) throw new Error("channel has no places: " + d.key);
        bind(d.verify, "channel.verify");
        for (const slot of ["dedupe", "normalize"] as const) bind(d[slot], slot);
        if (d.delivery !== "none") {
          for (const slot of ["routeReply", "standing", "deliver"] as const) bind(d[slot], slot);
        }
        break;
      case "skill":
        for (const path of Object.values(d.files)) {
          filePath(path);
          if (!path.endsWith(".md") || !Object.hasOwn(files, path)) throw new Error("missing bundle Markdown: " + path);
          usedFiles.add(path);
        }
        for (const tool of d.suggestedTools) ref("tool", tool);
        break;
      case "trigger":
        bind(d.resource, "resource");
        if (d.source === "event") {
          if (ref("channel", d.channel).connection !== d.connection) throw new Error("event channel connection mismatch");
          const requirements = ref("connection", d.connection).requirements;
          if (!requirements.some(r => d.needs.includes(r.key) && r.events.includes(d.event)))
            throw new Error("trigger event missing from its requirements: " + d.event);
          bind(d.match, "match");
        } else if (d.changeProbe) {
          const reader = ref("tool", d.changeProbe.readTool);
          if (reader.tier !== "read" || reader.connection !== d.connection) throw new Error("expected a read tool on the same connection");
          bind(d.changeProbe.validate, "validate");
          bind(d.changeProbe.fingerprint, "fingerprint");
        }
        break;
    }
  }
  for (const path of Object.keys(files)) {
    if (!usedFiles.has(path)) throw new Error("unreferenced bundle file: " + path);
  }
  for (const name of handlers.keys()) {
    if (!used.has(name)) throw new Error("unreferenced handler: " + name);
  }
  bundle.declarations.sort((a, b) => compare(keyOf(a), keyOf(b)));
  return { bundle, adapterDigest, files: files as Record<string, string>,
    bindings: Array.from(handlers.values(), ({ name, slot }) => ({ name, slot })).sort((a,b) => compare(a.name,b.name)) };
}

/** Work destinations are chosen at binding time. An event's source channel has no implied delivery rights. */
export function compileDestination(catalog: Catalog, ref: ChannelDestination) {
  const bundle = catalog.bundles.find(b => b.bundle.connector === ref.connector && b.digest === ref.digest);
  const channel = bundle?.bundle.declarations.find(d => d.kind === "channel" && d.key === ref.key && d.revision === ref.revision);
  if (channel?.kind !== "channel") throw Error("unknown pinned destination channel");
  if (channel.delivery === "none") throw Error("receive-only destination channel");
  if (!channel.places.includes(ref.kind)) throw Error("unsupported destination place");
  return channel;
}

/** Pure registration. Compilation does not invoke handlers, resolve credentials or change dispatch. */
export async function compileCatalog(registrations: readonly Registration[]): Promise<Catalog> {
  const entries = registrations.map(checkedEntry);
  unique(entries, e => e.bundle.connector, "connector");
  entries.sort((a,b) => compare(a.bundle.connector,b.bundle.connector));
  const bundles = await Promise.all(entries.map(async e => ({ ...e, digest: await digest(e) })));
  return freeze({ digest: await digest(bundles.map(b => b.digest)), bundles });
}
