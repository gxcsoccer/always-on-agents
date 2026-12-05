import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { compileCatalog, type Catalog } from "../src/connectors/declarations/compile";
import { digest } from "../src/connectors/declarations/content";
import { restoreWorkflowBinding, teamWorkflowOwner, type WorkflowDefinition } from "../src/brain/team-workflows";
import { defaultLimits, type PlaybookClass, type WorkPlan, type WorkflowActor, type WorkflowHost, type WorkScope } from "../src/brain/workflow-definition";
import { bundle, files, bindings } from "./fixtures/connector-adapters/sample/adapter";

const playbooks: Record<string, PlaybookClass> = { explain: "prReview", follow: "ciFollowUp", triage: "issueTriage", release: "releaseNotes" };
const team: WorkScope = { kind: "team", ref: "team" };
const group: WorkScope = { kind: "group", ref: "room" };
const setter: WorkflowActor = { tenant: "fixture", place: "thread", entry: { issuer: "sample", realm: "room", subject: "setter" } };
const visitor = { ...setter, entry: { ...setter.entry, subject: "visitor" } };
function fixture(storage: DurableObjectStorage, catalog: Catalog) {
  let revoked = false, admin = false, access = true;
  const pin = (key: string) => ({ connector: "sample", key, revision: 1, digest: catalog.bundles[0].digest });
  const plan: WorkPlan = { destination: { channel: { ...pin("updates"), kind: "resourceThread" }, place: setter.place },
    stopWhen: "after the review", allowedTools: [pin("item.read")], triggers: [
      { definition: pin("item.changed"), args: { input: { item: 7 } } },
      { definition: pin("item.check"), args: { input: { item: 7 }, schedule: { expression: "0 9 * * *", timeZone: "Asia/Singapore" } } },
    ] };
  const shown = new Map<string, { message: string; place: string; at: number }>();
  const replies = new Map<string, NonNullable<Awaited<ReturnType<WorkflowHost["reply"]>>>>();
  const host: WorkflowHost = {
    catalog, bundledClass: pin => playbooks[pin.key],
    access: async (actor, scope, action) => access && actor.entry.subject === setter.entry.subject && scope.ref !== "private" && (action !== "quota" || admin),
    evidence: async (actor, _revision, proposal) => revoked || proposal.destination.place !== actor.place ? undefined : {
      grants: [{ entry: actor.entry, kind: "personalOAuth", generation: "1", grant: "local-ref", connector: "sample",
        account: "member", place: actor.place, resource: "item", basisRevision: "current" }], estimate: { turnsPerDay: null, basis: "no history" } },
    resource: (_ref, input) => (input as { item: number }).item === 7 ? "item" : undefined,
    validProbe: () => false, stands: async () => !revoked && access, canControl: async actor => actor.entry.subject === setter.entry.subject,
    readReply: async (_ref, words) => words === "可以" ? "allow" : words === "不同意" ? "deny" : undefined,
    shown: async (ref, hash) => shown.get(JSON.stringify([ref, hash])), reply: async event => replies.get(event),
  };
  const open = (flag: string | undefined = "shadow") => teamWorkflowOwner({ TEAM_WORKFLOWS: flag }, storage, setter.tenant, host);
  const publish = async () => (await open().publish(setter, team, pin("explain"), "en"))!;
  function deliver(preview: { ref: string; digest: string }, actor = setter, text = "可以") {
    const at = Date.now(), event = crypto.randomUUID(), message = crypto.randomUUID();
    shown.set(JSON.stringify([preview.ref, preview.digest]), { message, place: setter.place, at });
    replies.set(event, { actor, text, at, parent: message });
    return event;
  }
  return { storage, open, plan, pin, publish, deliver, host, replies, shown,
    revoke: () => { revoked = true; }, deny: () => { access = false; }, makeAdmin: () => { admin = true; } };
}
async function within(run: (f: ReturnType<typeof fixture>) => Promise<void>) {
  const skill = bundle.declarations.find(d => d.kind === "skill")!;
  const declarations = [...bundle.declarations.filter(d => d !== skill), ...Object.keys(playbooks).map(key => ({ ...skill, key }))];
  const catalog = await compileCatalog([{ bundle: { ...bundle, declarations }, files, bindings, adapterDigest: "b".repeat(64) }]);
  await runInDurableObject(env.BRAIN.getByName("fixture:user:" + crypto.randomUUID()), async (_worker, state) => {
    await run(fixture(state.storage, catalog));
    expect(state.storage.sql.exec("SELECT id FROM inbox").toArray()).toEqual([]);
    expect(await state.storage.getAlarm()).toBeNull();
  });
}
describe("workflow definitions", () => {
  it("keeps the default path inert and only opens an owner in shadow mode", () => within(async f => {
    for (const flag of ["", "on"]) expect(await f.open(flag).publish(setter, team, f.pin("explain"), "en")).toBeUndefined();
    expect(f.storage.sql.exec("SELECT name FROM sqlite_master WHERE name IN ('team_workflows','synthetic_work')").toArray()).toEqual([]);
    const configured = teamWorkflowOwner(env, f.storage, setter.tenant, f.host);
    expect(!!await configured.publish(setter, team, f.pin("explain"), "en")).toBe(["shadow","dispatch"].includes(env.TEAM_WORKFLOWS ?? ""));
  }));
  it("confirms the exact bundled text and both pinned triggers once across concurrent replay and reopening", () => within(async f => {
    const pin = await f.publish();
    const p = (await f.open().preview(setter, pin, null, f.plan))!;
    expect(await digest(p.spec)).toBe(p.digest);
    expect(p.spec.revision.markdown).toBe(files["skills/read.md"]);
    expect(p.spec.bindings.map(t => [t.source, t.resource])).toEqual([["event","item"],["schedule","item"]]);
    expect(p.spec.effects).toEqual(["read"]);
    expect(p.spec.expiresAt - Date.now()).toBeGreaterThan(899_000);
    const event = f.deliver(p);
    const confirm = () => f.open().confirm(p.ref, p.digest, event);
    expect(await Promise.all([confirm(), confirm()])).toEqual(Array(2).fill({ generation: 1, state: "active" }));
    expect(await confirm()).toEqual({ generation: 1, state: "active" });
    expect((await f.open().read(setter, pin))?.active).toEqual({ generation: 1, state: "active", skill: pin });
    expect(f.storage.sql.exec("SELECT count(*) AS n FROM team_workflows WHERE kind='confirmation'").one().n).toBe(1);
  }));
  it("copies only readable text into an explicit fork and leaves the original running during edits", () => within(async f => {
    const owner = f.open(), original = await f.publish();
    const preview = (await owner.preview(setter, original, null, f.plan))!;
    await owner.confirm(preview.ref, preview.digest, f.deliver(preview));
    const fork = (await owner.fork(setter, original, group))!;
    expect(await owner.edit(setter, original, "changed")).toBeUndefined();
    const changed = (await owner.edit(setter, fork, "Team instructions only."))!;
    expect(await owner.edit(setter, fork, "stale edit")).toBeUndefined();
    expect((await owner.read(setter, changed))?.revision).toMatchObject({ scope: group, source: { fork: original }, markdown: "Team instructions only." });
    expect((await owner.read(setter, fork))?.revision.markdown).toBe(files["skills/read.md"]);
    expect((await owner.read(setter, changed))?.active).toBeUndefined();
    expect((await owner.read(setter, original))?.active?.skill).toEqual(original);
    expect(await owner.fork(visitor, original, group)).toBeUndefined();
    expect(await owner.fork(setter, original, {kind:"repo",ref:"private"})).toBeUndefined();
    expect(await owner.read({ ...setter, tenant: "elsewhere" }, original)).toBeUndefined();
  }));
  it("requires the delivered digest, verified setter, place and an unambiguous reply", () => within(async f => {
    const pin = await f.publish(), owner = f.open();
    const p = (await owner.preview(setter, pin, null, f.plan))!;
    for (const [actor, text] of [[visitor,"yes"], [{ ...setter, place:"elsewhere" },"yes"], [setter,"if it passes, yes"], [setter,'"approve"']] as const) {
      expect(await owner.confirm(p.ref, p.digest, f.deliver(p, actor, text))).toBeUndefined();
    }
    const event = f.deliver(p);
    expect(await owner.confirm(p.ref, "wrong", event)).toBeUndefined();
    const evidence = f.replies.get(event)!;
    f.replies.set(event, { ...evidence, parent: "other" });
    expect(await owner.confirm(p.ref, p.digest, event)).toBeUndefined();
    f.replies.set(event, evidence);
    f.shown.clear();
    expect(await owner.confirm(p.ref, p.digest, event)).toBeUndefined();
    expect((await owner.read(setter, pin))?.active).toBeUndefined();
  }));
  it("refuses obsolete drafts, superseded previews, expiry, withdrawn grants and lost edit rights", () => within(async f => {
    const owner = f.open(), fork = (await owner.fork(setter, await f.publish(), group))!;
    const p = (await owner.preview(setter, fork, null, f.plan))!;
    const event = f.deliver(p);
    const next = (await owner.preview(setter, fork, null, f.plan))!;
    expect(await owner.confirm(p.ref, p.digest, event)).toBeUndefined();
    await owner.edit(setter, fork, "draft two");
    expect(await owner.confirm(next.ref, next.digest, f.deliver(next))).toBeUndefined();
    const pin = (await owner.read(setter, fork))!.candidate;
    const current = (await owner.preview(setter, pin, null, f.plan))!;
    const confirmation = f.deliver(current);
    const spy = vi.spyOn(Date, "now").mockReturnValue(current.spec.expiresAt);
    try { expect(await owner.confirm(current.ref, current.digest, confirmation)).toBeUndefined(); }
    finally { spy.mockRestore(); }
    f.revoke();
    expect(await owner.confirm(current.ref, current.digest, confirmation)).toBeUndefined();
    expect((await owner.read(setter, pin))?.active).toBeUndefined();
    f.deny();
    expect(await owner.preview(setter, pin, null, f.plan)).toBeUndefined();
  }));
  it("rechecks grant standing after preparing a resume", () => within(async f => {
    const owner = f.open(), pin = (await owner.fork(setter, await f.publish(), group))!;
    const preview = (await owner.preview(setter, pin, null, f.plan))!;
    await owner.confirm(preview.ref, preview.digest, f.deliver(preview));
    expect(await owner.control(setter,pin.id,1,"pause")).toEqual({generation:2,state:"paused"});
    const db = f.storage.sql;
    db.exec(`UPDATE team_workflows SET value=json_set(value,'$.pauseReason','grant_revoked',
      '$.pauseAuthorization',json(?)) WHERE tenant=? AND id=? AND kind='definition'`,
      JSON.stringify({entry:setter.entry}),setter.tenant,pin.id);
    const read = () => JSON.parse(db.exec<{value:string}>(
      "SELECT value FROM team_workflows WHERE tenant=? AND id=? AND kind='definition'",setter.tenant,pin.id,
    ).one().value) as WorkflowDefinition;
    const previous = read().active!;
    const committed = vi.fn();
    f.host.beforeConfirm = async () => f.revoke();
    const ok = await restoreWorkflowBinding(f.storage,setter.tenant,f.host,previous,
      {...previous.spec,expectedGeneration:previous.generation},() => true,committed);
    expect(ok).toBe(false);
    expect(committed).not.toHaveBeenCalled();
    expect(read().active).toMatchObject({state:"paused",generation:2});
  }));

  it("keeps a refused preview closed and resolves a competing edit while grant verification is in flight", () => within(async f => {
    const owner = f.open(), pin = (await owner.fork(setter, await f.publish(), group))!;
    const rejected = (await owner.preview(setter, pin, null, f.plan))!;
    await owner.confirm(rejected.ref, rejected.digest, f.deliver(rejected, setter, "不同意"));
    expect(await owner.confirm(rejected.ref, rejected.digest, f.deliver(rejected))).toBeUndefined();
    const p = (await owner.preview(setter, pin, null, f.plan))!;
    const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    const original = f.host.stands;
    f.host.stands = async (...args) => {
      entered.resolve();
      await resume.promise;
      return original(...args);
    };
    const pending = owner.confirm(p.ref, p.digest, f.deliver(p));
    try {
      await entered.promise;
      expect(await owner.edit(setter, pin, "a concurrent edit")).toBeDefined();
    } finally { resume.resolve(); }
    expect(await pending).toBeUndefined();
    expect((await owner.read(setter, pin))?.active).toBeUndefined();
  }));
  it("rejects evidence from another entry or connector and rechecks the grant while committing a preview", () => within(async f => {
    const owner = f.open(), pin = await f.publish(), evidence = f.host.evidence;
    for (const change of [{ entry: visitor.entry }, { connector: "elsewhere" }]) {
      f.host.evidence = async (...args) => {
        const e = (await evidence(...args))!;
        return { ...e, grants: e.grants.map(g => ({ ...g, ...change })) };
      };
      expect(await owner.preview(setter, pin, null, f.plan)).toBeUndefined();
    }
    f.host.evidence = evidence;
    const p = (await owner.preview(setter, pin, null, f.plan))!;
    const stands = f.host.stands;
    f.host.stands = async (spec, resource) => {
      if (resource) f.revoke();
      return stands(spec, resource);
    };
    expect(await owner.confirm(p.ref, p.digest, f.deliver(p))).toBeUndefined();
    expect((await owner.read(setter, pin))?.active).toBeUndefined();
  }));
  it("persists limits by class and scopes quota edits to administrators", () => within(async f => {
    for (const [key, kind] of Object.entries(playbooks)) {
      const pin = (await f.open().publish(setter, team, f.pin(key), "en"))!;
      const review = ["prReview", "ciFollowUp"].includes(kind);
      expect((await f.open().read(setter, pin))?.revision.limits).toEqual({
        dailyTokens: review ? 1_000_000 : 200_000, windowMs: review ? 10_000 : 1_000,
        batch: 32, queue: 256, hops: 3, activeTurns: 1, stepsPerTurn: 8, repairsPerFailure: 1, previewMs: 900_000 });
    }
    const pin = await f.publish();
    expect(await f.open().setLimits(setter, pin, { dailyTokens: 500 })).toBeUndefined();
    f.makeAdmin();
    expect(await f.open().setLimits(setter, pin, { batch: 257 })).toBeUndefined();
    const limited = (await f.open().setLimits(setter, pin, { dailyTokens: 500, previewMs: 30_000 }))!;
    expect((await f.open().read(setter, limited))?.revision.limits).toEqual({ ...defaultLimits("prReview"), dailyTokens: 500, previewMs: 30_000 });
  }));
  it("refuses changed trigger and tool pins, empty and duplicate triggers, and an unbound destination", () => within(async f => {
    const pin = await f.publish(), p = f.plan, first = p.triggers[0];
    for (const plan of [{ ...p, triggers: [] }, { ...p, triggers: [first, first] },
      { ...p, triggers: [{ ...first, definition: { ...first.definition, digest: "obsolete" } }] },
      { ...p, allowedTools: [f.pin("undeclared")] }, { ...p, destination: { ...p.destination, place: "another" } }]) {
      expect(await f.open().preview(setter, pin, null, plan)).toBeUndefined();
    }
  }));
  it("requires a fresh confirmation to resume, stops the current generation and retires its revisions on delete", () => within(async f => {
    const pin = await f.publish(), owner = f.open();
    const activate = async (g: number | null) => {
      const p = (await owner.preview(setter, pin, g, f.plan))!;
      return owner.confirm(p.ref, p.digest, f.deliver(p));
    };
    await activate(null);
    expect(await owner.control(visitor, pin.id, 1, "pause")).toBeUndefined();
    expect(await owner.control(setter, pin.id, 1, "pause")).toEqual({ generation: 2, state: "paused" });
    expect(await owner.control(setter, pin.id, 1, "pause")).toEqual({ generation: 2, state: "paused" });
    expect(await owner.preview(setter, pin, 1, f.plan)).toBeUndefined();
    expect(await activate(2)).toEqual({ generation: 3, state: "active" });
    expect(await owner.control(setter, pin.id, 3, "stop")).toEqual({ generation: 4, state: "stopped" });
    expect(await owner.preview(setter, pin, 4, f.plan)).toBeUndefined();
    expect(await owner.fork(setter, pin, group)).toBeDefined();
    const deleted=await owner.control(setter, pin.id, 4, "delete");
    expect(deleted).toEqual({generation:4,state:"stopped"});
    expect(await owner.control(setter,pin.id,4,"delete")).toEqual(deleted);
    expect(f.storage.sql.exec("SELECT value FROM team_workflows WHERE kind='revision' AND json_extract(value,'$.pin.id')=?",pin.id).toArray()).toEqual([]);
    expect(f.storage.sql.exec("SELECT value FROM team_workflows WHERE kind='preview' AND json_extract(value,'$.spec.revision.pin.id')=?",pin.id).toArray()).toEqual([]);
    expect(f.storage.sql.exec("SELECT key FROM synthetic_work WHERE value LIKE '%local-ref%'").toArray()).toEqual([]);
    expect(await owner.read(setter, pin)).toBeUndefined();
    expect(await owner.fork(setter, pin, group)).toBeUndefined();
  }));
  it("prunes definitions logically deleted by earlier shadow builds when the tenant reopens", () => within(async f => {
    const owner=f.open(), pin=await f.publish(), preview=(await owner.preview(setter,pin,null,f.plan))!;
    await owner.confirm(preview.ref,preview.digest,f.deliver(preview));
    f.storage.sql.exec("UPDATE team_workflows SET value=json_set(value,'$.deleted',json('true')) WHERE kind='definition' AND id=?",pin.id);
    expect(await f.open().read(setter,pin)).toBeUndefined();
    expect(f.storage.sql.exec("SELECT kind FROM team_workflows WHERE kind IN ('definition','revision','preview')").toArray()).toEqual([]);
    expect(f.storage.sql.exec("SELECT value FROM synthetic_work WHERE value LIKE '%local-ref%'").toArray()).toEqual([]);
    expect(f.storage.sql.exec("SELECT kind FROM team_workflows WHERE kind IN ('confirmation','retired') ORDER BY kind").toArray()).toEqual([{kind:"confirmation"},{kind:"retired"}]);
  }));
});
