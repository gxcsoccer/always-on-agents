import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import config, { declarationBundles } from "../src/agent.config";
import { shadowEventBindings } from "../src/brain/synthetic-work";
import type { AdapterPorts, Binding, ChannelDestination, Ctx, Frozen, Json, Slot } from "../src/connectors/declarations";
import { compileCatalog } from "../src/connectors/declarations/compile";
import { githubPins } from "../src/connectors/github-declarations";
import { personalVerdict } from "../src/connectors/github-scheduled-authority";
import { gitlabRegistration } from "../src/connectors/gitlab-declarations";

const resource = "https://git.example.test/api/v4/projects/7";
const revision = "a".repeat(40);
const entry = { issuer: "test", realm: "fixture", subject: "setter" };
const ctx: Ctx = { resource, entry, place: "here", tenant: "fixture", agent: "", person: null,
  event: "fixture", trace: "", definitionDigest: "v1" };
const frozen: Frozen = { connector: "gitlab", kind: "personalOAuth", resource, entry, place: ctx.place,
  account: "account", grant: "grant", generation: "1", basisRevision: "1" };
const input = { project: 7, iid: 2 };
function slot<S extends Slot>(key: S): Extract<Binding, { slot: S }>["run"] {
  const binding = gitlabRegistration.bindings.find(b => b.slot === key);
  if (!binding) throw Error("missing slot " + key);
  return binding.run as Extract<Binding, { slot: S }>["run"];
}

function gitlab() {
  const access = { present: true, visible: true, generation: "1", hook: true, mayDisclose: true };
  const response = { project_id: 7, iid: 2, sha: revision, title: "Change", description: "Description" };
  const payload = { object_kind: "merge_request", project: { id: 7 },
    object_attributes: { action: "update", target_project_id: 7, iid: 2, last_commit: { id: revision } } };
  const reads: string[] = [];
  let receipt: Json = null;
  const provider = vi.fn<AdapterPorts["provider"]>(async (operation, args) => {
    const arg = args as Record<string, Json>;
    let data: Json;
    switch (operation) {
      case "project.access":
        data = access.present && arg.resource === resource && arg.tenant === ctx.tenant &&
          JSON.stringify(arg.entry) === JSON.stringify(entry) && arg.place === ctx.place
          ? { ...frozen, generation: access.generation, visible: access.visible, scope: "read_api" } : null;
        break;
      case "hook.observed": data = access.hook; break;
      case "hook.receipt":
        data = arg.source === "verified" && JSON.stringify(arg.payload) === JSON.stringify(payload)
          ? { resource, delivery: "delivery" } : null;
        break;
      case "mergeRequest.get":
        if (!access.present || !access.visible || access.generation !== frozen.generation ||
            arg.target !== resource + "/merge_requests/2") throw Error("declined by provider");
        reads.push(String(arg.target));
        receipt = { place: ctx.place, project: resource, iid: response.iid, revision: response.sha,
          grant: frozen.grant, generation: access.generation };
        data = response;
        break;
      case "read.receipt":
        data = arg.evidence === "read-proof" && receipt && typeof receipt === "object"
          ? { ...receipt, audiences: access.mayDisclose ? [ctx.place] : [] } : null;
        break;
      case "grant.revoke":
        data = access.present && arg.tenant === ctx.tenant &&
          JSON.stringify(arg.account) === JSON.stringify(frozen) && access.generation === frozen.generation;
        if (data) access.present = false;
        break;
      default: throw Error("unexpected provider operation " + operation);
    }
    return { data, evidence: operation === "mergeRequest.get" ? "read-proof" : "observed" };
  });
  const ports = { provider };
  const read = () => slot("read.execute")(ports, ctx, frozen, input, "call");
  return { access, payload, ports, reads, read, response,
    connector: "gitlab", trigger: "mergeRequest.changed", input: input as Json, resource: resource + "/merge_requests/2",
    removeGrant: () => { access.present = false; },
    grantStands: async () => (await slot("scope")(ports, ctx, frozen)) !== null,
    async deliveryKey() {
      const verified = await slot("channel.verify")(ports, payload, "verified");
      expect(verified).not.toBeNull();
      const [event] = await slot("normalize")(ports, verified);
      const target = await slot("resource")(ports, ctx, input);
      expect(await slot("match")(ports, event, target, 1)).toBe(true);
      expect(await slot("match")(ports, event, target + "0", 1)).toBe(false);
      return slot("dedupe")(ports, verified);
    },
    async mayShow(destination: string) {
      const { evidence } = await read() as { evidence: string };
      const proof = await slot("source")(ports, ctx, frozen, evidence);
      return slot("audience")(ports, ctx, [proof], destination);
    },
  };
}

function github() {
  const repo = "sample/repo";
  const grant = { account: 2, generation: 1, mark: "1" };
  let present = true;
  return { connector: "github", trigger: "watch.pr", input: { repository: repo } as Json, resource: repo,
    removeGrant: () => { present = false; },
    grantStands: async () => personalVerdict(grant, present ? grant : "unauthorised").state === "yes",
    async deliveryKey() {
      const pin = githubPins.webhookKey;
      const owner = pin.forOwner(async native => {
        const result = native("pull_request", { action: "opened", repository: { full_name: repo },
          pull_request: { id: 7, number: 2, head: { sha: revision }, base: {} } });
        if (!result?.event) throw Error("expected pull request event");
        return result.event.source_id;
      });
      return pin.binding.run(owner, null);
    },
    async mayShow(destination: string) {
      const pin = githubPins.mayShow;
      const owner = pin.forOwner(async native => native(destination === ctx.place ? repo : "other/repo",
        [{ connector: "github", args: JSON.stringify({ repo, what: "issue", number: 2 }) }]));
      return pin.binding.run(owner, ctx, [], destination);
    },
  };
}

describe("compile-only GitLab declarations", () => {
  it("catalogues all five declarations while leaving live dispatch empty for this provider", async () => {
    const { bundles } = await compileCatalog(declarationBundles);
    const manifest = bundles.find(b => b.bundle.connector === "gitlab")!;
    expect(manifest.bundle.declarations.map(d => d.key).sort()).toEqual(
      ["projectAccess", "mergeRequest.read", "projectEvents", "summariseChanges", "mergeRequest.changed"].sort());
    expect(config.connectors.map(c => c.name)).not.toContain("gitlab");
    expect(manifest.bundle.declarations.filter(d => d.kind === "tool").map(d => d.tier)).toEqual(["read"]);
    expect(manifest.bundle.declarations.find(d => d.kind === "channel")).toMatchObject({ delivery: "none" });
    for (const slot of ["routeReply", "standing", "deliver"]) expect(manifest.bindings.some(b => b.slot === slot)).toBe(false);
  });
  it("checks account generation, instance, project, IID and revision on simulated reads", async () => {
    const f = gitlab();
    expect(await f.read()).toEqual({ title: "Change", description: "Description", revision, evidence: "read-proof" });
    expect(await slot("source")(f.ports, ctx, frozen, "read-proof")).toEqual({ source: "read-proof",
      resource: resource + "/merge_requests/2", revision, audiences: [ctx.place] });
    for (const wrong of [{ project: 8, iid: 2 }, { project: 7, iid: 0 }, { ...input, method: "POST" }]) {
      await expect(slot("read.execute")(f.ports, ctx, frozen, wrong as Json, "call")).rejects.toThrow(/target/);
    }
    await expect(slot("read.execute")(f.ports, { ...ctx, resource: resource.replace("git.", "other.") },
      frozen, input, "call")).rejects.toThrow(/grant/);
    f.access.generation = "2";
    await expect(f.read()).rejects.toThrow(/grant/);
    expect(f.reads).toHaveLength(1);
    f.access.generation = "1";
    f.response.project_id = 8;
    await expect(f.read()).rejects.toThrow(/response/);
    f.response.project_id = 7;
    f.response.iid = 1;
    await expect(f.read()).rejects.toThrow(/response/);
    f.response.iid = 2;
    f.response.sha = "";
    await expect(f.read()).rejects.toThrow(/response/);
  });
  it("requires current audience evidence even in the place where the read happened", async () => {
    const f = gitlab();
    await f.read();
    const source = await slot("source")(f.ports, ctx, frozen, "read-proof");
    expect(await slot("audience")(f.ports, ctx, [source], ctx.place)).toBe(true);
    f.access.mayDisclose = false;
    expect(await slot("audience")(f.ports, ctx, [source], ctx.place)).toBe(false);
    f.access.mayDisclose = true;
    expect(await slot("audience")(f.ports, ctx, [{ ...source, source: "unknown" }], ctx.place)).toBe(false);
    f.removeGrant();
    await expect(f.read()).rejects.toThrow(/grant/);
    expect(f.reads).toHaveLength(1);
    expect(await slot("audience")(f.ports, ctx, [source], ctx.place)).toBe(false);
  });
  it("keeps webhook observation independent of personal access and accepts only verified project deliveries", async () => {
    const f = gitlab();
    f.access.hook = false;
    expect(await slot("observe")(f.ports, ctx, resource)).toEqual({ permissions: { project: "read" }, events: [] });
    f.access.visible = false;
    f.access.hook = true;
    expect(await slot("observe")(f.ports, ctx, resource)).toEqual({ permissions: {}, events: ["mergeRequest.changed"] });
    expect(await slot("auth")(f.ports, ctx)).toBe("refused");
    expect(await slot("channel.verify")(f.ports, f.payload, "unknown")).toBeNull();
    f.payload.object_attributes.target_project_id = 8;
    expect(await slot("channel.verify")(f.ports, f.payload, "verified")).toBeNull();
    expect((await slot("revoke")(f.ports, ctx, frozen)).outcome).toBe("done");
    expect(f.access.present).toBe(false);
  });
});

const authority = { setter: entry.subject, place: ctx.place, grant: "generation-1" };
type Fixture = ReturnType<typeof github>;

function bench(storage: DurableObjectStorage, catalog: Awaited<ReturnType<typeof compileCatalog>>, provider: Fixture) {
  const entry = catalog.bundles.find(b => b.bundle.connector === provider.connector)!;
  const trigger = entry.bundle.declarations.find(d => d.key === provider.trigger);
  if (trigger?.kind !== "trigger" || trigger.source !== "event") throw Error("missing event trigger");
  const definition = { key: trigger.key, connector: provider.connector, digest: entry.digest, revision: trigger.revision };
  const outbound = catalog.bundles.find(b => b.bundle.connector === "github")!;
  const destination: ChannelDestination = { key: "repository", connector: "github", digest: outbound.digest, revision: 1, kind: "resourceThread" };
  let delegated = true;
  const open = () => shadowEventBindings(storage, "work", {
    catalog, resource: () => provider.resource,
    stands: (a, resource) => delegated && a.setter === authority.setter && a.grant === authority.grant &&
      a.place === authority.place && (!resource || resource === provider.resource),
    canControl: (actor, owner) => actor.setter === owner.setter && actor.grant === owner.grant,
    grantStands: () => provider.grantStands(),
    mayShow: a => provider.mayShow(a.place),
  });
  const port = open();
  const preview = (target = destination) => port.preview(authority, definition, provider.input, target, null);
  const activate = async () => {
    const shown = await preview();
    expect(shown).toBeDefined();
    expect(await port.bind(authority, shown!.ref, shown!.digest, "confirmed")).toEqual({ generation: 1, state: "active" });
  };
  const deliver = async (place = ctx.place) => open().recheckBeforeHandoff(1, {
    connector: definition.connector, channel: trigger.channel, event: trigger.event, trigger: trigger.key,
    resource: provider.resource, delivery: await provider.deliveryKey(),
  }, place);
  const passive = catalog.bundles.find(b => b.bundle.connector === "gitlab")!;
  return { port, provider, preview, activate, deliver,
    passive: { ...destination, connector: "gitlab", key: "projectEvents", digest: passive.digest },
    revoke: () => { delegated = false; } };
}

describe.each([{ name: "GitHub", setup: github }, { name: "GitLab", setup: gitlab }])("$name read-only conformance", ({ setup }) => {
  async function within(check: (binding: ReturnType<typeof bench>) => Promise<void>) {
    const catalog = await compileCatalog(declarationBundles);
    await runInDurableObject(env.BRAIN.getByName("fixture:user:" + crypto.randomUUID()), async (_instance, state) => {
      await check(bench(state.storage, catalog, setup()));
      expect(state.storage.sql.exec("SELECT id FROM inbox").toArray()).toEqual([]);
    });
  }
  it("refuses to preview a passive destination for an event binding", () => within(async b => {
    expect(await b.preview(b.passive)).toBeUndefined();
    expect(await b.deliver()).toBe("void");
  }));
  it("rejects a missing grant before binding or reading", () => within(async b => {
    const shown = (await b.preview())!;
    b.provider.removeGrant();
    expect(await b.preview()).toBeUndefined();
    expect(await b.port.bind(authority, shown.ref, shown.digest, "confirmed")).toBeUndefined();
    expect(await b.deliver()).toBe("void");
  }));
  it("rechecks the frozen grant after activation", () => within(async b => {
    await b.activate();
    b.provider.removeGrant();
    const read = vi.spyOn(b.provider, "mayShow");
    expect(await b.deliver()).toBe("void");
    expect(read).not.toHaveBeenCalled();
  }));
  it("claims a duplicate delivery once across reopened owners", () => within(async b => {
    await b.activate();
    expect((await Promise.all([b.deliver(), b.deliver()])).sort()).toEqual(["already_claimed", "claimed"]);
  }));
  it("rechecks setter delegation after the audience lookup", () => within(async b => {
    await b.activate();
    vi.spyOn(b.provider, "mayShow").mockImplementationOnce(async () => { b.revoke(); return true; });
    expect(await b.deliver()).toBe("void");
  }));
  it("drops a delivery when the personal grant is withdrawn during the audience lookup", () => within(async b => {
    await b.activate();
    vi.spyOn(b.provider, "mayShow").mockImplementationOnce(async () => { b.provider.removeGrant(); return true; });
    expect(await b.deliver()).toBe("void");
  }));
  it("binds disclosure to the frozen place and current audience", () => within(async b => {
    await b.activate();
    const current = vi.spyOn(b.provider, "mayShow");
    expect(await b.deliver("elsewhere")).toBe("void");
    expect(current).not.toHaveBeenCalled();
    current.mockResolvedValueOnce(false);
    expect(await b.deliver()).toBe("void");
    expect(await b.deliver()).toBe("claimed");
  }));
  it.each(["pause", "stop"] as const)("fences a handoff racing %s by generation", op => within(async b => {
    await b.activate();
    const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<boolean>();
    vi.spyOn(b.provider, "mayShow").mockImplementationOnce(() => { entered.resolve(); return resume.promise; });
    const racing = b.deliver();
    await entered.promise;
    expect(await b.port.control(authority, 2, op)).toBeUndefined();
    const receipt = await b.port.control(authority, 1, op);
    expect(receipt).toEqual({ state: op === "pause" ? "paused" : "stopped", generation: 2 });
    resume.resolve(true);
    expect(await racing).toBe("void");
    expect(await b.deliver()).toBe("void");
    expect(await b.port.control(authority, 1, op)).toEqual(receipt);
  }));
  it("contains observer failure before a shadow claim", () => within(async b => {
    await b.activate();
    vi.spyOn(b.provider, "mayShow").mockRejectedValueOnce(Error("observation unavailable"));
    expect(await b.deliver()).toBeUndefined();
    expect(await b.deliver()).toBe("claimed");
  }));
});
