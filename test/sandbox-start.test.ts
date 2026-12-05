import { afterEach, beforeEach, expect, it, describe, vi } from "vitest";
import { openGit } from "./helpers";

beforeEach(() => void openGit());
afterEach(() => vi.restoreAllMocks());

import { TaskSandbox } from "../src/workers/sandbox/task";
import { withPlan } from "./plan-input";
import { sandboxWorker } from "../src/workers/sandbox/worker";
import { lentUnder } from "../src/connectors/github-app";

/**
 * The sandbox task's own part in starting and stopping, on the real class with stand-ins for
 * what it runs on: its storage, its container, and the Brain it reports to. No container runs.
 */
vi.mock("cloudflare:workers", async (original) => ({
  ...(await original<typeof import("cloudflare:workers")>()),
  DurableObject: class {
    constructor(
      public ctx: unknown,
      public env: unknown,
    ) {}
  },
}));
/** What the connector that lends a person's authorisation answers, and what it was asked. */
const lending = { asked: [] as { lend: any; task: any }[], answer: (async () => "ghu_person") as () => Promise<string | undefined> };
vi.mock("../src/connectors/github-lend", async (original) => ({
  ...(await original<typeof import("../src/connectors/github-lend")>()),
  lentToken: async (_env: unknown, lend: unknown, task: unknown) => (lending.asked.push({ lend, task }), lending.answer()),
}));
/** What the connector says, check by check, of whether the right a task's files came under stands: "unknown" where it cannot be asked. */
const standing = { answers: [] as ("holds" | "gone" | "unknown" | Promise<"holds" | "gone" | "unknown">)[], asked: 0 };
/** Every time a chat's link was asked about, to lend a task an installation's credential under it. */
const linkAsks: unknown[] = [];
vi.mock("../src/connectors/github-app", async (original) => {
  const real = await original<typeof import("../src/connectors/github-app")>();
  return {
  ...real,
  lentUnder: async (...args: Parameters<typeof real.lentUnder>) => (linkAsks.push(args[2]), real.lentUnder(...args)),
  // (As the real one where a test says nothing.)
  standsUnder: async (...args: Parameters<typeof real.standsUnder>) => {
    if (standing.answers.length === 0) return real.standsUnder(...args);
    standing.asked += 1;
    const answer = await standing.answers.shift()!;
    if (answer === "unknown") throw new Error("whether this chat may still work on that repository could not be found out just now");
    return answer;
  },
  };
});
vi.mock("@cloudflare/sandbox", () => ({
  Files: class {
    // As the real one: making a directory that is there already fails, unless asked to accept it.
    async mkdir(path: string, options?: { recursive?: boolean }) {
      if (backups.there.has(path) && !options?.recursive) throw new Error(`SandboxFileError: mkdir '${path}': File exists (os error 17)`);
      backups.there.add(path);
    }
    async remove() {}
  },
  DirectoryBackup: class {
    constructor(
      _container: unknown,
      _gateway: unknown,
      private where: { prefix: string },
    ) {}
    async intercept() {}
    async restore(record: { id: string }, into: { dir: string }) {
      backups.restored.push({ prefix: this.where.prefix, id: record.id, dir: into.dir });
      // What a workspace holds comes back with it.
      for (const each of [into.dir, `${into.dir}/task`, `${into.dir}/repo`]) backups.there.add(each);
      await restoring.now?.();
    }
    async backup() {
      await backups.whileTaking?.();
      backups.taken += 1;
      return { id: `taken-${backups.taken}` };
    }
    async delete(record: { id: string }) {
      if (backups.deleteFails) throw new Error("storage unavailable");
      backups.deleted.push(record.id);
    }
  },
  DirectoryBackupGateway: class {},
}));

/** What was asked of the store of checkpoints: copies taken, restored (from whose, which, to where) and removed. */
const backups = { taken: 0, restored: [] as { prefix: string; id: string; dir: string }[], deleted: [] as string[], there: new Set<string>(), whileTaking: undefined as (() => Promise<void>) | undefined, deleteFails: false };
/** Something that happens while a checkpoint is being restored, for the fixture that is restoring. */
const restoring: { now?: () => Promise<void> } = {};

function fixture() {
  const records = new Map<string, any>();
  const kv = { get: (key: string) => structuredClone(records.get(key)), put: (key: string, value: unknown) => void records.set(key, structuredClone(value)) };
  /** What the task reported to its Brain, by kind. */
  const reported: string[] = [];
  const background: Promise<unknown>[] = [];
  const ok = async () => {};
  const process = { output: async () => ({ exitCode: 0, stdout: new Uint8Array(), stderr: new Uint8Array() }) };
  const container = {
    running: false,
    images: { sandbox: "image" },
    start() {
      this.running = true;
    },
    async destroy() {
      this.running = false;
    },
    interceptOutboundHttp: ok,
    interceptAllOutboundHttp: ok,
    interceptOutboundHttps: ok,
    setInactivityTimeout: ok,
    exec: async (_argv: string[]) => process,
  };
  // (As the runtime does: what an object does while being made is done before anything else reaches it.)
  const attaching: Promise<unknown>[] = [];
  const ctx = { storage: { kv, setAlarm: ok }, container, blockConcurrencyWhile: (work: () => Promise<unknown>) => (attaching.push(work()), attaching.at(-1)), waitUntil: (work: Promise<unknown>) => void background.push(work), id: { name: "fixture" }, exports: { Outbound: () => ({}), DirectoryBackupGateway: {} } };
  const bodies: any[] = [];
  const env = { BRAIN: { getByName: () => ({ taskEvent: async (_id: string, _seq: number, kind: string, body: unknown) => (bodies.push(body), void reported.push(kind)) }) } };
  restoring.now = undefined;
  Object.assign(standing, { answers: [], asked: 0 });
  Object.assign(backups, { taken: 0, restored: [], deleted: [], there: new Set<string>(), whileTaking: undefined, deleteFails: false });
  const task = new TaskSandbox(ctx as never, env as never);
  // (Started as the worker starts it: with a plan, where the test gives none of its own.)
  const start = task.start.bind(task);
  task.start = (input: Parameters<typeof start>[0]) => start(withPlan(input));
  return {
    task,
    /** The same task as an object made anew over what it keeps, as after its instance was restarted. */
    again: () => new TaskSandbox(ctx as never, env as never),
    /** Once what objects made so far do while being made is done. */
    attached: () => Promise.all(attaching),
    container,
    reported,
    bodies,
    background,
    records,
    process,
    set restoring(what: () => Promise<void>) {
      restoring.now = what;
    },
  };
}

/** A container whose agent has ended as told: what the task reads of its files, and every command it was given. */
function ended(container: { exec: (argv: string[]) => Promise<unknown> }, how: { code: string; events: object[]; head?: string }) {
  const commands: string[][] = [];
  const out = (text: string | undefined) => ({ output: async () => ({ exitCode: text === undefined ? 1 : 0, stdout: new TextEncoder().encode(text ?? ""), stderr: new Uint8Array() }) });
  container.exec = async (argv) => {
    commands.push(argv);
    if (argv[0] === "/usr/bin/git" && argv.includes("HEAD^{commit}")) return out(how.head);
    if (argv[0] !== "tail") return out("");
    const path = argv.at(-1)!;
    return out(path.endsWith("/exit-code") ? how.code : path.endsWith("/events.jsonl") ? how.events.map((each) => JSON.stringify(each)).join("\n") : undefined);
  };
  return commands;
}
const DONE = [{ type: "session", id: "s1" }, { type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }] } }, { type: "agent_settled" }];

describe("a sandbox task that a later one goes on from", () => {
  it("keeps its workspace as it was when it ended well, and hands that out; one that did not end well keeps nothing to go on from", async () => {
    const good = fixture();
    await good.task.start({ id: "fixture", prompt: "hello", brain: "brain", repository: "https://github.com/acme/app" });
    expect(await good.task.snapshot()).toBeNull();
    ended(good.container, { code: "0", events: DONE });
    await good.task.alarm();
    expect(await good.task.status()).toMatchObject({ phase: "succeeded", checkpoint: { record: { id: "taken-1" }, final: true } });
    expect(await good.task.snapshot()).toMatchObject({ record: { id: "taken-1" }, cwd: "/workspace/job/repo", repository: "https://github.com/acme/app" });
    // Not handed out in its last minutes before it is removed.
    const state = good.records.get("state");
    state.finished_at = Date.now() - (24 * 60 * 60_000 - 60_000);
    good.records.set("state", state);
    expect(await good.task.snapshot()).toBeNull();

    // The agent exited cleanly but its last word was an error: the copy taken is put with those to be removed, and nothing is handed out.
    const bad = fixture();
    await bad.task.start({ id: "fixture", prompt: "hello", brain: "brain" });
    ended(bad.container, { code: "0", events: [{ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "model failed", content: [] } }, { type: "agent_settled" }] });
    await bad.task.alarm();
    expect(await bad.task.status()).toMatchObject({ phase: "failed", stale_checkpoints: [{ id: "taken-1" }] });
    expect((await bad.task.status() as any).checkpoint).toBeUndefined();
    expect(await bad.task.snapshot()).toBeNull();

    // One that exited with an error has no copy taken at all.
    const failed = fixture();
    await failed.task.start({ id: "fixture", prompt: "hello", brain: "brain" });
    ended(failed.container, { code: "1", events: [] });
    await failed.task.alarm();
    expect(await failed.task.status()).toMatchObject({ phase: "failed" });
    expect(backups.taken).toBe(0);
  });

  it("starts from what an earlier task left: its workspace brought into this task's own container, nothing fetched, the agent's session carried on with what is asked now", async () => {
    const { task, container } = fixture();
    const commands = ended(container, { code: "0", events: DONE });
    const started = await task.start({ id: "fixture", prompt: "add tests", brain: "brain", seed: { from: "earlier", record: { id: "kept", dir: "/workspace/job" } as never, cwd: "/workspace/job/repo", repository: "https://github.com/acme/app" } });
    expect(started.phase).toBe("running");
    expect(await task.status()).toMatchObject({ phase: "running", follows: "earlier", cwd: "/workspace/job/repo", repository: "https://github.com/acme/app", runs: [{ kind: "follow_up" }] });
    // Read from the earlier task's own place, into this one's workspace.
    expect(backups.restored).toEqual([{ prefix: "tasks/earlier/", id: "kept", dir: "/workspace/job" }]);
    // Nothing is cloned; the agent is started on its earlier session, told that it goes on, with what is asked now.
    const flat = commands.map((each) => each.join(" "));
    expect(flat.some((each) => each.includes("git clone") || each.includes("git fetch"))).toBe(false);
    const launch = flat.find((each) => each.includes("--continue"));
    expect(launch).toBeDefined();
    expect(launch).toContain("add tests");
    expect(launch).toContain("Nothing that was approved then is approved now");
    // Bringing the earlier workspace in used up this task's life: the agent is not started, and the task ends for that.
    const slow = fixture();
    const given = ended(slow.container, { code: "0", events: DONE });
    slow.restoring = async () => {
      const state = slow.records.get("state");
      state.created_at -= 301_000;
      slow.records.set("state", state);
    };
    expect(await slow.task.start({ id: "fixture", prompt: "x", brain: "brain", bounds: { lifetime_ms: 300_000 }, seed: { from: "earlier", record: { id: "kept" } as never, cwd: "/workspace/job/scratch" } })).toMatchObject({ phase: "failed", error: expect.stringContaining("exceeded the maximum lifetime") });
    expect(given.some((each) => each.join(" ").includes("--continue"))).toBe(false);
    Object.assign(backups, { taken: 0, restored: [], deleted: [], there: new Set<string>() });

    // And what it leaves in its turn is its own.
    await task.alarm();
    expect(await task.snapshot()).toMatchObject({ record: { id: "taken-1" }, cwd: "/workspace/job/repo" });
  });
});

describe("a sandbox task that goes on from earlier work in a chat, when whether the chat may still work on it cannot be found out", () => {
  const SEED = { from: "earlier", record: { id: "kept", dir: "/workspace/job" } as never, cwd: "/workspace/job/repo", repository: "https://github.com/acme/app", under: "link:v1" };

  it("does not fail: it waits, the same task, and starts once, by itself, when it can be found out that it may", async () => {
    const { task, container, reported, again } = fixture();
    const commands = ended(container, { code: "0", events: DONE });
    Object.assign(standing, { answers: ["unknown"], asked: 0 });
    const first = await task.start({ id: "fixture", prompt: "go on", brain: "acme:chat:oc_1", seed: SEED } as never);
    expect(first.phase).toBe("starting");
    expect(await task.status()).toMatchObject({ phase: "starting", start_later: 1 });
    // Nothing brought in, nothing run, nothing said to have failed; its container is not kept meanwhile.
    expect(backups.restored).toEqual([]);
    expect(commands.some((each) => each.join(" ").includes("--continue"))).toBe(false);
    expect(reported).not.toContain("failed");
    expect(container.running).toBe(false);
    // Still not known at the next look: still waiting.
    standing.answers = ["unknown"];
    await task.alarm();
    expect(await task.status()).toMatchObject({ phase: "starting", start_later: 2 });
    // Its instance is restarted meanwhile; known now, and it may: started, once, on what the earlier work left, from what it kept.
    const restarted = again();
    standing.answers = ["holds", "holds", "holds"];
    await restarted.alarm();
    expect(await task.status()).toMatchObject({ phase: "running", follows: "earlier" });
    expect(backups.restored).toHaveLength(1);
    expect(commands.filter((each) => each.join(" ").includes("--continue"))).toHaveLength(1);
    await task.alarm();
    expect(commands.filter((each) => each.join(" ").includes("--continue"))).toHaveLength(1);
    expect(reported).not.toContain("failed");
  });

  it("does nothing of its first start again once it has started: a later start from its own checkpoint does not bring the earlier work back", async () => {
    const { task, container, records } = fixture();
    ended(container, { code: "0", events: DONE });
    standing.answers = ["unknown"];
    await task.start({ id: "fixture", prompt: "go on", brain: "acme:chat:oc_1", seed: SEED } as never);
    standing.answers = ["holds", "holds", "holds"];
    await task.alarm();
    expect(await task.status()).toMatchObject({ phase: "running" });
    expect(await task.status()).not.toHaveProperty("start_later");
    expect(records.get("start_input")).toBeNull();
    // Starting again, as when its container is brought back: nothing of the earlier work is brought in again.
    const state = records.get("state");
    records.set("state", { ...state, phase: "starting", starting_since: Date.now() });
    await task.alarm();
    expect(backups.restored).toHaveLength(1);
  });

  it("waits the same where it carries attached messages and no words of them came with this start", async () => {
    const { task, reported } = fixture();
    standing.answers = ["unknown"];
    const first = await task.start({ id: "fixture", prompt: "go on", brain: "acme:chat:oc_1", seed: { ...SEED, material: true }, material: {} } as never);
    expect(first.phase).toBe("starting");
    expect(reported).not.toContain("failed");
  });

  it("is started, from the worker's own entry, under the right the earlier work was done under, where whether that stands cannot be found out just now", async () => {
    const starts: any[] = [];
    const left = { record: { id: "kept", dir: "/workspace/job" }, cwd: "/workspace/job/repo", repository: "https://github.com/acme/core", until: Date.now() + 3_600_000, under: "link:v1" };
    const env = { TASKS: { getByName: (id: string) => (id === "earlier" ? { snapshot: async () => left } : { status: async () => ({ error: "no such task" }), claimed: async () => "none", start: async (input: unknown) => (starts.push(input), { phase: "starting" }) }) } } as never;
    standing.answers = ["unknown"];
    expect(await sandboxWorker.start!(env, { id: "next", brief: "go on", options: {}, brain: "t:chat:oc_1", continue_from: "earlier" } as never)).toEqual({ state: "started" });
    expect(starts.at(-1).seed).toMatchObject({ under: "link:v1" });
    // Found out to be gone: refused, as before.
    standing.answers = ["gone"];
    expect(await sandboxWorker.start!(env, { id: "after", brief: "go on", options: {}, brain: "t:chat:oc_1", continue_from: "earlier" } as never)).toMatchObject({ state: "refused" });
    expect(starts).toHaveLength(1);
  });

  it("is launched once where its launch from a put-off start is under way when the object is made anew", async () => {
    const { task, container, again, attached } = fixture();
    ended(container, { code: "0", events: DONE });
    const launches: string[][] = [];
    let release = () => {};
    const given = container.exec;
    // The agent's launch is taken by the container, and its answer has not come back.
    container.exec = async (argv: string[]) => {
      if (argv.join(" ").includes("--continue")) {
        launches.push(argv);
        await new Promise<void>((done) => (release = done));
      }
      return given(argv);
    };
    standing.answers = ["unknown"];
    await task.start({ id: "fixture", prompt: "go on", brain: "acme:chat:oc_1", seed: SEED } as never);
    standing.answers = ["holds", "holds", "holds"];
    const first = task.alarm();
    for (let i = 0; i < 50 && launches.length === 0; i++) await new Promise((done) => setTimeout(done, 1));
    expect(launches).toHaveLength(1);
    // Made anew meanwhile, over what it keeps, with its container still running; its alarm comes.
    // (Whether the chat may work on it is known by now, and it may, however often it is asked.)
    standing.answers = ["holds", "holds", "holds", "holds"];
    const made = again();
    await attached();
    await made.alarm();
    expect(launches).toHaveLength(1);
    release();
    await first;
    expect(launches).toHaveLength(1);
    expect(backups.restored).toHaveLength(1);
  });

  it("brings up no container while it waits, and brings it up again from nothing for each attempt", async () => {
    const { task, container } = fixture();
    ended(container, { code: "0", events: DONE });
    let started = 0;
    const start = container.start.bind(container);
    container.start = () => (started++, start());
    standing.answers = ["unknown"];
    await task.start({ id: "fixture", prompt: "go on", brain: "acme:chat:oc_1", seed: SEED } as never);
    for (let i = 0; i < 3; i++) {
      standing.answers = ["unknown"];
      await task.alarm();
    }
    expect(started).toBe(0);
    expect(await task.status()).toMatchObject({ phase: "starting", start_later: 4 });
    // Known, and it may, at the second check, after a container came up: it waits again, and the next attempt starts from a fresh one.
    standing.answers = ["holds", "unknown"];
    await task.alarm();
    expect(started).toBe(1);
    expect(container.running).toBe(false);
    container.running = true;
    standing.answers = ["holds", "holds", "holds"];
    await task.alarm();
    expect(started).toBe(2);
    expect(await task.status()).toMatchObject({ phase: "running" });
  });

  it("still waits where the object is made anew while its container was being removed after the check failed", async () => {
    const { task, container, again, attached } = fixture();
    ended(container, { code: "0", events: DONE });
    // Removing the container takes effect, and its answer never comes back.
    const destroy = container.destroy.bind(container);
    container.destroy = async () => (await destroy(), new Promise<void>(() => {}));
    standing.answers = ["holds", "unknown"];
    void task.start({ id: "fixture", prompt: "go on", brain: "acme:chat:oc_1", seed: SEED } as never);
    for (let i = 0; i < 50 && container.running !== false; i++) await new Promise((done) => setTimeout(done, 1));
    await new Promise((done) => setTimeout(done, 5));
    expect(await task.status()).toMatchObject({ phase: "starting", start_later: 1 });
    // Made anew: it is started, once it may be, from a fresh container.
    container.destroy = destroy;
    const made = again();
    await attached();
    standing.answers = ["holds", "holds", "holds"];
    await made.alarm();
    expect(await made.status()).toMatchObject({ phase: "running" });
  });

  it("goes no further, and leaves nothing running, where it was cancelled while a check was being answered", async () => {
    const { task, container } = fixture();
    ended(container, { code: "0", events: DONE });
    let started = 0;
    const start = container.start.bind(container);
    container.start = () => (started++, start());
    let answer = (_: "holds") => {};
    standing.answers = [new Promise((done) => (answer = done))];
    const starting = task.start({ id: "fixture", prompt: "go on", brain: "acme:chat:oc_1", seed: SEED } as never);
    await new Promise((done) => setTimeout(done, 5));
    await task.cancel();
    standing.answers = ["holds", "holds"];
    answer("holds");
    await starting;
    expect(await task.status()).toMatchObject({ phase: "cancelled" });
    expect(started).toBe(0);
    expect(backups.restored).toEqual([]);
    expect(container.running).toBe(false);
  });

  it("has, for each attempt, the time a start may take: one that hangs ends for that", async () => {
    const { task, records } = fixture();
    standing.answers = ["unknown"];
    await task.start({ id: "fixture", prompt: "go on", brain: "acme:chat:oc_1", seed: SEED } as never);
    // An attempt under way that has hung (the object brought it up, and it never came back).
    records.set("start_input", null);
    const state = records.get("state");
    records.set("state", { ...state, starting_since: Date.now() - 301_000 });
    await task.alarm();
    expect(await task.status()).toMatchObject({ phase: "failed", error: "startup did not finish in time" });
  });

  it("fails as before where words of attached messages came with this start, keeping none of them", async () => {
    const { task, records, reported } = fixture();
    standing.answers = ["unknown"];
    const first = await task.start({ id: "fixture", prompt: "go on", brain: "acme:chat:oc_1", seed: SEED, material: { text: "Ann: 保存按钮没反应" } } as never);
    expect(first.phase).toBe("failed");
    expect(reported).toContain("failed");
    expect(records.get("start_input")).toBeUndefined();
    expect(await task.status()).not.toHaveProperty("start_later");
  });

  it("stops, as before, once it is found out that the chat may no longer work on it", async () => {
    const { task, container, reported } = fixture();
    const commands = ended(container, { code: "0", events: DONE });
    Object.assign(standing, { answers: ["unknown"], asked: 0 });
    await task.start({ id: "fixture", prompt: "go on", brain: "acme:chat:oc_1", seed: SEED } as never);
    standing.answers = ["gone"];
    await task.alarm();
    expect(await task.status()).toMatchObject({ phase: "failed", error: expect.stringContaining("no longer let work on the repository") });
    expect(reported).toContain("failed");
    expect(backups.restored).toEqual([]);
    expect(commands.some((each) => each.join(" ").includes("--continue"))).toBe(false);
  });

  it("waits no longer than its life", async () => {
    const { task, records } = fixture();
    Object.assign(standing, { answers: ["unknown"], asked: 0 });
    await task.start({ id: "fixture", prompt: "go on", brain: "acme:chat:oc_1", bounds: { lifetime_ms: 300_000 }, seed: SEED } as never);
    const state = records.get("state");
    state.created_at -= 301_000;
    records.set("state", state);
    standing.answers = ["holds", "holds", "holds"];
    await task.alarm();
    expect(await task.status()).toMatchObject({ phase: "failed", error: "exceeded the maximum lifetime" });
    expect(backups.restored).toEqual([]);
  });
});

describe("a sandbox task stopped while its last copy was being taken", () => {
  it("writes the copy down as one to remove, and keeps it written down when removing it fails", async () => {
    const { task, container, records } = fixture();
    await task.start({ id: "fixture", prompt: "hello", brain: "brain" });
    ended(container, { code: "0", events: DONE });
    backups.whileTaking = async () => void (await task.cancel());
    backups.deleteFails = true;
    await task.alarm();
    expect(records.get("state")).toMatchObject({ phase: "cancelled", stale_checkpoints: [{ id: "taken-1" }] });
    expect(backups.deleted).toEqual([]);
  });
});

describe("a sandbox task whose agent ended just inside its life", () => {
  it("is not ended for its life while what it left is being copied, and the copy is taken once", async () => {
    const { task, container, records } = fixture();
    await task.start({ id: "fixture", prompt: "hello", brain: "brain", bounds: { lifetime_ms: 300_000 } });
    ended(container, { code: "0", events: DONE });
    backups.whileTaking = async () => {
      backups.whileTaking = undefined;
      // Its life runs out during the copying, and the watchdog comes round.
      const state = records.get("state");
      state.created_at = Date.now() - 301_000;
      records.set("state", state);
      await task.alarm();
      expect(records.get("state").phase).toBe("running");
    };
    await task.alarm();
    expect(records.get("state")).toMatchObject({ phase: "succeeded", checkpoint: { final: true } });
    expect(backups.taken).toBe(1);
  });
});

describe("a sandbox task started again from a checkpoint while its earlier run's ending was being read", () => {
  it("is not ended by that earlier ending: the run it has now goes on, and the copy taken of the old one is put with those to remove", async () => {
    const { task, container, records } = fixture();
    await task.start({ id: "fixture", prompt: "hello", brain: "brain" });
    ended(container, { code: "0", events: DONE });
    backups.whileTaking = async () => {
      // The container was lost and the task brought back meanwhile: it has a new run now.
      const state = records.get("state");
      state.recoveries += 1;
      state.runs.push({ kind: "resume", started_at: Date.now() });
      records.set("state", state);
    };
    backups.deleteFails = true;
    let later: Promise<unknown> | undefined;
    const first = backups.whileTaking;
    backups.whileTaking = async () => {
      await first!();
      // The new run ends well while the old one's copy is still being taken: its ending is its own, and is settled.
      backups.whileTaking = undefined;
      later = task.callback("exit", records.get("state").token, {});
      await later;
      expect(records.get("state")).toMatchObject({ phase: "succeeded", checkpoint: { final: true } });
    };
    await task.callback("exit", records.get("state").token, {});
    expect(later).toBeDefined();
    expect(records.get("state")).toMatchObject({ phase: "succeeded", checkpoint: { final: true }, stale_checkpoints: [{ id: "taken-2" }] });
  });

  it("is left running when the earlier ending comes back and nothing else has happened", async () => {
    const { task, container, records } = fixture();
    await task.start({ id: "fixture", prompt: "hello", brain: "brain" });
    ended(container, { code: "0", events: DONE });
    backups.whileTaking = async () => {
      const state = records.get("state");
      state.recoveries += 1;
      state.runs.push({ kind: "resume", started_at: Date.now() });
      records.set("state", state);
    };
    backups.deleteFails = true;
    await task.callback("exit", records.get("state").token, {});
    const now = records.get("state");
    expect(now.phase).toBe("running");
    expect(now.runs.at(-1)).toMatchObject({ kind: "resume" });
    expect(now.runs.at(-1).ended_at).toBeUndefined();
    expect(now.checkpoint?.final).toBeUndefined();
    expect(now.stale_checkpoints).toEqual([{ id: "taken-1" }]);
    expect(await task.snapshot()).toBeNull();
  });
});

describe("a sandbox task that is told something while it is at work", () => {
  /** As the agent's process would fetch: what it holds, and whether this is its last fetch. */
  const fetch = (it: ReturnType<typeof fixture>, have: string[], final = false, run?: string) => {
    const state = it.records.get("state");
    return it.task.callback("notes", state.token, { run: run ?? state.run, have, final }) as Promise<{ ok: boolean; notes?: { id: string; text: string }[] }>;
  };

  it("takes it, hands it to the agent's process as often as that asks while its session does not hold it, and says the same to the same note again", async () => {
    const it = fixture();
    await it.task.start({ id: "fixture", prompt: "hello", brain: "brain" });
    const run = it.records.get("state").run;
    expect(typeof run).toBe("string");
    // The process was given which run it is.
    expect(await it.task.tell({ id: "n1", text: "also the footer" })).toEqual({ state: "taken" });
    expect(await it.task.tell({ id: "n1", text: "also the footer" })).toEqual({ state: "taken" });
    expect(it.records.get("state").notes).toHaveLength(1);
    // Fetched, and the answer lost: fetched again, it is there still.
    expect(await fetch(it, [])).toEqual({ ok: true, notes: [{ id: "n1", text: "also the footer" }] });
    expect(await fetch(it, [])).toEqual({ ok: true, notes: [{ id: "n1", text: "also the footer" }] });
    expect(it.records.get("state").notes[0].held).toBeUndefined();
    // Its session holds it: not given again, and known to have reached the session.
    expect(await fetch(it, ["n1"])).toEqual({ ok: true, notes: [] });
    expect(it.records.get("state").notes[0].held).toBe(run);
    // The fetching leaves no trace in the record of what happened to the task.
    expect(it.records.get("state").inbox.some((entry: any) => entry.kind === "notes")).toBe(false);
    // Too long, or too many: turned away as that, with nothing dropped to make room.
    expect(await it.task.tell({ id: "long", text: "x".repeat(4_001) })).toMatchObject({ state: "refused", error: expect.stringContaining("too long") });
    for (let n = 2; n <= 20; n++) await it.task.tell({ id: `n${n}`, text: "more" });
    expect(await it.task.tell({ id: "n21", text: "more" })).toMatchObject({ state: "refused", error: expect.stringContaining("put anything more after it") });
    expect(it.records.get("state").notes).toHaveLength(20);
  });

  it("closes at the last fetch that has nothing to give, and not before: what comes first is given, what comes after is told that no more is taken", async () => {
    const it = fixture();
    await it.task.start({ id: "fixture", prompt: "hello", brain: "brain" });
    // A last fetch that has something to give does not close.
    await it.task.tell({ id: "a", text: "A" });
    expect(await fetch(it, [], true)).toEqual({ ok: true, notes: [{ id: "a", text: "A" }] });
    expect(await it.task.tell({ id: "b", text: "B" })).toEqual({ state: "taken" });
    // The answer with A was lost and the last fetch comes again: A and B, still open.
    expect((await fetch(it, [], true)).notes?.map((note) => note.id)).toEqual(["a", "b"]);
    // Both are in the session and nothing is left: closed. What comes now is told so, the same each time.
    expect(await fetch(it, ["a", "b"], true)).toEqual({ ok: true, notes: [] });
    expect(await it.task.tell({ id: "c", text: "C" })).toEqual({ state: "closed" });
    expect(await it.task.tell({ id: "c", text: "C" })).toEqual({ state: "closed" });
    expect(await it.task.tell({ id: "a", text: "A" })).toEqual({ state: "taken" });
    expect(it.records.get("state").notes.map((note: any) => note.id)).toEqual(["a", "b"]);
  });

  it("answers only the process that is the task's now: one from before a recovery is given nothing and closes nothing; while it is being brought back, notes are taken", async () => {
    const it = fixture();
    await it.task.start({ id: "fixture", prompt: "hello", brain: "brain" });
    const old = it.records.get("state").run;
    await it.task.tell({ id: "a", text: "A" });
    // Its container is lost and it is being brought back: said meanwhile, taken.
    const state = it.records.get("state");
    state.phase = "starting";
    state.run = "the-new-run";
    it.records.set("state", state);
    expect(await it.task.tell({ id: "b", text: "B" })).toEqual({ state: "taken" });
    // The old process's last fetch comes late: nothing for it, and the run is not closed by it.
    expect(await fetch(it, ["a", "b"], true, old)).toEqual({ ok: false });
    expect(it.records.get("state").notes_closed).toBeUndefined();
    expect(await it.task.tell({ id: "c", text: "C" })).toEqual({ state: "taken" });
    // The new process, from a copy of the session that held A only: B and C.
    state.phase = "running";
    it.records.set("state", { ...it.records.get("state"), phase: "running" });
    expect((await fetch(it, ["a"])).notes?.map((note) => note.id)).toEqual(["b", "c"]);
  });

  it("does not hand out a note at the last fetch when the task has no step left to take: it ends as it was going to, and says the note was not read", async () => {
    const it = fixture();
    await it.task.start({ id: "fixture", prompt: "hello", brain: "brain", bounds: { model_calls: 3 } });
    it.records.set("state", { ...it.records.get("state"), model_calls: 3 });
    await it.task.tell({ id: "late", text: "one more thing" });
    // Not at a fetch after a step either: bringing it in would make the agent take a step it cannot take.
    expect(await fetch(it, [])).toEqual({ ok: true, notes: [] });
    expect(it.records.get("state").notes_closed).toBeUndefined();
    expect(await fetch(it, [], true)).toEqual({ ok: true, notes: [] });
    expect(await it.task.tell({ id: "later", text: "x" })).toEqual({ state: "closed" });
    ended(it.container, { code: "0", events: DONE });
    await it.task.alarm();
    await Promise.all(it.background);
    expect(await it.task.status()).toMatchObject({ phase: "succeeded" });
    expect(it.bodies.at(-1)).toMatchObject({ text: "done", notes_not_read: [{ id: "late", at: expect.any(Number) }] });
    // What was said stays with the task: only that something was, and when, goes out with the ending.
    expect(JSON.stringify(it.bodies.at(-1))).not.toContain("one more thing");
  });

  it("is closed as soon as its process is known to have exited, before the last copy is taken; and whatever its ending, says which notes were not read", async () => {
    const it = fixture();
    await it.task.start({ id: "fixture", prompt: "hello", brain: "brain" });
    await it.task.tell({ id: "read", text: "seen" });
    await fetch(it, ["read"]);
    await it.task.tell({ id: "unread", text: "never fetched" });
    ended(it.container, { code: "0", events: DONE });
    let during: unknown;
    backups.whileTaking = async () => {
      during = await it.task.tell({ id: "during", text: "said while the copy was taken" });
    };
    await it.task.alarm();
    await Promise.all(it.background);
    expect(during).toEqual({ state: "closed" });
    expect(it.bodies.at(-1).notes_not_read.map((note: any) => note.id)).toEqual(["unread"]);
    expect(JSON.stringify(it.bodies.at(-1))).not.toContain("never fetched");

    // One that fails says so too.
    const bad = fixture();
    await bad.task.start({ id: "fixture", prompt: "hello", brain: "brain" });
    await bad.task.tell({ id: "x", text: "not reached" });
    ended(bad.container, { code: "1", events: [] });
    await bad.task.alarm();
    await Promise.all(bad.background);
    expect(bad.reported.at(-1)).toBe("failed");
    expect(bad.bodies.at(-1)).toMatchObject({ notes_not_read: [{ id: "x" }] });
    // And one that ended takes no more.
    expect(await bad.task.tell({ id: "y", text: "z" })).toEqual({ state: "closed" });
  });

  it("from the moment it starts being brought back after its container was lost: answers nothing the old process asks, takes notes again, and counts as read only what the new process's session says it holds", async () => {
    const it = fixture();
    await it.task.start({ id: "fixture", prompt: "hello", brain: "brain" });
    const old = it.records.get("state").run;
    await it.task.tell({ id: "a", text: "A" });
    // The old process's session held A, and it made its last fetch: closed for that run.
    expect(await fetch(it, ["a"], true)).toEqual({ ok: true, notes: [] });
    expect(await it.task.tell({ id: "early", text: "x" })).toEqual({ state: "closed" });
    // The container is lost; it is brought back from a checkpoint taken before A was in the session.
    const lost = it.records.get("state");
    lost.checkpoint = { record: { id: "cp" }, at: Date.now() - 60_000, took_ms: 10 };
    it.records.set("state", lost);
    it.container.running = false;
    let during: unknown;
    let late: unknown;
    it.restoring = async () => {
      // While it is being restored: something said is taken; the old process's fetch is not answered.
      during = await it.task.tell({ id: "b", text: "B" });
      late = await fetch(it, ["a", "b"], true, old);
    };
    await it.task.alarm();
    await Promise.all(it.background);
    expect(during).toEqual({ state: "taken" });
    expect(late).toEqual({ ok: false });
    const now = it.records.get("state");
    expect(now.phase).toBe("running");
    expect(now.run).not.toBe(old);
    expect(now.notes_closed).toBeUndefined();
    // The new process's session holds neither: both are handed out. It ends before saying it holds them.
    expect((await fetch(it, [])).notes?.map((note) => note.id)).toEqual(["a", "b"]);
    ended(it.container, { code: "1", events: [] });
    await it.task.alarm();
    await Promise.all(it.background);
    // A was read by the run before; this run's session never said so: it is among those not confirmed.
    expect(it.bodies.at(-1).notes_not_read.map((note: any) => note.id)).toEqual(["a", "b"]);
  });

  it("says what became of a note while its record is kept, and that it cannot say once the record is gone: never that a note it took was not added", async () => {
    const it = fixture();
    await it.task.start({ id: "fixture", prompt: "hello", brain: "brain" });
    await it.task.tell({ id: "a", text: "A" });
    expect(await it.task.told("a")).toBe("taken");
    expect(await it.task.told("never")).toBe("none");
    // Its record is cleared away, as it is a day after it ended.
    it.records.delete("state");
    await expect(it.task.told("a")).rejects.toThrow("no longer kept");
    await expect(it.task.told("never")).rejects.toThrow("no longer kept");
  });

  it("takes nothing for a task that was at work before processes were given runs: its container's process never fetches, so nothing would read it", async () => {
    const it = fixture();
    await it.task.start({ id: "fixture", prompt: "hello", brain: "brain" });
    // As a task started by the version before this one stands when this one is deployed over it.
    const old = it.records.get("state");
    delete old.run;
    delete old.notes_closed;
    it.records.set("state", old);
    expect(await it.task.tell({ id: "a", text: "A" })).toEqual({ state: "closed" });
    expect(it.records.get("state").notes).toBeUndefined();
    // One that is only just being started (and will be given a run) does take.
    it.records.set("state", { ...it.records.get("state"), phase: "starting", notes_refused: [] });
    expect(await it.task.tell({ id: "b", text: "B" })).toEqual({ state: "taken" });
  });

  it("gives the process a run of its own each time it is started, before it is started", async () => {
    const it = fixture();
    const given: (string | undefined)[] = [];
    it.container.exec = async (argv: string[], options?: any) => {
      if (argv[0] === "/bin/sh" && argv.includes("agent")) given.push(options?.env?.TASK_RUN);
      return it.process;
    };
    await it.task.start({ id: "fixture", prompt: "hello", brain: "brain" });
    expect(given).toHaveLength(1);
    expect(given[0]).toBe(it.records.get("state").run);
    expect(given[0]).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe("a sandbox task, started and stopped", () => {
  it("turns away a start that arrives after it was stopped, or asked about and found absent", async () => {
    const stopped = fixture();
    expect(await stopped.task.cancel()).toEqual({ ok: true });
    expect(await stopped.task.start({ id: "fixture", prompt: "hello" })).toMatchObject({ phase: "failed", error: expect.stringContaining("closed before it started") });
    expect(stopped.container.running).toBe(false);

    const asked = fixture();
    expect(await asked.task.claimed()).toBe("none");
    expect((await asked.task.start({ id: "fixture", prompt: "hello" })).phase).toBe("failed");
    expect(asked.container.running).toBe(false);
    // And it stays so, however often it is asked or started.
    expect(await asked.task.claimed()).toBe("none");
    expect((await asked.task.start({ id: "fixture", prompt: "hello" })).phase).toBe("failed");
  });

  it("says that it has a task once it took it, whatever has become of it, also one that failed with an error", async () => {
    const { task, container } = fixture();
    container.exec = async () => {
      throw new Error("set-up failed");
    };
    expect((await task.start({ id: "fixture", prompt: "hello", brain: "brain" })).phase).toBe("failed");
    expect(await task.status()).toMatchObject({ phase: "failed", error: expect.stringContaining("set-up failed") });
    expect(await task.claimed()).toBe("there");
    // The same start asked for again is the same one: it says how it stands and starts nothing.
    expect((await task.start({ id: "fixture", prompt: "hello", brain: "brain" })).phase).toBe("failed");
  });

  it("does not take, for the first time, a start that arrives after the time it was given; one already taken is answered as it stands", async () => {
    const late = fixture();
    expect(await late.task.start({ id: "fixture", prompt: "hello", accept_by: Date.now() - 1 })).toMatchObject({ phase: "failed", error: expect.stringContaining("too late") });
    expect(late.container.running).toBe(false);
    // Closed by that: a start with more time, arriving after, is turned away too.
    expect((await late.task.start({ id: "fixture", prompt: "hello", accept_by: Date.now() + 60_000 })).phase).toBe("failed");

    const taken = fixture();
    expect((await taken.task.start({ id: "fixture", prompt: "hello", accept_by: Date.now() + 60_000 })).phase).toBe("running");
    // The repeat of a start that was taken in time, arriving after that time: the same task, as it stands.
    expect((await taken.task.start({ id: "fixture", prompt: "hello", accept_by: Date.now() - 1 })).phase).toBe("running");
  });

  it("reports a start that fails, as well as answering it", async () => {
    const { task, container, reported, background } = fixture();
    container.exec = async () => {
      throw new Error("set-up failed");
    };
    expect((await task.start({ id: "fixture", prompt: "hello", brain: "brain" })).phase).toBe("failed");
    await Promise.all(background);
    expect(reported).toEqual(["failed"]);
  });

  it("leaves a task as its watchdog ended it, when the launch it was waiting for comes back afterwards", async () => {
    const { task, container, reported, records, process } = fixture();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    container.exec = async (argv) => {
      if (argv[0] === "/bin/sh") {
        entered.resolve();
        await release.promise;
      }
      return process;
    };
    const pending = task.start({ id: "fixture", prompt: "hello", brain: "brain" });
    await entered.promise;
    // It has been starting for longer than it may: the watchdog ends it and reports that.
    const state = records.get("state");
    state.starting_since = Date.now() - 6 * 60_000;
    records.set("state", state);
    await task.alarm();
    expect(reported).toContain("failed");
    expect(((await task.status()) as { phase: string }).phase).toBe("failed");
    // The launch comes back: it does not make the task run after all.
    release.resolve();
    expect((await pending).phase).toBe("failed");
    expect(((await task.status()) as { phase: string }).phase).toBe("failed");
    expect(reported.filter((each) => each === "failed")).toHaveLength(1);
  });

  it("goes by the bounds it was given when it started, and by its own where it was given none", async () => {
    // How often it may ask the model. (Started with no Brain to report to, so nothing else is asked.)
    const bounded = fixture();
    expect((await bounded.task.start({ id: "fixture", prompt: "hello", bounds: { model_calls: 2 } })).phase).toBe("running");
    expect([await bounded.task.countModelCall(), await bounded.task.countModelCall(), await bounded.task.countModelCall()]).toEqual([true, true, false]);
    // The same start asked for again with other bounds: the same task, by the bounds it has.
    await bounded.task.start({ id: "fixture", prompt: "hello", bounds: { model_calls: 99 } });
    expect(await bounded.task.countModelCall()).toBe(false);
    expect(((await bounded.task.status()) as { bounds?: unknown }).bounds).toEqual({ model_calls: 2 });

    // How long it may live: past the time it was given it is ended, though well within the fixed two hours.
    const brief = fixture();
    await brief.task.start({ id: "fixture", prompt: "hello", brain: "brain", bounds: { lifetime_ms: 10 * 60_000 } });
    const state = brief.records.get("state");
    state.created_at = Date.now() - 11 * 60_000;
    brief.records.set("state", state);
    await brief.task.alarm();
    expect(await brief.task.status()).toMatchObject({ phase: "failed", error: "exceeded the maximum lifetime" });

    // Starting again after its container was lost, with its whole life already over: ended for that, however fresh this start is.
    const again = fixture();
    await again.task.start({ id: "fixture", prompt: "hello", brain: "brain", bounds: { lifetime_ms: 5 * 60_000 } });
    const starting = again.records.get("state");
    starting.phase = "starting";
    starting.created_at = Date.now() - 6 * 60_000;
    starting.starting_since = Date.now() - 2 * 60_000;
    again.records.set("state", starting);
    await again.task.alarm();
    expect(await again.task.status()).toMatchObject({ phase: "failed", error: "exceeded the maximum lifetime" });
    expect(await again.task.countModelCall()).toBe(false);

    // Brought back from a checkpoint with a moment of its life left, and the bringing back takes longer than that:
    // it is not started again, no recovery is reported, and no further call to the model is let through.
    const late = fixture();
    await late.task.start({ id: "fixture", prompt: "hello", brain: "brain", bounds: { lifetime_ms: 5 * 60_000 } });
    const lost = late.records.get("state");
    lost.created_at = Date.now() - (5 * 60_000 - 1_000);
    lost.checkpoint = { record: { id: "cp" }, at: Date.now() - 60_000, took_ms: 10 };
    late.records.set("state", lost);
    late.container.running = false;
    const launches: string[] = [];
    late.container.exec = async (argv) => (argv[0] === "/bin/sh" && launches.push("agent"), late.process);
    late.restoring = async () => {
      const state = late.records.get("state");
      state.created_at -= 2_000;
      late.records.set("state", state);
    };
    await late.task.alarm();
    await Promise.all(late.background);
    expect(launches).toEqual([]);
    expect(await late.task.status()).toMatchObject({ phase: "failed", error: "exceeded the maximum lifetime" });
    expect(late.reported).not.toContain("recovered");
    expect(await late.task.countModelCall()).toBe(false);

    // Given none, or nothing that is a bound: its own.
    const plain = fixture();
    await plain.task.start({ id: "fixture", prompt: "hello", bounds: { lifetime_ms: -5, model_calls: 1.5 } as never });
    expect(((await plain.task.status()) as { bounds?: unknown }).bounds).toBeUndefined();
    // Eleven minutes old, it is not ended for its age: whatever its watchdog makes of it, that is not why.
    const old = plain.records.get("state");
    old.created_at = Date.now() - 11 * 60_000;
    plain.records.set("state", old);
    await plain.task.alarm();
    expect(((await plain.task.status()) as { error?: string }).error).not.toBe("exceeded the maximum lifetime");
  });

  it("does not go on to launch a task that was stopped while it was being set up", async () => {
    const { task, container, process } = fixture();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const launched: string[] = [];
    container.exec = async (argv) => {
      if (argv[0] === "git") {
        entered.resolve();
        await release.promise;
      }
      if (argv[0] === "/bin/sh") launched.push("agent");
      return process;
    };
    const pending = task.start({ id: "fixture", prompt: "hello", repository: "https://github.com/acme/app" });
    await entered.promise;
    expect(await task.cancel()).toEqual({ ok: true });
    release.resolve();
    expect((await pending).phase).toBe("cancelled");
    expect(launched).toEqual([]);
    expect(((await task.status()) as { phase: string }).phase).toBe("cancelled");
  });
});

describe("a sandbox task that was lent a person's own authorisation", () => {
  const LEND = { v: 1, kind: "github-person", grant: "g1", tenant: "t", person: "ou_1", connector: "feishu", origin: { app_id: "cli_1", tenant_key: "org" }, session: "private:own", ref: 7, repo: "acme/core", repo_id: 102, installation: "77", account: 5, generation: 1, mark: "m1" };
  const lentTask = async () => {
    const made = fixture();
    lending.asked.length = 0;
    lending.answer = async () => "ghu_person";
    await made.task.start({ id: "fixture", prompt: "look", brain: "t:user:ou_1", requested_by: "ou_1", repository: "https://github.com/acme/core", lend: LEND });
    return made;
  };

  it("goes on from work on several repositories with all of them, read as before (nothing of a chat's link), and with any added beside them", async () => {
    linkAsks.length = 0;
    const earlier = fixture();
    const given = { repository: "https://github.com/acme/core", repositories: ["https://github.com/acme/open"] };
    await earlier.task.start({ id: "earlier-two", prompt: "look", brain: "t:chat:oc_1", ...given });
    ended(earlier.container, { code: "0", events: DONE });
    await earlier.task.alarm();
    const left = (await earlier.task.snapshot()) as any;
    expect(left.others).toEqual(["https://github.com/acme/open"]);
    // Gone on from, by the worker: the others go with it.
    const starts: any[] = [];
    const envOf = (snapshot: unknown) =>
      ({ TASKS: { getByName: (id: string) => (id === "earlier" ? { snapshot: async () => snapshot } : { status: async () => ({ error: "no such task" }), claimed: async () => "none", start: async (input: unknown) => (starts.push(input), { phase: "running" }) }) }, REGISTRY: { getByName: () => ({ chatRepos: async () => [{ repo: "acme/core", version: "v1", app_id: null, tenant_key: null }] }) } }) as never;
    const work = { id: "next-two", brief: "go on", options: {}, brain: "t:chat:oc_1", continue_from: "earlier" };
    expect(await sandboxWorker.start!(envOf(left), work)).toEqual({ state: "started" });
    expect(starts.at(-1).seed.others).toEqual(["https://github.com/acme/open"]);
    // Asked to go on with another list: on every one it had and the one added, each read as before or as anyone would.
    // (It was refused before plans: a plan only gets stricter, so there is nothing a list could take away.)
    expect(await sandboxWorker.start!(envOf(left), { ...work, id: "other-list", options: { repositories: ["https://github.com/acme/else"] } })).toEqual({ state: "started" });
    expect(starts.at(-1)).toMatchObject({ repositories: ["https://github.com/acme/else"], seed: { others: ["https://github.com/acme/open"] }, plan: { repos: { "acme/core": { by: "anyone" }, "acme/open": { by: "anyone" }, "acme/else": { by: "anyone" } } } });
    // The task that goes on: both repositories, still several, so nothing of the chat's link (linked to the first) is asked for.
    const next = fixture();
    ended(next.container, { code: "0", events: DONE });
    await next.task.start({ id: "next-two", prompt: "go on", brain: "t:chat:oc_1", seed: starts.at(-2).seed, plan: starts.at(-2).plan });
    expect(await next.task.repositories()).toEqual(["acme/core", "acme/open"]);
    await next.task.githubToken();
    await next.task.githubFetchToken();
    await next.task.githubReadToken();
    expect(linkAsks).toEqual([]);
    // Work that was lent a person's leaves nothing to go on from, as ever.
    const { task } = await lentTask();
    expect(await task.snapshot()).toMatchObject({ lent: true });
  });

  it("goes on, in the repository's own conversation, under what the work was handed over under, also where its first round read nothing with it", async () => {
    const earlier = fixture();
    Object.assign((earlier.task as any).env, { GITHUB_TOKEN: "dev-token" });
    await earlier.task.start({ id: "own-first", prompt: "look", brain: "t:repo:acme/core", repository: "https://github.com/acme/core" });
    // (A new one in that conversation is lent its credential.)
    const fresh = fixture();
    Object.assign((fresh.task as any).env, { GITHUB_TOKEN: "dev-token" });
    await fresh.task.start({ id: "own-fresh", prompt: "look", brain: "t:repo:acme/core", repository: "https://github.com/acme/core" });
    expect(await fresh.task.githubFetchToken()).toBe("dev-token");
    // The first ends having read with nothing of it.
    ended(earlier.container, { code: "0", events: DONE });
    await earlier.task.alarm();
    const left = (await earlier.task.snapshot()) as any;
    const starts: any[] = [];
    const envOf = (snapshot: unknown) => ({ TASKS: { getByName: (id: string) => (id === "earlier" ? { snapshot: async () => snapshot } : { status: async () => ({ error: "no such task" }), claimed: async () => "none", start: async (input: unknown) => (starts.push(input), { phase: "running" }) }) } }) as never;
    expect(await sandboxWorker.start!(envOf(left), { id: "own-next", brief: "go on", options: {}, brain: "t:repo:acme/core", continue_from: "earlier" } as never)).toEqual({ state: "started" });
    const next = fixture();
    Object.assign((next.task as any).env, { GITHUB_TOKEN: "dev-token" });
    ended(next.container, { code: "0", events: DONE });
    await next.task.start({ id: "own-next", prompt: "go on", brain: "t:repo:acme/core", seed: starts.at(-1).seed, plan: starts.at(-1).plan });
    expect(await next.task.githubFetchToken()).toBe("dev-token");
  });

  it("goes on with every repository the earlier work had, whatever list is given again: replayed, left out or narrowed; one added goes beside them", async () => {
    const left = { record: { id: "kept", dir: "/workspace/job" }, cwd: "/workspace/job/repo", repository: "https://github.com/acme/core", others: ["https://github.com/acme/open"], until: Date.now() + 3_600_000 };
    const starts: any[] = [];
    const envOf = (snapshot: unknown) => ({ TASKS: { getByName: (id: string) => (id === "earlier" ? { snapshot: async () => snapshot } : { status: async () => ({ error: "no such task" }), claimed: async () => "none", start: async (input: unknown) => (starts.push(input), { phase: "running" }) }) } }) as never;
    const both = { seed: { repository: "https://github.com/acme/core", others: ["https://github.com/acme/open"] }, plan: { repos: { "acme/core": { by: "anyone" }, "acme/open": { by: "anyone" } } } };
    // First given as the first and [the first, the other]: the same given again, the first alone (narrowed), or nothing:
    // each goes on with the two, and nothing newly cloned. (Narrowed was refused before plans: a plan never loses one.)
    const options = { repository: "https://github.com/acme/core", repositories: ["https://github.com/acme/core", "https://github.com/acme/open"] };
    for (const [id, given] of [["same-args", options], ["narrowed-args", { ...options, repositories: ["https://github.com/acme/core"] }], ["omitted-args", {}]] as const) {
      expect(await sandboxWorker.start!(envOf(left), { id, brief: "go on", options: given, brain: "t:chat:oc_1", continue_from: "earlier" } as never)).toEqual({ state: "started" });
      expect(starts.at(-1)).toMatchObject(both);
      expect(starts.at(-1).repositories).toBeUndefined();
    }
    // Another added: beside the two, read as anyone would (whether anyone can is the Brain's preparation to find out first).
    expect(await sandboxWorker.start!(envOf(left), { id: "other-args", brief: "go on", options: { ...options, repositories: ["https://github.com/acme/else"] }, brain: "t:chat:oc_1", continue_from: "earlier" } as never)).toEqual({ state: "started" });
    expect(starts.at(-1)).toMatchObject({ repositories: ["https://github.com/acme/else"], plan: { repos: { ...both.plan.repos, "acme/else": { by: "anyone" } } } });
  });

  it("starts anew, lent the asker's, over every repository, where going on needs their authorisation: nothing of what was left goes with it", async () => {
    const starts: any[] = [];
    const envOf = (snapshot: unknown) => ({ TASKS: { getByName: (id: string) => (id === "earlier" ? { snapshot: async () => snapshot } : { status: async () => ({ error: "no such task" }), claimed: async () => "none", start: async (input: unknown) => (starts.push(input), { phase: "running" }) }) } }) as never;
    const lend = { ...LEND, v: 2, brain: "t:user:ou_1", others: [{ repo: "acme/infra", repo_id: 103, installation: "77", ref: 7 }] };
    const work = { brief: "go on", brain: "t:user:ou_1", by: "ou_1", continue_from: "earlier", lend };
    // Earlier work that read with theirs, on two; going on adds a third: started on all three, lent, with no seed.
    // (Refused before plans: nothing is kept of such work.)
    expect(await sandboxWorker.start!(envOf({ lent: true, repositories: ["https://github.com/acme/core", "https://github.com/acme/site"] }), { ...work, id: "anew-lent", options: { repositories: ["https://github.com/acme/infra"] } } as never)).toEqual({ state: "started" });
    expect(starts.at(-1)).toMatchObject({ repository: "https://github.com/acme/core", repositories: ["https://github.com/acme/site", "https://github.com/acme/infra"], lend, plan: { repos: { "acme/core": { by: "person" }, "acme/site": { by: "anyone" }, "acme/infra": { by: "person" } } } });
    expect(starts.at(-1).seed).toBeUndefined();
    // Earlier work read as anyone would, with a private one added (so prepared lent): the same. (Refused before plans.)
    const left = { record: { id: "kept", dir: "/workspace/job" }, cwd: "/workspace/job/repo", repository: "https://github.com/acme/core", until: Date.now() + 3_600_000, plan: { repos: { "acme/core": { by: "anyone" } } } };
    expect(await sandboxWorker.start!(envOf(left), { ...work, id: "anew-added", options: { repositories: ["https://github.com/acme/infra"] } } as never)).toEqual({ state: "started" });
    expect(starts.at(-1)).toMatchObject({ repository: "https://github.com/acme/core", repositories: ["https://github.com/acme/infra"], lend });
    expect(starts.at(-1).seed).toBeUndefined();
    // Earlier work that read with theirs, and nothing lent now (every one public now, as its preparation found): started
    // anew all the same, in an empty sandbox, read as anyone would. (Refused at 4714843: review of 4714843, 4.)
    expect(await sandboxWorker.start!(envOf({ lent: true, repositories: ["https://github.com/acme/core"] }), { ...work, lend: undefined, id: "anew-unlent", options: {} } as never)).toEqual({ state: "started" });
    expect(starts.at(-1)).toMatchObject({ repository: "https://github.com/acme/core", plan: { repos: { "acme/core": { by: "anyone" } } } });
    expect(starts.at(-1).seed).toBeUndefined();
    expect(starts.at(-1).lend).toBeUndefined();
  });

  it("goes on with the first alone, after work on it and another, in a chat linked to the first: never under the link", async () => {
    linkAsks.length = 0;
    const starts: any[] = [];
    const left = { record: { id: "kept", dir: "/workspace/job" }, cwd: "/workspace/job/repo", repository: "https://github.com/acme/core", others: ["https://github.com/acme/open"], until: Date.now() + 3_600_000, under: undefined, plan: { repos: { "acme/core": { by: "anyone" }, "acme/open": { by: "anyone" } } } };
    const env = { TASKS: { getByName: (id: string) => (id === "earlier" ? { snapshot: async () => left } : { status: async () => ({ error: "no such task" }), claimed: async () => "none", start: async (input: unknown) => (starts.push(input), { phase: "running" }) }) } } as never;
    // (Even handed the chat's link by the Brain, as work on that one alone would be.)
    const chat = { v: 1, kind: "github-chat", scope: "t:chat:oc_1", repo: "acme/core", under: "link:v1" };
    expect(await sandboxWorker.start!(env, { id: "first-alone", brief: "go on", options: { repository: "https://github.com/acme/core" }, brain: "t:chat:oc_1", continue_from: "earlier", lend: chat } as never)).toEqual({ state: "started" });
    expect(starts.at(-1).plan).toEqual({ repos: { "acme/core": { by: "anyone" }, "acme/open": { by: "anyone" } } });
    const next = fixture();
    ended(next.container, { code: "0", events: DONE });
    await next.task.start({ ...starts.at(-1), prompt: "go on" });
    expect(await next.task.githubToken()).toBeUndefined();
    expect(await next.task.githubFetchToken()).toBeUndefined();
    expect(await next.task.githubReadToken()).toBeUndefined();
    expect(linkAsks).toEqual([]);
  });

  it("reads work handed over as no one in particular, in a chat, as that for as long as it runs: a link made meanwhile is not taken up", async () => {
    linkAsks.length = 0;
    const { task } = fixture();
    await task.start({ id: "anon", prompt: "look", brain: "t:chat:oc_1", repository: "https://github.com/acme/core" });
    // (The chat is set up for it after the work began.)
    await task.githubToken();
    await task.githubFetchToken();
    await task.githubReadToken();
    expect(linkAsks).toEqual([]);
  });

  it("clones each repository once, whatever case or ending it was given with", async () => {
    const { task, container } = fixture();
    const commands = ended(container, { code: "0", events: DONE });
    await task.start({ id: "once", prompt: "look", brain: "t:chat:oc_1", requested_by: "ou_1", repository: "https://github.com/acme/core", repositories: ["https://github.com/Acme/Core.git", "https://github.com/acme/infra", "https://github.com/ACME/infra.git"] });
    expect(commands.map((each) => each.join(" ")).filter((each) => each.startsWith("git clone"))).toHaveLength(2);
    expect(await task.repositories()).toEqual(["acme/core", "acme/infra"]);
  });

  it("is given several repositories: clones each beside the first, tells the agent where, and reads each with its own credential", async () => {
    const { task, container } = fixture();
    const commands = ended(container, { code: "0", events: DONE });
    lending.asked.length = 0;
    lending.answer = async () => "ghu_person";
    const lend = { ...LEND, v: 2, brain: "t:chat:oc_1", chat: "oc_1", others: [{ repo: "acme/infra", repo_id: 103, installation: "77", ref: 7 }] };
    await task.start({ id: "fixture", prompt: "look", brain: "t:chat:oc_1", requested_by: "ou_1", repository: "https://github.com/acme/core", repositories: ["https://github.com/acme/infra", "https://github.com/acme/open"], lend });
    const flat = commands.map((each) => each.join(" "));
    expect(flat.filter((each) => each.startsWith("git clone"))).toEqual([
      expect.stringMatching(/acme\/core .*\/repo$/),
      expect.stringMatching(/acme\/infra .*\/acme__infra$/),
      expect.stringMatching(/acme\/open .*\/acme__open$/),
    ]);
    expect(flat.find((each) => each.includes("--append-system-prompt"))).toMatch(/acme\/infra at \S+\/acme__infra/);
    expect(await task.repositories()).toEqual(["acme/core", "acme/infra", "acme/open"]);
    // Each lent repository its own token, asked for apart; one lent nothing is read as anyone would; one not given, nothing.
    expect(await task.githubFetchToken("acme/infra")).toBe("ghu_person");
    expect(lending.asked.at(-1)!.task).toMatchObject({ repo: "acme/infra" });
    expect(await task.githubReadToken("acme/infra")).toBe("ghu_person");
    expect(await task.githubFetchToken("acme/open")).toBeUndefined();
    expect(await task.githubReadToken("acme/open")).toBeUndefined();
    expect(await task.githubFetchToken("acme/secret")).toBeUndefined();
  });

  it("picks for each repository, first or not, what it was lent for that one: a public one is read as anyone would, whichever comes first", async () => {
    for (const order of [["open", "core"], ["core", "open"]]) {
      const { task } = fixture();
      lending.asked.length = 0;
      lending.answer = async () => "ghu_person";
      // Lent the person's for acme/core alone; acme/open is public and needs nothing.
      const lend = { ...LEND, v: 2, brain: "t:chat:oc_1", chat: "oc_1" };
      const [first, ...rest] = order.map((name) => `https://github.com/acme/${name}`);
      await task.start({ id: `fixture-${order[0]}`, prompt: "look", brain: "t:chat:oc_1", requested_by: "ou_1", repository: first, repositories: rest, lend });
      expect(await task.githubFetchToken(order[0] === "open" ? undefined : "acme/open"), order.join(",")).toBeUndefined();
      expect(await task.githubFetchToken("acme/open"), order.join(",")).toBeUndefined();
      expect(await task.githubFetchToken(order[0] === "core" ? undefined : "acme/core"), order.join(",")).toBe("ghu_person");
      expect(await task.githubReadToken("acme/open")).toBeUndefined();
      expect(lending.asked.every((each) => each.task.repo === "acme/core")).toBe(true);
    }
  });

  it("lends work lent a person's in a group, on one repository or several, nothing to push with and nothing of the chat's link, also once the chat is linked after it began", async () => {
    linkAsks.length = 0;
    for (const repositories of [undefined, ["https://github.com/acme/infra"]]) {
      const { task } = fixture();
      lending.answer = async () => "ghu_person";
      const lend = { ...LEND, v: 2, brain: "t:chat:oc_linked", chat: "oc_linked" };
      await task.start({ id: `group-lent-${repositories ? 2 : 1}`, prompt: "look", brain: "t:chat:oc_linked", requested_by: "ou_1", repository: "https://github.com/acme/core", ...(repositories ? { repositories } : {}), lend });
      expect(await task.githubToken()).toBeUndefined();
      expect(await task.githubToken()).toBeUndefined();
      await task.githubFetchToken();
      await task.githubReadToken();
    }
    expect(linkAsks).toEqual([]);
  });

  it("never lends work on several repositories a chat's link credential, nor work lent a person's, whatever the chat is set up for", async () => {
    linkAsks.length = 0;
    const plain = fixture();
    await plain.task.start({ id: "several", brain: "t:chat:oc_1", requested_by: "ou_1", repository: "https://github.com/acme/core", repositories: ["https://github.com/acme/infra"] });
    await plain.task.githubFetchToken();
    await plain.task.githubReadToken();
    await plain.task.githubToken();
    const { task } = await lentTask();
    await task.githubToken();
    await task.githubReadToken("acme/other");
    expect(linkAsks).toEqual([]);
  });

  it("reads with what the connector hands it for each request, keeps none of it, and is lent nothing else by that", async () => {
    const { task, records } = await lentTask();
    expect(await task.githubFetchToken()).toBe("ghu_person");
    expect(await task.githubFetchToken()).toBe("ghu_person");
    // Asked each time, with the record as it was kept and which work this is.
    expect(lending.asked).toEqual([1, 2].map(() => ({ lend: LEND, task: { id: "fixture", brain: "t:user:ou_1", repo: "acme/core" } })));
    expect(JSON.stringify([...records.values()])).not.toContain("ghu_person");
    // How it stands says nothing of what it was lent or by whom.
    expect(JSON.stringify(await task.status())).not.toMatch(/github-person|"lend"|"mark"|requested_by/);
    // A push is lent as ever: not from the person. Reading GitHub's API for that repository is (RFC #170): theirs, asked for apart.
    expect(await task.githubToken()).toBeUndefined();
    expect(await task.githubReadToken()).toBe("ghu_person");
    expect(lending.asked).toHaveLength(3);
    // No longer to be had, or it cannot be asked: the read is not to be made at all (which is not "none, as a stranger").
    lending.answer = async () => undefined;
    expect(await task.githubFetchToken()).toBe(false);
    lending.answer = async () => Promise.reject(new Error("unreachable"));
    expect(await task.githubFetchToken()).toBe(false);
    // A task that was lent nothing is as ever: none, and the connector is not asked.
    const plain = fixture();
    await plain.task.start({ id: "fixture", prompt: "look", brain: "t:user:ou_1", repository: "https://github.com/acme/core" });
    lending.asked.length = 0;
    expect(await plain.task.githubFetchToken()).toBeUndefined();
    expect(lending.asked).toEqual([]);
  });

  it("is not started with a record it cannot read", async () => {
    for (const lend of [null, {}, { ...LEND, v: 2 }, { ...LEND, mark: "" }, { ...LEND, installation: undefined }, { ...LEND, repo_id: "102" }]) {
      const { task } = fixture();
      expect(await task.start({ id: "fixture", prompt: "look", brain: "t:user:ou_1", repository: "https://github.com/acme/core", lend }), JSON.stringify(lend)).toMatchObject({ phase: "failed" });
      expect(await task.status()).toEqual({ error: "no such task" });
      // And never under that id after.
      expect(await task.start({ id: "fixture", prompt: "look", brain: "t:user:ou_1", repository: "https://github.com/acme/core" })).toMatchObject({ phase: "failed" });
    }
    // Nor lent anything while going on from other work.
    const { task } = fixture();
    expect(await task.start({ id: "fixture", prompt: "look", brain: "t:user:ou_1", lend: LEND, seed: { from: "earlier", record: { id: "kept", dir: "/workspace/job" } as never, cwd: "/workspace/job/repo", repository: "https://github.com/acme/core" } })).toMatchObject({ phase: "failed" });
    expect(await task.status()).toEqual({ error: "no such task" });
    expect(backups.restored).toEqual([]);
  });

  it("has no copy taken of what it read, while it works or when it ends, and leaves nothing to go on from", async () => {
    const { task, container, records, background } = await lentTask();
    // Progress, which is when a copy is taken of other work.
    const state = records.get("state");
    await task.callback("progress", state.token, { message: "reading" }).catch(() => undefined);
    await Promise.all(background);
    expect(backups.taken).toBe(0);
    expect(await task.snapshot()).toMatchObject({ lent: true });
    ended(container, { code: "0", events: DONE });
    await task.alarm();
    expect(await task.status()).toMatchObject({ phase: "succeeded" });
    expect((await task.status() as any).checkpoint).toBeUndefined();
    expect(backups.taken).toBe(0);
    expect(await task.snapshot()).toMatchObject({ lent: true });
  });

  it("ends, saying why, when what it was lent is gone: how it ended is written before its container is discarded, and it reads nothing after", async () => {
    const { task, container, reported, bodies, background, records } = await lentTask();
    expect(container.running).toBe(true);
    let phaseAsDiscarded: string | undefined;
    const destroy = container.destroy.bind(container);
    container.destroy = async () => {
      phaseAsDiscarded = records.get("state").phase;
      await destroy();
    };
    expect(await task.revoked()).toEqual({ ok: true });
    await Promise.all(background);
    expect(phaseAsDiscarded).toBe("failed");
    expect(container.running).toBe(false);
    expect(await task.status()).toMatchObject({ phase: "failed", error: expect.stringContaining("no longer stands") });
    expect(reported).toEqual(["failed"]);
    expect(JSON.stringify(bodies)).toContain("no longer stands");
    expect(await task.githubFetchToken()).toBe(false);
    // Told again: nothing more.
    await task.revoked();
    await Promise.all(background);
    expect(reported).toEqual(["failed"]);

    // One that had ended well already keeps its container a while: that is discarded too, and how it ended stands.
    const done = await lentTask();
    ended(done.container, { code: "0", events: DONE });
    await done.task.alarm();
    done.container.running = true;
    await done.task.revoked();
    expect(done.container.running).toBe(false);
    expect(await done.task.status()).toMatchObject({ phase: "succeeded" });

    // A task that was lent nothing is not touched.
    const plain = fixture();
    await plain.task.start({ id: "fixture", prompt: "look", brain: "t:user:ou_1" });
    await plain.task.revoked();
    expect(plain.container.running).toBe(true);
    expect(await plain.task.status()).toMatchObject({ phase: expect.not.stringMatching(/failed/) });
  });
});

describe.each([40, 64])("the final Git push claim with %i-digit IDs", width => {
  it.each(["unchanged", "new branch", "mixed formats", "zero new ID", "invalid old ID", "history format changed", "request revoked", "lease revoked", "task ended", "task expired", "head moved", "approval withdrawn", "approval expired", "ref changed"])(
    "checks the same held request after preparation: %s", async mode => {
      const { task, records } = fixture();
      const repo = "acme/core";
      const otherWidth = width === 40 ? 64 : 40;
      const old = (mode === "new branch" ? "0" : "a").repeat(width), next = "b".repeat(width);
      const ref = { ref: "refs/heads/topic", old, new: next };
      await task.start({ id: "fixture", prompt: "work", repository: "https://github.com/" + repo, brain: "t:user:ou_1" });
      records.set("state", { ...records.get("state"), branches: { [repo]: "topic" } });
      const held = "one-held-push";
      expect((await task.authorize(held, "git_push", repo, [ref], "prepare")).state).toBe("pending");
      expect((await task.answer("allow", "approved", records.get("state").pending.id)).ok).toBe(true);
      expect((await task.authorize(held, "git_push", repo, [ref], "prepare")).state).toBe("allow");

      // Change the owner after the request was approved, as the last remote read is in flight.
      let lease = true, basis = true;
      vi.spyOn(task, "pushToken").mockImplementation(async () => lease ? "fixture-token" : false);
      Object.assign((task as any).env, { BRAIN: { getByName: () => ({ delegationLive: async () => basis }) } });
      vi.spyOn(globalThis, "fetch").mockImplementation(async input => {
        expect(String(input)).toBe("https://api.github.com/repos/acme/core/git/ref/heads/topic");
        const state = records.get("state");
        if (mode === "task ended") state.phase = "cancelled";
        if (mode === "task expired") state.created_at = 0;
        if (mode === "approval withdrawn") delete state.grants[held];
        if (mode === "approval expired" && state.grants[held]) state.grants[held].until = 0;
        if (mode === "request revoked") basis = false;
        if (mode === "lease revoked") lease = false;
        if (mode === "history format changed") state.published = { [repo]: { branch: "topic", sha: "f".repeat(otherWidth) } };
        records.set("state", state);
        if (mode === "new branch") return new Response(null, { status: 404 });
        return Response.json({ ref: ref.ref, object: { sha: mode === "head moved" ? "c".repeat(width) : old } });
      });
      const proposed = { ...ref };
      if (mode === "ref changed") proposed.new = "d".repeat(width);
      if (mode === "mixed formats") proposed.new = "d".repeat(otherWidth);
      if (mode === "zero new ID") proposed.new = "0".repeat(width);
      if (mode === "invalid old ID") proposed.old = "x".repeat(width);
      const results = await Promise.all([task.claimPush(held, repo, proposed), task.claimPush(held, repo, proposed)]);
      const tickets = results.filter(r => "ok" in r);
      const allowed = mode === "unchanged" || mode === "new branch";
      expect(tickets).toEqual(allowed ? [{ ok: { token: "fixture-token", attempt: held } }] : []);
      expect(records.get("state").published?.[repo]?.tries ?? {}).toEqual(allowed ? { [held]: next } : {});
      if (["mixed formats", "zero new ID", "invalid old ID", "history format changed"].includes(mode)) expect(records.get("state").grants[held]).toBeDefined();
    });
});

describe("a sandbox task's tally of its searches", () => {
  it("keeps more searches than it can tell apart against the repository they were of: one search of A, then forty of B (review of 9ac9218, 1)", async () => {
    const { task, records } = fixture();
    await task.start({ id: "fixture", prompt: "look", brain: "t:user:ou_1", repository: "https://github.com/acme/a", repositories: ["https://github.com/acme/b"] });
    await task.noteGithubRead("search", 200, { read: true, of: "repo:acme/a x", page: 1, repo: "acme/a" });
    for (let at = 0; at < 41; at++) await task.noteGithubRead("search", 200, { read: true, of: `repo:acme/b q${at}`, page: 1, repo: "acme/b" });
    const search = records.get("state").github_reads.search;
    expect(search.others).toBeUndefined();
    expect(search.others_of).toEqual({ "acme/b": true });
    expect(Object.values(search.each).filter((one: any) => one.repo === "acme/a")).toHaveLength(1);
  });
});

describe("a sandbox task that publishes (docs/design/draft-prs.zh-CN.md)", () => {
  const LEND = { v: 2, kind: "github-person", grant: "g1", tenant: "t", person: "ou_1", connector: "feishu", origin: { app_id: "cli_1", tenant_key: "org" }, session: "private:own", ref: 7, repo: "acme/core", repo_id: 102, installation: "77", account: 5, generation: 1, mark: "m1", brain: "t:user:ou_1", others: [{ repo: "acme/infra", repo_id: 103, installation: "77", ref: 7 }] };
  const plan = { repos: { "acme/core": { by: "person", publish: true }, "acme/infra": { by: "person" }, "acme/site": { by: "anyone" } } };

  it("pushes with the asker's own token, asked for as one that writes, only to what they asked to have changed; to branches under the tenant's prefix, as the agent is told", async () => {
    const made = fixture();
    lending.asked.length = 0;
    lending.answer = async () => "ghu_person";
    await made.task.start({ id: "fixture", prompt: "fix it", brain: "t:user:ou_1", requested_by: "ou_1", repository: "https://github.com/acme/core", repositories: ["https://github.com/acme/infra", "https://github.com/acme/site"], lend: LEND, plan, branch_prefix: "bot-work/", title: "Fix the flaky clock test!", author: { name: "ann", email: "5+ann@users.noreply.github.com" } } as never);
    expect(await made.task.pushToken("acme/core")).toBe("ghu_person");
    expect(lending.asked.at(-1)!.task).toMatchObject({ repo: "acme/core", write: true });
    expect(await made.task.pushToken("acme/infra")).toBeUndefined();
    expect(await made.task.pushToken("acme/site")).toBeUndefined();
    // One branch there, decided now, named for the work: the tenant's prefix, the task's short id, its title.
    expect(await made.task.publishing("acme/core")).toEqual({ branch: "bot-work/fixture-fix-the-flaky-clock-test" });
    expect(await made.task.publishing("acme/infra")).toBeUndefined();
    // Lent theirs and no longer to be had: false, nothing else in its place.
    lending.answer = async () => undefined;
    expect(await made.task.pushToken("acme/core")).toBe(false);
    // What GitHub took goes with what it left, to work that goes on from it.
    const branch = "bot-work/fixture-fix-the-flaky-clock-test";
    const first = await made.task.pushing("acme/core", "b".repeat(40));
    await made.task.pushed("acme/core", first, "ok");
    await expect(made.task.pushing("acme/core", "b".repeat(64))).rejects.toThrow("object format");
    expect(made.records.get("state").published).toEqual({ "acme/core": { branch, sha: "b".repeat(40), sure: true } });
    // Sent, and never heard back from: on record as not known, the branch still where GitHub last said it was.
    const lost = await made.task.pushing("acme/core", "c".repeat(40));
    await made.task.pushed("acme/core", lost, "unknown");
    expect(made.records.get("state").published).toEqual({ "acme/core": { branch, sha: "b".repeat(40), sure: true, unsettled: ["c".repeat(40)] } });
    // The same commit tried again and refused this time: that try ends; the one not known stays, to be asked of GitHub
    // (it may well have been taken) (review of fc786bc, 4).
    const again = await made.task.pushing("acme/core", "c".repeat(40));
    await made.task.pushed("acme/core", again, "ng");
    expect(made.records.get("state").published).toEqual({ "acme/core": { branch, sha: "b".repeat(40), sure: true, unsettled: ["c".repeat(40)] } });
    // Another, taken: the branch is there now; what is not known of before stays not known.
    const next = await made.task.pushing("acme/core", "d".repeat(40));
    await made.task.pushed("acme/core", next, "ok");
    expect(made.records.get("state").published).toEqual({ "acme/core": { branch, sha: "d".repeat(40), sure: true, unsettled: ["c".repeat(40)] } });
    // Its commits are by the person who asked, as GitHub knows them.
    expect(made.records.get("state").author).toEqual({ name: "ann", email: "5+ann@users.noreply.github.com" });
  });

  it("goes on, anew or from what was left, on the same branch in each repository, and may push to no more than the earlier work could (review of f9c58eb, 3 and 4)", async () => {
    const starts: any[] = [];
    const envOf = (snapshot: unknown) => ({ TASKS: { getByName: (id: string) => (id === "earlier" ? { snapshot: async () => snapshot } : { status: async () => ({ error: "no such task" }), claimed: async () => "none", start: async (input: unknown) => (starts.push(input), { phase: "running" }) }) } }) as never;
    const lend = { ...LEND, others: [{ repo: "acme/infra", repo_id: 103, installation: "77", ref: 7 }] };
    const branches = { "acme/core": "agent/first123-fix" };
    // Earlier work read with theirs, which could push to core only; going on, asked to change core and infra: anew,
    // on core's branch again, and infra (which the earlier could only read) still only read.
    const left = { lent: true, repositories: ["https://github.com/acme/core", "https://github.com/acme/infra"], branches, published: { "acme/core": { branch: "agent/first123-fix", sha: "b".repeat(40), sure: true } }, plan: { repos: { "acme/core": { by: "person", publish: true }, "acme/infra": { by: "person" } } } };
    expect(await sandboxWorker.start!(envOf(left), { id: "next", brief: "go on", title: "More", options: { publish: ["https://github.com/acme/core", "https://github.com/acme/infra"] }, brain: "t:user:ou_1", by: "ou_1", continue_from: "earlier", lend } as never)).toEqual({ state: "started" });
    expect(starts.at(-1)).toMatchObject({ branches, plan: { repos: { "acme/core": { by: "person", publish: true }, "acme/infra": { by: "person" } } } });
    expect(starts.at(-1).plan.repos["acme/infra"].publish).toBeUndefined();
    // Earlier work kept as it was before plans said what may be pushed (none on record): nothing of it is pushed to anew.
    expect(await sandboxWorker.start!(envOf({ lent: true, repositories: ["https://github.com/acme/core"] }), { id: "older", brief: "go on", options: { publish: ["https://github.com/acme/core"] }, brain: "t:user:ou_1", by: "ou_1", continue_from: "earlier", lend } as never)).toEqual({ state: "started" });
    expect(starts.at(-1).plan.repos["acme/core"].publish).toBeUndefined();
    // And the task given those branches keeps them.
    const made = fixture();
    lending.answer = async () => "ghu_person";
    await made.task.start({ ...starts[0], id: "fixture", prompt: "go on" });
    expect(await made.task.publishing("acme/core")).toEqual({ branch: "agent/first123-fix" });
  });

  it("gives a task from before branches were decided its branch once, the first time it pushes, and keeps it (review of d14f3f7)", async () => {
    const own = fixture();
    Object.assign((own.task as any).env, { GITHUB_TOKEN: "dev-token" });
    await own.task.start({ id: "fixture", prompt: "fix it", brain: "t:repo:acme/core", repository: "https://github.com/acme/core" });
    delete own.records.get("state").branches;
    const first = await own.task.publishing("acme/core");
    expect(first).toEqual({ branch: "agent/fixture" });
    expect(own.records.get("state").branches).toEqual({ "acme/core": "agent/fixture" });
    expect(await own.task.publishing("acme/core")).toEqual(first);
  });

  it("keeps pushing work that is all under a tenant's right, each push approved, whatever becomes of anyone's authorisation; and stops work lent someone's once that is taken away, whole (the rule there was)", async () => {
    // Under the repository's own conversation: pushed with the tenant's credential, and revoking anyone's authorisation is nothing to it.
    const own = fixture();
    Object.assign((own.task as any).env, { GITHUB_TOKEN: "dev-token" });
    await own.task.start({ id: "fixture", prompt: "fix it", brain: "t:repo:acme/core", repository: "https://github.com/acme/core" });
    expect(await own.task.pushToken("acme/core")).toBe("dev-token");
    await own.task.revoked();
    expect(await own.task.pushToken("acme/core")).toBe("dev-token");
    expect((await own.task.status()) as any).not.toMatchObject({ phase: "failed" });
    // Lent theirs (with a public one beside it), and taken away: the whole of it stops, and nothing is pushed after.
    const lent = fixture();
    lending.answer = async () => "ghu_person";
    await lent.task.start({ id: "fixture", prompt: "fix it", brain: "t:user:ou_1", requested_by: "ou_1", repository: "https://github.com/acme/core", repositories: ["https://github.com/acme/site"], lend: LEND, plan } as never);
    await lent.task.revoked();
    expect(await lent.task.status()).toMatchObject({ phase: "failed" });
    expect(await lent.task.pushToken("acme/core")).toBe(false);
  });
});

describe("a sandbox task and the tenant's credential for its repository", () => {
  it("reads with one that can only read; where there is no such thing (no App), with the one there is", async () => {
    const { task, records } = fixture();
    await task.start({ id: "fixture", prompt: "look", brain: "t:repo:acme/core", repository: "https://github.com/acme/core" });
    // Local development: one token for everything.
    Object.assign((task as any).env, { GITHUB_TOKEN: "dev-token", REGISTRY: { getByName: () => ({ lendingHolds: async () => true }) } });
    expect(await task.githubFetchToken()).toBe("dev-token");
    // An App: what git reads with is asked for as one that only reads, and where none is to be had, none (never the one that writes).
    Object.assign((task as any).env, { GITHUB_APP_ID: "1" });
    expect(await task.githubFetchToken()).toBeUndefined();
    expect(records.get("state").github_token).toMatchObject({ token: "dev-token" });
  });

  it("keeps, with what it left, under what it worked with such a credential; that is lent on and gone on from only under that same right, however often", async () => {
    const link = (version: string) => ({ repo: "acme/core", version, app_id: null, tenant_key: null });
    let linked = [link("v1")];
    // (gone: after how many more askings the links are none, for a link taken away while a credential is being lent.)
    let gone: number | undefined;
    let instead: typeof linked = [];
    const registryOf = { getByName: () => ({ chatRepos: async () => { const now = linked; if (gone !== undefined && --gone === 0) [linked, gone, instead] = [instead, undefined, []]; return now; }, feishuAppsOf: async () => [], tenantForGithubInstallation: async () => "t", lendingHolds: async (_: string, of: { version: string } | null) => (meanwhile?.(), (meanwhile = undefined), holds) && (!of || linked.some((each) => each.version === of.version)) }) };
    // (holds: what is answered as a credential is about to be handed over, of the link and the installation together.)
    let holds = true;
    // (meanwhile: something that happens just before that is answered.)
    let meanwhile: (() => void) | undefined;
    // A task handed over under a chat's link to its repository reads with the tenant's credential: under that link from then on.
    const made = fixture();
    Object.assign((made.task as any).env, { REGISTRY: registryOf, GITHUB_TOKEN: "dev-token" });
    await made.task.start({ id: "fixture", prompt: "look", brain: "t:chat:oc_1", repository: "https://github.com/acme/core", lend: { v: 1, kind: "github-chat", scope: "t:chat:oc_1", repo: "acme/core", under: "link:v1" } });
    expect(await made.task.githubFetchToken()).toBe("dev-token");
    expect(made.records.get("state").credential_under).toBe("link:v1");
    // The link taken away, or taken away and made anew, while it runs: nothing more is lent, neither what it holds nor anything new, to read or to write.
    for (const now of [[], [link("v2")]]) {
      linked = now;
      expect(await made.task.githubFetchToken()).toBeUndefined();
      expect(await made.task.githubToken()).toBeUndefined();
    }
    // What is asked last of all, of the link and of the installation the credential came from in one, says no: not handed over.
    linked = [link("v1")];
    holds = false;
    expect(await made.task.githubFetchToken()).toBeUndefined();
    holds = true;
    expect(await made.task.githubFetchToken()).toBe("dev-token");
    // Taken away in the moment between its being asked for and its being handed over: not handed over.
    linked = [link("v1")];
    meanwhile = () => (linked = []);
    expect(await made.task.githubFetchToken()).toBeUndefined();
    expect(linked).toEqual([]);
    // What was found out of the chat is good for half a minute from when it was found out. A lending that runs past
    // that, though it began within it: not handed over. The next one finds out anew.
    linked = [link("v1")];
    expect(await made.task.githubFetchToken()).toBe("dev-token");
    const real = Date.now();
    vi.useFakeTimers({ now: real + 20_000, toFake: ["Date"] });
    try {
      expect(await made.task.githubFetchToken()).toBe("dev-token");
      meanwhile = () => vi.setSystemTime(real + 45_000);
      expect(await made.task.githubFetchToken()).toBeUndefined();
      expect(await made.task.githubFetchToken()).toBe("dev-token");
    } finally {
      vi.useRealTimers();
    }
    // (And within one asking: a link taken away while the chat was being asked about is not answered with.)
    linked = [link("v1")];
    gone = 1;
    expect(await lentUnder({ REGISTRY: registryOf } as never, { scope: "t:chat:oc_asked_anew" }, "acme/core")).toBeUndefined();
    linked = [link("v1")];
    expect(await lentUnder({ REGISTRY: registryOf } as never, { scope: "t:chat:oc_1" }, "acme/core")).toBe("link:v1");
    linked = [link("v1")];
    expect(await made.task.githubFetchToken()).toBe("dev-token");
    ended(made.container, { code: "0", events: DONE });
    await made.task.alarm();
    const left = (await made.task.snapshot()) as any;
    expect(left).toMatchObject({ under: "link:v1", repository: "https://github.com/acme/core" });

    // A first lending, with the link taken away and made anew between the asking and the handing over: it is not the
    // link that was found first, and nothing is handed over or written down.
    const racing = fixture();
    Object.assign((racing.task as any).env, { REGISTRY: registryOf, GITHUB_TOKEN: "dev-token" });
    await racing.task.start({ id: "fixture", prompt: "look", brain: "t:chat:oc_1", repository: "https://github.com/acme/core", plan: { repos: { "acme/core": { by: "tenant", right: "link:v1", publish: true } } } });
    // (The links are read once as it is asked for, and then again as it is handed over: by then the link is made anew.)
    [gone, instead] = [1, [link("v2")]];
    expect(await racing.task.githubFetchToken()).toBeUndefined();
    expect(linked).toEqual([link("v2")]);
    expect(racing.records.get("state").credential_under).toBeUndefined();
    linked = [link("v1")];
    // A task from before plans (none kept): read as anyone would, and the chat's links are not asked about at all.
    // (Before plans it was lent by the rule of then, finding the link as it lent; it now fails closed: see plan.ts.)
    const old = fixture();
    Object.assign((old.task as any).env, { REGISTRY: registryOf, GITHUB_TOKEN: "dev-token" });
    await old.task.start({ id: "fixture", prompt: "look", brain: "t:chat:oc_1", repository: "https://github.com/acme/core", plan: { repos: { "acme/core": { by: "tenant", right: "link:v1", publish: true } } } });
    delete old.records.get("state").plan;
    [gone, instead] = [1, []];
    expect(await old.task.githubFetchToken()).toBeUndefined();
    expect(await old.task.githubToken()).toBeUndefined();
    expect(gone).toBe(1);
    [gone, linked] = [undefined, [link("v1")]];

    // Asked, before what it came to is taken in, whether that right stands: by the task itself, of what it keeps.
    expect(await made.task.standsUnder()).toBe("holds");
    linked = [link("v2")];
    expect(await made.task.standsUnder()).toBe("gone");
    linked = [link("v1")];
    // Handed over bound to a chat's link: that is the right its files come to be under from the first, before it has asked
    // for anything; lent under that link and no other; and nothing of a person's. One bound for another conversation, or
    // another repository, is not started.
    const boundTo = (over: Record<string, unknown> = {}) => ({ v: 1, kind: "github-chat", scope: "t:chat:oc_1", repo: "acme/core", under: "link:v1", ...over });
    const bound = fixture();
    Object.assign((bound.task as any).env, { REGISTRY: registryOf, GITHUB_TOKEN: "dev-token" });
    expect(await bound.task.start({ id: "fixture", prompt: "look", brain: "t:chat:oc_1", repository: "https://github.com/acme/core", lend: boundTo() })).toMatchObject({ phase: "running" });
    expect(bound.records.get("state")).toMatchObject({ credential_under: "link:v1" });
    expect(bound.records.get("state").lend).toBeUndefined();
    linked = [link("v2")];
    expect(await bound.task.githubFetchToken()).toBeUndefined();
    linked = [link("v1")];
    expect(await bound.task.githubFetchToken()).toBe("dev-token");
    for (const other of [boundTo({ scope: "t:chat:oc_2" }), boundTo({ repo: "acme/other" })]) {
      expect(await fixture().task.start({ id: "fixture", prompt: "look", brain: "t:chat:oc_1", repository: "https://github.com/acme/core", lend: other })).toMatchObject({ phase: "failed" });
    }
    expect(await fixture().task.start({ id: "fixture", prompt: "go on", brain: "t:chat:oc_1", lend: boundTo(), seed: { from: "earlier", record: { id: "kept", dir: "/workspace/job" } as never, cwd: "/workspace/job/repo", repository: "https://github.com/acme/core", under: "link:v1" } })).toMatchObject({ phase: "failed" });
    // Its container is lost. Brought back from what it kept only while that right stands: gone, it ends there, with
    // nothing brought back; not known just now, it is neither brought back nor ended, and looked at again.
    const lost = bound.records.get("state");
    lost.checkpoint = { record: { id: "cp" }, at: Date.now() - 60_000, took_ms: 10 };
    bound.records.set("state", lost);
    bound.container.running = false;
    const broughtBack = backups.restored.length;
    const asking = registryOf.getByName();
    const down = { getByName: () => ({ ...asking, chatRepos: async () => Promise.reject(new Error("no answer")) }) };
    (bound.task as any).env.REGISTRY = down;
    await bound.task.alarm();
    await Promise.all(bound.background);
    expect(await bound.task.status()).not.toMatchObject({ phase: "failed" });
    expect(backups.restored).toHaveLength(broughtBack);
    (bound.task as any).env.REGISTRY = registryOf;
    linked = [];
    await bound.task.alarm();
    await Promise.all(bound.background);
    expect(await bound.task.status()).toMatchObject({ phase: "failed", error: expect.stringContaining("no longer stands") });
    expect(backups.restored).toHaveLength(broughtBack);
    linked = [link("v1")];
    // (Stopped while that was being asked: it stays stopped, and nothing is brought back. And the link gone while its
    // files were being brought back: it ends there, and nothing is run on them.)
    const lostAgain = () => {
      const made = fixture();
      Object.assign((made.task as any).env, { REGISTRY: registryOf, GITHUB_TOKEN: "dev-token" });
      return made;
    };
    const losing = async (made: ReturnType<typeof fixture>) => {
      await made.task.start({ id: "fixture", prompt: "look", brain: "t:chat:oc_1", repository: "https://github.com/acme/core", lend: boundTo() });
      const state = made.records.get("state");
      state.checkpoint = { record: { id: "cp" }, at: Date.now() - 60_000, took_ms: 10 };
      made.records.set("state", state);
      made.container.running = false;
    };
    const stopped = lostAgain();
    await losing(stopped);
    const asked = registryOf.getByName();
    (stopped.task as any).env.REGISTRY = { getByName: () => ({ ...asked, chatRepos: async () => (stopped.records.set("state", { ...stopped.records.get("state"), phase: "cancelled" }), linked) }) };
    const restoredBefore = backups.restored.length;
    await stopped.task.alarm();
    await Promise.all(stopped.background);
    expect(await stopped.task.status()).toMatchObject({ phase: "cancelled" });
    expect(backups.restored).toHaveLength(restoredBefore);
    const midway = lostAgain();
    await losing(midway);
    const launches: string[] = [];
    midway.container.exec = async (argv) => (argv[0] === "/bin/sh" && launches.push("agent"), midway.process);
    midway.restoring = async () => void (linked = []);
    await midway.task.alarm();
    await Promise.all(midway.background);
    expect(launches).toEqual([]);
    expect(await midway.task.status()).toMatchObject({ phase: "failed", error: expect.stringContaining("no longer stands") });
    linked = [link("v1")];
    // (It cannot be found out, while its files were being brought back, whether the link stands: nothing is run on
    // them, the container made for it is not kept, and it is as it was, to be looked at again; not ended.)
    const unsure = lostAgain();
    await losing(unsure);
    const ran: string[] = [];
    unsure.container.exec = async (argv) => (argv[0] === "/bin/sh" && ran.push("agent"), unsure.process);
    unsure.restoring = async () => void ((unsure.task as any).env.REGISTRY = { getByName: () => ({ ...asked, chatRepos: async () => Promise.reject(new Error("no answer")) }) });
    await unsure.task.alarm();
    await Promise.all(unsure.background);
    expect(ran).toEqual([]);
    expect(await unsure.task.status()).toMatchObject({ phase: "running" });
    // (Nor does that count against how often it may be brought back: it was not a bringing back that failed.)
    expect(unsure.records.get("state").recoveries).toBe(0);
    // What says under what its files came, for whoever decides whether what it says may be read: the link, with the
    // repository; nothing for one that holds nothing of the kind.
    expect(await made.task.cameUnder()).toEqual({ repo: "acme/core", under: "link:v1" });
    // Going on from earlier work under a link, with the link gone while those files were being brought in: nothing is run on them.
    const follows = lostAgain();
    const launched: string[] = [];
    follows.container.exec = async (argv) => (argv[0] === "/bin/sh" && launched.push("agent"), follows.process);
    follows.restoring = async () => void (linked = [link("v2")]);
    expect(await follows.task.start({ id: "fixture", prompt: "go on", brain: "t:chat:oc_1", seed: { from: "earlier", record: { id: "kept", dir: "/workspace/job" } as never, cwd: "/workspace/job/repo", repository: "https://github.com/acme/core", under: "link:v1" } })).toMatchObject({ phase: "failed", error: expect.stringContaining("nothing was run") });
    expect(launched).toEqual([]);
    linked = [link("v1")];

    // One that used no such credential says nothing of the kind.
    const open = fixture();
    await open.task.start({ id: "fixture", prompt: "look", brain: "t:chat:oc_1", repository: "https://github.com/acme/core" });
    ended(open.container, { code: "0", events: DONE });
    await open.task.alarm();
    const free = (await open.task.snapshot()) as any;
    expect(await open.task.cameUnder()).toBeUndefined();
    // (One that worked with no such credential holds nothing of the kind, whatever the chat's links.)
    linked = [];
    expect(await open.task.standsUnder()).toBe("holds");
    linked = [link("v1")];
    expect(free).not.toHaveProperty("under");

    // Going on from it, from that chat.
    const starts: any[] = [];
    const env = (snapshot: unknown) =>
      ({
        TASKS: { getByName: (id: string) => (id === "earlier" ? { snapshot: async () => snapshot } : { status: async () => ({ error: "no such task" }), claimed: async () => "none", start: async (input: unknown) => (starts.push(input), { phase: "running" }) }) },
        REGISTRY: registryOf,
      }) as never;
    const work = { id: "next", brief: "go on", options: {}, brain: "t:chat:oc_1", continue_from: "earlier" };
    expect(await sandboxWorker.start!(env(left), work)).toEqual({ state: "started" });
    expect(starts.at(-1).seed).toMatchObject({ under: "link:v1" });

    // The next one does only local work, with no credential asked for: what it leaves still says under what its files came to be.
    const seed = { from: "earlier", record: { id: "kept", dir: "/workspace/job" } as never, cwd: "/workspace/job/repo", repository: "https://github.com/acme/core" };
    const next = fixture();
    Object.assign((next.task as any).env, { REGISTRY: registryOf, GITHUB_TOKEN: "dev-token" });
    await next.task.start({ id: "fixture", prompt: "go on", brain: "t:chat:oc_1", seed: { ...seed, under: "link:v1" } });
    expect(backups.restored.at(-1)).toMatchObject({ id: "kept" });
    // (Its files are brought to it only under that right, asked as they are about to be: the link gone by then, they are not.)
    const late = fixture();
    Object.assign((late.task as any).env, { REGISTRY: registryOf });
    const brought = backups.restored.length;
    linked = [link("v2")];
    expect(await late.task.start({ id: "fixture", prompt: "go on", brain: "t:chat:oc_1", seed: { ...seed, under: "link:v1" } })).toMatchObject({ phase: "failed", error: expect.stringContaining("hand this over as something new") });
    expect(backups.restored).toHaveLength(brought);
    linked = [link("v1")];
    // (And is lent to under that right alone, from its first asking on.)
    linked = [link("v2")];
    expect(await next.task.githubFetchToken()).toBeUndefined();
    linked = [link("v1")];
    ended(next.container, { code: "0", events: DONE });
    await next.task.alarm();
    const second = (await next.task.snapshot()) as any;
    expect(second).toMatchObject({ under: "link:v1" });

    // The link is taken away: neither the first nor the one after it is gone on from. Made anew, it is another link: still not.
    const refusedFor = async (kept: unknown, brain = work.brain) => {
      const before = starts.length;
      expect(await sandboxWorker.start!(env(kept), { ...work, brain, id: `after-${Math.random()}` })).toMatchObject({ state: "refused", error: expect.stringContaining("hand this over as something new") });
      expect(starts).toHaveLength(before);
    };
    for (const now of [[], [link("v2")]]) {
      linked = now;
      for (const kept of [left, second]) await refusedFor(kept);
    }

    // Work from before it was written down under which right. One that held such a credential, and one that went on
    // from other work and asked for none itself (which may hold what that one read): it cannot be told, and that is said.
    const { credential_tracked: _, credential_under: __, ...before } = made.records.get("state");
    made.records.set("state", before);
    expect(await made.task.snapshot()).toMatchObject({ under: "unknown" });
    const older = fixture();
    await older.task.start({ id: "fixture", prompt: "go on", brain: "t:chat:oc_1", seed });
    ended(older.container, { code: "0", events: DONE });
    await older.task.alarm();
    expect(await older.task.snapshot()).not.toHaveProperty("under");
    const { credential_tracked: ___, ...untracked } = older.records.get("state");
    older.records.set("state", untracked);
    const unknown = (await older.task.snapshot()) as any;
    expect(unknown).toMatchObject({ under: "unknown" });
    // While such a task still runs it is the same: lent nothing more in a chat, whatever link the chat has now (and so
    // never written down as under that link); in the repository's own conversation, lent as ever.
    linked = [link("v2")];
    for (const [brain, lent] of [["t:chat:oc_1", undefined], ["t:repo:acme/core", "dev-token"]] as const) {
      const running = fixture();
      Object.assign((running.task as any).env, { REGISTRY: registryOf, GITHUB_TOKEN: "dev-token" });
      await running.task.start({ id: "fixture", prompt: "look", brain, repository: "https://github.com/acme/core" });
      const { credential_tracked: _____, ...old } = running.records.get("state");
      running.records.set("state", { ...old, github_token: { token: "dev-token", expires_at: 9e15, source: "token" } });
      expect(await running.task.githubToken(), brain).toBe(lent);
      expect(running.records.get("state").credential_under, brain).toBe(lent && "repo");
    }
    // Such work is not gone on from in a chat, whatever link the chat has now; in the repository's own conversation it is.
    await refusedFor(unknown);
    expect(await sandboxWorker.start!(env(unknown), { ...work, brain: "t:repo:acme/core", id: "own" })).toEqual({ state: "started" });
    expect(starts.at(-1).seed).toMatchObject({ under: "repo" });
    await refusedFor(unknown, "t:repo:acme/other");
    // What was done without such a credential is gone on from as ever.
    linked = [];
    expect(await sandboxWorker.start!(env(free), { ...work, id: "free" })).toEqual({ state: "started" });
    expect(starts.at(-1).seed).not.toHaveProperty("under");
  });
});

/**
 * Messages of the conversation that the Brain attached to a task (history-on-demand §3.2): given to
 * the agent once, kept nowhere by the task, and asked about again of the Brain before anything the
 * task kept (which may hold them) is brought back.
 */
describe("a sandbox task that was given messages of the conversation", () => {
  const WORDS = "保存按钮点了没反应 TypeError: x is undefined";
  const GIVEN = `[Attached by the system: one message]\n${JSON.stringify({ ref: "m7", by: "Ann (ou_ann)", text: WORDS })}\n[End of the attached messages.]`;
  /** A fixture whose Brain answers, when asked whether what was attached still stands, as told at that moment; and every command its container was given. */
  function given(says: { now: "holds" | "gone" | "unknown" | "nonsense" } = { now: "holds" }) {
    const made = fixture();
    const asked: string[] = [];
    const brain = (made.task as any).env.BRAIN.getByName();
    (made.task as any).env.BRAIN = {
      getByName: (name: string) => ({
        ...brain,
        materialStands: async (id: string) => {
          asked.push(`${name}:${id}`);
          if (says.now === "unknown") throw new Error("no answer");
          return says.now === "nonsense" ? { ok: true } : says.now;
        },
      }),
    };
    const commands: string[][] = [];
    made.container.exec = async (argv: string[]) => (commands.push(argv), made.process);
    const launches = () => commands.filter((each) => each[0] === "/bin/sh").map((each) => each.join(" "));
    return { made, task: made.task, container: made.container, records: made.records, reported: made.reported, bodies: made.bodies, background: made.background, asked, says, commands, launches };
  }
  /** Its container is lost, with a copy of its workspace kept from a minute ago. */
  const lose = (of: ReturnType<typeof given>) => {
    const state = of.records.get("state");
    state.checkpoint = { record: { id: "cp" }, at: Date.now() - 60_000, took_ms: 10 };
    of.records.set("state", state);
    of.container.running = false;
  };
  const tick = async (of: ReturnType<typeof given>) => {
    await of.task.alarm();
    await Promise.all(of.background);
  };

  it("gives them to its agent after what is asked of it, keeps none of their words, and says of what it leaves that it holds such", async () => {
    const made = given();
    expect(await made.task.start({ id: "fixture", prompt: "fix what Ann reported", brain: "t:chat:oc_1", material: { text: GIVEN } })).toMatchObject({ phase: "running" });
    // Asked of its own Brain, by its own id, before the agent is given anything.
    expect(made.asked).toEqual(["t:chat:oc_1:fixture"]);
    const [launch] = made.launches();
    expect(launch).toContain(`fix what Ann reported\n\n${GIVEN}`);
    // Written down: that it was given such words. Not the words: not with the task, nor in anything it says of how it stands.
    expect(made.records.get("state")).toMatchObject({ material: true, prompt: "fix what Ann reported" });
    expect(JSON.stringify([...made.records.values()])).not.toContain("TypeError");
    expect(JSON.stringify(await made.task.status())).not.toContain("TypeError");
    // What it leaves holds them (its agent's own record does): said with it.
    ended(made.container, { code: "0", events: DONE });
    await made.task.alarm();
    expect(await made.task.snapshot()).toMatchObject({ record: { id: "taken-1" }, material: true });

    // One given nothing of the kind says nothing of the kind, and asks nobody.
    const plain = given();
    await plain.task.start({ id: "fixture", prompt: "hello", brain: "t:chat:oc_1" });
    expect(plain.asked).toEqual([]);
    expect(plain.records.get("state")).not.toHaveProperty("material");
    ended(plain.container, { code: "0", events: DONE });
    await plain.task.alarm();
    expect(await plain.task.snapshot()).not.toHaveProperty("material");
  });

  it("is not run on them when they no longer stand by the time it is ready, or when that cannot be found out", async () => {
    for (const [now, error] of [["gone", "no longer stands as it was attached, so nothing was run"], ["unknown", "could not be found out just now"], ["nonsense", "could not be found out just now"]] as const) {
      const made = given({ now });
      expect(await made.task.start({ id: "fixture", prompt: "fix it", brain: "t:chat:oc_1", material: { text: GIVEN } }), now).toMatchObject({ phase: "failed", error: expect.stringContaining(error) });
      expect(made.launches(), now).toEqual([]);
      expect(made.reported, now).toEqual(["failed"]);
      expect(JSON.stringify(made.bodies), now).not.toContain("TypeError");
    }
    // One that reports to nobody has nobody who could say that they stand.
    const alone = given();
    expect(await alone.task.start({ id: "fixture", prompt: "fix it", material: { text: GIVEN } })).toMatchObject({ phase: "failed" });
    expect(alone.launches()).toEqual([]);
  });

  it("is brought back after its container is lost only while every one of them still stands: gone, it ends there; not known, it waits", async () => {
    const made = given();
    await made.task.start({ id: "fixture", prompt: "fix it", brain: "t:chat:oc_1", material: { text: GIVEN } });
    lose(made);
    const before = backups.restored.length;
    // It cannot be found out just now: neither brought back nor ended, and looked at again.
    made.says.now = "unknown";
    await tick(made);
    expect(await made.task.status()).toMatchObject({ phase: "running", recoveries: 0 });
    expect(backups.restored).toHaveLength(before);
    // A message was edited or taken back since: what it kept holds it, and is not brought back. It ends, saying why.
    made.says.now = "gone";
    await tick(made);
    expect(await made.task.status()).toMatchObject({ phase: "failed", error: expect.stringContaining("no longer stands as it was attached") });
    expect(backups.restored).toHaveLength(before);
    expect(made.reported).toContain("failed");
    expect(made.launches()).toHaveLength(1);

    // They stand: brought back, and carried on in its own session. It is not given the words a second time.
    const back = given();
    await back.task.start({ id: "fixture", prompt: "fix it", brain: "t:chat:oc_1", material: { text: GIVEN } });
    lose(back);
    const asked = back.asked.length;
    await tick(back);
    expect(await back.task.status()).toMatchObject({ phase: "running", recoveries: 1, material: true });
    expect(backups.restored.at(-1)).toMatchObject({ id: "cp" });
    // Asked before its files are brought back, and again before anything is run on them.
    expect(back.asked.length).toBe(asked + 2);
    const resumed = back.launches().at(-1)!;
    expect(resumed).toContain("--continue");
    expect(resumed).not.toContain("TypeError");

    // Gone while its files were being brought back: nothing is run on them, and it ends there.
    const midway = given();
    await midway.task.start({ id: "fixture", prompt: "fix it", brain: "t:chat:oc_1", material: { text: GIVEN } });
    lose(midway);
    midway.made.restoring = async () => void (midway.says.now = "gone");
    await tick(midway);
    expect(midway.launches()).toHaveLength(1);
    expect(await midway.task.status()).toMatchObject({ phase: "failed", error: expect.stringContaining("no longer stands as it was attached") });
    // Not to be found out while they were being brought back: nothing is run, it is as it was, and that does not count against it.
    const unsure = given();
    await unsure.task.start({ id: "fixture", prompt: "fix it", brain: "t:chat:oc_1", material: { text: GIVEN } });
    lose(unsure);
    unsure.made.restoring = async () => void (unsure.says.now = "unknown");
    await tick(unsure);
    expect(unsure.launches()).toHaveLength(1);
    expect(await unsure.task.status()).toMatchObject({ phase: "running" });
    expect(unsure.records.get("state").recoveries).toBe(0);
  });

  it("goes on from what an earlier task left that holds such words only while they stand, and what it leaves holds them in its turn, however far down the line", async () => {
    const seed = { from: "earlier", record: { id: "kept", dir: "/workspace/job" } as never, cwd: "/workspace/job/scratch", material: true as const };
    // The Brain says this work carries what the earlier one was given (nothing of its own): they stand, and it goes on.
    const next = given();
    expect(await next.task.start({ id: "fixture", prompt: "add tests", brain: "t:chat:oc_1", seed, material: {} })).toMatchObject({ phase: "running" });
    expect(backups.restored).toEqual([{ prefix: "tasks/earlier/", id: "kept", dir: "/workspace/job" }]);
    // Asked before a container is brought up for it, as the earlier one's files are about to be brought here, and again before anything is run on them.
    expect(next.asked).toEqual(["t:chat:oc_1:fixture", "t:chat:oc_1:fixture", "t:chat:oc_1:fixture"]);
    expect(next.records.get("state")).toMatchObject({ material: true, follows: "earlier" });
    ended(next.container, { code: "0", events: DONE });
    await next.task.alarm();
    // A second generation: what it leaves holds them still, though it was given none itself.
    expect(await next.task.snapshot()).toMatchObject({ material: true });
    // (What was left says it holds such words, whatever the start itself says: it is asked about all the same.)
    const silent = given();
    await silent.task.start({ id: "fixture", prompt: "add tests", brain: "t:chat:oc_1", seed });
    expect(silent.asked).toHaveLength(3);
    expect(silent.records.get("state")).toMatchObject({ material: true });

    // A message down the line no longer stands: the earlier one's files are not brought here at all.
    const gone = given({ now: "gone" });
    const brought = backups.restored.length;
    expect(await gone.task.start({ id: "fixture", prompt: "add tests", brain: "t:chat:oc_1", seed, material: {} })).toMatchObject({ phase: "failed", error: expect.stringContaining("nothing was run") });
    expect(backups.restored).toHaveLength(brought);
    expect(gone.launches()).toEqual([]);
    // Gone while they were being brought: nothing is run on them.
    const late = given();
    late.made.restoring = async () => void (late.says.now = "gone");
    expect(await late.task.start({ id: "fixture", prompt: "add tests", brain: "t:chat:oc_1", seed, material: {} })).toMatchObject({ phase: "failed", error: expect.stringContaining("nothing was run") });
    expect(late.launches()).toEqual([]);

    // The worker, between the Brain and the task. What an earlier task left says it holds such words: gone on from only
    // as work the Brain itself says carries them; where the Brain says nothing of the kind, nothing is brought anywhere.
    const starts: any[] = [];
    const env = (snapshot: unknown) => ({ TASKS: { getByName: (id: string) => (id === "earlier" ? { snapshot: async () => snapshot } : { status: async () => ({ error: "no such task" }), claimed: async () => "none", start: async (input: unknown) => (starts.push(input), { phase: "running" }) }) } }) as never;
    const left = { record: { id: "kept" }, cwd: "/workspace/job/scratch", until: Date.now() + 3_600_000 };
    const work = { id: "next", brief: "go on", options: {}, brain: "t:chat:oc_1", continue_from: "earlier" };
    expect(await sandboxWorker.start!(env({ ...left, material: true }), work)).toMatchObject({ state: "refused", error: expect.stringContaining("it cannot be shown here that they still stand") });
    expect(starts).toEqual([]);
    expect(await sandboxWorker.start!(env({ ...left, material: true }), { ...work, material: {} })).toEqual({ state: "started" });
    expect(starts.at(-1)).toMatchObject({ material: {}, seed: { from: "earlier", material: true } });
    // Work that is given some of its own, going on from work that had none: what it comes to leave holds them from here on.
    expect(await sandboxWorker.start!(env(left), { ...work, material: { text: GIVEN } })).toEqual({ state: "started" });
    expect(starts.at(-1)).toMatchObject({ material: { text: GIVEN }, seed: { from: "earlier", material: true } });
    // With nothing of the kind on either side, nothing of the kind is said.
    expect(await sandboxWorker.start!(env(left), work)).toEqual({ state: "started" });
    expect(starts.at(-1)).not.toHaveProperty("material");
    expect(starts.at(-1).seed).not.toHaveProperty("material");
  });
});

describe("proof of the sandbox review", () => {
  it.each(["checked", "checked SHA-256", "head changed", "head unreadable", "no inspection", "truncated", "restricted read"])("certifies the actual checkout after the reviewer exits (%s)", async (mode) => {
    const { task, container, records } = fixture();
    const revision = (char: string) => ({ repo: "acme/app", id: 11, sha: char.repeat(mode === "checked SHA-256" ? 64 : 40) });
    const review = { tenant: "acme", installation: "8", repo: "acme/app", repoId: 11, pullId: 101, number: 7, base: revision("a"), head: revision("b") };
    const text = mode === "truncated" ? "x".repeat(9000) : JSON.stringify({ commit: review.head.sha, summary: "looked", comments: [] });
    const events = [
      { type: "turn_end", toolResults: mode === "no inspection" ? [] : [{ role: "toolResult", toolName: "bash", isError: false }] },
      { type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text }] } },
      { type: "agent_settled" },
    ];
    const expected = { task: "fixture", base: review.base.sha, head: review.head.sha, text, restricted: mode === "restricted read",
      ...(mode === "restricted read" ? { source: "advisory" } : {}) };
    const commands = ended(container, { code: "0", events, head: mode === "head unreadable" ? undefined : mode === "head changed" ? review.base.sha : review.head.sha });
    await task.start({ id: "fixture", prompt: "review", brain: "acme:chat:c", repository: "https://github.com/acme/app", review });
    expect(commands.some((argv) => argv.includes("/opt/agent/prepare-review.sh") && argv.includes(review.base.sha) && argv.includes(review.head.sha))).toBe(true);
    expect(await task.outboundMode()).toBe("review");
    await task.noteReviewSource("/repos/acme/app/contents/test");
    if (mode === "restricted read") await task.noteReviewSource("/repos/acme/app/security-advisories");
    for (const source of ["issues/3", "pulls/12", "commits/abc/check-runs", "actions/jobs/42/logs"]) await task.noteReviewSource("/repos/acme/app/" + source);
    await task.noteReviewSource("/repos/open/code/contents/README.md", { repo: "open/code", anonymous: true });
    expect(await task.checkedReview()).toBeNull();
    const state = records.get("state");
    expect(state.cwd).toBe("/workspace/job/repo");
    state.model_calls = 1;
    records.set("state", state);
    await task.alarm();
    expect(commands.filter((argv) => argv.includes("HEAD^{commit}"))).toHaveLength(1);
    expect(await task.checkedReview()).toEqual(mode === "checked" || mode === "checked SHA-256" || mode === "restricted read" ? expected : null);
    expect(await task.snapshot()).toBeNull();
  });
});
