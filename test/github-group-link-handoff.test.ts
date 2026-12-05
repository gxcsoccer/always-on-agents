import { assertConnectorParity } from "./assert-connector-parity";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { holds } from "../src/connectors";
import { scopeName } from "../src/events";
import { call, model, modelCalls, say } from "./helpers";
import {
  TENANT, CHAT_APP, ORG, PUBLIC, PRIVATE, world, rowsOf, registry, rest, someone, linkOn,
  toolOutputs, done, setupGithubWorld,
} from "./github-world";
import { useGroupLink } from "./github-issue-fixtures";

beforeEach(setupGithubWorld);

assertConnectorParity();

describe("linking a group chat to a repository by oneself, in a browser", () => {
  const { post, back, seenTo, name, signIn, confirmOf, admin, fresh } = useGroupLink();

  it("is asked for in a group chat by someone naming a repository the chat is not set up for: the chat is given the address, the work waits, and once whoever administers the repository has confirmed, the chat is told and the work starts by itself", async () => {
    const ann = someone();
    const room = fresh();
    const hers = ann.at(room);
    const startsOf = async (id: string) => ((await (env as any).TASKS.getByName(id).calls()) as { method: string; args: any }[]).filter((each) => each.method === "start");
    // (Every piece of work started here is ended when the test is over: places for work are the tenant's, and few.)
    const started_: { stub: any; id: string }[] = [];
    const ending = (stub: any) => started_.push({ stub, id: toolOutputs()[0].work_id as string });
    const endAll = async () => {
      // (One at a time, each given exactly what its ending takes to be taken up: nothing is left over for what comes after.)
      for (const each of started_.splice(0)) {
        const before = model.remaining();
        model.replies([say("")]);
        await each.stub.taskEvent(each.id, 99, "failed", { error: "the test is over" }).catch(() => undefined);
        await rest(each.stub);
        // (One that had ended already takes nothing up.)
        model.keep(before);
      }
    };
    const handed = (repo = PRIVATE, then: string[] | null = null) => call("hand_over", { worker: "sandbox", title: "看构建", brief: "看看构建为什么挂了。", continue_from: null, repository: `https://github.com/${repo}`, link_chat: true, then });
    model.replies([handed()], [say("")]);
    await hers.says(`看下 ${PRIVATE} 的构建为什么挂了`);
    // Told to wait; nothing written or started; the way in is put before the chat, where it was asked.
    const waited = toolOutputs()[0];
    expect(waited).toMatchObject({ waiting: true, request: expect.any(String) });
    expect(await rowsOf(hers.stub, "SELECT id FROM tasks")).toEqual([]);
    expect(hers.cards()).toHaveLength(1);
    expect(ann.directly("interactive")).toEqual([]);
    const address = linkOn(hers.cards()[0]);
    expect(address.pathname).toMatch(/^\/v1\/github\/link\/[A-Za-z0-9_-]{40,50}$/);
    expect(JSON.stringify(hers.cards()[0])).toContain(`GitHub 仓库 ${PRIVATE}`);
    const id = address.pathname.split("/").pop()!;
    expect(await registry().chatLinkInvitation(id)).toMatchObject({ kind: "link", tenant: TENANT, chat: room, repo: PRIVATE, app_id: CHAT_APP, tenant_key: ORG, chat_name: "team" });
    // Whoever administers the repository confirms, in their browser. They need not be in the chat, or anyone here.
    admin(31);
    expect((await post("link/confirm", confirmOf(await (await signIn(id, 31)).text()))).status).toBe(200);
    // What came of it is told to the chat's Brain: the chat is told, in fixed words, and the same hand-over is made again by itself.
    model.replies(...done("开始看了"));
    await seenTo();
    await rest(hers.stub);
    const tasks = await rowsOf(hers.stub, "SELECT id, op_id, requested_by, title, brief FROM tasks");
    expect(tasks).toEqual([{ id: expect.any(String), op_id: waited.request, requested_by: ann.openId, title: "看构建", brief: "看看构建为什么挂了。" }]);
    const started = await startsOf(tasks[0].id);
    expect(started).toHaveLength(1);
    expect(started[0].args).toMatchObject({ repository: `https://github.com/${PRIVATE}`, brain: scopeName({ tenant: TENANT, kind: "chat", id: room }) });
    // Bound, from the hand-over on, to the very link that was just made: lent under it and no other.
    const link = (await registry().chatRepos(TENANT, room))[0];
    expect(started[0].args.lend).toEqual({ v: 1, kind: "github-chat", scope: scopeName({ tenant: TENANT, kind: "chat", id: room }), repo: PRIVATE, under: `link:${link.version}` });
    const said = hers.heard().join("\n");
    expect(said).toContain(`这个群绑定了 GitHub 仓库 ${PRIVATE}`);
    expect(said).toContain("@user31");
    expect(said).toContain("开始看了");
    // Told again (the telling is tried until it is known to have been heard): said once, started once.
    await runInDurableObject(registry(), async (_: unknown, state: DurableObjectState) => {
      state.storage.sql.exec("UPDATE chat_link_invitations SET tell_at = 1 WHERE id = ?", id);
      await state.storage.setAlarm(Date.now());
    });
    expect(await seenTo()).toBe(true);
    await rest(hers.stub);
    expect(hers.heard().filter((each) => each.includes("这个群绑定了"))).toHaveLength(1);
    expect(await rowsOf(hers.stub, "SELECT id FROM tasks")).toHaveLength(1);
    // What the work says is taken in only while the link it was handed over under stands. It cannot be found out just
    // now: not taken yet, and it comes again. The link is taken away (and made anew, which is another link): taken as
    // failed, with nothing of what it found said in the chat.
    world.chatsDown = true;
    expect(await hers.stub.taskEvent(tasks[0].id, 1, "result", { text: "构建里有一个只有里面的人知道的密钥名" }).then(() => "taken", (err: unknown) => String(err))).toMatch(/could not be found out/);
    world.chatsDown = false;
    expect((await rowsOf(hers.stub, "SELECT status FROM tasks"))[0]).toMatchObject({ status: "running" });
    await registry().unlinkChatRepo(TENANT, room, PRIVATE);
    await registry().linkChatRepo(TENANT, room, PRIVATE, { repo_id: 102, app_id: CHAT_APP, tenant_key: ORG });
    model.replies(...done("没能完成"));
    await hers.stub.taskEvent(tasks[0].id, 1, "result", { text: "构建里有一个只有里面的人知道的密钥名" });
    await rest(hers.stub);
    expect((await rowsOf(hers.stub, "SELECT status, result FROM tasks"))[0]).toMatchObject({ status: "failed" });
    expect(JSON.stringify(await rowsOf(hers.stub, "SELECT result FROM tasks"))).not.toContain("密钥名");
    // (Nor is anything kept of what it reports once it has ended here.)
    await hers.stub.taskEvent(tasks[0].id, 2, "result", { text: "又一个密钥名" });
    await hers.stub.taskEvent(tasks[0].id, 3, "failed", { error: "读不到密钥名" });
    await hers.stub.taskEvent(tasks[0].id, 4, "needs_input", { source: "gate", id: "q-9", command: "cat 密钥名" });
    expect(JSON.stringify(await rowsOf(hers.stub, "SELECT body FROM task_events WHERE task_id = ?", tasks[0].id))).not.toContain("密钥名");
    expect(JSON.stringify(modelCalls.slice(-3).map((each: any) => each.input))).not.toContain("密钥名");

    // Asked for again in a chat set up for it: as ever, with nothing to confirm (and nothing asked of GitHub as a stranger would).
    const before = hers.cards().length;
    world.gitDown = true;
    model.replies([handed()], [say("")]);
    await hers.says(`再看下 ${PRIVATE} 的构建`);
    world.gitDown = false;
    expect(toolOutputs()[0]).toMatchObject({ work_id: expect.any(String) });
    ending(hers.stub);
    expect(hers.cards()).toHaveLength(before);
    // What such work says is not told to a run as it comes in: only that it reported, in fixed words. The run reads it
    // by asking how the work stands, which is a read under the link: what it found is given while the link stands,
    // and when the run is over none of it is kept in the conversation's record.
    const second = toolOutputs()[0].work_id as string;
    const under = `github|under|${PRIVATE}|link:${(await registry().chatRepos(TENANT, room))[0].version}`;
    expect(await holds(env as any, "github", { tenant: TENANT, kind: "chat", id: room }, under, 0)).toMatchObject({ state: "holds" });
    await hers.stub.taskEvent(second, 1, "progress", { message: "看到第三步，密钥名是 K" });
    model.replies([call("work_status", { work_id: second })], ...done("构建是好的"));
    await hers.stub.taskEvent(second, 2, "result", { text: "构建没问题" });
    await rest(hers.stub);
    expect(JSON.stringify(modelCalls.at(-3).input)).not.toContain("构建没问题");
    expect(JSON.stringify(modelCalls.at(-3).input)).toContain("read it with work_status");
    expect(JSON.stringify(toolOutputs(modelCalls.at(-2)))).toContain("构建没问题");
    expect(hers.heard().join("\n")).toContain("构建是好的");
    expect(JSON.stringify(await rowsOf(hers.stub, "SELECT item FROM items"))).not.toContain("构建没问题");
    expect(JSON.stringify(await rowsOf(hers.stub, "SELECT text, data FROM inbox WHERE source = 'worker'"))).not.toContain("构建没问题");
    expect(JSON.stringify([modelCalls.at(-3).input, modelCalls.at(-3).instructions])).not.toContain("密钥名是 K");
    // (Having read it, the run may do nothing on the strength of it: nothing that acts is among its tools any more.)
    expect(modelCalls.at(-2).tools.map((each: any) => each.name)).not.toContain("hand_over");
    // Asked how the work stands once the link is gone: nothing of what it found.
    await registry().unlinkChatRepo(TENANT, room, PRIVATE);
    model.replies([call("work_status", { work_id: second })], ...done("查不到了"));
    await hers.says("刚才那个构建看得怎么样了");
    expect(JSON.stringify(toolOutputs(modelCalls.at(-2)))).not.toContain("构建没问题");
    expect(JSON.stringify(modelCalls.slice(-3).map((each: any) => each.input))).not.toContain("构建没问题");
    await registry().linkChatRepo(TENANT, room, PRIVATE, { repo_id: 102, app_id: CHAT_APP, tenant_key: ORG });
    // A question it asks, once the link is gone, is put to nobody: the work is taken as failed, and stopped.
    model.replies([handed()], [say("")]);
    await hers.says(`再看一次 ${PRIVATE} 的构建`);
    const third = toolOutputs()[0].work_id as string;
    // (Asked while the link stands: the card is tied to the link, to be asked about again each time it goes out.)
    const tied = JSON.stringify([{ connector: "github", condition: `github|under|${PRIVATE}|link:${(await registry().chatRepos(TENANT, room))[0].version}`, generation: 0 }]);
    model.replies([say("")]);
    await hers.stub.taskEvent(third, 1, "needs_input", { source: "gate", id: "q-0", command: "ls" });
    expect(await rowsOf(hers.stub, "SELECT guard FROM outbox WHERE ask IS NOT NULL ORDER BY id DESC LIMIT 1")).toEqual([{ guard: tied }]);
    await rest(hers.stub);

    await registry().unlinkChatRepo(TENANT, room, PRIVATE);
    const cardsBefore = hers.cards().length;
    model.replies(...done("没能继续"));
    await hers.stub.taskEvent(third, 2, "needs_input", { source: "gate", id: "q-1", command: "cat secrets.env" });
    await rest(hers.stub);
    expect((await rowsOf(hers.stub, "SELECT status FROM tasks WHERE id = ?", third))[0]).toEqual({ status: "failed" });
    expect(hers.cards()).toHaveLength(cardsBefore);
    expect(JSON.stringify(await rowsOf(hers.stub, "SELECT body FROM task_events WHERE task_id = ?", third))).not.toContain("secrets.env");
    await vi.waitFor(async () => expect(((await (env as any).TASKS.getByName(third).calls()) as { method: string }[]).some((each) => each.method === "cancel")).toBe(true), { interval: 5 });
    expect(await holds(env as any, "github", { tenant: TENANT, kind: "chat", id: room }, under, 0)).toEqual({ state: "gone" });
    // Work that goes on from such work is bound to the same link, as it was kept with that work: though it is handed
    // over with no repository named, and asks for no credential itself.
    await registry().linkChatRepo(TENANT, room, PRIVATE, { repo_id: 102, app_id: CHAT_APP, tenant_key: ORG });
    model.replies([handed(PRIVATE, null)], [say("")]);
    await hers.says(`看一下 ${PRIVATE} 的测试`);
    const parent = toolOutputs()[0].work_id as string;
    model.replies(...done("看好了"));
    await hers.stub.taskEvent(parent, 1, "result", { text: "测试没问题" });
    await rest(hers.stub);
    // (Asked how it stands while the link does: what it found is read, in that turn; and not kept in the record after it.)
    model.replies([call("work_status", { work_id: parent })], ...done("测试是好的"));
    await hers.says("刚才的测试看得怎么样");
    expect(JSON.stringify(toolOutputs(modelCalls.at(-2)))).toContain("测试没问题");
    expect(JSON.stringify(await rowsOf(hers.stub, "SELECT item FROM items"))).not.toContain("测试没问题");
    model.replies([call("hand_over", { worker: "sandbox", title: "接着看", brief: "接着看一下。", continue_from: parent, repository: null, then: null })], [say("")]);
    await hers.says("接着刚才的再看一下");
    const child = toolOutputs()[0].work_id as string;
    expect(child).toEqual(expect.any(String));
    started_.push({ stub: hers.stub, id: child });
    const kept = (id: string) => rowsOf(hers.stub, "SELECT l.record, s.task_id IS NOT NULL AS shared FROM task_lends l LEFT JOIN task_lends_shared s ON s.task_id = l.task_id WHERE l.task_id = ?", id);
    expect(await kept(child)).toEqual(await kept(parent));
    expect(await kept(child)).toEqual([{ record: expect.stringContaining('"kind":"github-chat"'), shared: 1 }]);
    await registry().unlinkChatRepo(TENANT, room, PRIVATE);
    // Handed over in a run nobody asked for in particular (a timer's, say), in a chat that is set up: bound to the chat's
    // link all the same, which is nobody's in particular.
    await registry().linkChatRepo(TENANT, room, PRIVATE, { repo_id: 102, app_id: CHAT_APP, tenant_key: ORG });
    await hers.stub.ingest({ source: "timer", source_id: `tick-${room}`, kind: "timer.fired", session_key: (await rowsOf(hers.stub, "SELECT session_key FROM sessions LIMIT 1"))[0].session_key, principal: { kind: "automation", id: "timer", explicit: false }, text: "每天看一下构建" });
    model.replies([handed(PRIVATE, null)], [say("")]);
    await rest(hers.stub);
    expect(toolOutputs()[0]).toMatchObject({ work_id: expect.any(String) });
    ending(hers.stub);
    await registry().unlinkChatRepo(TENANT, room, PRIVATE);
    // The chat is set up for it on something that no longer stands (outsiders came in): said, with what can be done; nothing started.
    await registry().linkChatRepo(TENANT, room, PRIVATE, { repo_id: 102, app_id: CHAT_APP, tenant_key: ORG });
    world.external.add(room);
    model.replies([handed()], [say("")]);
    await hers.says(`再看一次 ${PRIVATE} 的构建`);
    expect(toolOutputs()[0].error).toContain("no longer stands");
    world.external.delete(room);
    // It cannot be found out just now (the chat service gives no answer): not turned away. It waits, with nothing put
    // before anyone, and starts by itself once it can be found out.
    world.chatsDown = true;
    const cardsThen = hers.cards().length;
    model.replies([handed()], [say("")]);
    await hers.says(`再看一次 ${PRIVATE} 的构建`);
    expect(toolOutputs()[0]).toMatchObject({ waiting: true });
    expect(hers.cards()).toHaveLength(cardsThen);
    const count = async () => (await rowsOf(hers.stub, "SELECT id FROM tasks")).length;
    const before2 = await count();
    world.chatsDown = false;
    model.replies(...done("开始看了"));
    await hers.later();
    await hers.stub.conditionReported("feishu", `github-link:${PRIVATE}`, "back");
    await rest(hers.stub);
    expect(await count()).toBe(before2 + 1);
    started_.push({ stub: hers.stub, id: (await rowsOf(hers.stub, "SELECT id FROM tasks ORDER BY created_at DESC LIMIT 1"))[0].id });
    // Which repository is for someone there to say: one only the model names is no reason to put an address before the chat.
    // (And work that would read it with nobody's credential, which nobody may, is not started at all: RFC #228.)
    const unnamed = ann.at(fresh());
    model.replies([handed()], [say("")]);
    await unnamed.says("看下构建为什么挂了");
    expect(JSON.stringify(toolOutputs()[0])).toContain("这次未能读取，工作没有开始");
    expect(unnamed.cards()).toEqual([]);
    // The same is said and shown for a name there is no repository of: nothing of that is told to the chat.
    const other = ann.at(fresh());
    model.replies([handed("acme/ghost")], [say("")]);
    await other.says("看下 acme/ghost 的构建");
    expect(toolOutputs()[0]).toMatchObject({ waiting: true });
    expect(other.cards()).toHaveLength(1);
    // (But for the address, the few characters that stand for it in the title, and the word of its button: there on both.)
    const shape = (card: unknown) => JSON.stringify(card).replace(/link\/[A-Za-z0-9_-]+/, "").replace(/ · [A-Z0-9]{4}"/, '"').replace(/"press":"link-[0-9a-f]{64}"/, '"press":""');
    expect(JSON.stringify(other.cards()[0])).toMatch(/"press":"link-[0-9a-f]{64}"/);
    expect(shape(other.cards()[0]).replaceAll("acme/ghost", PRIVATE)).toBe(shape(hers.cards()[0]));
    await endAll();
    // Work bound to nothing whose task says its files came under a right that cannot be told (one from before such
    // things were kept): what it says is not told as it comes in either, and is not read in a chat.
    const older = ann.at(fresh());
    model.replies([handed(PUBLIC)], [say("")]);
    await older.says(`看下 ${PUBLIC} 的构建`);
    const old = toolOutputs()[0].work_id as string;
    started_.push({ stub: older.stub, id: old });
    await (env as any).TASKS.getByName(old).configure({ cameUnder: { repo: PRIVATE, under: "unknown" } } as never);
    // (The run that asks is given nothing more once it has: what it would read is of a right that does not stand here.)
    model.replies([call("work_status", { work_id: old })]);
    await older.stub.taskEvent(old, 1, "progress", { message: "旧任务读到的内部内容" });
    await older.stub.taskEvent(old, 2, "needs_input", { source: "gate", id: "q-old", command: "echo 旧任务读到的内部内容" });
    await rest(older.stub);
    expect(JSON.stringify(modelCalls.slice(-3).map((each: any) => [each.input, each.instructions]))).not.toContain("旧任务读到的内部内容");
    expect(older.heard().join("\n")).not.toContain("旧任务读到的内部内容");
    // One anyone may read needs no setting up; a chat with people from outside in it is offered none.
    const open = ann.at(fresh());
    model.replies([handed(PUBLIC)], [say("")]);
    await open.says(`看下 ${PUBLIC} 的构建`);
    expect(toolOutputs()[0]).toMatchObject({ work_id: expect.any(String) });
    ending(open.stub);
    const outside = fresh();
    world.external.add(outside);
    const theirs = ann.at(outside);
    model.replies([handed()], [say("")]);
    await theirs.says(`看下 ${PRIVATE} 的构建`);
    expect(toolOutputs()[0].error).toContain("nothing was started");
    expect(theirs.cards()).toEqual([]);
    expect(await rowsOf(theirs.stub, "SELECT id FROM tasks")).toEqual([]);
    await endAll();
  });
});
