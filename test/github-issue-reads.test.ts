/**
 * Immediate GitHub actions, github_undo, public and CI github_read, and waiting requests.
 */
import { useAuthorizationWait } from "./github-issue-fixtures";
import { assertConnectorParity } from "./assert-connector-parity";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { normalize, normalizeCardAction } from "../src/connectors/feishu";
import { githubComment, grantHolds, grantName, readCondition, readPaths } from "../src/connectors/github-grant";
import { githubApi, githubRead } from "../src/connectors/github-read";
import { scopeName } from "../src/events";
import { call, model, modelCalls, say } from "./helpers";
import { TENANT, CHAT_APP, ORG, APP, PUBLIC, PRIVATE, world, rowsOf, admin, registry, rest, someone, linkOn, consent, confirm, toolOutputs, opens, comments, STANDS, reported, done, begun, authorised, setupGithubWorld, useGithubInstallation } from "./github-world";

beforeEach(setupGithubWorld);

assertConnectorParity();

describe("acting on GitHub as the person who asked, at once", () => {
  const REPO = "gxcsoccer/always-on-agents";
  const TITLE = "不要让人重新输入完整的 owner/name";
  const BODY = "在同一对话里已经说过仓库名和 owner，助手仍然要求逐字发送完整路径。\n\n期望：结合前文直接沿用。";
  const proposes = (repo = REPO, title = TITLE, body = BODY) => call("github_create_issue", { repo, title, body });
  const created = () => world.writes.filter((each) => each.repo === REPO);
  /** Nothing put before anyone to confirm. */
  const noCard = () => expect(world.sent.filter((each) => each.type === "interactive" && String(each.content?.header?.title?.content ?? "").startsWith("确认在 GitHub 上"))).toEqual([]);

  beforeEach(async () => {
    world.repos.set(REPO, { id: 136, private: false, full_name: "gxcsoccer/always-on-agents", members: [] });
    await registry().linkGithubRepo(REPO, TENANT);
  });

  it("opens it at once in her name with exactly what was asked, once the owner is said in a later message, and says it with its link: nothing is put before her first", async () => {
    const ann = await (async (p) => (await authorised(p), p))(someone());
    const alone = ann.at();
    // The repository's name in one message, its owner in the next: the whole path is never typed.
    model.replies(...done("owner 是谁？"));
    await alone.says("给 always-on-agents 提个 issue：不要让人重新输入完整的 owner/name");
    model.replies([proposes()], ...done("建好了：https://github.com/gxcsoccer/always-on-agents/issues/2"));
    await alone.says("owner 是 gxcsoccer");
    expect(created()).toHaveLength(1);
    expect(world.tokens.get(created()[0].bearer)).toMatchObject({ account: ann.account });
    expect(created()[0].body.title).toBe(TITLE);
    expect(created()[0].body.body).toMatch(/\n\n<!-- always-on-agent:request:[0-9a-f]{32} -->$/);
    expect(created()[0].body.body.startsWith(`${BODY}\n\n`)).toBe(true);
    expect(toolOutputs()).toEqual([expect.objectContaining({ created: true, url: "https://github.com/gxcsoccer/always-on-agents/issues/2" })]);
    expect(alone.heard().at(-1)).toContain("https://github.com/gxcsoccer/always-on-agents/issues/2");
    noCard();
  });

  it("in a group of the organisation's own, having read one repository, comments there and opens an issue in another in one run, each said with its link", async () => {
    const ann = await (async (p) => (await authorised(p), p))(someone());
    world.repos.set(PRIVATE, { ...world.repos.get(PRIVATE)!, members: [ann.account] });
    reported(PRIVATE, 9, "本周 todo");
    const here = ann.at("oc_both_at_once");
    // Text from outside first (her own authorisation, a repository that is not public); then both acts, one a step.
    model.replies(
      [call("github_read", { repo: PRIVATE, what: "search", query: "todo" })],
      [comments(PRIVATE, 9, "本周的讨论接在这里。")],
      [proposes(REPO, "本周 todo", "讨论本周的 todo。")],
      ...done(`已在 ${PRIVATE}#9 下评论，并在 ${REPO} 新建了 issue。`),
    );
    await here.says(`给 ${PRIVATE} 和 ${REPO} 各开一个 issue 讨论本周 todo，已经有相关的就评论`);
    expect(world.commentWrites.filter((each) => each.repo === PRIVATE && each.number === 9)).toHaveLength(1);
    expect(created()).toHaveLength(1);
    const outs = modelCalls.flatMap((each) => each.input).filter((item: any) => item.type === "function_call_output").map((item: any) => JSON.parse(item.output));
    expect(outs).toContainEqual(expect.objectContaining({ posted: true, url: expect.stringContaining(`/issues/9#issuecomment-`) }));
    expect(outs).toContainEqual(expect.objectContaining({ created: true, url: expect.stringContaining("gxcsoccer/always-on-agents/issues/") }));
    noCard();
  });

  it("shows her alone, in the chat, the way to authorise, and once she has, does it; the run that carries it on answers only that call, having been told to say the rest at once", async () => {
    const ann = someone();
    reported(PUBLIC, 9, "本周 todo");
    const here = ann.at("oc_open");
    // Read first (a repository anyone may read); the issue waits on her authorising; what was found of the other is said now.
    model.replies([call("github_read", { repo: PUBLIC, what: "search", query: "todo" })], [proposes()], [call("send_message", { text: `${PUBLIC} 已经有 #9，跳过了。` })], [say("")]);
    await here.says(`给 ${PUBLIC} 和 ${REPO} 各开一个 issue，已有相关的就跳过`);
    const told = modelCalls.flatMap((each) => each.input).filter((item: any) => item.type === "function_call_output").map((item: any) => String(JSON.parse(item.output).note ?? ""));
    expect(told.find((each) => each.includes("ends only this request"))).toContain("say it now, with send_message");
    expect(JSON.stringify(world.sent)).toContain("已经有 #9，跳过了");
    // The link to authorise by is hers alone, shown to her in the chat; nothing to her elsewhere, and nothing about it said in the chat.
    expect(ann.onlyIn("oc_open")).toHaveLength(1);
    expect(ann.directly("interactive")).toEqual([]);
    const replies = world.sent.filter((each) => each.type === "text" && String(each.to).startsWith(`reply:om_oc_open_${ann.openId}_`)).map((each) => each.content.text);
    expect(replies.filter((each) => /\([2-9A-Z]{4}\)$/.test(each))).toHaveLength(0);
    expect(created()).toEqual([]);
    // She authorises: it is done, once, and said in the chat.
    model.replies(...done("建好了：https://github.com/gxcsoccer/always-on-agents/issues/2"));
    expect((await consent(linkOn(ann.onlyIn("oc_open")[0]), ann.account)).status).toBe(200);
    await here.settle();
    expect(created()).toHaveLength(1);
    const input = modelCalls.at(-1).input;
    const opening = input.find((item: any) => item.role === "user" && String(item.content).includes("can now be carried on"));
    expect(String(opening.content)).toContain("github_create_issue");
    expect(String(opening.content)).toContain("answer none of the rest here");
    expect(input.filter((item: any) => item.type === "function_call_output").map((item: any) => JSON.parse(item.output))).toContainEqual(expect.objectContaining({ created: true }));
    expect(JSON.stringify(input)).not.toContain("已经有 #9");
    noCard();
  });

  it("opens both of two issues asked for one step after the other, as the real model calls them", async () => {
    const ann = await (async (p) => (await authorised(p), p))(someone());
    const here = ann.at("oc_one_then_the_other");
    const before = world.issues.length;
    model.replies([proposes(REPO, "先一个", "一")], [proposes(PUBLIC, "再一个", "二")], ...done("都建好了"));
    await here.says(`给 ${REPO} 和 ${PUBLIC} 各开一个 issue`);
    expect(world.issues.slice(before).map((each) => each.title).sort()).toEqual(["先一个", "再一个"]);
  });

  it("is one issue for exactly the same asked for twice in one run, and says the second time that it was done once", async () => {
    const ann = await (async (p) => (await authorised(p), p))(someone());
    const here = ann.at("oc_twice_in_a_run");
    model.replies([proposes(REPO, "同一个", "一")], [proposes(REPO, "同一个", "一")], ...done("建好了"));
    await here.says(`给 ${REPO} 开一个 issue`);
    expect(created().map((each) => each.body.title)).toEqual(["同一个"]);
    const outs = modelCalls.flatMap((each) => each.input).filter((item: any) => item.type === "function_call_output").map((item: any) => JSON.parse(item.output)).filter((each: any) => each.created);
    expect(outs.at(-1).note).toContain("already asked for and done once");
    // In another run, the same asked again is another issue: she asked again.
    model.replies([proposes(REPO, "同一个", "一")], ...done("又建了一个"));
    await here.says(`再给 ${REPO} 开一个一样的`);
    expect(created()).toHaveLength(2);
  });

  it("does nothing in her name in a chat she has left, nor where it cannot be told whether she is still there", async () => {
    const ann = await (async (p) => (await authorised(p), p))(someone());
    const here = ann.at("oc_left");
    world.gone.add(`oc_left:${ann.openId}`);
    model.replies([proposes()], ...done("没建成"));
    await here.says("给 gxcsoccer 的 always-on-agents 提个 issue：不要让人重新输入完整的 owner/name");
    expect(toolOutputs()[0].error).toContain("no longer in this chat");
    const there = ann.at("oc_unknown");
    world.membersDown = true;
    model.replies([proposes()], ...done("稍后再试"));
    await there.says("给 gxcsoccer 的 always-on-agents 提个 issue：不要让人重新输入完整的 owner/name");
    world.membersDown = false;
    expect(toolOutputs()[0].error).toContain("could not be found out just now whether the person is still in this chat");
    expect(created()).toEqual([]);
  });

  it("asks GitHub again as it sends: not where the name has come to mean another repository, she can no longer see it, or it was made public since it was asked for", async () => {
    const ann = await (async (p) => (await authorised(p), p))(someone());
    const grant = await ann.grant();
    await grant.begin(ann.who, "call-moved", { repo: REPO, repo_id: 136, private: false, title: "改名了", body: "" }, "b");
    world.repos.set(REPO, { ...world.repos.get(REPO)!, id: 9_136 });
    expect(await grant.post("call-moved", STANDS)).toMatchObject({ stage: "failed", why: "moved" });
    world.repos.set(PRIVATE, { ...world.repos.get(PRIVATE)!, members: [ann.account] });
    await grant.begin(ann.who, "call-unseen", { repo: PRIVATE, repo_id: 102, private: true, title: "看不到了", body: "" }, "b");
    world.strangers.add(ann.account);
    expect(await grant.post("call-unseen", STANDS)).toMatchObject({ stage: "failed", why: "no_access" });
    world.strangers.delete(ann.account);
    world.repos.set(REPO, { id: 136, private: true, full_name: "gxcsoccer/always-on-agents", members: [ann.account] });
    await grant.begin(ann.who, "call-public", { repo: REPO, repo_id: 136, private: true, title: "公开了", body: "" }, "b");
    world.repos.set(REPO, { ...world.repos.get(REPO)!, private: false });
    expect(await grant.post("call-public", STANDS)).toMatchObject({ stage: "failed", why: "audience" });
    expect(world.writes.filter((each) => ["改名了", "看不到了", "公开了"].includes(each.body.title))).toEqual([]);
  });

  it("withdraws what waits on her authorising when she asks for another thing in its place, also where the other cannot be done", async () => {
    const ann = someone();
    const alone = ann.at();
    // First use: it waits on her authorising.
    model.replies([proposes()], [say("")]);
    await alone.says("给 gxcsoccer 的 always-on-agents 提个 issue：不要让人重新输入完整的 owner/name");
    const request = toolOutputs()[0].request;
    expect(request).toEqual(expect.any(String));
    // She changes her mind: another repository, and not that one. The other is not one the organisation has connected.
    model.replies([call("github_create_issue", { repo: "nobody/unlinked", title: TITLE, body: BODY, replaces: request })], ...done("那个仓库没接入，原来的也不提了"));
    await alone.says("算了，改到 nobody/unlinked 提，原来那个仓库不要提了");
    expect(toolOutputs()[0].error).toContain("not one this organisation has connected");
    // She finishes authorising: nothing is created in the first repository.
    expect((await consent(linkOn(alone.cards().at(-1)), ann.account)).status).toBe(200);
    await alone.settle();
    expect(created()).toEqual([]);
    expect(world.writes).toEqual([]);
  });

  it("withdraws what waits on her authorising when, having read something first, she has another thing done in its place", async () => {
    const ann = someone();
    const alone = ann.at();
    reported(PUBLIC, 3, "别的仓库里的");
    model.replies([proposes()], [say("")]);
    await alone.says("给 gxcsoccer 的 always-on-agents 提个 issue：不要让人重新输入完整的 owner/name");
    const request = toolOutputs()[0].request;
    // Text from outside is read first in this run; then the other in its place, naming the one that waits.
    model.replies(
      [call("github_read", { repo: PUBLIC, what: "search", query: "别的" })],
      [call("github_create_issue", { repo: "nobody/unlinked", title: TITLE, body: BODY, replaces: request })],
      ...done("那个仓库没接入，原来的也不提了"),
    );
    await alone.says("原来那个仓库不要提了，改到 nobody/unlinked，先看看 acme/site 里有没有类似的");
    const outs = modelCalls.at(-1).input.filter((item: any) => item.type === "function_call_output").map((item: any) => JSON.parse(item.output));
    expect(JSON.stringify(outs)).toContain("not one this organisation has connected");
    expect((await rowsOf(alone.stub, "SELECT status FROM continuations WHERE id = ?", request))[0].status).toBe("cancelled");
    expect((await consent(linkOn(alone.cards().at(-1)), ann.account)).status).toBe(200);
    await alone.settle();
    expect(world.writes).toEqual([]);
  });

  it("is one issue for the same one asked for again once she has authorised and before what waited is carried on: that one sends it", async () => {
    const ann = someone();
    const alone = ann.at();
    model.replies([proposes()], [say("")]);
    await alone.says("给 gxcsoccer 的 always-on-agents 提个 issue：不要让人重新输入完整的 owner/name");
    // She authorises; before the request that waited is carried on, she says the same again.
    expect((await consent(linkOn(alone.cards().at(-1)), ann.account)).status).toBe(200);
    model.replies([proposes()], ...done("在办了"), ...done("建好了"));
    await alone.says("还是刚才那一条，只要一条");
    await alone.settle();
    expect(created().map((each) => each.body.title)).toEqual([TITLE]);
  });

  it("replays, the same call, a replacement made after a read that was cut short before its answer was kept: done once, said as done", async () => {
    const ann = someone();
    const alone = ann.at();
    reported(PUBLIC, 3, "别的仓库里的");
    model.replies([proposes()], [say("")]);
    await alone.says("给 gxcsoccer 的 always-on-agents 提个 issue：不要让人重新输入完整的 owner/name");
    const request = toolOutputs()[0].request;
    expect((await consent(linkOn(alone.cards().at(-1)), ann.account)).status).toBe(200);
    // (Authorised, but what waited is not carried on yet: in its place, the other, after a read, under one call.)
    const replacing = () => model.replies([call("github_read", { repo: PUBLIC, what: "search", query: "别的" })], [call("github_create_issue", { repo: PUBLIC, title: "换成这个", body: "正文", replaces: request }, "call_replacing")], ...done("换好了"));
    replacing();
    await alone.says(`原来那个不要了，改在 ${PUBLIC} 提：换成这个，先看看那边有没有类似的`);
    expect((await rowsOf(alone.stub, "SELECT status FROM continuations WHERE id = ?", request))[0].status).toBe("cancelled");
    // The same call again (its answer was not kept): not refused, and not done twice.
    replacing();
    await alone.says(`原来那个不要了，改在 ${PUBLIC} 提：换成这个，先看看那边有没有类似的`);
    const outs = modelCalls.at(-1).input.filter((item: any) => item.type === "function_call_output").map((item: any) => JSON.parse(item.output));
    expect(JSON.stringify(outs)).not.toContain("does not single out");
    expect(outs).toContainEqual(expect.objectContaining({ created: true }));
    await alone.settle();
    expect(world.writes.map((each) => each.body.title)).toEqual(["换成这个"]);
  });

  it("does not, having read something first, end one of two that wait in another's place where her words do not say which", async () => {
    const ann = someone();
    const alone = ann.at();
    reported(PUBLIC, 3, "别的仓库里的");
    model.replies([proposes()], [say("")]);
    await alone.says("给 gxcsoccer 的 always-on-agents 提个 issue：不要让人重新输入完整的 owner/name");
    const first = toolOutputs()[0].request;
    model.replies([proposes(PUBLIC, "第二个", "也要")], [say("")]);
    await alone.says(`另外在 ${PUBLIC} 也提一个：第二个`);
    model.replies([call("github_read", { repo: PUBLIC, what: "search", query: "别的" })], [call("github_create_issue", { repo: "nobody/unlinked", title: TITLE, body: BODY, replaces: first })], ...done("没办成"));
    await alone.says("改到 nobody/unlinked，先看看 acme/site 里有没有类似的");
    const outs = modelCalls.at(-1).input.filter((item: any) => item.type === "function_call_output").map((item: any) => JSON.parse(item.output));
    expect(JSON.stringify(outs)).toContain("does not single out that request");
    expect((await rowsOf(alone.stub, "SELECT status FROM continuations WHERE id = ?", first))[0].status).toBe("waiting");
  });

  it("does each of two things she asks for one after the other while the first waits on her authorising", async () => {
    const ann = someone();
    const alone = ann.at();
    model.replies([proposes()], [say("")]);
    await alone.says("给 gxcsoccer 的 always-on-agents 提个 issue：不要让人重新输入完整的 owner/name");
    model.replies([proposes(PUBLIC, "另一个仓库的", "也要")], [say("")]);
    await alone.says(`另外在 ${PUBLIC} 也提一个：另一个仓库的`);
    model.replies(...done("都建好了"), ...done("都建好了"));
    expect((await consent(linkOn(alone.cards().at(-1)), ann.account)).status).toBe(200);
    await alone.settle();
    expect(world.writes.map((each) => each.body.title).sort()).toEqual(["另一个仓库的", TITLE].sort());
  });

  it("asks anew for one she called off while it waited and then asked for again, the same", async () => {
    const ann = someone();
    const alone = ann.at();
    model.replies([proposes()], [say("")]);
    await alone.says("给 gxcsoccer 的 always-on-agents 提个 issue：不要让人重新输入完整的 owner/name");
    const request = toolOutputs()[0].request;
    model.replies([call("cancel_request", { request_id: request })], ...done("好，不提了"));
    await alone.says("算了，不提了");
    expect((await rowsOf(alone.stub, "SELECT status FROM continuations WHERE id = ?", request))[0].status).toBe("cancelled");
    // The same again: a request of its own that waits, and done once she authorises.
    model.replies([proposes()], [say("")]);
    await alone.says("还是提吧，就刚才那条");
    expect(toolOutputs()[0]).toMatchObject({ waiting: true });
    model.replies(...done("建好了"));
    expect((await consent(linkOn(alone.cards().at(-1)), ann.account)).status).toBe(200);
    await alone.settle();
    expect(created().map((each) => each.body.title)).toEqual([TITLE]);
  });

  it("is one issue for the same one asked for again while it waits on her authorising; another one, or the same once the first is done, is its own", async () => {
    const ann = someone();
    const alone = ann.at();
    model.replies([proposes()], [say("")]);
    await alone.says("给 gxcsoccer 的 always-on-agents 提个 issue：不要让人重新输入完整的 owner/name");
    // Said again, in another turn, exactly the same: it is the one that waits.
    model.replies([proposes()], ...done("还是那一条，授权后就建"));
    await alone.says("还是刚才那一条，只要一条");
    expect(toolOutputs()[0]).not.toHaveProperty("waiting");
    model.replies(...done("建好了"));
    expect((await consent(linkOn(alone.cards().at(-1)), ann.account)).status).toBe(200);
    await alone.settle();
    expect(created().map((each) => each.body.title)).toEqual([TITLE]);
    // Once it is done, the same asked for again is another issue; and another one asked for meanwhile is its own.
    model.replies([proposes()], ...done("又建了一条"));
    await alone.says("再建一条一样的");
    model.replies([proposes(REPO, "另一条", "别的事")], ...done("建好了"));
    await alone.says("再提一条：另一条");
    expect(created().map((each) => each.body.title)).toEqual([TITLE, TITLE, "另一条"]);
  });

  it("says of one done before, where it cannot be shown here now, only that it was done: never its title or link", async () => {
    const ann = await (async (p) => (await authorised(p), p))(someone());
    world.repos.set(PRIVATE, { ...world.repos.get(PRIVATE)!, members: [ann.account] });
    reported(PRIVATE, 9, "只有里面的人知道的标题");
    const here = ann.at("oc_disclose");
    // Commented once, in the group.
    model.replies([comments(PRIVATE, 9, "接在这里。")], ...done("评论了"));
    await here.says(`在 ${PRIVATE}#9 下评论：接在这里。`);
    expect(world.commentWrites).toHaveLength(1);
    // The same call is made again (a request carried on, say) after she has left the chat: it is not posted again, and
    // nothing of the private issue is said.
    const grant = await ann.grant();
    const [key] = [...(await runInDurableObject(grant, async (_i: unknown, state: DurableObjectState) => [...(await state.storage.list<any>({ prefix: "op:" })).entries()].filter(([, op]) => op.kind === "comment").map(([k]) => k)))];
    world.gone.add(`oc_disclose:${ann.openId}`);
    const again = await githubComment.run({ env, scope: { tenant: TENANT, kind: "chat", id: "oc_disclose" }, person: ann.openId, origin: { app_id: CHAT_APP, tenant_key: ORG }, said: [], recent: [], callId: key.slice("op:".length) } as any, { repo: PRIVATE, number: 9, body: "接在这里。" });
    expect(JSON.stringify(again)).not.toContain("只有里面的人知道的标题");
    expect(JSON.stringify(again)).not.toContain("issuecomment");
    expect(again).toMatchObject({ done: true });
    expect(world.commentWrites).toHaveLength(1);
  });

  it("says of one made again under the same call only that it was done, once she can no longer see the repository", async () => {
    const ann = await (async (p) => (await authorised(p), p))(someone());
    world.repos.set(PRIVATE, { ...world.repos.get(PRIVATE)!, members: [ann.account] });
    const grant = await ann.grant();
    const alone = ann.at();
    await begun(grant, ann.who, "call_hidden_1", { repo: PRIVATE, repo_id: 102, private: true, title: "私有的标题", body: "" });
    model.replies([call("github_create_issue", { repo: PRIVATE, title: "私有的标题", body: "" }, "call_hidden_1")], ...done("好"));
    await alone.says(`在 ${PRIVATE} 提个 issue：私有的标题`);
    expect(toolOutputs()[0]).toMatchObject({ created: true });
    // The same call again, once she can no longer see it (the organisation still can).
    world.strangers.add(ann.account);
    model.replies([call("github_create_issue", { repo: PRIVATE, title: "私有的标题", body: "" }, "call_hidden_1")], ...done("好"));
    await alone.says(`在 ${PRIVATE} 提个 issue：私有的标题`);
    expect(toolOutputs()[0]).toMatchObject({ done: true });
    expect(JSON.stringify(toolOutputs()[0])).not.toContain("acme/core/issues/");
    expect(world.writes.filter((each) => each.body.title === "私有的标题")).toHaveLength(1);
  });

  it("checks her authorisation again before saying of the same one asked twice in a run what it is", async () => {
    const ann = await (async (p) => (await authorised(p), p))(someone());
    world.repos.set(PRIVATE, { ...world.repos.get(PRIVATE)!, members: [ann.account] });
    const here = ann.at("oc_twice_hidden");
    // The second call of the same, in the same run, comes after she can no longer see the repository.
    world.duringWrite = () => void world.strangers.add(ann.account);
    model.replies([proposes(PRIVATE, "私有的", "一")], [proposes(PRIVATE, "私有的", "一")], ...done("建好了"));
    await here.says(`给 ${PRIVATE} 开一个 issue`);
    world.duringWrite = undefined;
    const outs = modelCalls.at(-1).input.filter((item: any) => item.type === "function_call_output").map((item: any) => JSON.parse(item.output)).filter((each: any) => JSON.stringify(each) !== '{"ok":true}');
    expect(outs.filter((each: any) => each.created)).toHaveLength(1);
    expect(outs.at(-1)).toMatchObject({ done: true });
    expect(JSON.stringify(outs.at(-1))).not.toContain("acme/core/issues/");
    expect(world.writes.filter((each) => each.body.title === "私有的")).toHaveLength(1);
  });

  it("ends an operation kept from before (asked, with no confirmation and no mark of this way of doing it), and sends one approved then only as the account it was approved as", async () => {
    const ann = await (async (p) => (await authorised(p), p))(someone());
    const grant = await ann.grant();
    const legacy = async (call: string, title: string, confirm?: Record<string, unknown>) => {
      await grant.begin(ann.who, call, { repo: REPO, repo_id: 136, private: false, title, body: "" }, "b");
      await runInDurableObject(grant, async (_i: unknown, state: DurableObjectState) => {
        const { v: _v, ...op } = await state.storage.get<any>(`op:${call}`);
        await state.storage.put(`op:${call}`, { ...op, ...(confirm ? { confirm } : {}) });
      });
    };
    await legacy("call-old", "以前的");
    expect(await grant.post("call-old", STANDS)).toMatchObject({ stage: "failed", why: "withdrawn" });
    await legacy("call-carded", "卡片还在", { state: "shown" });
    expect(await grant.post("call-carded", STANDS)).toMatchObject({ stage: "failed", why: "withdrawn" });
    await legacy("call-other-account", "换号", { state: "approved", account: 424242 });
    expect(await grant.post("call-other-account", STANDS)).toMatchObject({ stage: "failed", why: "changed" });
    await legacy("call-approved", "批准过", { state: "approved", account: ann.account });
    expect(await grant.post("call-approved", STANDS)).toMatchObject({ stage: "posted" });
    expect(created().map((each) => each.body.title)).toEqual(["批准过"]);
  });

});

describe("taking back what was done on GitHub as the person who asked (github_undo)", () => {
  const undo = (url: string) => call("github_undo", { url });
  const theOne = () => toolOutputs()[0];

  it("closes an issue it opened for her, as not planned, when she asks; and says what cannot be taken back", async () => {
    const ann = await (async (p) => (await authorised(p), p))(someone());
    const here = ann.at("oc_undo_issue");
    model.replies([opens(PUBLIC, "要撤回的", "正文")], ...done("建好了"));
    await here.says(`在 ${PUBLIC} 提个 issue：要撤回的`);
    const made = world.issues.find((each) => each.title === "要撤回的")!;
    // What was said of it tells the model it can be taken back.
    expect(String(modelCalls.at(-1).input.filter((item: any) => item.type === "function_call_output").map((item: any) => JSON.parse(item.output)).find((each: any) => each.created)?.note)).toContain("github_undo");
    model.replies([undo(made.html_url)], ...done("关掉了"));
    await here.says("撤回刚才那个 issue");
    expect(theOne()).toMatchObject({ undone: true, url: made.html_url });
    expect(theOne().note).toContain("cannot be taken back");
    expect(made).toMatchObject({ state: "closed", state_reason: "not_planned" });
    // Twice is once: said so, and nothing more is asked of GitHub.
    model.replies([undo(made.html_url)], ...done("已经关了"));
    await here.says("再撤回一次");
    expect(theOne()).toMatchObject({ undone: true, already: true });
  });

  it("deletes a comment it posted for her when she asks, once", async () => {
    const ann = await (async (p) => (await authorised(p), p))(someone());
    const alone = ann.at();
    reported(PUBLIC, 7, "提醒的时区不对");
    model.replies([comments(PUBLIC, 7, "要删掉的评论")], ...done("评论了"));
    await alone.says(`在 ${PUBLIC}#7 评论：要删掉的评论`);
    const made = world.comments.at(-1)!;
    model.replies([undo(made.html_url)], ...done("删掉了"));
    await alone.says("删掉刚才那条评论");
    expect(theOne()).toMatchObject({ undone: true });
    expect(world.deleted.has(made.id)).toBe(true);
    model.replies([undo(made.html_url)], ...done("已经删了"));
    await alone.says("再删一次");
    expect(theOne()).toMatchObject({ undone: true, already: true });
  });

  it("takes back nothing for someone else, nor anything this did not make for her", async () => {
    const ann = await (async (p) => (await authorised(p), p))(someone());
    const bob = await (async (p) => (await authorised(p), p))(someone());
    model.replies([opens(PUBLIC, "安的", "正文")], ...done("建好了"));
    await ann.at("oc_undo_other").says(`在 ${PUBLIC} 提个 issue：安的`);
    const made = world.issues.find((each) => each.title === "安的")!;
    // Bob, in the same chat, asks to take hers back.
    model.replies([undo(made.html_url)], ...done("不行"));
    await bob.at("oc_undo_other").says("把安刚才那个 issue 关掉");
    expect(theOne().error).toContain("not one made for this person");
    // One she wrote herself on GitHub, not through this.
    reported(PUBLIC, 70, "她自己建的");
    model.replies([undo(`https://github.com/Acme/site/issues/70`)], ...done("不行"));
    await ann.at("oc_undo_other").says("把 #70 关掉");
    expect(theOne().error).toContain("not one made for this person");
    expect(made.state).toBeUndefined();
  });

  it("says nothing was taken back where GitHub only failed to find it: taken back once it can be, and only once seen so", async () => {
    const ann = await (async (p) => (await authorised(p), p))(someone());
    const alone = ann.at();
    reported(PUBLIC, 7, "提醒的时区不对");
    model.replies([opens(PUBLIC, "暂时找不到的", "正文")], ...done("建好了"));
    await alone.says(`在 ${PUBLIC} 提个 issue：暂时找不到的`);
    const issue = world.issues.find((each) => each.title === "暂时找不到的")!;
    model.replies([comments(PUBLIC, 7, "暂时找不到的评论")], ...done("评论了"));
    await alone.says(`在 ${PUBLIC}#7 评论：暂时找不到的评论`);
    const comment = world.comments.at(-1)!;
    world.hidden.add(`${PUBLIC}#${issue.number}`);
    world.hidden.add(String(comment.id));
    for (const url of [issue.html_url, comment.html_url]) {
      model.replies([undo(url)], ...done("没确认"));
      await alone.says("撤回");
      expect(theOne().error).toContain("could not be confirmed");
    }
    // Found again: taken back now, and said so.
    world.hidden.clear();
    model.replies([undo(issue.html_url)], ...done("关了"));
    await alone.says("再撤回一次");
    expect(theOne()).toMatchObject({ undone: true });
    expect(theOne().already).toBeUndefined();
    expect(issue.state).toBe("closed");
    model.replies([undo(comment.html_url)], ...done("删了"));
    await alone.says("评论也撤回");
    expect(theOne()).toMatchObject({ undone: true });
    expect(world.deleted.has(comment.id)).toBe(true);
  });

  it("takes back only from where it was made: not from another topic of the same chat, nor another chat; from her own chat with the agent, yes", async () => {
    const ann = await (async (p) => (await authorised(p), p))(someone());
    model.replies([opens(PUBLIC, "话题里的", "正文")], ...done("建好了"));
    await ann.at("oc_undo_topics").says(`在 ${PUBLIC} 提个 issue：话题里的`);
    const made = world.issues.find((each) => each.title === "话题里的")!;
    // In the same chat but another conversation of it (a topic is one of its own): not from there.
    const brain = scopeName({ tenant: TENANT, kind: "chat", id: "oc_undo_topics" });
    expect(await (await ann.grant()).undo(made.html_url, brain, "another-topic", false, "call_another_topic", STANDS)).toMatchObject({ state: "none" });
    // Another chat: not from there.
    model.replies([undo(made.html_url)], ...done("不行"));
    await ann.at("oc_undo_elsewhere").says("撤回那个 issue");
    expect(theOne().error).toContain("not one made for this person");
    expect(made.state).toBeUndefined();
    // Her own chat with the agent: yes.
    model.replies([undo(made.html_url)], ...done("关了"));
    await ann.at().says("撤回那个 issue");
    expect(theOne()).toMatchObject({ undone: true });
  });

  it("does not take back once her authorisation is taken away while it is being done, and says nothing of it once she can no longer see it, also where it was taken back before", async () => {
    const ann = await (async (p) => (await authorised(p), p))(someone());
    world.repos.set(PRIVATE, { ...world.repos.get(PRIVATE)!, members: [ann.account] });
    const alone = ann.at();
    model.replies([opens(PRIVATE, "授权中途放弃", "正文")], ...done("建好了"));
    await alone.says(`在 ${PRIVATE} 提个 issue：授权中途放弃`);
    const made = world.issues.find((each) => each.title === "授权中途放弃")!;
    // She takes it away on GitHub after the repository was looked at, before the issue is closed.
    world.duringRepo = () => {
      world.duringRepo = undefined;
      for (const [token, each] of world.tokens) if (each.account === ann.account) world.tokens.set(token, { ...each, good: false });
    };
    model.replies([undo(made.html_url)], ...done("没撤回"));
    await alone.says("撤回刚才那个 issue");
    expect(theOne().error).toContain("authorisation it was made under");
    expect(made.state).toBeUndefined();
    // Another, taken back; then she can no longer see the repository: asked again, nothing of it is said.
    const again = await (async (p) => (await authorised(p, PRIVATE), p))(ann);
    void again;
    model.replies([opens(PRIVATE, "撤回过的", "正文")], ...done("建好了"));
    await alone.says(`在 ${PRIVATE} 提个 issue：撤回过的`);
    const undone = world.issues.find((each) => each.title === "撤回过的")!;
    model.replies([undo(undone.html_url)], ...done("关了"));
    await alone.says("撤回刚才那个 issue");
    expect(theOne()).toMatchObject({ undone: true });
    world.strangers.add(ann.account);
    model.replies([undo(undone.html_url)], ...done("不行"));
    await alone.says("再撤回一次");
    expect(theOne().error).toContain("cannot see that repository");
    expect(JSON.stringify(theOne())).not.toContain("acme/core/issues");
  });

  it("does not take back what was made under an earlier giving of her authorisation, also as the same account, nor say it was taken back before", async () => {
    const ann = await (async (p) => (await authorised(p), p))(someone());
    const alone = ann.at();
    model.replies([opens(PUBLIC, "上次授权建的", "正文")], ...done("建好了"));
    await alone.says(`在 ${PUBLIC} 提个 issue：上次授权建的`);
    const made = world.issues.find((each) => each.title === "上次授权建的")!;
    model.replies([opens(PUBLIC, "撤回过的那个", "正文")], ...done("建好了"));
    await alone.says(`在 ${PUBLIC} 提个 issue：撤回过的那个`);
    const undone = world.issues.find((each) => each.title === "撤回过的那个")!;
    model.replies([undo(undone.html_url)], ...done("关了"));
    await alone.says("撤回刚才那个 issue");
    expect(theOne()).toMatchObject({ undone: true });
    // She gives it anew, as the same account: another giving (its mark is another), the same count of givings.
    await runInDurableObject(await ann.grant(), async (_i: unknown, state: DurableObjectState) => {
      const kept = (await state.storage.get<any>("grant"))!;
      await state.storage.put("grant", { ...kept, grant: { ...kept.grant, mark: "another-giving-mark" } });
    });
    for (const url of [made.html_url, undone.html_url]) {
      model.replies([undo(url)], ...done("不行"));
      await alone.says("撤回那个 issue");
      expect(theOne().error).toContain("authorisation it was made under");
    }
    expect(made.state).toBeUndefined();
  });

  it("says the authorisation changed, and changes nothing, where GitHub no longer takes it as the issue is closed or the comment deleted", async () => {
    const ann = await (async (p) => (await authorised(p), p))(someone());
    const alone = ann.at();
    reported(PUBLIC, 7, "提醒的时区不对");
    model.replies([opens(PUBLIC, "关闭时被拒", "正文")], ...done("建好了"));
    await alone.says(`在 ${PUBLIC} 提个 issue：关闭时被拒`);
    const issue = world.issues.find((each) => each.title === "关闭时被拒")!;
    model.replies([comments(PUBLIC, 7, "删除时被拒")], ...done("评论了"));
    await alone.says(`在 ${PUBLIC}#7 评论：删除时被拒`);
    const comment = world.comments.at(-1)!;
    world.refuseWrite = true;
    for (const url of [issue.html_url, comment.html_url]) {
      model.replies([undo(url)], ...done("不行"));
      await alone.says("撤回");
      expect(theOne().error).toContain("authorisation it was made under");
    }
    expect(issue.state).toBeUndefined();
    expect(world.deleted.has(comment.id)).toBe(false);
  });

  it("makes what is asked for after she has authorised as another account as that account, and does not take back what was made as the earlier one", async () => {
    const ann = await (async (p) => (await authorised(p), p))(someone());
    const alone = ann.at();
    model.replies([opens(PUBLIC, "旧号建的", "正文")], ...done("建好了"));
    await alone.says(`在 ${PUBLIC} 提个 issue：旧号建的`);
    const old = world.issues.find((each) => each.title === "旧号建的")!;
    // She gives up her authorisation, and gives it anew as another account.
    model.replies([call("github_disconnect", {})], ...done("取消了"));
    await alone.says("取消我的 GitHub 授权");
    const other = 90_000 + ann.account;
    model.replies([opens(PUBLIC, "新号建的", "正文")], [say("")]);
    await alone.says(`在 ${PUBLIC} 提个 issue：新号建的`);
    model.replies(...done("建好了"));
    expect((await consent(linkOn(alone.cards().at(-1)), other)).status).toBe(200);
    await alone.settle();
    const fresh = world.issues.find((each) => each.title === "新号建的")!;
    expect(fresh.user.id).toBe(other);
    model.replies([undo(old.html_url)], ...done("不行"));
    await alone.says("撤回旧号建的那个 issue");
    expect(theOne().error).toContain("authorisation it was made under");
    expect(old.state).toBeUndefined();
  });

  it("takes back nothing once she has left the chat, can no longer see the repository, or has authorised as another account", async () => {
    const ann = await (async (p) => (await authorised(p), p))(someone());
    world.repos.set(PRIVATE, { ...world.repos.get(PRIVATE)!, members: [ann.account] });
    const asks = async (chat: string, title: string) => {
      model.replies([opens(PRIVATE, title, "正文")], ...done("建好了"));
      await ann.at(chat).says(`在 ${PRIVATE} 提个 issue：${title}`);
      return world.issues.find((each) => each.title === title)!;
    };
    const left = await asks("oc_undo_left", "离开之后");
    world.gone.add(`oc_undo_left:${ann.openId}`);
    model.replies([undo(left.html_url)], ...done("不行"));
    await ann.at("oc_undo_left").says("撤回刚才那个 issue");
    expect(theOne().error).toContain("no longer in this chat");
    const unseen = await asks("oc_undo_unseen", "看不到之后");
    world.strangers.add(ann.account);
    model.replies([undo(unseen.html_url)], ...done("不行"));
    await ann.at("oc_undo_unseen").says("撤回刚才那个 issue");
    expect(theOne().error).toContain("cannot see that repository");
    world.strangers.delete(ann.account);
    // Authorised anew (given up, then given as another account): what was made under the earlier one is not taken back.
    const before = await asks("oc_undo_reauth", "换号之前");
    await (await ann.grant()).drop();
    model.replies([undo(before.html_url)], [say("")]);
    await ann.at("oc_undo_reauth").says("撤回刚才那个 issue");
    expect(theOne().error).toContain("authorisation it was made under");
    expect([left, unseen, before].map((each) => each.state)).toEqual([undefined, undefined, undefined]);
  });
});

describe("public GitHub reads in a DM or group", () => {
  useGithubInstallation("77");
  const outside = "outside/demo";
  beforeEach(() => {
    world.repos.set(outside, { id: 307, full_name: outside, private: false, members: [] });
    world.files.set(`${outside}:README.md`, "# public");
  });
  function dm(person: ReturnType<typeof someone>) {
    return { env, scope: { tenant: TENANT, kind: "user" as const, id: person.openId }, origin: { app_id: CHAT_APP, tenant_key: ORG }, person: person.openId,
      said: [{ text: outside, data: {} }], callId: "public-read", recent: [], identified: vi.fn(), outcome: vi.fn(), unsteered: vi.fn(async () => true) };
  }
  function observe(handler?: (url: URL, token: string) => Response | undefined) {
    const existing = globalThis.fetch;
    const seen: { path: string; token: string; body?: string }[] = [];
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.host === "api.github.com") {
        const token = new Headers(init?.headers).get("authorization")?.replace(/^Bearer /, "") ?? "";
        seen.push({ path: url.pathname, token, body: typeof init?.body === "string" ? init.body : undefined });
        const response = handler?.(url, token);
        if (response) return Promise.resolve(response);
      }
      return existing(input, init);
    });
    return seen;
  }
  const file = { repo: outside, what: "file", path: "README.md" };

  it.each(["DM", "bound group", "unbound internal group", "public-only group"] as const)("sends the audience's credential on every public issue read: %s", async audience => {
    const ann = someone();
    await authorised(ann);
    const chat = "oc_reader_" + ann.openId;
    if (audience === "bound group") await registry().linkChatRepo(TENANT, chat, PUBLIC, { repo_id: 101, installation: "77", app_id: CHAT_APP, tenant_key: ORG });
    if (audience === "public-only group") world.external.add(chat);
    const ctx = dm(ann);
    const scope = audience === "DM" ? ctx.scope : { tenant: TENANT, kind: "chat", id: chat };
    reported(PUBLIC, 256, "public issue");
    const seen = observe();
    const result = await githubRead.run({ ...ctx, scope } as any, { repo: PUBLIC, what: "issue", number: 256 });
    expect(result).toMatchObject({ title: "public issue" });
    const reads = seen.filter(r => r.path === `/repos/${PUBLIC}/issues/256` || r.path === `/repos/${PUBLIC}/issues/256/comments`);
    expect(new Set(reads.map(r => r.path))).toEqual(new Set([`/repos/${PUBLIC}/issues/256`, `/repos/${PUBLIC}/issues/256/comments`]));
    for (const { token } of reads) {
      if (audience === "unbound internal group") expect(world.tokens.get(token)).toMatchObject({ account: ann.account, good: true });
      else expect(token).toBe(audience === "public-only group" ? "" : "ghs_77");
    }
  });

  it("reads an installed public issue and PR with the repository's metadata-only token", async () => {
    const ctx = dm(someone());
    reported(PUBLIC, 256, "public issue");
    const seen = observe((url) => url.pathname === `/repos/${PUBLIC}/pulls/256` ? Response.json({ number: 256, issue_fields: ["internal"] }) : undefined);
    expect(await githubRead.run(ctx as any, { repo: PUBLIC, what: "issue", number: 256 })).toMatchObject({ title: "public issue" });
    expect(await githubApi.run(ctx as any, { method: "GET", repo: PUBLIC, path: `/repos/${PUBLIC}/pulls/256` })).toEqual({ by: "installation", status: 200, body: { number: 256 } });
    expect(seen.filter((r) => r.path.includes("/256")).map((r) => r.token)).toEqual(["ghs_77", "ghs_77", "ghs_77"]);
    expect(seen.filter((r) => r.path.endsWith("/access_tokens")).map((r) => JSON.parse(r.body!).permissions)).toContainEqual({ metadata: "read" });
    await githubApi.run(ctx as any, { method: "GET", repo: PUBLIC, path: `/repos/${PUBLIC}/dependabot/alerts` });
    expect(seen.at(-1)?.token).toBe("");
  });

  it.each(["linked", "unlinked", "external", "unknown", "legacy", "sensitive"] as const)("chooses a public content credential for a %s group read", async (mode) => {
    const chat = `oc_public_${mode}`;
    if (mode !== "unlinked") await registry().linkChatRepo(TENANT, chat, PUBLIC, {
      repo_id: 101, ...(mode === "legacy" ? {} : { installation: "77" }), app_id: CHAT_APP, tenant_key: ORG,
    });
    if (mode === "external") world.external.add(chat);
    if (mode === "unknown") world.chatsDown = true;
    const ann = someone();
    const ctx = { ...dm(ann), scope: { tenant: TENANT, kind: "chat", id: chat } };
    const path = mode === "sensitive" ? `/repos/${PUBLIC}/dependabot/alerts` : `/repos/${PUBLIC}/pulls/256`;
    const seen = observe((url) => url.pathname === path ? Response.json({ number: 256 }) : undefined);
    const result = await githubApi.run(ctx as any, { repo: PUBLIC, method: "GET", path });
    expect(result).toMatchObject({ by: mode === "linked" ? "installation" : "anonymous", body: { number: 256 } });
    expect(seen.filter((r) => r.path === path).map((r) => r.token)).toEqual([mode === "linked" ? "ghs_77" : ""]);
  });

  it.each(["installed", "outside", "no grant", "external", "not a member", "unknown", "steered", "unverified link"] as const)("selects the reader in an unbound group: %s", async (mode) => {
    const ann = someone();
    if (mode !== "no grant") await authorised(ann);
    const chat = "oc_unbound";
    const ctx = { ...dm(ann), scope: { tenant: TENANT, kind: "chat" as const, id: chat } };
    const repo = mode === "installed" ? PUBLIC : outside;
    if (mode === "external") world.external.add(chat);
    if (mode === "not a member") world.gone.add(`${chat}:${ann.openId}`);
    if (mode === "unknown") world.membersDown = true;
    if (mode === "steered") ctx.unsteered.mockResolvedValue(false);
    if (mode === "unverified link") {
      await registry().linkChatRepo(TENANT, chat, repo, { repo_id: 307, installation: "88", app_id: CHAT_APP, tenant_key: ORG });
    }
    const personal = mode === "installed" || mode === "outside";
    const path = `/repos/${repo}/issues/7`;
    const seen = observe((url, token) => {
      if (personal && !token) return new Response(null, { status: 429 });
      if (url.pathname === path) return Response.json({ title: "public" });
    });
    expect(await githubApi.run(ctx as any, { method: "GET", repo, path })).toMatchObject({ by: personal ? "person" : "anonymous", body: { title: "public" } });
    const actual = seen.filter((r) => r.path === path);
    expect(actual).toHaveLength(1);
    if (!personal) {
      expect(actual[0].token).toBe("");
      expect(seen.some((r) => world.tokens.get(r.token)?.account === ann.account)).toBe(false);
      expect(ctx.identified).not.toHaveBeenCalled();
      return;
    }
    expect(world.tokens.get(actual[0].token)?.account).toBe(ann.account);
    const { condition, generation } = ctx.identified.mock.calls[0][2];
    expect((await grantHolds(env as any, ctx.scope, condition, generation))?.state).toBe("holds");
    for (const elsewhere of [{ ...ctx.scope, id: "oc_another" }, { ...ctx.scope, kind: "user" as const, id: ann.openId }]) {
      expect((await grantHolds(env as any, elsewhere, condition, generation))?.state).toBe("gone");
    }
  });

  it("shows only submitted reviews to the unbound group and reads inline comments anonymously", async () => {
    const ann = someone();
    await authorised(ann);
    const ctx = { ...dm(ann), scope: { tenant: TENANT, kind: "chat" as const, id: "oc_public_reviews" } };
    const review = { state: "COMMENTED", submitted_at: "2026-12-01T12:00:00Z", body: "published" };
    const path = `/repos/${outside}/pulls/8`;
    const seen = observe((url) => {
      if (url.pathname === path) return Response.json({ number: 8, permissions: { push: true }, download_url: "signed", head: { ref: "hidden", repo: { private: true } }, base: { ref: "main", repo: { visibility: "public" } } });
      if (url.pathname === path + "/reviews") return Response.json([{ state: "PENDING", body: "draft" }, review]);
      if (url.pathname === path + "/comments") return Response.json([]);
    });
    expect(await githubApi.run(ctx as any, { method: "GET", repo: outside, path })).toEqual({ by: "person", status: 200, body: { number: 8, head: null, base: { ref: "main", repo: { visibility: "public" } } } });
    expect(await githubApi.run(ctx as any, { method: "GET", repo: outside, path: path + "/reviews" })).toMatchObject({ by: "person", body: [review] });
    expect(await githubApi.run(ctx as any, { method: "GET", repo: outside, path: path + "/comments" })).toMatchObject({ by: "anonymous", body: [] });
    expect(seen.filter((read) => read.path === path + "/comments").map((read) => read.token)).toEqual([""]);
  });

  it.each(["leaves", "becomes external"])("withholds a queued unbound group answer when the requester leaves or the group becomes external: %s", async (change) => {
    const ann = someone();
    await authorised(ann);
    const chat = "oc_unbound_send";
    const group = ann.at(chat);
    world.messagesHeld = true;
    model.replies([call("github_read", file)], [call("send_message", { text: "group-read-result" })], [say("")]);
    await group.says(`看下 ${outside} 的 README`);
    const pending = await rowsOf(group.stub, "SELECT id FROM outbox WHERE status = 'pending' AND guard LIKE '%public-read%'");
    expect(pending.length).toBeGreaterThan(0);
    if (change === "leaves") world.gone.add(`${chat}:${ann.openId}`);
    else world.external.add(chat);
    world.messagesHeld = false;
    await rowsOf(group.stub, "UPDATE outbox SET next_at = 0 WHERE status = 'pending'");
    await rest(group.stub);
    expect(group.heard().join("\n")).not.toContain("group-read-result");
    expect(await rowsOf(group.stub, "SELECT id FROM outbox WHERE id = ? AND status IN ('pending', 'sent')", pending[0].id)).toEqual([]);
  });

  it("stops when the installation token names a different repository number", async () => {
    const existing = globalThis.fetch;
    let askedForContent = false;
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname.endsWith("/access_tokens") && JSON.parse(String(init?.body)).permissions.metadata) {
        return Promise.resolve(Response.json({ token: "wrong-number", repositories: [{ id: 888, full_name: PUBLIC, private: false }] }));
      }
      if (url.pathname.endsWith("/issues/256")) askedForContent = true;
      return existing(input, init);
    });
    expect(await githubRead.run(dm(someone()) as any, { repo: PUBLIC, what: "issue", number: 256 })).toMatchObject({ error: expect.any(String) });
    expect(askedForContent).toBe(false);
  });

  it("uses the requester's grant for an uninstalled public README, including its delivery check", async () => {
    const ann = someone();
    await authorised(ann);
    const ctx = dm(ann);
    const seen = observe((_url, token) => !token ? new Response(null, { status: 429 }) : undefined);
    expect(await githubRead.run(ctx as any, file)).toMatchObject({ text: "# public" });
    const reads = seen.filter((r) => r.path.startsWith(`/repos/${outside}`));
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.every((r) => world.tokens.get(r.token)?.account === ann.account)).toBe(true);
    const { condition, generation } = ctx.identified.mock.calls[0]![2];
    expect((await grantHolds(env as any, ctx.scope, condition, generation))?.state).toBe("holds");
    expect((await grantHolds(env as any, { ...ctx.scope, id: someone().openId }, condition, generation))?.state).toBe("gone");
    world.repos.get(outside)!.private = true;
    expect((await grantHolds(env as any, ctx.scope, condition, generation))?.state).toBe("gone");
    seen.length = 0;
    expect(await githubRead.run(ctx as any, file)).toMatchObject({ error: expect.any(String) });
    expect(seen.some((r) => r.path.includes("/contents/"))).toBe(false);
  });

  it("withholds a personal public answer when visibility changes during the read", async () => {
    const ann = someone();
    await authorised(ann);
    const ctx = dm(ann);
    observe((url) => {
      if (!url.pathname.endsWith("/contents/README.md")) return;
      world.repos.get(outside)!.private = true;
      return Response.json({ path: "README.md", encoding: "base64", content: btoa("changed") });
    });
    expect(await githubRead.run(ctx as any, file)).toMatchObject({ error: expect.any(String) });
    expect(ctx.identified).not.toHaveBeenCalled();
  });

  it.each(["metadata", "contents"] as const)("uses anonymous access without a grant and reports a quota on %s without an invitation", async (stage) => {
    const ann = someone();
    const ctx = dm(ann);
    const path = `/repos/${outside}${stage === "metadata" ? "" : "/contents/README.md"}`;
    expect(await githubRead.run(ctx as any, file)).toMatchObject({ text: "# public" });
    const seen = observe((url, token) => url.pathname === path && !token ? new Response(null, { status: 403, headers: { "retry-after": "119", "x-ratelimit-remaining": "0" } }) : undefined);
    model.replies([call("github_read", file)], ...done("稍后再读"));
    const alone = ann.at();
    await alone.says(`看一下 ${outside} 的 README`);
    expect(toolOutputs()[0]).toMatchObject({ error: expect.stringMatching(/rate limited.*about 2 minute/i) });
    expect(alone.cards()).toEqual([]);
    expect(seen.filter((r) => r.path.startsWith(`/repos/${outside}`)).every((r) => !r.token)).toBe(true);
  });

  it("keeps a steered request anonymous and reports a plain 403 as a refusal", async () => {
    const ann = someone();
    await authorised(ann);
    const ctx = dm(ann);
    ctx.unsteered.mockResolvedValue(false);
    const seen = observe((url) => url.pathname.endsWith("/contents/README.md") ? Response.json({ message: "Forbidden" }, { status: 403 }) : undefined);
    expect(await githubRead.run(ctx as any, file)).toMatchObject({ error: expect.stringContaining("GitHub refused this read (403)") });
    expect(seen.filter((r) => r.path.startsWith(`/repos/${outside}`)).every((r) => !r.token)).toBe(true);
    expect(ctx.outcome).toHaveBeenCalledWith("refused: answer 403 anonymous");
  });
});

describe("CI reads through github_read", () => {
  const installation = "77";
  useGithubInstallation(installation);
  const sha = "a".repeat(40);
  const args = { what: "ci", repo: PRIVATE, number: 5 };

  // Keep the real registry, grant and chat link. Stand in only for the CI endpoints and their tokens.
  function githubCI(options: { green?: boolean; noActions?: boolean; checks?: "missing" | "transient"; refusedAt?: string }) {
    const existing = globalThis.fetch;
    const scopes: string[] = [];
    const reads: { path: string; token: string }[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.host !== "api.github.com") return existing(input, init);
      if (url.pathname === "/app/installations/77/access_tokens") {
        const { permissions } = JSON.parse(String(init?.body));
        const mode = permissions.checks ? "checks" : permissions.actions ? "actions" : undefined;
        if (mode) {
          scopes.push(mode);
          if (mode === "checks" && options.checks) return Response.json({}, { status: options.checks === "missing" ? 422 : 503 });
          if (mode === "actions" && options.noActions) return Response.json({}, { status: 422 });
          return Response.json({ token: "ghs_" + mode, expires_at: new Date(Date.now() + 3600000).toISOString(), repositories: [{ full_name: PRIVATE, private: true }] });
        }
      }
      if (url.pathname === "/app/installations/77" && options.checks === "missing") {
        return Response.json({ events: [], permissions: { pull_requests: "read" }, suspended_at: null });
      }
      const path = url.pathname.slice(("/repos/" + PRIVATE).length);
      if (url.pathname.startsWith("/repos/" + PRIVATE + "/") && (path === "/pulls/5" || path.endsWith("/check-runs") || path.startsWith("/actions/"))) {
        const token = new Headers(init?.headers).get("authorization")?.replace(/^Bearer /, "") ?? "";
        reads.push({ path, token });
        const recheck = path === "/pulls/5" && reads.length > 1;
        if (path === options.refusedAt || (options.refusedAt === "recheck" && recheck)) return Response.json({}, { status: 401 });
        if (path === "/pulls/5") return Response.json({ number: 5, head: { sha } });
        if (path.endsWith("/check-runs")) return Response.json({ total_count: 1, check_runs: [{ head_sha: sha, name: "verify", status: "completed", conclusion: options.green ? "success" : "failure", details_url: "https://github.com/" + PRIVATE + "/actions/runs/7/job/8" }] });
        if (path === "/actions/runs/7") return Response.json({ id: 7, head_sha: sha });
        if (path === "/actions/jobs/8") return Response.json({ id: 8, run_id: 7, name: "tests", conclusion: "failure", steps: [{ name: "contract", conclusion: "failure" }] });
      }
      return existing(input, init);
    });
    return { scopes, reads };
  }

  function context(ann: ReturnType<typeof someone>, chat?: string) {
    return { env: env as any, scope: { tenant: TENANT, kind: chat ? "chat" as const : "user" as const, id: chat ?? ann.openId },
      person: ann.openId, origin: { app_id: CHAT_APP, tenant_key: ORG }, said: [{ text: PRIVATE, data: {} }], recent: [],
      callId: "ci-test", identified: vi.fn(), outcome: vi.fn() };
  }

  it.each(["red", "green", "no actions", "missing checks", "transient"])("reads CI under the chat link: %s", async (mode) => {
    const ann = someone();
    const chat = "oc_ci_link";
    await registry().linkChatRepo(TENANT, chat, PRIVATE, { repo_id: 102, installation, app_id: CHAT_APP, tenant_key: ORG });
    const ctx = context(ann, chat);
    const { scopes, reads } = githubCI({ green: mode === "green", noActions: mode === "no actions", checks: mode === "missing checks" ? "missing" : mode === "transient" ? "transient" : undefined });
    const result = await githubRead.run(ctx, args);
    if (mode === "missing checks" || mode === "transient") {
      expect(result).toMatchObject({ error: expect.stringContaining(mode === "missing checks" ? "Checks (read)" : "little while") });
      expect(ctx.identified).not.toHaveBeenCalled();
      expect(scopes).toEqual(["checks"]);
      return;
    }
    const check = mode === "green" ? { conclusion: "success" } : mode === "no actions" ? { steps_unavailable: true } : { failed_jobs: [{ failed_steps: ["contract"] }] };
    expect(result).toMatchObject({ head_sha: sha, checks: [check] });
    expect(ctx.identified).toHaveBeenCalledWith(args, "github:102", { condition: expect.stringContaining("link:"), generation: 0 });
    expect(scopes).toEqual(mode === "green" ? ["checks"] : ["checks", "actions"]);
    for (const { path, token } of reads) expect(token).toBe(path.startsWith("/actions/") ? "ghs_actions" : "ghs_checks");
  });

  it("reads CI from an ordinary private chat under the asker's current grant", async () => {
    const ann = someone();
    world.repos.get(PRIVATE)!.members = [ann.account];
    await authorised(ann);
    const ctx = context(ann);
    const { reads, scopes } = githubCI({});
    expect(await githubRead.run(ctx, args)).toMatchObject({ checks: [{ failed_jobs: [{ failed_steps: ["contract"] }] }] });
    expect(ctx.identified).toHaveBeenCalledWith(args, "github:102", { condition: expect.stringContaining("github|read|"), generation: expect.any(Number) });
    expect(scopes).toEqual([]);
    expect(reads.every((read) => world.tokens.get(read.token)?.account === ann.account)).toBe(true);
  });

  it("tells the asker how to reconnect after a mid-read 401 and invites them on their next request", async () => {
    const ann = someone();
    world.repos.get(PRIVATE)!.members = [ann.account];
    await authorised(ann);
    const ctx = context(ann);
    githubCI({ refusedAt: "/actions/jobs/8" });
    const result = await githubRead.run(ctx, args);
    expect(result).toMatchObject({ error: expect.stringContaining("Ask for this read again") });
    expect(result).not.toHaveProperty("checks");
    expect(ctx.identified).not.toHaveBeenCalled();
    expect(ctx.outcome).toHaveBeenCalledWith("unreadable: unauthorised");
    expect(await githubRead.run({ ...ctx, callId: "ci-reconnect" }, args)).toMatchObject({ waiting: { on: "authorisation" } });
  });

  it("says a read with the person's own authorisation that GitHub holds off is for later, by the same classifier as the others", async () => {
    const ann = someone();
    world.repos.get(PRIVATE)!.members = [ann.account];
    await authorised(ann);
    world.readHook = (path) => (path === `/repos/${PRIVATE}/dependabot/alerts` ? new Response("", { status: 403, headers: { "retry-after": "60", "x-ratelimit-remaining": "0" } }) : path === `/repos/${PRIVATE}/secret-scanning/alerts` ? Response.json({ message: "Resource not accessible" }, { status: 403 }) : undefined);
    const held = (await githubApi.run(context(ann) as any, { method: "GET", repo: PRIVATE, path: `/repos/${PRIVATE}/dependabot/alerts` })) as any;
    expect(held.error).toContain("rate limited");
    expect(held.error).not.toContain("will not change");
    const refused = (await githubApi.run({ ...context(ann), callId: "refused" } as any, { method: "GET", repo: PRIVATE, path: `/repos/${PRIVATE}/secret-scanning/alerts` })) as any;
    expect(refused.error).toContain("will not change");
  });

  it("reads a reminder's item only with the account it was set with: another account's authorisation pauses it, and nothing is read (RFC #257 §24.5)", async () => {
    const ann = someone();
    world.repos.get(PRIVATE)!.members = [ann.account];
    await authorised(ann);
    const ctx = { ...context(ann), delegated: { names: [PRIVATE], grants: [{ repo: PRIVATE, repo_id: 102, basis: { kind: "personal", account: ann.account + 1000, generation: 1, mark: "set" }, setter: ann.openId, place: null, actions: ["read"] }], timer: "tmr_other", stands: () => true, used: vi.fn() } };
    const { reads } = githubCI({});
    const result = (await githubRead.run(ctx, args)) as any;
    expect(result.paused).toMatchObject({ repo: PRIVATE, why: "another account" });
    expect(reads.filter((each) => each.path !== `/repos/${PRIVATE}`)).toEqual([]);
    expect(ctx.delegated.used).not.toHaveBeenCalled();
  });

  it.each([undefined, "/pulls/5", "/commits/" + sha + "/check-runs", "/actions/runs/7", "/actions/jobs/8", "recheck"])("checks the personal grant throughout CI reads, refusal at %s", async (refusedAt) => {
    const ann = someone();
    world.repos.get(PRIVATE)!.members = [ann.account];
    await authorised(ann);
    // (A reminder's item, bound to her own authorisation as it was set (RFC #257 §24.5).)
    const ctx = { ...context(ann), turnId:"fixture-ci-turn", delegated: { names: [PRIVATE], grants: [{ repo: PRIVATE, repo_id: 102, basis: { kind: "personal", account: ann.account, generation: 1, mark: "set" }, setter: ann.openId, place: null, actions: ["read"] }], timer: "tmr_ci", stands: () => true, used: vi.fn() } };
    const { reads } = githubCI({ refusedAt });
    const result = await githubRead.run(ctx, args);
    if (env.RUN_OUTCOMES === "record") {
      const history = await runInDurableObject(await ann.grant(), (_i,state) => state.storage.get<any>("console-run-uses"));
      expect((history?.items ?? []).map((item:any) => item.run.turn_id)).toEqual(refusedAt ? [] : ["fixture-ci-turn"]);
    }
    if (refusedAt) {
      expect(result).toMatchObject({ lapsed: "authorisation" });
      expect((await (await ann.grant()).standing()).authorised).toBe(false);
      expect(reads.at(-1)?.path).toBe(refusedAt === "recheck" ? "/pulls/5" : refusedAt);
      expect(ctx.identified).not.toHaveBeenCalled();
      expect(ctx.delegated.used).not.toHaveBeenCalled();
    } else {
      expect(result).toMatchObject({ checks: [{ failed_jobs: [{ failed_steps: ["contract"] }] }] });
      expect(ctx.identified).toHaveBeenCalledWith(args, "github:102", { condition: expect.stringContaining("github|read|"), generation: expect.any(Number) });
      expect(ctx.delegated.used).toHaveBeenCalledOnce();
      for (const { token } of reads) expect(world.tokens.get(token)?.account).toBe(ann.account);
    }
  });
});

describe("reading a repository's issues and files (github_read)", () => {
  const reads = (args: Record<string, unknown>) => call("github_read", args);

  it.each([
    { what: "search", args: { query: "bug" }, path: "/search/issues" },
    { what: "issue", args: { number: 7 }, path: `/repos/${PRIVATE}/issues/7/comments` },
    { what: "file", args: { path: "README.md" }, path: `/repos/${PRIVATE}/contents/README.md` },
  ])("explains how to reconnect after a mid-read 401 for $what", async ({ what, args, path }) => {
    const ann = someone();
    world.repos.get(PRIVATE)!.members = [ann.account];
    reported(PRIVATE, 7, "private issue");
    const alone = await authorised(ann);
    const firstInvitation = linkOn(alone.cards().at(-1));
    const existing = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.host === "api.github.com" && url.pathname === path) return Response.json({}, { status: 401 });
      return existing(input, init);
    });

    const ask = () => reads({ repo: PRIVATE, what, ...args });
    model.replies([ask()], ...done("请再问一次以重新授权"));
    await alone.says(`读取 ${PRIVATE}`);
    expect(toolOutputs()[0]).toEqual({ error: expect.stringContaining("Ask for this read again") });
    expect((await (await ann.grant()).standing()).authorised).toBe(false);

    model.replies([ask()], [say("")]);
    await alone.says(`再次读取 ${PRIVATE}`);
    expect(toolOutputs()[0]).toMatchObject({ waiting: true });
    const nextInvitation = linkOn(alone.cards().at(-1));
    expect(nextInvitation.pathname).toBe("/login/oauth/authorize");
    expect(nextInvitation.searchParams.get("state")).not.toBe(firstInvitation.searchParams.get("state"));
  });

  it("reads one that anyone may read as anyone, asking nobody to authorise", async () => {
    const ann = someone();
    const alone = ann.at();
    reported(PUBLIC, 3, "时区不对");
    world.files.set(`${PUBLIC}:README.md`, "# site\n说明");
    model.replies([reads({ repo: PUBLIC, what: "search", query: "时区" })], ...done("有一条"));
    await alone.says(`${PUBLIC} 有没有时区相关的 issue？`);
    expect(toolOutputs()[0]).toMatchObject({ repo: PUBLIC, total: 1, items: [{ number: 3, title: expect.stringContaining("时区") }] });
    model.replies([reads({ repo: PUBLIC, what: "file", path: "README.md" })], ...done("读了"));
    await alone.says(`看下 ${PUBLIC} 的 README.md`);
    expect(toolOutputs()[0]).toMatchObject({ path: "README.md", text: "# site\n说明" });
    expect(alone.cards()).toEqual([]);
  });

  it("reads one of the organisation's that is not public with the asker's own authorisation, asking for it first, in their private chat and in a group of the organisation's own", async () => {
    const ann = someone();
    const alone = ann.at();
    world.repos.set(PRIVATE, { ...world.repos.get(PRIVATE)!, members: [ann.account] });
    reported(PRIVATE, 7, "只有里面的人知道的事");
    // Not authorised yet: asked to, and the reading is done once they have.
    model.replies([reads({ repo: PRIVATE, what: "issue", number: 7 })], [say("")]);
    await alone.says(`看看 ${PRIVATE}#7 说了什么`);
    expect(toolOutputs()[0]).toMatchObject({ waiting: true });
    model.replies(...done("读到了"));
    expect((await consent(linkOn(alone.cards().at(-1)), ann.account)).status).toBe(200);
    await alone.settle();
    expect(toolOutputs()[0]).toMatchObject({ number: 7, title: "只有里面的人知道的事" });
    // In a group of the organisation's own, not set up for it: the same, said in the group.
    const group = ann.at("oc_read_team");
    model.replies([reads({ repo: PRIVATE, what: "search", query: "知道" })], ...done("有"));
    await group.says(`${PRIVATE} 里有没有相关的 issue？`);
    expect(toolOutputs()[0]).toMatchObject({ total: 1, items: [{ number: 7 }] });
    // Not where the chat takes in people from outside; nor a repository they did not name.
    world.external.add("oc_read_guests");
    model.replies([reads({ repo: PRIVATE, what: "search", query: "知道" })], ...done("不行"));
    await ann.at("oc_read_guests").says(`${PRIVATE} 里有没有相关的 issue？`);
    expect(JSON.stringify(toolOutputs()[0])).toContain("from outside the organisation");
    // (A repository she has not written out here: which one is meant is the model's to resolve, and it is read with her
    // authorisation all the same, every other check holding (RFC #257 §24.2 item 2).)
    model.replies([reads({ repo: PRIVATE, what: "search", query: "知道" })], ...done("不行"));
    await ann.at("oc_read_other").says("那个仓库里有没有相关的 issue？");
    expect(toolOutputs()[0]).toMatchObject({ items: [{ number: 7 }] });
  });

  it("gives only rows of that repository, and says the search was not read whole where GitHub answered with others too", async () => {
    const ann = someone();
    const alone = ann.at();
    reported(PUBLIC, 3, "时区不对");
    // (Whatever repository the query names, it is of this one.)
    model.replies([reads({ repo: PUBLIC, what: "search", query: "repo:other/thing org:other 时区" })], ...done("有一条"));
    await alone.says(`${PUBLIC} 有没有时区相关的？`);
    expect(toolOutputs()[0]).toMatchObject({ complete: true, items: [{ number: 3 }] });
    world.searchLeaks = true;
    model.replies([reads({ repo: PUBLIC, what: "search", query: "" })], ...done("有一条"));
    await alone.says(`${PUBLIC} 有哪些 issue？`);
    const said = toolOutputs()[0];
    expect(said.items.map((each: any) => each.number)).toEqual([3]);
    expect(said).toMatchObject({ complete: false });
    expect(said).not.toHaveProperty("total");
  });

  it("goes on reading once she has authorised, where she did not write the repository out this time", async () => {
    const ann = someone();
    const alone = ann.at();
    world.repos.set(PRIVATE, { ...world.repos.get(PRIVATE)!, members: [ann.account] });
    reported(PRIVATE, 7, "第七个");
    model.replies(...done("好的"));
    await alone.says(`我们在看 ${PRIVATE}`);
    // (Not written out this time: which one is the model's to resolve, RFC #257 §24.2.)
    model.replies([reads({ repo: PRIVATE, what: "issue", number: 7 })], [say("")]);
    await alone.says("请看这个仓库的第 7 个 issue");
    expect(toolOutputs()[0]).toMatchObject({ waiting: true });
    model.replies(...done("读到了"));
    expect((await consent(linkOn(alone.cards().at(-1)), ann.account)).status).toBe(200);
    await alone.settle();
    expect(toolOutputs()[0]).toMatchObject({ number: 7, title: "第七个" });
  });

  it("ties what was read as her, in a group, to her authorisation, the repository, the chat being the organisation's own and her being in it", async () => {
    const ann = someone();
    world.repos.set(PRIVATE, { ...world.repos.get(PRIVATE)!, members: [ann.account] });
    reported(PRIVATE, 7, "第七个");
    await authorised(ann);
    const group = ann.at("oc_read_tied");
    model.replies([reads({ repo: PRIVATE, what: "issue", number: 7 })], ...done("读到了"));
    await group.says(`看看 ${PRIVATE}#7`);
    expect(toolOutputs()[0]).toMatchObject({ number: 7 });
    const kept = (await rowsOf(group.stub, "SELECT key, value FROM meta WHERE key LIKE 'sources:%'")).flatMap((row: any) => JSON.parse(row.value));
    // (What it was read under, as the tool tied it: worked out here the same way, from her record.)
    const grant = await ann.grant();
    const stored = await runInDurableObject(grant, async (_i: unknown, state: DurableObjectState) => state.storage.get<any>("grant"));
    const name = await grantName(ann.who);
    const source = { condition: readCondition(name, PRIVATE, world.repos.get(PRIVATE)!.id, stored.grant.account, stored.grant.mark), generation: stored.generation };
    const scope = { tenant: TENANT, kind: "chat" as const, id: "oc_read_tied" };
    const holds = () => grantHolds(env as any, scope, source.condition, source.generation);
    expect(await holds()).toMatchObject({ state: "holds" });
    // She leaves the chat: what was read as her is no longer to be said there.
    world.gone.add(`oc_read_tied:${ann.openId}`);
    expect(await holds()).toEqual({ state: "gone" });
    world.gone.clear();
    // The chat takes in people from outside.
    world.external.add("oc_read_tied");
    expect(await holds()).toEqual({ state: "gone" });
    world.external.delete("oc_read_tied");
    // GitHub holds the look off for a while (its rate limit): not known, which is not a no.
    world.throttled.set(`repo:${PRIVATE}`, { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.ceil(Date.now() / 1000) + 60) }, body: "{}" });
    await expect(holds()).rejects.toThrow();
    world.throttled.clear();
    // She can no longer read the repository herself (the organisation still can).
    world.strangers.add(ann.account);
    expect(await holds()).toEqual({ state: "gone" });
    world.strangers.delete(ann.account);
    expect(await holds()).toMatchObject({ state: "holds" });
    // She takes her authorisation away.
    model.replies([call("github_disconnect", {})], ...done("已取消"));
    await ann.at().says("取消 GitHub 授权");
    expect(await holds()).toEqual({ state: "gone" });
  });

  it("takes a repository named in the message she replied to, the agent's own included, as named by her", async () => {
    const ann = someone();
    world.repos.set(PRIVATE, { ...world.repos.get(PRIVATE)!, members: [ann.account] });
    reported(PRIVATE, 7, "初始化");
    await authorised(ann);
    const group = ann.at("oc_read_reply");
    // The agent says something that names the repository (a reminder, say); she replies to it.
    model.replies(...done(`提醒：请初始化仓库 https://github.com/${PRIVATE}`));
    await group.says("下午提醒大家");
    const reminder = `om_sent_${world.sent.length}`;
    model.replies([reads({ repo: PRIVATE, what: "search", query: "初始化" })], ...done("有一条"));
    await group.replies(reminder, "这个仓库里有没有相关的 issue？");
    expect(toolOutputs()[0]).toMatchObject({ items: [{ number: 7 }] });
    // Where she replied to nothing that names it: which one is meant is the model's to resolve, and it is read all the same (RFC #257 §24.2).
    model.replies([reads({ repo: PRIVATE, what: "search", query: "初始化" })], ...done("不行"));
    await ann.at("oc_read_reply_other").says("那个仓库里有没有相关的 issue？");
    expect(toolOutputs()[0]).toMatchObject({ items: [{ number: 7 }] });
    // Nor does it matter where the message only names where an exchange began.
    const stub = (env as any).BRAIN.getByName(scopeName({ tenant: TENANT, kind: "chat", id: "oc_read_reply" })) as any;
    const plain = (fields: Record<string, unknown>) =>
      stub.ingest(
        normalize(APP, {
          schema: "2.0",
          header: { event_type: "im.message.receive_v1", tenant_key: ORG, app_id: CHAT_APP },
          event: {
            sender: { sender_type: "user", tenant_key: ORG, sender_id: { open_id: ann.openId } },
            message: { message_id: `om_oc_read_reply_x_${Math.random()}`, chat_id: "oc_read_reply", chat_type: "group", message_type: "text", content: JSON.stringify({ text: "@_user_1 这个仓库里有没有相关的 issue？" }), mentions: [{ key: "@_user_1", id: { open_id: "ou_bot" }, name: "Agent", mentioned_type: "bot" }], ...fields },
          },
        })!.event,
      );
    model.replies([reads({ repo: PRIVATE, what: "search", query: "初始化" })], ...done("不行"));
    await plain({ root_id: reminder });
    await rest(stub);
    expect(toolOutputs()[0]).toMatchObject({ items: [{ number: 7 }] });
    // Nor an answer of the agent's that may no longer be shown here as it was.
    await rowsOf(group.stub, "UPDATE said SET restricted = 1 WHERE receipt_subject = ?", `feishu:message:${reminder}`);
    model.replies([reads({ repo: PRIVATE, what: "search", query: "初始化" })], ...done("不行"));
    await group.replies(reminder, "这个仓库里有没有相关的 issue？");
    expect(toolOutputs()[0]).toMatchObject({ items: [{ number: 7 }] });
    // Another member's message the agent was not sent: as the chat service gives it when she replies, and not otherwise.
    world.messages.set("om_colleague", { chat: "oc_read_reply", by: "ou_colleague", text: `大家看下 https://github.com/${PRIVATE}` });
    model.replies([reads({ repo: PRIVATE, what: "search", query: "初始化" })], ...done("有"));
    await group.replies("om_colleague", "这个仓库里有没有相关的 issue？");
    expect(toolOutputs()[0]).toMatchObject({ items: [{ number: 7 }] });
    // Changed since to name nothing: read all the same.
    world.messages.set("om_colleague_2", { chat: "oc_read_reply", by: "ou_colleague", text: "大家看下（链接已删）" });
    model.replies([reads({ repo: PRIVATE, what: "search", query: "初始化" })], ...done("不行"));
    await group.replies("om_colleague_2", "这个仓库里有没有相关的 issue？");
    expect(toolOutputs()[0]).toMatchObject({ items: [{ number: 7 }] });
  });

  it("rests a request made by replying on that reply: asked to authorise, it waits on it, and the read is carried on", async () => {
    const ann = someone();
    world.repos.set(PRIVATE, { ...world.repos.get(PRIVATE)!, members: [ann.account] });
    reported(PRIVATE, 7, "初始化");
    const group = ann.at("oc_read_reply_wait");
    model.replies(...done(`提醒：请初始化仓库 https://github.com/${PRIVATE}`));
    await group.says("下午提醒大家");
    const reminder = `om_sent_${world.sent.length}`;
    model.replies([reads({ repo: PRIVATE, what: "search", query: "初始化" })], [say("")]);
    await group.replies(reminder, "这个仓库里有没有相关的 issue？");
    expect(toolOutputs()[0]).toMatchObject({ waiting: true });
    model.replies(...done("有一条"));
    expect((await consent(linkOn(ann.onlyIn("oc_read_reply_wait").at(-1)), ann.account)).status).toBe(200);
    await group.settle();
    expect(toolOutputs()[0]).toMatchObject({ items: [{ number: 7 }] });
    const bound = (await rowsOf(group.stub, "SELECT events FROM continuations")).map((each: any) => JSON.parse(each.events).bound);
    expect(bound.every((each: unknown[]) => each.length > 0)).toBe(true);
  });

  it("is called off by a reply to the message that asked, also where she named the repository earlier too", async () => {
    const ann = someone();
    world.repos.set(PRIVATE, { ...world.repos.get(PRIVATE)!, members: [ann.account] });
    const group = ann.at("oc_read_cancel");
    model.replies(...done("好的"));
    await group.says(`我们在看 ${PRIVATE}`);
    model.replies(...done(`提醒：请初始化仓库 https://github.com/${PRIVATE}`));
    await group.says("下午提醒大家");
    const reminder = `om_sent_${world.sent.length}`;
    model.replies([reads({ repo: PRIVATE, what: "search", query: "初始化" })], [say("")]);
    const asked = await group.replies(reminder, "这个仓库里有没有相关的 issue？");
    const request = toolOutputs()[0].request;
    expect(toolOutputs()[0]).toMatchObject({ waiting: true });
    // (Rests on the very message that asked, which replied to the reminder: not on what she said before.)
    model.replies([call("cancel_request", { request_id: request })], ...done("好，不查了"));
    // (The message that asked, as the chat names a group's messages.)
    await group.replies(`om_oc_read_cancel_${asked.slice("om_".length)}`, "取消");
    expect(await rowsOf(group.stub, "SELECT status FROM continuations WHERE id = ?", request)).toEqual([{ status: "cancelled" }]);
  });

  it("tells the model only that it could not be read just now, and logs for the operator which step it was", async () => {
    const ann = await (async (p) => (await authorised(p), p))(someone());
    world.repos.set(PRIVATE, { ...world.repos.get(PRIVATE)!, members: [ann.account] });
    const alone = ann.at();
    const logged: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((line: unknown) => void logged.push(String(line)));
    world.reposDown = true;
    model.replies([reads({ repo: PRIVATE, what: "search", query: "x" })], ...done("稍后再试"));
    await alone.says(`${PRIVATE} 有没有相关的 issue？`);
    world.reposDown = false;
    log.mockRestore();
    expect(toolOutputs()[0]).toEqual({ error: expect.stringContaining("could not be asked just now") });
    expect(logged.filter((each) => each.includes("github_read_later")).map((each) => JSON.parse(each).step)).toEqual([expect.any(String)]);
  });

  it("acceptance (RFC #257 §24.3, 3): no link reads with her own; a link that no longer stands, or cannot be told, never falls back to hers", async () => {
    const ann = someone();
    world.repos.set(PRIVATE, { ...world.repos.get(PRIVATE)!, members: [ann.account] });
    reported(PRIVATE, 7, "第七个");
    await authorised(ann);
    // No link: hers.
    model.replies([reads({ repo: PRIVATE, what: "issue", number: 7 })], ...done("读到了"));
    await ann.at("oc_acc_none").says("看下第 7 个 issue");
    expect(toolOutputs(modelCalls.at(-2))[0]).toMatchObject({ number: 7, title: "第七个" });
    // A link that no longer stands (made through an app that is no longer this tenant's): not read, not as hers either.
    await registry().linkChatRepo(TENANT, "oc_acc_lapsed", PRIVATE, { repo_id: 102, app_id: "cli_gone", tenant_key: ORG });
    model.replies([reads({ repo: PRIVATE, what: "issue", number: 7 })], ...done("读不了"));
    await ann.at("oc_acc_lapsed").says("看下第 7 个 issue");
    expect(JSON.stringify(toolOutputs(modelCalls.at(-2))[0])).not.toContain("第七个");
    // (Turned down by the link, as the operator's record has it: never read as hers in its place.)
    expect(JSON.stringify(await rowsOf(ann.at("oc_acc_lapsed").stub, "SELECT detail FROM audit WHERE action = 'tool.ended'"))).toContain("chat link");
    // One that cannot be told just now: the same.
    await registry().linkChatRepo(TENANT, "oc_acc_unknown", PRIVATE, { repo_id: 102, app_id: CHAT_APP, tenant_key: ORG });
    world.chatsDown = true;
    try {
      model.replies([reads({ repo: PRIVATE, what: "issue", number: 7 })], ...done("稍后"));
      await ann.at("oc_acc_unknown").says("看下第 7 个 issue");
    } finally {
      world.chatsDown = false;
    }
    expect(JSON.stringify(toolOutputs(modelCalls.at(-2))[0])).not.toContain("第七个");
    expect(JSON.stringify(await rowsOf(ann.at("oc_acc_unknown").stub, "SELECT detail FROM audit WHERE action = 'tool.ended'"))).toMatch(/later: /);
  });

  it("says, where this system stopped before asking GitHub, that it stopped, not that GitHub refused (#256 R7.3)", async () => {
    const ann = someone();
    world.repos.set(PRIVATE, { ...world.repos.get(PRIVATE)!, members: [ann.account] });
    await authorised(ann);
    world.chatsDown = true;
    try {
      model.replies([reads({ repo: PRIVATE, what: "issue", number: 7 })], ...done("稍后"));
      await ann.at("oc_read_stopped").says("看下第 7 个 issue");
    } finally {
      world.chatsDown = false;
    }
    const said = String(toolOutputs(modelCalls.at(-2))[0].error);
    expect(said).toContain("This system stopped the operation before reading anything");
    expect(said).toContain("The requested content was not read, and GitHub did not refuse it");
    expect(said).not.toContain("GitHub could not be asked");
  });

  it("keeps for the operator how each read ended, with the step where it was not known just now, and nothing of what was asked or read", async () => {
    const endings = async (stub: any) => (await rowsOf(stub, "SELECT detail FROM audit WHERE action = 'tool.ended' ORDER BY id")).map((each) => JSON.parse(each.detail));
    const ann = someone();
    const alone = ann.at();
    world.repos.set(PRIVATE, { ...world.repos.get(PRIVATE)!, members: [ann.account] });
    reported(PUBLIC, 3, "时区不对");
    // Read; waiting on her authorisation; another's, not written out, waiting on theirs; and, authorised, GitHub not answering.
    model.replies([reads({ repo: PUBLIC, what: "search", query: "时区" })], ...done("有一条"));
    await alone.says(`${PUBLIC} 有没有时区相关的 issue？`);
    model.replies([reads({ repo: PRIVATE, what: "issue", number: 7 })], [say("")]);
    await alone.says(`看看 ${PRIVATE}#7`);
    const elsewhere = someone().at();
    model.replies([reads({ repo: PRIVATE, what: "search", query: "x" })], ...done("读不到"));
    await elsewhere.says("有没有相关的 issue？");
    const bob = await (async (p) => (await authorised(p), p))(someone());
    world.repos.set(PRIVATE, { ...world.repos.get(PRIVATE)!, members: [ann.account, bob.account] });
    world.reposDown = true;
    model.replies([reads({ repo: PRIVATE, what: "search", query: "x" })], ...done("稍后再试"));
    await bob.at().says(`${PRIVATE} 有没有相关的 issue？`);
    world.reposDown = false;
    const all = [...(await endings(alone.stub)), ...(await endings(elsewhere.stub)), ...(await endings(bob.at().stub))];
    // (Not written out by someone not authorised: which repository is the model's to resolve, and they are asked to authorise, RFC #257 §24.2.)
    expect(all.map((each) => each.outcome)).toEqual(["read", "waiting: authorisation", "waiting: authorisation", expect.stringMatching(/^later: /)]);
    expect(all.every((each) => each.tool === "github_read" && typeof each.call === "string")).toBe(true);
    // Nothing of the repository, the query or what was read; and the model was told none of it.
    expect(JSON.stringify(all)).not.toMatch(/acme|时区|core|site/i);
    expect(JSON.stringify(toolOutputs())).not.toContain("later: ");
    // A file whose text GitHub did not give back: not said to have been read.
    world.files.set(`${PUBLIC}:big.bin`, "x");
    world.noInline = true;
    model.replies([reads({ repo: PUBLIC, what: "file", path: "big.bin" })], ...done("读不到正文"));
    await alone.says(`看下 ${PUBLIC} 的 big.bin`);
    world.noInline = false;
    expect((await endings(alone.stub)).at(-1).outcome).toBe("file content unavailable");
    // A search GitHub turned down: which of its few reasons, and nothing of what it said (which quotes the query).
    world.searchRefused = "The listed users and repositories cannot be searched either because the resources do not exist or you do not have permission to view them.";
    model.replies([reads({ repo: PUBLIC, what: "search", query: "时区" })], ...done("稍后"));
    await alone.says(`${PUBLIC} 搜一下时区`);
    world.searchRefused = 'Query "时区 is:issue is:pull-request" is not valid';
    model.replies([reads({ repo: PUBLIC, what: "search", query: "时区" })], ...done("稍后"));
    await alone.says(`${PUBLIC} 再搜一下时区`);
    world.searchRefused = "";
    expect((await endings(alone.stub)).slice(-2).map((each) => each.outcome)).toEqual(["later: answer 422 anonymous cannot be searched", "later: answer 422 anonymous other"]);
    expect(JSON.stringify(await endings(alone.stub))).not.toMatch(/时区|listed users/);
  });

  it("strips leading and trailing slashes from github_read file paths so directory reads do not 404", async () => {
    const ann = await (async (p) => (await authorised(p), p))(someone());
    world.files.set(`${PUBLIC}:src/billing`, JSON.stringify([{ name: "credit-note.ts", type: "file" }]));
    const requestedPaths: string[] = [];
    const existing = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.host === "api.github.com" && url.pathname.includes("/contents/")) {
        requestedPaths.push(url.pathname);
        if (url.pathname === `/repos/${PUBLIC}/contents/src/billing`) {
          return Response.json([{ name: "credit-note.ts", type: "file" }]);
        }
        return Response.json({ message: "Not Found" }, { status: 404 });
      }
      return existing(input, init);
    });
    const alone = ann.at();
    model.replies([reads({ repo: PUBLIC, what: "file", path: "/src/billing/" })], ...done("目录里只有 credit-note.ts"));
    await alone.says(`看下 ${PUBLIC} 的 /src/billing/ 目录`);
    expect(requestedPaths).toEqual([`/repos/${PUBLIC}/contents/src/billing`]);
    expect(toolOutputs()[0]).toEqual({
      repo: PUBLIC,
      path: "src/billing",
      entries: [{ name: "credit-note.ts", type: "file" }],
    });
  });

  it("lists, read only, which installations of the App are a tenant's", async () => {
    expect(await (await admin("POST", `tenants/${TENANT}/github-installations`, { installation_id: "4242" })).json()).toEqual({ ok: true });
    const listed = await (await admin("GET", `tenants/${TENANT}/github-installations`)).json();
    expect(listed.installations).toContain("4242");
    expect((await (await admin("GET", "tenants/nobody-here/github-installations")).json()).installations).toEqual([]);
  });

  it("searches with her own authorisation as GitHub has it asked, issues and pull requests apart, and says it whole only where both were", async () => {
    const ann = await (async (p) => (await authorised(p), p))(someone());
    world.repos.set(PRIVATE, { ...world.repos.get(PRIVATE)!, members: [ann.account] });
    const alone = ann.at();
    reported(PRIVATE, 4, "todo 本周");
    world.issues.push({ repo: PRIVATE, number: 5, html_url: `https://github.com/${PRIVATE}/pull/5`, title: "todo 修复", body: "", user: { id: 1 }, pull: true } as any);
    model.replies([reads({ repo: PRIVATE, what: "search", query: "todo" })], ...done("两条"));
    await alone.says(`${PRIVATE} 有没有 todo 相关的 issue？`);
    expect(toolOutputs()[0]).toMatchObject({ total: 2, complete: true });
    expect(toolOutputs()[0].items.map((each: any) => [each.number, each.pull_request]).sort()).toEqual([[4, false], [5, true]]);
    expect(toolOutputs()[0].order).toBe("issues first, then pull requests; not ranked together");
    // Naming a kind: asked once, as it is (GitHub takes two kinds named together as either).
    model.replies([reads({ repo: PRIVATE, what: "search", query: "todo is:pull-request" })], ...done("一条"));
    await alone.says(`${PRIVATE} 有没有 todo 相关的 PR？`);
    expect(toolOutputs()[0]).toMatchObject({ total: 1, complete: true, items: [{ number: 5 }] });
    // (Asked once, as it named a kind: no order to tell.)
    expect(toolOutputs()[0].order).toBeUndefined();
    // Not found in one half, found in the other: not "nothing was found", whichever half it is.
    for (const missing of ["issue", "pull"]) {
      world.searchHalf = (kind) => (kind === missing ? Response.json({ message: "Not Found" }, { status: 404 }) : undefined);
      model.replies([reads({ repo: PRIVATE, what: "search", query: "todo" })], ...done("稍后"));
      await alone.says(`${PRIVATE} 查一下 todo`);
      expect(toolOutputs()[0]).toEqual({ error: expect.stringContaining("could not be asked just now") });
    }
    // A half that answered with rows of the other kind (as GitHub does where the query names a kind too): each row
    // once, and no count added up, nor said to be whole.
    world.searchHalf = (kind) =>
      kind === "issue"
        ? Response.json({ total_count: 2, incomplete_results: false, items: [4, 5].map((number) => ({ number, title: "todo", state: "open", html_url: `https://github.com/${PRIVATE}/issues/${number}`, repository_url: `https://api.github.com/repos/${PRIVATE}`, ...(number === 5 ? { pull_request: {} } : {}) })) })
        : undefined;
    model.replies([reads({ repo: PRIVATE, what: "search", query: "todo" })], ...done("两条"));
    await alone.says(`${PRIVATE} 又查 todo`);
    expect(toolOutputs()[0]).toMatchObject({ complete: false });
    expect(toolOutputs()[0].total).toBeUndefined();
    expect(toolOutputs()[0].items.map((each: any) => each.number).sort()).toEqual([4, 5]);
    // Rows of another repository are left out before anything is counted once: one of this repository with the same
    // number as one elsewhere is kept, each of its own kind.
    world.searchHalf = (kind) =>
      kind === "issue"
        ? Response.json({
            total_count: 3,
            incomplete_results: false,
            items: [
              { number: 17, title: "todo", state: "open", html_url: `https://github.com/${PRIVATE}/issues/17`, repository_url: `https://api.github.com/repos/${PRIVATE}` },
              { number: 17, title: "todo", state: "open", html_url: "https://github.com/other/thing/issues/17", repository_url: "https://api.github.com/repos/other/thing" },
              { number: 18, title: "todo", state: "open", html_url: `https://github.com/${PRIVATE}/pull/18`, repository_url: `https://api.github.com/repos/${PRIVATE}`, pull_request: {} },
            ],
          })
        : Response.json({ total_count: 0, incomplete_results: false, items: [] });
    model.replies([reads({ repo: PRIVATE, what: "search", query: "todo" })], ...done("两条"));
    await alone.says(`${PRIVATE} 还查 todo`);
    expect(toolOutputs()[0]).toMatchObject({ complete: false, items: [{ number: 17, pull_request: false }, { number: 18, pull_request: true }] });
    expect(toolOutputs()[0].total).toBeUndefined();
    // A kind named with its value in quotes is a kind named: asked once, as it is.
    world.searchHalf = undefined;
    world.searches.length = 0;
    model.replies([reads({ repo: PRIVATE, what: "search", query: 'todo is:"pull-request"' })], ...done("一条"));
    await alone.says(`${PRIVATE} 的 todo PR`);
    expect(world.searches).toEqual([expect.stringContaining('is:"pull-request"')]);
    // Words looked for, or a label's name, that read like a kind: no kind named, so asked as two.
    for (const query of ['"text is:issue literal"', 'todo label:"needs is:issue documentation"']) {
      world.searches.length = 0;
      model.replies([reads({ repo: PRIVATE, what: "search", query })], ...done("没有"));
      await alone.says(`${PRIVATE} 查一下`);
      expect(world.searches).toHaveLength(2);
    }
    // A half whose count is not a whole number: not said to be whole, and no count given.
    world.searchHalf = (kind) => (kind === "pull" ? Response.json({ total_count: null, incomplete_results: false, items: [] }) : undefined);
    model.replies([reads({ repo: PRIVATE, what: "search", query: "todo" })], ...done("一条"));
    await alone.says(`${PRIVATE} 再查 todo`);
    expect(toolOutputs()[0]).toMatchObject({ complete: false });
    expect(toolOutputs()[0].total).toBeUndefined();
    world.searchHalf = undefined;
    // One half turned down: nothing of it is said, and not that it was whole.
    world.searchRefused = "The listed users and repositories cannot be searched either because the resources do not exist or you do not have permission to view them.";
    model.replies([reads({ repo: PRIVATE, what: "search", query: "todo" })], ...done("稍后"));
    await alone.says(`${PRIVATE} 再查一下 todo`);
    world.searchRefused = "";
    expect(toolOutputs()[0]).toEqual({ error: expect.stringContaining("could not be asked just now") });
  });

  it("reads up to 100 matching issues with labels in one page and gracefully trims oversized search results", async () => {
    expect(readPaths(PUBLIC, { what: "search", query: "is:open is:issue" }, { person: true })).toEqual([
      expect.stringContaining("per_page=100"),
    ]);
    expect(readPaths(PUBLIC, { what: "search", query: "is:open" }, { person: true })).toEqual([
      expect.stringContaining("per_page=50"),
      expect.stringContaining("per_page=50"),
    ]);
    const ann = await (async (p) => (await authorised(p), p))(someone());
    world.repos.set(PRIVATE, { ...world.repos.get(PRIVATE)!, members: [ann.account] });
    const alone = ann.at();
    const thirtyTwo = Array.from({ length: 32 }, (_, i) => ({
      number: i + 1,
      title: `Issue ${i + 1}`,
      state: "open",
      labels: i === 0 ? [{ name: "bug" }, { name: "p1" }] : [],
      html_url: `https://github.com/${PRIVATE}/issues/${i + 1}`,
      repository_url: `https://api.github.com/repos/${PRIVATE}`,
      updated_at: "2026-01-01T00:00:00Z",
    }));
    world.searchHalf = () => Response.json({ total_count: 32, incomplete_results: false, items: thirtyTwo });
    model.replies([reads({ repo: PRIVATE, what: "search", query: "is:open is:issue" })], ...done("全部32条"));
    await alone.says(`总结 ${PRIVATE} 所有未关闭 issue`);
    expect(toolOutputs()[0]).toMatchObject({ total: 32, complete: true });
    expect(toolOutputs()[0].items).toHaveLength(32);
    expect(toolOutputs()[0].items[0].labels).toEqual(["bug", "p1"]);
    expect(toolOutputs()[0].items[1].labels).toBeUndefined();
    // Oversized search answer trims trailing items cleanly instead of failing with a hard error.
    const oversized = Array.from({ length: 80 }, (_, i) => ({
      number: i + 1,
      title: `Long title ${i + 1} ${"x".repeat(900)}`,
      state: "open",
      html_url: `https://github.com/${PRIVATE}/issues/${i + 1}`,
      repository_url: `https://api.github.com/repos/${PRIVATE}`,
      updated_at: "2026-01-01T00:00:00Z",
    }));
    world.searchHalf = () => Response.json({ total_count: 80, incomplete_results: false, items: oversized });
    model.replies([reads({ repo: PRIVATE, what: "search", query: "is:open is:issue" })], ...done("部分"));
    await alone.says(`看看 ${PRIVATE} 的超长 issue 列表`);
    expect(toolOutputs()[0].error).toBeUndefined();
    expect(toolOutputs()[0]).toMatchObject({ complete: false, note: expect.stringContaining("too long") });
    expect(toolOutputs()[0].items.length).toBeGreaterThan(20);
    expect(toolOutputs()[0].items.length).toBeLessThan(80);
    world.searchHalf = undefined;
  });

  it("reads nothing for someone who cannot read it, and says the same as of a repository that is not there", async () => {
    const ann = someone();
    const alone = await authorised(ann);
    world.strangers.add(ann.account);
    model.replies([reads({ repo: PRIVATE, what: "search", query: "x" })], ...done("读不到"));
    await alone.says(`${PRIVATE} 里有没有相关的 issue？`);
    const said = toolOutputs()[0].error;
    model.replies([reads({ repo: "acme/nothing", what: "search", query: "x" })], ...done("读不到"));
    await alone.says("acme/nothing 里有没有相关的 issue？");
    expect(toolOutputs()[0].error).toBe(said);
  });
});

describe("a request that waits, asked again as things are now", () => {
  let rooms = 0;
  const { keptOnAuthorisation, statusOf, tasksOf } = useAuthorizationWait(() => `oc_again_${++rooms}`);
  const startsOf = async (id: string) => ((await (env as any).TASKS.getByName(id).calls()) as { method: string; args: any }[]).filter((each) => each.method === "start");
  /**
   * A hand-over in a group, kept waiting on a link to the chat as one made before the asker's own authorisation was lent
   * in groups was (the rule then: what such work waited on by default). Kept as it was then: nothing in it says to ask
   * for a link, and under the rules now it would not wait on one.
   */
  const keptOnLink = async (ann: ReturnType<typeof someone>) => {
    const room = `oc_again_${++rooms}`;
    const hers = ann.at(room);
    model.replies([call("hand_over", { worker: "sandbox", title: "看构建", brief: "看看构建为什么挂了。", continue_from: null, repository: `https://github.com/${PRIVATE}`, link_chat: true, then: null })], [say("")]);
    await hers.says(`看下 ${PRIVATE} 的构建为什么挂了`);
    const request = toolOutputs()[0].request as string;
    expect(request).toEqual(expect.any(String));
    // What the model is told names no reason of its own (it does not know what the request waits on, nor that it will
    // stay that): what it is, the system shows the person, as it is now.
    expect(toolOutputs()[0].note).not.toMatch(/authori|link/i);
    await runInDurableObject(hers.stub, (_i: unknown, state: DurableObjectState) => void state.storage.sql.exec("UPDATE continuations SET args = json_remove(args, '$.link_chat') WHERE id = ?", request));
    const kept = (await rowsOf(hers.stub, "SELECT subject, condition FROM continuations WHERE id = ?", request))[0];
    expect(kept.condition).toMatch(/^github\|link\|/);
    return { room, hers, request, subject: kept.subject as string };
  };

  it("goes ahead, once, when it is asked again and its preparation now goes ahead", async () => {
    const ann = someone();
    await authorised(ann);
    const { hers, request, subject } = await keptOnLink(ann);
    model.replies(...done("开始看了"));
    await hers.stub.conditionReported("feishu", subject, "nothing-new");
    await rest(hers.stub);
    const tasks = await tasksOf(hers.stub);
    expect(tasks).toEqual([{ id: expect.any(String), op_id: request }]);
    const started = await startsOf(tasks[0].id);
    expect(started).toHaveLength(1);
    expect(started[0].args.lend).toMatchObject({ kind: "github-person", repo: PRIVATE });
    // Asked again after that: nothing more is started.
    await hers.stub.conditionReported("feishu", subject, "again");
    await rest(hers.stub);
    expect(await tasksOf(hers.stub)).toHaveLength(1);
  });

  it("waits on the asker's authorisation instead, where that is what it needs now: the wait is that, and the card is theirs alone", async () => {
    const ann = someone();
    const { room, hers, request, subject } = await keptOnLink(ann);
    const cards = hers.cards().length;
    const direct = ann.onlyIn(room).length;
    model.replies([say("")]);
    await hers.stub.conditionReported("feishu", subject, "nothing-new");
    await rest(hers.stub);
    const now = (await rowsOf(hers.stub, "SELECT status, condition FROM continuations WHERE id = ?", request))[0];
    expect(now).toMatchObject({ status: "waiting", condition: expect.stringMatching(/^github\|auth\|/) });
    expect(hers.cards()).toHaveLength(cards);
    expect(ann.onlyIn(room)).toHaveLength(direct + 1);
    expect(ann.directly("interactive")).toEqual([]);
    expect(await tasksOf(hers.stub)).toEqual([]);
  });

  it("ends, and says why, where its preparation now refuses it", async () => {
    const ann = someone();
    await authorised(ann);
    const { room, hers, request, subject } = await keptOnLink(ann);
    world.external.add(room);
    model.replies(...done("这件事现在不能做了"));
    await hers.stub.conditionReported("feishu", subject, "nothing-new");
    await rest(hers.stub);
    world.external.delete(room);
    expect((await rowsOf(hers.stub, "SELECT status FROM continuations WHERE id = ?", request))[0].status).not.toBe("waiting");
    expect(toolOutputs()[0].error).toContain("cannot be read from here");
    expect(hers.heard().join("\n")).toContain("这件事现在不能做了");
    expect(await tasksOf(hers.stub)).toEqual([]);
  });

  /** A hand-over in a group by someone who has not authorised: kept waiting on their authorisation, the card theirs alone. */
  it("starts nothing by its deadline alone, where the person authorised only after it was over (review of 2de133e, 2)", async () => {
    const ann = someone();
    const { hers, request, subject } = await keptOnAuthorisation(ann);
    await runInDurableObject(hers.stub, (_i: unknown, state: DurableObjectState) => void state.storage.sql.exec("UPDATE continuations SET until = ? WHERE id = ?", Date.now() - 1_000, request));
    // They authorise elsewhere, later.
    await authorised(ann);
    expect(await hers.stub.conditionReported("feishu", subject, "late")).toEqual({ ok: true });
    await rest(hers.stub);
    expect(await rowsOf(hers.stub, "SELECT status FROM outbox WHERE idem = ?", `over:${request}`)).toEqual([{ status: "sent" }]);
    expect((await statusOf(hers.stub, request)).status).toBe("expired");
    expect(await tasksOf(hers.stub)).toEqual([]);
  });

  it("keeps another piece of work the person asks for on the same repository as its own request, with its own brief (review of 2de133e, 3)", async () => {
    const ann = someone();
    const { room, hers } = await keptOnAuthorisation(ann, "诊断构建。");
    model.replies([call("hand_over", { worker: "sandbox", title: "发布说明", brief: "整理发布说明。", continue_from: null, repository: `https://github.com/${PRIVATE}`, link_chat: null, then: null })], [say("")]);
    await hers.says(`另外帮我整理一下 ${PRIVATE} 的发布说明`);
    const ids = (await rowsOf(hers.stub, "SELECT id FROM continuations WHERE status = 'waiting'")).map((each) => each.id);
    expect(ids).toHaveLength(2);
    // Authorised: each starts, with its own brief.
    model.replies(...done("开始了"), ...done("开始了"));
    expect((await consent(linkOn(ann.onlyIn(room).at(-1)), ann.account)).status).toBe(200);
    await hers.settle();
    await rest(hers.stub);
    expect((await rowsOf(hers.stub, "SELECT brief FROM tasks ORDER BY created_at")).map((each) => each.brief).sort()).toEqual(["整理发布说明。", "诊断构建。"]);
  });

  it("changes nothing, and sends no card, when asked again while the person has not authorised yet (review of 2de133e, 4)", async () => {
    const ann = someone();
    const { room, hers, request, subject, condition } = await keptOnAuthorisation(ann);
    const cards = ann.onlyIn(room).length;
    await hers.stub.conditionReported("feishu", subject, "nothing-yet");
    await rest(hers.stub);
    expect(await statusOf(hers.stub, request)).toEqual({ status: "waiting", condition });
    expect(ann.onlyIn(room)).toHaveLength(cards);
  });

  it("is not taken up where its time ran out while the tool was being asked, however that came out (review of 83aa27c)", async () => {
    const ann = someone();
    await authorised(ann);
    const { hers, request, subject } = await keptOnLink(ann);
    // Public now, so the look would go ahead; but the look takes longer than the time the request has left.
    world.repos.get(PRIVATE)!.private = false;
    world.gitSlow = 600;
    await runInDurableObject(hers.stub, (_i: unknown, state: DurableObjectState) => void state.storage.sql.exec("UPDATE continuations SET until = ? WHERE id = ?", Date.now() + 200, request));
    // (Replies for a run that carries it on, were it taken up: none should be.)
    const left = model.remaining();
    model.replies(...done("开始看了"));
    try {
      await hers.stub.conditionReported("feishu", subject, "slow");
      await rest(hers.stub);
    } finally {
      world.gitSlow = 0;
      world.repos.get(PRIVATE)!.private = true;
    }
    expect((await statusOf(hers.stub, request)).status).toBe("expired");
    expect(await tasksOf(hers.stub)).toEqual([]);
    model.keep(left);
  }, 20_000);

  /** Cards shown to one person in a chat, in that chat: Feishu's card only they see there. */
  const onlyTo = (room: string, person: ReturnType<typeof someone>) => world.sent.filter((each) => each.to === `only:${room}:${person.openId}` && each.type === "interactive").map((each) => each.content);

  it("shows the asker alone the authorisation card in the group itself, as every connector does: nothing to them elsewhere, and nothing more in the group", async () => {
    const ann = someone();
    const { room, hers } = await keptOnAuthorisation(ann);
    expect(onlyTo(room, ann)).toHaveLength(1);
    expect(JSON.stringify(onlyTo(room, ann)[0])).toContain("github.com/login/oauth/authorize");
    expect(ann.directly("interactive")).toEqual([]);
    expect(hers.cards()).toEqual([]);
    expect(hers.heard().join("\n")).not.toContain("私聊");
  });

  it("puts the card for an issue to be opened as the asker in the same place: in the group, for them alone", async () => {
    const ann = someone();
    const room = `oc_again_${++rooms}`;
    const hers = ann.at(room);
    model.replies([opens(PRIVATE)], [say("")]);
    await hers.says(`在 ${PRIVATE} 提个 issue：重连后消息重复`);
    expect(onlyTo(room, ann)).toHaveLength(1);
    expect(ann.directly("interactive")).toEqual([]);
    expect(hers.cards()).toEqual([]);
  });

  it("takes the asker's press on a push's card, wherever it was shown to them, as their answer to it in the chat it was asked in (review of fc786bc, 2)", async () => {
    const ann = someone();
    const room = `oc_again_${++rooms}`;
    const hers = ann.at(room);
    model.replies([call("hand_over", { worker: "sandbox", title: "看", brief: "看看。", continue_from: null, repository: `https://github.com/${PUBLIC}`, then: null })], [say("")]);
    await hers.says(`看下 ${PUBLIC}`);
    const id = toolOutputs()[0].work_id as string;
    // Its push, put to her alone.
    model.replies([say("")]);
    await hers.stub.taskEvent(id, 1, "needs_input", { id: "q1", source: "proxy", summary: "push to acme/site", resource: PUBLIC, action: "push", refs: [{ ref: "refs/heads/agent/x", old: "a".repeat(40), new: "b".repeat(40) }] });
    await rest(hers.stub);
    const card = world.sent.find((each) => each.to === `only:${room}:${ann.openId}` && each.type === "interactive")!.content;
    const value = card.elements.find((e: any) => e.tag === "action").actions[0].value;
    expect(value.home).toEqual({ chat: room, session: "chat" });
    // Pressed in her own chat with the app (as where a topic's card goes): the press goes to the chat it was asked in.
    const pressed = normalizeCardAction(APP as never, { schema: "2.0", header: { event_id: `press-${room}`, event_type: "card.action.trigger", tenant_key: ORG, app_id: APP.app_id }, event: { operator: { open_id: ann.openId, tenant_key: ORG }, action: { value }, context: { open_chat_id: `oc_${ann.openId}` } } })!;
    expect(pressed.scope).toMatchObject({ kind: "chat", id: room });
    // She says something else in the chat meanwhile: the conversation's place moves there, as ever.
    model.replies([say("")]);
    await hers.says("顺便说一句");
    const before = await rowsOf(hers.stub, "SELECT session_key, target FROM sessions ORDER BY session_key");
    // A press that is not of the card that was sent here (another question's id, or a code that is not this one's): it
    // changes nothing, and wakes nothing (review of 3af64e8, 1).
    const inbox = async () => (await rowsOf(hers.stub, "SELECT COUNT(*) AS n FROM inbox"))[0].n;
    const was = await inbox();
    for (const [n, other] of [{ ...value, q: "ask:99999999-2222-3333-4444-555555555555:1" }, { ...value, code: "ZZZZ" }].entries()) {
      const stray = normalizeCardAction(APP as never, { schema: "2.0", header: { event_id: `stray-${n}-${room}`, event_type: "card.action.trigger", tenant_key: ORG, app_id: APP.app_id }, event: { operator: { open_id: ann.openId, tenant_key: ORG }, action: { value: other }, context: { open_chat_id: `oc_${ann.openId}` } } })!;
      await hers.stub.ingest(stray.event);
    }
    await rest(hers.stub);
    expect(await inbox()).toBe(was);
    expect(await rowsOf(hers.stub, "SELECT session_key, target FROM sessions ORDER BY session_key")).toEqual(before);
    model.replies([call("answer_task", { task_id: id, decision: "allow", reason: "ok" })], [say("")]);
    await hers.stub.ingest(pressed.event);
    await rest(hers.stub);
    const answered = ((await (env as any).TASKS.getByName(id).calls()) as { method: string; args: any }[]).filter((each) => each.method === "answer");
    expect(answered).toEqual([expect.objectContaining({ args: expect.objectContaining({ decision: "allow" }) })]);
    // Where the conversation lives, and where the run that took the press up says things, is the chat's still: not her own chat (review of 3af64e8, 1).
    expect(await rowsOf(hers.stub, "SELECT session_key, target FROM sessions ORDER BY session_key")).toEqual(before);
    // And the run that took the press up says things where the question was asked, by the task's own record of that
    // (not where the conversation has moved to since, nor her own chat) (review of e2db1fa, 2).
    const asked = (await rowsOf(hers.stub, "SELECT target FROM task_where WHERE task_id = ?", id))[0].target;
    const pressRun = (await rowsOf(hers.stub, "SELECT run_id FROM inbox WHERE source_id = ?", pressed.event.source_id))[0].run_id;
    expect((await rowsOf(hers.stub, "SELECT target FROM run_place WHERE run_id = ?", pressRun))[0]?.target).toBe(asked);
  });
});
