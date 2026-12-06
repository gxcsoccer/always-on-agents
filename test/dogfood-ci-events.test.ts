import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BindingSummary, Page, Place } from "../src/channel-directory-types";
import type { WorkflowDetail, WorkflowItem } from "../src/workflow-types";
import {
  APP,
  ORG,
  PUBLIC,
  installWorld,
  rest,
  sentMessageId,
  signed,
  someone,
  useGithubInstallation,
  world,
} from "./github-world";
import { call, installFakeModel, model, say } from "./helpers";
import { member, reg, request } from "./web-session";

const tenant = "directory-read";
const app = {
  ...APP,
  tenant,
  app_id: "cli_directory",
  transport: "webhook" as const,
  encrypt_key: "fixture-signing-key",
};
const installation = "77";
const pilot = { issuer: "web", realm: tenant, subject: "web/one" };
const ready =
  env.TEAM_WORKFLOWS === "dispatch" &&
  env.RUN_OUTCOMES === "record" &&
  ["github-read", "github-write", "github-triggers"].every((flag) =>
    env.CONNECTOR_DECLARATIONS?.split(",").includes(flag),
  );

// Real Worker ingresses, storage, alarms and cookie-authenticated console. Only chat, GitHub and model are stand-ins.
describe.runIf(ready)("round two: a group asks for read-only CI failure reports", () => {
  beforeEach(async () => {
    installFakeModel();
    installWorld();
    await reg().createTenant(tenant, tenant);
    await reg().setFeishuApp(tenant, app);
    await reg().linkGithubRepo(PUBLIC, tenant);
    // Give the fixed, enrolled test seat a native web session without linking to chat.
    await runInDurableObject(reg(), (_i, s) => {
      s.storage.sql.exec(
        "INSERT OR REPLACE INTO web_accounts VALUES('ci-reader','web/one','pilot@example.test')",
      );
      s.storage.sql.exec(
        "INSERT OR REPLACE INTO web_members(tenant,sub,role) VALUES(?,'ci-reader','member')",
        tenant,
      );
    });
    await reg().setConnectorAdmins(tenant, [pilot]);
    world.readHook = (path) => {
      if (path === "/app/installations/" + installation)
        return Response.json({ events: ["check_run"], permissions: { checks: "read", contents: "read" } });
      if (path === "/repos/" + PUBLIC)
        return Response.json({
          id: world.repos.get(PUBLIC)!.id,
          full_name: PUBLIC,
          private: false,
          visibility: "public",
        });
    };
  });
  useGithubInstallation(installation, tenant);
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  async function prepare() {
    const setter = someone(tenant, app, ORG);
    const group = "oc_ci_" + setter.account;
    const chat = setter.at(group);
    const cookie = await member("ci-reader", "pilot@example.test");
    const browser = (path: string, body?: object, headers?: Record<string, string>) =>
      request("web/agents/" + tenant + "/" + path, body, cookie, headers);
    const read = async <T>(path: string) => {
      const response = await browser(path);
      expect(response.status, path).toBe(200);
      return response.json<T>();
    };
    const name = "CI 失败汇报 " + setter.account;
    await reg().linkChatRepo(tenant, group, PUBLIC);
    model.replies(
      [
        call("team_workflow", {
          operation: "create",
          workflowName: name,
          playbook: "ciFollowUp",
          repository: PUBLIC,
          events: ["ci.check_run"],
          tools: ["github_read"],
          language: "zh-CN",
          markdown: "检查失败时，把原因汇报到当前群。只读，不修改仓库。",
          stopWhen: "设置人停止时",
        }),
      ],
      [say("")],
    );
    await chat.saysViaFeishu("以后 " + PUBLIC + " 的 CI 失败了，在这个群里说一声。");
    const previews = chat.heard().filter((text) => text.includes("工作流预览"));
    expect(previews, JSON.stringify(chat.heard())).toHaveLength(1);
    const [preview] = previews;
    expect(preview).toContain(name);
    expect(preview).toContain("ci.check_run");
    expect(preview).toContain("公开读取");
    expect(preview).toContain("仅当前对话");
    expect(preview).toContain("github_read");
    const rows = async () =>
      (await read<Page<WorkflowItem>>("workflows?kind=workflow")).items.filter(
        (item) => item.scope.id === group && item.name === name,
      );
    expect(await rows()).toEqual([]);
    const parent = sentMessageId(world.sent.findLastIndex((m) => m.content.text === preview));
    model.replies(
      [call("team_workflow", { operation: "answer" })],
      [say(JSON.stringify({ decision: "approve" }))],
      [say("")],
    );
    const confirmation = await chat.saysViaFeishu("确认，在这个群汇报。", parent);
    const items = await rows();
    expect(items).toHaveLength(1);
    const [flow] = items;
    expect(flow).toMatchObject({
      status: "active",
      trigger: { kind: "event", events: ["ci.check_run"] },
      runsAs: { kind: "public" },
    });
    const path = "workflows/" + flow.id;
    return {
      group,
      confirmation,
      chat,
      browser,
      read,
      rows,
      flow,
      path,
      detail: () => read<WorkflowDetail>(path),
    };
  }

  type Scenario = Awaited<ReturnType<typeof prepare>>;
  const failure = (id: number) => ({
    action: "completed",
    installation: { id: Number(installation) },
    repository: { id: world.repos.get(PUBLIC)!.id, full_name: PUBLIC },
    check_run: {
      id,
      status: "completed",
      conclusion: "failure",
      head_sha: "a".repeat(40),
      completed_at: new Date().toISOString(),
      pull_requests: [],
    },
  });
  async function deliver(event: ReturnType<typeof failure>) {
    expect((await signed("check_run", event)).status).toBe(202);
  }
  async function settleWindow(s: Scenario) {
    await rest(s.chat.stub);
    vi.setSystemTime(Date.now() + s.flow.limits.windowMs + 1);
    await rest(s.chat.stub);
    vi.setSystemTime(Date.now() + 60_000);
    await rest(s.chat.stub);
  }
  async function firstReport(s: Scenario) {
    vi.useFakeTimers({ toFake: ["Date"] });
    const event = failure(701);
    const start = world.sent.length;
    const text = "CI 失败，测试未通过。";
    model.replies([say(text)]);
    await deliver(event);
    await settleWindow(s);
    expect(world.sent.slice(start)).toMatchObject([{ type: "text", content: { text } }]);
    expect([s.group, "reply:" + s.confirmation]).toContain(world.sent[start].to);
    expect(world.mutations).toHaveLength(0);
    const detail = await s.detail();
    expect(detail.recentTurns).toHaveLength(1);
    const [turn] = detail.recentTurns;
    expect(turn.run).toMatchObject({ turn_id: expect.any(String), scope: expect.any(String) });
    return { event, start, text, turn };
  }

  it("2.1 confirms the preview, then lists the event workflow and its group binding", async () => {
    const s = await prepare();
    const places = (await s.read<Page<Place>>("places")).items.filter(
      (place) => place.channel === "feishu_group",
    );
    const bindings: BindingSummary[] = [];
    for (const place of places) {
      const page = await s.read<Page<BindingSummary>>("bindings?place=" + encodeURIComponent(place.id));
      bindings.push(...page.items.filter((item) => item.id === s.flow.id));
    }
    expect(bindings).toEqual([
      expect.objectContaining({
        name: s.flow.name,
        kind: "workflow",
        standing: "active",
        place: expect.objectContaining({ channel: "feishu_group", name: "team" }),
      }),
    ]);
  });
  it("2.2 reports one signed CI failure and opens the latest run from the console list", async () => {
    const s = await prepare();
    const { turn } = await firstReport(s);
    const [row] = await s.rows();
    expect(row.lastTurn).toMatchObject({ run: turn.run, at: turn.at });
    const run = row.lastTurn!.run!;
    const panel = await s.read("runs/" + run.turn_id + "?" + new URLSearchParams({ scope: run.scope }));
    expect(panel).toMatchObject({ turn_id: run.turn_id, outcome: "delivered" });
  });
  it("2.3 keeps one run and one group message after redelivery of the same signed event", async () => {
    const s = await prepare();
    const { event, start, text, turn } = await firstReport(s);
    await deliver(event);
    await settleWindow(s);
    expect(world.sent.slice(start)).toMatchObject([{ type: "text", content: { text } }]);
    expect([s.group, "reply:" + s.confirmation]).toContain(world.sent[start].to);
    expect((await s.detail()).recentTurns.map((t) => t.run)).toEqual([turn.run]);
    expect(world.mutations).toHaveLength(0);
  });
  it("2.4 stops from the console and sends nothing for a fresh CI failure", async () => {
    const s = await prepare();
    await firstReport(s);
    const before = await s.browser(s.path);
    expect(before.status).toBe(200);
    const stopped = await s.browser(
      s.path + "/stop",
      {},
      { "If-Match": before.headers.get("ETag")!, "Idempotency-Key": "ci-stop" },
    );
    expect(stopped.status).toBe(200);
    expect(await stopped.json()).toMatchObject({ id: s.flow.id, status: "stopped" });
    const detail = await s.detail();
    expect(detail.status).toBe("stopped");
    const count = world.sent.length;
    await deliver(failure(702));
    await settleWindow(s);
    expect(world.sent).toHaveLength(count);
    expect((await s.detail()).recentTurns).toEqual(detail.recentTurns);
    expect(world.mutations).toHaveLength(0);
  });
});
