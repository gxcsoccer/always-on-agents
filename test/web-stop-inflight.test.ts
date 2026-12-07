import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import type { ChatMessage } from "../src/web/history";
import type { RunPanel } from "../src/run-panel";
import { attentionFor, type WorkSummary } from "../apps/console/src/work";
import { call, installFakeModel, model, modelCalls, say, task, wake } from "./helpers";
import { invite, member, reg, request } from "./web-session";

async function webStopSession(text = "Please check the receipt.") {
  const tenant = "web-stop-" + crypto.randomUUID().slice(0, 8);
  const sub = crypto.randomUUID();
  const email = sub + "@gmail.com";
  const invitation = await invite(tenant, email);
  const owner = await member(sub, email);
  expect((await request("web/invitations/accept", { invite: invitation }, owner)).status).toBe(200);
  const account = await reg().webViewer(owner.split("=")[1]);
  if (!account) throw new Error("expected an admitted web member");
  const scope = tenant + ":user:" + account.person;
  const brain = (env as unknown as Env).BRAIN.getByName(scope);
  const root = "web/agents/" + tenant;
  const messageId = crypto.randomUUID();
  const post = await request(root + "/messages", { id: messageId, text }, owner);
  expect(post.status).toBe(202);
  const accepted = await post.json() as { accepted: boolean; run?: { turn_id: string; scope: string } };
  expect(accepted.accepted).toBe(true);
  const history = async () => {
    const response = await request(root + "/messages", undefined, owner);
    expect(response.status).toBe(200);
    return ((await response.json()) as { messages: ChatMessage[] }).messages;
  };
  return { tenant, owner, root, brain, scope, accepted, history, messageId };
}

// Model HTTP is held at its real request boundary. Always release it, even on an assertion failure.
async function holdWebModel(fixture: Awaited<ReturnType<typeof webStopSession>>, run: () => Promise<void>, chatSends?: string[]) {
  installFakeModel();
  model.replies([call("send_message", { text: "This late answer must not be delivered." })], [say("")]);
  let entered!: () => void;
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  const released = new Promise<void>(resolve => { release = resolve; });
  const fake = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (chatSends && url.host === "open.feishu.cn" && (init?.method ?? "GET") === "POST") {
      chatSends.push(url.pathname);
      return Response.json({ code: 0 });
    }
    entered();
    await released;
    return fake(input, init);
  });
  const alarm = wake(fixture.brain);
  try {
    await Promise.race([waiting, alarm.then(() => { throw new Error("turn ended before the model request"); })]);
    await run();
  } finally {
    release();
    await alarm;
    vi.unstubAllGlobals();
  }
}

it.runIf(env.RUN_OUTCOMES === "record")("exposes the admitted run id and scope in both the post receipt and reloaded workbench history while the model is open", async () => {
  const fixture = await webStopSession();
  await holdWebModel(fixture, async () => {
    const rows = await fixture.history();
    expect(rows).toContainEqual(expect.objectContaining({ id: "p:" + fixture.messageId }));
    const ref = rows.find(row => row.run)?.run;
    expect({ acceptedRun: fixture.accepted.run, historyRun: ref }).toMatchObject({
      acceptedRun: { turn_id: expect.any(String), scope: fixture.scope },
      historyRun: { turn_id: expect.any(String), scope: fixture.scope, outcome: "deciding" },
    });
    expect(ref?.turn_id).toBe(fixture.accepted.run?.turn_id);
  });
});

it.runIf(env.RUN_OUTCOMES === "record")("keeps the model step of a turn stopped while its model request was open", async () => {
  const fixture = await webStopSession();
  const id = fixture.accepted.run!.turn_id;
  const path = fixture.root + "/runs/" + id + "?" + new URLSearchParams({ scope: fixture.scope });
  const panel = async () => (await (await request(path, undefined, fixture.owner)).json()) as RunPanel;
  await holdWebModel(fixture, async () => {
    expect((await panel()).steps.filter(s => !s.detail_hidden)).toMatchObject([{ title: "思考", state: "active", summary: "进行中" }]);
    const open = await panel();
    expect((await request(fixture.root + "/runs/" + id + "/stop?" + new URLSearchParams({ scope: fixture.scope }), { expected_revision: open.revision }, fixture.owner)).status).toBe(200);
  });
  const final = await panel();
  expect(final.outcome).toBe("stopped");
  expect(final.steps.filter(s => !s.detail_hidden)).toMatchObject([{ title: "思考", state: "done", summary: "已停止，结果没有使用", duration_ms: expect.any(Number) }]);
});

it.runIf(env.RUN_OUTCOMES === "record").each(["originator", "agent admin"] as const)(
  "stops a live web turn as its %s and discards the late model output",
  async role => {
    const fixture = await webStopSession();
    const { tenant, owner, root, scope } = fixture;
    const otherSub = crypto.randomUUID();
    const otherEmail = otherSub + "@gmail.com";
    expect((await request(root + "/members", { action: "invite", email: otherEmail, role: "member" }, owner)).status).toBe(200);
    const other = await member(otherSub, otherEmail);
    const query = "?" + new URLSearchParams({ scope });
    await holdWebModel(fixture, async () => {
      const id = fixture.accepted.run!.turn_id;
      const path = root + "/runs/" + id;
      const get = (cookie: string) => request(path + query, undefined, cookie);
      const stop = (cookie: string, revision: number) => request(path + "/stop" + query, { expected_revision: revision }, cookie);
      const open = await get(owner);
      expect(open.status).toBe(200);
      const panel = await open.json() as { revision: number };
      expect(panel).toMatchObject({ turn_id: id, outcome: "deciding", can: { stop: true } });
      expect((await get(other)).status).toBe(404);
      expect((await stop(other, panel.revision)).status).toBe(404);
      let actor = owner;
      if (role === "agent admin") {
        const guest = await reg().webViewer(other.split("=")[1]);
        if (!guest) throw new Error("expected the second web member");
        await reg().setConnectorAdmins(tenant, [{ issuer: "web", realm: tenant, subject: guest.person }]);
        actor = other;
        const accessible = await get(actor);
        expect(accessible.status).toBe(200);
        expect(await accessible.json()).toMatchObject({ outcome: "deciding", can: { stop: true } });
      }
      expect(panel.revision).toBeGreaterThan(1);
      const stale = await stop(actor, panel.revision - 1);
      expect(stale.status).toBe(409);
      expect(await stale.json()).toMatchObject({ outcome: "deciding", revision: panel.revision });
      const first = await stop(actor, panel.revision);
      expect(first.status).toBe(200);
      const terminal = await first.json() as { revision: number; stopped_at: number };
      expect(terminal).toMatchObject({
        turn_id: id, outcome: "stopped", stopped_by: { ref: "self" }, stopped_at: expect.any(Number), can: { stop: false },
      });
      expect(terminal.revision).toBeGreaterThan(panel.revision);
      for (const result of [await get(actor), await stop(actor, panel.revision)]) {
        expect(result.status).toBe(200);
        expect(await result.json()).toMatchObject({
          turn_id: id, outcome: "stopped", revision: terminal.revision, stopped_at: terminal.stopped_at, stopped_by: { ref: "self" },
        });
      }
    });
    expect(modelCalls).toHaveLength(1);
    expect(await fixture.history()).toMatchObject([{ author: "person", run: { ...fixture.accepted.run, outcome: "stopped" } }]);
    expect((await reg().recordUsage(tenant, 0)).used).toBe(15);
    const rows = await runInDurableObject(env.BRAIN.getByName(scope), (_, state) => ({
      stops: state.storage.sql.exec("SELECT turn FROM turn_stops").toArray().length,
      sends: state.storage.sql.exec("SELECT id FROM outbox").toArray().length,
    }));
    expect(rows).toEqual({ stops: 1, sends: 0 });
  },
);

async function openWorkerConfirmation() {
  installFakeModel();
  const fixture = await webStopSession("Please check the example in a sandbox.");
  const { owner, root, scope, brain } = fixture;
  model.replies([call("hand_over", { worker: "sandbox", title: "Check example", brief: "Inspect the example", repository: null, continue_from: null })], [say("")]);
  await wake(brain);
  const works = await request(root + "/works", undefined, owner);
  const { works: [work] } = await works.json() as { works: { id: string; run: { turn_id: string; scope: string } }[] };
  expect(work.run).toEqual(fixture.accepted.run);
  await brain.taskEvent(work.id, 1, "needs_input", { id: "read-example", command: "pwd", source: "gate" });
  model.replies([say("")]);
  await wake(brain);
  const workPath = root + "/works/" + work.id;
  const card = await request(workPath, undefined, owner);
  const { decision } = await card.json() as { decision: { id: string } };
  expect(decision.id).toEqual(expect.any(String));
  const query = "?" + new URLSearchParams({ scope });
  const run = root + "/runs/" + work.run.turn_id;
  const open = await request(run + query, undefined, owner);
  expect(open.status).toBe(200);
  const panel = await open.json() as { revision: number };
  const stop = async () => {
    const response = await request(run + "/stop" + query, { expected_revision: panel.revision }, owner);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ outcome: "stopped", can: { stop: false } });
  };
  const respond = () => request(workPath + "/decision", { question: decision.id, option: "allow" }, owner);
  return { work, panel, brain, stop, respond, say: (text: string) => request(root + "/messages", { id: crypto.randomUUID(), text }, owner), history:fixture.history, detail:() => request(workPath,undefined,owner), reload: () => request(run + query, undefined, owner) };
}

// #407 1.3–1.5. The browser reads the real Worker routes backed by Durable Objects.
// The model and sandbox worker are scripted. The outbound chat provider is observed at its HTTP boundary.
describe.runIf(env.RUN_OUTCOMES === "record")("visibility dogfood in the web conversation", () => {
  it("1.3 follows one running handoff from the reply to its action timeline and stop control", async () => {
    const card = await openWorkerConfirmation();
    const active = await (await card.reload()).json<RunPanel>();
    const rows = await card.history();
    expect(rows.some(row => row.author === "agent" && row.run?.turn_id === active.turn_id)).toBe(true);
    expect(active).toMatchObject({ outcome: "waiting_confirmation", can: { stop: true }, ended_at: null });
    expect(active.started_at).toEqual(expect.any(Number));
    expect(active.steps.length).toBeGreaterThan(0);
    expect(active.steps.map(step => step.started_at)).toEqual(active.steps.map(step => step.started_at).sort((a,b) => a-b));
    await card.stop();
    const stopped = await (await card.reload()).json<RunPanel>();
    expect(stopped.outcome).toBe("stopped");
    expect(stopped.revision).toBeGreaterThan(active.revision);
  });

  it("1.4 stops before the delayed answer and delivers no follow-up to web or chat", async () => {
    const fixture = await webStopSession();
    const ref = fixture.accepted.run!;
    const run = fixture.root + "/runs/" + ref.turn_id;
    const query = "?" + new URLSearchParams({ scope: ref.scope });
    const historyBefore = (await fixture.history()).filter(row => row.author === "agent");
    const chatSends: string[] = [];
    await holdWebModel(fixture, async () => {
      const current = await request(run + query, undefined, fixture.owner);
      const panel = await current.json<RunPanel>();
      expect(panel.can.stop).toBe(true);
      const response = await request(run + "/stop" + query, { expected_revision: panel.revision }, fixture.owner);
      expect(response.status).toBe(200);
    }, chatSends);
    expect(await (await request(run + query, undefined, fixture.owner)).json()).toMatchObject({ outcome:"stopped",can:{stop:false} });
    expect((await fixture.history()).filter(row => row.author === "agent")).toEqual(historyBefore);
    expect(chatSends).toEqual([]);
  });

  it("1.5 shows a failed web work under the console filter and gives outsiders the ordinary missing-run response", async () => {
    installFakeModel();
    const fixture = await webStopSession("请检查示例文件");
    const { root, owner, brain } = fixture;
    model.replies([call("hand_over", {worker:"sandbox",title:"检查示例",brief:"检查示例文件",repository:null,continue_from:null})], [say("")]);
    await wake(brain);
    async function works() {
      const response = await request(root + "/works", undefined, owner);
      expect(response.status).toBe(200);
      return (await response.json<{ works: WorkSummary[] }>()).works;
    }
    const [work] = await works();
    expect(attentionFor(work)).toBeUndefined();
    await brain.taskEvent(work.id, 1, "failed", {error:"fixture read failed"});
    model.replies([say("")]);
    await wake(brain);
    expect((await works()).filter(row => attentionFor(row) === "fail").map(row => row.id)).toEqual([work.id]);
    const sub = crypto.randomUUID(), email = sub + "@gmail.com";
    expect((await request(root + "/members", {action:"invite",email,role:"member"}, owner)).status).toBe(200);
    const guest = await member(sub,email);
    const ref = fixture.accepted.run!;
    const panel = (id: string, cookie: string) => request(root + "/runs/" + id + "?" + new URLSearchParams({scope:ref.scope}), undefined, cookie);
    expect((await panel(ref.turn_id,owner)).status).toBe(200);
    const hidden = await panel(ref.turn_id,guest), missing = await panel(crypto.randomUUID(),guest);
    expect(hidden.status).toBe(404);
    expect(missing.status).toBe(404);
    expect(await hidden.text()).toBe(await missing.text());
  });
});

describe.runIf(env.RUN_OUTCOMES === "record")("stopping while the worker is waiting for a decision", () => {
  let card: Awaited<ReturnType<typeof openWorkerConfirmation>>;
  beforeEach(async () => { card = await openWorkerConfirmation(); });

  it("cancels the worker and leaves its question unanswered even if the old card is pressed", async () => {
    const before = (await card.history()).filter(row => row.author === "agent").map(row => row.id);
    await card.stop();
    const late = await card.respond();
    expect(late.status).toBe(409);
    expect(await late.json()).toEqual({error:"这轮工作已停止，审批已关闭。"});
    const detail = await (await card.detail()).json();
    expect(detail).toMatchObject({needsMe:false});
    expect(detail).not.toHaveProperty("decision");
    await wake(card.brain);
    const worker = task(card.work.id);
    const calls = (await worker.calls() as { method: string }[]).map(entry => entry.method);
    expect(calls).toEqual(["start","cancel"]);
    expect((await card.history()).filter(row => row.author === "agent").map(row => row.id)).toEqual(before);
    expect(await worker.decisionOn("read-example")).toEqual({ state: "undecided" });
    expect(await (await card.reload()).json()).toMatchObject({ outcome: "stopped" });
  });

  it("leaves the worker stopped when the requester later approves in plain words", async () => {
    await card.stop();
    model.workerReply("approve");
    model.replies([call("answer_task", { task_id: card.work.id, decision: "allow", reason: "同意" })], [say("")]);
    expect((await card.say("同意")).status).toBe(202);
    await wake(card.brain);
    const worker = task(card.work.id);
    expect(await worker.decisionOn("read-example")).toEqual({ state: "undecided" });
    expect((await worker.calls() as { method: string }[]).map(c => c.method)).toEqual(["start", "cancel"]);
    expect(modelCalls.filter(c => c.text?.format?.name === "worker_approval_reply")).toHaveLength(0);
  });

  it("shows who is being waited on when a worker approval has no deadline", () => {
    expect(card.panel).toMatchObject({
      outcome: "waiting_confirmation", wait: { on: { ref: "self" }, deadline_at: null },
      can: { stop: true },
    });
  });

  it("rejects replay of a previously accepted click after the person stops the turn", async () => {
    expect((await card.respond()).status).toBe(202);
    await card.stop();
    expect((await card.respond()).status).toBe(409);
  });
});
