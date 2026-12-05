import { reset, runInDurableObject } from "cloudflare:test";
import { env, exports as workerExports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { brain, call, installFakeModel, message, model, modelCalls, say, toolOutputs, wake } from "./helpers";

beforeEach(() => installFakeModel());

describe("tenant limits", () => {
  async function tenantLimitFixture() {
    const { stub, name } = brain();
    const tenant = name.split(":")[0];
    const registry = (env as any).REGISTRY.getByName("global");
    await registry.createTenant(tenant, tenant);
    const admin = async (method: string, body?: unknown) => {
      const response = await (workerExports as any).default.fetch(new Request(`https://agent.test/v1/admin/tenants/${tenant}/limits`, { method, headers: { authorization: "Bearer test-admin", "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));
      return { status: response.status, ...((await response.json()) as { limits?: Record<string, number>; overrides?: Record<string, number>; defaults?: Record<string, number>; least?: Record<string, number>; most?: Record<string, number>; error?: string }) };
    };
    return { tenant, registry, stub, admin };
  }

  const tenantLimitDefaults = { scope_daily_tokens: 2_000_000, scope_control_daily_tokens: 100_000, tenant_daily_tokens: 20_000_000, scope_active_tasks: 3, tenant_sandboxes: 5, run_steps: 16, task_minutes: 120, task_model_calls: 400 };

  it("reads, updates and clears tenant limit overrides", async () => {
    const { tenant, registry, admin } = await tenantLimitFixture();
    const defaults = tenantLimitDefaults;
    expect(await admin("GET")).toMatchObject({ status: 200, limits: defaults, overrides: {}, defaults, least: { run_steps: 1, task_minutes: 5, task_model_calls: 1, scope_active_tasks: 0 }, most: { scope_active_tasks: 50, task_minutes: 480 } });
    // Set by figure; those not named stay as they are.
    expect((await admin("PUT", { scope_active_tasks: 1, tenant_daily_tokens: 30_000_000 })).limits).toEqual({ ...defaults, scope_active_tasks: 1, tenant_daily_tokens: 30_000_000 });
    expect((await admin("PUT", { scope_daily_tokens: 900_000 })).limits).toEqual({ ...defaults, scope_active_tasks: 1, tenant_daily_tokens: 30_000_000, scope_daily_tokens: 900_000 });
    // Which of them were set for this tenant is told apart from what holds by default.
    expect((await admin("GET")).overrides).toEqual({ scope_active_tasks: 1, tenant_daily_tokens: 30_000_000, scope_daily_tokens: 900_000 });
    // The tenant's day: 25 million is within 30.
    expect((await registry.recordUsage(tenant, 25_000_000)).allowed).toBe(true);
    await admin("PUT", { scope_control_daily_tokens: 0 });
    // Back to the default by null; with nothing left set, as if never set.
    expect((await admin("PUT", { scope_daily_tokens: null, scope_control_daily_tokens: null, scope_active_tasks: null, tenant_daily_tokens: null })).limits).toEqual(defaults);
    expect((await registry.recordUsage(tenant, 0)).allowed).toBe(false);
  });

  it("rejects invalid tenant limits and distinguishes store failures from missing tenants", async () => {
    const { tenant, registry, admin } = await tenantLimitFixture();
    const defaults = tenantLimitDefaults;
    await registry.setLimits(tenant, { scope_active_tasks: 1, tenant_daily_tokens: 30_000_000, scope_daily_tokens: 900_000 });
    // Not a limit, not a figure, out of range; a tenant's day too small for a single call to begin: refused as a mistake, and nothing changes.
    for (const bad of [{ run_steps: 0 }, { task_minutes: 4 }, { task_minutes: 481 }, { task_model_calls: 0 }, { scope_tokens: 5 }, { scope_active_tasks: "many" }, { scope_active_tasks: 1.5 }, { scope_active_tasks: -1 }, { tenant_sandboxes: 1_000_000 }, { tenant_daily_tokens: 10_000 }, [], "text"]) expect((await admin("PUT", bad)).status).toBe(400);
    const raw = (path: string, method: string, body?: string) => (workerExports as any).default.fetch(new Request(`https://agent.test/v1/admin/tenants/${path}/limits`, { method, headers: { authorization: "Bearer test-admin" }, ...(body === undefined ? {} : { body }) }));
    // A body that cannot be read, or is nothing: a mistake too, not a change of nothing.
    expect((await raw(tenant, "PUT", "{not json")).status).toBe(400);
    expect((await raw(tenant, "PUT", "null")).status).toBe(400);
    expect((await admin("GET")).limits).toEqual({ ...defaults, scope_active_tasks: 1, tenant_daily_tokens: 30_000_000, scope_daily_tokens: 900_000 });
    // What is kept cannot be read: that is something going wrong here, not a mistake in a change that is well formed.
    await runInDurableObject(registry, (_i: unknown, state: DurableObjectState) => void state.storage.sql.exec("ALTER TABLE tenant_limits RENAME TO tenant_limits_away"));
    try {
      expect((await raw(tenant, "PUT", JSON.stringify({ scope_active_tasks: 2 }))).status).toBeGreaterThanOrEqual(500);
    } finally {
      await runInDurableObject(registry, (_i: unknown, state: DurableObjectState) => void state.storage.sql.exec("ALTER TABLE tenant_limits_away RENAME TO tenant_limits"));
    }
    expect((await admin("GET")).limits).toEqual({ ...defaults, scope_active_tasks: 1, tenant_daily_tokens: 30_000_000, scope_daily_tokens: 900_000 });
    // A tenant there is none of: not found, to read or to set.
    expect((await raw("no-such-tenant", "GET")).status).toBe(404);
    expect((await raw("no-such-tenant", "PUT", "{}")).status).toBe(404);
  });

  it("enforces tenant limits on runs, task slots and daily usage", async () => {
    await reset(); // This scenario checks globally keyed task slots and usage counters.
    const { tenant, registry, stub, admin } = await tenantLimitFixture();
    await registry.setLimits(tenant, { scope_active_tasks: 1, tenant_daily_tokens: 30_000_000, scope_daily_tokens: 900_000 });
    // The scope goes by them from its next call to the model: one task under way at a time here.
    model.replies([call("hand_over", { worker: "sandbox", title: "One", brief: "a", continue_from: null, repository: null })], [call("hand_over", { worker: "sandbox", title: "Two", brief: "b", continue_from: null, repository: null })], [say("")]);
    await stub.ingest(message("do two things"));
    await wake(stub);
    const outputs = toolOutputs();
    expect(outputs[0]).toMatchObject({ status: "running" });
    expect(String(outputs[1].error)).toContain("there are already 1 tasks running here");
    expect((await stub.inspect()).limits).toMatchObject({ scope_active_tasks: 1, scope_daily_tokens: 900_000 });
    // No task at all in a scope: said as that, not as tasks to wait for.
    await admin("PUT", { scope_active_tasks: 0 });
    const elsewhere = (env as any).BRAIN.getByName(`${tenant}:user:y`) as any;
    model.replies([call("hand_over", { worker: "sandbox", title: "Three", brief: "c", continue_from: null, repository: null })], [say("")]);
    await elsewhere.ingest(message("do this"));
    await wake(elsewhere);
    expect(String(toolOutputs().at(-1).error)).toContain("the limit set for this place is none");
    await admin("PUT", { scope_active_tasks: 1 });

    // With both daily allowances disabled, even an addressed request with an active task waits without a model call.
    await admin("PUT", { scope_daily_tokens: 0, scope_control_daily_tokens: 0 });
    const asked = modelCalls.length;
    await stub.ingest(message("and another"));
    await wake(stub);
    expect(modelCalls.length).toBe(asked);
    expect((await stub.inspect()).active_run.retry_at).toBeGreaterThan(Date.now() + 60_000);
    expect((await stub.inspect()).limits.scope_daily_tokens).toBe(0);

    // How far one run may go: with a single step, a run that would have gone on to a second is ended as it stands.
    const third = `${tenant}-steps`;
    await registry.createTenant(third, third);
    await registry.setLimits(third, { run_steps: 1 });
    const short = (env as any).BRAIN.getByName(`${third}:user:x`) as any;
    const askedBefore = modelCalls.length;
    model.replies([call("send_message", { text: "one" })], [call("send_message", { text: "two" })], [say("")]);
    await short.ingest(message("go on"));
    await wake(short);
    expect(modelCalls.length - askedBefore).toBe(1);
    expect((await short.inspect()).limits.run_steps).toBe(1);
    expect((await short.inspect()).runs[0].status).not.toBe("running");
    // A place is held until a time fixed as it is taken: as long as the task may run and an hour more, and never less than three hours.
    const when = async (id: string) => (await runInDurableObject(registry, (_i: unknown, state: DurableObjectState) => state.storage.sql.exec("SELECT taken_at, until FROM task_slots WHERE task_id = ?", id).toArray()))[0] as { taken_at: number; until: number };
    expect(await registry.acquireTaskSlot(third, "t-long", 480 * 60_000)).toBe(true);
    expect((await when("t-long")).until - (await when("t-long")).taken_at).toBe(540 * 60_000);
    expect(await registry.acquireTaskSlot(third, "t-short", 5 * 60_000)).toBe(true);
    expect((await when("t-short")).until - (await when("t-short")).taken_at).toBe(180 * 60_000);
    // The tenant's limit lowered afterwards does not give away the place of the task taken under the longer time.
    await registry.setLimits(third, { task_minutes: 5 });
    await runInDurableObject(registry, (_i: unknown, state: DurableObjectState) => void state.storage.sql.exec("UPDATE task_slots SET taken_at = taken_at - ?, until = until - ? WHERE task_id IN ('t-long', 't-short')", 200 * 60_000, 200 * 60_000));
    expect(await registry.acquireTaskSlot(third, "t-new")).toBe(true);
    expect(await when("t-long")).toBeDefined();
    expect(await when("t-short")).toBeUndefined();

    // No sandbox at all for the tenant: a place cannot be had.
    await admin("PUT", { tenant_sandboxes: 0 });
    expect(await registry.acquireTaskSlot(tenant, "t-x")).toBe(false);
    // A place taken more than once for one task, with a giving back in between: each taking has a lease, and a giving back that
    // arrives late (after the place was given back and taken afresh) removes nothing; without a lease, whatever is there is given back.
    const fourth = third;
    expect(await registry.acquireTaskSlot(fourth, "t-lease", undefined, "L1")).toBe(true);
    await registry.releaseTaskSlot("t-lease", "L1");
    expect(await registry.acquireTaskSlot(fourth, "t-lease", undefined, "L2")).toBe(true);
    await registry.releaseTaskSlot("t-lease", "L1");
    // Still held under L2: asking again for it finds it, and takes no second place.
    expect(await runInDurableObject(registry, (_i: unknown, state: DurableObjectState) => state.storage.sql.exec("SELECT lease FROM task_slots WHERE task_id = 't-lease'").toArray())).toEqual([{ lease: "L2" }]);
    await registry.releaseTaskSlot("t-lease", "L2");
    expect(await runInDurableObject(registry, (_i: unknown, state: DurableObjectState) => state.storage.sql.exec("SELECT 1 FROM task_slots WHERE task_id = 't-lease'").toArray())).toEqual([]);
    // An asking for a taking that was given back, arriving late: takes nothing, whether or not a place has been taken since.
    expect(await registry.acquireTaskSlot(fourth, "t-lease", undefined, "L2")).toBe(false);
    expect(await runInDurableObject(registry, (_i: unknown, state: DurableObjectState) => state.storage.sql.exec("SELECT 1 FROM task_slots WHERE task_id = 't-lease'").toArray())).toEqual([]);
    expect(await registry.acquireTaskSlot(fourth, "t-lease", undefined, "L3")).toBe(true);
    expect(await registry.acquireTaskSlot(fourth, "t-lease", undefined, "L1")).toBe(false);
    expect(await registry.acquireTaskSlot(fourth, "t-lease", undefined, "L3")).toBe(true);
    expect(await runInDurableObject(registry, (_i: unknown, state: DurableObjectState) => state.storage.sql.exec("SELECT lease FROM task_slots WHERE task_id = 't-lease'").toArray())).toEqual([{ lease: "L3" }]);
    await registry.releaseTaskSlot("t-lease", "L3");
    expect(await registry.acquireTaskSlot(fourth, "t-lease", undefined, "L3")).toBe(false);
    expect(await registry.acquireTaskSlot(fourth, "t-lease", undefined, "L4")).toBe(true);
    // Given back by the task's id alone, as when it ends or is stopped: that taking is over as well, and another can still be had.
    await registry.releaseTaskSlot("t-lease");
    expect(await registry.acquireTaskSlot(fourth, "t-lease", undefined, "L4")).toBe(false);
    expect(await runInDurableObject(registry, (_i: unknown, state: DurableObjectState) => state.storage.sql.exec("SELECT 1 FROM task_slots WHERE task_id = 't-lease'").toArray())).toEqual([]);
    // One taken without a lease is given back as before, and leaves nothing behind.
    expect(await registry.acquireTaskSlot(fourth, "t-plain")).toBe(true);
    await registry.releaseTaskSlot("t-plain");
    expect(await registry.acquireTaskSlot(fourth, "t-plain")).toBe(true);
    await registry.releaseTaskSlot("t-plain");
    expect(await registry.acquireTaskSlot(fourth, "t-lease", undefined, "L3b")).toBe(true);
    await registry.releaseTaskSlot("t-lease", "L3b");
    // A place held under one lease is not said to be had by an asking under another that was never given back.
    expect(await registry.acquireTaskSlot(fourth, "t-two", undefined, "M1")).toBe(true);
    expect(await registry.acquireTaskSlot(fourth, "t-two", undefined, "M2")).toBe(false);
    expect(await registry.acquireTaskSlot(fourth, "t-two", undefined, "M1")).toBe(true);
    await registry.releaseTaskSlot("t-two");
    expect(await registry.acquireTaskSlot(fourth, "t-lease", undefined, "L5")).toBe(true);
    await registry.releaseTaskSlot("t-lease");
    expect(await runInDurableObject(registry, (_i: unknown, state: DurableObjectState) => state.storage.sql.exec("SELECT 1 FROM task_slots WHERE task_id = 't-lease'").toArray())).toEqual([]);

    // A day of nothing: no call may begin, asked with something to set aside or with nothing ("may another begin?").
    const other = `${tenant}-zero`;
    await registry.createTenant(other, other);
    await registry.setLimits(other, { tenant_daily_tokens: 0 });
    expect((await registry.recordUsage(other, 0)).allowed).toBe(false);
    // A day of exactly one reservation: that one is taken; with the day used up, another may not begin.
    await registry.setLimits(other, { tenant_daily_tokens: 20_000 });
    expect((await registry.recordUsage(other, 0)).allowed).toBe(true);
    expect((await registry.recordUsage(other, 20_000)).allowed).toBe(true);
    expect((await registry.recordUsage(other, 0)).allowed).toBe(false);
    expect((await registry.recordUsage(other, 1)).allowed).toBe(false);
  });
});
