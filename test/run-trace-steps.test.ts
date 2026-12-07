import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import type { Env } from "../src/env";
import { reg, request, member, invite } from "./web-session";
import { call, installFakeModel, model, say, wake } from "./helpers";

type Panel = { steps: { title: string; stage: string; state: string; summary: string | null; detail_hidden: boolean; duration_ms: number | null }[] };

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
  expect(readable.map((s) => s.title)).toEqual(["思考", "查看记忆", "思考", "思考", "发出回复"]);
  expect(readable.every((s) => s.state === "done" && s.duration_ms !== null)).toBe(true);
  expect(readable.find((s) => s.title === "发出回复")).toMatchObject({ stage: "receipt", summary: "渠道已接收" });
  expect(readable.filter((s) => s.title === "思考").every((s) => s.stage === "assistant")).toBe(true);
  // Nothing the person or the model wrote reaches a step.
  expect(JSON.stringify(panel.steps)).not.toMatch(/remember|Nothing stored/);
});
