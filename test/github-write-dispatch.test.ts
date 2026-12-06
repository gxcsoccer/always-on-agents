import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { afterEach, expect, it, vi } from "vitest";
import { checkLowApproval, lowHolds, lowReply, queueLowQuestion } from "../src/brain/github-low-approvals";
import { BrainStore } from "../src/brain/store";
import * as feishu from "../src/connectors/feishu";
import { contentDigest } from "../src/connectors/feishu-content";
import { githubComment } from "../src/connectors/github-grant";
import { githubWriteMode } from "../src/connectors/github-dispatch";
import { githubApi } from "../src/connectors/github-read";
import { isWaiting, type ToolContext } from "../src/connectors/types";
import type { Env } from "../src/env";
import { model, say } from "./helpers";
import { scopeName } from "../src/events";
import { APP, authorised, CHAT_APP, ORG, PUBLIC, comments, consent, done, linkOn, reported, rowsOf, setupGithubWorld, someone, TENANT, world } from "./github-world";

// A reviewed package opts one low tool into once. The production package remains steered.
vi.mock("../src/agent.config", async original => {
  const config = await original<typeof import("../src/agent.config")>();
  const declarationBundles = config.declarationBundles.map(reg => {
    if (reg.bundle.connector !== "github") return reg;
    const bundle = structuredClone(reg.bundle);
    const comment = bundle.declarations.find(d => d.key === "github_comment");
    if (comment?.kind !== "tool" || comment.tier !== "lowWrite") throw Error("expected comment tool");
    comment.approval.mode = "once";
    return { ...reg, bundle };
  });
  return { ...config, declarationBundles };
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

// This fixture deliberately changes the comment gate from steered to once. Shadowing it
// must report that exact difference at entry and at send, while the native action still runs.
async function checkCommentDispatch(config: Env, act: () => Promise<unknown>) {
  if (githubWriteMode(config) !== "github-write-shadow") return act();
  const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    await act();
    const mismatch = JSON.stringify({ connector_authority: "shadow", port: "lowWrite.approval", mismatch: true });
    expect(warnings.mock.calls).toEqual([[mismatch], [mismatch]]);
  } finally {
    warnings.mockRestore();
  }
}

it("releases one exact low gate from a verified reply and reuses it only in the same scope", async () => {
  await setupGithubWorld();
  const person = someone();
  await authorised(person);
  reported(PUBLIC, 8, "Item");
  const worker = { ...env, CONNECTOR_DECLARATIONS: "github-write" } as Env;
  const scope = { tenant: TENANT, kind: "user" as const, id: person.openId };
  const target = JSON.stringify({ connector: "feishu", address: { app_id: CHAT_APP, open_id: person.openId } });
  const revision = vi.spyOn(feishu, "currentRevisionFeishu").mockResolvedValue({ edited: false, revision: 1 });
  await runInDurableObject(env.BRAIN.getByName(scopeName(scope)), async (_, state) => {
    const db = new BrainStore(state);
    const port = vi.fn<NonNullable<ToolContext["githubLowPolicy"]>>((basis, tool, repo, args) =>
      checkLowApproval(db, worker, target, basis, tool, repo, args));
    const context = { env: worker, scope, person: person.openId, origin: { app_id: CHAT_APP, tenant_key: ORG },
      said: [], recent: [], sessionKey: "conversation", callId: "first", unsteered: async () => true, githubLowPolicy: port,
    } as ToolContext;
    const args = { repo: PUBLIC, number: 8, body: "Acknowledged" };
    const wire = { repo: PUBLIC, method: "POST", path: "/repos/" + PUBLIC + "/issues/8/comments", body: { body: args.body } };
    const ask = await githubApi.run(context, wire);
    if (!isWaiting(ask)) throw Error("expected an approval question: " + JSON.stringify(ask));
    expect(ask.waiting.request).toEqual(wire);
    const id = ask.waiting.condition;
    expect(lowHolds(db, worker, id).state).toBe("not_yet");
    expect(await githubApi.run(context, wire)).toEqual(ask);
    expect(db.rows("SELECT id FROM outbox WHERE idem=?", id)).toHaveLength(0);
    queueLowQuestion(db, id, target);
    queueLowQuestion(db, id, target);
    expect(db.rows<{text: string}>("SELECT text FROM outbox WHERE idem=?", id).map(row => row.text)).toEqual([expect.stringContaining(PUBLIC)]);
    expect(world.commentWrites).toHaveLength(0);
    const parent = "feishu:message:question";
    const reply = { event: "answer", words: "同意", person: person.openId, session: context.sessionKey, app: CHAT_APP, org: ORG,
      chat: "room", parent, at: Date.now(), digest: "verified-body" };
    expect(lowReply(db, reply)).toBeUndefined();
    db.sql.exec("UPDATE outbox SET status='sent',receipt=?,sent_at=? WHERE idem=?", JSON.stringify({ subject: parent }), reply.at, id);
    for (const change of [{ parent: "different" }, { session: "other" }, { person: "other" }, { digest: "" }])
      expect(lowReply(db, { ...reply, ...change })).toBeUndefined();
    expect(lowReply(db, reply)).toBe(id);
    expect(lowHolds(db, worker, id).state).toBe("holds");
    const resumed = { ...context, lowApproval: id, resuming: { generation: ask.waiting.generation, notAfter: ask.waiting.until } };
    expect(await githubApi.run({ ...resumed, env: { ...worker, CONNECTOR_DECLARATIONS: "" } }, wire)).toHaveProperty("error");
    revision.mockResolvedValueOnce({ edited: true, revision: 2 });
    expect(await githubApi.run(resumed, wire)).toHaveProperty("error");
    expect(world.commentWrites).toHaveLength(0);
    await githubApi.run(resumed, wire);
    expect(world.commentWrites).toHaveLength(1);
    await githubComment.run({ ...context, callId: "again" }, { ...args, body: "Second comment" });
    expect(world.commentWrites).toHaveLength(2);
    expect(db.rows("SELECT scope FROM connector_once_approvals")).toHaveLength(1);

    const [basis, tool] = port.mock.calls[0];
    if (basis.executor.kind !== "personalOAuth") throw Error("expected personal grant");
    const { ctx, executor } = basis;
    const changedPlace = JSON.stringify([db.scopeName(), "other"]);
    const alternatives = [
      { ...basis, revision: basis.revision + 1 },
      { ...basis, tool: "github_create_issue" },
      { ...basis, conversation: "other", ctx: { ...ctx, place: changedPlace }, executor: { ...executor, place: changedPlace } },
      { ...basis, ctx: { ...ctx, resource: "other" }, executor: { ...executor, resource: "other" } },
      { ...basis, executor: { ...executor, generation: "next" } },
      { ...basis, executor: { ...executor, grant: "other" } },
      { ...basis, executor: { ...executor, account: "other" } },
    ];
    for (const fresh of alternatives) {
      const askAgain = await checkLowApproval(db, worker, target, fresh, { ...tool, key: fresh.tool, revision: fresh.revision }, PUBLIC, args);
      expect(isWaiting(askAgain)).toBe(true);
      if (isWaiting(askAgain)) expect(askAgain.waiting.condition).not.toBe(id);
    }
    expect(db.rows("SELECT id FROM github_low_questions")).toHaveLength(1 + alternatives.length);
    expect(db.rows("SELECT scope FROM connector_once_approvals")).toHaveLength(1);
    for (const flag of ["", "github-write-shadow", "github-read"]) {
      const native = { ...worker, CONNECTOR_DECLARATIONS: flag };
      expect(githubWriteMode(native)).toBe(flag === "github-write-shadow" ? flag : "off");
      const calls = port.mock.calls.length;
      const writes = world.commentWrites.length;
      await checkCommentDispatch(native, () => githubComment.run({ ...context, env: native, callId: crypto.randomUUID() }, args));
      expect(world.commentWrites).toHaveLength(writes + 1);
      expect(port.mock.calls).toHaveLength(calls);
    }
  });
});

it("delivers the reviewed question and resumes the original public tool on a reply to that message", async () => {
  await setupGithubWorld();
  const person = someone();
  const active = githubWriteMode(env as Env) === "github-write";
  const chat = active ? person.at() : await authorised(person);
  reported(PUBLIC, 9, "Item");
  model.replies([comments(PUBLIC, 9)], ...(active ? [[say("")]] : done("已评论")));
  await checkCommentDispatch(env as Env, () => chat.saysViaFeishu("请在 " + PUBLIC + " 的 #9 下评论。"));
  if (!active) {
    expect(world.commentWrites).toHaveLength(1);
    return;
  }
  expect(world.commentWrites).toHaveLength(0);
  expect(chat.cards()).toHaveLength(1);
  expect((await consent(linkOn(chat.cards()[0]), person.account)).status).toBe(200);
  await chat.settle();
  expect(world.commentWrites).toHaveLength(0);
  const prompts = world.sent.flatMap((message, index) => JSON.stringify(message.content).includes("请直接回复这条消息") ? [index + 1] : []);
  expect(prompts).toHaveLength(1);
  model.keep(0);
  model.replies(...done("已评论"));
  await chat.saysViaFeishu("同意", "om_sent_" + prompts[0]);
  await chat.later();
  expect(world.commentWrites).toHaveLength(1);
  model.replies([comments(PUBLIC, 9, "再补充一句。")], ...done("已补充"));
  await chat.saysViaFeishu("请再补充一句评论。");
  expect(world.commentWrites).toHaveLength(2);
  expect(world.sent.filter(message => JSON.stringify(message.content).includes("请直接回复这条消息"))).toHaveLength(1);
});

it.runIf(githubWriteMode(env as Env) === "github-write")("accepts a group reply mentioning only the bot for the original once question", async () => {
  await setupGithubWorld();
  const person = someone();
  await authorised(person);
  const group = person.at("oc_once_group");
  reported(PUBLIC, 9, "Item");
  model.replies([comments(PUBLIC, 9)], [say("")]);
  await group.saysViaFeishu("请在 " + PUBLIC + " 的 #9 下评论。");
  const prompts = world.sent.flatMap((message, index) => JSON.stringify(message.content).includes("请直接回复这条消息") ? [index + 1] : []);
  expect(prompts).toHaveLength(1);
  expect(world.commentWrites).toHaveLength(0);
  model.keep(0);
  model.replies([say("")]);
  const parent = "om_sent_" + prompts[0];
  await group.saysViaFeishu("@_user_2 不同意", parent, [{ key: "@_user_2", id: { open_id: "ou_other" }, name: "Other" }]);
  expect(await rowsOf(group.stub, "SELECT decision FROM github_low_questions")).toEqual([{ decision: null }]);
  expect(world.commentWrites).toHaveLength(0);
  model.replies(...done("已评论"));
  const reply = await group.saysViaFeishu("同意", parent);
  const original = world.received.get(reply)!;
  const digest = await contentDigest(APP, "text", original.body.content, original.mentions);
  expect(digest).toMatch(/^[a-f0-9]{64}$/);
  expect(await rowsOf(group.stub, "SELECT decision,event,digest FROM github_low_questions")).toEqual([
    { decision: "allow", event: reply, digest },
  ]);
  await group.later();
  expect(world.commentWrites).toHaveLength(1);
});
