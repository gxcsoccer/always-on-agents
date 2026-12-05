import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { simulator } from "./rystic-triage.mjs";

const { api, request } = simulator(Number(process.env.RYSTIC_PORT), "api.github.com");
assert.equal((await api("/_rystic/version")).product, "github-pulls-twin");
const repo = "tb-owner/tb-repo";
const root = "/repos/" + repo;
const repository = await api(root);
const actor = await api("/user");
const [control] = await api(root + "/pulls?state=open");
const branch = "feishu-review-" + randomUUID().slice(0, 8);
await api(root + "/git/refs", { ref: "refs/heads/" + branch, sha: control.head.sha });
const merged = process.argv.includes("--merged");
const baseBranch = merged ? branch + "-base" : control.base.ref;
if (merged) await api(root + "/git/refs", { ref: "refs/heads/" + baseBranch, sha: control.base.sha });
const created = await api(root + "/pulls", { title: branch, head: branch, base: baseBranch, body: "Feishu review contract" });
const pull = root + "/pulls/" + created.number;
if (merged) {
  const result = await request(pull + "/merge", "PUT", "ghp_tb_maintainer", JSON.stringify({ sha: created.head.sha, merge_method: "merge" }));
  assert.equal(result.status, 200, "the simulator must merge the isolated PR");
  assert.equal((await result.json()).merged, true);
}
const target = await api(pull);
assert.equal(target.state, merged ? "closed" : "open");
if (merged) assert.ok(target.merged === true || Date.parse(target.merged_at), "the simulator must report the merge on readback");
const reviews = pull + "/reviews";
const controlReviews = root + "/pulls/" + control.number + "/reviews";
const untouched = await api(controlReviews);
assert.deepEqual(await api(reviews), []);

// Compute coordinates from the twin's diff, independently of the production mapper.
const comments = [];
for (const file of await api(pull + "/files")) {
  if (!file.patch || ["removed", "renamed"].includes(file.status)) continue;
  let line;
  for (const row of file.patch.split("\n")) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(row);
    if (hunk) line = Number(hunk[1]);
    else if (line !== undefined && (row[0] === "+" || row[0] === " ")) {
      if (comments.length < 2) comments.push({ path: file.filename, side: "RIGHT", line, body: branch + " at " + file.filename + ":" + line });
      line++;
    }
  }
}
assert.ok(comments.length >= 1, "the fixture needs a commentable line on the head");
const posts = [];
const errors = [];
// The installation issuer lives in the Workers harness. Accept its token only here. The twin
// has its own built-in user, so translate only that author's identity on review readback.
function asInstallation(value) {
  if (Array.isArray(value)) return value.map(asInstallation);
  if (value?.user?.id !== actor.id || value.user.login !== actor.login) return value;
  return { ...value, user: { ...value.user, type: "Bot", login: "test-app[bot]" } };
}
const bridge = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");
    assert.equal(req.headers.authorization, "Bearer ghs_88");
    const ownPull = url.pathname === pull || url.pathname.startsWith(pull + "/");
    const inline = url.pathname.startsWith(root + "/pulls/comments/");
    assert.ok(ownPull || inline, "unexpected target: " + url.pathname);
    assert.ok(req.method === "GET" || (req.method === "POST" && url.pathname === reviews), "unexpected operation");
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = req.method === "POST" ? Buffer.concat(chunks).toString() : undefined;
    if (body) posts.push(JSON.parse(body));
    const result = await request(url.pathname + url.search, req.method, "ghp_tb_maintainer", body);
    const data = await result.json();
    console.log("Rystic", req.method, url.pathname, result.status, url.pathname === pull ? {
      id: data.id, state: data.state, base: [data.base?.repo?.id, data.base?.repo?.full_name, data.base?.sha],
      head: [data.head?.repo?.id, data.head?.repo?.full_name, data.head?.sha],
    } : "");
    res.writeHead(result.status, { "content-type": "application/json", ...(result.headers.has("link") ? { link: result.headers.get("link") } : {}) });
    res.end(JSON.stringify(url.pathname.startsWith(reviews) || inline ? asInstallation(data) : data));
  } catch (error) {
    errors.push(String(error));
    res.writeHead(502).end();
  }
});
bridge.listen(0, "127.0.0.1");
await once(bridge, "listening");
try {
  const fixture = { repo, merged, repoId: repository.id, number: target.number, head: target.head.sha, base: target.base.sha,
    bridge: "http://127.0.0.1:" + bridge.address().port, comments };
  const child = spawn("pnpm", ["exec", "vitest", "run", "test/github-frozen-review.test.ts", "-t", "publishes one Rystic inline review"], {
    stdio: "inherit", env: { ...process.env, RYSTIC_REVIEW_FIXTURE: JSON.stringify(fixture) },
  });
  const [code] = await once(child, "exit");
  assert.deepEqual(errors, []);
  assert.equal(posts.length, 1, "one POST even after a repeated hand-over and terminal event");
  const [post] = posts;
  assert.equal(post.event, "COMMENT");
  assert.equal(post.commit_id, target.head.sha);
  assert.equal(post.comments.length, comments.length);
  const after = await api(reviews);
  assert.equal(after.length, 1);
  const [review] = after;
  assert.equal(review.state, "COMMENTED");
  assert.equal(review.commit_id, target.head.sha);
  assert.equal(review.body, post.body);
  if (merged) assert.ok(review.body.startsWith("**Partial coverage**\n\n> A generated hunk was unreadable."));
  const listed = await api(reviews + "/" + review.id + "/comments");
  assert.equal(listed.length, comments.length);
  const actual = await Promise.all(listed.map(row => api(root + "/pulls/comments/" + row.id)));
  for (const expected of comments) {
    const matches = actual.filter(row => row.path === expected.path && row.side === expected.side && row.original_line === expected.line);
    assert.equal(matches.length, 1);
    assert.equal(matches[0].pull_request_review_id, review.id);
    assert.equal(matches[0].original_commit_id, target.head.sha);
    assert.ok(matches[0].body.includes(expected.body));
  }
  assert.deepEqual(await api(controlReviews), untouched);
  assert.equal(code, 0, "the Feishu caller received one verified publication receipt");
  console.log(`Verified one COMMENT review on PR #${target.number} with ${actual.length} inline comments.`);
} finally {
  await new Promise(resolve => bridge.close(resolve));
}
