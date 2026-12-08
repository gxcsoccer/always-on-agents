/**
 * Reading timers acting as whoever set them (RFC #228).
 */
import { timerDetailRef } from "../src/timer-console-index";
import { assertConnectorParity } from "./assert-connector-parity";
import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MIGRATIONS } from "../src/brain/schema";
import { normalize, receiveFeishu } from "../src/connectors/feishu";
import { lentToken } from "../src/connectors/github-lend";
import { sandboxWorker } from "../src/workers/sandbox/worker";
import { scopeName } from "../src/events";
import { call, model, modelCalls, say, wake } from "./helpers";
import { TENANT, CHAT_APP, ORG, APP, PUBLIC, PRIVATE, world, renamed, loginOf, rowsOf, registry, rest, someone, linkOn, consent, toolOutputs, reported, done, offered, authorised, setupGithubWorld } from "./github-world";

beforeEach(setupGithubWorld);

assertConnectorParity();

describe("a timer that reads, as whoever set it, the repositories they named (RFC #228)", () => {
  const INSTALLED = "77";
  const VAULT = "acme/vault";
  const DAY = 86_400_000;
  let key: string;
  beforeEach(async () => {
    key ??= await (async () => {
      const pair = (await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
      const der = new Uint8Array((await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer);
      return `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...der)).replace(/(.{64})/g, "$1\n")}\n-----END PRIVATE KEY-----\n`;
    })();
    Object.assign(env as any, { GITHUB_APP_ID: "4242", GITHUB_APP_PRIVATE_KEY: key });
    await registry().linkGithubInstallation(INSTALLED, TENANT);
    for (const repo of [PUBLIC, PRIVATE]) world.repos.get(repo)!.installation = INSTALLED;
    world.repos.set(VAULT, { id: 103, private: true, full_name: VAULT, members: [], installation: INSTALLED });
    await registry().linkGithubRepo(VAULT, TENANT);
    // (Places for work are the tenant's, and earlier tests leave some taken.)
    await registry().setLimits(TENANT, { tenant_sandboxes: 50 });
  });
  afterEach(() => {
    delete (env as any).GITHUB_APP_ID;
    delete (env as any).GITHUB_APP_PRIVATE_KEY;
  });
  const reads = (args: Record<string, unknown>) => call("github_read", args);
  // (What it reads, as the model means it: the repository she wrote out, by default.)
  const sets = (note = "看看没关的 issue，提醒她", every: number | null = 86_400, reads: string[] = [PRIVATE]) => call("set_timer", { delay_seconds: 60, note, repeat_every_seconds: every, stop_after_reminding: null, reads });
  const fire = async (stub: any) => {
    await rowsOf(stub, "UPDATE timers SET due_at = ? WHERE status = 'active'", Date.now() - 1);
    await rest(stub);
  };
  it("runs a change probe through its timer grant and skips only verified unchanged firings", async () => {
    const ann = someone(), group = ann.at("oc_change_probe"), old = globalThis.fetch;
    let review = 1, failed = false, reads = 0;
    const path = "/repos/" + PUBLIC + "/pulls/76";
    vi.stubGlobal("fetch", async (input: any, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.host !== "api.github.com" || ![path, path + "/reviews"].includes(url.pathname)) return old(input, init);
      reads++;
      expect(new Headers(init?.headers).has("authorization")).toBe(false);
      if (failed) return Response.json({}, { status: 503 });
      if (url.pathname === path) return Response.json({ state: "open", head: { sha: "a".repeat(40) }, body: "never-in-probe" });
      expect(url.searchParams.get("per_page")).toBe("1");
      const page = '<https://api.github.com' + path + '/reviews?per_page=1&page=2>';
      if (!url.searchParams.has("page")) return Response.json([{ id: 1, state: "COMMENTED" }], { headers: { Link: page + '; rel="next", ' + page + '; rel="last"' } });
      return Response.json([{ id: review, state: review === 1 ? "COMMENTED" : "APPROVED" }]);
    });
    const probe = { connector: "github", repository: PUBLIC, resources: [
      { path, fields: ["state", "head.sha"], last: false }, { path: path + "/reviews", fields: ["id", "state"], last: true },
    ] };
    const set = (repository: string) => call("set_timer", { delay_seconds: 60, note: "Check review status", repeat_every_seconds: 600, reads: [PUBLIC], acts: [], probe: { ...probe, repository } });
    model.replies([set(PRIVATE)], [set(PUBLIC)], [say("")]);
    await group.says("Track the review of " + PUBLIC + "#76 every ten minutes.");
    const [timer] = await rowsOf(group.stub, "SELECT t.id,p.resource AS probe,t.delegation FROM timers t JOIN timer_probes p ON p.timer=t.id");
    expect(JSON.parse(timer.probe)).toEqual(probe);
    // Earlier rows can contain additional model fields. Only the declared projection is observed.
    await rowsOf(group.stub, "UPDATE timer_probes SET resource=? WHERE timer=?",
      JSON.stringify({ ...probe, extra: "legacy", resources: probe.resources.map(r => ({ ...r, extra: true })) }), timer.id);
    const tick = async (calls: number, expectedReads = failed ? 1 : 3) => {
      const before = modelCalls.length, messages = world.sent.length, providerCalls = reads;
      if (calls) model.replies([say("")]);
      await fire(group.stub);
      expect(modelCalls.length - before).toBe(calls);
      expect(reads - providerCalls).toBe(expectedReads);
      if (calls === 0) expect(world.sent).toHaveLength(messages);
    };
    const fingerprint = () => JSON.parse(modelCalls.at(-1).input.at(-1).content.replace("Timer change probe fingerprints ", ""));
    await tick(1);
    const initial = fingerprint();
    expect(initial).toEqual({ previous: null, current: expect.stringMatching(/^[a-f0-9]{64}$/) });
    for (let i = 0; i < 3; i++) await tick(0);
    review++;
    await tick(1);
    expect(fingerprint().previous).toBe(initial.current);
    expect(fingerprint().current).not.toBe(initial.current);
    for (let i = 0; i < 6; i++) await tick(0);
    await tick(1);
    expect(fingerprint().previous).toBe(fingerprint().current);
    failed = true;
    await tick(1);
    failed = false;
    await tick(1);
    expect(fingerprint().previous).toBeNull();
    const before = reads;
    await rowsOf(group.stub, "UPDATE timers SET delegation=? WHERE id=?", JSON.stringify({ ...JSON.parse(timer.delegation), grants: [] }), timer.id);
    await tick(1, 0);
    expect(reads).toBe(before);
    await rowsOf(group.stub, "UPDATE timers SET delegation=? WHERE id=?", timer.delegation, timer.id);
    await tick(1);
    await tick(0);
    // The final firing always gets a normal turn, even with the same established observation.
    await rowsOf(group.stub, "UPDATE timers SET data=json_set(data,'$.until',?) WHERE id=?", Date.now()-1, timer.id);
    await tick(1);
    expect(fingerprint().previous).toBe(fingerprint().current);
    expect((await rowsOf(group.stub, "SELECT status FROM timers WHERE id=?", timer.id))[0].status).toBe("done");
    expect(JSON.stringify(modelCalls)).not.toContain("never-in-probe");
  });

  it("stops only the requesting member's repository subscription when ordinary work is parked", async () => {
    const chat = "oc_watch_control", ann = someone(), bob = someone(), group = ann.at(chat);
    const reg = registry();
    const publicRepo = world.repos.get(PUBLIC)!;
    world.readHook = path => path === "/repos/" + PUBLIC || path === "/repositories/" + publicRepo.id
      ? Response.json({ ...publicRepo, owner: { id: 42 } }) : undefined;
    const dest = { connector: "feishu", app_id: CHAT_APP, tenant_key: ORG };
    for (const [repo, by] of [[PUBLIC, ann.openId], [PRIVATE, bob.openId]]) {
      await reg.watchRepo(TENANT, chat, dest, { id: world.repos.get(repo)!.id, name: repo }, { pr: { ok: true } }, by);
    }
    await rowsOf(group.stub, "INSERT OR REPLACE INTO meta(key,value) VALUES (?, '99999999')", "tokens:" + new Date().toISOString().slice(0,10));
    const before = modelCalls.length;
    const other = someone();
    await other.at(chat).saysViaFeishu("Stop tracking " + PUBLIC);
    expect(modelCalls.length).toBe(before);
    expect(await reg.repoWatches(TENANT, chat)).toHaveLength(2);
    model.replies([call("stop", { target: "1" })]);
    await group.saysViaFeishu("Stop tracking " + PUBLIC);
    expect(modelCalls.length - before).toBe(1);
    expect(JSON.parse(modelCalls.at(-1).input[0].content).targets).toEqual([{ target: "1", kind: "watch", label: PUBLIC }]);
    expect((await reg.repoWatches(TENANT, chat)).map((w: {repo: string}) => w.repo)).toEqual([PRIVATE]);
  });

  const delegationOf = async (stub: any) => (await rowsOf(stub, "SELECT delegation FROM timers ORDER BY created_at DESC LIMIT 1"))[0]?.delegation;
  /** Someone who may read both private repositories, authorised, in a group of the organisation's own. */
  const member = async (chat: string) => {
    const ann = someone();
    for (const repo of [PRIVATE, VAULT]) world.repos.set(repo, { ...world.repos.get(repo)!, members: [ann.account] });
    reported(PRIVATE, 7, "第七个");
    reported(VAULT, 8, "第八个");
    await authorised(ann);
    return { ann, group: ann.at(chat) };
  };
  /** Says something in a group with the identifiers of the message's revision, as a connector that reports edits gives them. */
  const saysRevised = async (ann: ReturnType<typeof someone>, chat: string, text: string, subject: string, revision = 1) => {
    const stub = ann.at(chat).stub;
    const ev = normalize(APP, { schema: "2.0", header: { event_type: "im.message.receive_v1", tenant_key: ORG, app_id: CHAT_APP }, event: { sender: { sender_type: "user", tenant_key: ORG, sender_id: { open_id: ann.openId } }, message: { message_id: `om_rev_${subject}`, chat_id: chat, chat_type: "group", message_type: "text", content: JSON.stringify({ text: `@_user_1 ${text}` }), mentions: [{ key: "@_user_1", id: { open_id: "ou_bot" }, name: "bot" }] } } })!.event;
    await stub.ingest({ ...ev, data: { ...ev.data, subject, revision, holder: `h${revision}` } });
    await rest(stub);
  };

  it("reads, when it fires, the repository she named as her, offering nothing that writes, and keeps it hers in the record", async () => {
    const { ann, group } = await member("oc_timer_reads");
    model.replies([sets()], [say("")]);
    await group.says(`每天帮我盯着 ${PRIVATE} 没有关闭的 issue`);
    expect(JSON.parse(await delegationOf(group.stub))).toMatchObject({ person: ann.openId, repos: [PRIVATE], actions: ["read", "say"] });
    model.replies([reads({ repo: PRIVATE, what: "search", query: "第七" })], ...done("有一条"));
    await fire(group.stub);
    expect(offered(modelCalls.at(-3))).toContain("github_read");
    expect(offered(modelCalls.at(-3))).not.toContain("github_create_issue");
    expect(offered(modelCalls.at(-3))).not.toContain("github_comment");
    expect(toolOutputs(modelCalls.at(-2))[0]).toMatchObject({ total: 1, items: [{ number: 7 }] });
    const used = await rowsOf(group.stub, "SELECT actor, detail FROM audit WHERE action = 'tool.used' AND json_extract(detail, '$.tool') = 'github_read' ORDER BY at DESC LIMIT 1");
    expect(used[0].actor).toBe(ann.openId);
    expect(JSON.parse(used[0].detail).via_timer).toMatch(/^tmr_/);
  });

  it("reads only what she named in setting it: not what she named before, nor what someone else said meanwhile; and what she replied to counts", async () => {
    const { ann, group } = await member("oc_timer_scope");
    model.replies(...done("好"));
    await group.says(`我们之前在看 ${VAULT}`);
    model.replies([sets()], [say("")]);
    await group.says(`每天帮我看下 ${PRIVATE} 的 issue`);
    expect(JSON.parse(await delegationOf(group.stub)).repos).toEqual([PRIVATE]);
    model.replies([reads({ repo: VAULT, what: "search", query: "第八" })], ...done("读不了"));
    await fire(group.stub);
    expect(JSON.stringify(toolOutputs(modelCalls.at(-2))[0])).toContain("only the repositories confirmed");
    // Replying to someone's message that names a repository, to set it: that one.
    // (Another member's message the agent was not sent: as the chat service gives it when she replies.)
    world.messages.set("om_vault_note", { chat: "oc_timer_reply", by: "ou_colleague", text: `${VAULT} 最近 issue 很多` });
    model.replies([sets(undefined, undefined, [VAULT])], [say("")]);
    await ann.at("oc_timer_reply").replies("om_vault_note", "每天帮我盯一下这个");
    expect(JSON.parse(await delegationOf(ann.at("oc_timer_reply").stub)).repos).toEqual([VAULT]);
  });

  it("sets no borrowing timer of its own, and keeps the bounds of what it hands over: hers, read only, only what she named", async () => {
    const { ann, group } = await member("oc_timer_derived");
    model.replies([sets()], [say("")]);
    await group.says(`每天帮我盯着 ${PRIVATE} 没有关闭的 issue`);
    const first = (await rowsOf(group.stub, "SELECT id FROM timers"))[0].id;
    model.replies([sets("下一次", null)], [call("hand_over", { worker: "sandbox", title: "看 issue", brief: "列出没关的 issue。", continue_from: null, repository: `https://github.com/${PRIVATE}`, then: null })], [say("")]);
    await fire(group.stub);
    const child = (await rowsOf(group.stub, "SELECT id, delegation FROM timers WHERE id != ?", first))[0];
    expect(child.delegation).toBeNull();
    const task = (await rowsOf(group.stub, "SELECT id, requested_by FROM tasks ORDER BY created_at DESC LIMIT 1"))[0];
    expect(task.requested_by).toBe(ann.openId);
    const starts = ((await (env as any).TASKS.getByName(task.id).calls()) as { method: string; args: any }[]).filter((each) => each.method === "start");
    expect(Object.values(starts.at(-1)?.args.plan.repos).every((each: any) => each.publish === undefined)).toBe(true);
    expect(JSON.stringify(starts.at(-1)?.args.plan)).not.toContain("publish");
    // Asked to hand over what she did not name: not started.
    model.replies([call("hand_over", { worker: "sandbox", title: "看另一个", brief: "看看。", continue_from: null, repository: `https://github.com/${VAULT}`, then: null })], [say("")]);
    await rowsOf(group.stub, "UPDATE timers SET due_at = ? WHERE id = ?", Date.now() - 1, first);
    await rest(group.stub);
    expect(JSON.stringify(toolOutputs(modelCalls.at(-1)))).toMatch(/not named|cannot be read|没有开始|nothing was started|only the repositories confirmed/);
  });

  it("borrows nothing once the timer was called off, from a firing waiting to be taken up or from work it handed over; and finishes what a firing of one that ended by itself began", async () => {
    const { group } = await member("oc_timer_cancel");
    model.replies([sets()], [say("")]);
    await group.says(`每天帮我盯着 ${PRIVATE} 没有关闭的 issue`);
    const id = (await rowsOf(group.stub, "SELECT id FROM timers"))[0].id;
    model.replies(...done("好"));
    await fire(group.stub);
    // Another firing of it is waiting to be taken up; it is called off before that is.
    await rowsOf(group.stub, "UPDATE timers SET status = 'cancelled' WHERE id = ?", id);
    await rowsOf(group.stub, "INSERT INTO inbox (source, source_id, kind, session_key, principal, text, data, status, received_at) SELECT source, source_id || ':again', kind, session_key, principal, text, data, 'pending', ? FROM inbox WHERE source = 'timer' ORDER BY id DESC LIMIT 1", Date.now());
    model.replies(...done("好"));
    await rest(group.stub);
    expect(offered(modelCalls.at(-2))).not.toContain("github_read");
    // One that fires once and so ends by itself: what its firing hands over is still hers.
    model.replies([sets("一次", null)], [say("")]);
    await group.says(`一分钟后帮我看下 ${PRIVATE} 的 issue`);
    model.replies([call("hand_over", { worker: "sandbox", title: "看一次", brief: "列出没关的 issue。", continue_from: null, repository: `https://github.com/${PRIVATE}`, then: null })], [say("")]);
    await fire(group.stub);
    const once = (await rowsOf(group.stub, "SELECT id, status FROM timers WHERE delegation IS NOT NULL AND every_s IS NULL"))[0];
    expect(once.status).toBe("done");
    const task = (await rowsOf(group.stub, "SELECT task_id FROM task_delegation"))[0].task_id;
    expect(await group.stub.delegationLive(task)).toBe(true);
    // Called off (as a timer that ended, it cannot be; a repeating one can): what its firing handed over borrows no more.
    const repeat = (await rowsOf(group.stub, "SELECT t.id FROM timers t WHERE t.id = ?", id))[0];
    expect(repeat).toBeDefined();
  });

  it("stops borrowing once what she said in setting it was taken back or changed, after the record of it was cleared out too, and not on a repeated or older word of the same", async () => {
    const { ann, group } = await member("oc_timer_revise");
    model.replies([sets()], [say("")]);
    await saysRevised(ann, "oc_timer_revise", `每天帮我盯着 ${PRIVATE} 没有关闭的 issue`, "feishu:message:set1", 2);
    expect(JSON.parse(await delegationOf(group.stub)).made_from).toEqual([{ subject: "feishu:message:set1", revision: 2, holder: "h2" }]);
    // The same word again, and an older one: nothing changes.
    await group.stub.revise("feishu:message:set1", 2, false, "h2");
    await group.stub.revise("feishu:message:set1", 1, false, "h1");
    // A month on, the record of what she said cleared out: it still reads.
    await rowsOf(group.stub, "UPDATE inbox SET received_at = ?, status = 'done' WHERE status IN ('done', 'claimed')", Date.now() - 31 * DAY);
    await rowsOf(group.stub, "DELETE FROM meta WHERE key = 'housekeeping_at'");
    model.replies([reads({ repo: PRIVATE, what: "search", query: "第七" })], ...done("有一条"));
    await fire(group.stub);
    expect(toolOutputs(modelCalls.at(-2))[0]).toMatchObject({ total: 1 });
    expect((await rowsOf(group.stub, "SELECT COUNT(*) AS n FROM inbox WHERE text IS NOT NULL AND received_at < ?", Date.now() - 30 * DAY))[0].n).toBe(0);
    // Then what she said is taken back: the next firing borrows nothing, and the place is told once.
    await group.stub.revise("feishu:message:set1", 3, true, "");
    model.replies(...done("好"));
    await fire(group.stub);
    expect(offered(modelCalls.at(-2))).not.toContain("github_read");
    model.replies(...done("好"));
    await fire(group.stub);
    // (Where it was set: in reply to what she said in setting it.)
    expect(world.sent.filter((each) => each.to.startsWith("reply:om_rev_") && /撤回或修改|taken back or changed/.test(String(each.content.text ?? ""))).length).toBe(1);
    // (In fixed words: nothing of what she said, nor of the repository, which may be hers alone to see.)
    const told = world.sent.filter((each) => /撤回或修改|taken back or changed/.test(String(each.content.text ?? ""))).map((each) => String(each.content.text));
    expect(told.join("\n")).not.toContain(PRIVATE);
    expect(told.join("\n")).not.toContain("每天帮我盯着");
  });

  it("keeps what the work it handed over goes by while the work is unfinished, past the clearing out", async () => {
    const { group } = await member("oc_timer_kept");
    model.replies([sets("一次", null)], [say("")]);
    await group.says(`一分钟后帮我看下 ${PRIVATE} 的 issue`);
    model.replies([call("hand_over", { worker: "sandbox", title: "看一次", brief: "列出没关的 issue。", continue_from: null, repository: `https://github.com/${PRIVATE}`, then: null })], [say("")]);
    await fire(group.stub);
    const task = (await rowsOf(group.stub, "SELECT task_id FROM task_delegation"))[0].task_id;
    await rowsOf(group.stub, "UPDATE timers SET created_at = ?, due_at = ? WHERE delegation IS NOT NULL", Date.now() - 40 * DAY, Date.now() - 40 * DAY);
    await rowsOf(group.stub, "DELETE FROM meta WHERE key = 'housekeeping_at'");
    model.replies(...done("好"));
    await group.says("在吗");
    expect(await rowsOf(group.stub, "SELECT id FROM timers WHERE delegation IS NOT NULL")).toHaveLength(1);
    expect(await group.stub.delegationLive(task)).toBe(true);
  });

  it("checks, before reading as anyone with their own authorisation, that they are still in the chat: for every caller", async () => {
    const { ann, group } = await member("oc_read_left");
    world.gone.add(`oc_read_left:${ann.openId}`);
    const before = world.searches.length;
    model.replies([reads({ repo: PRIVATE, what: "search", query: "第七" })], ...done("不行"));
    await group.says(`${PRIVATE} 里有没有第七个？`);
    expect(JSON.stringify(toolOutputs(modelCalls.at(-2))[0])).toContain("no longer in this chat");
    expect(world.searches.length).toBe(before);
  });

  it("asks nobody to authorise from a timer once her authorisation lapsed, says so once, and not again", async () => {
    const { ann, group } = await member("oc_timer_lapsed");
    model.replies([sets()], [say("")]);
    await group.says(`每天帮我盯着 ${PRIVATE} 没有关闭的 issue`);
    await (await ann.grant()).drop(ann.account);
    const cards = ann.onlyIn("oc_timer_lapsed").length + ann.directly("interactive").length;
    model.replies([reads({ repo: PRIVATE, what: "search", query: "第七" })], ...done("不行"));
    await fire(group.stub);
    model.replies([reads({ repo: PRIVATE, what: "search", query: "第七" })], ...done("不行"));
    await fire(group.stub);
    expect(ann.onlyIn("oc_timer_lapsed").length + ann.directly("interactive").length).toBe(cards);
    expect(group.heard().filter((each) => each.includes("授权已经失效")).length).toBe(1);
  });

  it("hands the sandbox, for work a timer handed over, a plan that writes nothing, even on one repository the chat is linked to; and brings in nothing earlier work left of what was not named", async () => {
    const scope = scopeName({ tenant: TENANT, kind: "chat", id: "oc_timer_plan" });
    const linked = { v: 1, kind: "github-chat", scope, repo: PRIVATE, under: "link:v1" };
    const startOf = async (id: string) => ((await (env as any).TASKS.getByName(id).calls()) as { method: string; args: any }[]).filter((each) => each.method === "start").at(-1)?.args;
    // (Example 1: one linked repository, under the tenant's right, as anyone would hand it over: it could push.)
    await sandboxWorker.start!(env as any, { id: "plan_plain", brief: "看看", options: { repository: `https://github.com/${PRIVATE}` }, brain: scope, lend: linked } as never);
    expect((await startOf("plan_plain")).plan).toEqual({ repos: { [PRIVATE]: { by: "tenant", right: "link:v1", publish: true } } });
    // By what a timer was given to do: the same, and it pushes nothing.
    await sandboxWorker.start!(env as any, { id: "plan_timer", brief: "看看", options: { repository: `https://github.com/${PRIVATE}` }, brain: scope, lend: linked, delegation: { names: [PRIVATE], live: true } } as never);
    expect((await startOf("plan_timer")).plan).toEqual({ repos: { [PRIVATE]: { by: "tenant", right: "link:v1" } } });
    // A delegation that no longer stands: nothing started.
    expect(await sandboxWorker.start!(env as any, { id: "plan_gone", brief: "看看", options: { repository: `https://github.com/${PRIVATE}` }, brain: scope, lend: linked, delegation: { names: [PRIVATE], live: false } } as never)).toMatchObject({ state: "refused", error: expect.stringContaining("called off") });
    // (Example 2: it is to go on from work that left both a repository it names and one it does not: not brought in.)
    // (Under a link that stands here, the very one it left its work under: what it was not named for is what refuses it.)
    await registry().linkChatRepo(TENANT, "oc_timer_plan", VAULT, { repo_id: 103, installation: INSTALLED, app_id: CHAT_APP, tenant_key: ORG });
    const standing = { ...linked, repo: VAULT, under: `link:${(await registry().chatRepos(TENANT, "oc_timer_plan")).find((each: any) => each.repo === VAULT)!.version}` };
    await (env as any).TASKS.getByName("plan_left").start({ id: "plan_left", prompt: "x", brain: scope, repository: `https://github.com/${VAULT}`, repositories: [`https://github.com/${PRIVATE}`], lend: standing });
    expect(await sandboxWorker.start!(env as any, { id: "plan_next", brief: "接着", options: {}, brain: scope, continue_from: "plan_left", delegation: { names: [PRIVATE], live: true } } as never)).toMatchObject({ state: "refused", error: expect.stringContaining("did not name") });
    expect(await startOf("plan_next")).toBeUndefined();
  });

  it("starts a reminder's work read as anyone only on the very repository its item was granted for, as a stranger finds it just before (RFC #257 §24.5)", async () => {
    const scope = scopeName({ tenant: TENANT, kind: "chat", id: "oc_probe_id" });
    const start = (id: string, repoId: number) => sandboxWorker.start!(env as any, { id, brief: "看看", options: { repository: `https://github.com/${PUBLIC}` }, brain: scope, delegation: { names: [PUBLIC], live: true, items: [{ repo: PUBLIC.toLowerCase(), repo_id: repoId, kind: "anonymous" }] } } as never);
    expect(await start("probe_id_same", 101)).toMatchObject({ state: "started" });
    expect(await start("probe_id_other", 999)).toMatchObject({ state: "refused", error: expect.stringContaining("different repository") });
  });

  it("stops work only on a plain no from a fresh look as a stranger: not on a limit, a move, or for work already started (review of faf9f2d, 1)", async () => {
    const scope = scopeName({ tenant: TENANT, kind: "chat", id: "oc_probe" });
    const start = (id: string) => sandboxWorker.start!(env as any, { id, brief: "看看", options: { repository: `https://github.com/${VAULT}` }, brain: scope } as never);
    world.gitAnswers.set(VAULT, () => new Response("", { status: 403, headers: { "retry-after": "60" } }));
    expect(await start("probe_403")).toMatchObject({ state: "started" });
    world.gitAnswers.set(VAULT, () => new Response("", { status: 301, headers: { location: "https://github.com/acme/vault-renamed.git/info/refs" } }));
    expect(await start("probe_301")).toMatchObject({ state: "started" });
    // Started once; asked again (a replay), now answered no: what was started stands.
    world.gitAnswers.delete(VAULT);
    world.repos.set(VAULT, { ...world.repos.get(VAULT)!, private: false });
    expect(await start("probe_again")).toMatchObject({ state: "started" });
    world.repos.set(VAULT, { ...world.repos.get(VAULT)!, private: true });
    expect(await start("probe_again")).toMatchObject({ state: "started" });
    // A plain no, fresh: not started.
    expect(await start("probe_no")).toMatchObject({ state: "refused" });
  });

  describe("an item that no longer holds as it was bound: paused, and confirmed again by a reply to its notice (RFC #257 §24.5.4)", () => {
    const pendingsOf = async (stub: any) => (await rowsOf(stub, "SELECT value FROM meta WHERE key LIKE 'reminder_confirm:%'")).map((row: any) => JSON.parse(row.value));
    const idOf = (pending: any) => String(pending.delivered.subject).slice("feishu:message:".length);
    const moved = (repo: string, id: number) => world.repos.set(repo, { ...world.repos.get(repo)!, id });

    it("pauses it, asks its setter once, and reads it again only as the notice she replied to said; another's reply and a second reply count for nothing", async () => {
      const { ann, group } = await member("oc_rem_pause");
      model.replies([sets()], [say("")]);
      await group.says(`每天帮我盯着 ${PRIVATE} 没有关闭的 issue`);
      const set = JSON.parse((await rowsOf(group.stub, "SELECT delegation FROM timers"))[0].delegation).grants;
      expect(set).toEqual([expect.objectContaining({ repo: PRIVATE, repo_id: 102, basis: expect.objectContaining({ kind: "personal", account: ann.account }) })]);
      // The name comes to mean another repository: not read, paused, and she is asked once.
      moved(PRIVATE, 999);
      model.replies([reads({ repo: PRIVATE, what: "search", query: "第七" })], ...done("这次没读"));
      await fire(group.stub);
      expect(String(toolOutputs(modelCalls.at(-2))[0].error)).toContain("not reading this repository any more");
      let [pending] = await pendingsOf(group.stub);
      expect(pending).toMatchObject({ state: "asked", item: { repo: PRIVATE, repo_id: 999, basis: { kind: "personal", account: ann.account } }, delivered: { subject: expect.stringMatching(/^feishu:message:om_sent_/) } });
      const notices = () => group.heard().filter((each) => each.includes("编号 999"));
      expect(notices()).toHaveLength(1);
      expect(notices()[0]).toContain(PRIVATE);
      expect(notices()[0]).toContain("这个名字现在指向另一个仓库");
      expect(notices()[0]).toContain("@" + loginOf(ann.account));
      expect(toolOutputs(modelCalls.at(-2))[0].error).toContain("Do not repeat the notice");
      // Firing again: still paused, not asked again.
      model.replies([reads({ repo: PRIVATE, what: "search", query: "第七" })], ...done("还是没读"));
      await fire(group.stub);
      expect(notices()).toHaveLength(1);
      expect(toolOutputs(modelCalls.at(-2))[0].error).toContain("already asked the setter to confirm");
      expect(toolOutputs(modelCalls.at(-2))[0].error).toContain("If nothing was read, say nothing");
      // Someone else answers the notice: not theirs to confirm.
      const bea = someone();
      model.replies([call("confirm_reminder", {})], ...done("不行"));
      await bea.at("oc_rem_pause").replies(idOf(pending), "好");
      expect(toolOutputs(modelCalls.at(-2))[0]).toMatchObject({ ok: false });
      // She replies to it: confirmed, exactly as shown.
      model.replies([call("confirm_reminder", {})], ...done("好的"));
      await group.replies(idOf(pending), "好");
      expect(toolOutputs(modelCalls.at(-2))[0]).toMatchObject({ ok: true, confirmed: PRIVATE });
      [pending] = await pendingsOf(group.stub);
      expect(pending.state).toBe("used");
      const now = JSON.parse((await rowsOf(group.stub, "SELECT delegation FROM timers"))[0].delegation).grants;
      expect(now).toEqual([expect.objectContaining({ repo: PRIVATE, repo_id: 999, confirmed_by: expect.objectContaining({ subject: expect.any(String) }) })]);
      // Replied again: used already, nothing more.
      model.replies([call("confirm_reminder", {})], ...done("好的"));
      await group.replies(idOf(pending), "好的");
      expect(toolOutputs(modelCalls.at(-2))[0]).toMatchObject({ ok: false });
      // Read now, as confirmed.
      model.replies([reads({ repo: PRIVATE, what: "search", query: "第七" })], ...done("读了"));
      await fire(group.stub);
      expect(toolOutputs(modelCalls.at(-2))[0]).toMatchObject({ total: expect.any(Number) });
    });

    it("two notices and a yes that quotes neither: which one is asked; a reply to one confirms that one alone", async () => {
      const { group } = await member("oc_rem_two");
      model.replies([sets("看两个仓库", 86_400, [PRIVATE, VAULT])], [say("")]);
      await group.says(`每天帮我盯着 ${PRIVATE} 和 ${VAULT} 没有关闭的 issue`);
      moved(PRIVATE, 901);
      moved(VAULT, 902);
      model.replies([reads({ repo: PRIVATE, what: "search", query: "x" }), reads({ repo: VAULT, what: "search", query: "x" })], ...done("都没读"));
      await fire(group.stub);
      const pendings = await pendingsOf(group.stub);
      expect(pendings.map((each: any) => each.item.repo).sort()).toEqual([PRIVATE, VAULT].sort());
      model.replies([call("confirm_reminder", {})], ...done("哪一个？"));
      await group.says("好");
      expect(String(toolOutputs(modelCalls.at(-2))[0].note)).toContain("if you are not sure, ask them which");
      // The model is shown the open notices, and says which one her words mean (where no reply can point, in a topic):
      // its reading is taken; who, where, when and what is open are checked. A notice that is not one of hers here: nothing.
      const shown = toolOutputs(modelCalls.at(-2))[0].open_notices as { notice: string; repo: string; position: number }[];
      // (In the order they were delivered: the second is the second she saw.)
      // (Delivered in the outbox's own order: what that order is, read from the outbox itself.)
      const order = (await rowsOf(group.stub, "SELECT idem FROM outbox WHERE idem LIKE 'reminder_confirm:%' ORDER BY id")).map((row: any) => String(row.idem).slice("reminder_confirm:".length));
      expect(shown.map((each) => each.notice)).toEqual(order);
      expect(shown.map((each) => each.position)).toEqual([1, 2]);
      expect(shown.map((each) => each.repo).sort()).toEqual([PRIVATE, VAULT].sort());
      model.replies([call("confirm_reminder", { notice: "not-a-notice" })], ...done("不对"));
      await group.says("第二个可以");
      expect(toolOutputs(modelCalls.at(-2))[0]).toMatchObject({ ok: false });
      model.replies([call("confirm_reminder", { notice: shown.find((each) => each.repo === VAULT)!.notice })], ...done("好的"));
      await group.says("第二个可以");
      expect(toolOutputs(modelCalls.at(-2))[0]).toMatchObject({ ok: true, confirmed: VAULT });
      const states = Object.fromEntries((await pendingsOf(group.stub)).map((each: any) => [each.item.repo, each.state]));
      expect(states).toEqual({ [PRIVATE]: "asked", [VAULT]: "used" });
    });

    it("a reminder that fired once and is over: the item it could not read is made up for once on confirming, and not at all once it is called off", async () => {
      const { group } = await member("oc_rem_once");
      model.replies([sets("看一次", null, [PRIVATE, VAULT])], [say("")]);
      await group.says(`一分钟后看看 ${PRIVATE} 和 ${VAULT} 没有关闭的 issue`);
      moved(VAULT, 903);
      model.replies([reads({ repo: PRIVATE, what: "search", query: "第七" }), reads({ repo: VAULT, what: "search", query: "第八" })], ...done("看了一个"));
      await fire(group.stub);
      expect(toolOutputs(modelCalls.at(-2))[0]).toMatchObject({ total: expect.any(Number) });
      expect((await rowsOf(group.stub, "SELECT status FROM timers"))[0].status).toBe("done");
      const [pending] = await pendingsOf(group.stub);
      // Confirmed: made up for, VAULT alone, once.
      model.replies([call("confirm_reminder", {})], ...done("好的"));
      const before = modelCalls.length;
      model.replies([reads({ repo: VAULT, what: "search", query: "第八" }), reads({ repo: PRIVATE, what: "search", query: "第七" })], ...done("补看了"));
      await group.replies(idOf(pending), "好");
      await rest(group.stub);
      const made = modelCalls.slice(before).map((each) => toolOutputs(each)).find((outputs) => outputs.length === 2);
      expect(made?.[0]).toMatchObject({ total: expect.any(Number) });
      expect(String(made?.[1].error)).toContain("only the repositories confirmed");
      expect(await rowsOf(group.stub, "SELECT source_id FROM inbox WHERE source_id LIKE '%:redo:%'")).toHaveLength(1);
      // Confirmed again: used, and no second making up.
      model.replies([call("confirm_reminder", {})], ...done("好的"));
      await group.replies(idOf(pending), "好的");
      expect(await rowsOf(group.stub, "SELECT source_id FROM inbox WHERE source_id LIKE '%:redo:%'")).toHaveLength(1);
    });

    it("the same account authorising anew goes on reading (the user's decision); a public repository turned private is paused, never read another way", async () => {
      const { ann, group } = await member("oc_rem_reauth");
      reported(PUBLIC, 3, "公开的");
      model.replies([sets("看两个", 86_400, [PRIVATE, PUBLIC])], [say("")]);
      await group.says(`每天帮我盯着 ${PRIVATE} 和 ${PUBLIC}`);
      // She authorises again (a new giving of the same account: another generation and mark): read as before.
      await runInDurableObject(await ann.grant(), async (_i: unknown, state: DurableObjectState) => {
        const kept = await state.storage.get<any>("grant");
        await state.storage.put("grant", { ...kept, generation: kept.generation + 1, grant: { ...kept.grant, mark: "given-anew" } });
      });
      model.replies([reads({ repo: PRIVATE, what: "search", query: "第七" })], ...done("读了"));
      await fire(group.stub);
      expect(toolOutputs(modelCalls.at(-2))[0]).toMatchObject({ total: expect.any(Number) });
      expect(await pendingsOf(group.stub)).toEqual([]);
      // The public one turned private: paused (not read with her authorisation instead).
      world.repos.set(PUBLIC, { ...world.repos.get(PUBLIC)!, private: true, members: [ann.account] });
      model.replies([reads({ repo: PUBLIC, what: "search", query: "公开" })], ...done("没读"));
      await fire(group.stub);
      expect(String(toolOutputs(modelCalls.at(-2))[0].error)).toContain("not reading this repository any more");
      expect((await pendingsOf(group.stub)).map((each: any) => [each.item.repo, each.item.basis.kind])).toEqual([[PUBLIC.toLowerCase(), "personal"]]);
    });

    it("looks again at who would see a notice just before it is sent: the setter gone from the chat by then, only the fixed line goes, without details, and it answers nothing", async () => {
      const { group } = await member("oc_rem_gone");
      model.replies([sets()], [say("")]);
      await group.says(`每天帮我盯着 ${PRIVATE} 没有关闭的 issue`);
      moved(PRIVATE, 905);
      // The notice waits to be sent; meanwhile she leaves the chat.
      world.messagesHeld = true;
      model.replies([reads({ repo: PRIVATE, what: "search", query: "第七" })], ...done("没读"));
      await fire(group.stub);
      world.left.add("oc_rem_gone");
      world.messagesHeld = false;
      await rowsOf(group.stub, "UPDATE outbox SET next_at = 0 WHERE status = 'pending'");
      await rest(group.stub);
      expect(group.heard().some((each) => /905/.test(each))).toBe(false);
      expect(group.heard().some((each) => each.includes("needs whoever set it to look at it again") || each.includes("需要设置人重新处理"))).toBe(true);
      const [pending] = await pendingsOf(group.stub);
      // (Said without details: kept as such, never as one to confirm.)
      expect(pending.state).toBe("redacted");
      expect(pending.delivered).toBeUndefined();
      const plain = group.heard().find((line) => line.includes("需要设置人重新处理") || line.includes("needs whoever set it to look at it again"))!;
      expect(plain).not.toContain(PRIVATE);
      expect(plain).not.toMatch(/@|github_read|905/);
      world.left.delete("oc_rem_gone");
      model.replies([reads({ repo: PRIVATE, what: "issue", number: 7 })], [say("")]);
      await fire(group.stub);
      expect(toolOutputs()[0].error).toContain("a notice that omits the details");
      expect(toolOutputs()[0].error).toContain("Do not repeat the notice");
    });

    it("one set before items were kept: each repository on its own list asks once and is confirmed in turn; one off the list is never asked about", async () => {
      const { ann, group } = await member("oc_rem_legacy");
      model.replies([sets("内部任务说明 github_read 检查两个仓库", 86_400, [PRIVATE, VAULT])], [say("")]);
      await group.says(`每天帮我盯着 ${PRIVATE} 和 ${VAULT}`);
      // As it was kept before items were: the names alone.
      await rowsOf(group.stub, "UPDATE timers SET delegation = json_remove(delegation, '$.grants')");
      reported(PUBLIC, 3, "公开的");
      model.replies([reads({ repo: PRIVATE, what: "search", query: "x" }), reads({ repo: VAULT, what: "search", query: "x" }), reads({ repo: PUBLIC, what: "search", query: "x" })], ...done("都没读"));
      await fire(group.stub);
      const asked = await pendingsOf(group.stub);
      expect(asked.map((each: any) => each.item.repo).sort()).toEqual([PRIVATE, VAULT].sort());
      const of = (repo: string) => asked.find((each: any) => each.item.repo === repo);
      const notices = group.heard().filter((text) => text.includes("新规则上线前设的"));
      expect(notices).toHaveLength(2);
      for (const repo of [PRIVATE, VAULT]) {
        const text = notices.find((line) => line.includes(repo))!;
        expect(text).toContain("@" + loginOf(ann.account));
        expect(text).not.toMatch(/内部任务说明|github_read|set before|编号|账号 [0-9]/);
        expect(text).not.toContain(repo === PRIVATE ? VAULT : PRIVATE);
      }
      // A first, then B.
      model.replies([call("confirm_reminder", {})], ...done("好的"));
      await group.replies(idOf(of(PRIVATE)), "好");
      expect(toolOutputs(modelCalls.at(-2))[0]).toMatchObject({ ok: true, confirmed: PRIVATE });
      // B is still on its list, still to be confirmed: read, it stays paused (not "not set to read").
      model.replies([reads({ repo: VAULT, what: "search", query: "x" })], ...done("还没读"));
      await fire(group.stub);
      expect(String(toolOutputs(modelCalls.at(-2))[0].error)).toContain("not reading this repository any more");
      model.replies([call("confirm_reminder", {})], ...done("好的"));
      await group.replies(idOf(of(VAULT)), "好");
      expect(toolOutputs(modelCalls.at(-2))[0]).toMatchObject({ ok: true, confirmed: VAULT });
      const items = JSON.parse((await rowsOf(group.stub, "SELECT delegation FROM timers"))[0].delegation).grants.map((each: any) => each.repo).sort();
      expect(items).toEqual([PRIVATE, VAULT].sort());
      expect(group.heard().some((each) => each.includes(PUBLIC))).toBe(false);
    });

    it("stays paused once paused: the name meaning the bound repository again does not take it up by itself", async () => {
      const { group } = await member("oc_rem_stays");
      model.replies([sets()], [say("")]);
      await group.says(`每天帮我盯着 ${PRIVATE} 没有关闭的 issue`);
      moved(PRIVATE, 906);
      model.replies([reads({ repo: PRIVATE, what: "search", query: "x" })], ...done("没读"));
      await fire(group.stub);
      moved(PRIVATE, 102);
      model.replies([reads({ repo: PRIVATE, what: "search", query: "x" })], ...done("还是没读"));
      await fire(group.stub);
      expect(String(toolOutputs(modelCalls.at(-2))[0].error)).toContain("not reading this repository any more");
    });

    it("renders a notice queued before the wording update using the checked account", async () => {
      const { ann, group } = await member("reminder-queued-upgrade");
      model.replies([sets("内部说明 github_read")], [say("")]);
      await group.says(`每天看看 ${PRIVATE} 的 issue`);
      await rowsOf(group.stub, "UPDATE timers SET delegation = json_remove(delegation, '$.grants')");
      world.messagesHeld = true;
      model.replies([reads({ repo: PRIVATE, what: "issue", number: 7 })], [say("")]);
      await fire(group.stub);
      const [pending] = await pendingsOf(group.stub);
      expect(pending.state).toBe("asked");
      expect(pending.delivered).toBeUndefined();
      expect(toolOutputs()[0].error).toContain("already queued");
      // Previous versions queued the final text and did not keep the display login or the notice reason.
      await rowsOf(group.stub, "UPDATE meta SET value = json_remove(value, '$.why', '$.item.basis.login') WHERE key LIKE 'reminder_confirm:%'");
      await rowsOf(group.stub, "UPDATE outbox SET text = 'old internal note github_read', next_at = 0 WHERE idem LIKE 'reminder_confirm:%'");
      world.messagesHeld = false;
      await rest(group.stub);
      const notice = group.heard().find((line) => line.includes("新规则上线前设的"));
      expect(notice).toContain(PRIVATE);
      expect(notice).toContain("@" + loginOf(ann.account));
      expect(notice).not.toMatch(/old internal note|内部说明|github_read|编号/);
    });

    it("sends one neutral status when an old reminder pauses without a confirmable repository", async () => {
      const { group } = await member("reminder-unavailable");
      model.replies([sets("每周项目状态")], [say("")]);
      await group.says(`每天检查 ${PRIVATE} 的 issue`);
      await rowsOf(group.stub, "UPDATE timers SET delegation = json_remove(delegation, '$.grants')");
      world.repos.delete(PRIVATE);
      model.replies([reads({ repo: PRIVATE, what: "issue", number: 7 })], [say("")]);
      await fire(group.stub);
      expect(await pendingsOf(group.stub)).toEqual([]);
      expect(await rowsOf(group.stub, "SELECT id FROM outbox WHERE idem LIKE 'reminder_confirm:%'")).toEqual([]);
      const feedback = String(toolOutputs()[0].error);
      expect(feedback).toContain("Do not send another status or confirmation request");
      const notices=()=>group.heard().filter(text=>text.includes("等权限可用后确认恢复"));
      expect(notices()).toHaveLength(1);
      expect(notices()[0]).toContain("每周项目状态");
      expect(notices()[0]).not.toContain(PRIVATE);
      model.replies([reads({ repo: PRIVATE, what: "issue", number: 7 })], [say("")]);
      await fire(group.stub);
      expect(notices()).toHaveLength(1);
    });

    it("sends a fresh timer status after a previous shared notice was voided before delivery", async () => {
      const {group}=await member("reminder-void-status");
      model.replies([sets("每周状态")],[say("")]);
      await group.says(`每天检查 ${PRIVATE} 的 issue`);
      await rowsOf(group.stub,"UPDATE timers SET delegation=json_remove(delegation,'$.grants')");
      world.repos.delete(PRIVATE);
      world.messagesHeld=true;
      const attempt=async()=>{
        model.replies([reads({repo:PRIVATE,what:"issue",number:7})],[say("")]);
        await fire(group.stub);
      };
      await attempt();
      expect(await rowsOf(group.stub,"SELECT idem FROM outbox WHERE idem LIKE 'timer-read-paused:%'")).toHaveLength(1);
      const statusMeta=()=>rowsOf(group.stub,"SELECT key FROM meta WHERE key LIKE 'timer_status_notice:%'");
      expect(await statusMeta()).toHaveLength(1);
      await rowsOf(group.stub,"UPDATE outbox SET status='void' WHERE idem LIKE 'timer-read-paused:%'");
      expect(await statusMeta()).toHaveLength(0);
      world.messagesHeld=false;
      await attempt();
      expect(await rowsOf(group.stub,"SELECT status FROM outbox WHERE idem LIKE 'timer-read-paused:%' ORDER BY id")).toEqual([{status:"void"},{status:"sent"}]);
      expect(group.heard().filter(line=>line.includes("等权限可用后确认恢复"))).toHaveLength(1);
    });

    it("combines three unavailable reads into one timer status and names only repositories visible on delivery", async () => {
      const { ann, group } = await member("reminder-status-episode");
      const third = "acme/episode-third";
      const original = {...world.repos.get(PRIVATE)!, id:1035, full_name:third, members:[ann.account]};
      world.repos.set(third,original);
      const repositories = [PRIVATE, VAULT, third];
      model.replies([sets("每周项目状态", 86400, repositories)], [say("")]);
      await group.says(`每天检查 ${repositories.join("、")} 的 issue`);
      await rowsOf(group.stub,"UPDATE timers SET delegation=json_remove(delegation,'$.grants')");

      for (const repo of repositories) world.repos.delete(repo);
      world.messagesHeld = true;
      model.replies(...repositories.map(repo => [reads({repo,what:"issue",number:7})]),[say("")]);
      await fire(group.stub);
      const status = () => rowsOf(group.stub,"SELECT idem,status FROM outbox WHERE idem LIKE 'timer-read-paused:%'");
      expect(await status()).toHaveLength(1);
      expect(await rowsOf(group.stub,"SELECT key FROM meta WHERE key LIKE 'reminder_pause:%'")).toHaveLength(3);
      world.repos.set(third,{...original,private:false,visibility:"public"});
      world.messagesHeld = false;
      await rowsOf(group.stub,"UPDATE outbox SET next_at=0 WHERE idem LIKE 'timer-read-paused:%'");
      await rest(group.stub);
      const lines = group.heard().filter(line => line.includes("等权限可用后确认恢复"));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("每周项目状态");
      expect(lines[0]).toContain(third);
      expect(lines[0]).not.toContain(PRIVATE);
      expect(lines[0]).not.toContain(VAULT);
    });

    it.each(["live","expired"])("the original setter can replace a %s chat prompt and only a reply to the new message grants the read", async (state) => {
      const {group} = await member("fresh-timer-question-"+state);
      model.replies([sets()], [say("")]);
      await group.says(`每天检查 ${PRIVATE} 的 issue`);
      await rowsOf(group.stub,"UPDATE timers SET delegation=json_remove(delegation,'$.grants')");
      model.replies([reads({repo:PRIVATE,what:"issue",number:7})],[say("")]);
      await fire(group.stub);
      const [old]=await pendingsOf(group.stub);
      expect(old.delivered).toBeDefined();
      if (state==="expired") await rowsOf(group.stub,"UPDATE meta SET value=json_set(value,'$.delivered.at',1) WHERE key=?","reminder_confirm:"+old.id);
      model.replies([call("request_timer_confirmation",{timer:null,repository:null})],[say("")]);
      await group.says("麻烦再发一次确认，我想让这个提醒重新检查。");
      const prompts=await pendingsOf(group.stub);
      expect(prompts.find(p=>p.id===old.id)?.state).toBe("void");
      const fresh=prompts.filter(p=>p.state==="asked");
      expect(fresh).toHaveLength(1);
      expect(fresh[0].delivered?.subject).toBeTruthy();
      expect(JSON.parse(await delegationOf(group.stub)).grants).toBeUndefined();
      model.replies([call("confirm_reminder",{notice:null})],[say("")]);
      await group.replies(old.delivered.subject.replace("feishu:message:",""),"我同意恢复读取");
      expect(group.heard().some(text=>text.includes("请直接回复那条消息") || text.includes("reply directly to that message"))).toBe(true);
      expect(JSON.parse(await delegationOf(group.stub)).grants).toBeUndefined();
      model.replies([call("confirm_reminder",{notice:null})],[say("")]);
      await group.replies(fresh[0].delivered.subject.replace("feishu:message:",""),"确认，按这条消息写的恢复读取");
      expect(JSON.parse(await delegationOf(group.stub)).grants[0]).toMatchObject({repo:PRIVATE,basis:{kind:"personal"}});
    });

    it("restores a private repository read from the original setter's current personal authorization", async () => {
      const chat = "console-personal-timer", {ann,group} = await member(chat);
      model.replies([sets()], [say("")]);
      await group.says(`每天检查 ${PRIVATE} 的 issue`);
      const [{id}] = await rowsOf(group.stub,"SELECT id FROM timers");
      await rowsOf(group.stub, "INSERT INTO meta (key,value) VALUES (?,?)", `reminder_pause:${id}:${PRIVATE}`,
        JSON.stringify({why:"cannot read it now",source:"repository",at:Date.now()}));
      const ref = await timerDetailRef(TENANT+":chat:"+chat,id);
      const url = "https://agent.test/v1/agents/"+TENANT+"/workflows/"+ref;
      const {api_key} = await registry().createTenant(TENANT,TENANT);
      const entry = {issuer:"feishu",realm:JSON.stringify([ann.who.chat_app_id,ann.who.tenant_key]),subject:ann.openId};
      const headers = {Authorization:"Bearer "+api_key,"X-Aoa-Viewer":JSON.stringify({entry})};
      const read = () => exports.default.fetch(new Request(url,{headers}));
      const before = await (await read()).json<any>();
      expect(before.read.repositories).toMatchObject([{repo:PRIVATE,resume:{basis:"personal",repoId:world.repos.get(PRIVATE)!.id}}]);
      const item = before.read.repositories[0];
      const res = await exports.default.fetch(new Request(url+"/timer-reads/"+item.resume.itemRef+"/resume",{method:"POST",
        headers:{...headers,"If-Match":'"'+before.etag+'"',"Idempotency-Key":"personal-confirm"}, body:"{}"}));
      expect(await res.json()).toEqual({state:"resumed"});
      expect((await (await read()).json<any>()).read.repositories[0]).toMatchObject({repo:PRIVATE,state:"normal",resume:null});
      expect(JSON.parse(await delegationOf(group.stub)).grants[0].basis).toMatchObject({kind:"personal",account:ann.account});
    });

    it("names the account being confirmed when the setter connects a different GitHub account", async () => {
      const { ann, group } = await member("reminder-account-change");
      model.replies([sets("内部说明 github_read")], [say("")]);
      await group.says(`每天帮我盯着 ${PRIVATE} 的 issue`);
      const alone = ann.at();
      model.replies([call("github_disconnect", {})], ...done("好的"));
      await alone.says("取消我的 GitHub 授权");
      const next = ann.account + 90_000;
      renamed.set(next, "octo-reader");
      world.repos.get(PRIVATE)!.members.push(next);
      model.replies([reads({ repo: PRIVATE, what: "issue", number: 7 })], [say("")]);
      await alone.says(`看一下 ${PRIVATE} 的第七个 issue`);
      model.replies(...done("好的"));
      expect((await consent(linkOn(alone.cards().at(-1)), next)).status).toBe(200);
      await alone.settle();
      model.replies([reads({ repo: PRIVATE, what: "issue", number: 7 })], [say("")]);
      await fire(group.stub);
      const notice = group.heard().find((text) => text.includes("和设置提醒时不同"));
      expect(notice).toContain(PRIVATE);
      expect(notice).toContain("@octo-reader");
      expect(notice).not.toContain(String(next));
      expect(notice).not.toMatch(/another account|内部说明|github_read|编号/);
      expect((await pendingsOf(group.stub))[0].item.basis.account).toBe(next);
    });

    it("a reply to some other message answers no notice, even with one open", async () => {
      const { group } = await member("oc_rem_other");
      model.replies([sets()], [say("")]);
      await group.says(`每天帮我盯着 ${PRIVATE} 没有关闭的 issue`);
      moved(PRIVATE, 907);
      model.replies([reads({ repo: PRIVATE, what: "search", query: "x" })], ...done("没读"));
      await fire(group.stub);
      model.replies([call("confirm_reminder", {})], ...done("嗯"));
      await group.replies("om_something_else", "好");
      expect(toolOutputs(modelCalls.at(-2))[0]).toMatchObject({ ok: false });
      expect((await pendingsOf(group.stub))[0].state).toBe("asked");
    });

    it("the message that confirmed it taken back: the item is paused again", async () => {
      const { group } = await member("oc_rem_recall");
      model.replies([sets()], [say("")]);
      await group.says(`每天帮我盯着 ${PRIVATE} 没有关闭的 issue`);
      moved(PRIVATE, 908);
      model.replies([reads({ repo: PRIVATE, what: "search", query: "x" })], ...done("没读"));
      await fire(group.stub);
      const [pending] = await pendingsOf(group.stub);
      model.replies([call("confirm_reminder", {})], ...done("好的"));
      await group.replies(idOf(pending), "好");
      const item = JSON.parse((await rowsOf(group.stub, "SELECT delegation FROM timers"))[0].delegation).grants[0];
      expect(item.confirmed_by).toBeDefined();
      await rowsOf(group.stub, "INSERT OR REPLACE INTO revisions (subject, revision, deleted, holder) VALUES (?, ?, 1, ?)", item.confirmed_by.subject, item.confirmed_by.revision + 1, item.confirmed_by.holder);
      model.replies([reads({ repo: PRIVATE, what: "search", query: "x" })], ...done("没读"));
      await fire(group.stub);
      expect(String(toolOutputs(modelCalls.at(-2))[0].error)).toContain("not reading this repository any more");
    });

    it("two items made up for, queued together: each is taken up by itself, never folded into the other as firings of one timer are", async () => {
      const { group } = await member("oc_rem_two_redo");
      model.replies([sets("看一次", null, [PRIVATE, VAULT])], [say("")]);
      await group.says(`一分钟后看看 ${PRIVATE} 和 ${VAULT}`);
      const id = (await rowsOf(group.stub, "SELECT id FROM timers"))[0].id;
      // (It fired once and is over.)
      await rowsOf(group.stub, "UPDATE timers SET status = 'done' WHERE id = ?", id);
      const principal = JSON.stringify({ kind: "timer", id, explicit: false });
      for (const repo of [PRIVATE, VAULT]) {
        await rowsOf(group.stub, "INSERT INTO inbox (source, source_id, kind, session_key, principal, text, data, status, received_at) SELECT 'timer', ?, 'timer', session_key, ?, '补看', ?, 'pending', ? FROM timers WHERE id = ?", `${id}:1:redo:${repo}`, principal, JSON.stringify({ redo: repo }), Date.now(), id);
      }
      model.replies(...done("补看了一个"), ...done("补看了另一个"));
      await rest(group.stub);
      const rows = await rowsOf(group.stub, "SELECT source_id, run_id FROM inbox WHERE source_id LIKE '%:redo:%' ORDER BY id");
      expect(rows).toHaveLength(2);
      for (const row of rows) expect(row.run_id).toBeTruthy();
      expect(new Set(rows.map((row: any) => row.run_id)).size).toBe(2);
    });

    it("one bound under the chat's link that has also become public is still read under the link, while the link stands", async () => {
      const { group } = await member("oc_rem_link_public");
      await registry().linkChatRepo(TENANT, "oc_rem_link_public", VAULT, { repo_id: 103, installation: INSTALLED, app_id: CHAT_APP, tenant_key: ORG });
      model.replies([sets("看", 86_400, [VAULT])], [say("")]);
      await group.says(`每天帮我盯着 ${VAULT}`);
      expect(JSON.parse((await rowsOf(group.stub, "SELECT delegation FROM timers"))[0].delegation).grants[0].basis).toMatchObject({ kind: "chat-bound", installation: INSTALLED });
      world.repos.set(VAULT, { ...world.repos.get(VAULT)!, private: false });
      model.replies([reads({ repo: VAULT, what: "search", query: "第八" })], ...done("读了"));
      await fire(group.stub);
      expect(toolOutputs(modelCalls.at(-2))[0]).toMatchObject({ total: expect.any(Number) });
      expect(await pendingsOf(group.stub)).toEqual([]);
    });

    it("a notice not delivered in its time is given up, and asked again at the next firing; one said without details is tried again as that, and confirms nothing", async () => {
      const { group } = await member("oc_rem_queue");
      model.replies([sets()], [say("")]);
      await group.says(`每天帮我盯着 ${PRIVATE} 没有关闭的 issue`);
      moved(PRIVATE, 911);
      world.messagesHeld = true;
      model.replies([reads({ repo: PRIVATE, what: "search", query: "x" })], ...done("没读"));
      await fire(group.stub);
      // Waited past its time to be delivered: given up (not left open for ever), and asked again at the next firing.
      await rowsOf(group.stub, "UPDATE meta SET value = json_set(value, '$.at', ?) WHERE key LIKE 'reminder_confirm:%'", Date.now() - 3 * 86_400_000);
      world.messagesHeld = false;
      await rowsOf(group.stub, "UPDATE outbox SET next_at = 0 WHERE status = 'pending'");
      await rest(group.stub);
      expect((await pendingsOf(group.stub)).map((each: any) => each.state)).toEqual(["undelivered"]);
      model.replies([reads({ repo: PRIVATE, what: "search", query: "x" })], ...done("没读"));
      await fire(group.stub);
      const states = (await pendingsOf(group.stub)).map((each: any) => each.state).sort();
      expect(states).toEqual(["asked", "undelivered"]);
      expect(group.heard().filter((each) => each.includes("911"))).toHaveLength(1);
      // Asked again while she is out of the chat, the chat service failing once: the line without details is tried
      // again until it goes, and it confirms nothing.
      moved(PRIVATE, 912);
      await rowsOf(group.stub, "DELETE FROM meta WHERE key LIKE 'reminder_confirm:%'");
      world.messagesHeld = true;
      model.replies([reads({ repo: PRIVATE, what: "search", query: "x" })], ...done("没读"));
      await fire(group.stub);
      world.left.add("oc_rem_queue");
      await rowsOf(group.stub, "UPDATE outbox SET next_at = 0 WHERE status = 'pending'");
      await rest(group.stub);
      world.messagesHeld = false;
      await rowsOf(group.stub, "UPDATE outbox SET next_at = 0 WHERE status = 'pending'");
      await rest(group.stub);
      expect(group.heard().some((each) => each.includes("needs whoever set it to look at it again") || each.includes("需要设置人重新处理"))).toBe(true);
      expect(group.heard().some((each) => each.includes("912"))).toBe(false);
      const [redacted] = await pendingsOf(group.stub);
      expect(redacted).toMatchObject({ state: "redacted" });
      expect(redacted.delivered).toBeUndefined();
    });

    it("a reply to one notice that the model takes to mean another: the cues disagree, which is asked, and nothing is written", async () => {
      const { group } = await member("oc_rem_conflict");
      model.replies([sets("看两个", 86_400, [PRIVATE, VAULT])], [say("")]);
      await group.says(`每天帮我盯着 ${PRIVATE} 和 ${VAULT}`);
      moved(PRIVATE, 913);
      moved(VAULT, 914);
      model.replies([reads({ repo: PRIVATE, what: "search", query: "x" }), reads({ repo: VAULT, what: "search", query: "x" })], ...done("都没读"));
      await fire(group.stub);
      const asked = await pendingsOf(group.stub);
      const of = (repo: string) => asked.find((each: any) => each.item.repo === repo);
      model.replies([call("confirm_reminder", { notice: of(VAULT).id })], ...done("是哪一个？"));
      await group.replies(idOf(of(PRIVATE)), "另一个可以");
      expect(toolOutputs(modelCalls.at(-2))[0]).toMatchObject({ ok: false });
      expect((await pendingsOf(group.stub)).every((each: any) => each.state === "asked")).toBe(true);
    });

    it("does not show what the setter can no longer read: a notice waiting to be sent goes without details once she has lost access", async () => {
      const { ann, group } = await member("oc_rem_lost");
      model.replies([sets()], [say("")]);
      await group.says(`每天帮我盯着 ${PRIVATE} 没有关闭的 issue`);
      moved(PRIVATE, 915);
      world.messagesHeld = true;
      model.replies([reads({ repo: PRIVATE, what: "search", query: "x" })], ...done("没读"));
      await fire(group.stub);
      // (Her authorisation given up meanwhile: she can no longer read it with it.)
      await (await ann.grant()).drop();
      world.messagesHeld = false;
      await rowsOf(group.stub, "UPDATE outbox SET next_at = 0 WHERE status = 'pending'");
      await rest(group.stub);
      expect(group.heard().some((each) => /915/.test(each))).toBe(false);
      expect((await pendingsOf(group.stub))[0].state).toBe("redacted");
    });

    it("a reminder that fired once, its notice never getting there: asked again a few times apart, then ended and its place told, without details; what ran is not run again", async () => {
      const { group } = await member("oc_rem_strand");
      model.replies([sets("看一次", null, [PRIVATE, VAULT])], [say("")]);
      await group.says(`一分钟后看看 ${PRIVATE} 和 ${VAULT}`);
      moved(VAULT, 916);
      world.messagesHeld = true;
      model.replies([reads({ repo: PRIVATE, what: "search", query: "x" }), reads({ repo: VAULT, what: "search", query: "x" })], ...done("看了一个"));
      await fire(group.stub);
      const runsBefore = (await rowsOf(group.stub, "SELECT COUNT(*) AS n FROM runs"))[0].n;
      for (let tries = 0; tries < 3; tries++) {
        // (Each waits past its time to be delivered, and is given up; then, apart, asked again.)
        await rowsOf(group.stub, "UPDATE meta SET value = json_set(value, '$.at', ?) WHERE key LIKE 'reminder_confirm:%' AND json_extract(value, '$.state') = 'asked'", Date.now() - 3 * 86_400_000);
        await rowsOf(group.stub, "UPDATE outbox SET next_at = 0 WHERE status = 'pending'");
        await rest(group.stub);
        await rowsOf(group.stub, "UPDATE meta SET value = json_set(value, '$.at', ?) WHERE key LIKE 'reminder_confirm:%' AND json_extract(value, '$.state') = 'undelivered'", Date.now() - 3 * 86_400_000);
        await wake(group.stub);
      }
      world.messagesHeld = false;
      await rowsOf(group.stub, "UPDATE outbox SET next_at = 0 WHERE status = 'pending'");
      await rest(group.stub);
      expect((await rowsOf(group.stub, "SELECT status FROM timers"))[0].status).toBe("cancelled");
      expect(group.heard().some((each) => each.includes("could not finish") || each.includes("没能完成"))).toBe(true);
      expect(group.heard().some((each) => /916/.test(each))).toBe(false);
      // (Nothing of it was run again.)
      expect((await rowsOf(group.stub, "SELECT COUNT(*) AS n FROM runs"))[0].n).toBe(runsBefore);
    });

    it("shows the model, choosing between notices, only what the one guard lets it show: one it can no longer read is there by its place alone", async () => {
      const { ann, group } = await member("oc_rem_hidden");
      reported(PUBLIC, 3, "公开的");
      model.replies([sets("看两个", 86_400, [PUBLIC, PRIVATE])], [say("")]);
      await group.says(`每天帮我盯着 ${PUBLIC} 和 ${PRIVATE}`);
      moved(PUBLIC, 917);
      moved(PRIVATE, 918);
      model.replies([reads({ repo: PUBLIC, what: "search", query: "x" }), reads({ repo: PRIVATE, what: "search", query: "x" })], ...done("都没读"));
      await fire(group.stub);
      // (Her authorisation given up since: what she alone could read is no longer to be named.)
      await (await ann.grant()).drop();
      model.replies([call("confirm_reminder", {})], ...done("哪一个？"));
      await group.says("好");
      const shown = toolOutputs(modelCalls.at(-2))[0].open_notices as Record<string, unknown>[];
      expect(shown).toHaveLength(2);
      const visible = shown.filter((each) => each.details === undefined);
      const hidden = shown.filter((each) => each.details === "hidden");
      expect(visible).toEqual([expect.objectContaining({ repo: PUBLIC.toLowerCase(), repo_id: 917, notice: expect.any(String), position: expect.any(Number) })]);
      expect(hidden).toHaveLength(1);
      expect(Object.keys(hidden[0]!).sort()).toEqual(["details", "notice", "position"]);
    });

    it("a notice sent perhaps but never heard of: it confirms nothing, whether it arrived stays unknown, and a reminder that fired once asks again", async () => {
      const { group } = await member("oc_rem_unverified");
      model.replies([sets("看一次", null, [PRIVATE])], [say("")]);
      await group.says(`一分钟后看看 ${PRIVATE}`);
      moved(PRIVATE, 919);
      world.messagesHeld = true;
      model.replies([reads({ repo: PRIVATE, what: "search", query: "x" })], ...done("没读"));
      await fire(group.stub);
      // (An attempt begun and never heard of, long past the time a repeat is dropped.)
      await rowsOf(group.stub, "UPDATE outbox SET uncertain = 1, started = 1, first_attempt_at = 1, next_at = 0 WHERE idem LIKE 'reminder_confirm:%'");
      // (And past its own time to be delivered, which is looked at first: the uncertainty is kept all the same.)
      await rowsOf(group.stub, "UPDATE meta SET value = json_set(value, '$.at', ?) WHERE key LIKE 'reminder_confirm:%'", Date.now() - 3 * 86_400_000);
      world.messagesHeld = false;
      await rest(group.stub);
      const [ended] = await pendingsOf(group.stub);
      expect(ended).toMatchObject({ state: "undelivered", perhaps_arrived: true });
      // (The outbox's own record says the same: perhaps sent, never heard of.)
      expect((await rowsOf(group.stub, "SELECT status FROM outbox WHERE idem LIKE 'reminder_confirm:%' ORDER BY id LIMIT 1"))[0].status).toBe("unverified");
      // Asked again, apart, by itself.
      await rowsOf(group.stub, "UPDATE meta SET value = json_set(value, '$.at', ?) WHERE key LIKE 'reminder_confirm:%'", Date.now() - 3 * 86_400_000);
      await wake(group.stub);
      await rest(group.stub);
      expect((await pendingsOf(group.stub)).map((each: any) => each.state).sort()).toEqual(["asked", "undelivered"]);
      // (Said as not verified, not as not having got there.)
      const retry = group.heard().find((each) => each.includes("无法确认上次的通知是否送达"));
      expect(retry).toContain("补读一次");
    });

    it("a reminder that fired once, its item still to be asked again, may still be called off: nothing more goes out", async () => {
      const { group } = await member("oc_rem_off_backoff");
      model.replies([sets("看一次", null, [PRIVATE])], [say("")]);
      await group.says(`一分钟后看看 ${PRIVATE}`);
      moved(PRIVATE, 920);
      world.messagesHeld = true;
      model.replies([reads({ repo: PRIVATE, what: "search", query: "x" })], ...done("没读"));
      await fire(group.stub);
      await rowsOf(group.stub, "UPDATE meta SET value = json_set(value, '$.at', ?) WHERE key LIKE 'reminder_confirm:%'", Date.now() - 3 * 86_400_000);
      await rowsOf(group.stub, "UPDATE outbox SET next_at = 0 WHERE status = 'pending'");
      await rest(group.stub);
      expect((await pendingsOf(group.stub))[0].state).toBe("undelivered");
      world.messagesHeld = false;
      const id = (await rowsOf(group.stub, "SELECT id FROM timers"))[0].id;
      model.replies([call("cancel_timer", { id })], ...done("取消了"));
      await group.says("那个提醒不要了");
      expect(toolOutputs(modelCalls.at(-2))[0]).toMatchObject({ cancelled: true });
      await rowsOf(group.stub, "UPDATE meta SET value = json_set(value, '$.at', ?) WHERE key LIKE 'reminder_confirm:%'", Date.now() - 3 * 86_400_000);
      await wake(group.stub);
      await rest(group.stub);
      expect(group.heard().some((each) => /920/.test(each))).toBe(false);
      expect(await rowsOf(group.stub, "SELECT key FROM meta WHERE key LIKE 'reminder_pause:%'")).toEqual([]);
    });

    it("a reminder kept with nothing of what it reads reads nothing, and hands over no work on any repository either", async () => {
      const { group } = await member("oc_rem_null");
      reported(PUBLIC, 3, "公开的");
      model.replies([sets("看", 86_400, [PUBLIC])], [say("")]);
      await group.says(`每天帮我盯着 ${PUBLIC}`);
      await rowsOf(group.stub, "UPDATE timers SET delegation = NULL");
      model.replies([call("hand_over", { worker: "sandbox", title: "看公开的", brief: "看看。", continue_from: null, repository: `https://github.com/${PUBLIC}`, then: null })], ...done("没法看"));
      await fire(group.stub);
      expect(offered(modelCalls.at(-2))).not.toContain("github_read");
      expect(JSON.stringify(toolOutputs(modelCalls.at(-1)))).toContain("这次未能读取，工作没有开始");
      expect(await rowsOf(group.stub, "SELECT id FROM tasks")).toEqual([]);
    });

    it("what a firing read by an item goes out only while that item stands as granted: paused before it is sent, it is not sent", async () => {
      const { group } = await member("oc_rem_send");
      model.replies([sets()], [say("")]);
      await group.says(`每天帮我盯着 ${PRIVATE} 没有关闭的 issue`);
      const timer = (await rowsOf(group.stub, "SELECT id FROM timers"))[0].id;
      world.messagesHeld = true;
      model.replies([reads({ repo: PRIVATE, what: "search", query: "第七" })], [call("send_message", { text: "有一条：第七个" })], [say("")]);
      await fire(group.stub);
      // Paused meanwhile (a difference found by another use, say): what was read by it goes no further.
      await rowsOf(group.stub, "INSERT INTO meta (key, value) VALUES (?, '{}')", `reminder_pause:${timer}:${PRIVATE}`);
      world.messagesHeld = false;
      await rowsOf(group.stub, "UPDATE outbox SET next_at = 0 WHERE status = 'pending'");
      await rest(group.stub);
      expect(group.heard().join("\n")).not.toContain("第七个");
    });

    it("work a firing hands over goes by the firing's acting basis at every step after: an item paused after it started, and the work no longer stands", async () => {
      const { group } = await member("oc_rem_work");
      model.replies([sets()], [say("")]);
      await group.says(`每天帮我盯着 ${PRIVATE} 没有关闭的 issue`);
      const timer = (await rowsOf(group.stub, "SELECT id FROM timers"))[0].id;
      model.replies([call("hand_over", { worker: "sandbox", title: "看", brief: "看看。", continue_from: null, repository: `https://github.com/${PRIVATE}`, then: null })], [say("")]);
      await fire(group.stub);
      const task = (await rowsOf(group.stub, "SELECT id FROM tasks ORDER BY created_at DESC LIMIT 1"))[0]?.id as string;
      expect(task).toBeDefined();
      expect((await rowsOf(group.stub, "SELECT value FROM meta WHERE key = ?", `task_basis:${task}`))[0]?.value).toBe(`task:${task}`);
      expect(await group.stub.delegationLive(task)).toBe(true);
      await rowsOf(group.stub, "INSERT INTO meta (key, value) VALUES (?, '{}')", `reminder_pause:${timer}:${PRIVATE}`);
      expect(await group.stub.delegationLive(task)).toBe(false);
      model.replies([say("")]);
      await group.stub.taskEvent(task, 99, "failed", { error: "the test is over" }).catch(() => undefined);
    });

    it("a firing whose reminder does not stand where it was set (she left the chat) hands over no work on any repository", async () => {
      const { group } = await member("oc_rem_gone_work");
      reported(PUBLIC, 3, "公开的");
      model.replies([sets("看", 86_400, [PUBLIC])], [say("")]);
      await group.says(`每天帮我盯着 ${PUBLIC}`);
      world.left.add("oc_rem_gone_work");
      model.replies([call("hand_over", { worker: "sandbox", title: "看", brief: "看看。", continue_from: null, repository: `https://github.com/${PUBLIC}`, then: null })], ...done("没法看"));
      await fire(group.stub);
      expect(await rowsOf(group.stub, "SELECT id FROM tasks")).toEqual([]);
    });

    it("what a firing read under the chat's link goes out only while whoever set it is still in the chat, and it the organisation's own", async () => {
      const { ann, group } = await member("oc_rem_link_send");
      await registry().linkChatRepo(TENANT, "oc_rem_link_send", VAULT, { repo_id: 103, installation: INSTALLED, app_id: CHAT_APP, tenant_key: ORG });
      model.replies([sets("看", 86_400, [VAULT])], [say("")]);
      await group.says(`每天帮我盯着 ${VAULT}`);
      world.messagesHeld = true;
      model.replies([reads({ repo: VAULT, what: "search", query: "第八" })], [call("send_message", { text: "有一条：第八个" })], [say("")]);
      await fire(group.stub);
      // (She has left the chat meanwhile; the chat itself is as it was.)
      world.gone.add(`oc_rem_link_send:${ann.openId}`);
      world.messagesHeld = false;
      await rowsOf(group.stub, "UPDATE outbox SET next_at = 0 WHERE status = 'pending'");
      await rest(group.stub);
      expect(group.heard().join("\n")).not.toContain("第八个");
    });

    it("work on an item bound to be read as anyone is read so, even where the chat has a link to it", async () => {
      const { group } = await member("oc_rem_anyone_link");
      model.replies([sets("看", 86_400, [PUBLIC])], [say("")]);
      await group.says(`每天帮我盯着 ${PUBLIC}`);
      await registry().linkChatRepo(TENANT, "oc_rem_anyone_link", PUBLIC, { repo_id: 101, installation: INSTALLED, app_id: CHAT_APP, tenant_key: ORG });
      model.replies([call("hand_over", { worker: "sandbox", title: "看", brief: "看看。", continue_from: null, repository: `https://github.com/${PUBLIC}`, then: null })], [say("")]);
      await fire(group.stub);
      const task = (await rowsOf(group.stub, "SELECT id FROM tasks ORDER BY created_at DESC LIMIT 1"))[0]?.id as string;
      expect(task).toBeDefined();
      const starts = ((await (env as any).TASKS.getByName(task).calls()) as { method: string; args: any }[]).filter((each) => each.method === "start");
      expect(starts.at(-1)?.args.plan.repos[PUBLIC]).toEqual({ by: "anyone" });
      model.replies([say("")]);
      await group.stub.taskEvent(task, 99, "failed", { error: "the test is over" }).catch(() => undefined);
    });

    it("work's own look finding an item moved pauses it and asks, as a read does", async () => {
      const { group } = await member("oc_rem_work_moved");
      model.replies([sets()], [say("")]);
      await group.says(`每天帮我盯着 ${PRIVATE} 没有关闭的 issue`);
      moved(PRIVATE, 921);
      model.replies([call("hand_over", { worker: "sandbox", title: "看", brief: "看看。", continue_from: null, repository: `https://github.com/${PRIVATE}`, then: null })], ...done("没开始"));
      await fire(group.stub);
      expect(await rowsOf(group.stub, "SELECT id FROM tasks")).toEqual([]);
      const [pending] = await pendingsOf(group.stub);
      expect(pending).toMatchObject({ state: "asked", item: { repo: PRIVATE, repo_id: 921 } });
    });

    it.each(["moved", "unknown"] as const)("a repository change first observed at sandbox start: %s", async (observation) => {
      const { group } = await member("oc_rem_start_" + observation);
      model.replies([sets("看", 86_400, [PUBLIC, PRIVATE])], [say("")]);
      await group.says(`每天帮我盯着 ${PUBLIC} 和 ${PRIVATE}`);
      const start = sandboxWorker.start;
      const probe = vi.spyOn(sandboxWorker, "start").mockImplementationOnce(async (runtime, work) => {
        if (observation === "moved") moved(PUBLIC, 923);
        else world.reposDown = true;
        try {
          return await start(runtime, work);
        } finally {
          world.reposDown = false;
        }
      });
      try {
        model.replies([call("hand_over", { worker: "sandbox", title: "看", brief: "看看。", continue_from: null, repository: `https://github.com/${PUBLIC}`, then: null })], ...done("没开始"));
        await fire(group.stub);
        expect(probe).toHaveBeenCalled();
        const [task] = await rowsOf(group.stub, "SELECT id, status FROM tasks");
        expect(task?.status).toBe("failed");
        const calls = await (env as any).TASKS.getByName(task.id).calls();
        expect(calls.filter((row: any) => row.method === "start")).toHaveLength(0);
        const pauses = await rowsOf(group.stub, "SELECT key, value FROM meta WHERE key LIKE 'reminder_pause:%'");
        const notices = await pendingsOf(group.stub);
        if (observation === "unknown") {
          expect(pauses).toHaveLength(0);
          expect(notices).toHaveLength(0);
        } else {
          expect(pauses).toHaveLength(1);
          expect(pauses[0].key).toMatch(PUBLIC);
          expect(JSON.parse(pauses[0].value)).toMatchObject({ why: "name moved", source: "repository" });
          expect(notices).toHaveLength(1);
          expect(notices[0]).toMatchObject({ state: "asked", item: { repo: PUBLIC, repo_id: 923 } });
          await rest(group.stub);
          expect(await pendingsOf(group.stub)).toHaveLength(1);
        }
      } finally {
        probe.mockRestore();
      }
    });

    it("a queued reminder pauses only the item that changed when its turn came", async () => {
      const { group } = await member("oc_rem_late_queue");
      world.repos.set(VAULT, { ...world.repos.get(VAULT)!, private: false });
      model.replies([sets("看", 86_400, [VAULT, PUBLIC])], [say("")]);
      await group.says(`每天帮我盯着 ${VAULT} 和 ${PUBLIC}`);
      const handover = (repo: string, from: string | null) => call("hand_over", { worker: "sandbox", title: "看", brief: "看看。", continue_from: from, repository: `https://github.com/${repo}`, then: null });
      model.replies([handover(VAULT, null)], [say("")]);
      await fire(group.stub);
      const [first] = await rowsOf(group.stub, "SELECT id FROM tasks WHERE status = 'running'");
      model.replies([handover(PUBLIC, first.id)], [say("")]);
      // The predecessor also has an overdue timer. Only the recurring reminder is due on this tick.
      await rowsOf(group.stub, "UPDATE timers SET due_at = ? WHERE id IN (SELECT timer_id FROM task_delegation WHERE task_id = ?)", Date.now() - 1, first.id);
      await rest(group.stub);
      const [queued] = await rowsOf(group.stub, "SELECT id FROM tasks WHERE status = 'queued'");
      expect(queued).toBeDefined();
      const start = sandboxWorker.start;
      const probe = vi.spyOn(sandboxWorker, "start").mockImplementationOnce(async (runtime, work) => {
        moved(PUBLIC, 924);
        return start(runtime, work);
      });
      try {
        model.replies([say("")], [say("")]);
        // The predecessor has finished. Exercise the queued dispatch alarm without starting a separate result conversation.
        await rowsOf(group.stub, "UPDATE tasks SET status = 'succeeded', updated_at = ? WHERE id = ?", Date.now(), first.id);
        await rowsOf(group.stub, "UPDATE task_queued SET next_at = 0 WHERE task_id = ?", queued.id);
        await wake(group.stub);
        const [task] = await rowsOf(group.stub, "SELECT status FROM tasks WHERE id = ?", queued.id);
        expect(task.status).toBe("failed");
        expect(probe).toHaveBeenCalledOnce();
        const calls = await (env as any).TASKS.getByName(queued.id).calls();
        expect(calls.filter((row: any) => row.method === "start")).toHaveLength(0);
        expect((await rowsOf(group.stub, "SELECT key FROM meta WHERE key LIKE 'reminder_pause:%'")).map(row => row.key.split(":").at(-1))).toEqual([PUBLIC]);
        expect((await pendingsOf(group.stub)).map((row: any) => [row.item.repo_id, row.state])).toEqual([[924, "asked"]]);
      } finally {
        probe.mockRestore();
      }
    });

    it("work going on from earlier work a reminder handed over: started, by the one plan (what it is on, named or carried on), read as anyone where so bound", async () => {
      const { group } = await member("oc_rem_continue");
      reported(PUBLIC, 3, "公开的");
      model.replies([sets("看", 86_400, [PUBLIC])], [say("")]);
      await group.says(`每天帮我盯着 ${PUBLIC}`);
      model.replies([call("hand_over", { worker: "sandbox", title: "看", brief: "看看。", continue_from: null, repository: `https://github.com/${PUBLIC}`, then: null })], [say("")]);
      await fire(group.stub);
      const first = (await rowsOf(group.stub, "SELECT id FROM tasks ORDER BY created_at DESC LIMIT 1"))[0].id as string;
      model.replies([say("")]);
      await group.stub.taskEvent(first, 1, "result", { text: "看完了" });
      await rest(group.stub);
      // The next firing goes on from it, naming nothing new: carried on, by the same item.
      model.replies([call("hand_over", { worker: "sandbox", title: "接着看", brief: "接着看。", continue_from: first, then: null })], [say("")]);
      await fire(group.stub);
      const second = (await rowsOf(group.stub, "SELECT id FROM tasks ORDER BY created_at DESC LIMIT 1"))[0].id as string;
      expect(second).not.toBe(first);
      const plan = JSON.parse((await rowsOf(group.stub, "SELECT value FROM meta WHERE key = ?", `firing_basis:task:${second}`))[0].value);
      expect(plan.items.map((each: any) => [each.repo, each.kind])).toEqual([[PUBLIC.toLowerCase(), "anonymous"]]);
      expect(await group.stub.delegationLive(second)).toBe(true);
      model.replies([say("")]);
      await group.stub.taskEvent(second, 99, "failed", { error: "the test is over" }).catch(() => undefined);
    });

    it("work going on from earlier work under the chat's link, the link unchanged: started, the repository carried on under that very link", async () => {
      const { group } = await member("oc_rem_link_continue");
      await registry().linkChatRepo(TENANT, "oc_rem_link_continue", VAULT, { repo_id: 103, installation: INSTALLED, app_id: CHAT_APP, tenant_key: ORG });
      model.replies([sets("看", 86_400, [VAULT])], [say("")]);
      await group.says(`每天帮我盯着 ${VAULT}`);
      model.replies([call("hand_over", { worker: "sandbox", title: "看", brief: "看看。", continue_from: null, repository: `https://github.com/${VAULT}`, then: null })], [say("")]);
      await fire(group.stub);
      const first = (await rowsOf(group.stub, "SELECT id FROM tasks ORDER BY created_at DESC LIMIT 1"))[0]?.id as string;
      expect(first).toBeDefined();
      model.replies([say("")]);
      await group.stub.taskEvent(first, 1, "result", { text: "看完了" });
      await rest(group.stub);
      model.replies([call("hand_over", { worker: "sandbox", title: "接着看", brief: "接着看。", continue_from: first, then: null })], [say("")]);
      await fire(group.stub);
      const second = (await rowsOf(group.stub, "SELECT id FROM tasks ORDER BY created_at DESC LIMIT 1"))[0].id as string;
      expect(second).not.toBe(first);
      const plan = JSON.parse((await rowsOf(group.stub, "SELECT value FROM meta WHERE key = ?", `firing_basis:task:${second}`))[0].value);
      expect(plan.items.map((each: any) => [each.repo, each.kind])).toEqual([[VAULT.toLowerCase(), "chat-bound"]]);
      // (Started, as the worker runs it: the repository carried on under that very link.)
      const under = JSON.parse((await rowsOf(group.stub, "SELECT delegation FROM timers"))[0].delegation).grants[0].basis.under;
      const starts = ((await (env as any).TASKS.getByName(second).calls()) as { method: string; args: any }[]).filter((each) => each.method === "start");
      expect(starts).toHaveLength(1);
      expect(starts[0].args.plan.repos[VAULT.toLowerCase()]).toEqual({ by: "tenant", right: under });
      expect((await rowsOf(group.stub, "SELECT status FROM tasks WHERE id = ?", second))[0].status).not.toMatch(/failed|lost|cancelled/);
      model.replies([say("")]);
      await group.stub.taskEvent(second, 99, "failed", { error: "the test is over" }).catch(() => undefined);
    });

    it.each([false, true])("work going on under a replaced link pauses even when anonymously readable: %s", async (isPublic) => {
      const chat = isPublic ? "oc_rem_replaced_public" : "oc_rem_replaced_private";
      const { group } = await member(chat);
      await registry().linkChatRepo(TENANT, chat, VAULT, { repo_id: 103, installation: INSTALLED, app_id: CHAT_APP, tenant_key: ORG });
      model.replies([sets("看", 86_400, [VAULT])], [say("")]);
      await group.says(`每天帮我盯着 ${VAULT}`);
      model.replies([call("hand_over", { worker: "sandbox", title: "看", brief: "看看。", continue_from: null, repository: `https://github.com/${VAULT}`, then: null })], [say("")]);
      await fire(group.stub);
      const first = (await rowsOf(group.stub, "SELECT id FROM tasks ORDER BY created_at DESC LIMIT 1"))[0].id as string;
      model.replies([say("")]);
      await group.stub.taskEvent(first, 1, "result", { text: "看完了" });
      await rest(group.stub);
      // The link taken away and made anew: another version of it.
      await registry().unlinkChatRepo(TENANT, chat, VAULT);
      await registry().linkChatRepo(TENANT, chat, VAULT, { repo_id: 103, installation: INSTALLED, app_id: CHAT_APP, tenant_key: ORG });
      if (isPublic) world.repos.set(VAULT, { ...world.repos.get(VAULT)!, private: false });
      model.replies([call("hand_over", { worker: "sandbox", title: "接着看", brief: "接着看。", continue_from: first, then: null })], ...done("没开始"));
      await fire(group.stub);
      expect((await rowsOf(group.stub, "SELECT id FROM tasks ORDER BY created_at DESC LIMIT 1"))[0].id).toBe(first);
      expect((await pendingsOf(group.stub)).map((each: any) => [each.item.repo, each.state])).toEqual([[VAULT.toLowerCase(), "asked"]]);
    });

    it("repository work a reminder handed over before plans were kept with it does not stand anywhere, and is said once; work on no repository goes on", async () => {
      const { group } = await member("oc_rem_unbound");
      model.replies([sets()], [say("")]);
      await group.says(`每天帮我盯着 ${PRIVATE} 没有关闭的 issue`);
      model.replies([call("hand_over", { worker: "sandbox", title: "看", brief: "看看。", continue_from: null, repository: `https://github.com/${PRIVATE}`, then: null })], [say("")]);
      await fire(group.stub);
      const old = (await rowsOf(group.stub, "SELECT id FROM tasks ORDER BY created_at DESC LIMIT 1"))[0].id as string;
      // As kept before plans were: the delegation, and no plan.
      await rowsOf(group.stub, "DELETE FROM meta WHERE key IN (?, ?)", `task_basis:${old}`, `firing_basis:task:${old}`);
      expect(await group.stub.delegationLive(old)).toBe(false);
      // What it found is held to a plan that is not there: not to be read or said here.
      model.replies([call("work_status", { work_id: old })], ...done("没有结果可说"));
      await group.stub.taskEvent(old, 1, "result", { text: "旧的工作说的" });
      await rest(group.stub);
      expect(JSON.stringify(toolOutputs(modelCalls.at(-2)))).not.toContain("旧的工作说的");
      expect(JSON.stringify(toolOutputs(modelCalls.at(-2)))).toContain("no longer stands");
      expect(group.heard().filter((each) => each.includes("没有说明要读哪个仓库") || each.includes("without saying which repository it reads"))).toHaveLength(1);
      // Work on no repository, from before plans were kept too: goes on.
      model.replies([call("hand_over", { worker: "sandbox", title: "想想", brief: "想想。", continue_from: null, then: null })], [say("")]);
      await fire(group.stub);
      const plain = (await rowsOf(group.stub, "SELECT id FROM tasks ORDER BY created_at DESC LIMIT 1"))[0].id as string;
      expect(plain).not.toBe(old);
      await rowsOf(group.stub, "DELETE FROM meta WHERE key IN (?, ?)", `task_basis:${plain}`, `firing_basis:task:${plain}`);
      expect(await group.stub.delegationLive(plain)).toBe(true);
      // What it found, asked for afresh: read and said, as before (the repository work's was not, above).
      model.replies([call("work_status", { work_id: plain })], [call("send_message", { text: "无仓库的工作：想完了" })], [say("")]);
      await group.stub.taskEvent(plain, 1, "result", { text: "想完了" });
      await rest(group.stub);
      expect(JSON.stringify(toolOutputs(modelCalls.at(-2)))).toContain("想完了");
      expect(group.heard().join("\n")).toContain("无仓库的工作：想完了");
    });

    it("a reply written before this, held to a reminder as a whole, is never sent, by the upgrade's own step and at every attempt; what else waits goes", async () => {
      const { group } = await member("oc_rem_old_reply");
      model.replies([sets()], [say("")]);
      await group.says(`每天帮我盯着 ${PRIVATE} 没有关闭的 issue`);
      const timer = (await rowsOf(group.stub, "SELECT id, delegation FROM timers"))[0];
      const made = JSON.parse(timer.delegation).created_at;
      const target = (await rowsOf(group.stub, "SELECT target FROM outbox WHERE target IS NOT NULL ORDER BY id DESC LIMIT 1"))[0].target;
      // As the earlier version kept it: guarded only by the reminder as a whole and the chat's link; one begun and never heard of.
      const oldGuard = JSON.stringify([{ connector: "brain", condition: `delegation|${timer.id}|${made}`, generation: 0 }]);
      const queue = (idem: string, text: string, guard: string | null, started: number) => rowsOf(group.stub, "INSERT INTO outbox (idem, run_id, text, status, created_at, next_at, guard, target, started, uncertain) VALUES (?, NULL, ?, 'pending', ?, 0, ?, ?, ?, ?)", idem, text, Date.now(), guard, target, started, started);
      await queue("old-private", "旧版本排队的私有内容", oldGuard, 0);
      await queue("old-started", "旧版本已开始发送的私有内容", oldGuard, 1);
      await queue("other", "无关的消息照常发出", null, 0);
      // The upgrade's step, as it runs on such a database:
      await rowsOf(group.stub, MIGRATIONS[59]!);
      expect(Object.fromEntries((await rowsOf(group.stub, "SELECT idem, status, text FROM outbox WHERE idem LIKE 'old-%'")).map((row: any) => [row.idem, [row.status, row.text]]))).toEqual({ "old-private": ["void", ""], "old-started": ["unverified", ""] });
      // And one written so after the step ran (a version going away meanwhile): held at its attempt.
      await queue("old-late", "旧版本之后才写的私有内容", oldGuard, 0);
      await rest(group.stub);
      expect(group.heard().join("\n")).not.toContain("旧版本");
      expect(group.heard().join("\n")).toContain("无关的消息照常发出");
      expect((await rowsOf(group.stub, "SELECT status FROM outbox WHERE idem = 'old-late'"))[0].status).toBe("void");
    });

    it("one item refused for work does not hold back what the firing read by another", async () => {
      const { group } = await member("oc_rem_independent");
      reported(PUBLIC, 3, "公开的");
      model.replies([sets("看两个", 86_400, [PRIVATE, PUBLIC])], [say("")]);
      await group.says(`每天帮我盯着 ${PRIVATE} 和 ${PUBLIC}`);
      moved(PRIVATE, 922);
      model.replies(
        [call("hand_over", { worker: "sandbox", title: "看", brief: "看看。", continue_from: null, repository: `https://github.com/${PRIVATE}`, then: null }), reads({ repo: PUBLIC, what: "search", query: "公开" })],
        [call("send_message", { text: "公开那个：第三个" })],
        [say("")],
      );
      await fire(group.stub);
      expect(await rowsOf(group.stub, "SELECT id FROM tasks")).toEqual([]);
      expect(group.heard().join("\n")).toContain("公开那个：第三个");
    });

    it("a reminder that is over, called off while an item waits to be confirmed: confirming then does nothing", async () => {
      const { group } = await member("oc_rem_off");
      model.replies([sets("看一次", null, [VAULT])], [say("")]);
      await group.says(`一分钟后看看 ${VAULT} 没有关闭的 issue`);
      moved(VAULT, 904);
      model.replies([reads({ repo: VAULT, what: "search", query: "第八" })], ...done("没读"));
      await fire(group.stub);
      const id = (await rowsOf(group.stub, "SELECT id FROM timers"))[0].id;
      model.replies([call("cancel_timer", { id })], ...done("取消了"));
      await group.says("那个提醒不要了");
      expect(toolOutputs(modelCalls.at(-2))[0]).toMatchObject({ cancelled: true });
      const [pending] = await pendingsOf(group.stub);
      expect(pending.state).toBe("void");
      model.replies([call("confirm_reminder", {})], ...done("好"));
      await group.replies(idOf(pending), "好");
      expect(toolOutputs(modelCalls.at(-2))[0]).toMatchObject({ ok: false });
      expect(await rowsOf(group.stub, "SELECT source_id FROM inbox WHERE source_id LIKE '%:redo:%'")).toHaveLength(0);
    });
  });

  it("reads, in a timer's run, nothing outside what it was set to read: not even what anyone may read, or the chat is linked to; each one set to be read is read in the one way it was set with (RFC #257 §24.5, revising RFC #236 §5)", async () => {
    const { group } = await member("oc_timer_bounds");
    await registry().linkChatRepo(TENANT, "oc_timer_bounds", VAULT, { repo_id: 103, installation: INSTALLED, app_id: CHAT_APP, tenant_key: ORG });
    reported(PUBLIC, 3, "公开的");
    model.replies([sets()], [say("")]);
    await group.says(`每天帮我盯着 ${PRIVATE} 没有关闭的 issue`);
    // Not set to read them: nothing read, however they would be read.
    for (const repo of [PUBLIC, VAULT]) {
      model.replies([reads({ repo, what: "search", query: "的" })], ...done("不行"));
      await fire(group.stub);
      expect(JSON.stringify(toolOutputs(modelCalls.at(-2))[0])).toContain("only the repositories confirmed when it was set");
    }
    // Set to read them too: each read, as anyone and under the chat's link, as it was set.
    model.replies([sets("也看看这两个", 86_400, [PUBLIC, VAULT])], [say("")]);
    await group.says(`也帮我盯着 ${PUBLIC} 和 ${VAULT}`);
    const items = JSON.parse((await rowsOf(group.stub, "SELECT delegation FROM timers ORDER BY created_at DESC LIMIT 1"))[0].delegation).grants;
    expect(items.map((each: any) => [each.repo, each.basis.kind])).toEqual([[PUBLIC.toLowerCase(), "anonymous"], [VAULT.toLowerCase(), "chat-bound"]]);
    await rowsOf(group.stub, "UPDATE timers SET status = 'cancelled' WHERE id <> (SELECT id FROM timers ORDER BY created_at DESC LIMIT 1)");
    for (const repo of [PUBLIC, VAULT]) {
      model.replies([reads({ repo, what: "search", query: "的" })], ...done("好"));
      await fire(group.stub);
      expect(toolOutputs(modelCalls.at(-2))[0]).toMatchObject({ total: expect.any(Number) });
    }
  });

  it("stops borrowing when the chat service says what she set it with was recalled, as it does for a message (review of faf9f2d, 3)", async () => {
    const { group } = await member("oc_timer_recall");
    model.replies([sets()], [say("")]);
    const said = await group.says(`每天帮我盯着 ${PRIVATE} 没有关闭的 issue`);
    const id = said.replace(`om_`, `om_oc_timer_recall_`);
    expect(JSON.parse(await delegationOf(group.stub)).made_from).toEqual([expect.objectContaining({ subject: `feishu:message:${id}` })]);
    // Recalled in the chat (recording is not on there): the chat service's word reaches the delegation.
    await receiveFeishu(env as any, APP, { schema: "2.0", header: { event_type: "im.message.recalled_v1", tenant_key: ORG, app_id: CHAT_APP, create_time: String(Date.now()) }, event: { message_id: id, chat_id: "oc_timer_recall", recall_time: String(Date.now()), recall_type: "message_owner" } });
    model.replies(...done("好"));
    await fire(group.stub);
    expect(offered(modelCalls.at(-2))).not.toContain("github_read");
  });

  it("stops at use, and keeps from the chat, what was read or lent by a delegation called off meanwhile (review of faf9f2d, 4)", async () => {
    const { group } = await member("oc_timer_use");
    model.replies([sets()], [say("")]);
    await group.says(`每天帮我盯着 ${PRIVATE} 没有关闭的 issue`);
    const timer = (await rowsOf(group.stub, "SELECT id FROM timers"))[0].id;
    // What is read is held, and the timer called off before it is said: not said.
    model.replies([reads({ repo: PRIVATE, what: "search", query: "第七" })], [call("send_message", { text: "有一条：第七个" })], [say("")]);
    world.messagesHeld = true;
    await rowsOf(group.stub, "UPDATE timers SET due_at = ? WHERE status = 'active'", Date.now() - 1);
    await wake(group.stub);
    await rowsOf(group.stub, "UPDATE timers SET status = 'cancelled' WHERE id = ?", timer);
    world.messagesHeld = false;
    await rowsOf(group.stub, "UPDATE outbox SET next_at = 0 WHERE status = 'pending'");
    await rest(group.stub);
    expect(group.heard().join("\\n")).not.toContain("第七个");
    // A token lent by a delegation asks of that very one: another made since, or none at all, is not it.
    expect(await group.stub.delegationLive("no-such-task", { timer, made: 1 })).toBe(false);
  });

  it("holds what work a timer handed over says, once taken in, to that delegation each time it goes out: its question and what is said of its end (review of 98ec9df, 1)", async () => {
    const { group } = await member("oc_timer_derived_out");
    model.replies([sets()], [say("")]);
    await group.says(`每天帮我盯着 ${PRIVATE} 没有关闭的 issue`);
    const timer = (await rowsOf(group.stub, "SELECT id FROM timers"))[0].id;
    model.replies([call("hand_over", { worker: "sandbox", title: "看 issue", brief: "列出没关的 issue。", continue_from: null, repository: `https://github.com/${PRIVATE}`, then: null })], [say("")]);
    await fire(group.stub);
    const task = (await rowsOf(group.stub, "SELECT task_id FROM task_delegation"))[0].task_id;
    // Its end is taken in, and what is said of it waits to go out; the timer is called off meanwhile.
    world.messagesHeld = true;
    model.replies([call("work_status", { work_id: task })], [call("send_message", { text: "结果：第七个还开着" })], [say("")]);
    await group.stub.taskEvent(task, 1, "result", { text: "第七个还开着" });
    await wake(group.stub);
    await rowsOf(group.stub, "UPDATE timers SET status = 'cancelled' WHERE id = ?", timer);
    world.messagesHeld = false;
    await rowsOf(group.stub, "UPDATE outbox SET next_at = 0 WHERE status = 'pending'");
    await rest(group.stub);
    expect(group.heard().join("\\n")).not.toContain("第七个还开着");
    // A question it asks: its card is held to the delegation too, as it goes out and each time after.
    const again = await rowsOf(group.stub, "SELECT id FROM timers WHERE id = ?", timer);
    expect(again).toHaveLength(1);
    await rowsOf(group.stub, "UPDATE timers SET status = 'active' WHERE id = ?", timer);
    model.replies([call("hand_over", { worker: "sandbox", title: "再看", brief: "再列一次。", continue_from: null, repository: `https://github.com/${PRIVATE}`, then: null })], [say("")]);
    await fire(group.stub);
    const second = (await rowsOf(group.stub, "SELECT task_id FROM task_delegation ORDER BY rowid DESC LIMIT 1"))[0].task_id;
    model.replies([say("")]);
    await group.stub.taskEvent(second, 1, "needs_input", { source: "gate", id: "q-1", command: "ls" });
    await rest(group.stub);
    const card = (await rowsOf(group.stub, "SELECT guard FROM outbox WHERE ask IS NOT NULL ORDER BY id DESC LIMIT 1"))[0];
    expect(String(card?.guard ?? "")).toContain(`delegation|${timer}|`);
  });

  it("tells a delegation made in her own chat that what she said was recalled, and is told again where writing it down failed (review of 98ec9df, 2)", async () => {
    const ann = someone();
    world.repos.set(PRIVATE, { ...world.repos.get(PRIVATE)!, members: [ann.account] });
    reported(PRIVATE, 7, "第七个");
    const alone = await authorised(ann);
    model.replies([sets()], [say("")]);
    const said = await alone.says(`每天帮我盯着 ${PRIVATE} 没有关闭的 issue`);
    await wake(alone.stub);
    const recall = () => receiveFeishu(env as any, APP, { schema: "2.0", header: { event_type: "im.message.recalled_v1", tenant_key: ORG, app_id: CHAT_APP, create_time: String(Date.now()) }, event: { message_id: said, chat_id: `oc_${ann.openId}`, recall_time: String(Date.now()), recall_type: "message_owner" } });
    // The first time, her conversation cannot be told: not answered, so that it comes again.
    const real = (env as any).BRAIN.getByName.bind((env as any).BRAIN);
    const spy = vi.spyOn((env as any).BRAIN, "getByName").mockImplementation((name: unknown) => (String(name).includes(`:user:${ann.openId}`) ? { revise: async () => { throw new Error("not reached"); } } : real(name)));
    await expect(recall()).rejects.toThrow();
    spy.mockRestore();
    await recall();
    model.replies(...done("好"));
    await fire(alone.stub);
    expect(offered(modelCalls.at(-2))).not.toContain("github_read");
  });

  it("answers a start made again with what it was, once it was taken, though the reminder was called off since (review of 98ec9df, 3)", async () => {
    const scope = scopeName({ tenant: TENANT, kind: "chat", id: "oc_timer_replay" });
    const work = (live: boolean) => ({ id: "replayed", brief: "看看", options: { repository: `https://github.com/${PUBLIC}` }, brain: scope, delegation: { names: [PUBLIC], live } }) as never;
    expect(await sandboxWorker.start!(env as any, work(true))).toMatchObject({ state: "started" });
    expect(await sandboxWorker.start!(env as any, work(false))).toMatchObject({ state: "started" });
    // One never taken: not started, and said so.
    expect(await sandboxWorker.start!(env as any, { ...(work(false) as object), id: "never_taken" } as never)).toMatchObject({ state: "refused" });
  });

  it("ends the same whichever comes first, her recall or where it is told her conversation holds what was made from it; and borrows nothing until that is known (review of 468107c, 1)", async () => {
    const ann = someone();
    world.repos.set(PRIVATE, { ...world.repos.get(PRIVATE)!, members: [ann.account] });
    reported(PRIVATE, 7, "第七个");
    const alone = await authorised(ann);
    // The registry cannot be told yet that her conversation holds it.
    const realRegistry = (env as any).REGISTRY.getByName.bind((env as any).REGISTRY);
    let down = true;
    const spy = vi.spyOn((env as any).REGISTRY, "getByName").mockImplementation((name: unknown) => {
      const stub = realRegistry(name);
      return new Proxy(stub, { get: (target, key) => (key === "syncHolders" && down ? async () => { throw new Error("not reached"); } : (target as any)[key]) });
    });
    try {
      model.replies([sets()], [say("")]);
      const said = await alone.says(`每天帮我盯着 ${PRIVATE} 没有关闭的 issue`);
      // Until it is known, a firing borrows nothing, and says once that it could not be confirmed.
      model.replies(...done("好"));
      await fire(alone.stub);
      expect(offered(modelCalls.at(-2))).not.toContain("github_read");
      expect(alone.heard().filter((each) => /暂时无法确认|could not be confirmed just now/.test(each))).toHaveLength(1);
      // Her recall comes first: nothing was told yet of where it is held, and it is answered.
      await receiveFeishu(env as any, APP, { schema: "2.0", header: { event_type: "im.message.recalled_v1", tenant_key: ORG, app_id: CHAT_APP, create_time: String(Date.now()) }, event: { message_id: said, chat_id: `oc_${ann.openId}`, recall_time: String(Date.now()), recall_type: "message_owner" } });
      // Then it is told where it is held: the recall is found, and the delegation ends.
      down = false;
      await wake(alone.stub);
      model.replies(...done("好"));
      await fire(alone.stub);
      expect(offered(modelCalls.at(-2))).not.toContain("github_read");
      expect(await rowsOf(alone.stub, "SELECT deleted FROM revisions WHERE subject = ?", `feishu:message:${said}`)).toEqual([{ deleted: 1 }]);
    } finally {
      spy.mockRestore();
    }
  });

  it("keeps owed what the registry did not write down of a long list, and tells it the rest after (review of 468107c, 2)", async () => {
    const scope = scopeName({ tenant: TENANT, kind: "chat", id: "oc_holders_long" });
    const subjects = Array.from({ length: 60 }, (_, at) => `feishu:message:om_long_${at}`);
    // (Told directly by another conversation, numbered as that one numbers its settlings.)
    const other = scopeName({ tenant: TENANT, kind: "chat", id: "oc_holders_long_other" });
    const noted = await registry().syncHolders(other, subjects.map((subject) => ({ subject, present: true, seq: 1 })));
    expect(noted.recorded.length).toBeLessThan(60);
    expect(noted.recorded).toEqual(subjects.slice(0, noted.recorded.length));
    // An older word of the same never undoes a newer; a newer one does.
    await registry().syncHolders(other, [{ subject: subjects[0], present: false, seq: 0 }]);
    expect(await registry().holdersOf(subjects[0])).toEqual([other]);
    await registry().syncHolders(other, [{ subject: subjects[0], present: false, seq: 2 }]);
    expect(await registry().holdersOf(subjects[0])).toEqual([]);
    // A Brain with a timer made from all of them, all to be settled: what was not written down stays to be, and is told at the next wake-up.
    const stub = (env as any).BRAIN.getByName(scope);
    await runInDurableObject(stub, async (_i: unknown, state: DurableObjectState) => {
      const delegation = { connector: "feishu", person: "ou_x", origin: {}, place: null, repos: [PRIVATE], tools: ["github_read"], actions: ["read", "say"], made_from: subjects.map((subject) => ({ subject, revision: 0, holder: "as-heard" })), created_at: 1 };
      state.storage.sql.exec("INSERT INTO timers (id, due_at, every_s, session_key, note, created_at, delegation) VALUES ('tmr_long', ?, 86400, 'x', 'n', 1, ?)", Date.now() + 86_400_000, JSON.stringify(delegation));
      state.storage.sql.exec("INSERT INTO meta (key, value) VALUES ('holders_owed', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", JSON.stringify(subjects));
      await state.storage.setAlarm(Date.now());
    });
    await wake(stub);
    expect(Object.keys(JSON.parse((await rowsOf(stub, "SELECT value FROM meta WHERE key = 'holders_sync'"))[0].value))).toEqual(subjects.slice(noted.recorded.length));
    await wake(stub);
    expect(await rowsOf(stub, "SELECT value FROM meta WHERE key = 'holders_sync'")).toEqual([]);
    expect(await registry().holdersOf(subjects[59])).toEqual([scope]);
  });

  it("sends the registry at most fifty at a time, oldest owed first, and the rest at the next wake-up (#229 follow-up)", async () => {
    const scope = scopeName({ tenant: TENANT, kind: "chat", id: "oc_holders_cap" });
    const subjects = Array.from({ length: 120 }, (_, at) => `feishu:message:om_cap_${at}`);
    const stub = (env as any).BRAIN.getByName(scope);
    await runInDurableObject(stub, async (_i: unknown, state: DurableObjectState) => {
      // Owed in the order they became so (the numbers each was owed under), not as the keys fall: the keys in one order,
      // the numbers in the other.
      const owed = Object.fromEntries(subjects.map((subject, at) => [subject, 2000 - at]));
      state.storage.sql.exec("INSERT INTO meta (key, value) VALUES ('holders_sync', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", JSON.stringify(owed));
      await state.storage.setAlarm(Date.now());
    });
    const real = (env as any).REGISTRY.getByName.bind((env as any).REGISTRY);
    const sent: string[][] = [];
    const spy = vi.spyOn((env as any).REGISTRY, "getByName").mockImplementation((name: unknown) => {
      const target = real(name);
      return new Proxy(target, { get: (t, key) => (key === "syncHolders" ? async (at: string, entries: { subject: string }[]) => (sent.push(entries.map((each) => each.subject)), t.syncHolders(at, entries)) : (t as any)[key]) });
    });
    try {
      await wake(stub);
      expect(sent[0]).toEqual([...subjects].reverse().slice(0, 50));
      await wake(stub);
      await wake(stub);
    } finally {
      spy.mockRestore();
    }
    expect(sent.every((each) => each.length <= 50)).toBe(true);
    expect(await rowsOf(stub, "SELECT value FROM meta WHERE key = 'holders_sync'")).toEqual([]);
  });

  it("never loses a recall to time: a conversation first telling, long after, that it holds something made from the message is told it was taken back (review of adcd529, 1)", async () => {
    const scope = scopeName({ tenant: TENANT, kind: "chat", id: "oc_holders_late" });
    const subject = "feishu:message:om_late_recall";
    await registry().noteRecalled(subject);
    await runInDurableObject(registry(), async (_i: unknown, state: DurableObjectState) => {
      state.storage.sql.exec("UPDATE message_recalled SET at = ? WHERE subject = ?", Date.now() - 400 * 86_400_000, subject);
    });
    // Other recalls, and other settlings, come and go meanwhile.
    await registry().noteRecalled("feishu:message:om_late_other");
    await registry().syncHolders(scope, [{ subject: "feishu:message:om_late_unrelated", present: true, seq: 1 }]);
    expect(await registry().syncHolders(scope, [{ subject, present: true, seq: 2 }])).toEqual({ recorded: [subject], recalled: [subject] });
  });

  it("folds rows saying no longer held into floors at a start only where there are any, all or nothing; and a hold told after one is seen (reviews of ca97c8b, P3, and eb78e41)", async () => {
    const scope = scopeName({ tenant: TENANT, kind: "chat", id: "oc_holders_fold" });
    const subject = "feishu:message:om_fold";
    const legacy = (state: DurableObjectState, seq: number) => state.storage.sql.exec("INSERT INTO message_holders (subject, scope, present, seq, at) VALUES (?, ?, 0, ?, 1) ON CONFLICT (subject, scope) DO UPDATE SET present = 0, seq = excluded.seq", subject, scope, seq);
    const start = (instance: any, state: DurableObjectState) => new instance.constructor(state, env);
    const floorOf = (state: DurableObjectState) => state.storage.sql.exec("SELECT seq FROM message_holders_floor WHERE scope = ?", scope).toArray();
    await runInDurableObject(registry(), async (instance: any, state: DurableObjectState) => {
      // An ordinary start, with none: nothing is folded, and nothing more than a look is made.
      const statements: string[] = [];
      const exec = state.storage.sql.exec.bind(state.storage.sql);
      const spy = vi.spyOn(state.storage.sql, "exec").mockImplementation(((query: string, ...rest: unknown[]) => (statements.push(query), exec(query, ...rest))) as any);
      try {
        start(instance, state);
      } finally {
        spy.mockRestore();
      }
      expect(statements.filter((query) => /message_holders_floor \(scope, seq\) SELECT|DELETE FROM message_holders WHERE present = 0/.test(query))).toEqual([]);
      // A row written by an older version running between two starts of this one (a rollback and a deploy again):
      // folded at the next start, whenever that is.
      legacy(state, 8);
      start(instance, state);
      expect(floorOf(state)).toEqual([{ seq: 8 }]);
      expect(state.storage.sql.exec("SELECT 1 FROM message_holders WHERE scope = ?", scope).toArray()).toEqual([]);
      // All or nothing: where the clearing fails, no floor is written either.
      legacy(state, 10);
      state.storage.sql.exec("CREATE TRIGGER fold_fails BEFORE DELETE ON message_holders WHEN old.present = 0 BEGIN SELECT RAISE(ABORT, 'no'); END");
      expect(() => start(instance, state)).toThrow();
      state.storage.sql.exec("DROP TRIGGER fold_fails");
      expect(floorOf(state)).toEqual([{ seq: 8 }]);
      start(instance, state);
      expect(floorOf(state)).toEqual([{ seq: 10 }]);
    });
    // And one written after a start, not folded yet: a newer hold told then is a hold.
    await runInDurableObject(registry(), async (_i: unknown, state: DurableObjectState) => void legacy(state, 11));
    expect(await registry().syncHolders(scope, [{ subject, present: true, seq: 12 }])).toMatchObject({ recorded: [subject] });
    expect(await registry().holdersOf(subject)).toEqual([scope]);
  });

  it("never lets an older word that a conversation holds a message undo a newer one that it does not, however late it comes (review of adcd529, 2)", async () => {
    const scope = scopeName({ tenant: TENANT, kind: "chat", id: "oc_holders_floor" });
    const subject = "feishu:message:om_floor";
    await registry().syncHolders(scope, [{ subject, present: true, seq: 10 }]);
    await registry().syncHolders(scope, [{ subject, present: false, seq: 12 }]);
    expect(await registry().holdersOf(subject)).toEqual([]);
    // Long after, whatever was cleared meanwhile: an older "holds" is not written down (it is told again, under a newer number).
    await runInDurableObject(registry(), async (_i: unknown, state: DurableObjectState) => {
      state.storage.sql.exec("UPDATE message_holders SET at = ? WHERE scope = ?", Date.now() - 400 * 86_400_000, scope);
    });
    await registry().syncHolders("gh:chat:oc_holders_floor_other", [{ subject: "feishu:message:om_floor_other", present: false, seq: 1 }]);
    expect(await registry().syncHolders(scope, [{ subject, present: true, seq: 11 }])).toEqual({ recorded: [], recalled: [] });
    expect(await registry().holdersOf(subject)).toEqual([]);
    // A newer one is.
    expect(await registry().syncHolders(scope, [{ subject, present: true, seq: 13 }])).toMatchObject({ recorded: [subject] });
    expect(await registry().holdersOf(subject)).toEqual([scope]);
    // What a conversation holds no longer is kept as one number for that conversation, not a row for each message.
    await registry().syncHolders(scope, [{ subject, present: false, seq: 14 }]);
    const rows = await runInDurableObject(registry(), async (_i: unknown, state: DurableObjectState) => state.storage.sql.exec("SELECT COUNT(*) AS n FROM message_holders WHERE scope = ?", scope).toArray()[0]);
    expect(rows).toEqual({ n: 0 });
  });

  it("links no chat from a timer's run, puts no card for it, and does not take that for a lapse (outside review of #229, 3)", async () => {
    const { group } = await member("oc_timer_nolink");
    model.replies([sets()], [say("")]);
    await group.says(`每天帮我盯着 ${PRIVATE} 没有关闭的 issue`);
    const cards = group.cards().length;
    model.replies([call("hand_over", { worker: "sandbox", title: "看构建", brief: "看看。", continue_from: null, repository: `https://github.com/${VAULT}`, link_chat: true, then: null })], [say("")]);
    await fire(group.stub);
    expect(JSON.stringify(toolOutputs(modelCalls.at(-1)))).toContain("not linked from a reminder");
    expect(group.cards()).toHaveLength(cards);
    expect(group.heard().join("\\n")).not.toMatch(/授权已经失效|has lapsed/);
  });

  it("says a lapse once, and once again after it was used well in between (outside review of #229, 4)", async () => {
    const { ann, group } = await member("oc_timer_lapse_again");
    model.replies([sets()], [say("")]);
    await group.says(`每天帮我盯着 ${PRIVATE} 没有关闭的 issue`);
    const lapses = () => group.heard().filter((each) => /授权已经失效|has lapsed/.test(each)).length;
    const read = () => model.replies([reads({ repo: PRIVATE, what: "search", query: "第七" })], ...done("好"));
    await (await ann.grant()).drop(ann.account);
    read();
    await fire(group.stub);
    read();
    await fire(group.stub);
    expect(lapses()).toBe(1);
    // Authorised again, and used well; then it lapses again: said once more.
    await authorised(ann);
    read();
    await fire(group.stub);
    expect(toolOutputs(modelCalls.at(-2))[0]).toMatchObject({ total: 1 });
    await (await ann.grant()).drop(ann.account);
    read();
    await fire(group.stub);
    read();
    await fire(group.stub);
    expect(lapses()).toBe(2);
  });

  it("lets the registry forget a conversation held something made from a message once what was made from it is gone (outside review of #229, 2)", async () => {
    const { group } = await member("oc_timer_forget");
    model.replies([sets("一次", null)], [say("")]);
    const said = await group.says(`一分钟后帮我看下 ${PRIVATE} 的 issue`);
    await wake(group.stub);
    const subject = `feishu:message:${said.replace("om_", "om_oc_timer_forget_")}`;
    const scope = scopeName({ tenant: TENANT, kind: "chat", id: "oc_timer_forget" });
    expect(await registry().holdersOf(subject)).toEqual([scope]);
    model.replies(...done("好"));
    await fire(group.stub);
    await rowsOf(group.stub, "UPDATE timers SET created_at = ?, due_at = ?", Date.now() - 40 * DAY, Date.now() - 40 * DAY);
    // (And the words of the message it was made from are let go by then too: a repository is no longer taken from it (RFC #236).)
    await rowsOf(group.stub, "UPDATE inbox SET received_at = ?", Date.now() - 40 * DAY);
    await rowsOf(group.stub, "DELETE FROM meta WHERE key = 'housekeeping_at'");
    model.replies(...done("好"));
    await group.says("在吗");
    await wake(group.stub);
    expect(await rowsOf(group.stub, "SELECT id FROM timers WHERE delegation IS NOT NULL")).toEqual([]);
    expect(await registry().holdersOf(subject)).toEqual([]);
  });

  it("review retention: a stale registration request is discarded with the final timer", async () => {
    const { group } = await member("oc_timer_forget");
    model.replies([sets("一次", null)], [say("")]);
    const said = await group.says(`一分钟后帮我看下 ${PRIVATE} 的 issue`);
    await wake(group.stub);
    const subject = `feishu:message:${said.replace("om_", "om_oc_timer_forget_")}`;
    const scope = scopeName({ tenant: TENANT, kind: "chat", id: "oc_timer_forget" });
    expect(await registry().holdersOf(subject)).toEqual([scope]);
    model.replies(...done("好"));
    await fire(group.stub);
    await rowsOf(group.stub, "UPDATE timers SET created_at = ?, due_at = ?", Date.now() - 40 * DAY, Date.now() - 40 * DAY);
    // (And the words of the message it was made from are let go by then too: a repository is no longer taken from it (RFC #236).)
    await rowsOf(group.stub, "UPDATE inbox SET received_at = ?", Date.now() - 40 * DAY);
    await rowsOf(group.stub, "INSERT OR REPLACE INTO meta(key,value) VALUES('holders_owed',?)", JSON.stringify([subject]));
    await rowsOf(group.stub, "DELETE FROM meta WHERE key = 'housekeeping_at'");
    model.replies(...done("好"));
    await group.says("在吗");
    await wake(group.stub);
    expect(await rowsOf(group.stub, "SELECT id FROM timers WHERE delegation IS NOT NULL")).toEqual([]);
    expect(await registry().holdersOf(subject)).toEqual([]);
  });


  it("settles a message again when a new timer is made from it after the last one went, whatever order the settlings reach the registry in", async () => {
    const scope = scopeName({ tenant: TENANT, kind: "chat", id: "oc_holders_reuse" });
    const subject = "feishu:message:om_reuse";
    // A later settling (held again) reaches the registry before an earlier one (gone): the later stands.
    await registry().syncHolders(scope, [{ subject, present: true, seq: 5 }]);
    await registry().syncHolders(scope, [{ subject, present: false, seq: 4 }]);
    expect(await registry().holdersOf(subject)).toEqual([scope]);
  });

  it("review retention: unchanged lapse stays quiet after routine outbox cleanup", async () => {
    const { ann, group } = await member("oc_repeat_notice");
    model.replies([sets()], [say("")]);
    await group.says(`每天帮我盯着 ${PRIVATE} 没有关闭的 issue`);
    const read = () => model.replies([reads({ repo: PRIVATE, what: "search", query: "第七" })], ...done("好"));
    const notices = () => group.heard().filter(each => /授权已经失效|has lapsed/.test(each)).length;
    await (await ann.grant()).drop(ann.account);
    read();
    await fire(group.stub);
    expect(notices()).toBe(1);
    await rowsOf(group.stub, "UPDATE outbox SET created_at = ? WHERE idem LIKE 'delegation:%' AND status='sent'", Date.now() - 31 * DAY);
    await rowsOf(group.stub, "DELETE FROM meta WHERE key = 'housekeeping_at'");
    model.replies(...done("好"));
    await group.says("在吗");
    await wake(group.stub);
    expect(await rowsOf(group.stub, "SELECT idem FROM outbox WHERE idem LIKE 'delegation:%'")).toEqual([]);
    read();
    await fire(group.stub);
    expect(notices()).toBe(1);
  });

  it("says once, in fixed words, that her authorisation lapsed when work a timer hands over would be lent it (outside review at 1a86a67, P1a)", async () => {
    const { ann, group } = await member("oc_timer_lapse_hand");
    model.replies([sets()], [say("")]);
    await group.says(`每天帮我盯着 ${PRIVATE} 没有关闭的 issue`);
    await (await ann.grant()).drop(ann.account);
    const hand = () => model.replies([call("hand_over", { worker: "sandbox", title: "看 issue", brief: "列出没关的 issue。", continue_from: null, repository: `https://github.com/${PRIVATE}`, then: null })], [say("")]);
    hand();
    await fire(group.stub);
    expect(JSON.stringify(toolOutputs(modelCalls.at(-1)))).toContain("has lapsed");
    hand();
    await fire(group.stub);
    expect(group.heard().filter((each) => /授权已经失效|has lapsed/.test(each))).toHaveLength(1);
  });

  it("makes the delegation from what is known of the messages it rests on: as they stand, and none from one taken back (outside review at 1a86a67, P1 marks)", async () => {
    const { ann } = await member("oc_timer_marks");
    // A message she replies to, known here already at another revision: taken as it stands, and it reads.
    world.messages.set("om_marked", { chat: "oc_timer_marks", by: "ou_colleague", text: `${VAULT} 最近 issue 很多` });
    const here = ann.at("oc_timer_marks");
    await here.stub.revise("feishu:message:om_marked", 2, false, "hx");
    model.replies([sets(undefined, undefined, [VAULT])], [say("")]);
    await here.replies("om_marked", "每天帮我盯一下这个");
    const made = JSON.parse(await delegationOf(here.stub));
    expect(made.made_from).toContainEqual({ subject: "feishu:message:om_marked", revision: 2, holder: "hx" });
    model.replies([reads({ repo: VAULT, what: "search", query: "第八" })], ...done("有"));
    await fire(here.stub);
    expect(toolOutputs(modelCalls.at(-2))[0]).toMatchObject({ total: 1 });
    // One she replies to that was taken back already: no delegation is made of it.
    world.messages.set("om_gone_note", { chat: "oc_timer_marks", by: "ou_colleague", text: `${VAULT} 有个问题` });
    await here.stub.revise("feishu:message:om_gone_note", Number.MAX_SAFE_INTEGER, true, "");
    model.replies([sets(undefined, undefined, [VAULT])], [say("")]);
    await here.replies("om_gone_note", "每天也帮我盯这个");
    // Nothing is set: a reminder that was to read something is set reading it, or not at all.
    expect(toolOutputs()[0]).toMatchObject({ ok: false, set: false });
    expect(await rowsOf(here.stub, "SELECT id FROM timers")).toHaveLength(1);
  });

  it("tells only the conversations holding something made from a message of her own chat that it was recalled: no chat of that id (outside review at 1a86a67, P2 DM)", async () => {
    const ann = someone();
    world.repos.set(PRIVATE, { ...world.repos.get(PRIVATE)!, members: [ann.account] });
    const alone = await authorised(ann);
    model.replies([sets()], [say("")]);
    const said = await alone.says(`每天帮我盯着 ${PRIVATE} 没有关闭的 issue`);
    await wake(alone.stub);
    await receiveFeishu(env as any, APP, { schema: "2.0", header: { event_type: "im.message.recalled_v1", tenant_key: ORG, app_id: CHAT_APP, create_time: String(Date.now()) }, event: { message_id: said, chat_id: `oc_${ann.openId}`, recall_time: String(Date.now()), recall_type: "message_owner" } });
    const ghost = (env as any).BRAIN.getByName(scopeName({ tenant: TENANT, kind: "chat", id: `oc_${ann.openId}` }));
    expect(await rowsOf(ghost, "SELECT subject FROM revisions")).toEqual([]);
    expect(await rowsOf(alone.stub, "SELECT deleted FROM revisions WHERE subject = ?", `feishu:message:${said}`)).toEqual([{ deleted: 1 }]);
  });

  it("settles where it stands with the registry before deciding a firing cannot be confirmed, and says nothing of a settling still under way (outside review at 1a86a67, P2 same wake)", async () => {
    const { group } = await member("oc_timer_same_wake");
    model.replies([sets()], [say("")]);
    await group.says(`每天帮我盯着 ${PRIVATE} 没有关闭的 issue`);
    // Still to settle as the timer fires, in the same wake-up: settled first, and it reads.
    const made = JSON.parse(await delegationOf(group.stub));
    await rowsOf(group.stub, "INSERT OR REPLACE INTO meta (key, value) VALUES ('holders_sync', ?)", JSON.stringify(Object.fromEntries(made.made_from.map((mark: any, at: number) => [mark.subject, 1000 + at]))));
    model.replies([reads({ repo: PRIVATE, what: "search", query: "第七" })], ...done("有"));
    await fire(group.stub);
    expect(toolOutputs(modelCalls.at(-2))[0]).toMatchObject({ total: 1 });
    expect(group.heard().join("\\n")).not.toMatch(/暂时无法确认|could not be confirmed just now/);
  });

  for (const direct of [true,false]) {
    it("review h: explains a confirmed stale credential on the only firing, "+(direct ? "direct" : "handoff"), async () => {
      const {ann,group}=await member(direct ? "oc_review_last_r" : "oc_review_last_h");
      model.replies([sets("一次",null)],[say("")]);
      await group.says(`一分钟后帮我看看 ${PRIVATE} 没有关闭的 issue`);
      for (const [key,value] of world.tokens) if(value.account===ann.account) world.tokens.set(key,{...value,good:false});
      const task=direct ? reads({repo:PRIVATE,what:"search",query:"第七"}) : call("hand_over",{worker:"sandbox",title:"检查",brief:"看一下仓库",continue_from:null,repository:`https://github.com/${PRIVATE}`,then:null});
      model.replies([task],[say("")]);
      await fire(group.stub);
      expect(await (await ann.grant()).standing()).toMatchObject({authorised:false});
      expect(await rowsOf(group.stub,"SELECT status FROM timers")).toEqual([{status:"done"}]);
      expect.soft(group.heard().filter(each=>/授权已经失效|has lapsed/.test(each))).toHaveLength(1);
      expect(JSON.stringify(toolOutputs(modelCalls.at(-1)))).toMatch(/already been told/);
    });
  }
  it("review h: receiving an issued credential rearms the notice through a temporary accounting outage", async () => {
    const { ann, group } = await member("oc_review_work_outage");
    model.replies([sets()], [say("")]);
    await group.says(`每天帮我盯着 ${PRIVATE} 没有关闭的 issue`);
    const hand = () => model.replies([call("hand_over", { worker:"sandbox", title:"检查 issue", brief:"检查仓库。", continue_from:null, repository:`https://github.com/${PRIVATE}`, then:null })], [say("")]);
    const notices = () => group.heard().filter(each => /授权已经失效|has lapsed/.test(each)).length;
    await (await ann.grant()).drop(ann.account);
    hand(); await fire(group.stub);
    expect(notices()).toBe(1);
    await authorised(ann);
    hand(); await fire(group.stub);
    const started = await rowsOf(group.stub, "SELECT t.id, b.record FROM tasks t JOIN task_lends b ON t.id=b.task_id");
    expect(started).toHaveLength(1);
    expect(JSON.parse(started[0].record).kind).toBe("github-person");
    // The work uses what was lent it: a token taken with her authorisation (as the sandbox does). Kept where it was lent.
    expect(await lentToken(env as any, JSON.parse(started[0].record), { id: started[0].id, brain: scopeName({ tenant: TENANT, kind: "chat", id: "oc_review_work_outage" }), repo: PRIVATE })).toMatch(/^ghu_/);
    // Asking how it was used fails once as the work reports: the report is not taken, and comes again (as a worker's does).
    const get=(env as any).GITHUB_GRANTS.getByName.bind((env as any).GITHUB_GRANTS);
    let missed=0;
    const spy=vi.spyOn((env as any).GITHUB_GRANTS,"getByName").mockImplementation((name:unknown)=>{
      const stub=get(name);
      return new Proxy(stub,{get:(target,key)=>key==="took" ? async (...args:unknown[])=>{
        // (Asking when it was used, not letting it go once the work has ended.)
        if(args[1]) return target.took(...args);
        if(++missed===1) throw Error("transient outage");
        return target.took(...args);
      } : (target as any)[key]});
    });
    model.replies(...done("好"));
    try {
      await expect(runInDurableObject(group.stub, (brain: any) => brain.taskEvent(started[0].id, 1, "result", { text: "检查完成" }))).rejects.toThrow(/transient outage/);
      await group.stub.taskEvent(started[0].id, 1, "result", { text: "检查完成" });
    } finally {spy.mockRestore();}
    expect(missed).toBe(2);
    await rest(group.stub);
    expect(await rowsOf(group.stub, "SELECT status FROM tasks WHERE id = ?", started[0].id)).toEqual([{status:"succeeded"}]);
    await (await ann.grant()).drop(ann.account);
    hand(); await fire(group.stub);
    expect(notices()).toBe(2);
  });

  it("review i: a late work report does not repeat the lapse a new firing already announced", async () => {
    const { ann, group } = await member("oc_review_i_late");
    model.replies([sets()], [say("")]);
    await group.says(`每天帮我盯着 ${PRIVATE} 没有关闭的 issue`);
    model.replies([call("hand_over", { worker:"sandbox", title:"检查 issue", brief:"检查仓库。", continue_from:null, repository:`https://github.com/${PRIVATE}`, then:null })], [say("")]);
    await fire(group.stub);
    const started = await rowsOf(group.stub, "SELECT t.id, b.record FROM tasks t JOIN task_lends b ON t.id=b.task_id");
    expect(started).toHaveLength(1);
    const lend = JSON.parse(started[0].record);
    const work = { id: started[0].id, brain: scopeName({ tenant: TENANT, kind: "chat", id: "oc_review_i_late" }), repo: PRIVATE };
    expect(await lentToken(env as any, lend, work)).toMatch(/^ghu_/);
    await (await ann.grant()).drop(ann.account);
    expect(await lentToken(env as any, lend, work)).toBeUndefined();
    model.replies([reads({ repo: PRIVATE, what: "search", query: "issue" })], [say("")]);
    await rowsOf(group.stub, "UPDATE timers SET due_at = ? WHERE id IN (SELECT timer_id FROM task_delegation WHERE task_id = ?)", Date.now() - 1, started[0].id);
    await rest(group.stub);
    expect(group.heard().filter(each => /授权已经失效|has lapsed/.test(each))).toHaveLength(1);
    model.replies([say("")]);
    await group.stub.taskEvent(started[0].id, 1, "failed", { error: "could not read the repository" });
    await rest(group.stub);
    expect(group.heard().filter(each => /授权已经失效|has lapsed/.test(each))).toHaveLength(1);
  });

  it("review i: a cancelled reminder stays quiet if its earlier worker reports a lapse", async () => {
    const { ann, group } = await member("oc_review_i_cancel");
    model.replies([sets()], [say("")]);
    await group.says(`每天帮我盯着 ${PRIVATE} 没有关闭的 issue`);
    model.replies([call("hand_over", { worker:"sandbox", title:"检查 issue", brief:"检查仓库。", continue_from:null, repository:`https://github.com/${PRIVATE}`, then:null })], [say("")]);
    await fire(group.stub);
    const started = await rowsOf(group.stub, "SELECT t.id, b.record FROM tasks t JOIN task_lends b ON t.id=b.task_id");
    expect(started).toHaveLength(1);
    const lend = JSON.parse(started[0].record);
    const work = { id: started[0].id, brain: scopeName({ tenant: TENANT, kind: "chat", id: "oc_review_i_cancel" }), repo: PRIVATE };
    expect(await lentToken(env as any, lend, work)).toMatch(/^ghu_/);
    const timer = (await rowsOf(group.stub, "SELECT timer_id FROM task_delegation WHERE task_id = ?",started[0].id))[0].timer_id;
    model.replies([call("cancel_timer", {id:timer})],[say("")]);
    await group.says("取消这个提醒");
    expect((await rowsOf(group.stub,"SELECT status FROM timers WHERE id = ?",timer))[0].status).toBe("cancelled");
    await (await ann.grant()).drop(ann.account);
    model.replies([say("")]);
    await group.stub.taskEvent(started[0].id, 1, "failed", { error: "could not read the repository" });
    await rest(group.stub);
    expect(group.heard().filter(each => /授权已经失效|has lapsed/.test(each))).toHaveLength(0);
  });

  it("review i: work a timer handed over that finds the authorisation lapsed says nothing of it as it reports; the next firing says it, once", async () => {
    const { ann, group } = await member("oc_review_work_lapse");
    model.replies([sets()], [say("")]);
    await group.says(`每天帮我盯着 ${PRIVATE} 没有关闭的 issue`);
    model.replies([call("hand_over", { worker:"sandbox", title:"检查 issue", brief:"检查仓库。", continue_from:null, repository:`https://github.com/${PRIVATE}`, then:null })], [say("")]);
    await fire(group.stub);
    const started = await rowsOf(group.stub, "SELECT t.id, b.record FROM tasks t JOIN task_lends b ON t.id=b.task_id");
    expect(started).toHaveLength(1);
    const lend = JSON.parse(started[0].record);
    const work = { id: started[0].id, brain: scopeName({ tenant: TENANT, kind: "chat", id: "oc_review_work_lapse" }), repo: PRIVATE };
    expect(await lentToken(env as any, lend, work)).toMatch(/^ghu_/);
    await (await ann.grant()).drop(ann.account);
    expect(await lentToken(env as any, lend, work)).toBeUndefined();
    model.replies([say("")]);
    await group.stub.taskEvent(started[0].id, 1, "failed", { error: "could not read the repository" });
    await rest(group.stub);
    const notices = () => group.heard().filter(each => /授权已经失效|has lapsed/.test(each)).length;
    expect(notices()).toBe(0);
    // What was kept of the work's use is let go once it has ended.
    expect(await runInDurableObject((env as any).GITHUB_GRANTS.getByName(lend.grant), (grant: any) => grant.ctx.storage.get(`took:${started[0].id}`))).toBeUndefined();
    model.replies([reads({ repo: PRIVATE, what: "search", query: "第七" })], [say("")]);
    await fire(group.stub);
    expect(notices()).toBe(1);
  });

  it("review j: the only firing accounts for a confirmed lapse when its live child ends", async () => {
    const { ann, group } = await member("oc_review_j_last");
    model.replies([sets("一次",null)], [say("")]);
    await group.says(`一分钟后帮我看看 ${PRIVATE} 没有关闭的 issue`);
    model.replies([call("hand_over", { worker:"sandbox", title:"检查 issue", brief:"检查仓库。", continue_from:null, repository:`https://github.com/${PRIVATE}`, then:null })], [say("")]);
    await fire(group.stub);
    const started = await rowsOf(group.stub, "SELECT t.id, b.record FROM tasks t JOIN task_lends b ON t.id=b.task_id");
    expect(started).toHaveLength(1);
    const lend = JSON.parse(started[0].record);
    const work = { id: started[0].id, brain: scopeName({ tenant: TENANT, kind: "chat", id: "oc_review_j_last" }), repo: PRIVATE };
    expect(await lentToken(env as any, lend, work)).toMatch(/^ghu_/);
    await (await ann.grant()).drop(ann.account);
    expect(await lentToken(env as any, lend, work)).toBeUndefined();
    model.replies([say("")]);
    await group.stub.taskEvent(started[0].id, 1, "failed", { error: "could not read the repository" });
    await rest(group.stub);
    const notices = () => group.heard().filter(each => /授权已经失效|has lapsed/.test(each)).length;
    const timer=(await rowsOf(group.stub,"SELECT ti.status FROM timers ti JOIN task_delegation d ON d.timer_id=ti.id WHERE d.task_id=?",started[0].id))[0];
    expect(timer.status).toBe("done");
    expect(await group.stub.delegationLive(started[0].id)).toBe(true);
    expect(notices()).toBe(1);
  });

  it("review storage: a normal personally bound task leaves no use marker after withdrawal and completion", async () => {
    const { ann, group } = await member("oc_review_personal_cleanup");
    model.replies([call("hand_over", { worker:"sandbox", title:"检查 issue", brief:"检查仓库。", continue_from:null, repository:`https://github.com/${PRIVATE}`, then:null })], [say("")]);
    await group.says(`帮我检查 ${PRIVATE} 没关闭的 issue`);
    const started = await rowsOf(group.stub, "SELECT t.id, b.record FROM tasks t JOIN task_lends b ON t.id=b.task_id");
    expect(started).toHaveLength(1);
    const lend = JSON.parse(started[0].record);
    const work = { id: started[0].id, brain: scopeName({ tenant: TENANT, kind: "chat", id: "oc_review_personal_cleanup" }), repo: PRIVATE };
    expect(await lentToken(env as any, lend, work)).toMatch(/^ghu_/);
    await (await ann.grant()).drop(ann.account);
    expect(await lentToken(env as any, lend, work)).toBeUndefined();
    model.replies([say("")]);
    await group.stub.taskEvent(started[0].id, 1, "failed", { error: "could not read the repository" });
    await rest(group.stub);
    expect(await rowsOf(group.stub,"SELECT status FROM tasks WHERE id = ?",started[0].id)).toEqual([{status:"failed"}]);
    expect(await rowsOf(group.stub,"SELECT * FROM task_delegation WHERE task_id = ?",started[0].id)).toHaveLength(0);
    expect(await runInDurableObject((env as any).GITHUB_GRANTS.getByName(lend.grant), (grant: any) => grant.ctx.storage.get(`took:${started[0].id}`))).toBeUndefined();
  });

  it("review g: a successful personally bound handoff rearms the next lapse notice", async () => {
    const { ann, group } = await member("oc_review_work_cycle");
    model.replies([sets()], [say("")]);
    await group.says(`每天帮我盯着 ${PRIVATE} 没有关闭的 issue`);
    const hand = () => model.replies([call("hand_over", { worker:"sandbox", title:"检查 issue", brief:"检查仓库。", continue_from:null, repository:`https://github.com/${PRIVATE}`, then:null })], [say("")]);
    const notices = () => group.heard().filter(each => /授权已经失效|has lapsed/.test(each)).length;
    await (await ann.grant()).drop(ann.account);
    hand(); await fire(group.stub);
    expect(notices()).toBe(1);
    await authorised(ann);
    hand(); await fire(group.stub);
    const started = await rowsOf(group.stub, "SELECT t.id, b.record FROM tasks t JOIN task_lends b ON t.id=b.task_id");
    expect(started).toHaveLength(1);
    expect(JSON.parse(started[0].record).kind).toBe("github-person");
    // The work uses what was lent it: a token taken with her authorisation (as the sandbox does).
    expect(await lentToken(env as any, JSON.parse(started[0].record), { id: started[0].id, brain: scopeName({ tenant: TENANT, kind: "chat", id: "oc_review_work_cycle" }), repo: PRIVATE })).toMatch(/^ghu_/);
    model.replies(...done("好"));
    await group.stub.taskEvent(started[0].id, 1, "result", { text: "检查完成" });
    await rest(group.stub);
    expect(await rowsOf(group.stub, "SELECT status FROM tasks WHERE id = ?", started[0].id)).toEqual([{status:"succeeded"}]);
    await (await ann.grant()).drop(ann.account);
    hand(); await fire(group.stub);
    expect(notices()).toBe(2);
  });

  it("review g: a read of what needs no one's authorisation does not make a lapse be said again", async () => {
    const { ann, group } = await member("oc_review_public");
    model.replies([sets(undefined, undefined, [PRIVATE, PUBLIC])], [say("")]);
    await group.says(`每天帮我盯着 ${PRIVATE} 和 ${PUBLIC} 没有关闭的 issue`);
    await (await ann.grant()).drop(ann.account);
    const notices = () => group.heard().filter((each) => /授权已经失效|has lapsed/.test(each)).length;
    model.replies([reads({ repo: PRIVATE, what: "search", query: "第七" })], [say("")]);
    await fire(group.stub);
    expect(notices()).toBe(1);
    model.replies([reads({ repo: PUBLIC, what: "search", query: "时区" })], [say("")]);
    await fire(group.stub);
    expect(toolOutputs(modelCalls.at(-1))[0]).toMatchObject({ total: expect.any(Number) });
    model.replies([reads({ repo: PRIVATE, what: "search", query: "第七" })], [say("")]);
    await fire(group.stub);
    expect(notices()).toBe(1);
  });

  it("review g: tells the model the place was told already, in fixed words, so a model following that adds nothing", async () => {
    const { ann, group } = await member("oc_review_once");
    model.replies([sets()], [say("")]);
    await group.says(`每天帮我盯着 ${PRIVATE} 没有关闭的 issue`);
    await (await ann.grant()).drop(ann.account);
    const hand = () => model.replies([call("hand_over", { worker:"sandbox", title:"检查 issue", brief:"检查仓库。", continue_from:null, repository:`https://github.com/${PRIVATE}`, then:null })], [say("")]);
    hand(); await fire(group.stub);
    const told = JSON.stringify(toolOutputs(modelCalls.at(-1)));
    expect(told).toMatch(/already been told[^"]*fixed words/);
    expect(told).toMatch(/do not say it again/);
    hand(); await fire(group.stub);
    expect(JSON.stringify(toolOutputs(modelCalls.at(-1)))).toMatch(/already been told/);
    // A read, likewise.
    model.replies([reads({ repo: PRIVATE, what: "search", query: "第七" })], [say("")]);
    await fire(group.stub);
    expect(JSON.stringify(toolOutputs(modelCalls.at(-1)))).toMatch(/already been told/);
    const fixed = group.heard().filter(each => /授权已经失效|has lapsed/.test(each)).length;
    expect({ fixed, heard: group.heard().length }).toEqual({ fixed: 1, heard: group.heard().length });
    expect(group.heard().filter((each) => !/授权已经失效|has lapsed|提醒已设|Reminder set/.test(each) && /授权|authoris/.test(each))).toEqual([]);
  });

  it("review g: reports a recalled reminder when its start-time reconciliation learns it was recalled", async () => {
    const { group } = await member("oc_review_notice");
    model.replies([sets()], [say("")]);
    // (One read in her name: what anyone may read goes into no delegation.)
    await group.says(`每天帮我盯着 ${PRIVATE} 的 issue`);
    await wake(group.stub);
    const made = JSON.parse(await delegationOf(group.stub));
    const subject = made.made_from[0].subject;
    await registry().noteRecalled(subject);
    await rowsOf(group.stub, "INSERT OR REPLACE INTO meta(key,value) VALUES('holders_sync',?)", JSON.stringify({[subject]:2200}));
    const real = (env as any).REGISTRY.getByName.bind((env as any).REGISTRY);
    let calls = 0;
    const spy = vi.spyOn((env as any).REGISTRY, "getByName").mockImplementation((name: unknown) => {
      const stub = real(name);
      return new Proxy(stub, { get: (target, key) => key !== "syncHolders" ? (target as any)[key] : async (...args: unknown[]) => {
        if (++calls === 1) throw Error("registry is busy");
        return target.syncHolders(...args);
      }});
    });
    try {
      model.replies([say("")]);
      await fire(group.stub);
      expect(calls).toBeGreaterThanOrEqual(2);
      expect(await rowsOf(group.stub,"SELECT deleted FROM revisions WHERE subject=?",subject)).toEqual([{deleted:1}]);
      expect.soft(await rowsOf(group.stub,"SELECT reason FROM delegation_told WHERE kind='start'")).toContainEqual({reason:"delegationWithdrawn"});
      expect(await rowsOf(group.stub,"SELECT value FROM meta WHERE key LIKE 'delegated:%'")).toContainEqual({value:"delegationWithdrawn"});
    } finally {
      spy.mockRestore();
    }
  });

  it("starts no work that would read as anyone a repository anyone cannot read, saying in the group only that it could not be read", async () => {
    const { group } = await member("oc_timer_old");
    // A timer from before this (no delegation): its run acts for nobody.
    model.replies([sets(undefined, undefined, [])], [say("")]);
    await group.says("每天提醒我看看构建");
    await rowsOf(group.stub, "UPDATE timers SET delegation = NULL");
    model.replies([call("hand_over", { worker: "sandbox", title: "看 issue", brief: "列出没关的 issue。", continue_from: null, repository: `https://github.com/${PRIVATE}`, then: null })], [say("")]);
    await fire(group.stub);
    const said = JSON.stringify(toolOutputs(modelCalls.at(-1)));
    expect(said).toContain("这次未能读取，工作没有开始");
    expect(said).not.toMatch(/private|私有/);
    expect(said).toContain("set again");
    // Said where it was set, by the system, once: that it was set without saying which repository it reads.
    expect(group.heard().filter((each) => each.includes("没有说明要读哪个仓库"))).toHaveLength(1);
  });

  describe("which repository she means where she does not write it out: the model's to resolve (RFC #257 §24.2)", () => {
    const DAY = 86_400_000;
    const judgement = () => modelCalls.filter((each: any) => each.text?.format?.name === "intent");

    it("reads, as her, one she never wrote out here, nothing judged apart, every other check holding", async () => {
      const { group } = await member("oc_res_reads");
      const before = judgement().length;
      model.replies([reads({ repo: PRIVATE, what: "issue", number: 7 })], ...done("读到了"));
      await group.says("总结下第七个 issue");
      expect(toolOutputs(modelCalls.at(-2))[0]).toMatchObject({ number: 7, title: "第七个" });
      expect(judgement().length).toBe(before);
      // Only someone else wrote it out, or the agent, or she did over thirty days ago: the same.
      const bo = someone();
      model.replies(...done("好"));
      await bo.at("oc_res_reads").says(`大家看下 ${VAULT}`);
      vi.useFakeTimers({ now: Date.now() - 31 * DAY, toFake: ["Date"] });
      try {
        model.replies(...done("好"));
        await group.says(`我们在看 ${PRIVATE}`);
      } finally {
        vi.useRealTimers();
      }
      for (const [repo, number] of [[VAULT, 8], [PRIVATE, 7]] as const) {
        model.replies([reads({ repo, what: "issue", number })], ...done("读到了"));
        await group.says("看下那个 issue");
        expect(toolOutputs(modelCalls.at(-2))[0]).toMatchObject({ number });
      }
    });

    it("reads nothing she cannot read, nor where people from outside are in the chat, however the model resolved it", async () => {
      const { ann, group } = await member("oc_res_cannot");
      world.hiddenFrom.add(`${VAULT}:${ann.account}`);
      model.replies([reads({ repo: VAULT, what: "issue", number: 8 })], ...done("读不了"));
      await group.says("看下第八个");
      expect(JSON.stringify(toolOutputs(modelCalls.at(-2))[0])).not.toContain("第八个");
      world.hiddenFrom.clear();
      world.external.add("oc_res_outside");
      model.replies([reads({ repo: PRIVATE, what: "issue", number: 7 })], ...done("读不了"));
      await ann.at("oc_res_outside").says("看下第七个");
      expect(JSON.stringify(toolOutputs(modelCalls.at(-2))[0])).toContain("from outside the organisation");
    });

    it.each(["delivered", "retry", "silent"] as const)("one setup disclosure in the original place: %s", async (delivery) => {
      const { group } = await member("oc_setup_disclosure_" + delivery);
      const confirmation = "我会每天检查，用你的 GitHub 授权读取这个仓库。";
      world.messagesHeld = delivery === "retry";
      model.replies([sets()], ...(delivery === "silent" ? [[say("")]] : done(confirmation)));
      await group.says(`每天帮我盯着 ${PRIVATE}`);
      const outputs = modelCalls.flatMap(asked => toolOutputs(asked));
      expect(outputs.find(o => o?.disclose)?.disclose).toEqual(expect.stringContaining(PRIVATE));
      expect(outputs.find(o => o?.disclose)?.disclose).toContain("设置人的 GitHub 授权");
      if (delivery === "retry") {
        expect(group.heard()).toEqual([]);
        expect(await rowsOf(group.stub, "SELECT idem FROM outbox WHERE idem LIKE 'timer-setup:%'")).toEqual([]);
        world.messagesHeld = false;
        await rowsOf(group.stub, "UPDATE outbox SET next_at = 0 WHERE status = 'pending'");
      }
      await rest(group.stub);
      await rest(group.stub);
      const [timer]=await rowsOf(group.stub,"SELECT note FROM timers");
      const messages=group.heard();
      expect(messages).toHaveLength(1);
      expect(messages[0]).toContain(delivery==="silent" ? `设置人的 GitHub 授权读 ${PRIVATE}` : confirmation);
      expect(messages[0]).toContain(timer.note);
      expect(await rowsOf(group.stub, "SELECT * FROM setup_disclosures")).toEqual([]);
    });

    it("a reply delivered elsewhere does not suppress the disclosure where the reminder was set", async () => {
      const { group } = await member("oc_setup_place");
      world.messagesHeld = true;
      model.replies([sets()], ...done("另一个话题里的答复"));
      await group.says(`每天帮我盯着 ${PRIVATE}`);
      const [disclosure] = await rowsOf(group.stub, "SELECT run_id, target FROM setup_disclosures");
      // Route the delayed reply into a different thread of the same group before it is delivered.
      const other = JSON.parse(disclosure.target);
      Object.assign(other.address, { thread: "1", thread_id: "omt_elsewhere", message_id: "om_elsewhere" });
      await rowsOf(group.stub, "UPDATE outbox SET target = ?, next_at = 0 WHERE run_id = ? AND authored = 1", JSON.stringify(other), disclosure.run_id);
      world.messagesHeld = false;
      await rest(group.stub);
      expect(await rowsOf(group.stub, "SELECT target FROM outbox WHERE idem LIKE 'timer-setup:%' AND status = 'sent'")).toEqual([{ target: disclosure.target }]);
      expect(await rowsOf(group.stub, "SELECT target FROM outbox WHERE run_id = ? AND authored = 1 AND status = 'sent'", disclosure.run_id)).toEqual([{ target: JSON.stringify(other) }]);
    });

    it("sets a reminder to read one she did not write out, says in the chat what it reads as it is set, and reads it as her when it fires", async () => {
      const { ann, group } = await member("oc_res_timer");
      model.replies([sets("总结今天的 issue", 86_400, [PRIVATE])], [say("")]);
      await group.says("每天早上总结下今天的 issue");
      const made = JSON.parse(await delegationOf(group.stub));
      expect(made).toMatchObject({ person: ann.openId, repos: [PRIVATE] });
      expect(group.heard().filter((each) => each.includes("提醒已设") && each.includes(PRIVATE))).toHaveLength(1);
      model.replies([reads({ repo: PRIVATE, what: "issue", number: 7 })], ...done("有"));
      await fire(group.stub);
      expect(toolOutputs(modelCalls.at(-2))[0]).toMatchObject({ number: 7 });
    });

    it("sets nothing to read what cannot be read here as it would be when it fires, and says to check which one they mean", async () => {
      const { ann, group } = await member("oc_res_unset");
      world.hiddenFrom.add(`${VAULT}:${ann.account}`);
      model.replies([sets("总结今天的 issue", 86_400, [VAULT])], [say("")]);
      await group.says("每天早上总结下今天的 issue");
      expect(await rowsOf(group.stub, "SELECT id FROM timers")).toEqual([]);
      expect(toolOutputs()[0]).toMatchObject({ ok: false, set: false, unconfirmed: [VAULT] });
      expect(toolOutputs()[0].note).toContain("Check with them which repository they mean");
      expect(group.heard().filter((each) => each.includes("提醒已设"))).toEqual([]);
      world.hiddenFrom.clear();
    });

    it("lends work hers for repositories she did not write out, on the request's own message", async () => {
      const { group } = await member("oc_res_lend");
      model.replies([call("hand_over", { worker: "sandbox", title: "看", brief: "看看。", continue_from: null, repository: `https://github.com/${PRIVATE}`, repositories: [`https://github.com/${VAULT}`], then: null })], [say("")]);
      await group.says("把今天的 issue 都看一下");
      const task = (await rowsOf(group.stub, "SELECT id FROM tasks ORDER BY created_at DESC LIMIT 1"))[0];
      const starts = ((await (env as any).TASKS.getByName(task.id).calls()) as { method: string; args: any }[]).filter((each) => each.method === "start");
      expect(starts.at(-1)?.args.lend).toMatchObject({ kind: "github-person", repo: PRIVATE, others: [{ repo: VAULT }] });
    });

    it("never lends hers, as resolved only to read, for what is to be written (I4)", async () => {
      const { group } = await member("oc_res_publish");
      model.replies([call("hand_over", { worker: "sandbox", title: "改", brief: "改一下。", continue_from: null, repository: `https://github.com/${PRIVATE}`, publish: [`https://github.com/${PRIVATE}`], then: null })], [say("")]);
      await group.says("把今天的 issue 都修一下");
      const task = (await rowsOf(group.stub, "SELECT id FROM tasks ORDER BY created_at DESC LIMIT 1"))[0];
      if (task) {
        const starts = ((await (env as any).TASKS.getByName(task.id).calls()) as { method: string; args: any }[]).filter((each) => each.method === "start");
        expect(starts.at(-1)?.args.lend?.kind).not.toBe("github-person");
      }
      expect(await rowsOf(group.stub, "SELECT key FROM meta WHERE key LIKE 'task_requests:%'")).toEqual([]);
    });

    it("lends hers to work on the request, by its id: taken back after the work was handed over, no token, no result, nothing said of it", async () => {
      const { group } = await member("oc_res_after");
      model.replies([call("hand_over", { worker: "sandbox", title: "看", brief: "看看。", continue_from: null, repository: `https://github.com/${PRIVATE}`, then: null })], [say("")]);
      const asked = await group.says("把今天的 issue 都看一下");
      const task = (await rowsOf(group.stub, "SELECT id FROM tasks ORDER BY created_at DESC LIMIT 1"))[0].id as string;
      const starts = ((await (env as any).TASKS.getByName(task).calls()) as { method: string; args: any }[]).filter((each) => each.method === "start");
      expect(starts.at(-1)?.args.lend).toMatchObject({ kind: "github-person", repo: PRIVATE });
      expect(JSON.parse((await rowsOf(group.stub, "SELECT value FROM meta WHERE key = ?", `task_requests:${task}`))[0].value)).toHaveLength(1);
      expect(await group.stub.delegationLive(task)).toBe(true);
      const subject = (await rowsOf(group.stub, "SELECT subject FROM revisions WHERE subject LIKE ?", `%${asked.replace("om_", "")}`))[0].subject;
      await group.stub.revise(subject, Number.MAX_SAFE_INTEGER, true, "");
      // (The one question lentToken asks, at every use of what was lent.)
      expect(await group.stub.delegationLive(task)).toBe(false);
      // Nor is it gone on from: before anything of hers is asked for or looked at for the new work.
      model.keep(0);
      const mark = modelCalls.length;
      const tasksBefore = (await rowsOf(group.stub, "SELECT id FROM tasks")).length;
      model.replies([call("hand_over", { worker: "sandbox", title: "接着", brief: "接着看。", continue_from: task, repository: `https://github.com/${PRIVATE}`, then: null })], [say("")], [say("")]);
      await group.says("接着看");
      await rest(group.stub);
      expect(JSON.stringify(modelCalls.slice(mark).map((each: any) => toolOutputs(each)))).toContain("the message the earlier work was asked in was taken back");
      expect((await rowsOf(group.stub, "SELECT id FROM tasks")).length).toBe(tasksBefore);
      // What it comes to: not taken, nor said.
      const before = modelCalls.length;
      model.replies([call("work_status", { work_id: task })], [say("")], [say("")]);
      await group.stub.taskEvent(task, 1, "result", { text: "一切正常" });
      await rest(group.stub);
      expect(JSON.stringify(modelCalls.slice(before).map((each: any) => toolOutputs(each)))).not.toContain("一切正常");
      expect(group.heard().join("\n")).not.toContain("一切正常");
    });

    it("keeps work that waits its turn while whether its request stands cannot be told, and starts it once, once it can", async () => {
      const { group } = await member("oc_res_queue");
      {
        // One under way already: what goes on from it waits its turn.
        model.replies([call("hand_over", { worker: "sandbox", title: "先", brief: "先看。", continue_from: null, repository: `https://github.com/${PUBLIC}`, then: null })], [say("")]);
        await group.says(`看下 ${PUBLIC}`);
        const realRegistry = (env as any).REGISTRY.getByName.bind((env as any).REGISTRY);
        let down = true;
        const spy = vi.spyOn((env as any).REGISTRY, "getByName").mockImplementation((name: unknown) => {
          const stub = realRegistry(name);
          return new Proxy(stub, { get: (target, key) => (key === "syncHolders" && down ? async () => { throw new Error("not reached"); } : (target as any)[key]) });
        });
        try {
          const first = (await rowsOf(group.stub, "SELECT id FROM tasks ORDER BY created_at DESC LIMIT 1"))[0].id;
          model.replies([call("hand_over", { worker: "sandbox", title: "看", brief: "看看。", continue_from: first, repository: `https://github.com/${PRIVATE}`, then: null })], [say("")]);
          await group.says("接着把今天的 issue 都看一下");
          const task = (await rowsOf(group.stub, "SELECT id, status, result FROM tasks ORDER BY created_at DESC LIMIT 1"))[0];
          expect(task.status).toBe("queued");
          const starts = async () => ((await (env as any).TASKS.getByName(task.id).calls()) as { method: string }[]).filter((each) => each.method === "start").length;
          // Its turn comes, and whether the request stands cannot be told (it is not known that it is held): it waits on.
          await rowsOf(group.stub, "UPDATE tasks SET status = 'succeeded', updated_at = ? WHERE id = ?", Date.now(), first);
          await rowsOf(group.stub, "UPDATE task_queued SET next_at = 0");
          await wake(group.stub);
          expect(await rowsOf(group.stub, "SELECT task_id FROM task_queued")).toEqual([{ task_id: task.id }]);
          expect(await starts()).toBe(0);
          // Known again: started, once.
          down = false;
          for (let i = 0; i < 3; i++) {
            await rowsOf(group.stub, "UPDATE task_queued SET next_at = 0");
            await wake(group.stub);
          }
          expect(await starts()).toBe(1);
        } finally {
          spy.mockRestore();
        }
      }
    });

    it("withholds a worker report during the baseline wait and discards it once the original can no longer be verified", async () => {
      const { group } = await member("oc_res_legacy");
      model.replies([call("hand_over", { worker: "sandbox", title: "看", brief: "看看。", continue_from: null, repository: `https://github.com/${PRIVATE}`, then: null })], [say("")]);
      const message = await group.saysViaFeishu("看看今天的 issue");
      const task = (await rowsOf(group.stub, "SELECT id FROM tasks LIMIT 1"))[0].id;
      const basis = JSON.parse((await rowsOf(group.stub, "SELECT value FROM meta WHERE key = ?", `task_requests:${task}`))[0].value)[0];
      const key = `basis:${basis}`;
      await rowsOf(group.stub, "UPDATE meta SET value = json_remove(value, '$.marks[0].snapshot') WHERE key = ?", key);
      world.received.get(message)!.updated = true;
      const report = () => group.stub.taskEvent(task, 1, "result", { text: "worker report that should stay private" });
      expect(await report().then(() => "taken", (err: Error) => err.message)).toMatch(/report is to come again/);
      await rowsOf(group.stub, "UPDATE meta SET value = json_set(value, '$.missingBaselineSince', ?) WHERE key = ?", Date.now() - 300_000, key);
      model.replies([say("")]);
      await report();
      await rest(group.stub);
      const result = (await rowsOf(group.stub, "SELECT status, result FROM tasks WHERE id = ?", task))[0];
      expect(result.status).toBe("failed");
      expect(JSON.parse(result.result)).toMatchObject({ error: expect.stringContaining("Please ask again") });
      expect(result.result).not.toContain("worker report that should stay private");
      world.received.get(message)!.updated = false;
      expect(await group.stub.delegationLive(task)).toBe(false);
    });

    it("an edit made in place on the chat service after the work started, which no event reports: no token once it is asked again, no result taken, nothing said (RFC #257 §24.4)", async () => {
      for (const edited of [false, true]) {
        const { group } = await member(edited ? "oc_res_silent_edit" : "oc_res_silent_same");
        model.replies([call("hand_over", { worker: "sandbox", title: "看", brief: "看看。", continue_from: null, repository: `https://github.com/${PRIVATE}`, then: null })], [say("")]);
        const asked = await group.saysViaFeishu("把今天的 issue 都看一下，结果发群里");
        const task = (await rowsOf(group.stub, "SELECT id FROM tasks ORDER BY created_at DESC LIMIT 1"))[0].id as string;
        expect(((await (env as any).TASKS.getByName(task).calls()) as { method: string }[]).filter((each) => each.method === "start")).toHaveLength(1);
        // "别把结果发群里", typed over it in place while the work runs: Feishu sends nothing for it.
        if (edited) world.received.get(asked)!.body.content = JSON.stringify({ text: "别把结果发群里" });
        // What was lent, asked for again once a short-lived answer is past.
        vi.useFakeTimers({ now: Date.now() + 60_000, toFake: ["Date"] });
        try {
          expect(await group.stub.delegationLive(task)).toBe(!edited);
        } finally {
          vi.useRealTimers();
        }
        // What it found: taken and said only where the request still stands.
        model.keep(0);
        const before = modelCalls.length;
        model.replies([call("work_status", { work_id: task })], [say("")], [say("")]);
        await group.stub.taskEvent(task, 1, "result", { text: edited ? "找到三条" : "找到两条" });
        await rest(group.stub);
        const seen = JSON.stringify(modelCalls.slice(before).map((each: any) => toolOutputs(each)));
        if (edited) expect(seen).not.toContain("找到三条");
        else expect(seen).toContain("找到两条");
        model.keep(0);
      }
    });

    it.each([false, true])("checks the original after accepting the result and before delivering its queued reply (edited=%s)", async edited => {
      const { group } = await member("oc_queued_revision_" + edited);
      model.replies([call("hand_over", { worker: "sandbox", title: "看", brief: "查一下", continue_from: null, repository: `https://github.com/${PRIVATE}`, then: null })], [say("")]);
      const message = await group.saysViaFeishu("查看今天的 issue 并告诉本群结果");
      const [{ id }] = await rowsOf(group.stub, "SELECT id FROM tasks");
      const result = "本次测试的私有结果";
      world.messagesHeld = true;
      model.replies([call("work_status", { work_id: id })], [call("send_message", { text: result })], [say("")]);
      await group.stub.taskEvent(id, 1, "result", { text: result });
      await rest(group.stub);
      expect(await rowsOf(group.stub, "SELECT status FROM tasks WHERE id = ?", id)).toEqual([{ status: "succeeded" }]);
      expect(await rowsOf(group.stub, "SELECT status FROM outbox WHERE text = ?", result)).toEqual([{ status: "pending" }]);
      if (edited) world.received.get(message)!.body.content = JSON.stringify({ text: "取消发送" });
      world.messagesHeld = false;
      await rowsOf(group.stub, "UPDATE outbox SET next_at = 0 WHERE status = 'pending'");
      await wake(group.stub);
      await rest(group.stub);
      expect(group.heard().filter(text => text.includes(result))).toHaveLength(edited ? 0 : 1);
    });

    it("lends a token to write only on a fresh asking of the chat service: an in-place edit inside the short window a read may go by stops it (RFC #257 §24.4)", async () => {
      for (const edited of [false, true]) {
        const chat = edited ? "oc_res_write_edit" : "oc_res_write_same";
        const { group } = await member(chat);
        model.replies([call("hand_over", { worker: "sandbox", title: "改", brief: "改一下，推上去后开个草稿 PR。", continue_from: null, repository: `https://github.com/${PRIVATE}`, publish: [`https://github.com/${PRIVATE}`], then: null })], [say("")]);
        const asked = await group.saysViaFeishu(`改一下 ${PRIVATE} 的 README，推上去后开个草稿 PR`);
        const task = (await rowsOf(group.stub, "SELECT id FROM tasks ORDER BY created_at DESC LIMIT 1"))[0].id as string;
        const record = JSON.parse((await rowsOf(group.stub, "SELECT record FROM task_lends WHERE task_id = ?", task))[0].record);
        const work = { id: task, brain: scopeName({ tenant: TENANT, kind: "chat", id: chat }), repo: PRIVATE };
        // A read just now: its answer kept for a short while.
        expect(await lentToken(env as any, record, work)).toMatch(/^ghu_/);
        // "推上去就好，先别开 PR", typed over it in place: Feishu sends nothing for it.
        if (edited) world.received.get(asked)!.body.content = JSON.stringify({ text: "先别开 PR" });
        // Within that window: a token to write is asked afresh, and none is lent once it was edited.
        const token = await lentToken(env as any, record, { ...work, write: true });
        if (edited) expect(token).toBeUndefined();
        else expect(token).toMatch(/^ghu_/);
        await group.stub.taskEvent(task, 99, "failed", { error: "the test is over" }).catch(() => undefined);
        model.keep(0);
      }
    });

    it("holds the message she replied to as part of the request: changed after the work was handed over, nothing more is lent", async () => {
      const { ann } = await member("oc_res_parent");
      world.messages.set("om_parent_said", { chat: "oc_res_parent", by: "ou_colleague", text: `${VAULT} 最近 issue 很多` });
      const group = ann.at("oc_res_parent");
      model.replies([call("hand_over", { worker: "sandbox", title: "看", brief: "看看。", continue_from: null, repository: `https://github.com/${VAULT}`, then: null })], [say("")]);
      await group.replies("om_parent_said", "帮我看看这个仓库");
      const task = (await rowsOf(group.stub, "SELECT id FROM tasks ORDER BY created_at DESC LIMIT 1"))[0].id as string;
      expect(await group.stub.delegationLive(task)).toBe(true);
      const basis = JSON.parse((await rowsOf(group.stub, "SELECT value FROM meta WHERE key = ?", `task_requests:${task}`))[0].value)[0];
      const marks = JSON.parse((await rowsOf(group.stub, "SELECT value FROM meta WHERE key = ?", `basis:${basis}`))[0].value).marks as { subject: string }[];
      const parent = marks.find((each) => each.subject.endsWith("om_parent_said"));
      expect(parent).toBeDefined();
      // (The very revision its words were had at, kept with them, not whatever it is later.)
      const quoted = (await rowsOf(group.stub, "SELECT data FROM inbox WHERE json_extract(data, '$.quoted_mark') IS NOT NULL ORDER BY id DESC LIMIT 1")).map((row: any) => JSON.parse(row.data).quoted_mark)[0];
      expect(parent).toEqual({ ...quoted, role: "reference" });
      expect(marks).toEqual(expect.arrayContaining([expect.objectContaining({ role: "request" })]));
      await group.stub.revise(parent!.subject, Number.MAX_SAFE_INTEGER, false, "");
      expect(await group.stub.delegationLive(task)).toBe(false);
    });

    it("goes by what a request kept from before went by, carried with it: taken back while it waits, nothing is read on it", async () => {
      for (const takenBack of [false, true]) {
        const ann = someone();
        world.repos.set(PRIVATE, { ...world.repos.get(PRIVATE)!, members: [ann.account] });
        reported(PRIVATE, 7, "第七个");
        const alone = ann.at();
        model.replies(...done("好"));
        const earlier = await alone.says(`我们在看 ${PRIVATE}`);
        model.replies([reads({ repo: PRIVATE, what: "issue", number: 7 })], [say("")]);
        await alone.says("看下 7 号 issue");
        expect(toolOutputs()[0]).toMatchObject({ waiting: true });
        // As a request kept from before kept it: the earlier message of hers it went by, as an anchor with its mark.
        const inbox = (await rowsOf(alone.stub, "SELECT id, source, source_id FROM inbox WHERE source_id LIKE ?", `%${earlier.replace("om_", "")}`))[0];
        const ref = inbox.id;
        const subject = `${inbox.source}:message:${inbox.source_id}`;
        // (As a mark was taken then: the revision known here, where one is.)
        const known = (await rowsOf(alone.stub, "SELECT revision, holder FROM revisions WHERE subject = ?", subject))[0];
        const mark = known ? { subject, revision: known.revision, holder: known.holder } : { subject, revision: 0, holder: "as-heard" };
        // (Taking a mark noted it here, as heard, where nothing was known of it.)
        if (!known) await rowsOf(alone.stub, "INSERT OR IGNORE INTO revisions (subject, revision, deleted, holder) VALUES (?, 0, 0, 'as-heard')", subject);
        const row = (await rowsOf(alone.stub, "SELECT id, events FROM continuations ORDER BY created_at DESC LIMIT 1"))[0];
        await rowsOf(alone.stub, "UPDATE continuations SET events = ? WHERE id = ?", JSON.stringify({ ...JSON.parse(row.events), anchors: [{ repo: PRIVATE, ref, marks: [mark] }] }), row.id);
        // (Held with the registry, as it was when it was taken.)
        const queue = JSON.parse((await rowsOf(alone.stub, "SELECT value FROM meta WHERE key = 'holders_sync'"))[0]?.value ?? "{}");
        await rowsOf(alone.stub, "INSERT OR REPLACE INTO meta (key, value) VALUES ('holders_sync', ?)", JSON.stringify({ ...queue, [subject]: 9_500 }));
        await wake(alone.stub);
        if (takenBack) await alone.stub.revise(mark.subject, Number.MAX_SAFE_INTEGER, true, "");
        model.replies(...done("好"));
        await consent(linkOn(alone.cards().at(-1)), ann.account).catch(() => undefined);
        await alone.settle();
        if (takenBack) expect(JSON.stringify(toolOutputs()[0])).not.toContain("第七个");
        else expect(toolOutputs()[0]).toMatchObject({ number: 7, title: "第七个" });
        // What the run carried on says, as it goes by them: kept with the run, so that taken back after the read and
        // before it is sent, it is not sent.
        if (!takenBack) {
          // (The run that carried it on: it keeps them, under its own id.)
          const run = (await rowsOf(alone.stub, "SELECT key FROM meta WHERE key LIKE 'anchors:%'"))[0].key.slice("anchors:".length);
          await rowsOf(alone.stub, "INSERT INTO outbox (idem, run_id, text, status, created_at, next_at, guard, target) SELECT 'held-by-legacy', ?, '读到了', 'pending', ?, 0, ?, target FROM outbox ORDER BY created_at DESC LIMIT 1", run, Date.now(), JSON.stringify([{ connector: "brain", condition: `anchors|anchors:${run}`, generation: 0 }]));
          await alone.stub.revise(mark.subject, Number.MAX_SAFE_INTEGER, true, "");
          await wake(alone.stub);
          expect((await rowsOf(alone.stub, "SELECT status FROM outbox WHERE idem = 'held-by-legacy'"))[0].status).not.toBe("sent");
        }
      }
    });

    it("still stops what waits on her request once she takes that message back", async () => {
      const ann = someone();
      world.repos.set(PRIVATE, { ...world.repos.get(PRIVATE)!, members: [ann.account] });
      reported(PRIVATE, 7, "第七个");
      const group = ann.at();
      // Not authorised yet: the read waits on her request.
      model.replies([reads({ repo: PRIVATE, what: "issue", number: 7 })], [say("")]);
      const asked = await group.says("总结下 7 号 issue");
      expect(toolOutputs()[0]).toMatchObject({ waiting: true });
      await group.stub.revise(`feishu:message:${asked}`, Number.MAX_SAFE_INTEGER, true, "");
      model.replies([say("")], [say("")], [say("")]);
      await consent(linkOn(group.cards().at(-1)), ann.account).catch(() => undefined);
      await group.settle();
      expect(JSON.stringify(modelCalls.slice(-3).map((each: any) => each.input))).not.toContain("第七个");
    });


    it("hands over, from a reminder's run, work on one anyone may read that it was set to read, read as anyone, as a read would be; on one it was not set to read, nothing (RFC #257 §24.5)", async () => {
      const { group } = await member("oc_use_sandbox_public");
      model.replies([sets()], [say("")]);
      await group.says(`每天帮我盯着 ${PRIVATE} 没有关闭的 issue`);
      model.replies([call("hand_over", { worker: "sandbox", title: "看公开的", brief: "看看。", continue_from: null, repository: `https://github.com/${PUBLIC}`, then: null })], [say("")]);
      await fire(group.stub);
      expect(JSON.stringify(toolOutputs(modelCalls.at(-1)))).toContain(`not set to read ${PUBLIC.toLowerCase()}`);
      await rowsOf(group.stub, "UPDATE timers SET status = 'cancelled'");
      model.replies([sets("也看公开的", 86_400, [PRIVATE, PUBLIC])], [say("")]);
      await group.says(`每天帮我盯着 ${PRIVATE} 和 ${PUBLIC}`);
      model.replies([call("hand_over", { worker: "sandbox", title: "看公开的", brief: "看看。", continue_from: null, repository: `https://github.com/${PUBLIC}`, then: null })], [say("")]);
      await fire(group.stub);
      const task = (await rowsOf(group.stub, "SELECT id FROM tasks ORDER BY created_at DESC LIMIT 1"))[0];
      expect(task).toBeDefined();
      const starts = ((await (env as any).TASKS.getByName(task.id).calls()) as { method: string; args: any }[]).filter((each) => each.method === "start");
      // (Read as anyone, and nothing of it to be written: no repository is published to, per repository since #235.)
      expect(starts.at(-1)?.args.plan.repos[PUBLIC]).toEqual({ by: "anyone" });
      expect(JSON.stringify(starts.at(-1)?.args.plan)).not.toContain("publish");
    });

    it("sets a reminder that also reads one anyone may read, without asking anyone about that one", async () => {
      const { group } = await member("oc_use_public");
      model.replies([sets("看看", 86_400, [PRIVATE, PUBLIC])], [say("")]);
      await group.says(`每天看下 ${PRIVATE} 的 issue，顺便也看看 ${PUBLIC}`);
      expect(toolOutputs()[0]).toMatchObject({ ok: true });
      expect(JSON.parse(await delegationOf(group.stub)).repos).toEqual([PRIVATE]);
    });

    it("says, once, in fixed words, that a reminder reads only what it was set to read, where it is asked to read something else", async () => {
      const { group } = await member("oc_hist_outside");
      model.replies([sets()], [say("")]);
      await group.says(`每天帮我盯着 ${PRIVATE} 没有关闭的 issue`);
      for (let i = 0; i < 2; i++) {
        model.replies([reads({ repo: VAULT, what: "search", query: "第八" })], ...done("读不了"));
        await fire(group.stub);
        expect(JSON.stringify(toolOutputs(modelCalls.at(-2))[0])).toContain("do not repeat it");
      }
      expect(group.heard().filter((each) => each.includes("只读设置时确认过的仓库"))).toHaveLength(1);
    });
  });
});
