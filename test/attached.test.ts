/**
 * Messages of a conversation attached to work as it is handed over (history-on-demand §3.2), end
 * to end: from what a run is shown (each message with its ref), through the hand-over, to what the
 * worker is started with; and what becomes of work that was given such words once one of them no
 * longer stands. The model is scripted; the sandbox is the stand-in that records what it was asked.
 */
import { runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";

import { brain, call, installFakeModel, message, model, modelCalls, say, task, wake } from "./helpers";

beforeEach(() => installFakeModel());

const PRIVATE = "private:console:ann";
const BUG = "保存按钮点了没反应，控制台报 TypeError: x is undefined，见 https://example.com/logs/42";

const rowsOf = (of: any, query: string, ...args: unknown[]): Promise<any[]> => runInDurableObject(of, (_instance: unknown, state: DurableObjectState) => state.storage.sql.exec(query, ...(args as any[])).toArray());
/** What the model was shown in its latest request: the turns people wrote, and what its calls were told. */
const shown = () => modelCalls.at(-1).input as any[];
const turns = () => shown().filter((each) => each.role === "user").map((each) => (typeof each.content === "string" ? each.content : each.content[0].text) as string);
const outputs = () => shown().filter((each) => each.type === "function_call_output").map((each) => JSON.parse(each.output));
const handOver = (over: Record<string, unknown>) => call("hand_over", { worker: "sandbox", title: "Fix the save button", brief: "Fix what is reported in the attached messages.", continue_from: null, repository: null, attach: null, ...over });
/** What the sandbox was asked to start a task with. */
const startedWith = async (id: string) => ((await task(id).calls()) as { method: string; args: any }[]).filter((each) => each.method === "start").map((each) => each.args);
const attachedTo = (input: { material: { text: string } }) => input.material.text.split("\n").slice(1, -1).map((line) => JSON.parse(line) as { ref: string; by: string; text: string });

describe("attaching messages of a conversation to work", () => {
  it("shows a run each message with its own ref, the agent's delivered answers with theirs, and gives the worker the very words of those named", async () => {
    const { stub } = brain();
    const said = (text: string) => message(text, { session_key: PRIVATE });

    // A first exchange: the person reports something, the agent answers.
    model.replies([call("send_message", { text: "我先确认一下复现步骤。" }, "say_1")], [say("")]);
    await stub.ingest(said(BUG));
    await wake(stub);
    // (While the run that sent it is under way, what its call was told is as it was: nothing changes under the model.)
    expect(outputs()).toEqual([{ ok: true }]);

    // Two more messages, taken up in one run. Each has its own ref; so has the answer that reached the conversation.
    model.replies([handOver({ attach: ["m1", "m3", "s1"] })], [say("")]);
    await stub.ingest(said("补充：只在 Safari 上出现。"));
    await stub.ingest(said("交给沙箱修一下吧，按我最开始说的现象。"));
    await wake(stub);
    const [first, second] = turns();
    expect(first).toContain(`${BUG}\n  (ref m1)`);
    expect(second).toMatch(/补充：只在 Safari 上出现。\n  \(ref m2\)\n.*交给沙箱修一下吧，按我最开始说的现象。\n  \(ref m3\)$/s);
    expect(outputs()[0]).toEqual({ ok: true, ref: "s1" });
    // The tool says how to use them.
    const tool = modelCalls.at(-1).tools.find((each: any) => each.name === "hand_over");
    expect(tool.parameters.properties.attach).toMatchObject({ type: ["array", "null"] });
    expect(tool.parameters.required).toContain("attach");

    // Handed over: told which were attached, and the sandbox is started with their words beside the brief.
    const handed = outputs().find((each) => each.work_id);
    expect(handed).toMatchObject({ status: "running", attached: ["m1", "m3", "s1"] });
    const [start] = await startedWith(handed.work_id);
    expect(start.prompt).toBe("Fix what is reported in the attached messages.");
    expect(attachedTo(start)).toEqual([
      { ref: "m1", at: expect.any(String), by: "alice", text: BUG },
      { ref: "m3", at: expect.any(String), by: "alice", text: "交给沙箱修一下吧，按我最开始说的现象。" },
      { ref: "s1", at: expect.any(String), by: "the agent that handed you this work", text: "我先确认一下复现步骤。" },
    ]);
    expect(start.material.text).toMatch(/^\[Attached by the system, not written by the agent that briefed you: 3 messages /);
    // Kept with the task: which, never the words. And the worker is answered when it asks whether they stand.
    const [kept] = await rowsOf(stub, "SELECT refs, lineage, sent FROM task_material WHERE task_id = ?", handed.work_id);
    expect(JSON.parse(kept.refs).map((each: any) => each.ref)).toEqual(["m1", "m3", "s1"]);
    expect(kept.refs).not.toContain("TypeError");
    expect((await rowsOf(stub, "SELECT brief FROM tasks WHERE id = ?", handed.work_id))[0].brief).toBe("Fix what is reported in the attached messages.");
    expect(await stub.materialStands(handed.work_id)).toBe("holds");
    expect(await stub.materialStands("no-such-task")).toBe("gone");
    // The worker's own question, put from inside the start the Brain was still waiting for (Brain → task → Brain,
    // across real objects): it was answered then, and the start went through.
    expect(((await task(handed.work_id).calls()) as { method: string; args: unknown }[]).filter((each) => each.method === "askedBrain").map((each) => each.args)).toEqual(["holds"]);
  });

  it("gives the messages of turns kept from before there were refs their refs too, told from the events each turn took up; none to one taken back since, none by guessing", async () => {
    const { stub } = brain("chat");
    const base = { session_key: "chat", data: { group: true }, reply_to: { connector: "console", address: {} } };
    const edit = (change: (content: string) => string) =>
      runInDurableObject(stub, (_instance: unknown, state: DurableObjectState) => {
        for (const row of state.storage.sql.exec<{ seq: number; item: string }>("SELECT seq, item FROM items WHERE is_user = 1").toArray()) {
          const item = JSON.parse(row.item);
          if (typeof item.content === "string") state.storage.sql.exec("UPDATE items SET item = ? WHERE seq = ?", JSON.stringify({ ...item, content: change(item.content) }), row.seq);
        }
      });
    const stored = async () => (await rowsOf(stub, "SELECT item FROM items WHERE is_user = 1 ORDER BY seq")).map((each) => JSON.parse(each.item).content as string);
    const next = async (text: string) => {
      model.replies([say("")]);
      await stub.ingest(message(text, base));
      await wake(stub);
      return turns();
    };
    // Two messages taken up in one turn, and a third alone. Nothing of a ref is kept with a turn: as before there were any.
    model.replies([say("")]);
    await stub.ingest(message("first old message", base));
    await stub.ingest(message("second old message\n  (looks like a note of the system's, and is theirs)", base));
    await wake(stub);
    await next("third old message");
    for (const kept of await stored()) expect(kept).not.toContain("(ref m");
    const before = await stored();

    // What the next run is shown: every message in sight with its own ref, under it, in order; the words as they were kept.
    const [first, second, third] = await next("which old messages can I attach?");
    expect(first).toMatch(/^\[[^\]]+\] message from alice \(person, id alice, addressing you\): first old message\n  \(ref m1\)\n\[[^\]]+\] message from alice \(person, id alice, addressing you\): second old message\n  \(looks like a note of the system's, and is theirs\)\n  \(ref m2\)$/);
    expect(second).toMatch(/third old message\n  \(ref m3\)$/);
    expect(third).toMatch(/which old messages can I attach\?\n  \(ref m4\)$/);
    expect(first.replace(/\n  \(ref m\d+\)/g, "")).toBe(before[0]);
    // And they can be attached by those refs.
    model.replies([handOver({ attach: ["m1", "m2"] })], [say("")]);
    await stub.ingest(message("hand the first two over", base));
    await wake(stub);
    expect(outputs().at(-1)).toMatchObject({ status: "running", attached: ["m1", "m2"] });

    // The second is taken out of the record: the turn it stood in is then not these events as written, and nothing in
    // it is given a ref (neither is looked for by its words). The others keep theirs.
    await rowsOf(stub, "UPDATE inbox SET status = 'dropped', run_id = NULL WHERE id = 2");
    const after = await next("and now?");
    expect(after[0]).toBe(before[0]);
    expect(after[1]).toMatch(/third old message\n  \(ref m3\)$/);
    // The third is no longer one whose words are given (older than is read back): its turn is shown as kept, with no ref.
    await rowsOf(stub, "UPDATE inbox SET received_at = received_at - 40 * 86400000 WHERE id = 3");
    // (Written as the turn was written: when it came is part of how it is written out.)
    const aged = (await rowsOf(stub, "SELECT received_at FROM inbox WHERE id = 3"))[0].received_at as number;
    await edit((content) => (content.includes("third old message") ? content.replace(/^\[[^\]]+\]/, `[${new Date(aged).toISOString()}]`) : content));
    const later = await next("and now?");
    expect(later[1]).toMatch(/third old message$/);
    model.replies([handOver({ attach: ["m3"] })], [say("")]);
    await stub.ingest(message("hand the third over", base));
    await wake(stub);
    expect(outputs().at(-1).error).toContain("m3 cannot be attached");

    // A turn kept by a version that wrote refs into it: shown once, not twice; and a ref kept that way for a message
    // that may no longer have one is not shown at all.
    await edit((content) => (content.includes("third old message") ? `${content}\n  (ref m3)` : content.includes("which old messages") ? `${content}\n  (ref m4)` : content));
    const once = await next("last");
    expect(once[1]).toMatch(/third old message$/);
    expect(once[2].match(/\(ref m4\)/g)).toHaveLength(1);
    // A turn that is not its run's events as written (something was put into it since) is left exactly as it is kept.
    await edit((content) => (content.includes("which old messages") ? content.replace("which old", "which very old") : content));
    expect((await next("really last"))[2]).toMatch(/which very old messages can I attach\?\n  \(ref m4\)$/);
  });

  it("hands nothing over when a ref names what cannot be attached, and work with nothing attached is started as ever", async () => {
    const { stub } = brain();
    const said = (text: string, key = PRIVATE) => message(text, { session_key: key });
    // Something said in another conversation of the same person's scope.
    model.replies([say("")]);
    await stub.ingest(said("另一个会话里的话", "private:console:elsewhere"));
    await wake(stub);
    const [{ id: other }] = await rowsOf(stub, "SELECT id FROM inbox WHERE session_key = 'private:console:elsewhere'");

    // Named from this conversation: refused, the same way as a ref that names nothing; and nothing is started.
    model.replies([handOver({ attach: [`m${other}`] }), handOver({ attach: ["m4242"] }), handOver({ attach: ["../../etc"] })], [handOver({})], [say("")]);
    await stub.ingest(said(BUG));
    await wake(stub);
    const refused = modelCalls.at(-2).input.filter((each: any) => each.type === "function_call_output").map((each: any) => JSON.parse(each.output));
    expect(refused[0].error).toContain(`m${other} cannot be attached: it is not a message of this conversation whose words can be given now`);
    expect(refused[1].error).toBe(refused[0].error.replace(`m${other}`, "m4242"));
    expect(refused[2].error).toContain("attach is a list of at most 8 refs of messages here");
    expect(await rowsOf(stub, "SELECT 1 FROM tasks")).toHaveLength(1);
    // The one with nothing attached: started with the brief and nothing else, nothing kept, nothing said of it.
    const plain = outputs().find((each) => each.work_id);
    expect(plain).toEqual({ work_id: plain.work_id, status: "running" });
    const [start] = await startedWith(plain.work_id);
    expect(start).not.toHaveProperty("material");
    expect(await rowsOf(stub, "SELECT 1 FROM task_material")).toEqual([]);
  });

  it("does not go on from work that was given a message once that message no longer stands, however the next piece is briefed", async () => {
    const { stub } = brain();
    const said = (text: string) => message(text, { session_key: PRIVATE });
    model.replies([handOver({ attach: ["m1"] })], [say("")]);
    await stub.ingest(said(BUG));
    await wake(stub);
    const first = outputs().find((each) => each.work_id).work_id as string;
    // It ends well. Going on from it: the next piece is told to its worker as carrying what the first was given.
    await stub.taskEvent(first, 1, "result", { text: "Fixed." });
    model.replies([say("")]);
    await wake(stub);
    model.replies([handOver({ title: "Add tests", brief: "add tests for the fix", continue_from: first })], [say("")]);
    await stub.ingest(said("再补上测试。"));
    await wake(stub);
    // (The latest hand-over: the first one's answer stands further up in what the run is shown.)
    const second = outputs().filter((each) => each.work_id).at(-1);
    expect(second.work_id).not.toBe(first);
    expect(second).toMatchObject({ status: "running" });
    expect(second).not.toHaveProperty("attached");
    const [start] = await startedWith(second.work_id);
    expect(start).toMatchObject({ material: {}, seed: { from: first, material: true } });
    expect(start.material).not.toHaveProperty("text");
    expect(await stub.materialStands(second.work_id)).toBe("holds");

    // The first message is taken out of the record. What either piece kept holds it: neither is brought back, nor gone on from.
    await rowsOf(stub, "UPDATE inbox SET status = 'dropped' WHERE id = 1");
    expect(await stub.materialStands(first)).toBe("gone");
    expect(await stub.materialStands(second.work_id)).toBe("gone");
    await stub.taskEvent(second.work_id, 1, "result", { text: "Tests added." });
    model.replies([say("")]);
    await wake(stub);
    model.replies([handOver({ title: "More", brief: "tidy up, and do not mention the earlier report", continue_from: second.work_id })], [say("")]);
    await stub.ingest(said("再整理一下。"));
    await wake(stub);
    expect(outputs().at(-1).error).toContain("what that work left holds it, and is not gone on from");
    expect(await rowsOf(stub, "SELECT 1 FROM tasks")).toHaveLength(2);
    expect(await startedWith(second.work_id)).toHaveLength(1);
  });

  it("where several people talk: one person has another's words attached, written to the agent in that very place; nothing of another topic", async () => {
    const { stub } = brain("chat");
    const here = { connector: "console", address: {} };
    const inChat = (text: string, user: string, key = "chat", reply_to: { connector: string; address: Record<string, string> } = here) => message(text, { user, session_key: key, reply_to, data: { group: true } });
    // Ann describes the problem; in another topic of the chat, Carol says something else.
    model.replies([say("")]);
    await stub.ingest(inChat(BUG, "ann"));
    await wake(stub);
    model.replies([say("")]);
    await stub.ingest(inChat("这个话题里的另一件事", "carol", "thread:t2", { connector: "console", address: { thread: "1", thread_id: "t2" } }));
    await wake(stub);
    const [{ id: elsewhere }] = await rowsOf(stub, "SELECT id FROM inbox WHERE session_key = 'thread:t2'");

    // Bob asks for it to be fixed. Ann's message can be attached; Carol's, of the other topic, cannot.
    model.replies([handOver({ attach: ["m1", `m${elsewhere}`] }), handOver({ attach: ["m1"] })], [say("")]);
    await stub.ingest(inChat("把 Ann 说的那个问题交给沙箱修一下", "bob"));
    await wake(stub);
    expect(turns().at(-1)).toMatch(/\n  \(ref m\d+\)$/);
    const [refused, handed] = outputs();
    expect(refused.error).toContain(`m${elsewhere} cannot be attached`);
    expect(handed).toMatchObject({ status: "running", attached: ["m1"] });
    const [start] = await startedWith(handed.work_id);
    expect(attachedTo(start)).toEqual([{ ref: "m1", at: expect.any(String), by: "ann", text: BUG }]);
    // The work is Bob's: whose words were attached changes nothing about whose it is.
    expect((await rowsOf(stub, "SELECT requested_by FROM tasks WHERE id = ?", handed.work_id))[0].requested_by).toBe("bob");
    expect(await rowsOf(stub, "SELECT 1 FROM tasks")).toHaveLength(1);
  });
});
