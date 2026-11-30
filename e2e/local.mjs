// Runs the whole Worker on this machine (Durable Objects, storage and the sandbox container) and
// checks, through the console connector, what a person would see. The model is the real one.
// See docs/local-runtime-e2e.zh-CN.md.
//
// Usage: node e2e/local.mjs [scenario ...]        (no names: every scenario whose services are there)
// Needs: Docker (DOCKER_HOST), and OPENAI_API_KEY and ADMIN_KEY in .dev.vars.
// E2E_BASE=http://127.0.0.1:8798 uses a local Worker already running instead of starting one.
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
/** The local secrets, read only when something is to be run. */
let vars;
function secrets() {
  vars = Object.fromEntries(
    readFileSync(join(root, ".dev.vars"), "utf8")
      .split("\n")
      .map((line) => /^\s*([A-Z_]+)\s*=\s*"?(.*?)"?\s*$/.exec(line))
      .filter(Boolean)
      .map((m) => [m[1], m[2]]),
  );
  if (!vars.ADMIN_KEY || !vars.OPENAI_API_KEY) {
    console.error("set OPENAI_API_KEY and ADMIN_KEY in .dev.vars");
    process.exit(2);
  }
}
/** Only to this machine, and never on to wherever a redirect points: the admin key goes with these requests. */
const local = (url, init = {}) => fetch(url, { ...init, redirect: "manual" }).then((r) => {
  if (r.status >= 300 && r.status < 400) throw new Error(`redirected: ${url}`);
  return r;
});

/** A mark no earlier run could have written: what each check looks for. */
const mark = () => `e2e-${Math.random().toString(36).slice(2, 10)}`;
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

async function freePort() {
  return new Promise((done) => {
    const server = createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => done(port));
    });
  });
}

/** Starts the Worker with its own, empty state; stopped when this process ends. */
async function start() {
  if (process.env.E2E_BASE) {
    const given = new URL(process.env.E2E_BASE);
    if (!["127.0.0.1", "localhost", "[::1]"].includes(given.hostname)) throw new Error("E2E_BASE has to be this machine (127.0.0.1, localhost or [::1])");
    return { base: given.origin, stop: () => undefined };
  }
  const port = await freePort();
  const state = mkdtempSync(join(tmpdir(), "aoa-e2e-"));
  const child = spawn("pnpm", ["exec", "wrangler", "dev", "--local", "--ip", "127.0.0.1", "--port", String(port), "--persist-to", state], { cwd: root, stdio: ["ignore", "pipe", "pipe"], detached: true });
  let log = "";
  child.stdout.on("data", (chunk) => (log += chunk));
  child.stderr.on("data", (chunk) => (log += chunk));
  const stop = () => {
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {}
  };
  process.on("exit", stop);
  // (Stopped also when this is interrupted: nothing it started is left running.)
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => (stop(), process.exit(130)));
  const base = `http://127.0.0.1:${port}`;
  // (The sandbox image is built on the first start, which takes a while.)
  for (let waited = 0; waited < 600_000; waited += 1_000) {
    if (child.exitCode !== null) throw new Error(`the Worker stopped while starting:\n${log.slice(-2000)}`);
    const ok = await local(`${base}/healthz`).then((r) => r.ok, () => false);
    if (ok) return { base, stop, state };
    await sleep(1_000);
  }
  stop();
  throw new Error(`the Worker did not start:\n${log.slice(-2000)}`);
}

/** A person talking to the agent through the console connector, in a tenant made for this run. */
async function person(base) {
  const admin = { authorization: `Bearer ${vars.ADMIN_KEY}`, "content-type": "application/json" };
  const tenant = mark();
  const made = await local(`${base}/v1/admin/tenants`, { method: "POST", headers: admin, body: JSON.stringify({ id: tenant, name: tenant }) }).then((r) => r.json());
  if (!made.api_key) throw new Error(`no tenant: ${JSON.stringify(made)}`);
  const headers = { authorization: `Bearer ${made.api_key}`, "content-type": "application/json" };
  const user = "e2e";
  let after = 0;
  /** Every reply so far, in order, with when it was seen: nothing read is lost to a later look. */
  const heard = [];
  return {
    tenant,
    heard,
    async says(text) {
      const r = await local(`${base}/v1/console/users/${user}/messages`, { method: "POST", headers, body: JSON.stringify({ text }) });
      if (!r.ok) throw new Error(`not accepted: ${r.status}`);
      return Date.now();
    },
    /** Waits until a reply from position `from` on satisfies `until`, or the time runs out: that reply, or undefined. */
    async hears(until, { from = 0, within = 60_000 } = {}) {
      for (const end = Date.now() + within; ; ) {
        const found = heard.slice(from).find(until);
        if (found || Date.now() >= end) return found;
        const got = await local(`${base}/v1/console/users/${user}/messages?after=${after}&wait=25`, { headers }).then((r) => r.json());
        for (const each of got.messages ?? []) {
          after = Math.max(after, Number(each.id));
          // (When the Worker made it, not when it was fetched: a long poll returns late.)
          heard.push({ text: String(each.text ?? ""), at: Number(each.created_at) });
        }
      }
    },
    async scope() {
      return local(`${base}/v1/admin/scopes/${tenant}:user:${user}`, { headers: admin }).then((r) => r.json());
    },
  };
}

/** Each scenario: the services it needs that are not on this machine, and what it checks. */
const scenarios = {
  reply: {
    needs: [],
    async run(base) {
      const p = await person(base);
      const m = mark();
      await p.says(`请原样回我这个标记，不要别的：${m}`);
      const found = await p.hears((each) => each.text.includes(m));
      return { ok: Boolean(found), replies: p.heard.length };
    },
  },
  timer: {
    needs: [],
    async run(base) {
      const p = await person(base);
      const m = mark();
      const sent = await p.says(`20 秒后提醒我一次，定时器的备注和提醒的话里都带上这个标记：${m}。现在先只回一个字：好，不要带标记`);
      // A timer set for later, and a message bearing the mark that the Worker made once it was due: not one said at once.
      let timer;
      for (const end = Date.now() + 60_000; Date.now() < end && !timer; ) {
        // (This run's own: the one, set once, whose note bears its mark.)
        const mine = ((await p.scope()).timers ?? []).filter((t) => String(t.note ?? "").includes(m) && t.every_s == null);
        if (mine.length > 1) return { ok: false, timers: mine.length };
        timer = mine.find((t) => t.due_at >= sent + 10_000);
        if (!timer) await new Promise((done) => setTimeout(done, 1_000));
      }
      const found = timer ? await p.hears((each) => each.text.includes(m) && each.at >= timer.due_at, { within: 120_000 }) : undefined;
      // And that very timer (by its id) has fired: a message made late by something else does not count.
      const fired = found ? ((await p.scope()).timers ?? []).find((t) => t.id === timer.id)?.status === "done" : false;
      return { ok: Boolean(found) && fired, timer: timer?.id ? "set" : "none", fired, after_s: found ? Math.round((found.at - sent) / 1000) : null };
    },
  },
  sandbox: {
    needs: ["docker"],
    async run(base) {
      const p = await person(base);
      const m = mark();
      await p.says(`交给沙箱做：在沙箱里运行 echo ${m}-$(head -c 8 /dev/urandom | od -An -tx1 | tr -d ' \\n')，把输出原样告诉我`);
      // A value only the container could have made (random, made there), read from the task's own result, then said to the person in full.
      let task;
      for (const end = Date.now() + 600_000; Date.now() < end && !task; ) {
        task = ((await p.scope()).tasks ?? []).find((t) => ["succeeded", "failed", "cancelled", "lost"].includes(t.status));
        if (!task) await new Promise((done) => setTimeout(done, 2_000));
      }
      const printed = new RegExp(`${m}-[0-9a-f]{16}`).exec(String(task?.result ?? ""))?.[0];
      const found = task?.status === "succeeded" && printed ? await p.hears((each) => each.text.includes(printed), { within: 120_000 }) : undefined;
      return { ok: Boolean(found), task: task?.status ?? "none", made: Boolean(printed), said: Boolean(found) };
    },
  },
  // Waiting on outside test applications (see docs/local-runtime-e2e.zh-CN.md): reported as such until they are set up.
  "two-cards": { needs: ["feishu", "github"] },
  "group-context": { needs: ["feishu"] },
};

const have = new Set(["docker", ...(process.env.E2E_FEISHU_APP ? ["feishu"] : []), ...(process.env.E2E_GITHUB_REPO ? ["github"] : [])]);
const asked = process.argv.slice(2);
const chosen = asked.length > 0 ? asked : Object.keys(scenarios);
const unknown = chosen.filter((name) => !scenarios[name]);
if (unknown.length > 0) {
  console.error(`no such scenario: ${unknown.join(", ")}`);
  process.exit(2);
}

const runnable = chosen.filter((name) => scenarios[name].run && scenarios[name].needs.every((each) => have.has(each)));
if (runnable.length > 0) secrets();
const { base, stop } = runnable.length > 0 ? await start() : { base: "", stop: () => undefined };
let failed = 0;
for (const name of chosen) {
  const scenario = scenarios[name];
  const missing = scenario.needs.filter((each) => !have.has(each));
  if (!scenario.run || missing.length > 0) {
    console.log(`PENDING ${name}  (needs ${missing.join(", ") || "a scenario"})`);
    continue;
  }
  const began = Date.now();
  try {
    const { ok, ...seen } = await scenario.run(base);
    if (!ok) failed++;
    console.log(`${ok ? "PASS" : "FAIL"}    ${name}  ${Math.round((Date.now() - began) / 1000)}s  ${JSON.stringify(seen)}`);
  } catch (err) {
    failed++;
    console.log(`FAIL    ${name}  ${String(err?.message ?? err).slice(0, 300)}`);
  }
}
stop();
process.exit(failed > 0 ? 1 : 0);
