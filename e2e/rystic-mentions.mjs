// Fresh local twin only. Replay signed events for objects created in the twin, then read back the
// actual replies. The installation issuer and Feishu are local stand-ins.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { simulator } from "./rystic-triage.mjs";
import { redeliver, verifiedGroup } from "./github-mention.mjs";

export async function mentionLocations(base, chat, stood, adminKey, guidance = false) {
  const { request, api } = simulator(Number(process.env.RYSTIC_PORT), "api.github.com");
  assert.equal((await api("/_rystic/version")).product, "github-pulls-twin");
  const repo = "tb-owner/tb-repo";
  const root = "/repos/" + repo;
  const repository = await api(root);
  const sender = await api("/user");
  const key = randomUUID().slice(0, 8);
  const body = "@always-on-agent please reply in this discussion with received-" + key;
  const installation = "919";
  let oldMention;
  const registered = stood.watchedRepo(repo, { installation });
  registered.id = repository.id;
  // Seeded time is February 2026. New fixtures must be younger than the watch delivery deadline.
  await api("/_rystic/clock", { time: new Date().toISOString() });
  const operator = guidance ? chat.someone("operator") : undefined;
  if (operator) {
    stood.state.app.events = ["check_run", "issue_comment", "pull_request"];
    stood.accept(installation, stood.state.app.events);
    const configured = await fetch(base + "/v1/admin/operator-contacts", {
      method: "PUT",
      headers: { authorization: "Bearer " + adminKey, "content-type": "application/json" },
      body: JSON.stringify({ contacts: [{ connector: "feishu", app_id: chat.app, open_id: operator.openId }] }),
    });
    assert.equal(configured.status, 200);
  }
  await chat.installed(installation);
  if (operator) {
    oldMention = await api(root+"/issues",{title:"old-mention-"+key,body});
    // The unregistered Issues subscription never delivers this event. The install/cron must suffice.
    const card = await chat.sent(m=>m.type==="interactive" && m.to===operator.openId && JSON.stringify(m.content).includes("Subscribe to events → Issues"),150_000);
    assert.ok(card,"one private registration card without a webhook");
    assert.ok(!JSON.stringify(card.content).includes(repo));
    assert.equal(stood.state.sent.filter(m=>m.type==="interactive" && m.to===operator.openId).length,1);
    const supplied = ["issues","issue_comment","pull_request","pull_request_review_comment"];
    stood.state.app.events = supplied;
    stood.accept(installation,supplied);
    // No signed event or user request after changing settings. Wait for an edit to the original private card.
    const receipt = "om_sent_" + (stood.state.sent.indexOf(card) + 1);
    const resolved = () => stood.state.cardEdits.some(edit => edit.id === receipt && JSON.stringify(edit.content).includes("本次待办已结束"));
    const deadline = Date.now() + 180_000;
    while (!resolved() && Date.now() < deadline) await wait(500);
    assert.ok(resolved(), JSON.stringify({
      expected: "a background edit to the original card without a webhook", receipt,
      firstCard: card.text, edits: stood.state.cardEdits.map(edit => edit.id),
      installationReads: stood.state.github.filter(call => call.path === "/app/installations/" + installation).length,
    }));
    assert.equal(stood.state.sent.filter(m => m.type === "interactive" && m.to === operator.openId).length, 1);
    assert.deepEqual(await api(root+"/issues/"+oldMention.number+"/comments"),[],"old mention has no reply after silent activation");
  }
  const group = await verifiedGroup(base, chat, adminKey, repo, repository.id, installation);
  // New deliveries on the twin’s frozen clock must postdate the verified group link.
  await api("/_rystic/clock", { time: new Date().toISOString() });
  const [example] = await api(root + "/pulls?state=open");
  const branch = "mention-" + key;
  await api(root + "/git/refs", { ref: "refs/heads/" + branch, sha: example.head.sha });
  const issue = await api(root + "/issues", { title: branch, body });
  const pr = await api(root + "/pulls", { title: branch, head: branch, base: example.base.ref, body });
  const general = await api(root + "/issues/" + pr.number + "/comments", { body });
  const changes = await api(root + "/pulls/" + pr.number + "/files");
  const file = changes.find(f => f.status !== "removed" && f.patch);
  assert.ok(file, "the fixture needs a changed line for a review thread");
  const reviews = root + "/pulls/" + pr.number + "/reviews";
  const review = await api(reviews, { event: "COMMENT", body: "Published review", commit_id: pr.head.sha, comments: [{ body, path: file.filename, position: 1 }] });
  const [inline] = await api(reviews + "/" + review.id + "/comments");
  assert.equal(inline?.pull_request_review_id, review.id);

  const cases = [
    ["issues", "opened", { issue }, issue, issue.number, "issues"],
    ["pull_request", "opened", { pull_request: pr }, pr, pr.number, "pull"],
    ["issue_comment", "created", { issue: { number: pr.number, pull_request: {} }, comment: general }, general, pr.number, "pull"],
    ["pull_request_review_comment", "created", { pull_request: pr, comment: inline }, inline, pr.number, "pull"],
  ];
  const writes = [];
  const traffic = [];
  stood.useGithubTwin({
    handles: url => url.pathname.startsWith(root + "/"),
    async answer(method, url, credential, raw) {
      if (credential.kind !== "installation" || credential.repo !== repo || credential.installation !== installation) return new Response(null, { status: 403 });
      if (method !== "GET" && method !== "POST") return new Response(null, { status: 405 });
      if (method === "POST") {
        const path = url.pathname.slice(root.length);
        if (!/^\/(issues\/\d+\/comments|pulls\/\d+\/comments\/\d+\/replies)$/.test(path) || !Object.values(credential.permissions).includes("write")) return new Response(null, { status: 403 });
        writes.push(path);
      }
      // The twin issues its own fixture credentials. Production's scoped token was verified above.
      const response = await request(url.pathname + url.search, method, "ghp_tb_maintainer", method === "GET" ? undefined : raw);
      traffic.push({ method, path: url.pathname.slice(root.length), status: response.status });
      // 0.0.32 returns 501 for collaborator permission. The known maintainer fixture is the sole
      // writer in this adapter. Workers tests separately exercise refused and withdrawn permissions.
      if (response.status === 501 && method === "GET" && url.pathname === root + "/collaborators/" + sender.login + "/permission") {
        return Response.json({ user: { id: sender.id, login: sender.login }, permission: "write" });
      }
      return response;
    },
  });
  try {
    for (const [event, action, container, source, number, kind] of cases) {
      assert.equal(source.user.id, sender.id);
      const payload = JSON.stringify({ ...container, action, repository, installation: { id: Number(installation) }, sender });
      const start = stood.state.sent.length;
      traffic.length = 0;
      const anchor = event === "issue_comment" ? "#issuecomment-" + source.id : event === "pull_request_review_comment" ? "#discussion_r" + source.id : "";
      const link = "https://github.com/" + repo + "/" + kind + "/" + number + anchor;
      const inlineReply = event === "pull_request_review_comment";
      const list = root + "/" + (inlineReply ? "pulls" : "issues") + "/" + number + "/comments";
      const before = new Set((await api(list)).map(c => c.id));
      await redeliver(base, event, payload);
      let added, links;
      for (const end = Date.now() + 30_000; Date.now() < end; await wait(300)) {
        added = (await api(list)).filter(c => !before.has(c.id));
        links = stood.state.sent.slice(start).filter(m => m.to === group && m.text.includes(link));
        if (added.length && links.length) break;
      }
      if (added?.length !== 1 || links?.length !== 1) console.log(JSON.stringify({
        event, source_id: source.id, author: source.user.login, association: source.author_association,
        created_at: source.created_at, issue_url: source.issue_url, pull_request_url: source.pull_request_url, review: source.pull_request_review_id, replies: added?.length, links: links?.length, traffic,
      }));
      assert.equal(added?.length, 1, event + ": reply count");
      assert.ok(added[0].body.includes("<!-- always-on-agent:"), event + ": reply authoring marker");
      if (inlineReply) assert.equal(added[0].in_reply_to_id, source.id);
      assert.deepEqual(links?.map(m => m.text), [link], event + ": group visibility");
    }
    assert.equal(writes.length, cases.length);
    if (oldMention) assert.deepEqual(await api(`${root}/issues/${oldMention.number}/comments`), [], "activation does not replay an undelivered mention");
    return { ok: true, verified_locations: cases.map(c => c[0]), writes: writes.length };
  } finally { stood.useGithubTwin(undefined); }
}
