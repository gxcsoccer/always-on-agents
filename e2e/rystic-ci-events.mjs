// A second, isolated Worker runs the opt-in pipeline. All its GitHub reads go to the local twin.
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { simulator } from "./rystic-triage.mjs";

const twin = simulator(Number(process.env.RYSTIC_PORT ?? 8080));
const repo = "tb-owner/tb-repo";
const root = "/repos/" + repo;
const tenant = "rystic-ci-events";
const repository = await twin.api(root);
const [pr] = await twin.api(root + "/pulls?state=open");
assert.ok(Number.isSafeInteger(repository.id) && pr.head.repo.id === repository.id && pr.base.repo.id === repository.id);
const head = pr.head.sha;
const port = Number(process.env.WORKER_PORT ?? 8788);
const origin = "http://127.0.0.1:" + port;
const paths = new Set();
let observedAttempt = 0;
const bridge = createServer(async (req, res) => {
  try {
    assert.equal(req.method, "GET");
    assert.equal(req.headers["x-e2e-host"], "api.github.com");
    assert.ok(req.url === root || req.url.startsWith(root + "/"));
    paths.add(new URL(req.url, "http://localhost").pathname);
    const got = await twin.request(req.url, "GET", "ghp_tb_maintainer");
    res.writeHead(
      got.status,
      Object.fromEntries(["content-type", "link"].filter((k) => got.headers.has(k)).map((k) => [k, got.headers.get(k)])),
    );
    const bytes = Buffer.from(await got.arrayBuffer());
    if (req.url.startsWith(root + "/actions/runs?") && got.ok) {
      const record = JSON.parse(bytes).workflow_runs?.find((r) => r.id === 10988234);
      if (record) observedAttempt = record.run_attempt;
    }
    res.end(bytes);
  } catch {
    res.writeHead(502);
    res.end();
  }
});
await new Promise((resolve) => bridge.listen(0, "127.0.0.1", resolve));
const state = await mkdtemp(join(tmpdir(), "aoa-rystic-ci-"));
const loopback = "http://127.0.0.1:" + bridge.address().port;
const vars = {
  ADMIN_KEY: "test-admin",
  OPENAI_API_KEY: "",
  GITHUB_TOKEN: "",
  GITHUB_APP_ID: "",
  GITHUB_APP_PRIVATE_KEY: "",
  OPENAI_BASE_URL: loopback + "/no-model",
  E2E_STANDINS: loopback,
  GITHUB_CI_FOLLOWUP: JSON.stringify([{ tenant, repo, id: repository.id, epoch: "pilot", mode: "on" }]),
};
const child = spawn(
  "pnpm",
  [
    "exec",
    "wrangler",
    "dev",
    "e2e/entry.ts",
    "--enable-containers=false",
    "--local",
    "--ip",
    "127.0.0.1",
    "--port",
    String(port),
    "--inspector-port",
    "0",
    "--persist-to",
    state,
    ...Object.entries(vars).flatMap(([k, v]) => ["--var", k + ":" + v]),
  ],
  { stdio: "inherit", detached: true },
);
async function api(path, body) {
  const response = await fetch(origin + "/v1/admin" + path, {
    method: body ? "POST" : "GET",
    headers: { authorization: "Bearer test-admin", "content-type": "application/json" },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  });
  assert.ok(response.ok, path + " returned " + response.status);
  return response.json();
}
try {
  let ready = false;
  for (let i = 0; i < 100 && child.exitCode === null; i++) {
    if (
      await fetch(origin + "/healthz").then(
        (r) => r.ok,
        () => false,
      )
    ) {
      ready = true;
      break;
    }
    await delay(250);
  }
  assert.ok(ready, "CI Worker failed to start");
  await api("/tenants", { id: tenant, name: tenant });
  const binding = await api("/tenants/" + tenant + "/github-repos", { repo });
  const checks = await twin.api(root + "/commits/" + head + "/check-runs");
  const check = checks.check_runs.find((c) => c.name === "rystic-ci-pilot" && c.conclusion === "failure");
  assert.ok(check, "the native simulator webhook test must run first");
  const created = await twin.api(root + "/statuses/" + head, { state: "failure", context: "external/ci-followup" });
  // Rystic supplies the PR, check and status records. The suite/workflow envelopes are signed fixture deliveries.
  const suite = {
    id: check.check_suite?.id ?? 8912,
    status: "completed",
    head_sha: head,
    conclusion: "failure",
    pull_requests: [{ number: pr.number }],
  };
  const run = {
    id: 10988234,
    run_attempt: 1,
    path: ".github/workflows/verify.yml",
    name: "verify",
    status: "completed",
    conclusion: "failure",
    head_sha: head,
    repository: { id: repository.id, full_name: repo },
    pull_requests: [],
  };
  await twin.api("/_rystic/seed", { state_workflow_run: { [run.id]: run } });
  async function deliver(type, data, duplicate) {
    const body = JSON.stringify({ repository, ...data });
    const r = await fetch(origin + "/v1/github/webhook", {
      method: "POST",
      body,
      headers: {
        "x-github-event": type,
        "x-hub-signature-256": "sha256=" + createHmac("sha256", binding.webhook_secret).update(body).digest("hex"),
      },
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(r.status, 202);
    assert.deepEqual((await r.json()).duplicate, duplicate, type + " redelivery");
  }
  for (const [type, data] of [
    ["check_run", { action: "completed", check_run: { ...check, pull_requests: [] } }],
    ["check_suite", { action: "completed", check_suite: suite }],
    ["workflow_run", { action: "completed", workflow_run: run }],
    ["status", { id: created.id, context: created.context, state: created.state, sha: head }],
  ]) {
    for (const duplicate of [false, true]) await deliver(type, data, duplicate);
  }
  for (let i = 0; i < 50; i++) {
    const scope = await api("/scopes/" + encodeURIComponent(tenant + ":repo:" + repo));
    const events = scope.recent_events.filter((e) => e.kind === "github.ci_failed");
    if (events.length) {
      assert.deepEqual(
        events.map((e) => e.session_key),
        ["pr:" + pr.number],
      );
      assert.deepEqual(
        scope.ci_rounds.map((r) => [r.number, r.head, r.state]),
        [[pr.number, head, "failed"]],
      );
      break;
    }
    assert.ok(i < 49, "no verified CI round");
    await delay(500);
  }
  for (const path of ["/pulls/" + pr.number, "/commits/" + head + "/statuses", "/commits/" + head + "/check-runs", "/actions/runs"])
    assert.ok(paths.has(root + path), path);
  // A real external check remains red. A rerun and its late predecessor must not announce recovery.
  const rerun = { ...run, run_attempt: 2, conclusion: "success" };
  await twin.api("/_rystic/seed", { state_workflow_run: { [run.id]: rerun } });
  await deliver("workflow_run", { action: "completed", workflow_run: rerun }, false);
  await deliver("workflow_run", { action: "completed", workflow_run: run }, true);
  for (let i = 0; i < 60 && observedAttempt !== 2; i++) await delay(500);
  assert.equal(observedAttempt, 2, "the worker read the rerun from the simulator");
  const final = await api("/scopes/" + encodeURIComponent(tenant + ":repo:" + repo));
  assert.deepEqual(
    final.ci_rounds.map((r) => [r.number, r.head, r.state]),
    [[pr.number, head, "failed"]],
  );
  assert.equal(final.recent_events.filter((e) => e.kind === "github.ci_failed").length, 1);
  console.log(
    "PASS: four signed sources joined one round. A green rerun and its late red predecessor did not hide the other failing check.",
  );
} finally {
  if (child.exitCode === null) {
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {}
  }
  bridge.closeAllConnections();
  await new Promise((resolve) => bridge.close(resolve));
  await rm(state, { recursive: true, force: true });
}
