import { describe, expect, it } from "vitest";
import { declarationBundles } from "../src/agent.config";
import { compileCatalog, compileDestination, type Registration } from "../src/connectors/declarations/compile";
import type { Binding, Channel, Connection, Schema, Skill, Tool, Trigger } from "../src/connectors/declarations";
import { bundle, bindings, files } from "./fixtures/connector-adapters/sample/adapter";

function fixture(connector = "sample") {
  const data = structuredClone(bundle);
  data.connector = connector;
  const registration: Registration = { bundle: data, bindings: [...bindings], files: { ...files }, adapterDigest: "a".repeat(64) };
  return {
    registration, data,
    connection: data.declarations.find((d): d is Connection => d.kind === "connection")!,
    read: data.declarations.find((d): d is Extract<Tool,{tier:"read"}> => d.kind === "tool" && d.tier === "read")!,
    skill: data.declarations.find((d): d is Skill => d.kind === "skill")!,
    channel: data.declarations.find((d): d is Channel => d.kind === "channel")!,
    event: data.declarations.find((d): d is Extract<Trigger,{source:"event"}> => d.kind === "trigger" && d.source === "event")!,
    timer: data.declarations.find((d): d is Extract<Trigger,{source:"schedule"}> => d.kind === "trigger" && d.source === "schedule")!,
  };
}
type Fixture = ReturnType<typeof fixture>;

describe("v1 connector declaration catalogue", () => {
  it("compiles all five declaration kinds without running handlers", async () => {
    const { registration } = fixture();
    registration.bindings = registration.bindings.map(b => ({ ...b, run: async () => { throw Error("ran at compile time"); } }));
    const catalog = await compileCatalog([registration]);
    expect(catalog.bundles[0].bundle.declarations).toHaveLength(6);
    expect(new Set(catalog.bundles[0].bundle.declarations.map(d => d.kind)).size).toBe(5);
    expect(catalog.digest).toMatch(/^[a-f0-9]{64}$/);
    const deployment = await compileCatalog(declarationBundles);
    expect(deployment.bundles.some(b => b.bundle.connector === registration.bundle.connector)).toBe(false);
  });

  it("compiles passive ingress and rejects its use as a destination before binding", async () => {
    const catalog = await compileCatalog(declarationBundles);
    const reference = (connector: string, key: string) => ({ connector, key, revision: 1, kind: "resourceThread" as const,
      digest: catalog.bundles.find(b => b.bundle.connector === connector)!.digest });
    const input = reference("gitlab", "projectEvents");
    expect(() => compileDestination(catalog, input)).toThrow(/receive-only/);
    const output = reference("github", "repository");
    expect(compileDestination(catalog, output)).toHaveProperty("deliver");
    expect(() => compileDestination(catalog, { ...output, kind: "direct" })).toThrow(/place/);
    expect(() => compileDestination(catalog, { ...output, digest: input.digest })).toThrow(/unknown pinned/);
    expect(() => compileDestination(catalog, { ...output, revision: 2 })).toThrow(/unknown pinned/);
  });

  it.each(["routeReply", "standing", "deliver"] as const)("validates %s against the channel direction", async field => {
    const f = fixture();
    const channel = f.channel as Extract<Channel, { deliver: string }>;
    const { routeReply, standing, deliver } = channel;
    Reflect.deleteProperty(channel, field);
    await expect(compileCatalog([f.registration])).rejects.toThrow(/missing field/);
    for (const key of ["routeReply", "standing", "deliver"]) Reflect.deleteProperty(channel, key);
    Object.assign(channel, { delivery: "none", [field]: { routeReply, standing, deliver }[field] });
    await expect(compileCatalog([f.registration])).rejects.toThrow(/unknown field/);
  });

  it("produces the same digest independently of registration, declaration, binding and property order", async () => {
    const a = fixture("one"), b = fixture("two");
    const first = await compileCatalog([a.registration, b.registration]);
    a.data.declarations.reverse();
    a.registration.bindings = [...bindings].reverse();
    a.registration.files = Object.fromEntries(Object.entries(files).reverse());
    b.read.label = { "zh-CN": b.read.label["zh-CN"], en: b.read.label.en };
    expect(await compileCatalog([b.registration, a.registration])).toEqual(first);
    expect(first.bundles.map(b => b.bundle.connector)).toEqual(["one", "two"]);
  });

  it("pins the empty catalogue to the SHA-256 of the canonical empty array", async () => {
    expect((await compileCatalog([])).digest).toBe("4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945");
  });

  it("canonicalizes capability and schema sets, including arrays inside a probe schema", async () => {
    const f = fixture();
    const need = f.connection.requirements[1];
    need.events.push("opened");
    need.permissions = { issues: "write", metadata: "read" };
    f.read.needs.push(need.key);
    f.event.needs.push("visible");
    f.channel.places.push("group");
    const another = { ...f.read, key: "item.inspect" };
    f.data.declarations.push(another);
    f.skill.suggestedTools.push(another.key);
    const set: Schema = { type: "string", enum: ["closed", "open"] };
    const nested: Schema = { type: "object", properties: { needs: set, enum: { type: "boolean" } },
      required: ["needs", "enum"], additionalProperties: false };
    f.timer.changeProbe!.input = { type: "array", maxItems: 3, items: nested };
    const before = await compileCatalog([f.registration]);
    f.connection.requirements.reverse();
    need.events.reverse();
    need.permissions = { metadata: "read", issues: "write" };
    f.read.needs.reverse();
    f.event.needs.reverse();
    f.channel.places.reverse();
    f.skill.suggestedTools.reverse();
    nested.required.reverse();
    set.enum!.reverse();
    expect(await compileCatalog([f.registration])).toEqual(before);
    need.permissions.issues = "read";
    expect((await compileCatalog([f.registration])).digest).not.toBe(before.digest);
  });

  it.each(["admin", "agents", "worker", "timer", "system", "Upper", "with_underscore", "a".repeat(33)])(
    "rejects an invalid live connector name %s", async name => {
      await expect(compileCatalog([fixture(name).registration])).rejects.toThrow(/connector name/);
    });

  it.each(["Upper", "has space", "a/b", "a".repeat(65), "授权"])("rejects invalid declaration key %s", async key => {
    const f = fixture();
    f.channel.key = key;
    await expect(compileCatalog([f.registration])).rejects.toThrow(/declaration key/);
  });

  it("pins the declaration, skill text, binding names and executable digest", async () => {
    const f = fixture();
    const original = await compileCatalog([f.registration]);
    const versions = [original.digest];
    f.read.revision++;
    versions.push((await compileCatalog([f.registration])).digest);
    f.registration.files = { ...files, "skills/read.md": "Changed text" };
    versions.push((await compileCatalog([f.registration])).digest);
    f.registration.bindings = bindings.map(b => b.name === "read" ? { ...b, name: "newRead" } : b);
    f.read.execute = "newRead";
    versions.push((await compileCatalog([f.registration])).digest);
    f.registration.adapterDigest = "b".repeat(64);
    versions.push((await compileCatalog([f.registration])).digest);
    expect(new Set(versions).size).toBe(5);
  });

  it("freezes a detached snapshot even if the input changes while hashing", async () => {
    const f = fixture();
    const compiling = compileCatalog([f.registration]);
    f.data.declarations.length = 0;
    const catalog = await compiling;
    const entry = catalog.bundles[0];
    expect(entry.bundle.declarations).toHaveLength(6);
    expect(Object.isFrozen(entry.files)).toBe(true);
    expect(Object.isFrozen(entry.bundle.declarations[0].label)).toBe(true);
    expect(Object.isFrozen(catalog.bundles)).toBe(true);
    expect(JSON.stringify(catalog)).not.toContain('"run"');
  });

  const invalid: [string, (f: Fixture) => void, RegExp][] = [
    ["unknown version", f => Object.assign(f.data, { schemaVersion: 2 }), /unsupported/],
    ["unknown bundle field", f => Object.assign(f.data, { extra: true }), /unknown field/],
    ["unknown nested field", f => Object.assign(f.read.approval, { automatic: true }), /unknown field/],
    ["duplicate key", f => f.data.declarations.push(f.read), /duplicate declaration/],
    ["duplicate requirement", f => f.connection.requirements.push(f.connection.requirements[0]), /duplicate requirement/],
    ["duplicate handler", f => { f.registration.bindings = [...bindings, bindings[0]]; }, /duplicate handler/],
    ["missing handler", f => { f.read.execute = "missing"; }, /expected read.execute/],
    ["wrong handler slot", f => { f.read.execute = f.channel.verify; }, /expected read.execute/],
    ["non-callable handler", f => { f.registration.bindings = bindings.map(b => b.name === "read" ? { ...b, run: null } as unknown as Binding : b); }, /expected read.execute/],
    ["wrong-kind reference", f => { f.skill.suggestedTools = [f.connection.key]; }, /unresolved tool/],
    ["missing connection", f => { f.channel.connection = "missing"; }, /unresolved connection/],
    ["undeclared need", f => { f.timer.needs = ["unavailable"]; }, /unknown requirement/],
    ["probe on a skill", f => { f.timer.changeProbe!.readTool = f.skill.key; }, /unresolved tool/],
    ["no anonymous capability", f => { delete f.connection.anonymousPublicRead; }, /unregistered identity/],
    ["write with anonymous identity", f => Object.assign(f.read, { tier: "lowWrite" }), /unsupported/],
    ["unknown declaration kind", f => Object.assign(f.channel, { kind: "unrecognised" }), /unsupported/],
    ["unbounded or unknown schema", f => Object.assign(f.read.input, { additionalProperties: true }), /unsupported/],
    ["unknown required schema property", f => Object.assign(f.read.input, { required: ["absent"] }), /undeclared required/],
    ["negative array bound", f => { f.read.output = { type: "array", items: { type: "boolean" }, maxItems: -1 }; }, /minimum/],
    ["reversed numeric bounds", f => { f.read.output = { type: "integer", minimum: 10, maximum: 1 }; }, /bounds/],
    ["missing maxItems", f => Object.assign(f.read, { output: { type: "array", items: { type:"boolean" } } }), /missing field/],
    ["missing package file", f => { f.skill.files.en = "missing.md"; }, /missing bundle Markdown/],
    ["unused package file", f => { f.registration.files = { ...files, "extra.md": "Unused" }; }, /unreferenced bundle file/],
    ["unused handler", f => { f.registration.bindings = [...bindings, { name: "unused", slot: "when", run: async () => false }]; }, /unreferenced handler/],
    ["unknown registration field", f => Object.assign(f.registration, { extra: true }), /unknown registration field/],
    ["unknown binding field", f => { f.registration.bindings = [{ ...bindings[0], ...{ extra: true } }, ...bindings.slice(1)]; }, /unknown binding field/],
    ["wrong identity location", f => { f.connection.identities.push({ kind: "installation", location: "device", auth: "auth", scope: "scope", revoke: "revoke" }); }, /identity location/],
    ["no eligible identity", f => { f.read.identities.length = 0; }, /no eligible identity/],
    ["no channel places", f => { f.channel.places.length = 0; }, /no places/],
    ["event belongs to a different connection", f => {
      f.data.declarations.push({ ...f.connection, key: "other" });
      f.channel.connection = "other";
    }, /channel connection mismatch/],
    ["event absent from selected requirements", f => { f.event.needs = ["visible"]; }, /event missing/],
    ["event without requirements", f => { f.event.needs = []; }, /event missing/],
    ["invalid executable digest", f => { f.registration.adapterDigest = "latest"; }, /adapter digest/],
  ];
  it.each(invalid)("rejects %s", async (_name, change, reason) => {
    const f = fixture();
    change(f);
    await expect(compileCatalog([f.registration])).rejects.toThrow(reason);
  });

  it.each(["../outside.md", "/outside.md", "a/../b.md", "C:\\outside.md", "a%2f..%2fb.md", "https://example.invalid/a.md"])(
    "rejects a file outside the package: %s", async path => {
      const f = fixture();
      f.skill.files.en = path;
      f.registration.files = { ...files, [path]: "external" };
      await expect(compileCatalog([f.registration])).rejects.toThrow(/file path/);
    });

  it.each(["caller", "access_token", "grantId", "destinationOverride", "approval", "installation_id", "api_key", "bearer", "secret", "Password"])(
    "rejects nested host-owned input %s but permits it in outputs", async key => {
      const f = fixture();
      const nested: Schema = { type: "array", maxItems: 2, items: { type: "object", additionalProperties: false,
        required: [], properties: { [key]: { type: "string" } } } };
      f.read.output = nested;
      await compileCatalog([f.registration]);
      f.timer.changeProbe!.input = nested;
      await expect(compileCatalog([f.registration])).rejects.toThrow(/host-owned input/);
    });

  it.each(["cаller", "api-key", "_private", "1st", "two words", "字段"])(
    "rejects non-ASCII or non-identifier input property %s", async key => {
      const f = fixture();
      const schema: Schema = { type: "object", properties: { [key]: { type: "string" } }, required: [], additionalProperties: false };
      f.read.output = schema;
      await compileCatalog([f.registration]);
      f.read.input = schema;
      await expect(compileCatalog([f.registration])).rejects.toThrow(/invalid input property/);
    });

  it("checks credentialled write slots and approval routes independently from read handlers", async () => {
    const f = fixture();
    f.connection.identities.push({ kind: "installation", location: "provider", auth: "auth", revoke: "revoke", scope: "scope" });
    const { execute: _execute, ...common } = f.read;
    const write: Extract<Tool, {tier:"proposeHighWrite"}> = { ...common, key: "item.propose", tier: "proposeHighWrite",
      identities: ["installation"], approval: { mode: "always", via: ["providerReply"] },
      routes: [{ via: "providerReply", as: "installation", verify: "writer" }],
      freeze: "freeze", recheck: "recheck", send: "send", readback: "readback" };
    f.data.declarations.push(write, { ...f.read, key: "item.comment", tier: "lowWrite", identities: ["installation"], execute: "comment" });
    const refused = async () => ({ outcome: "refused" as const, evidence: [] });
    f.registration.bindings = [...bindings,
      { name: "auth", slot: "auth", run: async () => "refused" }, { name: "scope", slot: "scope", run: async () => null },
      { name: "revoke", slot: "revoke", run: refused }, { name: "freeze", slot: "freeze", run: async () => null },
      { name: "writer", slot: "route.verify", run: async () => null }, { name: "recheck", slot: "recheck", run: async () => false },
      { name: "send", slot: "send", run: refused }, { name: "readback", slot: "readback", run: refused },
      { name: "comment", slot: "lowWrite.execute", run: refused },
    ];
    await compileCatalog([f.registration]);
    const installation = f.connection.identities[0];
    f.connection.identities.push({ ...installation, kind: "personalOAuth" });
    write.identities.push("personalOAuth");
    write.approval.via.push("callerCard");
    write.routes.push({ via: "callerCard", as: "personalOAuth", verify: "writer" });
    const withRoutes = await compileCatalog([f.registration]);
    f.connection.identities.reverse();
    write.identities.reverse();
    write.approval.via.reverse();
    write.routes.reverse();
    expect(await compileCatalog([f.registration])).toEqual(withRoutes);
    const routes = write.routes;
    write.routes = [];
    await expect(compileCatalog([f.registration])).rejects.toThrow(/no eligible approval route/);
    write.routes = routes.reverse();
    write.routes[0].via = "callerReply";
    await expect(compileCatalog([f.registration])).rejects.toThrow(/ineligible proposal route/);
    write.routes[0].via = "providerReply";
    write.routes[0].verify = f.channel.verify;
    await expect(compileCatalog([f.registration])).rejects.toThrow(/expected route.verify/);
    write.routes[0].verify = "writer";
    f.timer.changeProbe!.readTool = write.key;
    await expect(compileCatalog([f.registration])).rejects.toThrow(/expected a read tool/);
  });

  it("rejects cycles, non-JSON values and ambiguous registrations", async () => {
    const f = fixture();
    await expect(compileCatalog([f.registration, f.registration])).rejects.toThrow(/duplicate connector/);
    Object.assign(f.read.input, { invalid: NaN });
    await expect(compileCatalog([f.registration])).rejects.toThrow(/JSON data/);
    Object.assign(f.read.input, { invalid: f.read.input });
    await expect(compileCatalog([f.registration])).rejects.toThrow(/cyclic/);
  });
});
