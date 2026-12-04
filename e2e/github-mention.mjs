// A real model answers a signed PR mention. GitHub and Feishu are on loopback.
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { APP_WEBHOOK_SECRET, ORG } from "./standins.mjs";

export async function verifiedGroup(base, chat, adminKey, name, id, installation) {
  const group = "oc_verified_discussion";
  const seed = await fetch(base + "/_e2e/verified-group", { method: "POST", headers: { authorization: "Bearer " + adminKey, "content-type": "application/json" }, body: JSON.stringify({ tenant: chat.tenant, repo: name, repo_id: id, installation, chat: group, app_id: chat.app, tenant_key: ORG }) });
  assert.equal(seed.status, 200);
  await wait(1100); // GitHub dates have second precision; the link must predate this request.
  return group;
}

export async function redeliver(base, event, payload) {
  const headers = { "x-github-event": event, "x-hub-signature-256": "sha256=" + createHmac("sha256", APP_WEBHOOK_SECRET).update(payload).digest("hex") };
  for (let i = 0; i < 2; i++) {
    const response = await fetch(base + "/v1/github/webhook", { method: "POST", headers, body: payload });
    assert.equal(response.status, 202);
    assert.equal((await response.json()).duplicate, i > 0);
  }
}

export async function mentionCI(base, chat, stood, adminKey) {
  const installation = "919";
  const name = "e2e/discussion";
  const repo = stood.watchedRepo(name, { installation });
  await chat.installed(installation);
  const group = await verifiedGroup(base, chat, adminKey, name, repo.id, installation);
  const check = "build-" + randomUUID().slice(0, 8);
  const sha = "a".repeat(40);
  const author = { id: 211, login: "tester", type: "User" };
  const at = new Date().toISOString();
  const comment = { id: 799, body: "@always-on-agent 这个 PR 的 CI 为什么失败？请就地回复具体失败检查的完整名称。", user: author, created_at: at, updated_at: at, author_association: "MEMBER", issue_url: "https://api.github.com/repos/" + name + "/issues/3" };
  const root = "/repos/" + name;
  const answers = [];
  const reads = [];
  stood.useGithubTwin({
    handles: (url) => url.pathname.startsWith(root + "/"),
    async answer(method, url, credential, raw) {
      assert.equal(credential.kind, "installation");
      assert.equal(credential.repo, name);
      const path = url.pathname.slice(root.length);
      if (method === "POST") {
        assert.equal(path, "/issues/3/comments");
        assert.equal(credential.permissions.issues, "write");
        const answer = { id: 900 + answers.length, body: JSON.parse(raw).body, user: { login: "always-on-agent[bot]" } };
        answers.push(answer);
        return Response.json(answer, { status: 201 });
      }
      reads.push(path);
      if (path === "/issues/3/comments") return Response.json([comment, ...answers]);
      if (path === "/issues/comments/799") return Response.json(comment);
      if (path === "/pulls/3") return Response.json({ number: 3, head: { sha } });
      if (path === "/collaborators/tester/permission") return Response.json({ user: author, permission: "write" });
      if (path === "/commits/" + sha + "/check-runs") return Response.json({ total_count: 1, check_runs: [{ head_sha: sha, name: check, status: "completed", conclusion: "failure" }] });
      return new Response(null, { status: 404 });
    },
  });
  try {
    const payload = JSON.stringify({ action: "created", installation: { id: Number(installation) }, repository: { id: repo.id, full_name: name }, issue: { number: 3, pull_request: {} }, comment, sender: author });
    await redeliver(base, "issue_comment", payload);
    const link = "https://github.com/" + name + "/pull/3#issuecomment-799";
    for (const end = Date.now() + 120_000; Date.now() < end && (!answers.length || !stood.state.sent.some(m => m.text.includes(link)));) await wait(500);
    const links = stood.state.sent.filter(m => m.text.includes(link));
    return { ok: answers.length === 1 && answers[0].body.includes(check) && links.length === 1 && links[0].to === group && !links[0].text.includes(check) && reads.some(p => p.endsWith("/check-runs")), replies_on_pr: answers.length, read_current_checks: reads.some(p => p.endsWith("/check-runs")), named_failed_check: answers[0]?.body.includes(check) ?? false, links_in_bound_group: links.filter(m => m.to === group).length };
  } finally { stood.useGithubTwin(undefined); }
}
