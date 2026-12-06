import { env } from "cloudflare:workers";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { githubDispatchModes } from "../src/connectors/github-dispatch-modes";
import type { Env } from "../src/env";
import type { ChatMessage } from "../src/web/history";
import type { RunPanel } from "../src/run-panel";
import { APP, PUBLIC, TENANT, done, rest, setupGithubWorld, someone, toolOutputs, world } from "./github-world";
import { call, model, modelCalls } from "./helpers";
import { invite, member, reg, request } from "./web-session";

beforeEach(setupGithubWorld);
afterEach(() => vi.unstubAllGlobals());

// #407 1.2. The signed chat webhook, Worker tools, storage and web routes are real.
// Feishu, GitHub and the model are fixtures. A real model's first choice needs the browser/chat dogfood.
it.runIf(env.RUN_OUTCOMES === "record")("1.2 resolves a bare name in the group and opens the web reply's run from its history", async () => {
  const app = { ...APP, transport: "webhook" as const, encrypt_key: "synthetic-chat-test-key" };
  await reg().setFeishuApp(TENANT, app);
  const group = someone(TENANT, app).at("oc_repository_lookup");
  const short = PUBLIC.split("/")[1];
  const question = "请查看 " + short + " 最近的 issue";
  const answer = "最新事项是修正文档示例";
  const reads: string[] = [];
  world.readHook = path => {
    if (path === "/search/repositories") {
      reads.push(path);
      return Response.json({items:[world.repos.get(PUBLIC)],total_count:1});
    }
    if (path.endsWith("/issues")) {
      reads.push(path);
      return Response.json([{number:1,title:"修正文档示例",state:"open"}]);
    }
  };
  const discover = () => call("github_api", {method:"GET",repo:"",path:"/search/repositories?q=" + short + "+is:public",body:null});
  model.replies([discover()], [call("github_api", {method:"GET",repo:PUBLIC,path:"/repos/" + PUBLIC + "/issues",body:null})], ...done(answer));
  await group.saysViaFeishu(question);
  expect(reads).toEqual(["/search/repositories", "/repos/" + PUBLIC + "/issues"]);
  const outputs = modelCalls.flatMap(log => toolOutputs(log));
  expect(outputs).toContainEqual(expect.objectContaining({candidates:[world.repos.get(PUBLIC)!.full_name]}));
  expect(JSON.stringify(outputs)).toContain("修正文档示例");
  expect(group.heard()).toEqual([answer]);

  const sub = crypto.randomUUID(), email = sub + "@gmail.com";
  const invitation = await invite(TENANT, email), cookie = await member(sub,email);
  expect((await request("web/invitations/accept", { invite:invitation },cookie)).status).toBe(200);
  const viewer = (await reg().webViewer(cookie.split("=")[1]))!;
  const root = "web/agents/" + TENANT;
  const accepted = await request(root + "/messages", {id:crypto.randomUUID(),text:question},cookie);
  expect(accepted.status).toBe(202);
  const receipt = await accepted.json<{run:{turn_id:string;scope:string}}>();
  const enabled=githubDispatchModes((env as unknown as Env).CONNECTOR_DECLARATIONS).webPublicRead;
  const before=modelCalls.length;
  reads.length=0;
  const clarification = "请补充仓库的所有者和名称。";
  if (enabled) model.replies([discover()], [call("github_api",{method:"GET",repo:PUBLIC,path:"/repos/"+PUBLIC+"/issues",body:null})], ...done(answer));
  else model.replies([discover()], ...done(clarification));
  await rest((env as unknown as Env).BRAIN.getByName(TENANT + ":user:" + viewer.person));
  const history = await request(root + "/messages", undefined, cookie);
  expect(history.status).toBe(200);
  const reply = (await history.json<{messages:ChatMessage[]}>()).messages.find(row => row.author === "agent");
  const calls=modelCalls.slice(before);
  if (enabled) {
    expect(reads).toEqual(["/search/repositories","/repos/"+PUBLIC+"/issues"]);
    expect(calls.flatMap(log=>toolOutputs(log))).toContainEqual(expect.objectContaining({candidates:[world.repos.get(PUBLIC)!.full_name]}));
    expect(JSON.stringify(calls.flatMap(log=>toolOutputs(log)))).toContain("修正文档示例");
    expect(calls[0].tools.filter((tool:any)=>tool.name.startsWith("github_")).map((tool:any)=>tool.name).sort()).toEqual(["github_api","github_read"]);
  } else {
    expect(reads).toEqual([]);
    expect(calls.flatMap(log => toolOutputs(log))).toContainEqual(expect.objectContaining({error: 'there is no tool "github_api" in this run'}));
  }
  expect(reply).toMatchObject({text:enabled ? answer : clarification,run:{...receipt.run,started_at:expect.any(Number),ended_at:expect.any(Number)}});
  const ref = reply!.run!;
  const panel = await request(root + "/runs/" + ref.turn_id + "?" + new URLSearchParams({scope:ref.scope}), undefined, cookie);
  expect(panel.status).toBe(200);
  const detail=await panel.json<RunPanel>();
  expect(detail).toMatchObject({turn_id:ref.turn_id,outcome:ref.outcome});
  if (enabled) expect(detail.steps.filter(step=>step.stage==="executor")).toEqual([
    expect.objectContaining({title:"look up public repositories",state:"done",duration_ms:expect.any(Number)}),
    expect.objectContaining({title:"read public repository",state:"done",duration_ms:expect.any(Number)}),
  ]);
}, 15_000);
