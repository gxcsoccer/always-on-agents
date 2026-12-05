import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { SyntheticWork } from "../src/brain/synthetic-work";
import { compareTrigger, probeTurn, tickDue, turnBudget, type Definition, type VerifiedEvent } from "../src/connector-triggers";
import { compileCatalog, type Catalog, type Registration } from "../src/connectors/declarations/compile";
import type { Json, Trigger } from "../src/connectors/declarations";
import { githubChangeProbe, githubWatchMatchers, prepareGithubTriggers } from "../src/connectors/github-trigger-dispatch";
import { githubCatalogue } from "../src/connectors/github-dispatch";
import type { Env } from "../src/env";
import { githubPins, githubRegistration } from "../src/connectors/github-declarations";
import { watchHandoffPort, watchTriggerMatches } from "../src/connectors/github-watch-trigger";
import { githubProbe } from "../src/connectors/github-probe";
import type { TimerProbe } from "../src/connectors/types";
import { bindings, bundle, files } from "./fixtures/connector-adapters/sample/adapter";

const repository = "sample/project";
const projection = { connector: "github", repository, resources: [{ path: "/repos/sample/project/pulls/7", last: false, fields: ["state"] }] };
type Example = {
  registration: Registration; event: string; schedule: string; input: Json; probe: Json;
  resource(input: Json): string | undefined;
  valid(input: Json): boolean;
};
const examples: Example[] = [
  { registration: githubRegistration, event: "watch.pr", schedule: "schedule.recurring", input: { repository }, probe: projection,
    resource: input => (input as { repository?: string }).repository === repository ? "resource-7" : undefined,
    valid: input => githubProbe.validate(input as TimerProbe) },
  { registration: { bundle, bindings, files, adapterDigest: "b".repeat(64) }, event: "item.changed", schedule: "item.check",
    input: { item: 7 }, probe: { item: 7 }, resource: input => (input as { item?: number }).item === 7 ? "resource-7" : undefined,
    valid: input => (input as { item: number }).item === 7 },
];
const authority = { setter: "entry-1", place: "place-1", grant: "grant-1" };

for (const example of examples) {
  const connector = example.registration.bundle.connector;
  const schedule = example.registration.bundle.declarations.find((d): d is Trigger => d.kind === "trigger" && d.key === example.schedule)!;
  function bench(storage: DurableObjectStorage, catalog: Catalog) {
    let standing = true;
    const open = () => new SyntheticWork(storage, "work-1", {
      catalog,
      resource: (_ref, input) => example.resource(input),
      validProbe: (_ref, input, resource) => example.valid(input) && example.resource(input) === resource,
      stands: a => standing && a.setter === authority.setter && a.place === authority.place && a.grant === authority.grant,
      canControl: (actor, a) => actor.setter === a.setter,
    });
    const ref = (key: string): Definition => ({ connector, key, revision: 1, digest: catalog.bundles[0].digest });
    const eventTrigger = example.registration.bundle.declarations.find((d): d is Extract<Trigger,{source:"event"}> =>
      d.kind === "trigger" && d.source === "event" && d.key === example.event)!;
    const signal: VerifiedEvent & { source: "event"; delivery: string } = { source: "event", delivery: "revision-1",
      trigger: example.event, event: eventTrigger.event, channel: eventTrigger.channel, resource: "resource-7", connector };
    const scheduleArgs = { expression: "PT10M", timeZone: "UTC", probeInput: example.probe };
    const triggers = [{ definition: ref(example.event), args: { input: example.input } },
      { definition: ref(example.schedule), args: { input: example.probe, schedule: scheduleArgs } }];
    return { open, owner: open(), triggers, signal, scheduleArgs, revoke: () => { standing = false; } };
  }
  async function within(test: (b: ReturnType<typeof bench>) => Promise<void>) {
    const catalog = await compileCatalog([example.registration]);
    await runInDurableObject(env.BRAIN.getByName("triggers:user:" + crypto.randomUUID()),
      async (_instance, state) => test(bench(state.storage, catalog)));
  }

  describe(connector + " trigger binding", () => {
    it("skips six comparable successful observations, then requires an ordinary turn", () => {
      const observation = { previous: "same", current: "same", skips: 0, active: true, sameBasis: true };
      for (let skips = 0; skips <= 6; skips++)
        expect(probeTurn(schedule, { ...observation, skips })).toBe(skips < 6 ? "skip" : "ordinary");
      for (const change of [{ current: undefined }, { previous: null }, { current: "changed" }, { sameBasis: false }, { active: false }])
        expect(probeTurn(schedule, { ...observation, ...change })).toBe("ordinary");
      expect(turnBudget(true, false, false)).toBe("ordinary");
      expect(turnBudget(false, false, true)).toBe("defer");
      expect(turnBudget(false, true, true)).toBe("control");
      expect(turnBudget(false, true, false)).toBe("defer");
    });

    it("pins event and schedule inputs, confirms only the displayed preview, and replays its receipt", () => within(async b => {
      const preview = await b.owner.preview(authority, b.triggers, null);
      expect(preview.spec.triggers[1]).toMatchObject({ source: "schedule", changeProbe: { readTool: expect.any(String) } });
      expect(b.owner.enqueue(1, b.signal)).toBeUndefined();
      expect(b.owner.activate({ ...authority, setter: "another-entry" }, preview.ref, preview.digest, "approval")).toBeUndefined();
      expect(b.owner.activate(authority, preview.ref, "changed", "approval")).toBeUndefined();
      expect(b.owner.activate({ ...authority, place: "another-place" }, preview.ref, preview.digest, "approval")).toBeUndefined();
      const receipt = { state: "active", generation: 1 };
      expect(b.owner.activate(authority, preview.ref, preview.digest, "approval")).toEqual(receipt);
      expect(b.open().activate(authority, preview.ref, preview.digest, "approval")).toEqual(receipt);
      const tick = { source: "schedule" as const, definition: b.triggers[1].definition, binding: 1, intendedAt: 10 };
      const first = b.owner.enqueue(1, tick);
      expect(first).toBeDefined();
      expect(b.open().enqueue(1, tick)).toBe(first);
      expect(b.owner.enqueue(1, { ...tick, intendedAt: 20 })).not.toBe(first);
      expect(b.owner.enqueue(1, { ...tick, binding: 0 })).toBeUndefined();
      for (const change of [{ resource: "another-resource" }, { connector: "other" }, { trigger: "another" }, { channel: "another" }])
        expect(b.owner.enqueue(1, { ...b.signal, ...change })).toBeUndefined();
      const queued = b.owner.enqueue(1, b.signal)!;
      expect(b.open().enqueue(1, b.signal)).toEqual(queued);
      b.revoke();
      expect(b.open().claim(queued)).toBe("void");
      expect(b.owner.enqueue(1, tick)).toBeUndefined();
    }));

    it("rejects malformed or unpinned bindings and stale or expired confirmations", () => within(async b => {
      const [event, timer] = b.triggers;
      await expect(b.owner.preview(authority, [event, event], null)).rejects.toThrow("duplicate");
      await expect(b.owner.preview(authority, [], null)).rejects.toThrow();
      await expect(b.owner.preview(authority, [{ ...event, definition: { ...event.definition, digest: "unknown" } }], null)).rejects.toThrow();
      await expect(b.owner.preview(authority, [{ ...event, args: { input: example.input, schedule: b.scheduleArgs } }], null)).rejects.toThrow();
      await expect(b.owner.preview(authority, [{ ...timer, args: { input: example.probe } }], null)).rejects.toThrow();
      await expect(b.owner.preview(authority, [{ ...timer, args: { input: example.probe, schedule: { ...b.scheduleArgs, probeInput: {} } } }], null)).rejects.toThrow();
      const a = await b.owner.preview(authority, [event], null);
      const b2 = await b.owner.preview(authority, [timer], null);
      const now = vi.spyOn(Date, "now").mockReturnValue(a.spec.expiresAt);
      try { expect(b.owner.activate(authority, a.ref, a.digest, "expired")).toBeUndefined(); } finally { now.mockRestore(); }
      expect(b.owner.activate(authority, a.ref, a.digest, "confirm")).toBeDefined();
      expect(b.owner.activate(authority, b2.ref, b2.digest, "confirm")).toBeUndefined();
      expect(b.owner.activate(authority, b2.ref, b2.digest, "another")).toBeUndefined();
    }));

    it.each(["pause", "stop"] as const)("%s fences all sources before claim and keeps earlier claim receipts", op => within(async b => {
      const p = await b.owner.preview(authority, b.triggers, null);
      b.owner.activate(authority, p.ref, p.digest, "confirm");
      const won = b.owner.enqueue(1, b.signal)!;
      const queued = b.owner.enqueue(1, { ...b.signal, delivery: "revision-2" })!;
      const tick = { source: "schedule" as const, definition: b.triggers[1].definition, binding: 1, intendedAt: 10 };
      const pendingTick = b.owner.enqueue(1, tick)!;
      expect(b.open().claim(won)).toBe("claimed");
      expect(b.owner.control({ ...authority, setter: "another-entry" }, "work-1", 1, op)).toBeUndefined();
      expect(b.owner.control(authority, "other-work", 1, op)).toBeUndefined();
      expect(b.owner.control({ ...authority, place: "other-place" }, "work-1", 1, op)).toBeUndefined();
      // Suspend a fire after intake, just before it returns to the owner for its claim.
      let resume!: () => void;
      const racing = new Promise<void>(resolve => { resume = resolve; }).then(() => b.open().claim(queued));
      const receipt = b.owner.control(authority, "work-1", 1, op);
      resume();
      expect(await racing).toBe("void");
      expect(receipt).toEqual({ generation: 2, state: op === "stop" ? "stopped" : "paused" });
      expect(b.open().control(authority, "work-1", 1, op)).toEqual(receipt);
      expect(b.open().claim(queued)).toBe("void");
      expect(b.owner.claim(pendingTick)).toBe("void");
      expect(b.open().claim(won)).toBe("already_claimed");
      expect(b.open().enqueue(1, { ...b.signal, delivery: "late" })).toBeUndefined();
      expect(b.open().enqueue(2, tick)).toBeUndefined();
      const resumed = await b.owner.preview(authority, b.triggers, 2);
      expect(b.open().activate(authority, resumed.ref, resumed.digest, "reauthorised")?.generation).toBe(3);
      expect(b.owner.claim(queued)).toBe("void");
      expect(b.owner.enqueue(1, b.signal)).toBeUndefined();
    }));
  });
}

it("keeps the live decision when the shadow disagrees, throws, or cannot log", () => {
  const log = vi.fn();
  compareTrigger("timer", true, () => tickDue("recurring", false, true, false), log);
  compareTrigger("watch", false, () => { throw Error("private detail"); }, log);
  expect(log.mock.calls).toEqual([["trigger_shadow_mismatch", { site: "timer" }], ["trigger_shadow_error", { site: "watch" }]]);
  expect(() => compareTrigger("probe", true, () => false, () => { throw Error(); })).not.toThrow();
  compareTrigger("timer", true, () => tickDue("recurring", false, true, true), log);
  expect(log).toHaveBeenCalledTimes(2);
});

it("matches declared watch subscriptions with independent delivery and activation evidence", () => {
  const subscription = { repo: repository, repoId: 7, installation: "1", kinds: ["pr" as const], requested: ["issue" as const] };
  const event = { repo: repository, repo_id: 7, installation: "1", kind: "pr" as const, number: 2,
    object_id: 9, received_at: 30, opened_at: 20, deadline: 100 };
  expect(watchTriggerMatches(subscription, event, 20, null)).toBe(true);
  expect(watchTriggerMatches(subscription, event, 21, null)).toBe(false);
  expect(watchTriggerMatches(subscription, { ...event, repo_id: 8 }, 20, null)).toBe(false);
  expect(watchTriggerMatches(subscription, { ...event, installation: "2" }, 20, null)).toBe(false);
  const issue = { ...event, kind: "issue" as const };
  expect(watchTriggerMatches(subscription, issue, 10, null)).toBe(false);
  expect(watchTriggerMatches(subscription, issue, 10, 20)).toBe(true);
  expect(watchTriggerMatches(subscription, issue, null, 20)).toBe(false);
});

it("only invokes the serving webhook matcher and reports a difference without replaying the event", async () => {
  const payload = { action: "opened", repository: { id: 7, full_name: repository },
    pull_request: { id: 8, number: 1, created_at: new Date(0).toISOString() } };
  const compiled = vi.fn(() => undefined);
  const pin = vi.spyOn(githubPins.openedMatch, "nativeForOwner").mockReturnValue(compiled);
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const open = async (mode: string) => (await githubWatchMatchers({ ...env, CONNECTOR_DECLARATIONS: mode } as Env,
      "pull_request", true)).opened("pull_request", payload);
    expect(await open("")).toMatchObject({ repo: repository, object_id: 8 });
    expect(pin).not.toHaveBeenCalled();
    expect(await open("github-triggers-shadow")).toMatchObject({ repo: repository, object_id: 8 });
    expect(compiled).not.toHaveBeenCalled();
    expect(await open("github-read,github-write,github-triggers")).toBeUndefined();
    expect(compiled).toHaveBeenCalledTimes(1);
    expect(warning.mock.calls).toEqual(Array(2).fill([JSON.stringify({ event: "trigger_shadow_mismatch", site: "watch" })]));
  } finally {
    pin.mockRestore();
    warning.mockRestore();
  }
});

it("contains a broken comparison validator and preserves the selected probe input", async () => {
  const runtime = async (mode: string) => (await prepareGithubTriggers({ ...env, CONNECTOR_DECLARATIONS: mode } as Env))!;
  const observed = await runtime("github-triggers-shadow"), serving = await runtime("github-triggers");
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const broken = () => { throw Error("unavailable"); };
    const legacy = { ...projection, extra: true };
    const result = githubChangeProbe(serving, legacy, { ...githubProbe, validate: broken });
    expect(result).toMatchObject({ valid: true, readTool: githubProbe.readTool });
    expect(result?.input).toEqual(projection);
    const pin = vi.spyOn(githubPins.validateProbe, "nativeForOwner").mockImplementation(broken);
    try {
      expect(githubChangeProbe(observed, legacy, githubProbe)?.input).toBe(legacy);
      expect(() => githubChangeProbe(serving, legacy, githubProbe)).toThrow("unavailable");
    } finally { pin.mockRestore(); }
    expect(warning.mock.calls).toEqual(Array(2).fill([JSON.stringify({ event: "trigger_shadow_error", site: "probe" })]));
  } finally { warning.mockRestore(); }
});

it("checks a persisted setter watch binding before handing the verified event to its owner", async () => {
  const definition = (await githubCatalogue()).trigger("watch.pr");
  const binding = { definition, generation: 3, resource: "resource-7", delivery: "delivery-1", place: authority.place };
  const claim = vi.fn(async () => "claimed" as const);
  const port = watchHandoffPort(binding, claim);
  const signal = { connector: "github", trigger: "watch.pr", channel: "repository", event: "pull_request",
    resource: binding.resource, delivery: binding.delivery };
  for (const changed of [{ delivery: "other" }, { resource: "other" }, { event: "issues" }, { trigger: "watch.issue" }, { channel: "other" }]) {
    expect(await port.recheckBeforeHandoff(3, { ...signal, ...changed }, authority.place)).toBe("void");
  }
  expect(await port.recheckBeforeHandoff(2, signal, authority.place)).toBe("void");
  expect(await port.recheckBeforeHandoff(3, signal, "other")).toBe("void");
  expect(claim).not.toHaveBeenCalled();
  expect(await port.recheckBeforeHandoff(3, signal, authority.place)).toBe("claimed");
  expect(claim).toHaveBeenCalledTimes(1);
});
