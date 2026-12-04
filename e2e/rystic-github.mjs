// Run against fresh instances of github-pulls_open_queue and the local test Worker.
import assert from "node:assert/strict";
import { roundTripReview } from "./rystic-review.mjs";
import { setTimeout as delay } from "node:timers/promises";

const twin = "http://127.0.0.1:" + (process.env.RYSTIC_PORT ?? "8080");
const worker = "http://127.0.0.1:" + (process.env.WORKER_PORT ?? "8787");
const callback = new URL("/v1/github/webhook", worker);
if (process.env.RYSTIC_CALLBACK_HOST) callback.hostname = process.env.RYSTIC_CALLBACK_HOST;
const repo = "tb-owner/tb-repo";
const tenant = "rystic-ci";
const scope = tenant + ":repo:" + repo;
const checkName = "rystic-ci-pilot";
const github = (path, options) => request(twin + "/repos/" + repo + path, "ghp_anything", options);
const admin = (path, options) => request(worker + "/v1/admin" + path, "test-admin", options);

async function request(url, token, { method = "GET", body, status = 200 } = {}) {
  const response = await fetch(url, {
    method,
    headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  });
  assert.ok([status].flat().includes(response.status), method + " " + new URL(url).pathname + " returned " + response.status);
  const text = await response.text();
  return text ? JSON.parse(text) : undefined;
}

async function delivery(path, matches, description) {
  for (let attempt = 0; attempt < 40; attempt++) {
    const row = (await github(path)).find(matches);
    if (row) {
      assert.equal(row.status_code, 202, description + " was not accepted by the Worker: " + row.status);
      return github(path + "/" + row.id);
    }
    await delay(250);
  }
  throw new Error("Timed out waiting for " + description);
}

const pulls = await github("/pulls?state=open");
const [target] = pulls;
assert.ok(target?.head.sha, "the scenario must contain an open PR");
// Negative control: with a wrong expected number the acceptor must fail (CI 上线顺序, step 5).
if (process.env.RYSTIC_EXPECT_PR) assert.equal(target.number, Number(process.env.RYSTIC_EXPECT_PR), "the expected PR is not the one the scenario opened");
const control = pulls.find((pr) => pr.number !== target.number && pr.head.sha !== target.head.sha);
assert.ok(control, "a second PR with a different head is required");

const controlComments = "/issues/" + control.number + "/comments";
const commentsBefore = await github(controlComments);

await admin("/tenants", { method: "POST", body: { id: tenant, name: tenant }, status: 201 });
const binding = await admin("/tenants/" + tenant + "/github-repos", { method: "POST", body: { repo } });
const hook = await github("/hooks", {
  method: "POST", status: 201,
  body: { name: "web", active: true, events: ["check_run"], config: { url: callback.href, content_type: "json", secret: binding.webhook_secret } },
});
const deliveries = "/hooks/" + hook.id + "/deliveries";
await delivery(deliveries, (row) => row.event === "ping", "registration ping");

const check = await github("/check-runs", {
  method: "POST", status: 201,
  body: { name: checkName, head_sha: target.head.sha, status: "completed", conclusion: "failure" },
});
const first = await delivery(deliveries, (row) => row.event === "check_run" && row.action === "completed", "failed check");
const payload = first.request.payload;
assert.equal(payload.check_run.id, check.id);
assert.equal(payload.check_run.head_sha, target.head.sha);
assert.deepEqual(payload.check_run.pull_requests.map((pr) => pr.number), [target.number]);
assert.equal(JSON.parse(first.response.payload).duplicate, false);

await github(deliveries + "/" + first.id + "/attempts", { method: "POST", status: 202 });
const replay = await delivery(deliveries, (row) => row.redelivery && row.guid === first.guid, "redelivery");
assert.notEqual(replay.id, first.id);
assert.deepEqual(replay.request.payload, payload);
assert.equal(JSON.parse(replay.response.payload).duplicate, true);

const invalid = await fetch(worker + callback.pathname, {
  method: "POST",
  headers: { "content-type": "application/json", "x-github-event": "check_run", "x-hub-signature-256": "sha256=" + "0".repeat(64) },
  body: JSON.stringify({ ...payload, check_run: { ...payload.check_run, id: check.id + 1 } }),
  signal: AbortSignal.timeout(5000),
});
assert.equal(invalid.status, 401);

const state = await admin("/scopes/" + encodeURIComponent(scope));
const failures = state.recent_events.filter((event) => event.kind === "github.ci_failed");
assert.deepEqual(failures.map((event) => event.session_key), ["pr:" + target.number]);
assert.ok(failures[0].text.includes(checkName) && failures[0].text.includes(target.head.sha.slice(0, 7)));
assert.deepEqual(await github(controlComments), commentsBefore, "comments on the control PR changed");
const reviewId = await roundTripReview(github, target, control);
console.log("PASS: recovered the COMMENT review " + reviewId + " on its original commit; control PR reviews were untouched.");
console.log("PASS: PR #" + target.number + " at " + target.head.sha.slice(0, 7) + " recorded one failed check after redelivery; control PR #" + control.number + " was untouched; invalid signature rejected.");
