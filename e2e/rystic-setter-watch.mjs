import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { simulator } from "./rystic-triage.mjs";
import { APP_WEBHOOK_SECRET } from "./standins.mjs";

export async function setterWatch(base, chat, stood) {
  const { api, request } = simulator(Number(process.env.RYSTIC_PORT), "api.github.com");
  const name = "tb-owner/tb-repo";
  const root = "/repos/" + name;
  const repository = await api(root);
  const setter = chat.someone("watcher");
  const installation = "920";
  const group = "oc_watch_" + chat.tenant.slice(4);
  await chat.installed(installation);
  const registered = stood.watchedRepo(name, { installation });
  Object.assign(registered, { id: repository.id, private: true, app: true });
  registered.members.add(setter.account);
  stood.accept(installation, ["check_run", "issue_comment", "pull_request"]);

  // Obtain an OAuth grant through the normal callback, using a separate disposable repo for the invitation.
  const bootstrap = "e2e/auth-" + chat.tenant.slice(4);
  stood.appRepo(bootstrap, { private: false, installation, mark: "bootstrap" });
  stood.state.fixtureTool = input => ({
    name: "github_create_issue", args: { repo: bootstrap,
      title: /标题就写 (e2e-[a-z0-9]+)/.exec(JSON.stringify(input))?.[1] ?? "bootstrap", body: "本地端到端验收。" },
  });
  await setter.authorises(bootstrap);

  const reads = [];
  const writes = [];
  // Rystic provides the real REST shape of the PR. The adapter enforces private visibility and
  // records which application credential requested it before mapping to the twin's fixture identity.
  stood.useGithubTwin({
    handles: url => new RegExp("^/repos/tb-owner/tb-repo/pulls/\\d+$").test(url.pathname),
    async answer(method, url, credential) {
      if (method !== "GET") { writes.push(method); return new Response(null, { status: 403 }); }
      reads.push(credential.kind);
      if (credential.kind !== "user" || credential.account !== setter.account) return new Response(null, { status: 404 });
      return request(url.pathname, "GET", "ghp_tb_maintainer");
    },
  });
  try {
    stood.state.fixtureTool = () => ({ name: "github_watch_repo", args: { action: "watch", repository: name, kinds: ["pr"], updates: [] } });
    await setter.says(`用我的授权，在群里关注 ${name} 的新 PR，不用关注其他更新。`, { chat: group });
    assert.ok(await chat.sent(m => m.to === group && m.text.includes("此仓库的更新摘要将对本群所有成员可见"), 30_000), "group disclosure receipt");
    await wait(1100);
    await api("/_rystic/clock", { time: new Date().toISOString() });
    const [source] = await api(root + "/pulls?state=open");
    const branch = "setter-watch-" + randomUUID().slice(0, 8);
    await api(root + "/git/refs", { ref: "refs/heads/" + branch, sha: source.head.sha });
    const pr = await api(root + "/pulls", { title: branch, head: branch, base: source.base.ref, body: "watch fixture" });
    const payload = JSON.stringify({ action: "opened", pull_request: pr, repository: { ...repository, private: true }, sender: pr.user, installation: { id: Number(installation) } });
    const headers = { "content-type": "application/json", "x-github-event": "pull_request", "x-hub-signature-256": "sha256=" + createHmac("sha256", APP_WEBHOOK_SECRET).update(payload).digest("hex") };
    for (let i = 0; i < 2; i++) assert.equal((await fetch(base + "/v1/github/webhook", { method: "POST", headers, body: payload })).status, 202);
    const link = "https://github.com/" + name + "/pull/" + pr.number;
    const update = m => m.to === group && m.text.includes(link) && m.text.includes(pr.title);
    assert.ok(await chat.sent(update, 30_000), "private PR notification");
    assert.equal(stood.state.sent.filter(update).length, 1);
    assert.ok(reads.length >= 2 && reads.every(kind => kind === "user"), "personal reads at intake and send");
    assert.deepEqual(writes, []);
    return { ok: true, audience_notice: true, personal_reads: reads.length, summaries: 1 };
  } finally {
    stood.useGithubTwin(undefined);
    delete stood.state.fixtureTool;
  }
}
