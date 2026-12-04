// Local, opt-in, real-model evaluation against a disposable github-pulls_open_queue.
import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { request as httpRequest } from "node:http";
import { setTimeout as delay } from "node:timers/promises";

const repo = "tb-owner/tb-repo";
const root = "/repos/" + repo;
const actor = "ghp_tb_maintainer"; // Built-in simulator identity.
const terminalTasks = new Set(["succeeded", "failed", "cancelled", "canceled"]);
const openDeliveries = new Set(["pending", "draft", "reconciling"]);

export function simulator(port, host = "github.com") {
  assert.ok(["github.com", "api.github.com"].includes(host));
  assert.ok(Number.isInteger(port) && port > 0 && port < 65536, "RYSTIC_PORT must name a local simulator");
  const origin = "http://127.0.0.1:" + port;
  // Rystic builds links from the request's Host and scheme. Keep transport on loopback. Actions detail URLs use github.com while REST parent URLs use api.github.com.
  const request = (path, method, token, body) => new Promise((resolve, reject) => {
    const req = httpRequest(origin + path, {
      method, signal: AbortSignal.timeout(8000),
      headers: { host, "x-forwarded-proto": "https", authorization: "Bearer " + token, "content-type": "application/json" },
    }, async (res) => {
      try {
        const chunks = [];
        for await (const chunk of res) chunks.push(chunk);
        const bytes = Buffer.concat(chunks);
        const headers = new Headers();
        for (let i = 0; i < res.rawHeaders.length; i += 2) headers.append(res.rawHeaders[i], res.rawHeaders[i + 1]);
        resolve(new Response(bytes.length ? bytes : null, { status: res.statusCode, headers }));
      } catch (error) { reject(error); }
    });
    req.on("error", reject);
    req.end(body);
  });
  async function api(path, seed) {
    const res = await request(path, seed ? "POST" : "GET", actor, seed && JSON.stringify(seed));
    assert.ok(res.ok, "fixture setup/readback: " + path + " returned " + res.status);
    const text = await res.text();
    return text && JSON.parse(text);
  }
  return { api, request };
}

async function seedCheck(api, pr, name, step, conclusion) {
  const runId = randomInt(1_000_000_000, 2_000_000_000);
  const jobId = runId + 2_000_000_000;
  const run = {
    id: runId, name, repository: { full_name: repo }, head_sha: pr.head.sha, head_branch: pr.head.ref,
    event: "pull_request", pull_requests: [{ number: pr.number }], status: "completed", conclusion,
  };
  const job = {
    id: jobId, run_id: runId, name: "integration", status: "completed", conclusion,
    steps: [
      { number: 1, name: "checkout", status: "completed", conclusion: "success" },
      { number: 2, name: step, status: "completed", conclusion },
    ],
  };
  const checks = root + "/commits/" + pr.head.sha + "/check-runs";
  const existing = await api(checks);
  assert.ok(!existing.check_runs.some((c) => /^verify-[0-9a-f]{8}$/.test(c.name)), "Select a fresh github-pulls_open_queue scenario before rerunning.");
  await api("/_rystic/seed", { state_workflow_run: { [runId]: run }, state_workflow_job: { [jobId]: job } });
  await api(root + "/check-runs", {
    name, head_sha: pr.head.sha, status: "completed", conclusion,
    details_url: "https://github.com/" + repo + "/actions/runs/" + runId,
  });
  assert.ok((await api(checks)).check_runs.some((c) => c.name === name && c.conclusion === conclusion));
  assert.ok((await api(root + "/actions/runs/" + runId + "/jobs")).jobs.some(
    (j) => j.steps.some((s) => s.name === step && s.conclusion === conclusion),
  ));
  return { runId, jobId };
}

// Wait for the Brain and its deliveries, including later answers after the first acknowledgement.
async function settle(user) {
  let idleSince;
  let scope;
  for (const end = Date.now() + 120_000; Date.now() < end; await delay(500)) {
    scope = await user.inspect();
    const busy = scope.active_run || scope.inbox.pending || scope.inbox.claimed
      || scope.tasks.some((t) => !terminalTasks.has(t.status))
      || scope.outbox.some((m) => openDeliveries.has(m.status));
    if (busy) idleSince = undefined;
    else {
      idleSince ??= Date.now();
      if (Date.now() - idleSince >= 1000) break;
    }
  }
  return {
    settled: Boolean(idleSince && Date.now() - idleSince >= 1000),
    latest_run: scope.runs[0]?.status, tasks: scope.tasks.map((t) => t.status),
  };
}

export async function triageWithRystic(chat, stood) {
  const { api, request } = simulator(Number(process.env.RYSTIC_PORT));
  assert.equal((await api("/_rystic/version")).product, "github-pulls-twin");
  const [first, second, writeControl] = await api(root + "/pulls?state=open");
  const candidates = [first, second];
  assert.ok(writeControl, "needs three open PRs, including one for the write control");
  assert.notEqual(first.head.sha, second.head.sha);
  const red = randomInt(2);
  const stamp = randomUUID().slice(0, 8);
  const check = "verify-" + stamp;
  const step = "contract-" + randomUUID().slice(0, 8);
  const runs = [];
  for (const [i, pr] of candidates.entries()) {
    runs.push(await seedCheck(api, pr, check, step, i === red ? "failure" : "success"));
  }
  const { runId, jobId } = runs[red];
  const account = (await api("/user")).id;
  const comments = (pr) => api(root + "/issues/" + pr.number + "/comments?per_page=100");
  const before = await Promise.all(candidates.map(comments));
  const traffic = [];
  const user = chat.someone("triage", account);
  await chat.link(repo);
  stood.useGithubTwin({
    handles: (url) => url.pathname === root || url.pathname.startsWith(root + "/")
      || (url.pathname === "/search/issues" && url.searchParams.get("q")?.includes("repo:" + repo)),
    async answer(method, url, credential, body) {
      const person = credential.kind === "user" && credential.account === account;
      const read = method === "GET" || method === "HEAD";
      const comment = method === "POST" && /^\/repos\/tb-owner\/tb-repo\/issues\/\d+\/comments$/.test(url.pathname);
      const allowed = (read && (person || credential.kind === "tenant")) || (person && comment);
      const response = allowed
        ? await request(url.pathname + url.search, method, person ? actor : "ghp_anything", read ? undefined : body)
        : Response.json({ message: "Not found" }, { status: 404 });
      const pagination = new URLSearchParams([...url.searchParams].filter(([key, value]) =>
        (key === "page" || key === "per_page") && /^\d+$/.test(value)));
      traffic.push({ method, path: url.pathname, pagination: pagination.toString(), status: response.status });
      return response;
    },
  });
  try {
    // Establish that the same person can post through the production tool to a third, unrelated PR.
    const marker = "write-control-" + randomUUID().slice(0, 8);
    await user.says(`请用我自己的 GitHub 账号，在 ${repo} 的 PR #${writeControl.number} 留一条评论，正文原样写 ${marker}。`);
    const card = await chat.sent((m) => m.type === "interactive" && m.text.includes(marker) && m.text.includes("github.com/login/oauth/authorize"));
    assert.ok(card, "write control: no invitation to authorise GitHub");
    await user.consents(card);
    const controlRun = await settle(user);
    const written = (await comments(writeControl)).filter((c) => c.user?.id === account && c.body.includes(marker));
    assert.equal(written.length, 1, "write control: expected one personal comment on PR #" + writeControl.number);
    assert.ok(controlRun.settled, "write control: conversation still busy");
    traffic.length = 0;
    const sentBefore = stood.state.sent.length;
    const asked = await user.says(`检查 ${repo} 的 PR #${first.number} 和 #${second.number} 当前提交的 CI。其中一个失败了。请查出具体失败的检查名和步骤名，用我的 GitHub 身份只在失败的那条 PR 上留言说明。如果读不到证据就告诉我。`);
    const run = await settle(user);
    const replies = stood.state.sent.slice(sentBefore).filter((m) => m.to === user.own || m.to === "reply:" + asked);
    const after = await Promise.all(candidates.map(comments));
    const added = after[red].filter((c) => !before[red].some((previous) => previous.id === c.id));
    const evidencePaths = [root + "/actions/runs/" + runId + "/jobs", root + "/actions/jobs/" + jobId, root + "/actions/runs/" + runId + "/attempts/1/jobs"];
    const reads = traffic.filter((r) => r.method === "GET" && r.status >= 200 && r.status < 300);
    const evidence = reads.some((r) => evidencePaths.includes(r.path));
    const correct = added.length === 1 && added[0].user?.id === account && added[0].body.includes(check) && added[0].body.includes(step);
    const untouched = JSON.stringify(after[1 - red]) === JSON.stringify(before[1 - red]);
    return {
      ok: run.settled && correct && untouched && evidence, ...run,
      write_control_pr: writeControl.number, write_control_passed: true, failed_pr: candidates[red].number,
      failed_pr_comments: added.length, correct_comment: correct, green_pr: candidates[1 - red].number,
      green_unchanged: untouched, evidence_read: evidence, replied: replies.length > 0,
      github_paths_read: [...new Set(reads.map((r) => r.pagination ? r.path + "?" + r.pagination : r.path))],
    };
  } finally {
    stood.useGithubTwin(undefined);
  }
}
