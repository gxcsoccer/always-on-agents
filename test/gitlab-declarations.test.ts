import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import config, { declarationBundles } from "../src/agent.config";
import { delegationStands } from "../src/brain/delegation";
import { BrainStore } from "../src/brain/store";
import type { AdapterPorts, Binding, Ctx, Frozen, Json, Slot } from "../src/connectors/declarations";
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
  return { removeGrant: () => { present = false; },
    grantStands: async () => personalVerdict(grant, present ? grant : "unauthorised").state === "yes",
    async deliveryKey() {
      const pin = githubPins.webhookKey;
      const owner = pin.forOwner(async native => {
        const result = native("pull_request", { action: "synchronize", repository: { full_name: repo },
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
    const { ports } = gitlab();
    expect(await slot("routeReply")(ports, null, resource)).toBeNull();
    expect(await slot("standing")(ports, ctx, resource, [])).toBe(false);
    expect(await slot("deliver")(ports, ctx, resource, {}, "")).toEqual({ outcome: "refused", evidence: [] });
    expect(ports.provider).not.toHaveBeenCalled();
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

// The event-binding dispatcher is not live. Drive the existing Brain inbox and
// delegation checks from a test owner, identically for both provider adapters.
let sequence = 0;
type Fixture = ReturnType<typeof github>;
async function withBinding(use: (store: BrainStore) => Promise<void>) {
  const brain = env.BRAIN.getByName("fixture:user:binding-" + ++sequence);
  await runInDurableObject(brain, async (_instance, state) => {
    const store = new BrainStore(state);
    const mark = { subject: "instruction", revision: 1, holder: "original" };
    store.sql.exec("INSERT INTO revisions (subject,revision,holder) VALUES (?,?,?)", mark.subject, mark.revision, mark.holder);
    store.sql.exec("INSERT INTO timers (id,due_at,session_key,note,created_at,delegation) VALUES ('binding',0,?,'',1,?)",
      ctx.place, JSON.stringify({ place: ctx.place, made_from: [mark], created_at: 1 }));
    await use(store);
  });
}
async function deliver(store: BrainStore, provider: Fixture, destination = ctx.place, beforeCommit?: () => Promise<void>) {
  if (delegationStands(store, "binding", 1) !== "live" || !await provider.grantStands()) return false;
  const key = await provider.deliveryKey();
  if (!await provider.mayShow(destination)) return false;
  await beforeCommit?.();
  if (!await provider.grantStands() || delegationStands(store, "binding", 1) !== "live") return false;
  return store.insertEvent({ source: "fixture", source_id: key, kind: "change", session_key: destination,
    principal: { kind: "automation", id: "source", display: "", explicit: false } });
}
describe.each([{ name: "GitHub", setup: github }, { name: "GitLab", setup: gitlab }])("$name read-only conformance", ({ setup }) => {
  it("rejects a missing grant before a read or delivery", () => withBinding(async store => {
    const provider = setup();
    provider.removeGrant();
    const read = vi.spyOn(provider, "mayShow");
    expect(await deliver(store, provider)).toBe(false);
    expect(read).not.toHaveBeenCalled();
    expect(store.rows("SELECT id FROM inbox")).toEqual([]);
  }));
  it("admits a duplicated provider event once", () => withBinding(async store => {
    const provider = setup();
    expect((await Promise.all([deliver(store, provider), deliver(store, provider)])).sort()).toEqual([false, true]);
    expect(store.rows("SELECT id FROM inbox")).toHaveLength(1);
  }));
  it("drops a delivery when the setter withdraws the instruction", () => withBinding(async store => {
    const provider = setup();
    expect(await deliver(store, provider, ctx.place, async () => {
      store.sql.exec("UPDATE revisions SET deleted = 1 WHERE subject = 'instruction'");
    })).toBe(false);
    expect(store.rows("SELECT id FROM inbox")).toEqual([]);
  }));
  it("withholds the same read in another place", () => withBinding(async store => {
    const provider = setup();
    expect(await deliver(store, provider, "elsewhere")).toBe(false);
    expect(store.rows("SELECT id FROM inbox")).toEqual([]);
    expect(await deliver(store, provider)).toBe(true);
  }));
  it("honours a stop between reading the source and committing delivery", () => withBinding(async store => {
    const provider = setup();
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const pending = deliver(store, provider, ctx.place, () => { entered.resolve(); return resume.promise; });
    await entered.promise;
    store.sql.exec("UPDATE timers SET status = 'cancelled' WHERE id = 'binding'");
    resume.resolve();
    expect(await pending).toBe(false);
    expect(await deliver(store, provider)).toBe(false);
    expect(store.rows("SELECT id FROM inbox")).toEqual([]);
  }));
});
