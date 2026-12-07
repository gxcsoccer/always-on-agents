import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import { reg, request, member, invite } from "./web-session";
import { call, installFakeModel, model, say, wake } from "./helpers";

type Panel = { steps: { title: string; stage: string; state: string; summary: string | null; detail_hidden: boolean; duration_ms: number | null; kind: string; model?: string; usage?: { input: number; output: number } }[] };

it.runIf(env.RUN_OUTCOMES === "record")("shows each model call, tool call and the delivered reply as a readable step", async () => {
  installFakeModel();
  const tenant = "trace-steps", email = "trace-steps@gmail.com";
  const grant = await invite(tenant, email);
  const owner = await member("trace-steps-owner", email);
  await request("web/invitations/accept", { invite: grant }, owner);
  const root = "web/agents/" + tenant;
  model.replies([call("memory_list", {})], [call("send_message", { text: "Nothing stored yet." })], [say("")]);
  expect((await request(root + "/messages", { id: crypto.randomUUID(), text: "What do you remember?" }, owner)).status).toBe(202);
  const person = (await reg().webViewer(owner.split("=")[1]))!.person;
  await wake((env as unknown as Env).BRAIN.getByName(tenant + ":user:" + person));
  const { messages } = (await (await request(root + "/messages", undefined, owner)).json()) as { messages: { author: string; run?: { turn_id: string; scope: string } | null }[] };
  const run = messages.find((m) => m.author === "agent" && m.run)!.run!;
  const panel = (await (await request(root + "/runs/" + run.turn_id + "?" + new URLSearchParams({ scope: run.scope }), undefined, owner)).json()) as Panel;
  const readable = panel.steps.filter((s) => !s.detail_hidden);
  expect(readable.map((s) => [s.title, s.summary])).toEqual([
    ["思考", "接着：查看记忆"], ["查看记忆", null], ["思考", "接着：发出回复"], ["思考", "结束"], ["发出回复", "渠道已接收"],
  ]);
  expect(readable.every((s) => s.state === "done" && s.duration_ms !== null)).toBe(true);
  expect(readable.find((s) => s.title === "发出回复")).toMatchObject({ stage: "receipt", summary: "渠道已接收" });
  expect(readable.filter((s) => s.title === "思考").every((s) => s.stage === "assistant")).toBe(true);
  // Nothing the person or the model wrote reaches the summary view; it is kept for the technical view.
  expect(JSON.stringify(panel.steps)).not.toMatch(/remember|Nothing stored/);
  // Each step says what it is. Its model and token counts are on the technical view only (see the detail tests).
  expect(readable.map((s) => s.kind)).toEqual(["model", "tool", "model", "model", "io"]);
  expect(readable.every((s) => !("model" in s) && !("usage" in s) && !("detail" in s))).toBe(true);
  const kept = await runInDurableObject((env as unknown as Env).BRAIN.getByName(tenant + ":user:" + person), (_b, state) =>
    state.storage.sql.exec<{ attempt_key: string; part: string; body: string }>("SELECT attempt_key,part,body FROM span_content ORDER BY rowid").toArray());
  const calls = kept.filter((row) => row.attempt_key.startsWith("model:"));
  expect(calls.filter((row) => row.part === "input")).toHaveLength(3);
  expect(calls[0].body).toContain("What do you remember?");
  // The request as sent: every offered tool in full, and no key or address.
  expect(JSON.parse(calls[0].body)).toMatchObject({ parallel_tool_calls: false, store: false });
  expect(JSON.parse(calls[0].body).tools.find((tool: { name: string }) => tool.name === "memory_list")).toMatchObject({ description: expect.any(String), parameters: expect.any(Object) });
  expect(calls[0].body).not.toMatch(/Bearer|apiKey|baseUrl/);
  expect(calls.find((row) => row.part === "output")!.body).toContain("memory_list");
  const tool = kept.filter((row) => row.attempt_key.startsWith("tool:"));
  // The memory lookup's arguments and result are kept; a delivered reply is shown by its delivery instead.
  expect(tool.map((row) => row.part)).toEqual(["input", "output"]);
  expect(tool[0].body).toContain("memory_list");
  // What the model was given rests on the person's message, noted by the run that kept it, with its conversation.
  const sources = await runInDurableObject((env as unknown as Env).BRAIN.getByName(tenant + ":user:" + person), (_b, state) =>
    state.storage.sql.exec<{ kind: string; key: string }>(
      "SELECT x.kind, x.key FROM span_content_sources x JOIN inbox i ON i.run_id = x.run_id WHERE i.text LIKE '%What do you remember?%' ORDER BY x.kind").toArray());
  expect(sources.map((row) => row.kind)).toEqual(["mark", "place"]);
});

it.runIf(env.RUN_OUTCOMES === "record")("keeps refused, failed and undeclared calls as steps without storing what the model named", async () => {
  installFakeModel();
  const tenant = "trace-refusals", email = "trace-refusals@gmail.com";
  const grant = await invite(tenant, email);
  const owner = await member("trace-refusals-owner", email);
  await request("web/invitations/accept", { invite: grant }, owner);
  const root = "web/agents/" + tenant;
  model.replies(
    [call("not_a_declared_tool", {}, "call_secretish_1"), call("confirm_reminder", { notice: null }, "call_secretish_2"), call("send_message", {}, "call_secretish_3")],
    [call("send_message", { text: "Here you go." }, "call_secretish_4")],
    [say("")],
  );
  expect((await request(root + "/messages", { id: crypto.randomUUID(), text: "Do the things." }, owner)).status).toBe(202);
  const person = (await reg().webViewer(owner.split("=")[1]))!.person;
  const brain = (env as unknown as Env).BRAIN.getByName(tenant + ":user:" + person);
  await wake(brain);
  const { messages } = (await (await request(root + "/messages", undefined, owner)).json()) as { messages: { author: string; run?: { turn_id: string; scope: string } | null }[] };
  const run = messages.find((m) => m.author === "agent" && m.run)!.run!;
  const panel = (await (await request(root + "/runs/" + run.turn_id + "?" + new URLSearchParams({ scope: run.scope }), undefined, owner)).json()) as Panel;
  const readable = panel.steps.filter((s) => !s.detail_hidden).map((s) => [s.title, s.state, s.summary]);
  expect(readable).toEqual([
    ["思考", "done", "接着：使用工具、确认提醒、发出回复"],
    ["使用工具", "problem", "没有成功"],
    ["确认提醒", "problem", "没有照做"],
    ["发出回复", "problem", "没有成功"],
    ["思考", "done", "接着：发出回复"],
    ["思考", "done", "结束"],
    ["发出回复", "done", "渠道已接收"],
  ]);
  const stored = await runInDurableObject(brain, (_b, state) => JSON.stringify(state.storage.sql.exec("SELECT * FROM spans").toArray()));
  expect(stored).not.toMatch(/not_a_declared_tool|secretish/);
});

/** A turn whose Worker went away while its first model request was open, as a fresh object finds it. */
async function vanished(tenant: string) {
  installFakeModel();
  const email = tenant + "@gmail.com";
  const grant = await invite(tenant, email);
  const owner = await member(tenant + "-owner", email);
  await request("web/invitations/accept", { invite: grant }, owner);
  const root = "web/agents/" + tenant;
  const post = await request(root + "/messages", { id: crypto.randomUUID(), text: "Hello?" }, owner);
  const turn = ((await post.json()) as { run: { turn_id: string; scope: string } }).run;
  const person = (await reg().webViewer(owner.split("=")[1]))!.person;
  const brain = (env as unknown as Env).BRAIN.getByName(tenant + ":user:" + person);
  model.replies([call("send_message", { text: "Hi." })], [say("")]);
  // The Worker goes away while the run's first model request is open: its model step stays open in storage.
  const ctx = await runInDurableObject(brain, (_b, state) => state);
  const fake = globalThis.fetch;
  let gone = false;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!gone && url.startsWith("https://model.test/")) {
      gone = true;
      // The request has left (its writes are durable) when the Worker goes away.
      await new Promise((resolve) => setTimeout(resolve, 50));
      ctx.abort("the Worker went away");
    }
    return fake(input, init);
  });
  await wake(brain).catch(() => undefined);
  // A fresh object, as after a restart.
  const again = (env as unknown as Env).BRAIN.getByName(tenant + ":user:" + person);
  const left = await runInDurableObject(again, (_b, state) =>
    state.storage.sql.exec("SELECT count(*) AS n FROM spans WHERE stage='assistant' AND status='active'").one().n);
  expect(left).toBe(1);
  return { root, turn, owner, again };
}

it.runIf(env.RUN_OUTCOMES === "record")("ends a model step left open by a vanished attempt when the run goes on and delivers", async () => {
  const { root, turn, owner, again } = await vanished("trace-resume");
  await runInDurableObject(again, (_b, state) => void state.storage.sql.exec("UPDATE runs SET retry_at=0 WHERE status='running'"));
  await wake(again);
  vi.unstubAllGlobals();
  const panel = (await (await request(root + "/runs/" + turn.turn_id + "?" + new URLSearchParams({ scope: turn.scope }), undefined, owner)).json()) as Panel & { outcome: string };
  expect(panel.outcome).toBe("delivered");
  const readable = panel.steps.filter((s) => !s.detail_hidden);
  expect(readable.filter((s) => s.state === "active")).toEqual([]);
  expect(readable.map((s) => [s.title, s.state, s.summary])).toEqual([
    ["思考", "done", "中断了，结果不明"],
    ["思考", "done", "接着：发出回复"],
    ["思考", "done", "结束"],
    ["发出回复", "done", "渠道已接收"],
  ]);
});

it.runIf(env.RUN_OUTCOMES === "record")("ends a model step left open by a vanished attempt when the turn is stopped before the run goes on", async () => {
  const { root, turn, owner, again } = await vanished("trace-stopped");
  vi.unstubAllGlobals();
  const query = "?" + new URLSearchParams({ scope: turn.scope });
  const open = (await (await request(root + "/runs/" + turn.turn_id + query, undefined, owner)).json()) as Panel & { revision: number };
  expect((await request(root + "/runs/" + turn.turn_id + "/stop" + query, { expected_revision: open.revision }, owner)).status).toBe(200);
  await wake(again);
  const panel = (await (await request(root + "/runs/" + turn.turn_id + query, undefined, owner)).json()) as Panel & { outcome: string };
  expect(panel.outcome).toBe("stopped");
  const readable = panel.steps.filter((s) => !s.detail_hidden);
  expect(readable.filter((s) => s.state === "active")).toEqual([]);
  expect(readable.map((s) => [s.title, s.summary])).toEqual([["思考", "中断了，结果不明"]]);
});

it.runIf(env.RUN_OUTCOMES === "record")("ends a model step whose turn was stopped while its request was open, when the object then goes away", async () => {
  installFakeModel();
  const tenant = "trace-stop-restart", email = tenant + "@gmail.com";
  const grant = await invite(tenant, email);
  const owner = await member(tenant + "-owner", email);
  await request("web/invitations/accept", { invite: grant }, owner);
  const root = "web/agents/" + tenant;
  const post = await request(root + "/messages", { id: crypto.randomUUID(), text: "Hello?" }, owner);
  const turn = ((await post.json()) as { run: { turn_id: string; scope: string } }).run;
  const person = (await reg().webViewer(owner.split("=")[1]))!.person;
  const brain = (env as unknown as Env).BRAIN.getByName(tenant + ":user:" + person);
  model.replies([call("send_message", { text: "Hi." })], [say("")]);
  const ctx = await runInDurableObject(brain, (_b, state) => state);
  const fake = globalThis.fetch;
  const sequence: string[] = [];
  let gone = false;
  // The model request stays open long enough for the owner to stop the turn; then its object goes away.
  // Neither side waits on the other: the request keeps its own clock.
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!gone && url.startsWith("https://model.test/")) {
      gone = true;
      await new Promise((done) => setTimeout(done, 1500));
      sequence.push("abort");
      ctx.abort("the Worker went away");
    }
    return fake(input, init);
  });
  const alarm = wake(brain).catch(() => undefined);
  const path = root + "/runs/" + turn.turn_id, scope = "?" + new URLSearchParams({ scope: turn.scope });
  const detail = () => request(path + scope, undefined, owner).then((r) => r.json() as Promise<Panel & { outcome: string; revision: number }>);
  try {
    let open = await detail();
    for (let i = 0; i < 50 && !open.steps.some((s) => s.title === "思考" && s.state === "active"); i++) {
      await new Promise((done) => setTimeout(done, 10));
      open = await detail();
    }
    expect(open.steps.some((s) => s.title === "思考" && s.state === "active")).toBe(true);
    const stop = await request(path + "/stop" + scope, { expected_revision: open.revision }, owner);
    expect(stop.status).toBe(200);
    sequence.push("stop-200");
  } finally {
    await alarm;
    vi.unstubAllGlobals();
  }
  await wake((env as unknown as Env).BRAIN.getByName(tenant + ":user:" + person));
  const terminal = await detail();
  expect(sequence).toEqual(["stop-200", "abort"]);
  expect(terminal.outcome).toBe("stopped");
  expect(terminal.steps.filter((s) => s.state === "active")).toEqual([]);
  expect(terminal.steps.filter((s) => !s.detail_hidden).map((s) => [s.title, s.summary])).toEqual([["思考", "中断了，结果不明"]]);
  // Stopped before its own cleanup: what its step kept is gone, and the run is withheld for good.
  const kept = await runInDurableObject((env as unknown as Env).BRAIN.getByName(tenant + ":user:" + person), (_b, state) => ({
    content: state.storage.sql.exec("SELECT 1 FROM span_content").toArray().length,
    states: state.storage.sql.exec<{ state: string }>("SELECT state FROM span_content_runs").toArray().map((row) => row.state),
  }));
  expect(kept).toEqual({ content: 0, states: ["unsettled"] });
}, 12_000);
