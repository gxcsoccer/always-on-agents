/**
 * Review requests in a person's name (RFC #243), github_api reads/writes, and acting-basis invariants (RFC #257).
 */
import { useReviewRequests, useProposalReplies } from "./github-issue-fixtures";
import { assertConnectorParity } from "./assert-connector-parity";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { contentDigest } from "../src/connectors/feishu-content";
import { currentRevisionFeishu, feishuConnector, receiveFeishu } from "../src/connectors/feishu";
import { githubUndo } from "../src/connectors/github-grant";
import { apiAsked, githubApi, githubRead, routeWrite } from "../src/connectors/github-read";
import { scopeName } from "../src/events";
import { call, model, modelCalls, say, wake } from "./helpers";
import { TENANT, CHAT_APP, ORG, APP, PUBLIC, PRIVATE, world, askedByHand, rowsOf, registry, rest, someone, linkOn, consent, toolOutputs, opens, comments, STANDS, reported, done, offered, authorised, setupGithubWorld, useGithubInstallation } from "./github-world";

beforeEach(setupGithubWorld);

assertConnectorParity();

describe("asking for reviews in a person's name, and a timer doing it as whoever set it (RFC #243)", () => {
  const { KEY, URL_, requests, undoes, writesJudged, member, posts, deletes } = useReviewRequests();

  it("asks, as her and once, only those her words allow; and takes back only those it asked", async () => {
    const { ann, group } = await member("oc_rv_direct");
    model.replies([requests({ reviewers: ["bob", "carol"] })], writesJudged({ prs: [5], per_pr_max: 2 }), ...done("请了 bob 和 carol"));
    await group.says(`给 ${PRIVATE}#5 找两个合适的 reviewer`);
    expect(posts()).toHaveLength(1);
    expect(world.tokens.get(posts()[0].bearer)).toMatchObject({ account: ann.account });
    expect(posts()[0].body).toEqual({ reviewers: ["bob", "carol"], team_reviewers: [] });
    expect(toolOutputs(modelCalls.at(-2))[0]).toMatchObject({ done: true, asked: ["bob", "carol"] });
    // Someone else asks dave meanwhile; taking it back takes back only bob and carol.
    askedByHand(KEY, "dave");
    model.replies([undoes()], ...done("撤回了"));
    await group.says(`撤销 ${URL_}`);
    expect(deletes()).toHaveLength(1);
    expect(deletes()[0].body).toEqual({ reviewers: ["bob", "carol"], team_reviewers: [] });
    expect(world.rpulls.get(KEY)!.users).toEqual(["dave"]);
    expect(toolOutputs(modelCalls.at(-2))[0]).toMatchObject({ undone: true });
  });

  it("甲 and 乙: someone else asks 甲 just as it is sent; only 乙 is its own, and only 乙 is taken back", async () => {
    const { group } = await member("oc_rv_jiayi");
    world.duringReviewers = () => {
      world.duringReviewers = undefined;
      askedByHand(KEY, "jia");
    };
    model.replies([requests({ reviewers: ["jia", "yi"] })], writesJudged({ prs: [5] }), ...done("请了"));
    await group.says(`给 ${PRIVATE}#5 请 jia 和 yi review`);
    const said = toolOutputs(modelCalls.at(-2))[0];
    expect(said.asked).toEqual(["yi"]);
    expect(said.note).toContain("@jia was asked by someone else just then");
    model.replies([undoes()], ...done("撤回了"));
    await group.says(`撤销 ${URL_}`);
    expect(deletes()[0].body).toEqual({ reviewers: ["yi"], team_reviewers: [] });
    expect(world.rpulls.get(KEY)!.users).toEqual(["jia"]);
  });

  it("one batch for a pull request in a request: a second call is turned down; and the people and how many are as she said", async () => {
    const { group } = await member("oc_rv_batch");
    model.replies([requests({ reviewers: ["bob"] }, "rv_first"), requests({ reviewers: ["carol"] }, "rv_second")], writesJudged({ prs: [5] }), ...done("好"));
    await group.says(`给 ${PRIVATE}#5 安排 reviewer`);
    const [first, second] = toolOutputs(modelCalls.at(-2));
    expect(first).toMatchObject({ done: true, asked: ["bob"] });
    expect(second.error).toContain("already asked for once in this request");
    expect(posts()).toHaveLength(1);
    // 只请 bob: carol is not hers to ask.
    model.replies([requests({ reviewers: ["carol"] })], writesJudged({ prs: [5], people: { users: ["bob"], teams: [] } }), ...done("不行"));
    await group.says(`给 ${PRIVATE}#5 只请 bob review`);
    expect(toolOutputs(modelCalls.at(-2))[0].error).toContain("only the people they named");
    // 找两个: three is more than she said.
    model.replies([requests({ reviewers: ["bob", "carol", "dave"] })], writesJudged({ prs: [5], per_pr_max: 2 }), ...done("不行"));
    await group.says(`给 ${PRIVATE}#5 找两个 reviewer`);
    expect(toolOutputs(modelCalls.at(-2))[0].error).toContain("at most as many as they said");
    // A condition this cannot keep: nothing, and never without the condition.
    model.replies([requests({ reviewers: ["bob"] })], writesJudged({ condition: "other" }), ...done("做不到"));
    await group.says(`给 ${PRIVATE} 里标了 backend 的 PR 安排 reviewer`);
    expect(toolOutputs(modelCalls.at(-2))[0].error).toContain("cannot be kept here");
    expect(posts()).toHaveLength(1);
  });

  it("stopped by this service's own check: said as not sent, never as GitHub refusing it; GitHub's own refusal said as GitHub's", async () => {
    const { group } = await member("oc_rv_honest");
    // 只说「确认」: their own words this time do not ask for it, so it is stopped here, and nothing reaches GitHub.
    model.replies([requests({ reviewers: ["bob"] })], writesJudged({ asked: "no" }), ...done("没有发出"));
    await group.says("确认");
    const stopped = String(toolOutputs(modelCalls.at(-2))[0].error);
    expect(stopped).toContain("Not sent to GitHub");
    expect(stopped).toContain("GitHub did not refuse anything");
    expect(stopped).toContain("they did not ask for this to be done in their name");
    expect(stopped).toContain("owner/name");
    expect(stopped).toContain("replying to that message");
    expect(stopped).not.toMatch(/GitHub (itself answered|did not take)/);
    expect(posts()).toHaveLength(0);
    // GitHub's own answer, refusing what reached it: said as GitHub's.
    world.duringReviewers = () => {
      world.duringReviewers = undefined;
      world.assignable.delete(`${PRIVATE}:bob`);
    };
    model.replies([requests({ reviewers: ["bob"] })], writesJudged({ prs: [5] }), ...done("GitHub 拒绝了"));
    await group.says(`给 ${PRIVATE}#5 请 bob review`);
    const refused = String(toolOutputs(modelCalls.at(-2))[0].error);
    expect(refused).toContain("GitHub itself answered");
    expect(refused).not.toContain("Not sent to GitHub");
    expect(posts()).toHaveLength(1);
  });

  it("keeps the first invitation when the original request is withdrawn before the second call", async () => {
    const chat = "oc_rv_withdraw_between";
    const { group } = await member(chat);
    world.rpulls.set(`${PRIVATE}#6`, { author: 4242, state: "open", merged: false, users: [], teams: [], reviewed: [], events: [] });
    const input = group.event(`给 ${PRIVATE} 的 #5 #6 只请 bob review`);
    const subject = `feishu:message:${input.source_id}`;
    const brain = scopeName({ tenant: TENANT, kind: "chat", id: chat });
    world.duringReviewers = async () => {
      world.duringReviewers = undefined;
      // The first POST has reached GitHub. Resolve the stub in this hook's own I/O context.
      await (env as any).BRAIN.getByName(brain).revise(subject, Number.MAX_SAFE_INTEGER, true, "");
    };

    model.replies(
      [requests({ number: 5, reviewers: ["bob"] }, "rv_five"), requests({ number: 6, reviewers: ["bob"] }, "rv_six")],
      writesJudged({ prs: [5, 6], people: { users: ["bob"], teams: [] } }),
      ...done("已处理"),
    );
    await group.stub.ingest(input);
    await rest(group.stub);

    const [five, six] = toolOutputs(modelCalls.at(-2));
    expect(five).toMatchObject({ done: true, asked: ["bob"] });
    expect(posts().map((post) => post.path)).toEqual([`/repos/${PRIVATE}/pulls/5/requested_reviewers`]);
    expect(six.error).toContain("taken back or changed");
    expect(six.error).toContain("what was already done stands");
    expect(six.error).toContain("not to be tried again");
    expect(six.error).not.toContain("whole request");
  });

  it("one call out of what she asked is stopped alone: what else was done stands, and is not said as not sent", async () => {
    const { group } = await member("oc_rv_item");
    world.rpulls.set(`${PRIVATE}#6`, { author: 4242, state: "open", merged: false, users: [], teams: [], reviewed: [], events: [] });
    model.replies([requests({ reviewers: ["bob"] }, "rv_five"), requests({ number: 6, reviewers: ["carol"] }, "rv_six")], writesJudged({ prs: [5, 6], people: { users: ["bob"], teams: [] } }), ...done("5 请了 bob"));
    await group.says(`给 ${PRIVATE} 的 #5 #6 只请 bob review`);
    const [five, six] = toolOutputs(modelCalls.at(-2));
    expect(five).toMatchObject({ done: true, asked: ["bob"] });
    const stopped = String(six.error);
    expect(stopped).toContain("Not sent to GitHub");
    expect(stopped).toContain("Only this call was not sent");
    expect(stopped).toContain("do not ask them to allow more");
    expect(stopped).not.toContain("whole request");
    expect(posts()).toHaveLength(1);
  });

  it("all open pull requests, numbers not written, is a scope she may give: the wording asks for no numbers then", async () => {
    const { group } = await member("oc_rv_all");
    model.replies([requests({ reviewers: ["bob"] })], writesJudged({ prs: "all_open", condition: "no_reviewer" }), ...done("请了"));
    await group.says(`给 ${PRIVATE} 所有没有 reviewer 的开放 PR 安排 reviewer`);
    // (The tool is called with condition "none" here, wider than hers: stopped as this call, and the scope is not what is asked for.)
    const out = toolOutputs(modelCalls.at(-2))[0];
    expect(String(out.error)).toContain("Only this call was not sent");
    model.replies([requests({ reviewers: ["bob"], condition: "no_reviewer" })], writesJudged({ prs: "all_open", condition: "no_reviewer" }), ...done("请了"));
    await group.says(`给 ${PRIVATE} 所有没有 reviewer 的开放 PR 安排 reviewer`);
    expect(toolOutputs(modelCalls.at(-2))[0]).toMatchObject({ done: true, asked: ["bob"] });
  });

  it("a request never answered is not said to be asked, and is never taken back", async () => {
    const { group } = await member("oc_rv_lost");
    world.dropReviewerAnswers = 1;
    model.replies([requests({ reviewers: ["bob"] })], writesJudged({ prs: [5] }), ...done("不确定"));
    await group.says(`给 ${PRIVATE}#5 请 bob review`);
    expect(toolOutputs(modelCalls.at(-2))[0].error).toContain("could not be confirmed whether reviews were asked for");
    // (GitHub did take it.) Taken back: nothing of it is the request's own, so nothing is sent.
    expect(world.rpulls.get(KEY)!.users).toEqual(["bob"]);
    model.replies([undoes()], ...done("没有可撤的"));
    await group.says(`撤销 ${URL_}`);
    expect(deletes()).toHaveLength(0);
    expect(world.rpulls.get(KEY)!.users).toEqual(["bob"]);
  });

  describe("authorised as a trusted colleague would be (docs/design/writes-like-a-colleague.zh-CN.md)", () => {
    const { proposes, nulls, fromProposal, carries, lastSent } = useProposalReplies({ requests });

    it("给 aoa 的 PR 安排合适的 reviewer: done in one turn, in the repository the model resolves; told what was done and how to take it back (§5.1; RFC #257 §24.2)", async () => {
      const { group } = await member("oc_col_prod");
      model.replies(...done("好的"));
      await group.says(`我们最近在看 ${PRIVATE}`);
      model.replies([requests({ reviewers: ["bob"], condition: "no_reviewer" })], writesJudged({ repo: PRIVATE, prs: "all_open", condition: "no_reviewer" }), ...done("已请 bob review，要撤回说「撤销」"));
      await group.says("给 core 的 PR 安排合适的 reviewer");
      expect(posts()).toHaveLength(1);
      expect(posts()[0].body).toEqual({ reviewers: ["bob"], team_reviewers: [] });
      const said = toolOutputs(modelCalls.at(-2))[0];
      expect(said).toMatchObject({ done: true, asked: ["bob"] });
      expect(said.note).toContain("撤销");
      // What it rests on is held: her request (the message that once wrote the repository out is no longer a condition).
      const writes = (await rowsOf(group.stub, "SELECT value FROM meta WHERE key LIKE 'writes:%'")).map((each: any) => JSON.parse(each.value));
      expect(writes.at(-1).marks).toHaveLength(1);
    });

    it("acceptance (RFC #257 §24.3, 7): of a proposal on two pull requests she accepts one; only that one is asked, as shown, as her", async () => {
      const { ann, group } = await member("oc_col_one");
      world.rpulls.set(`${PRIVATE}#6`, { author: 4242, state: "open", merged: false, users: [], teams: [], reviewed: [], events: [] });
      model.replies([proposes({ reviewers: ["bob"] }, "rv_two"), proposes({ number: 6, reviewers: ["carol"] }, "rv_two_b")], [carries("proposal_rv_two")], [say("")]);
      await group.says(`给 ${PRIVATE} 的 PR 看看谁 review 合适`);
      const proposal = lastSent();
      expect(JSON.stringify(world.sent.at(-1))).toContain("2. acme/core #6");
      const keepSecond = writesJudged({ via: "accepted_proposal", keep: [{ item: 2, users: ["carol"], teams: [] }], repo: PRIVATE });
      // The first, which she did not keep: not asked.
      model.replies([fromProposal("proposal_rv_two", 1)], keepSecond, ...done("不行"));
      await group.replies(proposal, "只要第二个");
      expect(posts()).toHaveLength(0);
      // The second: asked once, as her, on #6, exactly as shown.
      model.replies([fromProposal("proposal_rv_two", 2)], keepSecond, ...done("已请"));
      await group.replies(proposal, "只要第二个");
      expect(posts()).toHaveLength(1);
      expect(posts()[0].path).toContain("/pulls/6/");
      expect(posts()[0].body).toEqual({ reviewers: ["carol"], team_reviewers: [] });
      expect(world.tokens.get(posts()[0].bearer)).toMatchObject({ account: ann.account });
    });

    it("好，只处理还没人评审的 PR, to a proposal with no condition: held to as she said it, in plain words (RFC #257 §24.3 condition 4)", async () => {
      const { group } = await member("oc_col_cond");
      model.replies([proposes({ reviewers: ["bob"] }, "rv_cond")], [carries("proposal_rv_cond")], [say("")]);
      await group.says(`给 ${PRIVATE} 的 PR 看看谁 review 合适`);
      const proposal = lastSent();
      // #5 has someone reviewing it by now.
      world.rpulls.set(KEY, { ...world.rpulls.get(KEY)!, users: [{ login: "carol", id: 77 }] as never });
      model.replies([fromProposal("proposal_rv_cond", 1)], writesJudged({ via: "accepted_proposal", keep: "all", repo: PRIVATE, condition: "no_reviewer" }), ...done("好"));
      await group.replies(proposal, "好，只处理还没人评审的 PR");
      expect(posts()).toHaveLength(0);
    });

    it("a reminder proposes nothing on a repository that has taken over the name it was set to read: paused, and its setter asked (#256 R7.2)", async () => {
      const { group } = await member("oc_col_remind_moved");
      model.replies([call("set_timer", { delay_seconds: 60, note: "看看没有 reviewer 的 PR", repeat_every_seconds: 86_400, stop_after_reminding: null, reads: [PRIVATE], acts: [] })], [say("")]);
      await group.says(`每天看看 ${PRIVATE} 没有 reviewer 的 PR`);
      // Renamed away, and another repository now goes by its name.
      world.repos.set(PRIVATE, { ...world.repos.get(PRIVATE)!, id: 9_102 });
      const before = modelCalls.length;
      model.replies([proposes({ reviewers: ["bob"] }, "rv_moved")], [say("")]);
      await rowsOf(group.stub, "UPDATE timers SET due_at = ? WHERE status = 'active'", Date.now() - 1);
      await rest(group.stub);
      expect(String(toolOutputs(modelCalls[before + 1])[0].error)).toContain("now means another repository");
      expect(await rowsOf(group.stub, "SELECT id FROM proposals")).toEqual([]);
      expect(await rowsOf(group.stub, "SELECT key FROM meta WHERE key LIKE 'reminder_pause:%'")).toHaveLength(1);
      expect(posts()).toHaveLength(0);
    });

    it("a reminder that reads in her name proposes the reviewers it suggests; she accepts by replying, and another's 按你的建议 writes nothing (#256 R7.2)", async () => {
      const { group } = await member("oc_col_remind");
      const bo = someone();
      // A reminder to read, set in her name; nothing to write.
      model.replies([call("set_timer", { delay_seconds: 60, note: "看看没有 reviewer 的 PR", repeat_every_seconds: 86_400, stop_after_reminding: null, reads: [PRIVATE], acts: [] })], [say("")]);
      await group.says(`每天看看 ${PRIVATE} 没有 reviewer 的 PR`);
      // It fires, and suggests: a proposal, nothing asked; not on a repository it does not read in her name.
      const before = modelCalls.length;
      model.replies([proposes({ reviewers: ["bob"] }, "rv_remind"), requests({ repo: PUBLIC, reviewers: ["bob"], propose: true }, "rv_remind_x")], [carries("proposal_rv_remind", "#5 还没有 reviewer，建议：")], [say("")]);
      await rowsOf(group.stub, "UPDATE timers SET due_at = ? WHERE status = 'active'", Date.now() - 1);
      await rest(group.stub);
      expect(offered(modelCalls[before])).toContain("github_request_reviewers");
      expect(toolOutputs(modelCalls[before + 1])[0]).toMatchObject({ proposed: true });
      expect(String(toolOutputs(modelCalls[before + 1])[1].error)).toContain("only on the repositories it reads");
      expect(posts()).toHaveLength(0);
      const proposal = lastSent();
      expect(JSON.stringify(world.sent.at(-1))).toContain("1. acme/core #5");
      // Someone else replies 按你的建议: nothing written, and not taken as a request of his own.
      // (Turned down before anything is judged: nothing of his words is read for what to write.)
      model.replies([fromProposal("proposal_rv_remind", 1)], ...done("不行"));
      await bo.at("oc_col_remind").replies(proposal, "按你的建议分配 reviewer");
      expect(String(toolOutputs(modelCalls.at(-2))[0].error)).toContain("a proposal made to someone else");
      expect(posts()).toHaveLength(0);
      // She replies: carried out as shown.
      model.replies([fromProposal("proposal_rv_remind", 1)], writesJudged({ via: "accepted_proposal", keep: "all", repo: PRIVATE }), ...done("已请"));
      await group.replies(proposal, "按你的建议分配 reviewer");
      expect(posts()).toHaveLength(1);
      expect(posts()[0].body).toEqual({ reviewers: ["bob"], team_reviewers: [] });
    });

    it("a proposal she accepts by replying to it: carried out from the record, as the system showed it, the model given its items (§5.2, §5.4, §5.10)", async () => {
      const { group } = await member("oc_col_prop");
      model.replies([proposes({ reviewers: ["bob"] }, "rv_p"), proposes({ reviewers: ["carol"] }, "rv_p2")], [carries("proposal_rv_p")], [say("")]);
      await group.says(`给 ${PRIVATE} 的 PR 看看谁 review 合适`);
      expect(posts()).toHaveLength(0);
      const proposal = lastSent();
      // Merged by pull request under one condition: one item, both people.
      expect(JSON.stringify(world.sent.at(-1))).toContain("1. acme/core #5");
      expect(JSON.stringify(world.sent.at(-1))).toContain("bob、carol");
      // (Kept restricted here, as a turn that went by private access is: the model sees a placeholder for its words.)
      expect(await rowsOf(group.stub, "SELECT restricted FROM said ORDER BY outbox_id DESC LIMIT 1")).toEqual([{ restricted: 1 }]);
      // A part of the list typed anew: turned down (one batch for the pull request would leave the rest out).
      model.replies([requests({ reviewers: ["bob"] })], writesJudged({ via: "accepted_proposal", keep: "all", repo: PRIVATE }), ...done("不行"));
      await group.replies(proposal, "确认");
      expect(String(toolOutputs(modelCalls.at(-2))[0].error)).toContain("exactly those of the proposal");
      expect(posts()).toHaveLength(0);
      // From the record: the model is given the proposal's items, and names only it and the number.
      const before = modelCalls.length;
      model.replies([fromProposal("proposal_rv_p", 1)], writesJudged({ via: "accepted_proposal", keep: "all", repo: PRIVATE }), ...done("已请"));
      await group.replies(proposal, "好");
      const given = JSON.stringify(modelCalls[before]);
      expect(given).toContain("carried your proposal proposal_rv_p");
      expect(given).toContain("1. acme/core #5: bob, carol");
      expect(posts()).toHaveLength(1);
      expect(posts()[0].body).toEqual({ reviewers: ["bob", "carol"], team_reviewers: [] });
      // Her next message, about something else: the list is not given again.
      const after = modelCalls.length;
      model.replies(...done("好的"));
      await group.says("谢谢");
      expect(JSON.stringify(modelCalls.slice(after))).not.toContain("carried your proposal");
    });

    it("the same number in two repositories: each item carried out as it was shown, by its number; proposing and carrying out at once is refused (review on 3a7f5d6)", async () => {
      const { ann, group } = await member("oc_col_two");
      world.repos.set(PUBLIC, { ...world.repos.get(PUBLIC)!, members: [ann.account] });
      world.rpulls.set(`${PUBLIC}#5`, { author: 4242, state: "open", merged: false, users: [], teams: [], reviewed: [], events: [] });
      world.assignable.add(`${PUBLIC}:carol`);
      model.replies([proposes({ reviewers: ["bob"] }, "rv_t1"), proposes({ repo: PUBLIC, reviewers: ["carol"] }, "rv_t2")], [carries("proposal_rv_t1")], [say("")]);
      await group.says(`给 ${PRIVATE} 和 ${PUBLIC} 的 PR 看看谁合适`);
      const proposal = lastSent();
      // Both modes at once: refused before anything.
      // (Refused before anything is judged.)
      model.replies([call("github_request_reviewers", { ...nulls, from_proposal: "proposal_rv_t1", item: 1, propose: true })], ...done("不行"));
      await group.replies(proposal, "确认");
      expect(String(toolOutputs(modelCalls.at(-2))[0].error)).toContain("not both");
      expect(posts()).toHaveLength(0);
      model.replies([fromProposal("proposal_rv_t1", 1, "rv_one"), fromProposal("proposal_rv_t1", 2, "rv_two")], writesJudged({ via: "accepted_proposal", keep: "all", repo: PRIVATE }), ...done("两项都请了"));
      await group.replies(proposal, "两项都执行");
      expect(posts().map((each) => [each.path, each.body.reviewers])).toEqual([[`/repos/${PRIVATE}/pulls/5/requested_reviewers`, ["bob"]], [`/repos/${PUBLIC}/pulls/5/requested_reviewers`, ["carol"]]]);
    });


    it("a proposal: redrawn under another condition before it is sent; at most 10 a pull request, 20 pull requests (§4)", async () => {
      const { group } = await member("oc_col_limits");
      const many = Array.from({ length: 11 }, (_, i) => `p${i}`);
      model.replies([proposes({ reviewers: ["bob"] }, "rv_c1"), proposes({ reviewers: ["carol"], condition: "no_reviewer" }, "rv_c2"), proposes({ reviewers: many.slice(0, 10), condition: "no_reviewer" }, "rv_c3")], [carries("proposal_rv_c1")], [say("")]);
      await group.says(`给 ${PRIVATE} 的 PR 看看谁合适`);
      const [, redrawn, over] = toolOutputs(modelCalls.at(-2));
      expect(redrawn).toMatchObject({ proposed: true, items: 1, replaced: { users: ["bob"], teams: [], condition: "none" } });
      expect(String(over.error)).toContain("more than 10");
      expect(JSON.stringify(world.sent.at(-1))).toContain("请 carol review（仅当还没有 reviewer）");
      expect(JSON.stringify(world.sent.at(-1))).not.toContain("bob");
    });

    it("a plain message she replies to proves the repository, and nothing else (§5.12)", async () => {
      const { group } = await member("oc_col_parent");
      model.replies(...done(`你说的是 ${PRIVATE} 吧`));
      await group.says("那个仓库最近怎么样");
      const plain = lastSent();
      // 好 alone: no action of hers to inherit.
      model.replies([requests({ reviewers: ["bob"] })], writesJudged({ asked: "no", repo: PRIVATE }), ...done("没做"));
      await group.replies(plain, "好");
      expect(posts()).toHaveLength(0);
      model.replies([requests({ reviewers: ["bob"] })], writesJudged({ repo: PRIVATE }), ...done("请了"));
      await group.replies(plain, "给这个仓库的开放 PR 安排 reviewer");
      expect(posts()).toHaveLength(1);
    });

    it("of an ordinary message replied to, only the repositories it names reach the judgement; and what is held is that very message (review on 49eb073)", async () => {
      const { group } = await member("oc_col_input");
      model.replies(...done(`${PRIVATE} 的 PR 可以请 @dave 和 @eve 看看`));
      await group.says("看看那个仓库");
      const plain = lastSent();
      const before = modelCalls.length;
      model.replies([requests({ reviewers: ["bob"] })], writesJudged({ repo: PRIVATE }), ...done("请了"));
      await group.replies(plain, "给这个仓库的开放 PR 安排 reviewer");
      const judged = modelCalls.slice(before).map((each) => JSON.stringify(each)).find((each) => each.includes("replied_to_names_repositories"));
      expect(judged).toBeDefined();
      expect(judged).not.toContain("dave");
      expect(judged).not.toContain("可以请");
      const writes = (await rowsOf(group.stub, "SELECT value FROM meta WHERE key LIKE 'writes:%'")).map((each: any) => JSON.parse(each.value));
      expect(writes.at(-1).marks.map((each: any) => each.subject)).toContain(`feishu:message:${plain}`);
      expect(posts()).toHaveLength(1);
    });

    it("a repository this organisation has not connected, or that cannot be told just now: no authorisation asked for, nothing kept waiting (§5.16b)", async () => {
      const ann = someone();
      world.repos.set(PRIVATE, { ...world.repos.get(PRIVATE)!, members: [ann.account] });
      const group = ann.at("oc_col_unconnected");
      world.reposDown = true;
      model.replies([requests({ reviewers: ["bob"] })], writesJudged({ prs: [5] }), ...done("暂时无法确认"));
      await group.says(`给 ${PRIVATE}#5 请 bob review`);
      world.reposDown = false;
      expect(String(toolOutputs(modelCalls.at(-2))[0].error)).toContain("could not be confirmed");
      model.replies([requests({ repo: "other/elsewhere", reviewers: ["bob"] })], writesJudged({ repo: "other/elsewhere", prs: [5] }), ...done("没连接"));
      await group.says("给 other/elsewhere#5 请 bob review");
      expect(String(toolOutputs(modelCalls.at(-2))[0].error)).toContain("not one this organisation has connected");
      expect(await rowsOf(group.stub, "SELECT id FROM continuations")).toEqual([]);
      expect(ann.directly("interactive")).toEqual([]);
      expect(posts()).toHaveLength(0);
    });

    it("只给 #5 holds against a judgement that says all of them; 除了 #5 is never an allowance (§5.13, §5.17; RFC #257 §24.3 condition 4)", async () => {
      const { group } = await member("oc_col_rote");
      const limit = (more: Record<string, unknown>) => ({ only_prs: [], only_users: [], only_teams: [], exclude_prs: [], exclude_users: [], exclude_teams: [], none: false, ...more });
      model.replies([requests({ number: 6, reviewers: ["bob"] })], writesJudged({ prs: "all_open", limit: limit({ only_prs: [5] }) }), ...done("不行"));
      await group.says(`给 ${PRIVATE} 只给 #5 安排 reviewer`);
      expect(String(toolOutputs(modelCalls.at(-2))[0].error)).toContain("not one they asked for this on");
      model.replies([requests({ number: 5, reviewers: ["bob"] })], writesJudged({ prs: "all_open", limit: limit({ exclude_prs: [5] }) }), ...done("不行"));
      await group.says(`给 ${PRIVATE} 的开放 PR 安排 reviewer，除了 #5`);
      expect(posts()).toHaveLength(0);
      // A judgement whose limits are missing, or not as asked (a number no pull request has): no answer, never unlimited.
      for (const bad of [{ limit: undefined }, { limit: limit({ only_prs: [0] }) }, { limit: { only_prs: [5] } }]) {
        model.replies([requests({ number: 5, reviewers: ["bob"] })], writesJudged({ prs: "all_open", ...bad }), ...done("不行"));
        await group.says(`给 ${PRIVATE} 只给 #5 安排 reviewer`);
        expect(posts()).toHaveLength(0);
      }
      // (Names in them as GitHub's are compared: " @Bob " is bob, and never asked.)
      model.replies([requests({ number: 5, reviewers: ["bob"] })], writesJudged({ prs: "all_open", limit: limit({ exclude_users: [" @Bob "] }) }), ...done("不行"));
      await group.says(`给 ${PRIVATE} 的 PR 安排 reviewer，别请 @bob`);
      expect(posts()).toHaveLength(0);
      // (And with them as asked: done, on #5.)
      model.replies([requests({ number: 5, reviewers: ["bob"] })], writesJudged({ prs: "all_open", limit: limit({ only_prs: [5] }) }), ...done("好"));
      await group.says(`给 ${PRIVATE} 只给 #5 安排 reviewer`);
      expect(posts()).toHaveLength(1);
    });

    it("accepted before she authorised, the proposal taken back while it waits: once she authorises, nothing is asked; carried on as bound, not judged again (§5.15)", async () => {
      const ann = someone();
      world.repos.set(PRIVATE, { ...world.repos.get(PRIVATE)!, members: [ann.account] });
      world.rpulls.set(KEY, { author: 4242, state: "open", merged: false, users: [], teams: [], reviewed: [], events: [] });
      world.assignable.add(`${PRIVATE}:bob`);
      const group = ann.at("oc_col_wait");
      model.replies([proposes({ reviewers: ["bob"] }, "rv_w")], [carries("proposal_rv_w")], [say("")]);
      await group.says(`给 ${PRIVATE} 的 PR 看看谁合适`);
      const proposal = lastSent();
      model.replies([requests({ reviewers: ["bob"] })], writesJudged({ via: "accepted_proposal", keep: "all", repo: PRIVATE }), [say("")]);
      await group.replies(proposal, "确认");
      expect(toolOutputs(modelCalls.at(-1))[0]).toMatchObject({ waiting: true });
      const kept = JSON.parse((await rowsOf(group.stub, "SELECT events FROM continuations WHERE status = 'waiting'"))[0].events);
      expect(kept.writes.tuples).toEqual([expect.objectContaining({ prs: [5], exact: true, people: { users: ["bob"], teams: [] } })]);
      const subject = (await rowsOf(group.stub, "SELECT said_subject FROM proposals WHERE id = 'proposal_rv_w'"))[0].said_subject;
      await rowsOf(group.stub, "INSERT OR REPLACE INTO revisions (subject, revision, deleted, holder) VALUES (?, 1, 1, '')", subject);
      model.replies(...done("撤回了，没做"));
      const card = ann.onlyIn("oc_col_wait").at(-1) ?? ann.directly("interactive").at(-1);
      expect((await consent(linkOn(card), ann.account)).status).toBe(200);
      await group.settle();
      expect(posts()).toHaveLength(0);
    });

    it("the repository going by that name is another by the time she authorises: nothing is asked (§5.16)", async () => {
      const ann = someone();
      world.repos.set(PRIVATE, { ...world.repos.get(PRIVATE)!, members: [ann.account] });
      world.rpulls.set(KEY, { author: 4242, state: "open", merged: false, users: [], teams: [], reviewed: [], events: [] });
      world.assignable.add(`${PRIVATE}:bob`);
      const group = ann.at("oc_col_replaced");
      model.replies([requests({ reviewers: ["bob"] })], writesJudged({ prs: [5] }), [say("")]);
      await group.says(`给 ${PRIVATE}#5 请 bob review`);
      expect(toolOutputs(modelCalls.at(-1))[0]).toMatchObject({ waiting: true });
      world.repos.set(PRIVATE, { ...world.repos.get(PRIVATE)!, id: 999 });
      model.replies(...done("没做"));
      const card = ann.onlyIn("oc_col_replaced").at(-1) ?? ann.directly("interactive").at(-1);
      expect((await consent(linkOn(card), ann.account)).status).toBe(200);
      await group.settle();
      expect(posts()).toHaveLength(0);
    });

    it("carried on once she authorises, its last check not confirmable just now: put off and waiting again, not ended; taken up again later by itself, and asked once (RFC #257 §4.3)", async () => {
      const ann = someone();
      world.repos.set(PRIVATE, { ...world.repos.get(PRIVATE)!, members: [ann.account] });
      world.rpulls.set(KEY, { author: 4242, state: "open", merged: false, users: [], teams: [], reviewed: [], events: [] });
      world.assignable.add(`${PRIVATE}:bob`);
      const group = ann.at("oc_col_not_yet");
      model.replies([requests({ reviewers: ["bob"] })], writesJudged({ prs: [5] }), [say("")]);
      await group.says(`给 ${PRIVATE}#5 请 bob review`);
      expect(toolOutputs(modelCalls.at(-1))[0]).toMatchObject({ waiting: true });
      // Carried on once she authorises: everything read for it, and then, at its last check, whether she is still in the
      // chat cannot be found out just now (the chat's members not to be had from the moment the pull request is read).
      world.readHook = (path) => {
        if (path.toLowerCase().endsWith(`/repos/${PRIVATE}/pulls/5`.toLowerCase())) world.membersDown = true;
        return undefined;
      };
      try {
        const card = ann.onlyIn("oc_col_not_yet").at(-1) ?? ann.directly("interactive").at(-1);
        expect((await consent(linkOn(card), ann.account)).status).toBe(200);
        await group.settle();
        expect(posts()).toHaveLength(0);
        // Put off, not ended: waiting again, to be looked at a little later.
        const kept = (await rowsOf(group.stub, "SELECT id, status, check_at FROM continuations ORDER BY created_at DESC LIMIT 1"))[0];
        expect(kept.status).toBe("waiting");
        expect(kept.check_at).toBeGreaterThan(Date.now());
        // The chat answering again, and its time come: the runner takes it up again by itself, and bob is asked once.
        world.readHook = undefined;
        world.membersDown = false;
        await rowsOf(group.stub, "UPDATE continuations SET check_at = 1 WHERE id = ?", kept.id);
        model.replies(...done("请了"));
        await wake(group.stub);
        await group.settle();
        expect(posts()).toHaveLength(1);
        expect(posts()[0].body).toEqual({ reviewers: ["bob"], team_reviewers: [] });
        // And never again.
        await wake(group.stub);
        await group.settle();
        expect(posts()).toHaveLength(1);
      } finally {
        world.readHook = undefined;
        world.membersDown = false;
      }
    });
  });

  it("a timer set to ask for reviews, as its setter's words bind it, says so when set, does it when it fires, and says it did", async () => {
    const { group } = await member("oc_rv_timer");
    const sets = (acts: unknown[]) => call("set_timer", { delay_seconds: 60, note: "看看没有 reviewer 的 PR，安排合适的 reviewer", repeat_every_seconds: null, stop_after_reminding: null, reads: [], acts });
    model.replies([sets([{ action: "request_reviewers", repo: PRIVATE }])], writesJudged({ condition: "no_reviewer", when: "when_it_fires" }), [say("")]);
    await group.says(`1 分钟后，看看 ${PRIVATE} 没有 reviewer 的 PR，安排合适的 reviewer`);
    const d = JSON.parse((await rowsOf(group.stub, "SELECT delegation FROM timers ORDER BY created_at DESC LIMIT 1"))[0].delegation);
    expect(d.writes).toEqual([expect.objectContaining({ action: "request_reviewers", repo: PRIVATE, repo_id: 102, prs: "all_open", condition: "no_reviewer", people: null })]);
    expect(group.heard().some((each) => each.includes("请求 review") && each.includes(PRIVATE))).toBe(true);
    // It fires: the write is offered (nothing else that writes), done as her, and said by the system.
    model.replies([requests({ reviewers: ["bob"], condition: "no_reviewer" })], ...done("安排好了"));
    await rowsOf(group.stub, "UPDATE timers SET due_at = ? WHERE status = 'active'", Date.now() - 1);
    await rest(group.stub);
    expect(offered(modelCalls.at(-2))).toContain("github_request_reviewers");
    expect(offered(modelCalls.at(-2))).not.toContain("github_create_issue");
    expect(posts()).toHaveLength(1);
    expect(group.heard().some((each) => each.includes("已用设置人的 GitHub 授权") && each.includes("@bob"))).toBe(true);
  });

  it("a timer's write is done as the account it was set with: a new giving of the same account does it; another account, or one kept without its account, asks nothing (RFC #257 §24.5)", async () => {
    const { ann, group } = await member("oc_rv_timer_account");
    const sets = (acts: unknown[]) => call("set_timer", { delay_seconds: 60, note: "安排 reviewer", repeat_every_seconds: 86_400, stop_after_reminding: null, reads: [], acts });
    model.replies([sets([{ action: "request_reviewers", repo: PRIVATE }])], writesJudged({ when: "when_it_fires" }), [say("")]);
    await group.says(`每天给 ${PRIVATE} 的 PR 安排 reviewer`);
    const d = JSON.parse((await rowsOf(group.stub, "SELECT delegation FROM timers ORDER BY created_at DESC LIMIT 1"))[0].delegation);
    expect(d.writes[0].basis).toMatchObject({ kind: "personal", account: ann.account });
    const grant = await ann.grant();
    const regive = (change: (kept: any) => any) => runInDurableObject(grant, async (_i: unknown, state: DurableObjectState) => state.storage.put("grant", change(await state.storage.get<any>("grant"))));
    const firing = async (reply: string) => {
      model.replies([requests({ reviewers: ["bob"] })], ...done(reply));
      await rowsOf(group.stub, "UPDATE timers SET due_at = ? WHERE status = 'active'", Date.now() - 1);
      await rest(group.stub);
    };
    // A new giving of the same account: done.
    await regive((kept) => ({ ...kept, generation: kept.generation + 1, grant: { ...kept.grant, mark: "given-anew" } }));
    await firing("安排好了");
    expect(posts()).toHaveLength(1);
    // Another account: nothing.
    world.rpulls.set(KEY, { author: 4242, state: "open", merged: false, users: [], teams: [], reviewed: [], events: [] });
    await regive((kept) => ({ ...kept, grant: { ...kept.grant, account: ann.account + 1000, mark: "another" } }));
    await firing("没做");
    expect(posts()).toHaveLength(1);
    // Kept as before what it does was kept with its account: nothing, and set again, said once.
    await regive((kept) => ({ ...kept, grant: { ...kept.grant, account: ann.account } }));
    await rowsOf(group.stub, "UPDATE timers SET delegation = json_remove(delegation, '$.writes[0].basis')");
    await firing("没做");
    expect(posts()).toHaveLength(1);
    expect(group.heard().some((each) => each.includes("没有记下用设置人的哪个账号"))).toBe(true);
  });

  it("a timer's write goes by the repository it was set for: another by that name, or one kept without its id, asks nothing, and says so once (§5.8, §5.20)", async () => {
    const { group } = await member("oc_rv_timer_id");
    const sets = (acts: unknown[]) => call("set_timer", { delay_seconds: 60, note: "安排 reviewer", repeat_every_seconds: 86_400, stop_after_reminding: null, reads: [], acts });
    model.replies([sets([{ action: "request_reviewers", repo: PRIVATE }])], writesJudged({ when: "when_it_fires" }), [say("")]);
    await group.says(`每天给 ${PRIVATE} 的 PR 安排 reviewer`);
    world.repos.set(PRIVATE, { ...world.repos.get(PRIVATE)!, id: 777 });
    model.replies([requests({ reviewers: ["bob"] })], ...done("没做"));
    await rowsOf(group.stub, "UPDATE timers SET due_at = ? WHERE status = 'active'", Date.now() - 1);
    await rest(group.stub);
    expect(posts()).toHaveLength(0);
    expect(group.heard().some((each) => each.includes("已经不是设置提醒时的那一个"))).toBe(true);
    // Kept as before ids were: nothing, and set again.
    world.repos.set(PRIVATE, { ...world.repos.get(PRIVATE)!, id: 102 });
    const row = (await rowsOf(group.stub, "SELECT id, delegation FROM timers WHERE status = 'active'"))[0];
    const d = JSON.parse(row.delegation);
    for (const each of d.writes) delete each.repo_id;
    await rowsOf(group.stub, "UPDATE timers SET delegation = ? WHERE id = ?", JSON.stringify(d), row.id);
    model.replies([requests({ reviewers: ["bob"] })], ...done("没做"));
    await rowsOf(group.stub, "UPDATE timers SET due_at = ? WHERE status = 'active'", Date.now() - 1);
    await rest(group.stub);
    expect(posts()).toHaveLength(0);
    expect(group.heard().some((each) => each.includes("没有记下是哪个仓库"))).toBe(true);
    model.keep(0);
  });

  it("a timer's write lapses with the message it rests on, and its reading does not depend on it; nor does a wider call get through", async () => {
    const { group } = await member("oc_rv_timer_gone");
    const sets = (acts: unknown[]) => call("set_timer", { delay_seconds: 60, note: "安排 reviewer", repeat_every_seconds: 86_400, stop_after_reminding: null, reads: [], acts });
    model.replies([sets([{ action: "request_reviewers", repo: PRIVATE }])], writesJudged({ condition: "no_reviewer", when: "when_it_fires" }), [say("")]);
    await group.says(`每天给 ${PRIVATE} 没有 reviewer 的 PR 安排 reviewer`);
    // Wider than she said (no condition): turned down, said once by the system.
    model.replies([requests({ reviewers: ["bob"], condition: "none" })], ...done("不行"));
    await rowsOf(group.stub, "UPDATE timers SET due_at = ? WHERE status = 'active'", Date.now() - 1);
    await rest(group.stub);
    expect(posts()).toHaveLength(0);
    // The message it rests on is taken back: the write is no longer offered, and nothing is asked.
    const d = JSON.parse((await rowsOf(group.stub, "SELECT delegation FROM timers ORDER BY created_at DESC LIMIT 1"))[0].delegation);
    for (const mark of d.writes[0].marks) await rowsOf(group.stub, "INSERT OR REPLACE INTO revisions (subject, revision, deleted, holder) VALUES (?, ?, 1, ?)", mark.subject, mark.revision + 1, mark.holder);
    const before = modelCalls.length;
    model.replies(...done("没事"));
    await rowsOf(group.stub, "UPDATE timers SET due_at = ? WHERE status = 'active'", Date.now() - 1);
    await rest(group.stub);
    const fired = modelCalls.slice(before);
    expect(fired.every((each) => !offered(each).includes("github_request_reviewers"))).toBe(true);
    expect(posts()).toHaveLength(0);
    model.keep(0);
  });

  it("one who may only triage may ask; one who may not, may not; and a closed pull request is not asked about", async () => {
    const { ann, group } = await member("oc_rv_triage");
    world.repos.set(PRIVATE, { ...world.repos.get(PRIVATE)!, members: [] });
    world.triagers.add(`${PRIVATE}:${ann.account}`);
    model.replies([requests({ reviewers: ["bob"] })], writesJudged({ prs: [5] }), ...done("好"));
    await group.says(`给 ${PRIVATE}#5 请 bob review`);
    expect(posts()).toHaveLength(1);
    world.triagers.clear();
    model.replies([requests({ reviewers: ["carol"] })], writesJudged({ prs: [5] }), ...done("不行"));
    await group.says(`给 ${PRIVATE}#5 请 carol review`);
    expect(toolOutputs(modelCalls.at(-2))[0].error).toContain("may not ask for reviews");
    world.repos.set(PRIVATE, { ...world.repos.get(PRIVATE)!, members: [ann.account] });
    world.rpulls.get(KEY)!.state = "closed";
    model.replies([requests({ reviewers: ["carol"] })], writesJudged({ prs: [5] }), ...done("关了"));
    await group.says(`给 ${PRIVATE}#5 请 carol review`);
    expect(toolOutputs(modelCalls.at(-2))[0].error).toContain("is closed");
    expect(posts()).toHaveLength(1);
  });

  it("one never answered ends uncertain once it can no longer be told apart: never sent again, never taken back; and a full room is let go of", async () => {
    const { ann, group } = await member("oc_rv_uncertain");
    world.dropReviewerAnswers = 1;
    model.replies([requests({ reviewers: ["bob"] }, "rv_lost")], writesJudged({ prs: [5] }), ...done("不确定"));
    await group.says(`给 ${PRIVATE}#5 请 bob review`);
    const grant = await ann.grant();
    // Past the time it could still land, read whole: bob is there, so it may have been this; uncertain, for good.
    await runInDurableObject(grant, async (_i: unknown, state: DurableObjectState) => {
      const op = await state.storage.get<any>("op:rv_lost");
      await state.storage.put("op:rv_lost", { ...op, sent_at: Date.now() - 10 * 60_000 });
    });
    const again = await grant.requestReviewers("rv_lost", "x", { repo: PRIVATE, repo_id: 102, number: 5, users: ["bob"], teams: [], condition: "none", brain: "b" }, async () => "yes");
    expect(again).toEqual({ state: "uncertain" });
    expect(posts()).toHaveLength(1);
    expect(await grant.requestReviewers("rv_lost", "x", { repo: PRIVATE, repo_id: 102, number: 5, users: ["bob"], teams: [], condition: "none", brain: "b" }, async () => "yes")).toEqual({ state: "uncertain" });
    // The room: thirty settled long ago are let go, each leaving its receipt; thirty still to be taken back are not.
    await runInDurableObject(grant, async (_i: unknown, state: DurableObjectState) => {
      const long = Date.now() - 10 * 3_600_000;
      for (let i = 0; i < 30; i++) await state.storage.put(`op:old_${i}`, { kind: "reviewers", repo: PRIVATE, repo_id: 102, number: 5, private: false, title: "", body: "", pull: { number: 5, url: URL_ }, rv: { asked: { users: ["x"], teams: [] }, condition: "none", batch: `old${i}`, attributed: { users: {}, teams: {} }, nothing: "none_left" }, log: "confirmed", stage: "posted", created_at: long, deadline: long, generation: 1, account: ann.account, mark: "m", brain: "b", v: 2 });
      await state.storage.delete("op:rv_lost");
    });
    model.replies([requests({ reviewers: ["carol"] })], writesJudged({ prs: [5] }), ...done("好"));
    await group.says(`给 ${PRIVATE}#5 请 carol review`);
    expect(toolOutputs(modelCalls.at(-2))[0]).toMatchObject({ done: true, asked: ["carol"] });
    expect(await runInDurableObject(grant, (_i: unknown, state: DurableObjectState) => state.storage.get("receipt:old_0"))).toBeDefined();
    await runInDurableObject(grant, async (_i: unknown, state: DurableObjectState) => {
      for (const key of (await state.storage.list({ prefix: "op:" })).keys()) await state.storage.delete(key);
      for (let i = 0; i < 30; i++) await state.storage.put(`op:keep_${i}`, { kind: "reviewers", repo: PRIVATE, repo_id: 102, number: 5, private: false, title: "", body: "", pull: { number: 5, url: URL_ }, rv: { asked: { users: ["x"], teams: [] }, condition: "none", batch: `keep${i}`, attributed: { users: { x: { as: "ours", event: 1, at: 1 } }, teams: {} } }, log: "confirmed", stage: "posted", created_at: 1, deadline: 1, generation: 1, account: ann.account, mark: "m", brain: "b", v: 2 });
    });
    model.replies([requests({ reviewers: ["dave"] })], writesJudged({ prs: [5] }), ...done("满了"));
    await group.says(`给 ${PRIVATE}#5 请 dave review`);
    expect(toolOutputs(modelCalls.at(-2))[0].error).toContain("too many requests for reviews");
  });

  it("a timer's reading lapses with what it was read by, and its write, resting on her own words, stays", async () => {
    const { ann } = await member("oc_rv_apart");
    const chat = "oc_rv_apart_2";
    world.messages.set("om_rv_note", { chat, by: "ou_colleague", text: `${PRIVATE} 的 PR 积压了` });
    const sets = call("set_timer", { delay_seconds: 60, note: "看看 PR，安排 reviewer", repeat_every_seconds: 86_400, stop_after_reminding: null, reads: [PRIVATE], acts: [{ action: "request_reviewers", repo: PRIVATE }] });
    model.replies([sets], writesJudged({ when: "when_it_fires" }), [say("")]);
    await ann.at(chat).replies("om_rv_note", `每天看看这个，给 ${PRIVATE} 的 PR 安排 reviewer`);
    const stub = ann.at(chat).stub;
    const d = JSON.parse((await rowsOf(stub, "SELECT delegation FROM timers ORDER BY created_at DESC LIMIT 1"))[0].delegation);
    expect(d.repos).toEqual([PRIVATE]);
    expect(d.writes).toHaveLength(1);
    // The message she replied to is taken back: what it read by is gone; what it writes by (her own words) is not.
    const replied = d.made_from.find((each: any) => !d.writes[0].marks.some((mark: any) => mark.subject === each.subject));
    expect(replied).toBeDefined();
    await rowsOf(stub, "INSERT OR REPLACE INTO revisions (subject, revision, deleted, holder) VALUES (?, ?, 1, ?)", replied.subject, replied.revision + 1, replied.holder);
    const before = modelCalls.length;
    model.replies([call("github_read", { repo: PUBLIC, what: "search", query: "x" }), requests({ reviewers: ["bob"] })], ...done("好"));
    await rowsOf(stub, "UPDATE timers SET due_at = ? WHERE status = 'active'", Date.now() - 1);
    await rest(stub);
    expect(offered(modelCalls[before])).toContain("github_request_reviewers");
    // (Its reading lapsed: nothing is read, not even what anyone may read, which it was never set to read (RFC #257 §24.5).)
    expect(String(toolOutputs(modelCalls[before + 1])[0].error)).toContain("only the repositories confirmed");
    // (Its writing, resting on her own words, still stands.)
    expect(posts()).toHaveLength(1);
    // What the run says of it goes out by what it was done by (its writing), not by the reading that lapsed.
    expect(toolOutputs(modelCalls[before + 1])[1]).toMatchObject({ done: true, asked: ["bob"] });
  });

  it("reads, as her, the facts reviewers are chosen from", async () => {
    const { group } = await member("oc_rv_facts");
    world.files.set(`${PRIVATE}:.github/CODEOWNERS`, "*.ts @bob\n");
    model.replies([call("github_read", { repo: PRIVATE, what: "reviewers", number: 5 })], ...done("看了"));
    await group.says(`看看 ${PRIVATE}#5 该请谁 review`);
    expect(toolOutputs(modelCalls.at(-2))[0]).toMatchObject({ author: "user4242", state: "open", codeowners: [{ owner: "bob", files: 1 }], requestable: { bob: true } });
    expect(world.reviewerWrites).toHaveLength(0);
  });

  it("the same person in two chats: each its own batch; and a named team is asked as the team", async () => {
    const { ann, group } = await member("oc_rv_two_a");
    model.replies([requests({ reviewers: ["bob"] })], writesJudged({ prs: [5] }), ...done("好"));
    await group.says(`给 ${PRIVATE}#5 请 bob review`);
    const other = ann.at("oc_rv_two_b");
    model.replies([requests({ reviewers: ["carol"] })], writesJudged({ prs: [5] }), ...done("好"));
    await other.says(`给 ${PRIVATE}#5 请 carol review`);
    expect(toolOutputs(modelCalls.at(-2))[0]).toMatchObject({ done: true, asked: ["carol"] });
    expect(posts()).toHaveLength(2);
    model.replies([requests({ reviewers: [], team_reviewers: ["acme/platform"] })], writesJudged({ prs: [5], people: { users: [], teams: ["acme/platform"] } }), ...done("好"));
    await group.says(`给 ${PRIVATE}#5 请 @acme/platform review`);
    expect(posts().at(-1)!.body).toEqual({ reviewers: [], team_reviewers: ["platform"] });
  });

  it("thirty never sent and long past are let go, so a new one has room; one perhaps sent is settled by itself, and said where it was asked", async () => {
    const { ann, group } = await member("oc_rv_stale");
    const grant = await ann.grant();
    await runInDurableObject(grant, async (_i: unknown, state: DurableObjectState) => {
      const long = Date.now() - 10 * 3_600_000;
      for (let i = 0; i < 30; i++) await state.storage.put(`op:stale_${i}`, { kind: "reviewers", repo: PRIVATE, repo_id: 102, number: 5, private: false, title: "", body: "", pull: { number: 5, url: URL_ }, rv: { asked: { users: ["x"], teams: [] }, condition: "none", batch: `stale${i}` }, log: "planned", stage: "asked", created_at: long, deadline: long, generation: 1, account: ann.account, mark: "m", brain: "b", v: 2 });
    });
    model.replies([requests({ reviewers: ["bob"] })], writesJudged({ prs: [5] }), ...done("好"));
    await group.says(`给 ${PRIVATE}#5 请 bob review`);
    expect(toolOutputs(modelCalls.at(-2))[0]).toMatchObject({ done: true, asked: ["bob"] });
    // A request whose answer was lost: settled by the grant's own wake-up, and the outcome said where it was asked.
    world.dropReviewerAnswers = 1;
    model.replies([requests({ reviewers: ["carol"] }, "rv_lost_late")], writesJudged({ prs: [5] }), ...done("不确定"));
    await group.says(`再给 ${PRIVATE}#5 请 carol review`);
    await runInDurableObject(grant, async (_i: unknown, state: DurableObjectState) => {
      const op = await state.storage.get<any>("op:rv_lost_late");
      await state.storage.put("op:rv_lost_late", { ...op, sent_at: Date.now() - 10 * 60_000 });
    });
    await runDurableObjectAlarm(grant);
    expect((await runInDurableObject(grant, (_i: unknown, state: DurableObjectState) => state.storage.get<any>("op:rv_lost_late")))?.log).toBe("uncertain");
  });

  it("two timers on one repository each keep the tuple they were set with; a write for now is not one for when it fires", async () => {
    const { group } = await member("oc_rv_two_timers");
    const sets = (note: string) => call("set_timer", { delay_seconds: 60, note, repeat_every_seconds: 86_400, stop_after_reminding: null, reads: [], acts: [{ action: "request_reviewers", repo: PRIVATE }] });
    model.replies([sets("给没 reviewer 的安排")], writesJudged({ condition: "no_reviewer", when: "when_it_fires" }), [say("")]);
    await group.says(`每天给 ${PRIVATE} 没有 reviewer 的 PR 安排 reviewer`);
    model.replies([sets("只请 bob")], writesJudged({ people: { users: ["bob"], teams: [] }, when: "when_it_fires" }), [say("")]);
    await group.says(`另外每天给 ${PRIVATE} 的 PR 只请 bob review`);
    const ds = (await rowsOf(group.stub, "SELECT delegation FROM timers WHERE delegation IS NOT NULL ORDER BY created_at")).map((each: any) => JSON.parse(each.delegation));
    expect(ds[0].writes.map((each: any) => [each.condition, each.people])).toEqual([["no_reviewer", null]]);
    expect(ds[1].writes.map((each: any) => [each.condition, each.people])).toEqual([["none", { users: ["bob"], teams: [] }]]);
    // Asked for now, not for when it fires: not set to do it.
    model.replies([sets("安排")], writesJudged({ when: "now" }), [say("")]);
    await group.says(`现在给 ${PRIVATE} 的 PR 安排 reviewer，然后每天提醒我看`);
    expect((await rowsOf(group.stub, "SELECT COUNT(*) AS n FROM timers WHERE delegation IS NOT NULL"))[0].n).toBe(2);
  });

  it("one GitHub took before its events showed is settled by itself, and who it asked is said where it was asked", async () => {
    const { ann, group } = await member("oc_rv_late");
    world.eventsHidden = true;
    model.replies([requests({ reviewers: ["bob"] })], writesJudged({ prs: [5] }), ...done("已提交"));
    await group.says(`给 ${PRIVATE}#5 请 bob review`);
    expect(toolOutputs(modelCalls.at(-2))[0]).toMatchObject({ pending: true });
    world.eventsHidden = false;
    await runDurableObjectAlarm(await ann.grant());
    await rest(group.stub);
    expect(group.heard().some((each) => each.includes("最终已生效") && each.includes("@bob"))).toBe(true);
  });

  it("a timer that may no longer ask there says so once, by the system, however often it fires", async () => {
    const { ann, group } = await member("oc_rv_noaccess");
    const sets = call("set_timer", { delay_seconds: 60, note: "安排 reviewer", repeat_every_seconds: 86_400, stop_after_reminding: null, reads: [], acts: [{ action: "request_reviewers", repo: PRIVATE }] });
    model.replies([sets], writesJudged({ when: "when_it_fires" }), [say("")]);
    await group.says(`每天给 ${PRIVATE} 的 PR 安排 reviewer`);
    world.repos.set(PRIVATE, { ...world.repos.get(PRIVATE)!, members: [] });
    void ann;
    for (let i = 0; i < 2; i++) {
      model.replies([requests({ reviewers: ["bob"] })], ...done("没能请"));
      await rowsOf(group.stub, "UPDATE timers SET due_at = ? WHERE status = 'active'", Date.now() - 1);
      await rest(group.stub);
    }
    expect(group.heard().filter((each) => each.includes("设置人已经不能在那个仓库请求 review"))).toHaveLength(1);
    expect(posts()).toHaveLength(0);
  });

  it("by the time a request for reviews is sent, its grant is already to wake and settle it, whatever becomes of the sending", async () => {
    const { ann, group } = await member("oc_rv_boundary");
    const grant = await ann.grant();
    // (Asked of the grant from within its own sending is not something a test can do; so: one sent and settled at once, by
    // nothing else than the claim, is still to be woken, which only the claim could have set.)
    model.replies([requests({ reviewers: ["bob"] })], writesJudged({ prs: [5] }), ...done("好"));
    await group.says(`给 ${PRIVATE}#5 请 bob review`);
    expect(toolOutputs(modelCalls.at(-2))[0]).toMatchObject({ done: true, asked: ["bob"] });
    expect(await runInDurableObject(grant, (_i: unknown, state: DurableObjectState) => state.storage.getAlarm())).toEqual(expect.any(Number));
  });

  it("who a late request asked is owed until the conversation has it: a failed telling is tried again", async () => {
    const { ann, group } = await member("oc_rv_owed");
    world.eventsHidden = true;
    model.replies([requests({ reviewers: ["bob"] })], writesJudged({ prs: [5] }), ...done("已提交"));
    await group.says(`给 ${PRIVATE}#5 请 bob review`);
    world.eventsHidden = false;
    // The conversation cannot be told the first time.
    // (Shadowed on the object, it cannot be reached; taken away again after.)
    await runInDurableObject(group.stub, (instance: any) => {
      instance.reviewersSettled = async () => {
        throw new Error("not now");
      };
    });
    const grant = await ann.grant();
    await runDurableObjectAlarm(grant);
    await rest(group.stub);
    expect(group.heard().some((each) => each.includes("最终已生效"))).toBe(false);
    expect(await runInDurableObject(grant, (_i: unknown, state: DurableObjectState) => state.storage.getAlarm())).toEqual(expect.any(Number));
    await runInDurableObject(group.stub, (instance: any) => void delete instance.reviewersSettled);
    await runDurableObjectAlarm(grant);
    await rest(group.stub);
    expect(group.heard().filter((each) => each.includes("最终已生效") && each.includes("@bob"))).toHaveLength(1);
  });

  it("a timer that reads well and may not ask for reviews says the latter once, its reading notwithstanding", async () => {
    const { group } = await member("oc_rv_readok");
    const sets = call("set_timer", { delay_seconds: 60, note: "看 PR，安排 reviewer", repeat_every_seconds: 86_400, stop_after_reminding: null, reads: [PRIVATE], acts: [{ action: "request_reviewers", repo: PRIVATE }] });
    model.replies([sets], writesJudged({ when: "when_it_fires" }), [say("")]);
    await group.says(`每天看看 ${PRIVATE} 的 PR，安排 reviewer`);
    world.repos.set(PRIVATE, { ...world.repos.get(PRIVATE)!, members: [] });
    for (let i = 0; i < 2; i++) {
      model.replies([call("github_read", { repo: PRIVATE, what: "reviewers", number: 5 })], [requests({ reviewers: ["bob"] })], ...done("没能请"));
      await rowsOf(group.stub, "UPDATE timers SET due_at = ? WHERE status = 'active'", Date.now() - 1);
      await rest(group.stub);
    }
    expect(group.heard().filter((each) => each.includes("设置人已经不能在那个仓库请求 review"))).toHaveLength(1);
  });

  describe("the recovery path's invariants (§ 实现说明)", () => {
    const opAt = (grant: any, key: string) => runInDurableObject(grant, (_i: unknown, state: DurableObjectState) => state.storage.get<any>(key));
    const put = (grant: any, key: string, value: unknown) => runInDurableObject(grant, (_i: unknown, state: DurableObjectState) => state.storage.put(key, value));

    it("R1: what is owed is read from the outcome itself: settled with a word owed and nothing else written, it is still told", async () => {
      const { ann, group } = await member("oc_rv_r1");
      model.replies([requests({ reviewers: ["bob"] }, "rv_r1")], writesJudged({ prs: [5] }), ...done("好"));
      await group.says(`给 ${PRIVATE}#5 请 bob review`);
      const grant = await ann.grant();
      // As if settled after the call had answered, and nothing more written (the process stopped just then).
      const op = await opAt(grant, "op:rv_r1");
      await put(grant, "op:rv_r1", { ...op, rv: { ...op.rv, pending: true } });
      await runInDurableObject(grant, (_i: unknown, state: DurableObjectState) => state.storage.setAlarm(Date.now()));
      await runDurableObjectAlarm(grant);
      await rest(group.stub);
      expect(group.heard().filter((each) => each.includes("最终已生效") && each.includes("@bob"))).toHaveLength(1);
      expect((await opAt(grant, "op:rv_r1")).rv.told).toBe(true);
    });

    it("R2: one word of it under one key, whichever way it is said", async () => {
      const { ann, group } = await member("oc_rv_r2");
      const sets = call("set_timer", { delay_seconds: 60, note: "安排 reviewer", repeat_every_seconds: null, stop_after_reminding: null, reads: [], acts: [{ action: "request_reviewers", repo: PRIVATE }] });
      model.replies([sets], writesJudged({ when: "when_it_fires" }), [say("")]);
      await group.says(`1 分钟后给 ${PRIVATE} 的 PR 安排 reviewer`);
      model.replies([requests({ reviewers: ["bob"] }, "rv_r2")], ...done("好了"));
      await rowsOf(group.stub, "UPDATE timers SET due_at = ? WHERE status = 'active'", Date.now() - 1);
      await rest(group.stub);
      // The grant says it once more (as if it were owed): the conversation has it already, under the same key.
      const grant = await ann.grant();
      const op = await opAt(grant, "op:rv_r2");
      await put(grant, "op:rv_r2", { ...op, rv: { ...op.rv, pending: true } });
      await runInDurableObject(grant, (_i: unknown, state: DurableObjectState) => state.storage.setAlarm(Date.now()));
      await runDurableObjectAlarm(grant);
      await rest(group.stub);
      expect(await rowsOf(group.stub, "SELECT idem FROM outbox WHERE idem LIKE 'reviewers-%'")).toEqual([{ idem: "reviewers-told:rv_r2" }]);
    });

    it("R3: every state has its end: a taking back never known, a day on, is uncertain and looked at no more", async () => {
      const { ann, group } = await member("oc_rv_r3");
      const grant = await ann.grant();
      void group;
      const long = Date.now() - 26 * 3_600_000;
      await put(grant, "op:undo_r3", { kind: "pull_undo", target_kind: "reviewers", undoes: "op:x", repo: PRIVATE, repo_id: 102, number: 77, private: false, title: "", body: "", pull: { number: 77, url: "https://github.com/acme/core/pull/77" }, rv_undo: { removed: { users: ["bob"], teams: [] }, kept: [] }, log: "unconfirmed", stage: "lost", sent_at: long, created_at: long, deadline: long, generation: 1, account: ann.account, mark: "m", brain: "b", session: "s", v: 2 });
      await runInDurableObject(grant, (_i: unknown, state: DurableObjectState) => state.storage.setAlarm(Date.now()));
      await runDurableObjectAlarm(grant);
      expect((await opAt(grant, "op:undo_r3")).log).toBe("uncertain");
      expect(await runInDurableObject(grant, (_i: unknown, state: DurableObjectState) => state.storage.getAlarm())).toBeNull();
    });

    it("R4: the wake-up is the soonest of all that is owed", async () => {
      const { ann, group } = await member("oc_rv_r4");
      const grant = await ann.grant();
      const now = Date.now();
      // One not settled (looked at again in five minutes) and one word owed that cannot be told just now (in seconds).
      await put(grant, "op:unsettled_r4", { kind: "reviewers", repo: PRIVATE, repo_id: 102, number: 5, private: false, title: "", body: "", pull: { number: 5, url: URL_ }, rv: { asked: { users: ["x"], teams: [] }, targets: { users: ["x"], teams: [] }, condition: "none", batch: "b4", pending: true }, log: "unconfirmed", stage: "lost", sent_at: now, created_at: now, deadline: now + 3_600_000, generation: 1, account: ann.account, mark: "m", brain: "b", session: "s", v: 2 });
      await put(grant, "op:owed_r4", { kind: "reviewers", repo: PRIVATE, repo_id: 102, number: 6, private: false, title: "", body: "", pull: { number: 6, url: URL_ }, rv: { asked: { users: ["y"], teams: [] }, condition: "none", batch: "b5", pending: true, say: { session: "chat" }, attributed: { users: { y: { as: "ours", event: 1, at: 1 } }, teams: {} } }, log: "confirmed", stage: "posted", sent_at: now, created_at: now, deadline: now + 3_600_000, generation: 1, account: ann.account, mark: "m", brain: scopeName({ tenant: TENANT, kind: "chat", id: "oc_rv_r4" }), v: 2 });
      // (Told just now, it cannot be: tried again soon.)
      await runInDurableObject(group.stub, (instance: any) => {
        instance.reviewersSettled = async () => {
          throw new Error("not now");
        };
      });
      await runInDurableObject(grant, (_i: unknown, state: DurableObjectState) => state.storage.setAlarm(Date.now()));
      await runDurableObjectAlarm(grant);
      const alarm = await runInDurableObject(grant, (_i: unknown, state: DurableObjectState) => state.storage.getAlarm());
      expect(alarm).toEqual(expect.any(Number));
      expect(alarm! - Date.now()).toBeLessThanOrEqual(15_000);
    });
  });

  describe("the outside review of #247 and the review round on d9b1075", () => {
    const opAt = (grant: any, key: string) => runInDurableObject(grant, (_i: unknown, state: DurableObjectState) => state.storage.get<any>(key));

    it("asked before she authorised, it is done after, with everything it was asked with; taken back meanwhile, it is not done", async () => {
      const ann = someone();
      world.repos.set(PRIVATE, { ...world.repos.get(PRIVATE)!, members: [ann.account] });
      world.rpulls.set(KEY, { author: 4242, state: "open", merged: false, users: [], teams: [], reviewed: [], events: [] });
      world.assignable.add(`${PRIVATE}:bob`);
      const group = ann.at("oc_rv_resume");
      model.replies([requests({ reviewers: ["bob"], condition: "no_reviewer" })], writesJudged({ prs: [5], condition: "no_reviewer" }), [say("")]);
      await group.says(`给 ${PRIVATE}#5 没有 reviewer 的话请 bob review`);
      expect(posts()).toHaveLength(0);
      // (Carried on by what was bound when it was kept: not judged again, design §2 R5.)
      model.replies(...done("请了 bob"));
      const card = ann.onlyIn("oc_rv_resume").at(-1) ?? ann.directly("interactive").at(-1);
      expect((await consent(linkOn(card), ann.account)).status).toBe(200);
      await group.settle();
      expect(posts()).toHaveLength(1);
      expect(posts()[0].body).toEqual({ reviewers: ["bob"], team_reviewers: [] });
      // Another, whose message is taken back while it waits: once she authorises, nothing is asked.
      const bea = someone();
      world.repos.set(PRIVATE, { ...world.repos.get(PRIVATE)!, members: [ann.account, bea.account] });
      const there = bea.at("oc_rv_resume");
      model.replies([requests({ reviewers: ["bob"] })], writesJudged({ prs: [5] }), [say("")]);
      const said = await there.says(`给 ${PRIVATE}#5 请 bob review`);
      void said;
      const subjects = await rowsOf(there.stub, "SELECT DISTINCT subject FROM revisions WHERE subject LIKE ?", `%${bea.openId}%`);
      for (const row of subjects) await rowsOf(there.stub, "UPDATE revisions SET deleted = 1 WHERE subject = ?", row.subject);
      const theirs = await rowsOf(there.stub, "SELECT source_id FROM inbox WHERE kind = 'message' ORDER BY id DESC LIMIT 1");
      await rowsOf(there.stub, "INSERT OR REPLACE INTO revisions (subject, revision, deleted, holder) VALUES (?, 1, 1, '')", `feishu:message:${theirs[0].source_id}`);
      model.replies(...done("撤回了，不做"));
      const card2 = bea.onlyIn("oc_rv_resume").at(-1) ?? bea.directly("interactive").at(-1);
      expect((await consent(linkOn(card2), bea.account)).status).toBe(200);
      await there.settle();
      expect(posts()).toHaveLength(1);
    });

    it("an unsettled taking back holds up the next one; and one that cannot see what happened since does not end the step", async () => {
      const { ann, group } = await member("oc_rv_undo_hold");
      model.replies([requests({ reviewers: ["bob"] })], writesJudged({ prs: [5] }), ...done("好"));
      await group.says(`给 ${PRIVATE}#5 请 bob review`);
      const grant = await ann.grant();
      // The events cannot be read whole: nothing is taken back, and the step is not over.
      world.eventsHidden = true;
      model.replies([undoes()], ...done("稍后"));
      await group.says(`撤销 ${URL_}`);
      expect(deletes()).toHaveLength(0);
      world.eventsHidden = false;
      model.replies([undoes()], ...done("撤回了"));
      await group.says(`撤销 ${URL_}`);
      expect(deletes()).toHaveLength(1);
      expect(world.rpulls.get(KEY)!.users).toEqual([]);
      void grant;
    });

    it("R1 at the taking back: its end and the step it ends are one write; one write failing leaves neither, and it is gone on with whole", async () => {
      const { ann, group } = await member("oc_rv_r1_undo");
      model.replies([requests({ reviewers: ["bob"] }, "rv_bob")], writesJudged({ prs: [5] }), ...done("好"));
      await group.says(`给 ${PRIVATE}#5 请 bob review`);
      model.replies([requests({ reviewers: ["carol"] }, "rv_carol")], writesJudged({ prs: [5] }), ...done("好"));
      await group.says(`再给 ${PRIVATE}#5 请 carol review`);
      const grant = await ann.grant();
      // Taking back carol: the write that ends it fails once (after the DELETE was answered).
      await runInDurableObject(grant, (instance: any) => void (instance.failWritesAfterSend = 1));
      model.replies([undoes()], ...done("撤回"));
      await group.says(`撤销 ${URL_}`);
      await runDurableObjectAlarm(grant);
      expect((await opAt(grant, "op:rv_carol")).undone).toBeDefined();
      model.replies([undoes()], ...done("撤回"));
      await group.says(`撤销 ${URL_}`);
      expect(world.rpulls.get(KEY)!.users).toEqual([]);
    });

    it("a timer's word of what it asked is owed until the conversation has it, even where it was settled at once", async () => {
      const { ann, group } = await member("oc_rv_timer_owed");
      const sets = call("set_timer", { delay_seconds: 60, note: "安排 reviewer", repeat_every_seconds: null, stop_after_reminding: null, reads: [], acts: [{ action: "request_reviewers", repo: PRIVATE }] });
      model.replies([sets], writesJudged({ when: "when_it_fires" }), [say("")]);
      await group.says(`1 分钟后给 ${PRIVATE} 的 PR 安排 reviewer`);
      await runInDurableObject(group.stub, (instance: any) => {
        instance.reviewersSettled = async () => {
          throw new Error("not now");
        };
      });
      model.replies([requests({ reviewers: ["bob"] }, "rv_timer_owed")], ...done("好"));
      await rowsOf(group.stub, "UPDATE timers SET due_at = ? WHERE status = 'active'", Date.now() - 1);
      await rest(group.stub);
      expect(group.heard().some((each) => each.includes("已用设置人的 GitHub 授权") && each.includes("@bob"))).toBe(false);
      await runInDurableObject(group.stub, (instance: any) => void delete instance.reviewersSettled);
      const grant = await ann.grant();
      await runDurableObjectAlarm(grant);
      await rest(group.stub);
      expect(group.heard().filter((each) => each.includes("已用设置人的 GitHub 授权") && each.includes("@bob"))).toHaveLength(1);
      expect((await opAt(grant, "op:rv_timer_owed")).rv.told).toBe(true);
    });
  });

  describe("the second outside review of #247 (against a1155d4)", () => {
    const opAt = (grant: any, key: string) => runInDurableObject(grant, (_i: unknown, state: DurableObjectState) => state.storage.get<any>(key));

    it("nothing left to take back, on a pull request with no draft of hers: that answer is kept, and a later step is never taken back by it", async () => {
      const { ann, group } = await member("oc_rv_nothing");
      model.replies([requests({ reviewers: ["bob"] })], writesJudged({ prs: [5] }), ...done("好"));
      await group.says(`给 ${PRIVATE}#5 请 bob review`);
      const grant = await ann.grant();
      const brain = scopeName({ tenant: TENANT, kind: "chat", id: "oc_rv_nothing" });
      // Taken back once (bob); asked again under one call, there is nothing left: kept so.
      await grant.undo(URL_, brain, "chat", false, "undo_first", STANDS);
      expect(await grant.undo(URL_, brain, "chat", false, "undo_none", STANDS)).toMatchObject({ state: "nothing_left" });
      model.replies([requests({ reviewers: ["carol"] })], writesJudged({ prs: [5] }), ...done("好"));
      await group.says(`再给 ${PRIVATE}#5 请 carol review`);
      expect(await grant.undo(URL_, brain, "chat", false, "undo_none", STANDS)).toMatchObject({ state: "nothing_left" });
      expect(world.rpulls.get(KEY)!.users).toEqual(["carol"]);
    });

    it("the grant's own wake-up does not settle a taking back while the pull request is held", async () => {
      const { ann } = await member("oc_rv_lockheld");
      const grant = await ann.grant();
      const now = Date.now() - 26 * 3_600_000;
      await runInDurableObject(grant, async (_i: unknown, state: DurableObjectState) => {
        await state.storage.put("op:undo_held", { kind: "pull_undo", target_kind: "reviewers", undoes: "op:x", repo: PRIVATE, repo_id: 102, number: 5, private: false, title: "", body: "", pull: { number: 5, url: URL_ }, rv_undo: { removed: { users: ["bob"], teams: [] }, kept: [] }, log: "unconfirmed", stage: "lost", sent_at: now, created_at: now, deadline: now, generation: 1, account: ann.account, mark: "m", brain: "b", session: "s", v: 2 });
        await state.storage.put("lease:pr:102#5", { until: Date.now() + 60_000 });
        await state.storage.setAlarm(Date.now());
      });
      await runDurableObjectAlarm(grant);
      expect((await opAt(grant, "op:undo_held")).log).toBe("unconfirmed");
    });

    it("a word owed where there is no longer anywhere to say it is let go, and the wake-ups stop", async () => {
      const { ann } = await member("oc_rv_nowhere");
      const grant = await ann.grant();
      const now = Date.now();
      await runInDurableObject(grant, async (_i: unknown, state: DurableObjectState) => {
        await state.storage.put("op:owed_nowhere", { kind: "reviewers", repo: PRIVATE, repo_id: 102, number: 6, private: false, title: "", body: "", pull: { number: 6, url: URL_ }, rv: { asked: { users: ["y"], teams: [] }, condition: "none", batch: "bn", pending: true, say: { session: "nowhere" }, attributed: { users: { y: { as: "ours", event: 1, at: 1 } }, teams: {} } }, log: "confirmed", stage: "posted", sent_at: now, created_at: now, deadline: now + 3_600_000, generation: 1, account: ann.account, mark: "m", brain: scopeName({ tenant: TENANT, kind: "chat", id: "oc_rv_nowhere" }), v: 2 });
        await state.storage.setAlarm(Date.now());
      });
      await runDurableObjectAlarm(grant);
      expect((await opAt(grant, "op:owed_nowhere")).rv.told).toBe(true);
      expect(await runInDurableObject(grant, (_i: unknown, state: DurableObjectState) => state.storage.getAlarm())).toBeNull();
    });

    it("a taking back that ended uncertain is answered so", async () => {
      const { ann } = await member("oc_rv_unc_answer");
      const grant = await ann.grant();
      const brain = scopeName({ tenant: TENANT, kind: "chat", id: "oc_rv_unc_answer" });
      const long = Date.now() - 26 * 3_600_000;
      await runInDurableObject(grant, (_i: unknown, state: DurableObjectState) => state.storage.put("op:undo_unc", { kind: "pull_undo", target_kind: "reviewers", undoes: "op:x", repo: PRIVATE, repo_id: 102, number: 5, private: false, title: "", body: "", pull: { number: 5, url: URL_ }, rv_undo: { removed: { users: ["bob"], teams: [] }, kept: [] }, log: "uncertain", stage: "lost", sent_at: long, created_at: long, deadline: long, generation: 1, account: ann.account, mark: "m", brain, session: "chat", v: 2 }));
      expect(await grant.undo(URL_, brain, "chat", false, "undo_unc", STANDS)).toMatchObject({ state: "uncertain" });
    });
  });

  it("combines personal read and write scopes in one silent setup confirmation", async () => {
    const { group } = await member("oc_timer_read_and_write");
    const set = call("set_timer", { delay_seconds: 60, note: "看 PR 并安排 reviewer", repeat_every_seconds: 86_400, stop_after_reminding: null, reads: [PRIVATE], acts: [{ action: "request_reviewers", repo: PRIVATE }] });
    model.replies([set], writesJudged({ when: "when_it_fires", prs: [5] }), [say("")]);
    await group.says(`每天看 ${PRIVATE}，给 #5 请 bob review`);
    const [notice] = group.heard();
    expect(group.heard()).toHaveLength(1);
    expect(notice).toContain(`读 ${PRIVATE}`);
    expect(notice).toContain("#5");
    expect(notice).toContain("请求 review");
    expect(notice.split("\n").at(-1)).toBe("定时任务：看 PR 并安排 reviewer");
    expect(toolOutputs()[0].disclose).toContain(notice);
  });

  it("a reminder that only writes guards what its run says by its writing, never by a reading it was never given (review on a1155d4)", async () => {
    const { group } = await member("oc_rv_wguard");
    const set = call("set_timer", { delay_seconds: 60, note: "安排 reviewer", repeat_every_seconds: 86_400, stop_after_reminding: null, reads: [], acts: [{ action: "request_reviewers", repo: PRIVATE }] });
    model.replies([set], writesJudged({ when: "when_it_fires", prs: [5] }), [say("")]);
    await group.says(`每天给 ${PRIVATE}#5 请 bob review`);
    expect(toolOutputs()[0].disclose).toContain(PRIVATE);
    expect(toolOutputs()[0].disclose).toContain("#5");
    expect(group.heard()).toEqual([expect.stringContaining("请求 review")]);
    const d = JSON.parse((await rowsOf(group.stub, "SELECT delegation FROM timers WHERE delegation IS NOT NULL LIMIT 1"))[0].delegation);
    expect([d.repos, d.made_from]).toEqual([[], []]);
    expect(d.tools).toContain("github_read");
    model.replies([requests({ reviewers: ["bob"] })], ...done("review 已安排"));
    await rowsOf(group.stub, "UPDATE timers SET due_at = ? WHERE status = 'active'", Date.now() - 1);
    await rest(group.stub);
    expect((await rowsOf(group.stub, "SELECT value FROM meta WHERE key LIKE 'delegated_reads:%'")).map((each: any) => each.value)).toEqual(["0"]);
  });

  it("a taking back asked of a pull request with nothing of hers here keeps that answer, and a later request is never taken back by it (review on ecc69de)", async () => {
    const { ann, group } = await member("oc_rv_cold_undo");
    const grant = await ann.grant();
    const brain = scopeName({ tenant: TENANT, kind: "chat", id: "oc_rv_cold_undo" });
    expect(await grant.undo(URL_, brain, "chat", false, "undo_cold", async () => "yes")).toMatchObject({ state: "none" });
    model.replies([requests({ reviewers: ["bob"] })], writesJudged({ prs: [5] }), ...done("好"));
    await group.says(`给 ${PRIVATE}#5 请 bob review`);
    expect(await grant.undo(URL_, brain, "chat", false, "undo_cold", async () => "yes")).toMatchObject({ state: "none" });
    expect(deletes()).toHaveLength(0);
    expect(world.rpulls.get(KEY)!.users).toEqual(["bob"]);
  });

  it("a reminder given tools to read but no repository reads nothing: its run is guarded by its writing", async () => {
    const { group } = await member("oc_rv_legacy_wonly");
    const set = call("set_timer", { delay_seconds: 60, note: "安排 reviewer", repeat_every_seconds: 86_400, stop_after_reminding: null, reads: [], acts: [{ action: "request_reviewers", repo: PRIVATE }] });
    model.replies([set], writesJudged({ when: "when_it_fires", prs: [5] }), [say("")]);
    await group.says(`每天给 ${PRIVATE}#5 请 bob review`);
    // As this branch once kept one: no repositories, a reading tool all the same.
    await rowsOf(group.stub, "UPDATE timers SET delegation = json_set(delegation, '$.tools', json('[\"github_read\"]')) WHERE delegation IS NOT NULL");
    model.replies([requests({ reviewers: ["bob"] })], ...done("review 已安排"));
    await rowsOf(group.stub, "UPDATE timers SET due_at = ? WHERE status = 'active'", Date.now() - 1);
    await rest(group.stub);
    expect((await rowsOf(group.stub, "SELECT value FROM meta WHERE key LIKE 'delegated_reads:%'")).map((each: any) => each.value)).toEqual(["0"]);
  });

  it("a reminder given only writes still reads what anyone may, to find what to write on; nothing in her name", async () => {
    const { group } = await member("oc_rv_wonly_public");
    world.rpulls.set(`${PUBLIC}#7`, { author: 4242, state: "open", merged: false, users: [], teams: [], reviewed: [], events: [] });
    const set = call("set_timer", { delay_seconds: 60, note: "看看没 reviewer 的 PR 并安排", repeat_every_seconds: null, stop_after_reminding: null, reads: [], acts: [{ action: "request_reviewers", repo: PUBLIC }] });
    model.replies([set], writesJudged({ when: "when_it_fires", repo: PUBLIC, condition: "no_reviewer" }), [say("")]);
    await group.says(`明天看看 ${PUBLIC} 没 reviewer 的 PR 并安排 reviewer`);
    const before = modelCalls.length;
    model.replies([call("github_read", { repo: PUBLIC, what: "reviewers", number: 7 }), call("github_read", { repo: PRIVATE, what: "reviewers", number: 5 })], ...done("看了"));
    await rowsOf(group.stub, "UPDATE timers SET due_at = ? WHERE status = 'active'", Date.now() - 1);
    await rest(group.stub);
    expect(offered(modelCalls[before])).toContain("github_read");
    const [publicRead, privateRead] = toolOutputs(modelCalls[before + 1]);
    expect(publicRead).toMatchObject({ state: "open" });
    expect(String(privateRead.error)).toContain("only the repositories confirmed");
  });

  it("an undo answered none, with an earlier try of it kept, answers none for good (fourth outside review)", async () => {
    const { ann } = await member("oc_rv_none_kept");
    const grant = await ann.grant();
    const brain = scopeName({ tenant: TENANT, kind: "chat", id: "oc_rv_none_kept" });
    await runInDurableObject(grant, (_i: unknown, state: DurableObjectState) => state.storage.put("op:undo_planned", { kind: "pull_undo", target_kind: "reviewers", repo: PRIVATE, repo_id: 102, number: 99, private: false, title: "", body: "", pull: { number: 99, url: "https://github.com/acme/core/pull/99" }, log: "planned", stage: "asked", created_at: 1, deadline: 1, generation: 1, account: ann.account, mark: "m", brain, session: "chat", v: 2 }));
    expect(await grant.undo("https://github.com/acme/core/pull/98", brain, "chat", false, "undo_planned", async () => "yes")).toMatchObject({ state: "none" });
    expect(await runInDurableObject(grant, (_i: unknown, state: DurableObjectState) => state.storage.get("op:undo_planned"))).toBeUndefined();
    expect(await grant.undo("https://github.com/acme/core/pull/98", brain, "chat", false, "undo_planned", async () => "yes")).toMatchObject({ state: "none" });
  });

  describe("Review of 3d22f72: an answer not read is not an empty list", () => {
    it("a team asked for and not in the list GitHub answered with: the receipt does not open by saying nobody was asked", async () => {
      const { group } = await member("oc_rv_listed_empty");
      world.reviewerAnswerBody = '{"requested_reviewers":[],"requested_teams":[]}';
      model.replies([requests({ reviewers: [], team_reviewers: ["acme/platform"] })], writesJudged({ prs: [5], people: { users: [], teams: ["acme/platform"] } }), ...done("不确定"));
      await group.says(`给 ${PRIVATE}#5 请 @acme/platform review`);
      const said = toolOutputs(modelCalls.at(-2))[0];
      expect(said).toMatchObject({ done: true, asked: [] });
      expect(said.note).not.toContain("Nobody was newly asked");
      expect(said.note).toContain("无法确认这次新请求了谁");
      expect(said.note).toContain("@platform (team) was asked for, and is no longer listed on it");
    });
    for (const [what, body] of [["null", "null"], ["without its lists", "{}"], ["not JSON", "<html>"], ["with a team it lists not read", '{"requested_reviewers":[],"requested_teams":[{}]}']] as const) {
      it(`a 201 ${what}: who it asked is not known; nobody is said to be gone, and nothing is taken back`, async () => {
        const { group } = await member(`oc_rv_unread_${what.length}`);
        world.reviewerAnswerBody = body;
        model.replies([requests({ reviewers: ["bob"], team_reviewers: ["acme/platform"] })], writesJudged({ prs: [5], people: { users: ["bob"], teams: ["acme/platform"] } }), ...done("不确定"));
        await group.says(`给 ${PRIVATE}#5 请 @bob 和 @acme/platform review`);
        const said = toolOutputs(modelCalls.at(-2))[0];
        expect(said).toMatchObject({ done: true, asked: [] });
        expect(said.note).toContain("无法确认这次新请求了谁");
        expect(said.note).not.toContain("Nobody was newly asked");
        expect(said.note).not.toContain("no longer listed");
        expect(said.note).not.toContain("GitHub did not add them");
        expect(said.note).toContain("@bob, @platform (team)");
        expect(posts()).toHaveLength(1);
        // (GitHub did add them.) Nothing is the request's own, so taking it back sends nothing.
        model.replies([undoes()], ...done("没有可撤的"));
        await group.says(`撤销 ${URL_}`);
        expect(deletes()).toHaveLength(0);
        expect(world.rpulls.get(KEY)!).toMatchObject({ users: ["bob"], teams: ["platform"] });
      });
    }
  });
});


describe("the shadow log at github_read's real call sites (RFC #257 step 1, the re-review of a55a1fa)", () => {
  const installation = "79";
  useGithubInstallation(installation);

  async function searchLogged(delegated: boolean, what: Record<string, unknown> = { what: "search", query: "bug" }, route = "/search/{kind}") {
    const chat = delegated ? "oc_shadow_timer" : "oc_shadow_linked";
    await registry().linkChatRepo(TENANT, chat, PRIVATE, { repo_id: 102, installation, app_id: CHAT_APP, tenant_key: ORG });
    const ann = someone();
    const ctx = { env: env as any, scope: { tenant: TENANT, kind: "chat" as const, id: chat }, person: ann.openId, origin: { app_id: CHAT_APP, tenant_key: ORG },
      said: [{ text: PRIVATE, data: {} }], recent: [], callId: `shadow-${chat}`, identified: vi.fn(), outcome: vi.fn(),
      // (A reminder's item, bound to the chat's link as it was set (RFC #257 §24.5).)
      ...(delegated ? { delegated: { names: [PRIVATE], grants: [{ repo: PRIVATE, repo_id: 102, basis: { kind: "chat-bound", under: `link:${(await registry().chatRepos(TENANT, chat)).find((each: any) => each.repo === PRIVATE)!.version}`, installation }, setter: ann.openId, place: null, actions: ["read"] }], stands: () => true, live: () => true } } : {}) };
    const log = vi.spyOn(console, "log");
    try {
      await githubRead.run(ctx as any, { repo: PRIVATE, ...what });
      return log.mock.calls.map((each) => String(each[0])).filter((each) => each.includes('"github_policy"')).map((each) => JSON.parse(each)).filter((each) => each.entry === "brain" && each.route === route);
    } finally {
      log.mockRestore();
    }
  }

  it("logs an ordinary search in a chat linked to the repository as the installation, expected and agreeing", async () => {
    const lines = await searchLogged(false);
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) expect(line).toMatchObject({ place: "internal_group", credential: "installation", expected: "installation", agrees: true });
    expect(JSON.stringify(lines)).not.toContain(PRIVATE);
  });

  it("logs a reminder's search as unattended, which the table would refuse, while the reading itself still runs", async () => {
    const lines = await searchLogged(true);
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) expect(line).toMatchObject({ place: "unattended", credential: "installation", expected: "refuse", agrees: false });
  });

  it("logs a reminder's other reading with what it was read with, compared with nothing: no record of what was chosen when it was set", async () => {
    reported(PRIVATE, 7, "x");
    const lines = await searchLogged(true, { what: "issue", number: 7 }, "/repos/{repo}/…");
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) expect(line).toMatchObject({ place: "unattended", credential: "installation", expected: "unknown", agrees: null });
  });
});

describe("github_api: reads of one repository (RFC #257 step 2)", () => {
  it("takes only a GET path the policy classifies as a read of the named repository", () => {
    expect(apiAsked(PRIVATE, `/repos/${PRIVATE}/pulls/5/files?per_page=50`)).toEqual({ what: "api", path: `/repos/${PRIVATE}/pulls/5/files?per_page=50` });
    expect(apiAsked("Acme/Core", `/repos/${PRIVATE}/actions/jobs/8/logs`)).toMatchObject({ what: "api" });
    expect(apiAsked(PRIVATE, "/repos/acme/other/issues")).toEqual(expect.stringContaining("repository named"));
    expect(apiAsked(PRIVATE, `/repos/${PRIVATE}/issues/5/comments`)).toMatchObject({ what: "api" });
    expect(apiAsked(PRIVATE, "/search/code?q=x")).toEqual(expect.stringContaining("repository named"));
    expect(apiAsked(PRIVATE, `/repos/${PRIVATE}/../other/issues`)).toEqual(expect.stringContaining("API path"));
    expect(apiAsked(PRIVATE, `repos/${PRIVATE}/issues`)).toEqual(expect.stringContaining("API path"));
    expect(apiAsked(PRIVATE, `/repos/${PRIVATE}/issues #x`)).toEqual(expect.stringContaining("API path"));
    expect(apiAsked(PRIVATE, undefined)).toEqual(expect.stringContaining("API path"));
    // A comparison only between this repository's own refs (no other side in the fork network).
    expect(apiAsked(PRIVATE, `/repos/${PRIVATE}/compare/main...feature`)).toMatchObject({ what: "api" });
    expect(apiAsked(PRIVATE, `/repos/${PRIVATE}/compare/main...someone:feature`)).toEqual(expect.stringContaining("comparison"));
    expect(apiAsked(PRIVATE, `/repos/${PRIVATE}/compare/main...someone%3Aother%3Afeature`)).toEqual(expect.stringContaining("comparison"));
    // A query's values may carry an encoded slash (a ref like feature/ui).
    expect(apiAsked(PRIVATE, `/repos/${PRIVATE}/contents/README.md?ref=feature%2Fui`)).toMatchObject({ what: "api" });
    // One canonical path, the one checked and sent: nothing a URL parser would read otherwise.
    for (const path of [`/repos/${PRIVATE}/issues/%2e%2e/%2e%2e/other/x`, `/repos/acme%2fother/core/issues`, `//api.github.com/repos/${PRIVATE}/issues`, `/repos/${PRIVATE}//issues`, `/repos/${PRIVATE}/issues\u0000`, `/repos/${PRIVATE}/issues\\x`]) {
      expect(apiAsked(PRIVATE, path)).toEqual(expect.stringContaining("API path"));
    }
  });

  it("sends nothing for a write the policy does not let through", async () => {
    const sent = vi.fn();
    vi.stubGlobal("fetch", sent);
    try {
      const outcome = vi.fn();
      const result = await githubApi.run({ outcome } as any, { method: "PUT", repo: PRIVATE, path: `/repos/${PRIVATE}/pulls/5/merge`, body: {} });
      expect(result).toMatchObject({ error: expect.stringContaining("nothing was sent") });
      expect(sent).not.toHaveBeenCalled();
      expect(outcome).toHaveBeenCalledWith("error");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  describe("under the chat's link", () => {
    const installation = "78";
    useGithubInstallation(installation);

    it("reads with the installation's token, says so, and records the chat link as what it rests on", async () => {
      const existing = globalThis.fetch;
      const reads: { path: string; token: string | null }[] = [];
      vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : input.toString());
        if (url.host !== "api.github.com") return existing(input, init);
        if (url.pathname === `/repos/${PRIVATE}/actions/jobs/8/logs`) return new Response(null, { status: 302, headers: { location: "https://results.example/log.txt" } });
        if (url.pathname === `/repos/${PRIVATE}/code-scanning/alerts`) return Response.json({ message: "You have exceeded a secondary rate limit." }, { status: 403, headers: { "x-ratelimit-remaining": "4000" } });
        if (url.pathname === `/repos/${PRIVATE}/dependabot/alerts`) return new Response("", { status: 403, headers: { "retry-after": "60", "x-ratelimit-remaining": "0" } });
        if (url.pathname === `/repos/${PRIVATE}/secret-scanning/alerts`) return Response.json({ message: "Resource not accessible by integration" }, { status: 403 });
        if (url.pathname === `/repos/${PRIVATE}/readme`) return new Response("plain text", { status: 200, headers: { "content-type": "text/plain" } });
        if (url.pathname === `/repos/${PRIVATE}/labels`) {
          reads.push({ path: url.pathname + url.search, token: new Headers(init?.headers).get("authorization") });
          return Response.json([{ name: "bug" }]);
        }
        return existing(input, init);
      });
      const ann = someone();
      const chat = "oc_api_link";
      await registry().linkChatRepo(TENANT, chat, PRIVATE, { repo_id: 102, installation, app_id: CHAT_APP, tenant_key: ORG });
      const ctx = { env: env as any, scope: { tenant: TENANT, kind: "chat" as const, id: chat }, person: ann.openId, origin: { app_id: CHAT_APP, tenant_key: ORG },
        said: [{ text: PRIVATE, data: {} }], recent: [], callId: "api-test", identified: vi.fn(), outcome: vi.fn() };
      const result = await githubApi.run(ctx as any, { method: "GET", repo: PRIVATE, path: `/repos/${PRIVATE}/labels?per_page=5` });
      expect(result).toMatchObject({ by: "installation", status: 200, body: [{ name: "bug" }] });
      expect(reads).toEqual([{ path: `/repos/${PRIVATE}/labels?per_page=5`, token: expect.stringMatching(/\S/) }]);
      expect(ctx.identified).toHaveBeenCalledWith(expect.objectContaining({ repo: PRIVATE, what: "api" }), "github:102", expect.anything());
      expect(ctx.outcome).toHaveBeenCalledWith("read");
      // A redirect (a job's log download) is not followed; an answer that is not JSON is not passed on.
      expect(await githubApi.run(ctx as any, { method: "GET", repo: PRIVATE, path: `/repos/${PRIVATE}/actions/jobs/8/logs` })).toMatchObject({ error: expect.stringContaining("redirect") });
      expect(await githubApi.run(ctx as any, { method: "GET", repo: PRIVATE, path: `/repos/${PRIVATE}/readme` })).toMatchObject({ error: expect.stringContaining("not JSON") });
      // Turned away for good: said why, not "try again".
      expect(await githubApi.run(ctx as any, { method: "GET", repo: PRIVATE, path: `/repos/${PRIVATE}/secret-scanning/alerts` })).toMatchObject({ error: expect.stringContaining("will not change") });
      // Held off by GitHub's own headers (an empty 403 with Retry-After, nothing left): later, not refused.
      const limited = (await githubApi.run(ctx as any, { method: "GET", repo: PRIVATE, path: `/repos/${PRIVATE}/dependabot/alerts` })) as any;
      expect(limited.error).not.toContain("will not change");
      expect(limited.error).toContain("rate limited");
      // GitHub's secondary limit, said in its message only: held off too, by the same classifier.
      const secondary = (await githubApi.run(ctx as any, { method: "GET", repo: PRIVATE, path: `/repos/${PRIVATE}/code-scanning/alerts` })) as any;
      expect(secondary.error).toContain("rate limited");
    });
  });

});


describe("github_api: low-impact writes through the one executor (RFC #257 step 2, §5)", () => {
  it("routes a write only by what the policy makes of it, and only for the repository named", () => {
    expect(routeWrite("POST", PUBLIC, `/repos/${PUBLIC}/issues/5/comments`, { body: "hi" })).toEqual({ kind: "comment", args: { repo: PUBLIC, number: 5, body: "hi" } });
    expect(routeWrite("POST", PUBLIC, `/repos/${PUBLIC}/issues`, { title: "t", body: "b" })).toEqual({ kind: "issue", args: { repo: PUBLIC, title: "t", body: "b" } });
    expect(routeWrite("POST", PUBLIC, `/repos/${PUBLIC}/issues/5/labels`, { labels: ["bug", { name: "p1" }] })).toEqual({ kind: "labels", args: { repo: PUBLIC, number: 5, verb: "add", items: ["bug", "p1"] } });
    expect(routeWrite("DELETE", PUBLIC, `/repos/${PUBLIC}/issues/5/labels/good%20first`, null)).toEqual({ kind: "labels", args: { repo: PUBLIC, number: 5, verb: "remove", items: ["good first"] } });
    expect(routeWrite("POST", PUBLIC, `/repos/${PUBLIC}/pulls/5/requested_reviewers`, { reviewers: ["x"] })).toMatchObject({ error: expect.stringContaining("github_request_reviewers") });
    expect(routeWrite("POST", PUBLIC, `/repos/${PUBLIC}/issues/5/assignees`, { assignees: ["bob"] })).toEqual({ kind: "assignees", args: { repo: PUBLIC, number: 5, verb: "add", items: ["bob"] } });
    // Removing every label at once replaces what others put there: not made here.
    expect(routeWrite("DELETE", PUBLIC, `/repos/${PUBLIC}/issues/5/labels`, null)).toMatchObject({ error: expect.stringContaining("one at a time") });
    // Supported high-impact effects produce a proposal. The route itself never sends.
    expect(routeWrite("PUT", PUBLIC, `/repos/${PUBLIC}/pulls/5/merge`, {})).toMatchObject({ kind:"high", number:5, asked:{kind:"merge",method:"merge"} });
    expect(routeWrite("PATCH", PUBLIC, `/repos/${PUBLIC}/issues/5`, { state: "closed" })).toMatchObject({ kind:"high", number:5, asked:{kind:"close",object:"issue"} });
    expect(routeWrite("DELETE", PUBLIC, `/repos/${PUBLIC}/issues/comments/9`, null)).toMatchObject({ error: expect.stringContaining("high-impact") });
    // Not classified, another repository, not a write, not a body.
    expect(routeWrite("PUT", PUBLIC, `/repos/${PUBLIC}/collaborators/x`, {})).toMatchObject({ error: expect.stringContaining("does not let") });
    expect(routeWrite("POST", PUBLIC, "/repos/acme/elsewhere/issues/5/comments", { body: "x" })).toMatchObject({ error: expect.stringContaining("repository named") });
    expect(routeWrite("POST", PUBLIC, `/repos/${PUBLIC}/issues/5/comments`, ["x"])).toMatchObject({ error: expect.stringContaining("JSON object") });
    expect(routeWrite("POST", PUBLIC, `/repos/${PUBLIC}/pulls`, { title: "x", head: "h", base: "main" })).toMatchObject({ error: expect.stringContaining("does not let") });
    // The number is the route's, right after the repository: never a part of the repository's own name.
    expect(routeWrite("POST", "issues/42", "/repos/issues/42/issues/5/labels", { labels: ["x"] })).toMatchObject({ kind: "labels", args: { number: 5 } });
    // A label's name may carry an encoded slash; nothing else in the path may.
    expect(routeWrite("DELETE", PUBLIC, `/repos/${PUBLIC}/issues/5/labels/area%2Fci`, null)).toMatchObject({ kind: "labels", args: { items: ["area/ci"] } });
    for (const path of [`/repos/${PUBLIC}/issues/%35/comments`.replace("%35", "5%2F..%2F6"), `/repos/acme%2Fother/x/issues/5/comments`, `//repos/${PUBLIC}/issues/5/comments`, `/repos/${PUBLIC}//issues/5/comments`, `/repos/${PUBLIC}/issues/5/./comments`, `/repos/${PUBLIC}/issues/5/comments\\x`]) {
      expect(routeWrite("POST", PUBLIC, path, { body: "x" })).toMatchObject({ error: expect.stringContaining("nothing was sent") });
    }
  });

  async function person() {
    const ann = someone();
    person.last = Promise.resolve(ann);
    await authorised(ann);
    reported(PUBLIC, 5, "重连后消息重复");
    const call = (callId: string, args: Record<string, unknown>, run?: string) =>
      githubApi.run({ env: env as any, scope: { tenant: TENANT, kind: "user", id: ann.openId }, person: ann.openId, origin: { app_id: CHAT_APP, tenant_key: ORG }, said: [{ text: `${PUBLIC}#5`, data: {} }], recent: [], callId, sessionKey: "s1", ...(run ? { run } : {}), outcome: vi.fn() } as any, args);
    return { ann, call };
  }

  person.last = undefined as undefined | Promise<ReturnType<typeof someone>>;
  /** Someone else's change of one label, as GitHub would record it. */
  const byOther = (key: string, event: "labeled" | "unlabeled", name: string) => {
    const list = world.issueEvents.get(key) ?? [];
    list.push({ id: 800000 + list.length, event, actor: { id: 31337 }, label: { name }, created_at: new Date(Date.now() + 1500).toISOString() });
    world.issueEvents.set(key, list);
    const now = world.labels.get(key) ?? [];
    world.labels.set(key, event === "labeled" ? [...now, name] : now.filter((each) => each !== name));
  };
  const undo = (ann: ReturnType<typeof someone>, url: string, callId = `undo-${url}`) =>
    githubUndo.run({ env: env as any, scope: { tenant: TENANT, kind: "user", id: ann.openId }, person: ann.openId, origin: { app_id: CHAT_APP, tenant_key: ORG }, said: [], recent: [], callId, sessionKey: "s1" } as any, { url });

  it("adds labels as the person, sends only what would change, claims only what GitHub's events show, and takes back from its own record", async () => {
    const { ann, call } = await person();
    world.labels.set(`${PUBLIC}#5`, ["bug"]);
    const result = (await call("labels-1", { method: "POST", repo: PUBLIC, path: `/repos/${PUBLIC}/issues/5/labels`, body: { labels: ["Bug", "p1"] } })) as any;
    expect(world.editWrites).toEqual([{ method: "POST", path: `/repos/${PUBLIC}/issues/5/labels`, body: { labels: ["p1"] } }]);
    expect(result).toMatchObject({ done: true, added: ["p1"], number: 5, undo: { tool: "github_undo", url: expect.stringMatching(/\/issues\/5#change-[0-9a-f]{12}$/) } });
    expect(world.labels.get(`${PUBLIC}#5`)).toEqual(["bug", "p1"]);
    // The same call again (a request carried on): never sent again.
    await call("labels-1", { method: "POST", repo: PUBLIC, path: `/repos/${PUBLIC}/issues/5/labels`, body: { labels: ["Bug", "p1"] } });
    expect(world.editWrites).toHaveLength(1);
    // Taken back from its own record: only what it added, still as it left it.
    expect(await undo(ann, result.undo.url)).toMatchObject({ undone: true });
    expect(world.labels.get(`${PUBLIC}#5`)).toEqual(["bug"]);
    expect(await undo(ann, result.undo.url, "again")).toMatchObject({ undone: true, already: true });
    expect(world.editWrites).toHaveLength(2);
  });

  it("does not claim, nor offer to take back, a name someone else changed in the same window", async () => {
    const { call } = await person();
    world.interleave = { by: 31337, event: "labeled", item: "p1" };
    const result = (await call("labels-race", { method: "POST", repo: PUBLIC, path: `/repos/${PUBLIC}/issues/5/labels`, body: { labels: ["p1", "p2"] } })) as any;
    expect(result).toMatchObject({ done: true, added: ["p2"] });
    expect(result.note).toContain("p1");
    expect(result.added).not.toContain("p1");
  });

  it("does not claim a change of labels whose time ran out while it was being read: recorded late, nothing sent (RFC #257 §4.3: every claim keeps its deadline)", async () => {
    const { ann } = await person();
    const grant = await ann.grant();
    // Everything read for it; then, at its last check, its time runs out (its record's deadline passes) before the claim.
    let checks = 0;
    const unsteered = async () => {
      if (++checks === 2) {
        await runInDurableObject(grant, async (_i: unknown, state: DurableObjectState) => {
          const each = await state.storage.get<any>("op:labels-late");
          await state.storage.put("op:labels-late", { ...each, deadline: 1 });
        });
      }
      return true;
    };
    const result = (await githubApi.run({ env: env as any, scope: { tenant: TENANT, kind: "user", id: ann.openId }, person: ann.openId, origin: { app_id: CHAT_APP, tenant_key: ORG }, said: [{ text: `${PUBLIC}#5`, data: {} }], recent: [], callId: "labels-late", sessionKey: "s1", outcome: vi.fn(), unsteered } as any, { method: "POST", repo: PUBLIC, path: `/repos/${PUBLIC}/issues/5/labels`, body: { labels: ["p1"] } })) as any;
    expect(checks).toBe(2);
    expect(world.editWrites).toEqual([]);
    expect(result.done).not.toBe(true);
    expect(await grant.op("labels-late")).toMatchObject({ log: "refused", ended: "failed", why: "late" });
  });

  it("takes back one name at a time, each only once everything read for it is done and its last check stands: withdrawn while the second is prepared, the first stays taken back and the second is not sent (RFC #257 §4.3)", async () => {
    const { ann, call } = await person();
    const result = (await call("labels-two", { method: "POST", repo: PUBLIC, path: `/repos/${PUBLIC}/issues/5/labels`, body: { labels: ["p1", "p2"] } })) as any;
    expect(result).toMatchObject({ done: true, added: ["p1", "p2"] });
    const before = world.editWrites.length;
    // The identity rule's answers, in the order they are asked: the tool's entry, the first name's send, the second's.
    const answers: (boolean | "later")[] = [true, true, false];
    let asked = 0;
    const unsteered = async () => answers[Math.min(asked++, answers.length - 1)];
    const answer = (await githubUndo.run({ env: env as any, scope: { tenant: TENANT, kind: "user", id: ann.openId }, person: ann.openId, origin: { app_id: CHAT_APP, tenant_key: ORG }, said: [], recent: [], callId: "undo-two", sessionKey: "s1", unsteered } as any, { url: result.undo.url })) as any;
    expect(asked).toBe(3);
    const sent = world.editWrites.slice(before);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ method: "DELETE" });
    expect(world.labels.get(`${PUBLIC}#5`)).toEqual(["p2"]);
    // Said as it is: the first taken back, and why the rest was not.
    expect(answer).toMatchObject({ undone: true });
    expect(JSON.stringify(answer)).toContain("p1");
    expect(JSON.stringify(answer)).toMatch(/taken back or changed since/);
    // The first stays taken back in its receipt; asked again with all standing, only the second is sent.
    const again = (await githubUndo.run({ env: env as any, scope: { tenant: TENANT, kind: "user", id: ann.openId }, person: ann.openId, origin: { app_id: CHAT_APP, tenant_key: ORG }, said: [], recent: [], callId: "undo-two-again", sessionKey: "s1", unsteered: async () => true } as any, { url: result.undo.url })) as any;
    expect(again).toMatchObject({ undone: true });
    expect(world.editWrites.slice(before)).toHaveLength(2);
    expect(world.labels.get(`${PUBLIC}#5`) ?? []).toEqual([]);
  });

  it("does not take back what was changed again since: someone removed and re-added it", async () => {
    const { ann, call } = await person();
    const result = (await call("labels-later", { method: "POST", repo: PUBLIC, path: `/repos/${PUBLIC}/issues/5/labels`, body: { labels: ["p1"] } })) as any;
    const key = `${PUBLIC}#5`;
    const events = world.issueEvents.get(key)!;
    events.push({ id: 900001, event: "unlabeled", actor: { id: 31337 }, label: { name: "p1" }, created_at: new Date(Date.now() + 1000).toISOString() });
    events.push({ id: 900002, event: "labeled", actor: { id: 31337 }, label: { name: "p1" }, created_at: new Date(Date.now() + 2000).toISOString() });
    const before = world.editWrites.length;
    expect(await undo(ann, result.undo.url)).toMatchObject({ undone: false, note: expect.stringContaining("changed again since") });
    expect(world.editWrites.length).toBe(before);
    expect(world.labels.get(key)).toEqual(["p1"]);
  });

  it("tells the same request again by what was asked, never by what it came to: a retry does not undo someone's removal", async () => {
    const { call } = await person();
    const asked = { method: "POST", repo: PUBLIC, path: `/repos/${PUBLIC}/issues/5/labels`, body: { labels: ["p1"] } };
    await call("labels-first", asked, "run-1");
    // Someone takes it off; the same request comes again under a new call in the same run.
    world.labels.set(`${PUBLIC}#5`, []);
    await call("labels-retry", asked, "run-1");
    expect(world.editWrites).toHaveLength(1);
    expect(world.labels.get(`${PUBLIC}#5`)).toEqual([]);
  });

  it("sends nothing where it is already so", async () => {
    const { call } = await person();
    world.assignees.set(`${PUBLIC}#5`, ["bob"]);
    const result = await call("assign-same", { method: "POST", repo: PUBLIC, path: `/repos/${PUBLIC}/issues/5/assignees`, body: { assignees: ["@Bob"] } });
    expect(result).toMatchObject({ done: true, changed: [] });
    expect(world.editWrites).toHaveLength(0);
  });

  it("says only what GitHub's answer shows done: an assignee GitHub left out was not assigned", async () => {
    const { call } = await person();
    for (const login of ["bob", "carol"]) world.assignable.add(`${PUBLIC}:${login}`);
    world.unassignable.add("carol");
    const result = await call("assign-some", { method: "POST", repo: PUBLIC, path: `/repos/${PUBLIC}/issues/5/assignees`, body: { assignees: ["bob", "carol"] } });
    expect(result).toMatchObject({ done: true, added: ["bob"], not_done: ["carol"], undo: { tool: "github_undo" } });
    // One who cannot be assigned there at all: not sent.
    const before = world.editWrites.length;
    expect(await call("assign-none", { method: "POST", repo: PUBLIC, path: `/repos/${PUBLIC}/issues/5/assignees`, body: { assignees: ["dave"] } })).toMatchObject({ done: true, changed: [], note: expect.stringContaining("cannot be assigned") });
    expect(world.editWrites.length).toBe(before);
  });

  it("turned away by GitHub, says nothing was changed", async () => {
    const { call } = await person();
    world.editAnswer = "forbidden";
    expect(await call("labels-403", { method: "POST", repo: PUBLIC, path: `/repos/${PUBLIC}/issues/5/labels`, body: { labels: ["p1"] } })).toMatchObject({ error: expect.stringContaining("triage") });
  });

  it("with no answer, looks once, read only: so now is said as so, but not as its own doing, and offers no undo; never sent again", async () => {
    const { call } = await person();
    world.editAnswer = "lost";
    const first = (await call("labels-lost", { method: "POST", repo: PUBLIC, path: `/repos/${PUBLIC}/issues/5/labels`, body: { labels: ["p1"] } })) as any;
    // Not settled yet: said so, never as done.
    expect(first).toMatchObject({ done: false, pending: true });
    // Past the time it could still land, settled by reading only: so now, never this request's own.
    const grant = await (await person.last!).grant();
    await runInDurableObject(grant, async (_i: unknown, state: DurableObjectState) => {
      for (const [key, op] of await state.storage.list<any>({ prefix: "op:" })) if (op.kind === "labels") await state.storage.put(key, { ...op, sent_at: op.sent_at - 10 * 60_000 });
    });
    await runDurableObjectAlarm(grant);
    world.editAnswer = undefined;
    const result = (await call("labels-lost", { method: "POST", repo: PUBLIC, path: `/repos/${PUBLIC}/issues/5/labels`, body: { labels: ["p1"] } })) as any;
    expect(result).toMatchObject({ done: true, so_now: ["p1"] });
    expect(result.added).toBeUndefined();
    expect(result.undo).toBeUndefined();
    expect(result.note).toContain("could not be confirmed");
    expect(result.note).not.toContain("as the person");
    expect(world.editWrites).toHaveLength(1);
  });

  it("a write that waits for the person's first authorisation is carried on as that write, once: never as a read, never twice", async () => {
    const ann = someone();
    reported(PUBLIC, 5, "重连后消息重复");
    const alone = ann.at();
    // (The body as the model gives it: a JSON-encoded string, a strict tool schema having no free-form object.)
    const asked = { method: "POST", repo: PUBLIC, path: `/repos/${PUBLIC}/issues/5/labels`, body: JSON.stringify({ labels: ["p1"] }) };
    model.replies([call("github_api", asked)], [say("")]);
    await alone.says(`给 ${PUBLIC}#5 加个 p1 标签`);
    expect(world.editWrites).toHaveLength(0);
    // They authorise; the very write is carried on.
    model.replies(...done("加好了"));
    expect((await consent(linkOn(alone.cards().at(-1)), ann.account)).status).toBe(200);
    await alone.settle();
    expect(world.editWrites).toEqual([{ method: "POST", path: `/repos/${PUBLIC}/issues/5/labels`, body: { labels: ["p1"] } }]);
    expect(world.labels.get(`${PUBLIC}#5`)).toEqual(["p1"]);
    // Its record says what it was: a change of labels, done.
    const grant = await ann.grant();
    const ops = await runInDurableObject(grant, async (_i: unknown, state: DurableObjectState) => [...(await state.storage.list<any>({ prefix: "op:" })).entries()].filter(([, op]) => op.kind === "labels"));
    expect(ops).toHaveLength(1);
    const [key, op] = ops[0]!;
    expect(op).toMatchObject({ log: "confirmed", edit: { verb: "add", items: ["p1"], attributed: { p1: { as: "ours" } } } });
    // Made again under that same call (a replay): never sent again.
    await githubApi.run({ env: env as any, scope: { tenant: TENANT, kind: "user", id: ann.openId }, person: ann.openId, origin: { app_id: CHAT_APP, tenant_key: ORG }, said: [], recent: [], callId: key.slice("op:".length), outcome: vi.fn() } as any, asked);
    expect(world.editWrites).toHaveLength(1);
  });

  it("takes a write's body as a JSON-encoded string, or an object kept from before; one that is not JSON sends nothing", async () => {
    const sent = vi.fn();
    vi.stubGlobal("fetch", sent);
    try {
      const result = await githubApi.run({ outcome: vi.fn() } as any, { method: "POST", repo: PUBLIC, path: `/repos/${PUBLIC}/issues/5/labels`, body: "{labels: [p1]" });
      expect(result).toMatchObject({ error: expect.stringContaining("not valid JSON") });
      expect(sent).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
    // (Parsed once, the same as an object: routed alike.)
    expect(routeWrite("POST", PUBLIC, `/repos/${PUBLIC}/issues/5/labels`, JSON.parse(JSON.stringify({ labels: ["p1"] })))).toEqual(routeWrite("POST", PUBLIC, `/repos/${PUBLIC}/issues/5/labels`, { labels: ["p1"] }));
  });

  it("is a reminder's to read with, never to write with", async () => {
    const sent = vi.fn();
    vi.stubGlobal("fetch", sent);
    try {
      const result = await githubApi.run({ delegated: { names: [PUBLIC], stands: () => true, live: () => true }, outcome: vi.fn() } as any, { method: "POST", repo: PUBLIC, path: `/repos/${PUBLIC}/issues/5/labels`, body: { labels: ["p1"] } });
      expect(result).toMatchObject({ error: expect.stringContaining("only reads") });
      expect(sent).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
    expect(githubApi.delegable?.names([`看看 ${PUBLIC} 的 CI`])).toEqual([PUBLIC]);
  });

  it("re-checks each name just before its own write: one changed by someone between two takings back is left", async () => {
    const { ann, call } = await person();
    const key = `${PUBLIC}#5`;
    const result = (await call("two", { method: "POST", repo: PUBLIC, path: `/repos/${PUBLIC}/issues/5/labels`, body: { labels: ["p1", "p2"] } })) as any;
    expect(result.added).toEqual(["p1", "p2"]);
    let first = true;
    world.editHook = (method) => {
      // After the first name is taken back, someone takes the second off and puts it back.
      if (method === "DELETE" && !first) return undefined;
      if (method === "DELETE") {
        first = false;
        queueMicrotask(() => (byOther(key, "unlabeled", "p2"), byOther(key, "labeled", "p2")));
      }
      return undefined;
    };
    const undone = (await undo(ann, result.undo.url)) as any;
    expect(undone.note).toContain("p1");
    expect(undone.note).toContain("p2 (changed again since");
    expect(world.labels.get(key)).toEqual(["p2"]);
  });

  it("says done only for what GitHub's answer shows, keeps each name's own state, and goes on from it on a retry", async () => {
    const { ann, call } = await person();
    const key = `${PUBLIC}#5`;
    const result = (await call("two-retry", { method: "POST", repo: PUBLIC, path: `/repos/${PUBLIC}/issues/5/labels`, body: { labels: ["p1", "p2"] } })) as any;
    // The second taking back is turned away for now (503).
    world.editHook = (method, path) => (method === "DELETE" && path.endsWith("/p2") ? Response.json({ message: "unavailable" }, { status: 503 }) : undefined);
    const partly = (await undo(ann, result.undo.url)) as any;
    expect(partly).toMatchObject({ undone: true });
    expect(world.labels.get(key)).toEqual(["p2"]);
    // Asked again: only what is left is sent; then it is all taken back, and a third asking says so.
    world.editHook = undefined;
    const sentBefore = world.editWrites.length;
    expect(await undo(ann, result.undo.url, "retry")).toMatchObject({ undone: true });
    expect(world.editWrites.slice(sentBefore).map((each) => each.path)).toEqual([`/repos/${PUBLIC}/issues/5/labels/p2`]);
    expect(world.labels.get(key)).toEqual([]);
    expect(await undo(ann, result.undo.url, "third")).toMatchObject({ undone: true, already: true });
  });

  it("does not say an assignee was put back where GitHub's answer does not show them so", async () => {
    const { ann, call } = await person();
    world.assignees.set(`${PUBLIC}#5`, ["bob"]);
    const result = (await call("unassign", { method: "DELETE", repo: PUBLIC, path: `/repos/${PUBLIC}/issues/5/assignees`, body: { assignees: ["bob"] } })) as any;
    expect(result).toMatchObject({ removed: ["bob"] });
    // bob can no longer be assigned: GitHub answers 2xx, without him.
    world.unassignable.add("bob");
    const undone = (await undo(ann, result.undo.url)) as any;
    expect(undone).toMatchObject({ undone: false, note: expect.stringContaining("bob (GitHub's answer does not show it changed back)") });
    expect(world.assignees.get(`${PUBLIC}#5`)).toEqual([]);
  });

  it("claims one event once: two changes of the same label at once make one write, and only one is anyone's", async () => {
    const { call } = await person();
    const asked = { method: "POST", repo: PUBLIC, path: `/repos/${PUBLIC}/issues/5/labels`, body: { labels: ["p1"] } };
    const [a, b] = (await Promise.all([call("race-a", asked), call("race-b", asked)])) as any[];
    expect(world.editWrites).toHaveLength(1);
    const claims = [a, b].filter((each) => each.added?.includes("p1"));
    expect(claims.length).toBeLessThanOrEqual(1);
  });

  it("keeps a label named like a dot segment to one label: never sent as a path that would mean all of them", async () => {
    const { ann, call } = await person();
    expect(routeWrite("DELETE", PUBLIC, `/repos/${PUBLIC}/issues/5/labels/%2E%2E`, null)).toMatchObject({ error: expect.stringContaining("nothing was sent") });
    // Added by its name in a body (where it is only a name), it cannot be taken back as a path: left, and said.
    const result = (await call("dots", { method: "POST", repo: PUBLIC, path: `/repos/${PUBLIC}/issues/5/labels`, body: { labels: [".."] } })) as any;
    expect(result.added).toEqual([".."]);
    const undone = (await undo(ann, result.undo.url)) as any;
    expect(undone.error ?? undone.note).toContain("..");
    expect(world.editWrites.filter((each) => each.method === "DELETE")).toHaveLength(0);
    expect(world.labels.get(`${PUBLIC}#5`)).toEqual([".."]);
  });

  it("matches a label by its whole name, an @ and all", async () => {
    const { call } = await person();
    expect(await call("at-label", { method: "POST", repo: PUBLIC, path: `/repos/${PUBLIC}/issues/5/labels`, body: { labels: ["@ops"] } })).toMatchObject({ added: ["@ops"] });
  });

  it("a taking back whose answer was lost, and that someone has undone since, is not sent again over theirs", async () => {
    const { ann, call } = await person();
    const key = `${PUBLIC}#5`;
    const result = (await call("lost-undo", { method: "POST", repo: PUBLIC, path: `/repos/${PUBLIC}/issues/5/labels`, body: { labels: ["p1"] } })) as any;
    // The taking back goes through, its answer lost.
    world.editAnswer = "lost";
    const first = (await undo(ann, result.undo.url)) as any;
    expect(world.labels.get(key)).toEqual([]);
    expect(JSON.stringify(first)).not.toContain("taken off again");
    world.editAnswer = undefined;
    // Someone puts it back; long after, the person asks again.
    byOther(key, "labeled", "p1");
    const grant = await ann.grant();
    await runInDurableObject(grant, async (_i: unknown, state: DurableObjectState) => {
      for (const [k, op] of await state.storage.list<any>({ prefix: "op:undo:" })) await state.storage.put(k, { ...op, steps: Object.fromEntries(Object.entries(op.steps).map(([n, st]: [string, any]) => [n, { ...st, sent_at: st.sent_at - 10 * 60_000 }])) });
    });
    const writes = world.editWrites.length;
    const again = (await undo(ann, result.undo.url, "again")) as any;
    expect(world.editWrites.length).toBe(writes);
    expect(world.labels.get(key)).toEqual(["p1"]);
    expect(JSON.stringify(again)).toContain("changed again since");
  });

  it("says what a change came to again only under the authorisation it was made under: otherwise only how it stands", async () => {
    const { ann, call } = await person();
    const asked = { method: "POST", repo: PUBLIC, path: `/repos/${PUBLIC}/issues/5/labels`, body: { labels: ["p1"] } };
    expect(await call("replay", asked)).toMatchObject({ added: ["p1"], on: "重连后消息重复" });
    await (await ann.grant()).drop();
    const again = (await call("replay", asked)) as any;
    expect(JSON.stringify(again)).not.toContain("重连后消息重复");
    expect(again.added).toBeUndefined();
    expect(world.editWrites).toHaveLength(1);
  });

  it("does not offer to take back what the person's account did in that window by another way", async () => {
    const { ann, call } = await person();
    // The same account adds it by hand (not through this service) just as the request is in flight; the request itself then adds nothing.
    world.interleave = { by: ann.account, event: "labeled", item: "p1" };
    world.editHook = (method, path) => {
      if (method === "POST" && path.endsWith("/labels")) world.labels.set(`${PUBLIC}#5`, ["p1"]);
      return undefined;
    };
    const result = (await call("by-hand", { method: "POST", repo: PUBLIC, path: `/repos/${PUBLIC}/issues/5/labels`, body: { labels: ["p1"] } })) as any;
    expect(result.added).toBeUndefined();
    expect(result.undo).toBeUndefined();
    expect(result.account_acted ?? result.so_now).toEqual(["p1"]);
  });

  it("says each name is not known where GitHub could not be read to settle it", async () => {
    const { ann, call } = await person();
    world.editAnswer = "lost";
    await call("unread", { method: "POST", repo: PUBLIC, path: `/repos/${PUBLIC}/issues/5/labels`, body: { labels: ["p1"] } });
    world.editAnswer = undefined;
    world.looked.set(`${PUBLIC}#5`, 502);
    const grant = await ann.grant();
    await runInDurableObject(grant, async (_i: unknown, state: DurableObjectState) => {
      for (const [k, op] of await state.storage.list<any>({ prefix: "op:" })) if (op.kind === "labels") await state.storage.put(k, { ...op, sent_at: op.sent_at - 25 * 3_600_000 });
    });
    await runDurableObjectAlarm(grant);
    world.looked.delete(`${PUBLIC}#5`);
    const result = (await call("unread", { method: "POST", repo: PUBLIC, path: `/repos/${PUBLIC}/issues/5/labels`, body: { labels: ["p1"] } })) as any;
    expect(result).toMatchObject({ unknown: ["p1"] });
    expect(result.note).toContain("Not known");
  });

  it("says a label it added is taken off again, not put back", async () => {
    const { ann, call } = await person();
    const result = (await call("direction", { method: "POST", repo: PUBLIC, path: `/repos/${PUBLIC}/issues/5/labels`, body: { labels: ["p1"] } })) as any;
    expect(((await undo(ann, result.undo.url)) as any).note).toContain("taken off again");
  });

  it("lets go of settled changes long past, never one under way: the person is not stopped by old ones", async () => {
    const { ann, call } = await person();
    const grant = await ann.grant();
    await runInDurableObject(grant, async (_i: unknown, state: DurableObjectState) => {
      for (let i = 0; i < 30; i++) await state.storage.put(`op:old-${i}`, { kind: "labels", repo: PUBLIC, repo_id: 101, private: false, title: "", body: "", number: 900 + i, log: "confirmed", stage: "posted", edit: { verb: "add", items: ["x"], targets: ["x"], attributed: {} }, created_at: 1, deadline: 2, generation: 1, v: 2 });
      await state.storage.put("intent:r:101#900:x", "old-0");
    });
    expect(await call("room", { method: "POST", repo: PUBLIC, path: `/repos/${PUBLIC}/issues/5/labels`, body: { labels: ["p1"] } })).toMatchObject({ added: ["p1"] });
    const left = await runInDurableObject(grant, async (_i: unknown, state: DurableObjectState) => [(await state.storage.get("op:old-0")) === undefined, (await state.storage.get("intent:r:101#900:x")) === undefined]);
    expect(left).toEqual([true, true]);
  });

  const oldOps = (count: number, extra: Record<string, unknown> = {}) => async (_i: unknown, state: DurableObjectState) => {
    for (let i = 0; i < count; i++) await state.storage.put(`op:old-${i}`, { kind: "labels", repo: PUBLIC, repo_id: 101, private: false, title: "", body: "", number: 900 + i, log: "confirmed", stage: "posted", edit: { verb: "add", items: ["x"], targets: ["x"], attributed: {} }, created_at: 10 + i, deadline: 20 + i, generation: 1, v: 2, ...extra });
  };

  it("a change let go of leaves its end under its call: the same call again is that answer, never sent again", async () => {
    const { ann, call } = await person();
    const asked = { method: "POST", repo: PUBLIC, path: `/repos/${PUBLIC}/issues/5/labels`, body: { labels: ["p1"] } };
    await call("orig", asked);
    const grant = await ann.grant();
    await runInDurableObject(grant, async (_i: unknown, state: DurableObjectState) => {
      const op = await state.storage.get<any>("op:orig");
      await state.storage.put("op:orig", { ...op, created_at: 1, deadline: 2 });
    });
    await runInDurableObject(grant, oldOps(29));
    world.labels.set(`${PUBLIC}#7`, []);
    reported(PUBLIC, 7, "另一个");
    await call("next", { ...asked, path: `/repos/${PUBLIC}/issues/7/labels` });
    expect(await runInDurableObject(grant, async (_i: unknown, state: DurableObjectState) => (await state.storage.get("op:orig")) === undefined)).toBe(true);
    // Someone takes the label off; the original call comes again.
    world.labels.set(`${PUBLIC}#5`, []);
    const writes = world.editWrites.length;
    const again = (await call("orig", asked)) as any;
    expect(world.editWrites.length).toBe(writes);
    expect(again).toMatchObject({ done: true, note: expect.stringContaining("Nothing was sent again") });
    expect(world.labels.get(`${PUBLIC}#5`)).toEqual([]);
  });

  it("ends plans never sent whose time is over, so they do not fill the room", async () => {
    const { ann, call } = await person();
    const grant = await ann.grant();
    await runInDurableObject(grant, oldOps(30, { log: "planned", stage: "asked" }));
    expect(await call("after-plans", { method: "POST", repo: PUBLIC, path: `/repos/${PUBLIC}/issues/5/labels`, body: { labels: ["p1"] } })).toMatchObject({ added: ["p1"] });
    const receipt = await runInDurableObject(grant, async (_i: unknown, state: DurableObjectState) => state.storage.get<any>("receipt:old-0"));
    expect(receipt).toMatchObject({ answer: "abandoned" });
  });

  it("says what a taking back came to only under the authorisation it was made under", async () => {
    const { ann, call } = await person();
    const result = (await call("undo-redact", { method: "POST", repo: PUBLIC, path: `/repos/${PUBLIC}/issues/5/labels`, body: { labels: ["p1", "p2"] } })) as any;
    await undo(ann, result.undo.url);
    await (await ann.grant()).drop();
    const again = (await undo(ann, result.undo.url, "after-drop")) as any;
    expect(JSON.stringify(again)).not.toMatch(/p1|p2/);
  });

  it("a taking back that never reached GitHub, the label then removed by hand, is not said to be this one's", async () => {
    const { ann, call } = await person();
    const key = `${PUBLIC}#5`;
    const result = (await call("never-reached", { method: "POST", repo: PUBLIC, path: `/repos/${PUBLIC}/issues/5/labels`, body: { labels: ["p1"] } })) as any;
    world.editHook = () => {
      throw new Error("network");
    };
    await undo(ann, result.undo.url);
    world.editHook = undefined;
    expect(world.labels.get(key)).toEqual(["p1"]);
    // Thirty seconds later the person takes it off by hand (not through this service).
    const list = world.issueEvents.get(key)!;
    list.push({ id: 700001, event: "unlabeled", actor: { id: ann.account }, performed_via_github_app: null, label: { name: "p1" }, created_at: new Date(Date.now() + 30_000).toISOString() });
    world.labels.set(key, []);
    const grant = await ann.grant();
    await runInDurableObject(grant, async (_i: unknown, state: DurableObjectState) => {
      for (const [k, op] of await state.storage.list<any>({ prefix: "op:undo:" })) await state.storage.put(k, { ...op, steps: Object.fromEntries(Object.entries(op.steps).map(([n, st]: [string, any]) => [n, { ...st, sent_at: (st.sent_at ?? Date.now()) - 10 * 60_000 }])) });
      for (const [k, op] of await state.storage.list<any>({ prefix: "op:undo:" })) void k, void op;
    });
    const again = (await undo(ann, result.undo.url, "again")) as any;
    expect(again.undone).toBe(false);
    expect(JSON.stringify(again)).toContain("whose doing not known");
  });

  it("names a label once, as GitHub matches it, whatever spellings were given", async () => {
    const { call } = await person();
    const result = (await call("spellings", { method: "POST", repo: PUBLIC, path: `/repos/${PUBLIC}/issues/5/labels`, body: { labels: ["Bug", "bug", "BUG"] } })) as any;
    expect(world.editWrites).toEqual([{ method: "POST", path: `/repos/${PUBLIC}/issues/5/labels`, body: { labels: ["Bug"] } }]);
    expect(result.added).toEqual(["Bug"]);
  });

  it("refuses a change whose write cannot be made before anything is claimed", async () => {
    const { ann } = await person();
    world.labels.set(`${PUBLIC}#5`, [".."]);
    const grant = await ann.grant();
    const answer = await grant.editMembers("dots-remove", { kind: "labels", repo: PUBLIC, repo_id: world.repos.get(PUBLIC)!.id, private: false, number: 5, verb: "remove", items: [".."], brain: "b" }, async () => "yes" as const);
    expect(answer).toMatchObject({ state: "kept", op: { log: "refused" } });
    expect((answer as any).op.sent_at).toBeUndefined();
    expect(world.editWrites).toHaveLength(0);
  });

  const evictNow = async (ann: ReturnType<typeof someone>, call: string) => {
    const grant = await ann.grant();
    await runInDurableObject(grant, async (_i: unknown, state: DurableObjectState) => {
      const op = await state.storage.get<any>(`op:${call}`);
      await state.storage.put(`op:${call}`, { ...op, created_at: 1, deadline: 2 });
    });
    await runInDurableObject(grant, oldOps(29));
  };

  it("keeps in a receipt the same distinctions the full answer made: nobody assigned, already so", async () => {
    const { ann, call } = await person();
    world.assignable.add(`${PUBLIC}:carol`);
    world.unassignable.add("carol");
    const first = (await call("nobody", { method: "POST", repo: PUBLIC, path: `/repos/${PUBLIC}/issues/5/assignees`, body: { assignees: ["carol"] } })) as any;
    expect(first).toMatchObject({ done: false, not_done: ["carol"] });
    await evictNow(ann, "nobody");
    reported(PUBLIC, 8, "x");
    await call("make-room", { method: "POST", repo: PUBLIC, path: `/repos/${PUBLIC}/issues/8/labels`, body: { labels: ["q"] } });
    const again = (await call("nobody", { method: "POST", repo: PUBLIC, path: `/repos/${PUBLIC}/issues/5/assignees`, body: { assignees: ["carol"] } })) as any;
    expect(again).toMatchObject({ done: false, note: expect.stringContaining("was not made") });
    expect(JSON.stringify(again)).not.toContain("carol");
  });

  it("a taking back that never reached GitHub does not claim an event another request of the person's claimed", async () => {
    const { ann, call } = await person();
    const result = (await call("claimed-add", { method: "POST", repo: PUBLIC, path: `/repos/${PUBLIC}/issues/5/labels`, body: { labels: ["p1"] } })) as any;
    world.editHook = () => {
      throw new Error("network");
    };
    await undo(ann, result.undo.url);
    world.editHook = undefined;
    // The person then takes it off through another request, which links GitHub's event to itself.
    expect(await call("claimed-remove", { method: "DELETE", repo: PUBLIC, path: `/repos/${PUBLIC}/issues/5/labels/p1`, body: null })).toMatchObject({ removed: ["p1"] });
    const grant = await ann.grant();
    await runInDurableObject(grant, async (_i: unknown, state: DurableObjectState) => {
      for (const [k, op] of await state.storage.list<any>({ prefix: "op:undo:" })) await state.storage.put(k, { ...op, steps: Object.fromEntries(Object.entries(op.steps).map(([n, st]: [string, any]) => [n, { ...st, sent_at: st.sent_at }])) });
    });
    const again = (await undo(ann, result.undo.url, "again")) as any;
    expect(again.undone).toBe(false);
  });

  it("a taking back made at once, whose answer was lost, is told by its own event, not taken for someone else's", async () => {
    const { ann, call } = await person();
    const key = `${PUBLIC}#5`;
    const result = (await call("quick-add", { method: "POST", repo: PUBLIC, path: `/repos/${PUBLIC}/issues/5/labels`, body: { labels: ["p1"] } })) as any;
    world.editAnswer = "lost";
    await undo(ann, result.undo.url);
    world.editAnswer = undefined;
    expect(world.labels.get(key)).toEqual([]);
    const again = (await undo(ann, result.undo.url, "again")) as any;
    expect(again).toMatchObject({ undone: true });
    expect(JSON.stringify(again)).not.toContain("someone else");
  });

  it("keeps in a receipt what was asked and could not be done: one assignee who cannot be assigned there", async () => {
    const { ann, call } = await person();
    world.assignable.add(`${PUBLIC}:bob`);
    const first = (await call("two-assign", { method: "POST", repo: PUBLIC, path: `/repos/${PUBLIC}/issues/5/assignees`, body: { assignees: ["bob", "dave"] } })) as any;
    expect(first).toMatchObject({ added: ["bob"], note: expect.stringContaining("dave (cannot be assigned there)") });
    const none = (await call("none-assign", { method: "POST", repo: PUBLIC, path: `/repos/${PUBLIC}/issues/5/assignees`, body: { assignees: ["erin"] } })) as any;
    expect(none.note).toContain("cannot be assigned");
    for (const each of ["two-assign", "none-assign"]) await evictNow(ann, each);
    reported(PUBLIC, 8, "x");
    await call("make-room-2", { method: "POST", repo: PUBLIC, path: `/repos/${PUBLIC}/issues/8/labels`, body: { labels: ["q"] } });
    await call("make-room-3", { method: "POST", repo: PUBLIC, path: `/repos/${PUBLIC}/issues/8/labels`, body: { labels: ["r"] } });
    expect(((await call("two-assign", { method: "POST", repo: PUBLIC, path: `/repos/${PUBLIC}/issues/5/assignees`, body: { assignees: ["bob", "dave"] } })) as any).note).toContain("in part");
    expect(((await call("none-assign", { method: "POST", repo: PUBLIC, path: `/repos/${PUBLIC}/issues/5/assignees`, body: { assignees: ["erin"] } })) as any).note).toContain("was not made");
  });

  it("a taking back whose answer was lost before GitHub listed its event is looked at again, not settled as someone else's", async () => {
    const { ann, call } = await person();
    const result = (await call("lag", { method: "POST", repo: PUBLIC, path: `/repos/${PUBLIC}/issues/5/labels`, body: { labels: ["p1"] } })) as any;
    world.editAnswer = "lost";
    await undo(ann, result.undo.url);
    world.editAnswer = undefined;
    world.eventsLag = true;
    const early = (await undo(ann, result.undo.url, "early")) as any;
    expect(JSON.stringify(early)).not.toContain("someone else");
    expect(early.undone).toBe(false);
    world.eventsLag = false;
    expect(await undo(ann, result.undo.url, "later")).toMatchObject({ undone: true });
  });

  it("settles a taking back whose answer was lost by this object's own wake-up alone, reading only", async () => {
    const { ann, call } = await person();
    const result = (await call("alarm-undo", { method: "POST", repo: PUBLIC, path: `/repos/${PUBLIC}/issues/5/labels`, body: { labels: ["p1"] } })) as any;
    world.editAnswer = "lost";
    // (GitHub lists the taking back's event only later.)
    world.editHook = (method) => ((world.eventsLag = method === "DELETE"), undefined);
    await undo(ann, result.undo.url);
    world.editAnswer = undefined;
    world.editHook = undefined;
    const grant = await ann.grant();
    const before = await runInDurableObject(grant, async (_i: unknown, state: DurableObjectState) => ({ alarm: await state.storage.getAlarm(), steps: [...(await state.storage.list<any>({ prefix: "op:undo:" })).values()][0].steps }));
    expect(before.steps.p1.state).toBe("unknown");
    expect(before.alarm).not.toBeNull();
    // GitHub lists the event now; nothing is asked again; only the wake-up runs.
    world.eventsLag = false;
    const writes = world.editWrites.length;
    await runDurableObjectAlarm(grant);
    const after = await runInDurableObject(grant, async (_i: unknown, state: DurableObjectState) => [...(await state.storage.list<any>({ prefix: "op:undo:" })).values()][0].steps);
    expect(after.p1).toMatchObject({ state: "done", event: expect.any(Number) });
    expect(world.editWrites.length).toBe(writes);
    // The change itself is marked taken back: asked again, it no longer offers to be.
    const replay = (await call("alarm-undo", { method: "POST", repo: PUBLIC, path: `/repos/${PUBLIC}/issues/5/labels`, body: { labels: ["p1"] } })) as any;
    expect(replay.undo).toBeUndefined();
    expect(world.editWrites.length).toBe(writes);
  });

  it("stops looking at a lost taking back once the authorisation it was made under is gone for good, saying neither way", async () => {
    const { ann, call } = await person();
    const result = (await call("gone-undo", { method: "POST", repo: PUBLIC, path: `/repos/${PUBLIC}/issues/5/labels`, body: { labels: ["p1"] } })) as any;
    world.editAnswer = "lost";
    world.editHook = (method) => ((world.eventsLag = method === "DELETE"), undefined);
    await undo(ann, result.undo.url);
    world.editAnswer = undefined;
    world.editHook = undefined;
    const grant = await ann.grant();
    await grant.drop();
    await runDurableObjectAlarm(grant);
    const after = await runInDurableObject(grant, async (_i: unknown, state: DurableObjectState) => ({ steps: [...(await state.storage.list<any>({ prefix: "op:undo:" })).values()][0].steps, alarm: await state.storage.getAlarm() }));
    expect(after.steps.p1).toEqual({ state: "kept", why: "unverifiable", cause: "authorisation" });
    expect(after.alarm).toBeNull();
    // Asked again: that its result cannot be confirmed, never that nothing changed.
    const again = (await undo(ann, result.undo.url, "reopened")) as any;
    expect(again.note).toContain("cannot be confirmed");
    expect(again.note).toContain("no longer the one in place");
    expect(JSON.stringify(again)).not.toMatch(/nothing was changed|p1/);
  });

  it.each(["issue", "events"])("ends a lost taking back as not to be verified once the %s cannot be read for a day, and stops looking", async (which) => {
    const { ann, call } = await person();
    const result = (await call(`unread-${which}`, { method: "POST", repo: PUBLIC, path: `/repos/${PUBLIC}/issues/5/labels`, body: { labels: ["p1"] } })) as any;
    world.editAnswer = "lost";
    world.editHook = (method) => ((world.eventsLag = method === "DELETE"), undefined);
    await undo(ann, result.undo.url);
    world.editAnswer = undefined;
    world.editHook = undefined;
    world.eventsLag = false;
    world.readHook = (path) => (which === "issue" ? path.endsWith("/issues/5") : path.endsWith("/issues/5/events")) && path.startsWith("/repositories/") ? Response.json({ message: "Not Found" }, { status: 404 }) : undefined;
    const grant = await ann.grant();
    await runInDurableObject(grant, async (_i: unknown, state: DurableObjectState) => {
      for (const [k, op] of await state.storage.list<any>({ prefix: "op:undo:" })) await state.storage.put(k, { ...op, steps: Object.fromEntries(Object.entries(op.steps).map(([n, st]: [string, any]) => [n, { ...st, sent_at: st.sent_at - 48 * 3_600_000 }])) });
    });
    const writes = world.editWrites.length;
    await runDurableObjectAlarm(grant);
    const after = await runInDurableObject(grant, async (_i: unknown, state: DurableObjectState) => ({ steps: [...(await state.storage.list<any>({ prefix: "op:undo:" })).values()][0].steps, alarm: await state.storage.getAlarm() }));
    expect(after.steps.p1).toEqual({ state: "kept", why: "unverifiable", cause: "evidence" });
    expect(after.alarm).toBeNull();
    expect(world.editWrites.length).toBe(writes);
  });

  it.each([
    ["503", () => Response.json({ message: "unavailable" }, { status: 503 }), "GitHub could not be asked just now"],
    ["a limit", () => new Response("", { status: 403, headers: { "retry-after": "30" } }), "GitHub could not be asked just now"],
    ["secondary limit message", () => Response.json({ message: "You have exceeded a secondary rate limit. Please wait a few minutes before you try again." }, { status: 403, headers: { "x-ratelimit-remaining": "4000" } }), "GitHub could not be asked just now"],
    ["redirect", () => new Response(null, { status: 307, headers: { location: "https://api.github.com/repositories/101" } }), "could not be verified just now"],
  ])("pauses a taking back on GitHub's %s, keeping what was done, and goes on when asked again", async (_name, failing, said) => {
    const { ann, call } = await person();
    const result = (await call(`pause-${_name}`, { method: "POST", repo: PUBLIC, path: `/repos/${PUBLIC}/issues/5/labels`, body: { labels: ["p1", "p2"] } })) as any;
    let looks = 0;
    world.readHook = (path) => (path.toLowerCase() === `/repos/${PUBLIC.toLowerCase()}` && ++looks === 2 ? failing() : undefined);
    const partly = (await undo(ann, result.undo.url)) as any;
    expect(partly).toMatchObject({ undone: true, taken_back: ["p1"], may_ask_again: true });
    expect(partly.note).toContain(said);
    expect(partly.note).not.toMatch(/no longer means|cannot see or change/);
    // While the issue is held by something under way: what is known, from the record, and nothing written.
    world.readHook = undefined;
    const grant = await ann.grant();
    const repoId = world.repos.get(PUBLIC)!.id;
    await runInDurableObject(grant, async (_i: unknown, state: DurableObjectState) => state.storage.put(`lease:issue:${repoId}#5`, { until: Date.now() + 60_000 }));
    const writes = world.editWrites.length;
    const held = (await undo(ann, result.undo.url, "while-held")) as any;
    expect(held).toMatchObject({ undone: true, taken_back: ["p1"], may_ask_again: true });
    expect(world.editWrites.length).toBe(writes);
    await runInDurableObject(grant, async (_i: unknown, state: DurableObjectState) => state.storage.delete(`lease:issue:${repoId}#5`));
    expect(await undo(ann, result.undo.url, "again")).toMatchObject({ undone: true, taken_back: ["p1", "p2"] });
    expect(world.labels.get(`${PUBLIC}#5`)).toEqual([]);
  });

  it("while the issue is held, with no taking back begun yet, says its state is not available, and writes nothing", async () => {
    const { ann, call } = await person();
    const result = (await call("held-fresh", { method: "POST", repo: PUBLIC, path: `/repos/${PUBLIC}/issues/5/labels`, body: { labels: ["p1"] } })) as any;
    const grant = await ann.grant();
    const repoId = world.repos.get(PUBLIC)!.id;
    await runInDurableObject(grant, async (_i: unknown, state: DurableObjectState) => state.storage.put(`lease:issue:${repoId}#5`, { until: Date.now() + 60_000 }));
    const writes = world.editWrites.length;
    expect(((await undo(ann, result.undo.url)) as any).note).toContain("not available just now");
    expect(world.editWrites.length).toBe(writes);
  });

  it("makes a comment by the same path as github_comment", async () => {
    const { call } = await person();
    const result = await call("comment-api", { method: "POST", repo: PUBLIC, path: `/repos/${PUBLIC}/issues/5/comments`, body: { body: "看过了" } });
    expect(result).toMatchObject({ posted: true, number: 5 });
    expect(world.commentWrites).toHaveLength(1);
  });

  it("sends nothing for a high-impact or unknown write", async () => {
    const { call } = await person();
    const before = world.writes.length;
    expect(await call("merge", { method: "PUT", repo: PUBLIC, path: `/repos/${PUBLIC}/pulls/5/merge`, body: {} })).toMatchObject({ error: expect.stringContaining("nothing was sent") });
    expect(await call("collab", { method: "PUT", repo: PUBLIC, path: `/repos/${PUBLIC}/collaborators/x`, body: {} })).toMatchObject({ error: expect.stringContaining("nothing was sent") });
    expect(world.writes.length).toBe(before);
    expect(world.editWrites).toHaveLength(0);
  });
});

describe("the identity rule and a request's repositories pinned (RFC #257 step 4, §24)", () => {
  const reads = (args: Record<string, unknown>) => call("github_read", args);

  /** The registry, as this conversation reaches it, its syncHolders failing while `down()` says so. */
  const registryDown = (down: () => boolean) => {
    const real = (env as any).REGISTRY.getByName.bind((env as any).REGISTRY);
    return vi.spyOn((env as any).REGISTRY, "getByName").mockImplementation((name: unknown) => {
      const target = real(name);
      return new Proxy(target, { get: (t, key) => (key === "syncHolders" ? async (...args: unknown[]) => { if (down()) throw new Error("registry unreachable"); return (t as any).syncHolders(...args); } : (t as any)[key]) });
    });
  };

  it("does not read in the person's name while it cannot be confirmed that their messages are held; asked again once the registry answers, it reads", async () => {
    const ann = someone();
    const alone = ann.at();
    world.repos.set(PRIVATE, { ...world.repos.get(PRIVATE)!, members: [ann.account] });
    reported(PRIVATE, 7, "要等确认之后才读");
    let down = true;
    const spy = registryDown(() => down);
    try {
      model.replies([reads({ repo: PRIVATE, what: "issue", number: 7 })], [say("")]);
      await alone.says(`看看 ${PRIVATE}#7 说了什么`);
      model.replies(...done("等一下"));
      await consent(linkOn(alone.cards().at(-1)), ann.account);
      await alone.settle();
      const first = JSON.stringify(modelCalls.flatMap((each) => toolOutputs(each)));
      expect(first).not.toContain("要等确认之后才读");
      expect(first).toContain("This system stopped the operation before reading anything");
    } finally {
      down = false;
      spy.mockRestore();
    }
    // The registry answers again: asked again, it reads.
    model.replies([reads({ repo: PRIVATE, what: "issue", number: 7 })], ...done("读到了"));
    await alone.says(`再看看 ${PRIVATE}#7`);
    expect(toolOutputs()[0]).toMatchObject({ title: "要等确认之后才读" });
  });

  it("says later while the hold of its messages is still queued behind fifty others for the registry; asked again once the registry answers, a new request reads (the original request is not carried on)", async () => {
    const ann = someone();
    const alone = ann.at();
    world.repos.set(PRIVATE, { ...world.repos.get(PRIVATE)!, members: [ann.account] });
    reported(PRIVATE, 7, "排在第五十一个");
    model.replies([reads({ repo: PRIVATE, what: "issue", number: 7 })], [say("")]);
    await alone.says(`看看 ${PRIVATE}#7 说了什么`);
    expect(toolOutputs()[0]).toMatchObject({ waiting: true });
    // Fifty other messages owed to the registry before this one: the registry writes down at most fifty at once.
    await runInDurableObject(alone.stub, async (_i: unknown, state: DurableObjectState) => {
      const row = state.storage.sql.exec("SELECT value FROM meta WHERE key = 'holders_sync'").toArray()[0] as { value: string } | undefined;
      const queue = JSON.parse(row?.value ?? "{}") as Record<string, number>;
      // (Its own message's hold owed, not recorded yet: as it stands before the registry has written it down.)
      const ours = `feishu:message:om_${ann.openId}_1`;
      state.storage.sql.exec("DELETE FROM meta WHERE key = ?", `held:${ours}`);
      queue[ours] = 1_000_000;
      for (let i = 0; i < 50; i++) queue[`feishu:message:om_elsewhere_${i}`] = -1000 + i;
      state.storage.sql.exec("INSERT OR REPLACE INTO meta (key, value) VALUES ('holders_sync', ?)", JSON.stringify(queue));
    });
    // The registry takes one batch (the fifty before it), and is not reached again before the request is carried on.
    let batches = 0;
    const sent: string[][] = [];
    const real = (env as any).REGISTRY.getByName.bind((env as any).REGISTRY);
    const spy = vi.spyOn((env as any).REGISTRY, "getByName").mockImplementation((name: unknown) => {
      const target = real(name);
      return new Proxy(target, { get: (t, key) => (key === "syncHolders" ? async (at: string, entries: { subject: string }[]) => { if (++batches > 1) throw new Error("registry unreachable"); sent.push(entries.map((each) => each.subject)); return (t as any).syncHolders(at, entries); } : (t as any)[key]) });
    });
    try {
      model.replies(...done("等等"));
      await consent(linkOn(alone.cards().at(-1)), ann.account);
      await alone.settle();
    } finally {
      spy.mockRestore();
    }
    expect(sent[0]).toHaveLength(50);
    expect(sent[0]).not.toContain(`feishu:message:om_${ann.openId}_1`);
    const first = JSON.stringify(modelCalls.flatMap((each) => toolOutputs(each)));
    expect(first).not.toContain("排在第五十一个");
    expect(first).toContain("This system stopped the operation before reading anything");
    // Asked again once the registry answers: a new request, which reads. (Not the original request carried on: that ended at "later".)
    model.replies([reads({ repo: PRIVATE, what: "issue", number: 7 })], ...done("读到了"));
    await alone.says(`再看看 ${PRIVATE}#7`);
    expect(toolOutputs()[0]).toMatchObject({ title: "排在第五十一个" });
  });

  it("holds a waiting request's own messages whether or not they name a repository: one recalled while it waited creates nothing", async () => {
    const ann = someone();
    const alone = ann.at();
    // Her words name no repository (the model works out which): nothing anchors them, only the request's own hold.
    model.replies([opens(PUBLIC)], [say("")]);
    const said = await alone.says("在我们那个仓库提个 issue：重连后消息重复");
    expect(toolOutputs()[0]).toMatchObject({ waiting: true });
    await receiveFeishu(env as any, APP, { schema: "2.0", header: { event_type: "im.message.recalled_v1", tenant_key: ORG, app_id: CHAT_APP, create_time: String(Date.now()) }, event: { message_id: said, chat_id: `oc_${ann.openId}`, recall_time: String(Date.now()), recall_type: "message_owner" } });
    model.replies(...done("好"));
    await consent(linkOn(alone.cards().at(-1)), ann.account);
    await alone.settle();
    expect(world.writes.filter((each) => each.repo === PUBLIC.toLowerCase() || each.repo === PUBLIC)).toHaveLength(0);
  });

  it("stops only the request whose own message was recalled: another request made in the same batch goes on", async () => {
    const ann = someone();
    const alone = ann.at();
    world.repos.set(PRIVATE, { ...world.repos.get(PRIVATE)!, members: [ann.account] });
    // Two requests in one batch, each resting on its own message.
    await alone.stub.ingest(alone.event(`在 ${PUBLIC} 提个 issue：第一件`));
    await alone.stub.ingest(alone.event(`在 ${PRIVATE} 提个 issue：第二件`));
    model.replies([opens(PUBLIC, "第一件"), opens(PRIVATE, "第二件")], [say("")]);
    await rest(alone.stub);
    expect(toolOutputs()).toMatchObject([{ waiting: true }, { waiting: true }]);
    // The second message is recalled while both wait.
    await receiveFeishu(env as any, APP, { schema: "2.0", header: { event_type: "im.message.recalled_v1", tenant_key: ORG, app_id: CHAT_APP, create_time: String(Date.now()) }, event: { message_id: `om_${ann.openId}_2`, chat_id: `oc_${ann.openId}`, recall_time: String(Date.now()), recall_type: "message_owner" } });
    model.replies(...done("好"), ...done("好"));
    await consent(linkOn(alone.cards().at(-1)), ann.account);
    await alone.settle();
    await alone.settle().catch(() => undefined);
    const titles = world.writes.map((each: any) => each.body?.title ?? each.title);
    expect(titles).toContain("第一件");
    expect(titles).not.toContain("第二件");
  });

  it("reads nothing in the person's name once the message the request rests on was recalled while it waited", async () => {
    const ann = someone();
    const alone = ann.at();
    world.repos.set(PRIVATE, { ...world.repos.get(PRIVATE)!, members: [ann.account] });
    reported(PRIVATE, 7, "只有里面的人知道的事");
    model.replies([reads({ repo: PRIVATE, what: "issue", number: 7 })], [say("")]);
    const said = await alone.says(`看看 ${PRIVATE}#7 说了什么`);
    expect(toolOutputs()[0]).toMatchObject({ waiting: true });
    // Recalled while it waits for her to authorise.
    await receiveFeishu(env as any, APP, { schema: "2.0", header: { event_type: "im.message.recalled_v1", tenant_key: ORG, app_id: CHAT_APP, create_time: String(Date.now()) }, event: { message_id: said, chat_id: `oc_${ann.openId}`, recall_time: String(Date.now()), recall_type: "message_owner" } });
    model.replies(...done("好"));
    await consent(linkOn(alone.cards().at(-1)), ann.account);
    await alone.settle();
    const outputs = JSON.stringify(modelCalls.flatMap((each) => toolOutputs(each)));
    expect(outputs).not.toContain("只有里面的人知道的事");
    expect(outputs).toContain("taken back or changed since");
  });

  it("does not go on with a name that has come to mean another repository while the request waited", async () => {
    const ann = someone();
    const alone = ann.at();
    world.repos.set(PRIVATE, { ...world.repos.get(PRIVATE)!, members: [ann.account] });
    reported(PRIVATE, 7, "原来那个仓库的");
    model.replies([reads({ repo: PRIVATE, what: "issue", number: 7 })], [say("")]);
    await alone.says(`看看 ${PRIVATE}#7 说了什么`);
    expect(toolOutputs()[0]).toMatchObject({ waiting: true });
    // The name now means another repository (renamed away, another created under it).
    const was = world.repos.get(PRIVATE)!;
    world.repos.set(PRIVATE, { ...was, id: was.id + 1000 });
    await registry().linkGithubRepo(PRIVATE, TENANT);
    model.replies(...done("好"));
    await consent(linkOn(alone.cards().at(-1)), ann.account);
    await alone.settle();
    const outputs = JSON.stringify(modelCalls.flatMap((each) => toolOutputs(each)));
    expect(outputs).not.toContain("原来那个仓库的");
    expect(outputs).toContain("means a different repository than it did earlier in this request");
  });
});

describe("one acting basis per request, every path through the same scenarios (RFC #257 §24.4)", () => {
  type Scenario = "normal" | "recall" | "edit" | "unconfirmed" | "rename";
  const SCENARIOS: Scenario[] = ["normal", "recall", "edit", "unconfirmed", "rename"];
  const left: { stub: any; id: string }[] = [];
  afterEach(async () => {
    model.replies(...Array(left.length * 2).fill([say("")]));
    for (const each of left.splice(0)) await each.stub.taskEvent(each.id, 99, "failed", { error: "the test is over" }).catch(() => undefined);
  });

  /** The registry, its syncHolders refused while `down()` says so. */
  const registryDown = (down: () => boolean) => {
    const real = (env as any).REGISTRY.getByName.bind((env as any).REGISTRY);
    return vi.spyOn((env as any).REGISTRY, "getByName").mockImplementation((name: unknown) => {
      const target = real(name);
      return new Proxy(target, { get: (t, key) => (key === "syncHolders" ? async (...args: unknown[]) => { if (down()) throw new Error("registry unreachable"); return (t as any).syncHolders(...args); } : (t as any)[key]) });
    });
  };
  /** What happens to the request's own message (or the repository's name) while it waits. */
  const happen = async (scenario: Scenario, ann: ReturnType<typeof someone>, stub: any, message: string, repo: string) => {
    if (scenario === "recall") await receiveFeishu(env as any, APP, { schema: "2.0", header: { event_type: "im.message.recalled_v1", tenant_key: ORG, app_id: CHAT_APP, create_time: String(Date.now()) }, event: { message_id: message, chat_id: `oc_${ann.openId}`, recall_time: String(Date.now()), recall_type: "message_owner" } });
    if (scenario === "edit") await stub.revise(`feishu:message:${message}`, 7, false, "edited");
    if (scenario === "rename") {
      const was = world.repos.get(repo)!;
      world.repos.set(repo, { ...was, id: was.id + 1000 });
    }
  };
  /** A basis by id, as kept. */
  const basisAt = async (stub: any, id: string) => JSON.parse((await rowsOf(stub, "SELECT value FROM meta WHERE key = ?", `basis:${id}`))[0]?.value ?? "null");
  /** The pins of the root basis the request reached by `id` goes by (its one id, then where its pins are kept). */
  const rootPins = async (stub: any, id: string): Promise<Record<string, number>> => {
    const meta = async (key: string) => (await rowsOf(stub, "SELECT value FROM meta WHERE key = ?", key))[0]?.value as string | undefined;
    const canonical = id.startsWith("then:") ? ((await meta(`then_basis:${id.slice(5)}`)) ?? id) : ((await meta(`basis_of:${id}`)) ?? id);
    const basis = await basisAt(stub, canonical);
    expect(basis, `the basis of ${id}`).not.toBeNull();
    return basis.pinsRef ? (await basisAt(stub, basis.pinsRef))?.pins ?? {} : basis.pins;
  };
  /** What a scenario other than "normal" is to be told as, at the last step. */
  const REASON: Record<Scenario, RegExp | undefined> = { normal: undefined, recall: /taken back or changed/, edit: /taken back or changed/, unconfirmed: /could not be (confirmed|asked) just now|could not be found out just now|little while/, rename: /different repository|not one this organisation has connected|cannot be read/ };
  const outputs = () => JSON.stringify(modelCalls.flatMap((each) => toolOutputs(each)));

  for (const scenario of SCENARIOS) {
    it(`carried after authorising (an issue): ${scenario}`, async () => {
      const ann = someone();
      const alone = ann.at();
      const id = world.repos.get(PUBLIC)!.id;
      model.replies([opens(PUBLIC, "带着依据的请求")], [say("")]);
      const message = await alone.says(`在 ${PUBLIC} 提个 issue：带着依据的请求`);
      expect(toolOutputs()[0]).toMatchObject({ waiting: true });
      await happen(scenario, ann, alone.stub, message, PUBLIC);
      let down = scenario === "unconfirmed";
      const spy = registryDown(() => down);
      try {
        model.replies(...done("好"));
        await consent(linkOn(alone.cards().at(-1)), ann.account);
        await alone.settle();
      } finally {
        down = false;
        spy.mockRestore();
      }
      const made = world.writes.filter((each: any) => each.body?.title === "带着依据的请求");
      expect(made).toHaveLength(scenario === "normal" ? 1 : 0);
      const request = (await rowsOf(alone.stub, "SELECT id FROM continuations ORDER BY created_at LIMIT 1"))[0].id as string;
      expect((await rootPins(alone.stub, request))[PUBLIC.toLowerCase()]).toBe(id);
      if (scenario === "unconfirmed") {
        // Not confirmable just now (RFC #257 §4.3): put off, not ended. It waits again, to be looked at a little later.
        const kept = (await rowsOf(alone.stub, "SELECT status, check_at FROM continuations WHERE id = ?", request))[0];
        expect(kept.status).toBe("waiting");
        expect(kept.check_at).toBeGreaterThan(Date.now());
        // Recovered, and its time come: taken up again by the runner, and sent exactly once.
        await rowsOf(alone.stub, "UPDATE continuations SET check_at = 1 WHERE id = ?", request);
        model.replies(...done("好"));
        await wake(alone.stub);
        await alone.settle();
        expect(world.writes.filter((each: any) => each.body?.title === "带着依据的请求")).toHaveLength(1);
      } else if (REASON[scenario]) expect(outputs()).toMatch(REASON[scenario]!);
    });

    it(`what follows work (a comment): ${scenario}`, async () => {
      const ann = someone();
      const alone = await authorised(ann);
      reported(PUBLIC, 7, "提醒的时区不对");
      const id = world.repos.get(PUBLIC)!.id;
      model.replies([call("hand_over", { worker: "sandbox", title: "查一下", brief: "查有没有相关的 issue。", continue_from: null, repository: `https://github.com/${PUBLIC}`, then: ["github_comment"] })], [say("")]);
      const message = await alone.says(`帮我看看 https://github.com/${PUBLIC} 有没有时区相关的 issue，有的话追加你的评论`);
      const work = toolOutputs()[0].work_id as string;
      left.push({ stub: alone.stub, id: work });
      await happen(scenario, ann, alone.stub, message, PUBLIC);
      let down = scenario === "unconfirmed";
      const spy = registryDown(() => down);
      try {
        model.replies([comments(PUBLIC, 7, "跟进的评论")], ...done("好"));
        await alone.stub.taskEvent(work, 1, "result", { text: "找到一条相关的：#7，还开着。" });
        await rest(alone.stub);
      } finally {
        down = false;
        spy.mockRestore();
      }
      expect(world.commentWrites.filter((each) => each.body?.body?.startsWith("跟进的评论"))).toHaveLength(scenario === "normal" ? 1 : 0);
      if (REASON[scenario]) expect(outputs()).toMatch(REASON[scenario]!);
      const request = (await rowsOf(alone.stub, "SELECT request FROM task_then LIMIT 1"))[0].request as string;
      expect((await rootPins(alone.stub, `then:${request}`))[PUBLIC.toLowerCase()]).toBe(id);
    });

  }

  it("distinguishes an inconclusive legacy message from an app it cannot ask through", async () => {
    const scope = { tenant: TENANT, kind: "chat" as const, id: "oc_bare" };
    expect(await currentRevisionFeishu(env as any, scope, { data: { origin: { app_id: CHAT_APP, tenant_key: ORG } } }, "feishu:message:om_bare_1")).toBe("no baseline");
    expect(await currentRevisionFeishu(env as any, scope, { data: {} }, "feishu:message:om_plain_1")).toBe("unknown");
    expect(await currentRevisionFeishu(env as any, scope, { data: { origin: { app_id: CHAT_APP, tenant_key: ORG } } }, "feishu:message:om_plain_1")).toMatchObject({ edited: false });
  });

  it("rechecks the quoted parent with a link after OAuth, even when it was never delivered to the inbox", async () => {
    for (const edited of [false, true]) {
      const ann = someone();
      const chat = `oc_held_parent_${edited}`;
      const group = ann.at(chat);
      const parent = `om_link_${edited}`;
      const original = { chat, by: ann.openId, text: `https://github.com/${PUBLIC}/pull/7`, updated: true };
      world.messages.set(parent, original);
      const title = `跟进引用的 PR ${edited}`;
      model.replies([opens(PUBLIC, title)], [say("")]);
      await group.saysViaFeishu(`在这个仓库提个 issue：${title}`, parent);
      expect(toolOutputs()[0]).toMatchObject({ waiting: true });
      expect(await rowsOf(group.stub, "SELECT id FROM inbox WHERE source_id = ?", parent)).toHaveLength(0);
      const request = (await rowsOf(group.stub, "SELECT id FROM continuations LIMIT 1"))[0].id;
      expect((await basisAt(group.stub, request)).marks).toEqual(expect.arrayContaining([expect.objectContaining({
        subject: `feishu:message:${parent}`, snapshot: { origin: { app_id: CHAT_APP, tenant_key: ORG }, message_id: parent, content_digest: expect.stringMatching(/^[a-f0-9]{64}$/) },
      })]));
      if (edited) world.messages.set(parent, { ...original, text: "先等等" });
      model.replies(...done("好"));
      expect((await consent(linkOn(ann.onlyIn(chat)[0]), ann.account)).status).toBe(200);
      await group.settle();
      expect(world.writes.filter((write) => write.body?.title === title)).toHaveLength(edited ? 0 : 1);
      if (edited) expect(outputs() + JSON.stringify(group.heard())).toMatch(/taken back or changed/);
    }
  });

  it("compares messages with identical timestamps and defers an updated message without comparable content", async () => {
    const scope = { tenant: TENANT, kind: "chat" as const, id: "oc_preview" };
    const origin = { app_id: CHAT_APP, tenant_key: ORG };
    const id = "om_preview_1";
    world.received.set(id, { message_id: id, create_time: "1000", update_time: "5000", updated: true, msg_type: "text", body: { content: "{}" }, mentions: [] });
    const check = (data: Record<string, unknown>) => currentRevisionFeishu(env as any, scope, { data: { origin, ...data } }, `feishu:message:${id}`);
    const digest = await contentDigest(APP, "text", '{"text":"hello"}');
    const log = vi.spyOn(console, "log");
    try {
      expect(await check({ message_id: id, content_digest: digest })).toBe("unknown");
      world.received.get(id)!.body.content = '{"text":"hello"}';
      expect(await check({ message_id: id })).toBe("no baseline");
      expect(await check({ message_id: "om_other", content_digest: digest })).toBe("no baseline");
      expect(await check({ message_id: id, content_digest: digest })).toEqual({ edited: false, revision: 5000 });
      world.received.get(id)!.body.content = '{"text":"corrected"}';
      expect(await check({ message_id: id, content_digest: digest })).toEqual({ edited: true, revision: 5000 });
      const diagnostics = log.mock.calls.map(([line]) => String(line)).filter((line) => line.includes("feishu_content_mismatch"));
      expect(diagnostics.map((line) => JSON.parse(line))).toEqual([{ event: "feishu_content_mismatch", type: "text", updated: true, delta_ms: 4000 }]);
    } finally {
      log.mockRestore();
    }
  });

  it.each(["expires", "recovers", "unavailable"])("bounds a missing Feishu baseline after OAuth and only proceeds with explicit unchanged evidence (%s)", async (outcome) => {
    const ann = someone();
    const alone = ann.at();
    const title = `旧消息核实 ${outcome}`;
    model.replies([opens(PUBLIC, title)], [say("")]);
    const message = await alone.saysViaFeishu(`在 ${PUBLIC} 提个 issue：${title}`);
    const request = (await rowsOf(alone.stub, "SELECT id FROM continuations LIMIT 1"))[0].id;
    // Re-create a held request saved before receipt digests existed. The current inbox row still has its digest.
    const key = `basis:${request}`;
    await rowsOf(alone.stub, "UPDATE meta SET value = json_remove(value, '$.marks[0].snapshot') WHERE key = ?", key);
    const current = world.received.get(message)!;
    current.updated = true;
    // A successful response without the requested item is also an unavailable read.
    if (outcome === "unavailable") current.message_id = "om_unrelated";
    model.replies(...done("好"));
    await consent(linkOn(alone.cards().at(-1)), ann.account);
    await alone.settle();
    const status = async () => (await rowsOf(alone.stub, "SELECT status, check_at FROM continuations WHERE id = ?", request))[0];
    expect(await status()).toMatchObject({ status: "waiting", check_at: expect.any(Number) });
    const since = (await basisAt(alone.stub, request)).missingBaselineSince;
    if (outcome === "unavailable") expect(since).toBeUndefined();
    else expect(since).toBeGreaterThan(0);
    expect(world.writes.filter((write) => write.body?.title === title)).toHaveLength(0);

    if (outcome === "expires") {
      await rowsOf(alone.stub, "UPDATE meta SET value = json_set(value, '$.missingBaselineSince', ?) WHERE key = ?", Date.now() - 5 * 60_000, key);
    } else {
      current.message_id = message;
      current.updated = false;
      current.update_time = current.create_time;
    }
    await rowsOf(alone.stub, "UPDATE continuations SET check_at = 1 WHERE id = ?", request);
    model.replies(...done("好"));
    await wake(alone.stub);
    await alone.settle();
    await wake(alone.stub);
    await alone.settle();
    expect((await status()).status).toBe(outcome === "expires" ? "unverified" : "done");
    expect(world.writes.filter((write) => write.body?.title === title)).toHaveLength(outcome === "expires" ? 0 : 1);
    const notices = await rowsOf(alone.stub, "SELECT text, status FROM outbox WHERE idem = ?", `unverified_message:${request}`);
    if (outcome === "expires") {
      expect(notices).toEqual([{ text: expect.stringMatching(/请重新发一次请求|Please ask again/), status: "sent" }]);
    } else expect(notices).toEqual([]);
  });

  it("asks once at the original destination if the held message's connector cannot verify revisions", async () => {
    const ann = someone();
    const alone = ann.at();
    const title = "等待后重新确认";
    model.replies([opens(PUBLIC, title)], [say("")]);
    await alone.saysViaFeishu(`在 ${PUBLIC} 提个 issue：${title}`);
    const [{ id }] = await rowsOf(alone.stub, "SELECT id FROM continuations LIMIT 1");
    const channel = feishuConnector.channel!;
    const check = channel.currentRevision;
    try {
      delete channel.currentRevision;
      model.replies(...done("好"));
      await consent(linkOn(alone.cards().at(-1)), ann.account);
      await alone.settle();
      await wake(alone.stub);
      await alone.settle();
    } finally {
      channel.currentRevision = check;
    }
    expect(await rowsOf(alone.stub, "SELECT status FROM continuations WHERE id = ?", id)).toEqual([{ status: "unverified" }]);
    expect(world.writes.filter(write => write.body?.title === title)).toHaveLength(0);
    expect(await rowsOf(alone.stub, "SELECT text, status FROM outbox WHERE idem = ?", `unverified_message:${id}`)).toEqual([{ text: expect.stringMatching(/请重新发一次请求|Please ask again/), status: "sent" }]);
  });

  it("an edit made in place on the chat service while it waited, which no event reports, stops it: found by asking the chat service, as Feishu is asked (RFC #257 §24.4)", async () => {
    for (const edited of [false, true]) {
      const ann = someone();
      const alone = ann.at();
      const title = edited ? "改过的请求" : "没改的请求";
      model.replies([opens(PUBLIC, title)], [say("")]);
      const message = await alone.saysViaFeishu(`在 ${PUBLIC} 提个 issue：${title}`);
      expect(toolOutputs()[0]).toMatchObject({ waiting: true });
      // "先别建", typed over the message in place: Feishu sends nothing for it; only asking it says so.
      if (edited) world.received.get(message)!.body.content = JSON.stringify({ text: "先别建" });
      model.replies(...done("好"));
      await consent(linkOn(alone.cards().at(-1)), ann.account);
      await alone.settle();
      expect(world.writes.filter((each: any) => each.body?.title === title)).toHaveLength(edited ? 0 : 1);
      if (edited) expect(outputs() + JSON.stringify(alone.heard())).toMatch(/taken back or changed/);
    }
  });

  it("what follows work goes by what a request kept from before went by, carried with it, up to the write", async () => {
    for (const takenBack of [false, true]) {
      const ann = someone();
      const alone = await authorised(ann);
      reported(PUBLIC, 7, "提醒的时区不对");
      model.replies(...done("好"));
      const earlier = await alone.says(`我们在看 ${PUBLIC}`);
      model.replies([call("hand_over", { worker: "sandbox", title: "查一下", brief: "查有没有相关的 issue。", continue_from: null, repository: `https://github.com/${PUBLIC}`, then: ["github_comment"] })], [say("")]);
      await alone.says(`帮我看看 https://github.com/${PUBLIC} 有没有时区相关的 issue，有的话追加你的评论`);
      const work = toolOutputs()[0].work_id as string;
      left.push({ stub: alone.stub, id: work });
      // As what follows work kept it from before: an earlier message of hers it went by, as an anchor with its mark.
      const inbox = (await rowsOf(alone.stub, "SELECT id, source, source_id FROM inbox WHERE source_id LIKE ?", `%${earlier.replace("om_", "")}`))[0];
      const subject = `${inbox.source}:message:${inbox.source_id}`;
      const known = (await rowsOf(alone.stub, "SELECT revision, holder FROM revisions WHERE subject = ?", subject))[0];
      if (!known) await rowsOf(alone.stub, "INSERT OR IGNORE INTO revisions (subject, revision, deleted, holder) VALUES (?, 0, 0, 'as-heard')", subject);
      const mark = known ? { subject, revision: known.revision, holder: known.holder } : { subject, revision: 0, holder: "as-heard" };
      const row = (await rowsOf(alone.stub, "SELECT request, events FROM task_then LIMIT 1"))[0];
      await rowsOf(alone.stub, "UPDATE task_then SET events = ? WHERE request = ?", JSON.stringify({ ...JSON.parse(row.events), anchors: [{ repo: PUBLIC, ref: inbox.id, marks: [mark] }] }), row.request);
      const queue = JSON.parse((await rowsOf(alone.stub, "SELECT value FROM meta WHERE key = 'holders_sync'"))[0]?.value ?? "{}");
      await rowsOf(alone.stub, "INSERT OR REPLACE INTO meta (key, value) VALUES ('holders_sync', ?)", JSON.stringify({ ...queue, [subject]: 9_700 }));
      await wake(alone.stub);
      if (takenBack) await alone.stub.revise(subject, Number.MAX_SAFE_INTEGER, true, "");
      const before = world.commentWrites.length;
      model.replies([comments(PUBLIC, 7, "跟进的评论")], ...done("好"));
      await alone.stub.taskEvent(work, 1, "result", { text: "找到一条相关的：#7，还开着。" });
      await rest(alone.stub);
      expect(world.commentWrites.length - before).toBe(takenBack ? 0 : 1);
    }
  });

  describe("work handed over after authorising, with the organisation's installation", () => {
    useGithubInstallation("81");
    for (const scenario of SCENARIOS) {
      it(`work handed over after authorising: ${scenario}`, async () => {
        const ann = someone();
        const alone = ann.at();
        world.repos.set(PRIVATE, { ...world.repos.get(PRIVATE)!, members: [ann.account] });
        const id = world.repos.get(PRIVATE)!.id;
        model.replies([call("hand_over", { worker: "sandbox", title: "看构建", brief: "看看构建为什么挂了。", continue_from: null, repository: `https://github.com/${PRIVATE}`, then: null })], [say("")]);
        const message = await alone.says(`看下 ${PRIVATE} 的构建为什么挂了`);
        expect(toolOutputs()[0]).toMatchObject({ waiting: true });
        await happen(scenario, ann, alone.stub, message, PRIVATE);
        let down = scenario === "unconfirmed";
        const spy = registryDown(() => down);
        try {
          model.replies(...done("好"));
          await consent(linkOn(alone.cards().at(-1)), ann.account);
          // (Not confirmed yet is not known yet: the request is put off to be tried again a little later, by its check time,
          // not at once: settling ends, with nothing waited for in real time.)
          await alone.settle();
        } finally {
          down = false;
          spy.mockRestore();
        }
        const started = (await rowsOf(alone.stub, "SELECT id FROM tasks")).map((row: any) => row.id as string);
        for (const each of started) left.push({ stub: alone.stub, id: each });
        expect(started).toHaveLength(scenario === "normal" ? 1 : 0);
        // (A hand-over carried on says why it was not started where it was asked, in the system's words; one not known yet is kept to be tried again.)
        if (scenario === "unconfirmed") expect((await rowsOf(alone.stub, "SELECT status FROM continuations ORDER BY created_at LIMIT 1"))[0].status).toMatch(/waiting|resuming/);
        else if (REASON[scenario]) expect(outputs() + JSON.stringify(alone.heard())).toMatch(REASON[scenario]!);
        const request = (await rowsOf(alone.stub, "SELECT id FROM continuations ORDER BY created_at LIMIT 1"))[0].id as string;
        expect((await rootPins(alone.stub, request))[PRIVATE.toLowerCase()]).toBe(id);
      });
    }
  });

  it("live: a write in the person's name asks the registry, where a recall need not have reached this conversation", async () => {
    const ann = someone();
    const alone = await authorised(ann);
    const before = world.writes.length;
    // The message is taken back where it was written; the registry keeps that, and nothing here holds it, so this conversation is not told.
    const event = alone.event(`在 ${PUBLIC} 提个 issue：被撤回的请求`);
    await alone.stub.ingest(event);
    await registry().noteRecalled(`feishu:message:${(event as any).source_id ?? (event as any).data?.message_id ?? ""}`).catch(() => undefined);
    const subject = (await rowsOf(alone.stub, "SELECT source_id FROM inbox ORDER BY id DESC LIMIT 1"))[0].source_id as string;
    await registry().noteRecalled(`feishu:message:${subject}`);
    model.replies([opens(PUBLIC, "被撤回的请求")], ...done("好"));
    await rest(alone.stub);
    expect(world.writes.length).toBe(before);
    expect(outputs()).toMatch(/taken back or changed/);
  });

  it("live: a name that moves between two calls of one request is not gone on with", async () => {
    const ann = someone();
    const alone = await authorised(ann);
    reported(PUBLIC, 7, "第一次读到的");
    const id = world.repos.get(PUBLIC)!.id;
    // The first read of the issue pins the name; then the name comes to mean another repository.
    world.readHook = (path) => {
      if (path.endsWith("/issues/7") && path.toLowerCase().includes(PUBLIC.toLowerCase())) {
        world.readHook = undefined;
        queueMicrotask(() => world.repos.set(PUBLIC, { ...world.repos.get(PUBLIC)!, id: id + 1000 }));
      }
      return undefined;
    };
    model.replies([call("github_read", { repo: PUBLIC, what: "issue", number: 7 })], [comments(PUBLIC, 7, "接着评论")], ...done("好"));
    await alone.says(`看看 ${PUBLIC}#7，然后在下面评论`);
    expect(world.commentWrites.filter((each) => each.body?.body?.startsWith("接着评论"))).toHaveLength(0);
    expect(outputs()).toMatch(/different repository/);
    const run = (await rowsOf(alone.stub, "SELECT id FROM runs ORDER BY started_at DESC LIMIT 1"))[0].id as string;
    expect((await basisAt(alone.stub, `run:${run}`))?.pins?.[PUBLIC.toLowerCase()]).toBe(id);
  });
});
