// node e2e/upgrade-drill.mjs [old-revision=origin/main] [candidate=HEAD]
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { unstable_dev, unstable_readConfig } from "wrangler";
import { standins } from "./standins.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const revision = (ref) =>
  execFileSync("git", ["rev-parse", "--verify", "--end-of-options", ref + "^{commit}"], { cwd: root, encoding: "utf8" }).trim();
const old = revision(process.argv[2] ?? "origin/main");
const candidate = revision(process.argv[3] ?? "HEAD");
const tmp = mkdtempSync(join(tmpdir(), "aoa-upgrade-"));
const key = randomUUID();
const stood = await standins();
const appVars = stood.appVars();
const scope = "oc_drill";
const repo = stood.watchedRepo("example/drill", { installation: "7" });
// The same public repository can be read both by immutable watch ID and with an installation token.
repo.app = true;
const events = [...stood.state.app.events];
stood.state.app.events = events.filter((event) => event !== "issues");
stood.accept("7", stood.state.app.events);
stood.person("ou_drill", 42);
stood.state.tokens.set("fixture-person", 42);

function snapshot(sha, name) {
  const dir = join(tmp, name);
  mkdirSync(dir);
  const archive = execFileSync("git", ["archive", sha, "src", "e2e/entry.ts", "wrangler.jsonc"], { cwd: root, maxBuffer: 32 * 1024 * 1024 });
  execFileSync("tar", ["-xf", "-", "-C", dir], { input: archive });
  symlinkSync(join(root, "node_modules"), join(dir, "node_modules"), "dir");
  copyFileSync(join(root, "e2e/upgrade-fixture.ts"), join(dir, "e2e/upgrade-fixture.ts"));
  const { compatibility_date, compatibility_flags, rules } = unstable_readConfig({ config: join(dir, "wrangler.jsonc") });
  const classes = { BRAIN: "BrainAgent", REGISTRY: "Registry", GITHUB_GRANTS: "GithubGrant" };
  writeFileSync(
    join(dir, "wrangler.json"),
    JSON.stringify({
      name: "upgrade-drill",
      main: "e2e/upgrade-fixture.ts",
      compatibility_date,
      compatibility_flags,
      rules,
      durable_objects: { bindings: Object.entries(classes).map(([name, class_name]) => ({ name, class_name })) },
      exports: Object.fromEntries(Object.values(classes).map((name) => [name, { type: "durable-object", storage: "sqlite" }])),
    }),
  );
  return dir;
}

async function phase(name, dir, test) {
  console.log(name);
  const worker = await unstable_dev(join(dir, "e2e/upgrade-fixture.ts"), {
    config: join(dir, "wrangler.json"),
    local: true,
    ip: "127.0.0.1",
    port: 0,
    inspectorPort: 0,
    persist: true,
    persistTo: join(tmp, "storage"),
    logLevel: "error",
    experimental: { watch: false, disableExperimentalWarning: true, enableContainers: false },
    vars: {
      ...stood.vars,
      ...appVars,
      ADMIN_KEY: key,
      GRANTS_KEY: "local-drill-only-01234567890123456789",
      E2E_STANDINS: stood.origin,
      OPENAI_BASE_URL: stood.origin + "/fixture",
      OPENAI_API_KEY: "fixture-model",
      BRAIN_MODEL: "fixture",
    },
  });
  try {
    await test(async (action) => {
      const res = await worker.fetch("/drill/" + action, { method: "POST", headers: { authorization: "Bearer " + key } });
      const body = await res.text();
      assert.ok(res.ok, action + " failed: " + body.slice(0, 1200));
      return JSON.parse(body);
    });
  } finally {
    await worker.stop();
  }
}

const sent = (words) => stood.state.sent.filter((m) => m.to === scope && m.text.includes(words));
const row = (state, idem) => state.brain.out.find((row) => row.idem === idem);
const findings = [];
const noticeCounts = new Map();
let before, upgraded;
function checkOld(state) {
  assert.deepEqual(state.grant, { generation: 1, authorised: true });
  assert.deepEqual(state.issue, before.issue);
  assert.deepEqual(state.links, before.links);
  assert.deepEqual(state.watches.map((w) => [w.watch_id, w.status]).sort(), before.watches.map((w) => [w.watch_id, w.status]).sort());
  assert.deepEqual(state.brain.delegation.made_from, before.brain.delegation.made_from);
  assert.deepEqual(state.brain.delegation.repos, [repo.name]);
  assert.equal(state.brain.timers[0].id, "reminder");
  assert.deepEqual(row(state, "announce:old"), row(before, "announce:old"));
  assert.equal(stood.state.issues.length, 1);
  assert.equal(sent("Message delivered before upgrade").length, 1);
}
try {
  const main = snapshot(old, "old"), next = snapshot(candidate, "candidate");
  await phase("1. Seed main " + old, main, async (request) => {
    before = await request("seed");
    assert.equal(before.brain.schema, before.brain.expected);
    assert.equal(before.issue.number, 1);
    assert.equal(before.links[0].repo_id, null);
    assert.equal(before.watches.find((w) => w.kind === "issue").status, "waiting");
    assert.equal(before.watches.find((w) => w.kind === "pr").status, "active");
    assert.equal(before.pendingNotices.length, 1);
    assert.equal(row(before, "announce:pending").status, "pending");
    assert.equal(row(before, "announce:old").status, "sent");
    assert.ok(row(before, "announce:old").receipt);
    assert.deepEqual(before.brain.queued, [{ task_id: "next" }]);
    for (const [i, summary] of before.summaries.entries()) {
      assert.deepEqual(summary, { status: "pending", text: "private legacy summary", started: i, uncertain: i });
    }
    checkOld(before);
  });
  await phase("2. Upgrade the same storage to " + candidate, next, async (request) => {
    const opened = await request("state");
    checkOld(opened);
    assert.equal(opened.brain.schema, opened.brain.expected);
    assert.ok(opened.brain.schema >= before.brain.schema);
    assert.deepEqual(opened.pendingNotices, before.pendingNotices);
    assert.deepEqual(opened.brain.queued, before.brain.queued);
    assert.deepEqual(opened.summaries.map(({ status, text }) => [status, text]), [["void", ""], ["unverified", ""]]);
    console.log("Brain schema", before.brain.schema, "->", opened.brain.schema);
    const woke = await request("wake");
    assert.deepEqual(woke.pendingNotices, []);
    assert.equal(sent("缺少 Issues 事件").length, 1, "expected one waiting notice in the original chat");
    stood.state.fixtureOutput = (input) => {
      const last = input.at(-1);
      if (last.type === "function_call_output") return [{ type: "message", role: "assistant", content: [] }];
      if (last.role !== "user") throw Error("Unexpected fixture model input");
      // Echo the failure supplied by the Worker. The stand-in never constructs the reason itself.
      const tool = last.content.includes("请检查 " + repo.name)
        ? { name: "github_read", args: { repo: repo.name, what: "search", query: "is:open" } }
        : { name: "send_message", args: { text: last.content } };
      return [{ type: "function_call", call_id: randomUUID(), name: tool.name, arguments: JSON.stringify(tool.args) }];
    };
    await request("timer");
    const confirmations = () => sent("需要你确认一次").filter((m) => m.text.includes(repo.name));
    assert.equal(confirmations().length, 1, "missing confirmation in the original Feishu chat");
    upgraded = await request("task");
    const failed = upgraded.brain.tasks.find((t) => t.id === "next");
    assert.equal(failed.status, "failed");
    assert.match(failed.result, /did not end well/);
    assert.equal(upgraded.brain.failures.length, 1);
    assert.deepEqual(upgraded.brain.queued, []);
    await request("replay");
    assert.equal(confirmations().length, 1);
    assert.equal(sent("did not end well").length, 1, "missing queued-task failure in original chat");
    assert.equal(sent("Message queued before upgrade").length, 1);
    assert.ok(stood.state.sent.every((m) => !m.text.includes("private legacy summary")), "withheld text reached a recipient");
    const settled = await request("wake");
    assert.deepEqual(settled.summaries, opened.summaries);
    for (const group of ["oc_unsent", "oc_uncertain"]) {
      const replies = stood.state.sent.filter((m) => m.to === group);
      noticeCounts.set(group, replies.length);
      if (!replies.length) findings.push(group + ": no explanation reached the original chat for its withheld one-shot answer");
      else {
        assert.equal(replies.length, 1, group + ": duplicate explanations");
        assert.equal(replies[0].text, group === "oc_unsent" ? "这次提醒的答复已被拦下。" : "无法确认这次提醒的答复是否送达。如仍需要，请再问一次。");
      }
    }
    checkOld(upgraded);
  });
  await phase("3. Roll back over the upgraded storage to " + old, main, async (request) => {
    const opened = await request("state");
    checkOld(opened);
    assert.equal(opened.brain.schema, upgraded.brain.schema);
    assert.deepEqual(opened.brain.tasks, upgraded.brain.tasks);
    assert.deepEqual(opened.summaries, upgraded.summaries);
    const messages = stood.state.sent.length;
    await request("replay");
    assert.equal(stood.state.sent.length, messages);
    const written = await request("rollback-write");
    assert.equal(row(written, "announce:rollback").status, "sent");
    assert.equal(sent("Message created after rollback").length, 1);
    checkOld(written);
    stood.state.app.events = events;
    stood.accept("7", events);
    const resumed = await request("watch-ready");
    assert.deepEqual(resumed.watches.map((w) => w.watch_id).sort(), before.watches.map((w) => w.watch_id).sort());
    assert.equal(resumed.watches.find((w) => w.kind === "issue").status, "active");
    await request("wake");
    assert.equal(sent("已开始关注").length, 1, "missing watch activation in original chat");
    await request("watch-ready");
    await request("wake");
    assert.equal(sent("已开始关注").length, 1);
    assert.equal(sent("缺少 Issues 事件").length, 1);
    assert.equal(stood.state.issues.length, 1);
    for (const group of ["oc_unsent", "oc_uncertain"]) {
      const count = stood.state.sent.filter((m) => m.to === group).length;
      assert.equal(count, noticeCounts.get(group), group + ": notice count changed after rollback");
    }
    assert.ok(stood.state.sent.every((m) => !m.text.includes("private legacy summary")));
  });
  console.log("Rollback read, new write, and replay checks passed.");
  for (const finding of findings) console.error("FINDING:", finding);
  if (findings.length) process.exitCode = 1;
  else console.log("Upgrade and rollback drill passed.");
} finally {
  stood.stop();
  rmSync(tmp, { recursive: true, force: true });
}
