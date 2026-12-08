import { pause } from "../src/brain/reminder-confirm";
import { LinkLookupUnavailable } from "../src/person-links/lookup";
import { browser, identityPath, oauthFixture, setup as setupLink } from "./person-link-fixture";
import { request as webRequest } from "./web-session";
import type { OperationRequest } from "../src/connectors/github-operation";
import type { OperationalWorkflowDetail, TimerDetail, WorkflowDetail, WorkflowFeedItem } from "../src/workflow-types";
import { env, exports } from "cloudflare:workers";
import { runInDurableObject, runDurableObjectAlarm } from "cloudflare:test";
import { BrainStore } from "../src/brain/store";
import { TurnRuns } from "../src/brain/turn-runs";
import { sameEntry, type RunPanel } from "../src/run-panel";
import { Registry, registry } from "../src/registry";
import type { Env } from "../src/env";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  APP,
  TENANT,
  PRIVATE,
  PUBLIC,
  admin,
  consent,
  done,
  linkOn,
  loginOf,
  opens,
  rest,
  rowsOf,
  setupGithubWorld,
  sentMessageId,
  reported,
  signed,
  toolOutputs,
  someone,
  useGithubInstallation,
  world,
} from "./github-world";
import { call, model, modelCalls, say, wake } from "./helpers";

const flags = new Set(env.CONNECTOR_DECLARATIONS?.split(","));
const enabled =
  env.TEAM_WORKFLOWS === "dispatch" &&
  ["github-read", "github-write", "github-triggers"].every((flag) => flags.has(flag));
const name = "变更评审";
const installation = "77";
const webhookApp = { ...APP, transport: "webhook" as const, encrypt_key: "synthetic-chat-test-key" };
const person = () => someone(TENANT, webhookApp);
const summary = "评审摘要：PR #7 和 PR #8 都有待处理的评审意见。";
type Member = ReturnType<typeof someone>;
type Chat = ReturnType<Member["at"]>;
type Row = { id: string; authorization: { state: string; version?: string; providerLogin?: string; member?: unknown } };

function entry(person: Member) {
  return {
    issuer: "feishu",
    realm: JSON.stringify([person.who.chat_app_id, person.who.tenant_key]),
    subject: person.openId,
  };
}
function agentRequest(key: string, person: Member, path: string, role = "member", init: RequestInit = {}) {
  return exports.default.fetch(
    new Request("https://console.test/v1/agents/" + TENANT + "/" + path, {
      ...init,
      headers: {
        authorization: "Bearer " + key,
        "X-Aoa-Viewer": JSON.stringify({ entry: entry(person), viewerRole: role }),
        ...init.headers,
      },
    }),
  );
}
function consoleRequest(key:string, person:Member, path:string, role="member", init:RequestInit={}) {
  return agentRequest(key,person,"connectors/github/"+path,role,init);
}
async function visibleWorkflow({key,member,group}:Awaited<ReturnType<typeof authorizeMember>>) {
  const items = await listWorkflows(path => agentRequest(key, member, path));
  const row = items.find(item => item.scope.id === group && item.name === name);
  expect(row).toBeDefined();
  return row!;
}
async function listWorkflows(read: (path: string) => Promise<Response>) {
  return (await workflowListing(read)).items;
}
async function listTimers(read: (path: string) => Promise<Response>) {
  const { items } = await readFeedPages(read, "timer");
  return items.filter(item => item.kind === "timer");
}

it("reads later timer pages even when the first page has no visible timers", async () => {
  const next = "timer." + "1".repeat(64);
  const later = { kind: "timer", name: "later timer" };
  const read = vi.fn(async (path: string) => {
    if (path === "workflows?kind=timer") return Response.json({ items: [], nextCursor: next });
    expect(path).toBe("workflows?kind=timer&cursor=" + next);
    return Response.json({ items: [later] });
  });
  expect(await listTimers(read)).toEqual([later]);
  expect(read).toHaveBeenCalledTimes(2);
});
async function workflowListing(read: (path: string) => Promise<Response>, kind: "workflow" | "all" = "workflow") {
  const { items, incomplete } = await readFeedPages(read, kind);
  return { items: items.filter(item => item.kind !== "timer"), incomplete };
}
async function readFeedPages(read: (path: string) => Promise<Response>, kind: "workflow" | "timer" | "all") {
  const items: WorkflowFeedItem[] = [];
  let incomplete: true | undefined;
  let cursor: string | undefined;
  do {
    const query = new URLSearchParams();
    if (kind !== "all") query.set("kind", kind);
    if (cursor) query.set("cursor", cursor);
    const response = await read(query.size ? "workflows?" + query : "workflows");
    expect(response.status).toBe(200);
    const page = await response.json<{ items: WorkflowFeedItem[]; nextCursor?: string; incomplete?:true }>();
    incomplete ||= page.incomplete;
    items.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor);
  return {items,incomplete};
}
async function authRows(key: string, who: Member, role = "member") {
  const response = await consoleRequest(key, who, "authorizations", role);
  expect(response.status).toBe(200);
  return ((await response.json()) as { authorizations: Row[] }).authorizations;
}
function revoke(key: string, person: Member, id: string, version: string, idem: string) {
  return consoleRequest(key, person, "authorizations/" + id, "member", {
    method: "DELETE",
    headers: { "If-Match": '"' + version + '"', "Idempotency-Key": idem },
  });
}

// Temporary read-only probes until workflow list/detail and turn history are exposed.
function state(chat: Chat) {
  return rowsOf(
    chat.stub,
    "SELECT json_extract(value,'$.active.state') AS state, json_extract(value,'$.pauseReason') AS reason, json_extract(value,'$.active.generation') AS generation FROM team_workflows WHERE tenant=? AND kind='definition'",
    TENANT,
  );
}
function recordedTurns(chat: Chat) {
  return rowsOf(chat.stub, "SELECT state,steps,due FROM workflow_batches WHERE tenant=? ORDER BY rowid", TENANT);
}
async function receiveSummary(chat: Chat, text: string, sendReviews: () => Promise<void>, expectedBatches = 1) {
  // Hold the clock while delivering events and let the production scheduler set the batch deadline.
  vi.useFakeTimers({ toFake: ["Date"] });
  model.replies([say(text)]);
  await sendReviews();
  await rest(chat.stub);
  const batches = await recordedTurns(chat);
  expect(batches).toHaveLength(expectedBatches);
  expect(batches.at(-1)).toMatchObject({ state: "open", steps: 0 });
  expect(chat.heard()).not.toContain(text);
  expect(batches.at(-1)!.due).toBeGreaterThan(Date.now());
  vi.setSystemTime(batches.at(-1)!.due);
  await rest(chat.stub);
  expect(chat.heard().filter((message) => message === text)).toHaveLength(1);
}
function createPreview(repository: string, tools: string[], events=["watch.pr.review"]) {
  model.replies(
    [
      call("team_workflow", {
        operation: "create",
        workflowName: name,
        playbook: "prReview",
        repository,
        events,
        tools,
        language: "zh-CN",
        stopWhen: "设置人停止时",
      }),
    ],
    [say("")],
  );
}
type ReaderVerdict = "approve" | "veto" | "uncertain";
async function replyToPreview(chat: Chat, parent: string, reply: string, decision?: ReaderVerdict) {
  model.replies([call("team_workflow", { operation: "answer" })],
    ...(decision ? [[say(JSON.stringify({decision}))]] : []), [say("")]);
  await chat.saysViaFeishu(reply, parent);
}
async function review(id: number, repository = PRIVATE, number = 7) {
  const response = await signed("pull_request_review", {
    action: "submitted",
    installation: { id: Number(installation) },
    repository: { id: world.repos.get(repository)!.id, full_name: repository },
    pull_request: { id: number, number },
    sender: { id: 19, type: "User", login: loginOf(19) },
    review: { id, state: "changes_requested", body: "请补充测试。", submitted_at: new Date().toISOString() },
  });
  expect(response.ok).toBe(true);
}

async function grantFromChat(member: Member, account = member.account, repository = PRIVATE) {
  const direct = member.at();
  const prior = direct.cards().length;
  model.replies([opens(repository, "授权验证", "测试事项")], [say("")]);
  await direct.saysViaFeishu("请在 " + repository + " 创建测试事项并引导我授权。");
  const cards = direct.cards().slice(prior);
  expect(cards).toHaveLength(1);
  model.replies(...done("已创建测试事项。"));
  expect((await consent(linkOn(cards[0]), account)).status).toBe(200);
  await direct.settle();
}

async function authorizeMember() {
  const member = person();
  const adminMember = person();
  const other = person();
  const group = "oc_workflow_" + member.account;
  const repo = world.repos.get(PRIVATE)!;
  repo.members.push(member.account);
  world.readHook = (path) => {
    if (path === "/app/installations/" + installation)
      return Response.json({
        events: ["pull_request_review"],
        permissions: { pull_requests: "write", contents: "read" },
      });
    if (path === "/repos/" + PUBLIC)
      return Response.json({
        id: world.repos.get(PUBLIC)!.id,
        full_name: PUBLIC,
        private: false,
        visibility: "public",
      });
  };
  const tenant = await admin("POST", "tenants", { id: TENANT, name: "Test" });
  expect(tenant.status).toBe(201);
  const key = ((await tenant.json()) as { api_key: string }).api_key;
  const channel = await admin("POST", "tenants/" + TENANT + "/feishu-apps", {
    app_id: webhookApp.app_id,
    app_secret: webhookApp.app_secret,
    bot_open_id: webhookApp.bot_open_id,
    encrypt_key: webhookApp.encrypt_key,
    transport: webhookApp.transport,
  });
  expect(channel.status).toBe(200);
  expect(
    (await admin("PUT", "tenants/" + TENANT + "/connector-admins", { entries: [entry(adminMember)] })).status,
  ).toBe(200);
  const link = await admin("POST", "tenants/" + TENANT + "/chat-repos", { chat: group, repo: PRIVATE });
  expect(link.status).toBe(200);
  expect(await authRows(key, member)).toEqual([]);
  await grantFromChat(member);
  const mine = await authRows(key, member);
  expect(mine).toHaveLength(1);
  const [row] = mine;
  expect(row.authorization).toMatchObject({
    state: "active",
    providerLogin: loginOf(member.account),
    version: expect.any(String),
  });
  expect(row.authorization).not.toHaveProperty("member");
  const adminDetail = await consoleRequest(key, adminMember, "authorizations/" + row.id, "agentAdmin");
  expect(adminDetail.status).toBe(200);
  expect(await adminDetail.json()).toMatchObject({
    id: row.id,
    authorization: expect.objectContaining({ member: entry(member), providerLogin: loginOf(member.account) }),
  });
  expect(await authRows(key, other)).toEqual([]);
  expect((await consoleRequest(key, other, "authorizations/" + row.id)).status).toBe(404);
  const detail = await consoleRequest(key, member, "authorizations/" + row.id);
  expect(detail.status).toBe(200);
  expect(await detail.json()).toEqual({ ...row, affects: { timers: [], workflows: [] }, recentUses: [] });
  const readiness = await consoleRequest(key, member, "readiness?repository=" + encodeURIComponent(PRIVATE));
  expect(readiness.status).toBe(200);
  expect(await readiness.json()).toMatchObject({
    resource: { id: repo.id },
    actions: expect.arrayContaining([
      expect.objectContaining({ action: "watch.pr.review", state: "unknown", reason: "capability_guidance_disabled" }),
    ]),
  });

  return { key, member, adminMember, other, row, group };
}

async function activate(
  fixture: Awaited<ReturnType<typeof authorizeMember>>,
  repository: string,
  checkRefusals = false,
  destination = fixture.group,
) {
  const { member, other, group } = fixture;
  const personal = repository === PRIVATE;
  const tools = personal ? ["github_read", "review.approve"] : ["github_read"];
  const chat = member.at(destination || undefined);
  if (checkRefusals) {
    const outsider = person();
    world.gone.add(group + ":" + outsider.openId);
    createPreview(repository, tools);
    await outsider.at(group).saysViaFeishu("请创建" + name + "工作流。");
    expect(chat.heard().some((t) => t.includes("工作流预览"))).toBe(false);
  }
  createPreview(repository, tools);
  await chat.saysViaFeishu(
    "关注 " +
      repository +
      " 的 PR 评审，汇总到本群。" +
      (personal ? "需要投票时先提议。" : "只读。") +
      "创建" +
      name +
      "工作流。",
  );
  const previews = chat.heard().filter((t) => t.includes("工作流预览"));
  expect(previews, JSON.stringify(chat.heard())).toHaveLength(1);
  expect(previews[0]).toContain(name);
  expect(previews[0]).toContain("预计每日轮数：未知 · 事件历史不足");
  expect(previews[0]).toMatch(/UTC 每日 token 上限：[1-9]\d*/);
  expect(previews[0]).toContain(personal ? "设置人个人授权，账号 " + member.account : "公开读取");
  if (personal) expect(previews[0]).toContain("review.approve");
  const index = world.sent.findLastIndex((m) => m.content.text === previews[0]);
  expect(index).toBeGreaterThanOrEqual(0);
  const parent = sentMessageId(index);
  if (checkRefusals) {
    await replyToPreview(other.at(group), parent, "同意");
    expect(await state(chat)).toMatchObject([{ state: null }]);
    await replyToPreview(chat, parent, "可以告诉我每天会汇总多少次吗？", "uncertain");
    expect(await state(chat)).toMatchObject([{ state: null }]);
  }
  await replyToPreview(chat, parent, personal ? "同意" : "可以", "approve");
  expect(await state(chat)).toMatchObject([{ state: "active", generation: 1 }]);
  if (checkRefusals) {
    await replyToPreview(other.at(group), parent, "同意");
    expect(await state(chat)).toMatchObject([{ state: "active", generation: 1 }]);
  }
  return chat;
}

describe.runIf(enabled)("group review workflow through chat, signed events and the workbench", () => {
  beforeEach(setupGithubWorld);
  useGithubInstallation(installation);
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each([
    ["启用。", "approve", true],
    ["对。", "approve", true],
    ["好的就这样", "approve", true],
    ["先不要", "veto", false],
  ] as const)(
    "reads the setter's natural reply %s against the displayed workflow",
    async (words, decision, active) => {
      const { member, other, group } = await authorizeMember();
      const chat = member.at(group);
      createPreview(PRIVATE, ["github_read", "review.approve"]);
      await chat.saysViaFeishu(
        "关注 " + PRIVATE + " 的 PR 评审，汇总到本群。需要投票时先提议。创建" + name + "工作流。",
      );
      const preview = world.sent.findIndex((m) => m.content.text?.includes("工作流预览"));
      expect(
        preview,
        JSON.stringify({
          heard: chat.heard(),
          results: modelCalls.slice(-2).flatMap((c) => toolOutputs(c)),
        }),
      ).toBeGreaterThanOrEqual(0);
      const parent = sentMessageId(preview);
      const reads = () => modelCalls.filter((call) => call.text?.format?.name === "workflow_reply");
      await replyToPreview(other.at(group), parent, words);
      expect(reads()).toHaveLength(0);
      await replyToPreview(chat, parent, "是每天都发吗？", "uncertain");
      expect(await state(chat)).toMatchObject([{ state: null }]);
      await replyToPreview(chat, parent, words, decision);
      expect(reads()).toHaveLength(2);
      const input = JSON.parse(reads().at(-1)!.input[0].content);
      expect(input).toMatchObject({ question: world.sent[preview].content.text, reply: words });
      expect(await state(chat)).toMatchObject([{ state: active ? "active" : null }]);
      const [row] = await rowsOf(chat.stub, "SELECT closed FROM workflow_chat_previews");
      expect(row.closed).toBe(active ? 2 : 1);
    },
    15_000,
  );

  it("accepts an ordinary comment and suppresses App comments and a native personal comment echo", async () => {
    const fixture = await authorizeMember();
    const { member, group } = fixture;
    const read = world.readHook;
    world.readHook = (path) =>
      path === "/app/installations/" + installation
        ? Response.json({
            events: ["issue_comment"],
            permissions: { issues: "write", pull_requests: "write", contents: "read" },
          })
        : read?.(path);
    const activateComments = async (destination: string) => {
      const chat = member.at(destination);
      createPreview(PRIVATE, ["github_read", "github_comment"], ["watch.issue.comment"]);
      await chat.saysViaFeishu(
        "关注 " + PRIVATE + " 的议题评论，汇总到本群。创建" + name + "工作流。",
      );
      const p = world.sent.findLastIndex((m) => m.content.text?.includes("工作流预览"));
      expect(p, JSON.stringify(chat.heard())).toBeGreaterThanOrEqual(0);
      await replyToPreview(chat, sentMessageId(p), "启用。", "approve");
      expect(await state(chat)).toMatchObject([{ state: "active" }]);
      return chat;
    };
    const chat = await activateComments(group);
    const elsewhere = group + "_comment_chain";
    expect(
      (await admin("POST", "tenants/" + TENANT + "/chat-repos", { chat: elsewhere, repo: PRIVATE }))
        .status,
    ).toBe(200);
    const second = await activateComments(elsewhere);
    const send = (id: number, ours: boolean, account = 19, body = "日常进展") =>
      signed("issue_comment", {
        action: "created",
        installation: { id: Number(installation) },
        repository: { id: world.repos.get(PRIVATE)!.id, full_name: PRIVATE },
        issue: { id: 7, number: 7 },
        sender: { id: account, type: "User", login: loginOf(account) },
        comment: {
          id,
          user: { id: account, type: "User" },
          body,
          created_at: new Date().toISOString(),
          ...(ours && { performed_via_github_app: { id: 4242 } }),
        },
      });
    vi.useFakeTimers({ toFake: ["Date"] });
    expect((await send(7002, false)).ok).toBe(true);
    await rest(chat.stub);
    const envelopes = () =>
      rowsOf(chat.stub, "SELECT source_key FROM workflow_envelopes ORDER BY seq");
    const ordinary = await envelopes();
    expect(ordinary).toHaveLength(1);
    expect((await send(7001, true)).ok).toBe(true);
    await rest(chat.stub);
    expect(await envelopes()).toEqual(ordinary);

    await rest(second.stub);
    const quiet = () => say(JSON.stringify({ decision: "nothing_to_report" }));
    const advance = async (place: Chat) => {
      const batch = (await recordedTurns(place)).at(-1)!;
      expect(batch.state).toBe("open");
      vi.setSystemTime(Math.max(Date.now(), batch.due));
    };
    await advance(second);
    model.replies([quiet()]);
    await rest(second.stub);
    reported(PRIVATE, 7, "议题");
    const owner = await member.grant();
    const reg = registry(env as unknown as Env);
    const refs: string[] = [];
    onTestFinished(async () => {
      for (const ref of refs) {
        await rowsOf(
          reg,
          "DELETE FROM workflow_events WHERE tenant=? AND json_extract(fact,'$.providerRef')=?",
          TENANT,
          ref,
        );
        await rowsOf(
          reg,
          "DELETE FROM workflow_provider_effects WHERE tenant=? AND provider_ref=?",
          TENANT,
          ref,
        );
      }
    });
    for (const [depth, place, receiver] of [
      [0, chat, second],
      [1, second, chat],
      [2, chat, second],
      [3, second, chat],
    ] as const) {
      await advance(place);
      const before = await rowsOf(
        place.stub,
        "SELECT source_key FROM workflow_envelopes ORDER BY seq",
      );
      model.replies(
        [
          call("tool_1", {
            repo: PRIVATE,
            number: 7,
            body: "已核对议题，第" + (depth + 1) + "轮。",
          }),
        ],
        [quiet()],
      );
      await rest(place.stub);
      const [attempt] = await rowsOf(
        place.stub,
        "SELECT call,hops FROM workflow_effect_calls WHERE tool='github_comment' ORDER BY rowid DESC LIMIT 1",
      );
      expect(attempt.hops).toBe(depth);
      const result = await owner.op(attempt.call);
      const posted = world.comments.at(-1)!;
      expect(result).toMatchObject({
        stage: "posted",
        account: member.account,
        comment: { id: posted.id },
      });
      expect(world.commentWrites).toHaveLength(depth + 1);
      refs.push("comment:" + posted.id);
      expect((await send(posted.id, false, member.account, posted.body)).ok).toBe(true);
      await rest(place.stub);
      await rest(receiver.stub);
      expect(
        await rowsOf(place.stub, "SELECT source_key FROM workflow_envelopes ORDER BY seq"),
      ).toEqual(before);
      expect(
        await rowsOf(
          reg,
          `SELECT e.logical FROM workflow_events e JOIN workflow_provider_effects w
        ON w.provider_ref=json_extract(e.fact,'$.providerRef') AND w.tenant=e.tenant AND w.resource=e.resource AND w.installation=e.installation
        WHERE e.tenant=? AND w.provider_ref=?`,
          TENANT,
          refs.at(-1),
        ),
      ).toHaveLength(1);
    }
    expect(await state(chat)).toMatchObject([{ state: "paused", reason: "hop_limit" }]);
    const last = world.comments.at(-1)!;
    await send(last.id, false, member.account, last.body);
    await rest(chat.stub);
    expect(chat.heard().filter((s) => s.includes("连续触发次数"))).toHaveLength(1);
    expect(second.heard().some((s) => s.includes("连续触发次数"))).toBe(false);

    // A lost lineage write cannot turn a successful GitHub POST into a retry.
    await send(7003, false);
    refs.push("comment:7003");
    await rest(second.stub);
    await advance(second);
    await rowsOf(
      reg,
      `CREATE TRIGGER fixture_index_unavailable BEFORE INSERT ON workflow_provider_effects
      BEGIN SELECT RAISE(ABORT,'receipt index unavailable'); END`,
    );
    try {
      model.replies(
        [call("tool_1", { repo: PRIVATE, number: 7, body: "已核对后续议题。" })],
        [quiet()],
      );
      await rest(second.stub);
      const [attempt] = await rowsOf(
        second.stub,
        "SELECT call FROM workflow_effect_calls ORDER BY rowid DESC LIMIT 1",
      );
      const receipt = await owner.op(attempt.call);
      expect(receipt).toMatchObject({
        stage: "posted",
        comment: { id: world.comments.at(-1)!.id },
      });
      expect(await owner.post(attempt.call, async () => "yes")).toEqual(receipt);
      expect(world.commentWrites).toHaveLength(5);
    } finally {
      await rowsOf(reg, "DROP TRIGGER fixture_index_unavailable");
    }
  }, 30_000);

  it("joins provider review receipts to signed events, suppresses a self echo and pauses a fourth downstream hop", async () => {
    const fixture = await authorizeMember();
    // These simulated provider events advance beyond wall time in this shared registry.
    onTestFinished(async () => {
      const reg = registry(env as unknown as Env);
      await rowsOf(
        reg,
        "DELETE FROM workflow_events WHERE tenant=? AND json_extract(fact,'$.providerRef') IN ('review:8900','review:8910','review:8911','review:8912','review:8913')",
        TENANT,
      );
      await rowsOf(
        reg,
        "DELETE FROM workflow_provider_effects WHERE tenant=? AND provider_ref IN ('review:8910','review:8911','review:8912','review:8913')",
        TENANT,
      );
    });
    const first = await activate(fixture, PRIVATE);
    const secondGroup = fixture.group + "_other";
    expect(
      (
        await admin("POST", "tenants/" + TENANT + "/chat-repos", {
          chat: secondGroup,
          repo: PRIVATE,
        })
      ).status,
    ).toBe(200);
    const second = await activate(fixture, PRIVATE, false, secondGroup);
    vi.useFakeTimers({ toFake: ["Date"] });
    const quiet = () => say(JSON.stringify({ decision: "nothing_to_report" }));
    const drain = async (chat: Chat, attempt: boolean) => {
      const batch = (await recordedTurns(chat)).at(-1)!;
      expect(batch.state).toBe("open");
      vi.setSystemTime(Math.max(Date.now(), batch.due));
      if (attempt)
        model.replies([
          call("tool_1", {
            repo: PRIVATE,
            method: "POST",
            path: "/repos/" + PRIVATE + "/pulls/7/reviews",
            body: JSON.stringify({ event: "APPROVE" }),
          }),
        ]);
      model.replies([quiet()]);
      await rest(chat.stub);
    };
    const hops = (chat: Chat) =>
      rowsOf(
        chat.stub,
        "SELECT json_extract(value,'$.hops') AS n FROM workflow_envelopes ORDER BY seq",
      );
    await review(8900);
    await rest(first.stub);
    await rest(second.stub);
    expect(await hops(first)).toEqual([{ n: 0 }]);
    expect(await hops(second)).toEqual([{ n: 0 }]);
    await drain(second, false);

    for (const [at, other, depth] of [
      [first, second, 0],
      [second, first, 1],
      [first, second, 2],
      [second, first, 3],
    ] as const) {
      await drain(at, true);
      const [claimed] = await rowsOf(
        at.stub,
        "SELECT call,hops FROM workflow_effect_calls ORDER BY rowid DESC LIMIT 1",
      );
      expect(claimed.hops).toBe(depth);
      const [job] = await rowsOf(at.stub, "SELECT source FROM workflow_jobs");
      const source = JSON.parse(job.source);
      // A provider write needs separate human proof. Supply the native completion receipt at
      // that boundary, leaving the actual model call, signed webhook and receiver intact.
      const request: OperationRequest = {
        id: "fixture-review-" + depth,
        repo: PRIVATE,
        repoId: world.repos.get(PRIVATE)!.id,
        number: 7,
        op: { kind: "review", id: 7, head: "1".repeat(40), verdict: "APPROVE", body: "" },
        installation,
        origin: {
          brain: TENANT + ":chat:" + source.scope.id,
          session: source.session,
          person: fixture.member.openId,
          app: source.origin.app_id,
          org: source.origin.tenant_key,
          target: JSON.parse(source.target),
          basis: [],
          call: claimed.call,
        },
      };
      const id = 8910 + depth;
      await rowsOf(
        at.stub,
        "INSERT INTO github_operation_origins VALUES(?,?,?)",
        request.id,
        JSON.stringify(request),
        Date.now() + 60_000,
      );
      await at.stub.githubOperationOutcome(request, {
        state: "done",
        why: "provider accepted",
        reviewId: id,
      });
      const before = await hops(at);
      await review(id);
      await rest(at.stub);
      await rest(other.stub);
      expect(await hops(at)).toEqual(before);
      if (depth < 3) expect((await hops(other)).at(-1)).toEqual({ n: depth + 1 });
    }
    expect(await state(first)).toMatchObject([{ state: "paused", reason: "hop_limit" }]);
    expect(await state(second)).toMatchObject([{ state: "active" }]);
    expect(first.heard().filter((s) => s.includes("连续触发次数"))).toHaveLength(1);
    expect(second.heard().some((s) => s.includes("连续触发次数"))).toBe(false);
    await review(8913);
    await rest(first.stub);
    expect(first.heard().filter((s) => s.includes("连续触发次数"))).toHaveLength(1);
  }, 30_000);

  it("summarizes reviews, announces revoke once, resumes the same account and stops", async () => {
    const fixture = await authorizeMember();
    const { member, key, row } = fixture;
    const chat = await activate(fixture, PRIVATE, true);
    const version = row.authorization.version!;
    expect((await revoke(key, member, row.id, "0".repeat(64), "stale")).status).toBe(412);
    expect((await authRows(key, member))[0].authorization.version).toBe(version);
    const before = modelCalls.length;
    await receiveSummary(chat, summary, async () => {
      await review(101);
      await review(102, PRIVATE, 8);
    });
    const turns = modelCalls.slice(before);
    expect(turns).toHaveLength(1);
    const request = JSON.parse(turns[0].input.find((item: { role?: string }) => item.role === "user").content);
    const reviews = request.envelopes.map((text: string) => JSON.parse(text));
    expect(reviews).toMatchObject([
      { repository: PRIVATE, number: 7, event: "pull_request_review" },
      { repository: PRIVATE, number: 8, event: "pull_request_review" },
    ]);
    const [deliveredSummary] = chat.heard().filter((message) => message === summary);
    for (const { number } of reviews) expect(deliveredSummary).toContain("PR #" + number);
    expect(await recordedTurns(chat)).toMatchObject([{ steps: 1 }]);

    // Capture all channel destinations, including the group, the setter's DM and private cards.
    const beforeRevoke = world.sent.length;
    const result = await revoke(key, member, row.id, version, "remove");
    expect(result.status).toBe(200);
    const receipt = await result.json();
    expect(receipt).toMatchObject({ id: row.id, state: "revoked" });
    const replay = await revoke(key, member, row.id, version, "remove");
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual(receipt);
    expect(await authRows(key, member)).toEqual([]);
    const delivered = modelCalls.length;
    await review(103);
    await vi.waitFor(
      async () => {
        await wake(chat.stub);
        expect(await state(chat)).toMatchObject([{ state: "paused", reason: "grant_revoked" }]);
      },
      { timeout: 5000 },
    );
    expect(await recordedTurns(chat)).toHaveLength(1);
    expect(modelCalls).toHaveLength(delivered);
    const pauseNotice = chat.heard().at(-1)!;
    expect(pauseNotice).toContain(name);
    expect(pauseNotice).toMatch(/授权已撤销.*同一账号/);
    expect(world.sent.slice(beforeRevoke).map(m => m.content.text)).toEqual([pauseNotice]);
    const beforeRestore = world.sent.length;
    vi.setSystemTime(Date.now()+1);

    await grantFromChat(member);
    expect(await authRows(key, member)).toMatchObject([
      { authorization: { state: "active", providerLogin: loginOf(member.account) } },
    ]);
    await rest(chat.stub);
    expect(await state(chat)).toMatchObject([{state:"active",generation:3}]);
    const restored = chat.heard().at(-1)!;
    expect(restored).toMatch(/变更评审.*工作流已恢复/);
    expect(world.sent.slice(beforeRestore).filter(m => m.content.text === restored)).toHaveLength(1);
    if (env.RUN_OUTCOMES === "record") {
      const workflow = await visibleWorkflow(fixture);
      const detail = await (await agentRequest(key, member, "workflows/"+workflow.id)).json<WorkflowDetail>();
      for (const [outcome,reason] of [["resumed","grant_restored"],["paused","grant_revoked"]]) {
        const turn = detail.recentTurns.find(t => t.trigger === "authorization" && t.outcome === outcome);
        expect(turn?.run).toMatchObject({turn_id:expect.any(String),scope:TENANT+":chat:"+fixture.group});
        const run = turn!.run!;
        const panel = await agentRequest(key, member, "runs/"+run.turn_id+"?scope="+encodeURIComponent(run.scope));
        expect(await panel.json()).toMatchObject({outcome,reason_code:reason});
      }
    }
    await receiveSummary(chat,"恢复后的新评审。",() => review(106),2);

    model.replies([call("team_workflow", { operation: "stop", workflowName: name })], [say("")]);
    await chat.saysViaFeishu("停止工作流：" + name);
    expect(await state(chat)).toMatchObject([{ state: "stopped" }]);
    // The scheduler has no pending poll or drain that could create a turn after this check.
    expect(await rowsOf(chat.stub, "SELECT id FROM workflow_jobs")).toEqual([]);
    const stopped = modelCalls.length;
    await review(104);
    await rest(chat.stub);
    expect(await recordedTurns(chat)).toHaveLength(2);
    expect(modelCalls).toHaveLength(stopped);
    expect(chat.heard().filter((t) => t === summary)).toHaveLength(1);
  }, 15_000);

  it("asks once for a different account and only accepts the setter’s reply in the original group", async () => {
    const fixture = await authorizeMember();
    const { member, other, key, row, group } = fixture;
    const chat = await activate(fixture, PRIVATE);
    await revoke(key, member, row.id, row.authorization.version!, "change-account");
    await rest(chat.stub);
    world.repos.get(PRIVATE)!.members.push(other.account);
    await grantFromChat(member, other.account);
    await rest(chat.stub);
    const offered = world.sent.filter(m => m.content.text?.includes("账号已更换"));
    expect(offered).toHaveLength(1);
    expect(chat.heard()).toContain(offered[0].content.text);
    const parent = sentMessageId(world.sent.indexOf(offered[0]));
    let promptPanel: string | undefined;
    if (env.RUN_OUTCOMES === "record") {
      const row = await visibleWorkflow(fixture);
      expect(row.lastTurn?.outcome).toBe("waiting_confirmation");
      expect(row.lastTurn?.run).toMatchObject({turn_id:expect.any(String),scope:TENANT+":chat:"+group});
      const run = row.lastTurn!.run!;
      promptPanel = "runs/"+run.turn_id+"?scope="+encodeURIComponent(run.scope);
    }
    await replyToPreview(other.at(group),parent,"同意");
    expect(await state(chat)).toMatchObject([{state:"paused"}]);
    await replyToPreview(chat,parent,"现在会恢复吗？","uncertain");
    expect(await state(chat)).toMatchObject([{state:"paused"}]);
    await replyToPreview(chat,parent,"好的就这样","approve");
    expect(await state(chat)).toMatchObject([{state:"active",generation:3}]);
    expect(chat.heard().filter(text => text.includes("工作流已恢复"))).toHaveLength(1);
    if (promptPanel) {
      const result = await agentRequest(key,member,promptPanel);
      expect(await result.json()).toMatchObject({outcome:"resumed",reason_code:"grant_restored"});
    }
    await replyToPreview(chat,parent,"同意");
    expect(await state(chat)).toMatchObject([{state:"active",generation:3}]);
    expect(chat.heard().filter(text => text.includes("工作流已恢复"))).toHaveLength(1);
  },15_000);

  it("delivers a direct workflow's pause to its original private conversation only", async () => {
    const fixture = await authorizeMember();
    const direct = await activate(fixture,PRIVATE,false,"");
    const before = world.sent.length;
    const {key,member,row} = fixture;
    await revoke(key,member,row.id,row.authorization.version!,"private-only");
    await rest(direct.stub);
    const notice = direct.heard().at(-1)!;
    expect(notice).toContain("GitHub 授权已撤销");
    expect(world.sent.slice(before).map(m => m.content.text)).toEqual([notice]);
    expect(member.at(fixture.group).heard()).not.toContain(notice);
  },15_000);

  it("accepts an adjacent ordinary reply from the setter after a provider-side revoke", async () => {
    const fixture = await authorizeMember();
    const {member,other} = fixture;
    const chat = await activate(fixture,PRIVATE);
    const owner = await member.grant();
    await owner.drop(member.account);
    await member.at().settle();
    await rest(chat.stub);
    expect((await visibleWorkflow(fixture)).pauseReason).toEqual({code:"grant_revoked"});
    expect(chat.heard().filter(text => text.includes("GitHub 授权已撤销"))).toHaveLength(1);
    world.repos.get(PRIVATE)!.members.push(other.account);
    await grantFromChat(member,other.account);
    await rest(chat.stub);
    expect(chat.heard().at(-1)).toContain("账号已更换");
    model.replies([call("team_workflow",{operation:"answer"})],[say(JSON.stringify({decision:"approve"}))],[say("")]);
    await chat.saysViaFeishu("同意");
    expect(await state(chat)).toMatchObject([{state:"active",generation:3}]);
  },15_000);

  it.each(["membership","repository","budget"] as const)("keeps the workflow paused and explains a failed %s check once", async issue => {
    const fixture = await authorizeMember();
    const {member, group, key, row} = fixture;
    const chat = await activate(fixture, PRIVATE);
    await revoke(key, member, row.id, row.authorization.version!, "recheck-"+issue);
    await rest(chat.stub);
    if (issue === "membership") world.gone.add(group+":"+member.openId);
    if (issue === "repository") world.hiddenFrom.add(PRIVATE+":"+member.account);
    if (issue === "budget") await rowsOf(chat.stub,"INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)","tokens:"+new Date().toISOString().slice(0,10),"2000000000");
    await grantFromChat(member,member.account,PUBLIC);
    await rest(chat.stub);
    expect(await state(chat)).toMatchObject([{state:"paused",generation:2}]);
    const reason = {membership:"会话的成员", repository:"仓库权限", budget:"预算不足"}[issue];
    expect(chat.heard().filter(text => text.includes(reason))).toHaveLength(1);
    expect(world.sent.filter(m => m.content.text?.includes(reason))).toHaveLength(1);
    if (issue === "budget") {
      const owner = await member.grant();
      const marker = () => runInDurableObject(owner, (_brain, state) => state.storage.get("workflow-grant-revoked"));
      expect(await marker()).toBeDefined();
      await rowsOf(chat.stub, "DELETE FROM meta WHERE key=?", "tokens:" + new Date().toISOString().slice(0,10));
      // The next OAuth callback installs a new credential after the previous one expired.
      await runInDurableObject(owner, async (_grant, state) => {
        const value = await state.storage.get<Awaited<ReturnType<Member["stored"]>>>("grant");
        value.grant.expires_at = Date.now() - 1;
        value.grant.refresh_expires_at = Date.now() - 1;
        await state.storage.put("grant", value);
      });
      await grantFromChat(member, member.account, PUBLIC);
      await rest(chat.stub);
      expect(await state(chat)).toMatchObject([{state:"active",generation:3}]);
      expect(await marker()).toBeUndefined();
      expect(chat.heard().filter(text => text.includes("工作流已恢复"))).toHaveLength(1);
    }
  },15_000);

  it("retries an interrupted pause and acknowledges a repeated RPC exactly once", async () => {
    const fixture = await authorizeMember();
    const { member, key, row } = fixture;
    const chat = await activate(fixture, PRIVATE);
    const owner = await member.grant();
    const stored = await member.stored();
    const grant = await owner.consoleImpactBasis(TENANT, {account:String(member.account),binding:stored.binding});
    const revoked = {id:row.id, version:row.authorization.version!, at:Date.now()};
    await rowsOf(chat.stub, `CREATE TRIGGER fixture_fail_pause BEFORE UPDATE ON team_workflows
      WHEN json_extract(NEW.value,'$.pauseReason')='grant_revoked' BEGIN SELECT RAISE(ABORT,'fixture pause unavailable'); END`);
    try {
      const response = await revoke(key, member, row.id, revoked.version, "retry-pause");
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({state:"revoked",pending:true});
      expect(await state(chat)).toMatchObject([{state:"active"}]);
    } finally {
      await rowsOf(chat.stub, "DROP TRIGGER fixture_fail_pause");
    }
    await member.at().settle();
    await rest(chat.stub);
    const receipt = await chat.stub.pauseRevokedGrant(TENANT, grant, revoked);
    expect(receipt).toMatchObject({workflows:[{name}]});
    expect(await chat.stub.pauseRevokedGrant(TENANT, grant, revoked)).toEqual(receipt);
    expect(await state(chat)).toMatchObject([{state:"paused",generation:2}]);
    expect(chat.heard().filter(text => text.includes("授权已撤销"))).toHaveLength(1);
  },15_000);

  it("preserves an undeliverable legacy notice for the setter and admin in the workbench", async () => {
    const fixture = await authorizeMember();
    const { key, member, adminMember, other, row } = fixture;
    const chat = await activate(fixture, PRIVATE);
    const { id } = await visibleWorkflow(fixture);
    await rowsOf(chat.stub, "DELETE FROM meta WHERE key=?", "workflow-chat-context:"+id);
    await rowsOf(chat.stub, "DELETE FROM workflow_jobs WHERE id=?", id);
    await rowsOf(chat.stub, "DELETE FROM workflow_chat_previews WHERE workflow=?", id);
    const before = world.sent.length;
    await revoke(key, member, row.id, row.authorization.version!, "missing-original");
    await rest(chat.stub);
    const read = async (person: Member, role?:string) =>
      (await agentRequest(key,person,"workflows/"+id,role)).json<WorkflowDetail>();
    for (const item of [await read(member),await read(adminMember,"agentAdmin")])
      expect(item.pauseReason).toMatchObject({code:"grant_revoked",notice:"original_place_unavailable"});
    expect((await read(other)).pauseReason).toEqual({code:"grant_revoked"});
    expect(world.sent.slice(before).filter(m=>m.content.text?.includes("授权已撤销"))).toEqual([]);
  },15_000);

  it("refuses another group member's stop request and delivers the refusal to the group", async () => {
    const fixture = await authorizeMember();
    const chat = await activate(fixture, PRIVATE);
    const priorTurns = modelCalls.length;
    const priorMessages = chat.heard().length;
    const reply = "这条工作流没有停止。请让设置人发送停止指令。";
    model.replies([call("team_workflow", { operation: "stop", workflowName: name })], ...done(reply));
    await fixture.other.at(fixture.group).saysViaFeishu("停止工作流：" + name);
    expect(modelCalls.slice(priorTurns).flatMap((request) => toolOutputs(request))).toContainEqual(
      expect.objectContaining({ clarify: expect.stringContaining("Nothing changed") }),
    );
    expect(chat.heard().slice(priorMessages)).toEqual([reply]);
    expect(await state(chat)).toMatchObject([{ state: "active", generation: 1 }]);
  });

  it.todo("a registered agent admin can stop another setter's workflow from chat");

  it.runIf(env.RUN_OUTCOMES === "record").each([
    "originator", "other member", "admin in group", "admin outside group", "admin when bot left", "nonmember",
  ] as const)("agrees on panel and stop permissions for every turn kind for %s", async (role) => {
    const fixture = await authorizeMember();
    const { key, member, adminMember, other, group } = fixture;
    const chat = await activate(fixture, PRIVATE);
    await review(10_000 + member.account, PRIVATE, 10_000 + member.account);
    await rest(chat.stub);
    const [firing] = await rowsOf(chat.stub, "SELECT turn FROM turn_origins WHERE kind='workflow'");
    expect(firing).toBeDefined();

    const scope = TENANT + ":chat:" + group;
    const ids = await runInDurableObject(env.BRAIN.getByName(scope), (_brain, state) => {
      const turns = new BrainStore(state,"record").turns!;
      const admit = (kind: "chat" | "timer" | "event") => turns.admit("fixture",kind,
        { kind, entry: kind === "event" ? null : entry(member) },Date.now());
      return { chat: admit("chat"), timer: admit("timer"), event: admit("event"), workflow: firing.turn as string };
    });
    const admin = role === "admin in group" || role === "admin outside group" || role === "admin when bot left";
    const caller = admin ? adminMember : role === "originator" ? member : other;
    const inGroup = role !== "admin outside group" && role !== "admin when bot left" && role !== "nonmember";
    if (role === "admin when bot left") world.left.add(group);
    else if (!inGroup) world.gone.add(group + ":" + caller.openId);
    const query = "?scope=" + encodeURIComponent(scope);
    for (const [kind, id] of Object.entries(ids)) {
      const path = "runs/" + id;
      // A webhook event has no originating member entry.
      const visible = admin || (inGroup && kind !== "event");
      const allowed = admin || (role === "originator" && kind !== "event");
      const viewerRole = admin ? "agentAdmin" : "member";
      const panel = await agentRequest(key, caller, path + query, viewerRole);
      expect(panel.status, kind).toBe(visible ? 200 : 404);
      let revision = 1;
      if (visible) {
        const current = await panel.json<RunPanel>();
        expect(current.can.stop, kind).toBe(allowed);
        if (!inGroup) expect(current).toMatchObject({title:null, requested_by:null, root_trace_id:null});
        revision = current.revision;
      }
      const stop = await agentRequest(key, caller, path + "/stop" + query, viewerRole, {
        method: "POST", headers: {"content-type":"application/json"}, body: JSON.stringify({expected_revision:revision}),
      });
      expect(stop.status, kind).toBe(allowed ? 200 : 404);
      const [stored] = await rowsOf(chat.stub, "SELECT outcome,subject FROM turn_runs WHERE id=?", id);
      if (allowed) {
        expect(await stop.json()).toMatchObject({outcome:"stopped", can:{stop:false}, stopped_by:{ref:"self"}});
        expect(JSON.parse(stored.subject)).toEqual(entry(caller));
      } else {
        expect(stored.outcome).toBe("queued");
        expect(stored.subject).toBeNull();
      }
    }
    expect(await state(chat)).toMatchObject([{state:"active", generation:1}]);
  });

  it("keeps the reviewed public-read workflow active when an unrelated personal grant is revoked", async () => {
    const fixture = await authorizeMember();
    const chat = await activate(fixture, PUBLIC);
    const { key, member, row } = fixture;
    expect((await revoke(key, member, row.id, row.authorization.version!, "remove-unrelated")).status).toBe(200);
    expect(await authRows(key, member)).toEqual([]);
    expect(await state(chat)).toMatchObject([{ state: "active", generation: 1 }]);
    const before = modelCalls.length;
    const text = "公开评审摘要：请补充测试。";
    await receiveSummary(chat, text, () => review(105, PUBLIC));
    expect(modelCalls.slice(before)).toHaveLength(1);
    expect(await state(chat)).toMatchObject([{ state: "active", generation: 1 }]);
    expect(await recordedTurns(chat)).toMatchObject([{ steps: 1 }]);
  }, 15_000);

  it("shows the dependent workflow as paused immediately", async () => {
    const fixture = await authorizeMember();
    const { key, member, row } = fixture;
    await activate(fixture, PRIVATE);
    const result = await revoke(key,member,row.id,row.authorization.version!,"remove-before-next-event");
    expect(result.status).toBe(200);
    expect(await visibleWorkflow(fixture)).toMatchObject({
      generation:2,status:"paused",pauseReason:{code:"grant_revoked",authorization:{id:row.id,member:member.openId}},
    });
  });

  it("lists, reads and stops the chat-confirmed workflow through the public API",async () => {
    const fixture = await authorizeMember();
    const {key,member} = fixture;
    const chat = await activate(fixture,PRIVATE);
    const workflow = await visibleWorkflow(fixture);
    expect(workflow).toMatchObject({status:"active",generation:1,can:{stop:true},trigger:{events:["watch.pr.review"]}});
    const path = "workflows/"+workflow.id;
    const read = await agentRequest(key,member,path);
    expect(read.status).toBe(200);
    const detail = await read.json<WorkflowDetail>();
    expect(detail).toMatchObject({...workflow,recentTurns:[]});
    const etag = read.headers.get("ETag");
    expect(etag).toBe('"'+detail.etag+'"');
    const stop = await agentRequest(key,member,path+"/stop","member",{method:"POST",headers:{"If-Match":etag!,"Idempotency-Key":"console-stop"}});
    expect(stop.status).toBe(200);
    expect(await stop.json()).toMatchObject({id:workflow.id,status:"stopped",generation:2});
    expect(await state(chat)).toMatchObject([{state:"stopped",generation:2}]);
  });

  it("forecasts and acknowledges the workflow that uses the personal authorization",async () => {
    const fixture = await authorizeMember();
    const {key,member,row} = fixture;
    await activate(fixture,PRIVATE);
    const {id,name:workflowName} = await visibleWorkflow(fixture);
    const affects = {timers:[],workflows:[{id,name:workflowName}]};
    const before = await consoleRequest(key,member,"authorizations/"+row.id);
    expect(before.status).toBe(200);
    expect(await before.json()).toMatchObject({affects});
    const result = await revoke(key,member,row.id,row.authorization.version!,"remove-affected");
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual({id:row.id,state:"revoked",affects});
    expect(await visibleWorkflow(fixture)).toMatchObject({id,status:"paused"});
  });
  it("uses workbench web-session credentials on readiness, authorizations and workflows", async () => {
    const fixture = await authorizeMember();
    const { key, member, row } = fixture;
    const db = registry(env as unknown as Env);
    const sub = crypto.randomUUID();
    const email = sub + "@gmail.com";
    const invite = await db.inviteWebOwner(TENANT, email);
    const session = await db.openWebSession({ sub, email, nonce: crypto.randomUUID(), expires: Date.now() + 60_000 });
    if (!invite || !session || !("token" in session)) throw new Error("expected an invited web account");
    const account = await db.webViewer(session.token);
    if (!account) throw new Error("expected an active session");
    const webEntry = { issuer: "web", realm: TENANT, subject: account.person };
    const origin = env.PUBLIC_ORIGIN!;
    const browser = (path: string, method = "GET", headers: Record<string, string> = {}, csrf = true) =>
      exports.default.fetch(new Request(origin + "/v1/web/agents/" + TENANT + "/" + path, {
        method,
        headers: { Cookie: "__Host-aoa-session=" + session.token, Origin: origin,
          ...(csrf ? { "X-AOA-Web": "1" } : {}), "Content-Type": "application/json", ...headers },
      }));

    // A web owner and a Feishu grant holder on the same tenant remain distinct entries.
    const github = "connectors/github/";
    const auth = github + "authorizations";
    const claimedOwner = { "X-Aoa-Viewer": JSON.stringify({ entry: entry(member), viewerRole: "member" }) };
    expect((await browser(github + "readiness", "GET", { Cookie: "" })).status).toBe(401);
    expect((await browser(github + "readiness")).status).toBe(404);
    expect(await db.acceptWebOwner(session.token, invite)).toBe(TENANT);
    const readiness = await browser(github + "readiness");
    expect(readiness.status).toBe(200);
    expect(await readiness.json()).toMatchObject({ agent: TENANT, connector: "github", resource: null });
    expect((await browser(github + "readiness?repository=" + encodeURIComponent(PRIVATE))).status).toBe(404);
    const own = await browser(auth);
    expect(own.status).toBe(200);
    expect(await own.json()).toMatchObject({ authorizations: [] });
    expect(await (await browser(auth, "GET", claimedOwner)).json()).toMatchObject({ authorizations: [] });
    expect(await (await browser(auth, "GET", { ...claimedOwner, Authorization: "Bearer " + key })).json())
      .toMatchObject({ authorizations: [] });
    expect((await browser(auth + "/" + row.id, "GET", claimedOwner)).status).toBe(404);

    const chat = await activate(fixture, PRIVATE);
    expect(await (await browser("workflows")).json()).toMatchObject({ items: [] });

    await db.setConnectorAdmins(TENANT, [webEntry]);
    const visible = await browser(auth);
    expect(visible.status).toBe(200);
    let grants = await visible.json<{ authorizations: Row[]; nextPage:number|null }>();
    while (!grants.authorizations.some(item => item.id === row.id) && grants.nextPage !== null) {
      const page = await browser(auth + "?page=" + grants.nextPage);
      expect(page.status).toBe(200);
      grants = await page.json<typeof grants>();
    }
    expect(grants.authorizations).toContainEqual(expect.objectContaining({ id: row.id }));
    const detail = await browser(auth + "/" + row.id);
    expect(detail.status).toBe(200);
    const grant = await detail.json<Row>();
    expect(grant.authorization).toMatchObject({ member: entry(member), providerLogin: loginOf(member.account) });
    expect(grant.authorization).not.toHaveProperty("version");
    const revokeHeaders = { "If-Match": '"' + row.authorization.version + '"', "Idempotency-Key": "web-revoke" };
    expect((await browser(auth + "/" + row.id, "DELETE", revokeHeaders, false)).status).toBe(403);
    expect((await browser(auth + "/" + row.id, "DELETE", { ...revokeHeaders, ...claimedOwner })).status).toBe(404);
    expect((await authRows(key, member))[0].id).toBe(row.id);
    const items = await listWorkflows(browser);
    const workflow = items.find(item => item.scope.id === fixture.group && item.name === name);
    expect(workflow).toBeDefined();
    const flow = "workflows/" + workflow!.id;
    await receiveSummary(chat, summary, async () => {
      await review(201);
      await review(202, PRIVATE, 8);
    });
    const active = await browser(flow);
    expect(active.status).toBe(200);
    const runningWorkflow = await active.json<WorkflowDetail>();
    expect(runningWorkflow).toMatchObject({ status: "active", recentTurns: [expect.anything()] });
    const turn = runningWorkflow.recentTurns[0];
    if (env.RUN_OUTCOMES === "record") {
      expect(turn.run).toMatchObject({ turn_id: expect.any(String), scope: expect.any(String) });
      const ref = turn.run!;
      const panel = await browser("runs/" + ref.turn_id + "?" + new URLSearchParams({ scope: ref.scope }));
      expect(panel.status).toBe(200);
      expect(await panel.json()).toMatchObject({ turn_id: ref.turn_id });
      // Let the dispatcher read back the accepted outbox receipt on its scheduled retry.
      expect(await rowsOf(chat.stub, "SELECT a.turn FROM workflow_batches b JOIN turn_origins a ON a.kind='outbox' AND a.source=b.delivery WHERE b.tenant=?", TENANT)).toEqual([{turn:ref.turn_id}]);
      const [batch] = await recordedTurns(chat);
      vi.setSystemTime(batch.due);
      await rest(chat.stub);
      const ownerPanel = await agentRequest(key,member,"runs/" + ref.turn_id + "?" + new URLSearchParams({scope:ref.scope}));
      expect(ownerPanel.status).toBe(200);
      expect(await ownerPanel.json()).toMatchObject({
        outcome:"delivered",can:{stop:false},
        deliveries:expect.arrayContaining([expect.objectContaining({receipt:expect.objectContaining({state:"accepted"})})]),
      });
    } else expect(turn).not.toHaveProperty("run");
    // The chat-side owner revokes. The unlinked web account can only observe its effect.
    expect((await revoke(key, member, row.id, row.authorization.version!, "member-revoke")).status).toBe(200);
    const beforeReview = modelCalls.length;
    await review(203);
    await rest(chat.stub);
    expect(modelCalls).toHaveLength(beforeReview);
    const current = await browser(flow);
    expect(current.status).toBe(200);
    expect(await current.json()).toMatchObject({ status: "paused", pauseReason: { code: "grant_revoked" } });
    const stop = { "If-Match": current.headers.get("ETag")!, "Idempotency-Key": "web-stop" };
    expect((await browser(flow + "/stop", "POST", { ...stop, Origin: "https://other.test" })).status).toBe(403);
    const stopped = await browser(flow + "/stop", "POST", stop);
    expect(stopped.status).toBe(200);
    expect(await stopped.json()).toMatchObject({ id: workflow!.id, status: "stopped" });
    const afterStop = modelCalls.length;
    await review(204);
    await rest(chat.stub);
    expect(modelCalls).toHaveLength(afterStop);
    expect(chat.heard().filter(text => text === summary)).toHaveLength(1);
    await db.setConnectorAdmins(TENANT, []);
    expect((await browser(flow)).status).toBe(404);
    expect((await browser(flow + "/stop", "POST", stop)).status).toBe(404);
  }, 15_000);

  async function signedInBrowser() {
    const db = registry(env as unknown as Env);
    const sub = crypto.randomUUID(),
      email = sub + "@gmail.com";
    const ownerEmail = "reader-fixture-owner@gmail.com";
    const initial = await db.inviteWebOwner(TENANT, ownerEmail);
    if (initial) {
      const owner = await db.openWebSession({
        sub: "reader-fixture-owner",
        email: ownerEmail,
        nonce: crypto.randomUUID(),
        expires: Date.now() + 60_000,
      });
      if (!owner || !("token" in owner)) throw new Error("expected fixture owner");
      expect(await db.acceptWebOwner(owner.token, initial)).toBe(TENANT);
    }
    const invitation = await db.adminWebMembers(TENANT, {
      action: "invite",
      role: "member",
      email,
    });
    expect(invitation).not.toHaveProperty("error");
    const session = await db.openWebSession({
      sub,
      email,
      nonce: crypto.randomUUID(),
      expires: Date.now() + 60_000,
    });
    if (!session || !("token" in session)) throw new Error("expected an invited member");
    const account = (await db.webViewer(session.token))!;
    const web = { issuer: "web", realm: TENANT, subject: account.person };
    const browser = (
      path: string,
      method = "GET",
      headers: Record<string, string> = {},
      body?: object,
    ) =>
      exports.default.fetch(
        new Request(env.PUBLIC_ORIGIN + "/v1/web/agents/" + TENANT + "/" + path, {
          method,
          headers: {
            Cookie: "__Host-aoa-session=" + session.token,
            Origin: env.PUBLIC_ORIGIN!,
            "X-AOA-Web": "1",
            "Content-Type": "application/json",
            ...headers,
          },
          body: body && JSON.stringify(body),
        }),
      );
    return { web, browser, cookie: "__Host-aoa-session=" + session.token };
  }

  async function connectSetter(
    member: Member,
    browser: Awaited<ReturnType<typeof signedInBrowser>>["browser"],
  ) {
    const issued = await browser("identity/code", "POST", {}, {});
    expect(issued.status).toBe(201);
    const { code, attempt } = await issued.json<{ code: string; attempt: string }>();
    const dm = member.at();
    await dm.saysViaFeishu("/link " + code);
    await runDurableObjectAlarm(registry(env as unknown as Env));
    await dm.saysViaFeishu("确认关联");
    expect((await browser("identity/confirm", "POST", {}, { attempt })).status).toBe(200);
  }

  // The group signs its request, the browser signs in independently, and the GitHub fixture answers actual reads.
  async function timerScenario(repository: string) {
    const f = await authorizeMember();
    const { browser } = await signedInBrowser();
    const group = f.group + "_timer";
    const chat = f.member.at(group);
    const title = "检查未关闭的 issue " + f.member.account;
    model.replies(
      [call("set_timer", { delay_seconds: 60, repeat_every_seconds: 600, note: title, reads: [repository] })],
      [say("")],
    );
    const sourceMessage = await chat.saysViaFeishu("每十分钟查看 " + repository + " 的 issue，在这里汇报。");
    const timers = async () => (await listTimers(browser)).filter((row) => row.name === title);
    expect(await timers()).toEqual([]);
    expect((await browser("connectors/github/authorizations/" + f.row.id)).status).toBe(404);
    await connectSetter(f.member, browser);
    const rows = await timers();
    expect(rows).toHaveLength(1);
    const [timer] = rows;
    expect(timer).toMatchObject({ kind: "timer", isSetter: false, read: { state: "normal", totalCount: 1 } });
    const path = "workflows/" + timer.detailRef;
    const detail = async () => {
      const response = await browser(path);
      expect(response.status).toBe(200);
      return response.json<TimerDetail>();
    };
    async function fireNext() {
      const current = await detail();
      const text = "已在仓库里查到第七项。";
      reported(repository, 7, "本轮试用的第七项");
      const reads: string[] = [];
      const prior = world.readHook;
      world.readHook = (p) => {
        reads.push(p);
        return prior?.(p);
      };
      const at = chat.heard().length;
      try {
        model.replies([call("github_read", { repo: repository, what: "issue", number: 7 })], ...done(text));
        vi.setSystemTime(current.schedule.nextDueAt! + 1);
        await rest(chat.stub);
        expect(reads).toContain("/repos/" + repository + "/issues/7");
        expect(toolOutputs(modelCalls.at(-2))[0]).toMatchObject({ title: "本轮试用的第七项" });
        expect(chat.heard().slice(at)).toContain(text);
      } finally {
        world.readHook = prior;
      }
    }
    return { f, browser, chat, group, sourceMessage, timer, path, detail, fireNext, timers };
  }

  it.runIf(env.RUN_OUTCOMES === "record")("offers an origin prompt when the setter’s repository changes from personal to public", async () => {
    const s = await timerScenario(PRIVATE);
    const repo = world.repos.get(PRIVATE)!;
    repo.private = false;
    repo.visibility = "public";
    const prior = world.readHook;
    world.readHook = path => path === "/repos/"+PRIVATE
      ? Response.json({id:repo.id, full_name:PRIVATE, private:false, visibility:"public"}) : prior?.(path);
    await runInDurableObject(s.chat.stub, (_i, state) => {
      pause(new BrainStore(state), s.timer.id, PRIVATE, "would be read another way");
    });
    const response = await agentRequest(s.f.key, s.f.member, s.path);
    expect(response.status).toBe(200);
    const detail = await response.json<TimerDetail>();
    expect(detail.read.repositories).toMatchObject([{repo:PRIVATE, can:{resume:false}, resume:null, next:"request_prompt"}]);
    expect((await s.detail()).read.state).toBe("all_paused");
  }, 15000);

  it.runIf(env.RUN_OUTCOMES === "record")(
    "2.5 shows the legacy pause to a linked viewer and reads at the next firing after the original setter confirms",
    async () => {
      const s = await timerScenario(PUBLIC);
      vi.useFakeTimers({ toFake: ["Date"] });
      const pausedAt = Date.now();
      vi.setSystemTime(pausedAt + 1000);
      // Reconstruct just the persisted pre-upgrade shape and its recorded pause time.
      await runInDurableObject(s.chat.stub, (_i, state) => {
        const store = new BrainStore(state);
        store.sql.exec(
          "UPDATE timers SET delegation=json_set(json_remove(delegation,'$.grants'),'$.repos',json_array(?)) WHERE id=?",
          PUBLIC,
          s.timer.id,
        );
        store.setMeta(
          "reminder_pause:" + s.timer.id + ":" + PUBLIC,
          JSON.stringify({ why: "set before its items were kept", source: "repository", at: pausedAt }),
        );
      });
      expect(await s.timers()).toMatchObject([{ read: { state: "all_paused", firstPausedAt: pausedAt } }]);
      const d = await s.detail();
      expect(d.read).toMatchObject({
        firstPausedAt: pausedAt,
        repositories: [
          {
            repo: PUBLIC,
            reason: "legacy_basis_missing",
            notice: "none",
            can: { resume: false },
            next: "request_prompt",
            itemRef: expect.any(String),
            resume: null,
          },
        ],
      });
      const original = (path: string, init?: RequestInit) =>
        agentRequest(s.f.key, s.f.member, path, "member", init);
      const nativeResponse = await original(s.path);
      expect(nativeResponse.status).toBe(200);
      const native = await nativeResponse.json<TimerDetail>();
      expect(native).toMatchObject({
        isSetter: true,
        read: { state: "all_paused", repositories: [{
          repo: PUBLIC, can: { resume: false }, next: "request_prompt", resume: null,
        }] },
      });
      const itemRef = native.read.repositories[0].itemRef!;
      const { browser: peer } = await signedInBrowser();
      await connectSetter(s.f.other, peer);
      const peerResponse = await peer(s.path);
      expect(peerResponse.status).toBe(200);
      expect(await peerResponse.json()).toMatchObject({
        isSetter: false,
        read: { repositories: [{ repo: PUBLIC, resume: null }] },
      });
      const resumePath = s.path + "/timer-reads/" + itemRef + "/resume";
      const refused = await original(resumePath, {
        method: "POST", headers: { "Content-Type": "application/json", "If-Match": '"' + native.etag + '"', "Idempotency-Key": "native-legacy-resume" },
        body: "{}",
      });
      expect(refused.status).toBe(403);
      expect((await s.detail()).read.state).toBe("all_paused");
      expect(
        (
          await peer(
            resumePath,
            "POST",
            { "If-Match": peerResponse.headers.get("ETag")!, "Idempotency-Key": "peer-resume" },
            {},
          )
        ).status,
      ).toBe(403);
      const linkedResult = await s.browser(
        resumePath,
        "POST",
        { "If-Match": '"' + d.etag + '"', "Idempotency-Key": "linked-setter-resume" },
        {},
      );
      expect(linkedResult.status).toBe(403);
      expect((await s.detail()).read.state).toBe("all_paused");
      const before = world.sent.length;
      const item = d.read.repositories[0];
      const prompt = await s.browser(
        s.path + "/timer-reads/" + item.itemRef + "/request-prompt",
        "POST",
        { "If-Match": '"' + d.etag + '"', "Idempotency-Key": "ask-original-setter" },
        {},
      );
      expect(prompt.status).toBe(202);
      expect(await prompt.json()).toEqual({ state: "queued" });
      await rest(s.chat.stub);
      const notices = world.sent.slice(before);
      expect(notices).toHaveLength(1);
      expect([s.group, "reply:" + s.sourceMessage]).toContain(notices[0].to);
      expect(notices[0].content.text).toContain(PUBLIC);
      expect(notices[0].content.text).toMatch(/公开访问|public access/);
      expect((await s.detail()).read).toMatchObject({
        state: "all_paused",
        repositories: [{ next: "reply_to_prompt", resume: null }],
      });
      const noticeId = sentMessageId(before);
      model.replies([call("confirm_reminder", { notice: null })], [say("")]);
      await s.f.other.at(s.group).saysViaFeishu("确认恢复读取。", noticeId);
      expect((await s.detail()).read.state).toBe("all_paused");
      model.replies([call("confirm_reminder", { notice: null })], [say("")]);
      await s.chat.saysViaFeishu("确认，按这条消息恢复读取。", noticeId);
      expect((await s.detail()).read).toMatchObject({
        state: "normal",
        repositories: [{ repo: PUBLIC, state: "normal", resume: null }],
      });
      await s.fireNext();
    },
    15000,
  );

  it.runIf(env.RUN_OUTCOMES === "record")(
    "2.6 revokes the linked setter's own grant, counts each pause notice, and checks the next workflow and timer after reconnect",
    async () => {
      const s = await timerScenario(PRIVATE);
      const { member, other, row, group, key } = s.f;
      world.repos.get(PRIVATE)!.members.push(other.account);
      await grantFromChat(other);
      const workflowChat = await activate(s.f, PRIVATE);
      const flow = (await workflowListing(s.browser, "all")).items.find(
        (item) => item.name === name && item.scope?.id === group,
      )!;
      expect(flow.status).toBe("active");
      const workflow = async () => (await s.browser("workflows/" + flow.id)).json<WorkflowDetail>();
      const grant = "connectors/github/authorizations/" + row.id;
      const mine = await (await s.browser(grant)).json<Row>();
      expect(mine.authorization).toMatchObject({
        state: "active",
        providerLogin: loginOf(member.account),
        version: expect.any(String),
      });
      const count = world.sent.length;
      const remove = () =>
        s.browser(grant, "DELETE", {
          "If-Match": '"' + mine.authorization.version + '"',
          "Idempotency-Key": "trial-revoke",
        });
      const result = await remove();
      expect(result.status).toBe(200);
      expect(await result.json()).toMatchObject({
        state: "revoked",
        affects: { timers: [{ id: s.timer.id }], workflows: [{ id: flow.id }] },
      });
      expect((await remove()).status).toBe(200);
      await rest(workflowChat.stub);
      await rest(s.chat.stub);
      expect(await workflow()).toMatchObject({ status: "paused", pauseReason: { code: "grant_revoked" } });
      const revokedView = await s.detail();
      expect(revokedView).toMatchObject({
        status: "paused",
        read: { incomplete: true, totalCount: 0, repositories: [] },
      });
      const observer = await agentRequest(key, other, s.path);
      expect(observer.status).toBe(200);
      expect(await observer.json()).toMatchObject({
        status: "paused",
        read: { state: "all_paused", notice: "delivered", repositories: [{ repo: PRIVATE, reason: "authorization_lapsed" }] },
      });
      const notices = world.sent.slice(count);
      expect(notices.filter((m) => m.to === group).map((m) => m.content.text)).toEqual([
        expect.stringContaining("授权已撤销"),
      ]);
      expect(notices).toHaveLength(2);
      expect(notices.filter((m) => m.to === "reply:" + s.sourceMessage).map((m) => m.content.text)).toEqual([
        expect.stringMatching(/授权已经失效|authorisation.*lapsed/),
      ]);
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(Date.now() + 1);
      await grantFromChat(member);
      await rest(workflowChat.stub);
      expect(await workflow()).toMatchObject({ status: "active" });
      const summary = "授权恢复后收到一次新的评审。";
      model.replies([say(summary)]);
      await review(490);
      await rest(workflowChat.stub);
      vi.setSystemTime(Date.now() + flow.limits.windowMs + 1);
      await rest(workflowChat.stub);
      expect(workflowChat.heard().filter((text) => text === summary)).toHaveLength(1);
      await s.fireNext();
      expect((await s.detail()).read.state).toBe("normal");
    },
    15000,
  );

  async function linkedBrowser(member: Member) {
    const { web, browser } = await signedInBrowser();
    const chat = entry(member);
    let generation = 1,
      connected = false;
    // Only the Registry lookup is supplied by the fixture; the signed-in reader and
    // the three action owners resolve it independently through the production hook.
    const lookup = vi
      .spyOn(Registry.prototype, "lookupViewerLink")
      .mockImplementation(async (tenant, actor) =>
        tenant === TENANT && sameEntry(actor, web) && connected
          ? { entry: chat, generation }
          : null,
      );
    onTestFinished(() => lookup.mockRestore());
    function connect() {
      generation++;
      connected = true;
      return { entry: chat, generation };
    }
    function unlink() {
      generation++;
      connected = false;
    }
    return { web, chat, browser, connect, unlink, lookup };
  }

  it("links a web member in a signed Feishu DM, revokes and stops their group workflow, then refuses both actions after unlink", async () => {
    const fixture = await authorizeMember();
    const { member, row, group } = fixture;
    const chat = await activate(fixture, PRIVATE);
    const { browser, web } = await signedInBrowser();
    const grantList = "connectors/github/authorizations";
    const grantPath = grantList + "/" + row.id;
    const visibleGrantIds = async () => {
      const response = await browser(grantList);
      expect(response.status).toBe(200);
      const { authorizations } = await response.json<{ authorizations: Row[] }>();
      return authorizations.map(grant => grant.id);
    };
    expect(await visibleGrantIds()).not.toContain(row.id);

    const issued = await browser("identity/code", "POST", {}, {});
    expect(issued.status).toBe(201);
    const { code, attempt } = await issued.json<{ code: string; attempt: string }>();
    const dm = member.at();
    await dm.saysViaFeishu("/link " + code);
    await runDurableObjectAlarm(registry(env as unknown as Env));
    await dm.saysViaFeishu("确认关联");
    const challenge = await browser("identity/challenge?attempt=" + encodeURIComponent(attempt));
    expect(challenge.status).toBe(200);
    expect(await challenge.json()).toMatchObject({ state: "awaiting_browser", display_name: "Test colleague" });
    expect(await visibleGrantIds()).not.toContain(row.id);
    const confirmed = await browser("identity/confirm", "POST", {}, { attempt });
    expect(confirmed.status).toBe(200);
    const identity = await browser("identity");
    expect(await identity.json()).toMatchObject({ link: { state: "linked" }, linked_entry_kinds: ["feishu"] });

    expect(await visibleGrantIds()).toContain(row.id);
    const workflows = await listWorkflows(browser);
    const workflow = workflows.find(item => item.scope.id === group && item.name === name)!;
    expect(workflow).toMatchObject({ status: "active" });
    const workflowPath = "workflows/" + workflow.id;
    const visibleGrant = await browser(grantPath);
    expect(visibleGrant.status).toBe(200);
    const { authorization } = await visibleGrant.json<Row>();
    const remove = () => browser(grantPath, "DELETE", {
      "If-Match": '"' + authorization.version + '"',
      "Idempotency-Key": "dogfood-revoke",
    });
    const sentBefore = world.sent.length;
    expect((await remove()).status).toBe(200);
    await rest(chat.stub);
    const paused = await browser(workflowPath);
    expect(paused.status).toBe(200);
    expect(await paused.json()).toMatchObject({ status: "paused", pauseReason: { code: "grant_revoked" } });
    const notices = world.sent.slice(sentBefore).filter(message =>
      message.type === "text" && String(message.content.text).includes("授权已撤销"),
    );
    expect(notices.map(message => message.to)).toEqual([group]);
    expect(notices[0].content.text).toContain(name);

    const stop = () => browser(workflowPath + "/stop", "POST", {
      "If-Match": paused.headers.get("etag")!,
      "Idempotency-Key": "dogfood-stop",
    });
    const stopped = await stop();
    expect(stopped.status).toBe(200);
    expect(await stopped.json()).toMatchObject({ id: workflow.id, status: "stopped" });
    const receipts = await rowsOf(chat.stub, "SELECT value FROM team_workflows WHERE kind='console-stop'");
    expect(receipts.map(receipt => JSON.parse(receipt.value).attribution)).toEqual([
      { actor: web, on_behalf_of: entry(member) },
    ]);

    // Replay the same two requests on each side of unlink, including the original ETags and keys.
    expect((await remove()).status).toBe(200);
    expect((await stop()).status).toBe(200);
    const unlinked = await browser("identity/unlink", "POST", { "If-Match": identity.headers.get("etag")! }, {});
    expect(unlinked.status).toBe(200);
    expect(await (await browser("identity")).json()).toMatchObject({ link: { state: "none" } });
    expect((await browser(workflowPath)).status).toBe(404);
    expect((await listWorkflows(browser)).map(item => item.id)).not.toContain(workflow.id);
    expect((await remove()).status).toBe(404);
    expect((await stop()).status).toBe(404);
  }, 15_000);

  it("suspends all borrowed reads and stop/revoke controls while leaving the native workflow running", async()=>{
    const fixture=await authorizeMember();
    const chat=await activate(fixture,PRIVATE), {member,group,row}=fixture;
    const {browser,cookie,web}=await signedInBrowser();
    const withdraw=await oauthFixture(TENANT,cookie,{app:member.who.chat_app_id,org:member.who.tenant_key,subject:member.openId});
    const db=registry(env as unknown as Env);
    await db.setConnectorAdmins(TENANT,[entry(member)]);
    const grant="connectors/github/authorizations/"+row.id;
    const workflow=(await listWorkflows(browser)).find(x=>x.scope.id===group && x.name===name)!;
    const flow="workflows/"+workflow.id, scope=TENANT+":chat:"+group;
    const turn=await runInDurableObject(env.BRAIN.getByName(scope),(_,state)=>
      new TurnRuns(state.storage.sql).admit("fixture",crypto.randomUUID(),{kind:"chat",entry:entry(member)},Date.now(),"deciding"));
    const run="runs/"+turn, query="?"+new URLSearchParams({scope});
    const auth=await browser(grant), detail=await browser(flow), timeline=await browser(run+query);
    expect([auth.status,detail.status,(await browser("identity/admin")).status]).toEqual([200,200,200]);
    const recording = env.RUN_OUTCOMES === "record";
    expect(timeline.status).toBe(recording ? 200 : 404);
    const version=(await auth.json<any>()).authorization.version;
    const revision=recording ? (await timeline.json<RunPanel>()).revision : undefined;
    expect(await db.lookupViewerLink(TENANT,web)).not.toBeNull();
    await withdraw();
    expect(await db.lookupViewerLink(TENANT,web)).toBeNull();
    for(const path of [grant,flow,run+query,"identity/admin"]) expect((await browser(path)).status).toBe(404);
    expect((await listWorkflows(browser)).map(x=>x.id)).not.toContain(workflow.id);
    expect((await browser(grant,"DELETE",{"If-Match":'"'+version+'"',"Idempotency-Key":"suspended-grant"})).status).toBe(404);
    expect((await browser(flow+"/stop","POST",{"If-Match":detail.headers.get("etag")!,"Idempotency-Key":"suspended-workflow"})).status).toBe(404);
    if (recording) expect((await browser(run+"/stop"+query,"POST",{},{expected_revision:revision})).status).toBe(404);
    const native=await visibleWorkflow(fixture);
    expect(native).toMatchObject({id:workflow.id,status:"active"});
    expect(await rowsOf(chat.stub,"SELECT value FROM team_workflows WHERE kind='console-stop'")).toEqual([]);
  },15_000);

  it("reads and revokes only the linked member's authorization and refuses the click after unlink", async () => {
    const { member, other, row, key } = await authorizeMember();
    const { web, browser, connect, unlink, lookup } = await linkedBrowser(member);
    const root = "connectors/github/authorizations",
      path = root + "/" + row.id;
    const remove = () =>
      browser(path, "DELETE", {
        "If-Match": '"' + row.authorization.version + '"',
        "Idempotency-Key": "linked-revoke",
      });
    expect((await browser(path)).status).toBe(404);
    connect();
    expect(
      (await browser("connectors/github/readiness?repository=" + encodeURIComponent(PRIVATE)))
        .status,
    ).toBe(404);
    expect(
      (await (await browser(root)).json<{ authorizations: Row[] }>()).authorizations.map(
        (r) => r.id,
      ),
    ).toEqual([row.id]);
    expect((await (await browser(path)).json<Row>()).authorization.version).toBe(
      row.authorization.version,
    );
    await grantFromChat(other);
    const [otherRow] = await authRows(key, other);
    expect((await browser(root + "/" + otherRow.id)).status).toBe(404);
    expect(
      (
        await browser(root + "/" + otherRow.id, "DELETE", {
          "If-Match": '"' + otherRow.authorization.version + '"',
          "Idempotency-Key": "other-grant",
        })
      ).status,
    ).toBe(404);
    unlink();
    expect((await remove()).status).toBe(404);
    const current = connect();
    lookup
      .mockResolvedValueOnce(current)
      .mockRejectedValueOnce(new LinkLookupUnavailable("permission"));
    expect((await remove()).status).toBe(503);
    expect(await authRows(key, member)).toHaveLength(1);
    lookup.mockResolvedValueOnce({ entry: entry(member), generation: 1 }); // stale action snapshot
    expect((await remove()).status).toBe(404);
    expect((await remove()).status).toBe(200);
    const receipt = await runInDurableObject(await member.grant(), (_, state) =>
      state.storage.get<{ attribution: unknown }>("console-revoke:linked-revoke"),
    );
    expect(receipt?.attribution).toEqual({ actor: web, on_behalf_of: entry(member) });
    expect(await authRows(key, member)).toEqual([]);
    expect(await authRows(key, other)).toHaveLength(1);
  }, 15_000);

  it("shows only current group dependencies in the linked grant preview and revoke receipt", async () => {
    const fixture = await authorizeMember();
    const { member, key, row, group } = fixture;
    const direct = await activate(fixture, PRIVATE, false, "");
    await activate(fixture, PRIVATE);
    const groupFlow = await visibleWorkflow(fixture);
    const path = "connectors/github/authorizations/" + row.id;
    const chatPreview = await agentRequest(key, member, path);
    expect(
      (await chatPreview.json<{ affects: { workflows: unknown[] } }>()).affects.workflows,
    ).toHaveLength(2);
    const { browser, connect, lookup } = await linkedBrowser(member);
    connect();
    lookup.mockClear();
    expect((await browser("workflows")).status).toBe(200);
    expect(lookup).toHaveBeenCalledTimes(1);
    lookup.mockRejectedValueOnce(new LinkLookupUnavailable("permission"));
    expect((await browser(path)).status).toBe(503);
    world.membersDown = true;
    const partial = await browser(path);
    expect(partial.status).toBe(200);
    expect(await partial.json()).toMatchObject({
      affects: { timers: [], workflows: [], hasHiddenDependents: true },
    });
    world.membersDown = false;
    const operator = await exports.default.fetch(
      new Request("https://console.test/v1/agents/" + TENANT + "/" + path, {
        headers: { authorization: "Bearer test-admin" },
      }),
    );
    expect(await operator.json()).toMatchObject({
      affects: { timers: [], workflows: [], hasHiddenDependents: true },
    });
    const affected = async (response: Response) => {
      expect(response.status).toBe(200);
      const { affects } = await response.json<{
        affects: { workflows: { id: string }[]; hasHiddenDependents?: true };
      }>();
      expect(affects.hasHiddenDependents).toBe(true);
      return affects.workflows.map((w) => w.id);
    };
    expect(await affected(await browser(path))).toEqual([groupFlow.id]);
    world.gone.add(group + ":" + member.openId);
    expect(await affected(await browser(path))).toEqual([]);
    world.gone.delete(group + ":" + member.openId);
    expect(
      await affected(
        await browser(path, "DELETE", {
          "If-Match": '"' + row.authorization.version + '"',
          "Idempotency-Key": "linked-affects",
        }),
      ),
    ).toEqual([groupFlow.id]);
    await rest(direct.stub);
    expect(await state(direct)).toMatchObject([{ state: "paused" }]);
  }, 15_000);

  it("keeps verified group results when another group's membership cannot be checked", async () => {
    const fixture = await authorizeMember();
    const missing = fixture.group + "_missing";
    await admin("POST", "tenants/" + TENANT + "/chat-repos", { chat: missing, repo: PRIVATE });
    await activate(fixture, PRIVATE);
    await activate(fixture, PRIVATE, false, missing);
    const { browser, connect } = await linkedBrowser(fixture.member);
    connect();
    const known = await workflowListing(browser);
    expect(known.incomplete).toBeUndefined();
    const good = known.items.find((item) => item.scope.id === fixture.group)!;
    const unavailable = known.items.find((item) => item.scope.id === missing)!;
    const path = "workflows/" + unavailable.id;
    const version = (await browser(path)).headers.get("etag")!;
    const grant = "connectors/github/authorizations/" + fixture.row.id;
    const visible = await (
      await browser(grant)
    ).json<{ affects: { hasHiddenDependents?: true } }>();
    expect(visible.affects.hasHiddenDependents).toBeUndefined();
    world.left.add(missing); // Feishu says the bot is no longer in this specific chat.
    const chatMember = await workflowListing(url => agentRequest(fixture.key,fixture.other,url));
    expect(chatMember).toMatchObject({incomplete:true,items:expect.arrayContaining([expect.objectContaining({id:good.id})])});
    expect((await agentRequest(fixture.key, fixture.other, path)).status).toBe(503);
    const body = await workflowListing(browser);
    expect(body.incomplete).toBe(true);
    expect(body.items.map((item) => item.id)).toContain(good.id);
    expect(JSON.stringify(body)).not.toContain(missing);
    expect((await browser(path)).status).toBe(503);
    expect(
      (
        await browser(path + "/stop", "POST", {
          "If-Match": version,
          "Idempotency-Key": "unknown-place",
        })
      ).status,
    ).toBe(503);
    for (const response of [
      await browser(grant),
      await browser(grant, "DELETE", {
        "If-Match": '"' + fixture.row.authorization.version + '"',
        "Idempotency-Key": "partial-preview",
      }),
    ]) {
      expect(response.status).toBe(200);
      const { affects } = await response.json<{ affects: unknown }>();
      expect(affects).toEqual({
        workflows: [{ id: good.id, name: good.name }],
        timers: [],
        hasHiddenDependents: true,
      });
    }
  }, 15_000);

  it("keeps other people's private places and runs out of native and inherited admin lists", async () => {
    const fixture = await authorizeMember();
    await activate(fixture, PRIVATE, false, "");
    const sourceRows = await listWorkflows((path) =>
      agentRequest(fixture.key, fixture.member, path),
    );
    const dm = sourceRows.find(
      (flow) => flow.scope.kind === "user" && flow.scope.id === fixture.member.openId,
    )!;
    expect(dm.id).toBeTruthy();
    const { web, browser, connect, unlink } = await linkedBrowser(fixture.other);
    const db = registry(env as unknown as Env);
    const resource = "workflows/" + dm.id;
    const direct = await agentRequest(fixture.key, fixture.member, resource);
    const ownerETag = direct.headers.get("etag")!;
    const expected: OperationalWorkflowDetail = {
      view: "operational",
      id: dm.id,
      status: "active",
      generation: dm.generation,
      can: { stop: true },
      etag: JSON.parse(ownerETag),
    };
    connect();
    expect((await browser(resource)).status).toBe(404);
    for (const native of [false, true]) {
      if (native) unlink();
      else connect();
      await db.setConnectorAdmins(TENANT, [native ? web : entry(fixture.other)]);
      const list = await listWorkflows((path) => browser(path));
      expect(list.some((flow) => flow.scope.kind === "user")).toBe(false);
      const detail = await browser(resource);
      expect(detail.status).toBe(200);
      expect(detail.headers.get("etag")).toBe(ownerETag);
      expect(await detail.json()).toEqual(expected);
      const preview = await browser("connectors/github/authorizations/" + fixture.row.id);
      expect(preview.status).toBe(200);
      const { affects } = await preview.json<{ affects: { workflows: { id: string }[] } }>();
      expect(affects.workflows.some((flow) => flow.id === dm.id)).toBe(false);
      expect(affects).toEqual({ workflows: [], timers: [], hasHiddenDependents: true });
      expect((await browser("places")).status).toBe(404);
      expect(
        (
          await browser(
            "runs?scope=" + encodeURIComponent(TENANT + ":user:" + fixture.member.openId),
          )
        ).status,
      ).toBe(404);
    }
    const stop = () =>
      browser(resource + "/stop", "POST", {
        "If-Match": ownerETag,
        "Idempotency-Key": "private-admin",
      });
    await db.setConnectorAdmins(TENANT, [entry(fixture.other)]);
    expect((await stop()).status).toBe(404);
    connect();
    expect((await stop()).status).toBe(200);
    const [receipt] = await rowsOf(
      env.BRAIN.getByName(TENANT + ":user:" + fixture.member.openId),
      "SELECT value FROM team_workflows WHERE kind='console-stop'",
    );
    expect(JSON.parse(receipt.value)).toMatchObject({
      asAdmin: true,
      attribution: { actor: web, on_behalf_of: entry(fixture.other) },
    });
    expect(await (await browser(resource)).json()).toMatchObject({
      view: "operational",
      status: "stopped",
      can: { stop: false },
    });
  }, 15_000);

  it("stops a linked setter's group workflow, rechecking membership and generation before the click", async () => {
    const fixture = await authorizeMember();
    const chat = await activate(fixture, PRIVATE);
    const flow = await visibleWorkflow(fixture),
      path = "workflows/" + flow.id;
    const { browser, connect, unlink, web, lookup } = await linkedBrowser(fixture.member);
    expect((await browser(path)).status).toBe(404);
    connect();
    expect((await listWorkflows((p) => browser(p))).some((item) => item.id === flow.id)).toBe(true);
    if (env.RUN_OUTCOMES === "record") {
      await receiveSummary(chat, summary, async () => {
        await review(38401);
      });
      const fresh = await (await browser(path)).json<WorkflowDetail>();
      const ref = fresh.recentTurns[0].run!;
      const runPath = "runs/" + ref.turn_id + "?" + new URLSearchParams({ scope: ref.scope });
      expect(await (await browser(runPath)).json()).toMatchObject({
        turn_id: ref.turn_id,
        origin: { kind: "workflow" },
      });
      unlink();
      expect((await browser(runPath)).status).toBe(404);
      connect();
    }
    const detail = await browser(path);
    expect(await detail.clone().json()).toMatchObject({ id: flow.id, can: { stop: true } });
    const stop = () =>
      browser(path + "/stop", "POST", {
        "If-Match": detail.headers.get("etag")!,
        "Idempotency-Key": "own-flow",
      });
    unlink();
    expect((await stop()).status).toBe(404);
    connect();
    const other = entry(fixture.other);
    lookup.mockResolvedValue({ entry: other, generation: 5 });
    expect(await (await browser(path)).json()).toMatchObject({ can: { stop: false } });
    expect((await stop()).status).toBe(403);
    lookup.mockResolvedValue({ entry: entry(fixture.member), generation: 7 });
    world.gone.add(fixture.group + ":" + fixture.member.openId);
    expect((await browser(path)).status).toBe(404);
    expect((await stop()).status).toBe(404);
    world.gone.delete(fixture.group + ":" + fixture.member.openId);
    lookup
      .mockResolvedValueOnce({ entry: entry(fixture.member), generation: 7 })
      .mockRejectedValueOnce(new LinkLookupUnavailable("temporary"));
    expect((await stop()).status).toBe(503);
    expect(await state(chat)).toMatchObject([{ state: "active" }]);
    lookup.mockResolvedValueOnce({ entry: entry(fixture.member), generation: 6 });
    expect((await stop()).status).toBe(404);
    expect((await stop()).status).toBe(200);
    const [receipt] = await rowsOf(
      chat.stub,
      "SELECT value FROM team_workflows WHERE kind='console-stop'",
    );
    expect(JSON.parse(receipt.value).attribution).toEqual({
      actor: web,
      on_behalf_of: entry(fixture.member),
    });
    lookup.mockResolvedValue(null);
    expect((await stop()).status).toBe(404);
  }, 15_000);

  it.runIf(env.RUN_OUTCOMES === "record")(
    "reads source-visible turns, stops one's own, and drops linked admin standing on unlink",
    async () => {
      const { member, other, group } = await authorizeMember();
      const { browser, connect, unlink, web, lookup } = await linkedBrowser(member);
      const db = registry(env as unknown as Env);
      const scope = TENANT + ":chat:" + group,
        dm = TENANT + ":user:" + member.openId;
      async function origin(scope: string, person: Member) {
        return runInDurableObject(env.BRAIN.getByName(scope), (_, state) =>
          new TurnRuns(state.storage.sql).admit(
            "fixture",
            crypto.randomUUID(),
            { kind: "chat", entry: entry(person) },
            Date.now(),
            "deciding",
          ),
        );
      }
      const own = await origin(scope, member),
        another = await origin(scope, other),
        personal = await origin(dm, member);
      const uri = (id: string, target = scope, stop = false) =>
        "runs/" + id + (stop ? "/stop" : "") + "?" + new URLSearchParams({ scope: target });
      const stop = (id: string) =>
        browser(uri(id, scope, true), "POST", {}, { expected_revision: 1 });
      const nativePlace = TENANT + ":user:" + web.subject;
      const nativeTurn = await runInDurableObject(env.BRAIN.getByName(nativePlace), (_, state) =>
        new TurnRuns(state.storage.sql).admit(
          "fixture",
          crypto.randomUUID(),
          { kind: "chat", entry: web },
          Date.now(),
          "deciding",
        ),
      );
      const nativeURL = uri(nativeTurn, nativePlace);
      const ownView = await (await browser(nativeURL)).json<RunPanel>();
      expect(ownView).toMatchObject({ requested_by: { ref: "self" }, can: { stop: true } });
      expect((await browser(uri(own))).status).toBe(404);
      connect();
      expect(await (await browser(nativeURL)).json()).toEqual(ownView);
      expect((await browser(uri(own, "other-tenant:chat:" + group))).status).toBe(404);
      const firstPage = await browser(uri(own));
      expect(await firstPage.json()).toMatchObject({
        requested_by: { ref: "self" },
        can: { stop: true },
      });
      const cached = { "If-None-Match": firstPage.headers.get("etag")! };
      expect((await browser(uri(own), "GET", cached)).status).toBe(304);
      expect(await (await browser(uri(another))).json()).toMatchObject({
        title: null,
        requested_by: null,
        can: { stop: false },
      });
      expect((await stop(another)).status).toBe(404);
      expect((await browser(uri(personal, dm))).status).toBe(404);
      const dmStop = (id: string, target: string) =>
        browser(uri(id, target, true), "POST", {}, { expected_revision: 1 });
      expect((await dmStop(personal, dm)).status).toBe(404);
      unlink();
      expect((await browser(uri(own), "GET", cached)).status).toBe(404);
      expect((await stop(own)).status).toBe(404);
      const admitted = connect();
      lookup.mockResolvedValueOnce({ entry: entry(member), generation: 1 });
      expect((await stop(own)).status).toBe(404);
      lookup
        .mockResolvedValueOnce(admitted)
        .mockRejectedValueOnce(new LinkLookupUnavailable("temporary"));
      expect((await stop(own)).status).toBe(503);
      expect((await (await browser(uri(own))).json<RunPanel>()).revision).toBe(1);
      expect(
        await rowsOf(
          env.BRAIN.getByName(scope),
          "SELECT detail FROM audit WHERE action='turn.stopped'",
        ),
      ).toHaveLength(0);
      expect((await stop(own)).status).toBe(200);
      const [audit] = await rowsOf(
        env.BRAIN.getByName(scope),
        "SELECT detail FROM audit WHERE action='turn.stopped'",
      );
      expect(JSON.parse(audit.detail)).toMatchObject({ actor: web, on_behalf_of: entry(member) });
      world.left.add(group);
      expect((await browser(uri(another))).status).toBe(503);
      expect((await stop(another)).status).toBe(503);
      await db.setConnectorAdmins(TENANT, [entry(member)]);
      expect(await (await browser(uri(another))).json()).toMatchObject({
        can: { stop: true },
        title: null,
      });
      unlink();
      expect((await stop(another)).status).toBe(404);
      connect();
      expect((await stop(another)).status).toBe(200);
      world.left.delete(group);

      const otherDM = TENANT + ":user:" + other.openId;
      const privateOther = await origin(otherDM, other);
      for (const [id, target] of [
        [personal, dm],
        [privateOther, otherDM],
      ]) {
        await db.setConnectorAdmins(TENANT, [entry(member)]);
        connect();
        const inherited = await browser(uri(id, target));
        expect(inherited.status).toBe(200);
        const redacted = await inherited.json();
        expect(redacted).toMatchObject({ title: null, requested_by: null, can: { stop: true } });
        unlink();
        expect((await browser(uri(id, target))).status).toBe(404);
        expect((await dmStop(id, target)).status).toBe(404);
        await db.setConnectorAdmins(TENANT, [web]);
        const native = await browser(uri(id, target));
        expect(native.status).toBe(200);
        expect(await native.json()).toEqual(redacted);
      }
      await db.setConnectorAdmins(TENANT, [entry(member)]);
      connect();
      await db.setConnectorAdmins(TENANT, []);
      expect((await browser(uri(privateOther, otherDM))).status).toBe(404);
      expect((await dmStop(privateOther, otherDM)).status).toBe(404);
      expect(await (await browser(uri(another))).json()).toMatchObject({ can: { stop: false } });
      await db.setConnectorAdmins(TENANT, [entry(member)]);
      expect((await dmStop(privateOther, otherDM)).status).toBe(200);
      const [adminStop] = await rowsOf(
        env.BRAIN.getByName(otherDM),
        "SELECT detail FROM audit WHERE action='turn.stopped'",
      );
      expect(JSON.parse(adminStop.detail)).toMatchObject({
        actor: web,
        on_behalf_of: entry(member),
      });
    },
    15_000,
  );

  it("keeps chat DM work, notes and approvals out of web Works before and after linking", async () => {
    const { member } = await authorizeMember();
    const { browser, connect } = await linkedBrowser(member);
    const id = crypto.randomUUID(),
      target = TENANT + ":user:" + member.openId;
    await runInDurableObject(env.BRAIN.getByName(target), (_, state) => {
      const address = JSON.stringify({ connector: "feishu", address: { open_id: member.openId } });
      const question = "ask:" + id + ":1";
      state.storage.sql.exec(
        "INSERT INTO tasks(id,op_id,worker,title,brief,session_key,requested_by,status,pending,created_at,updated_at) VALUES(?,?,'sandbox','Private work','Private details','dm',?,'needs_input',?,0,0)",
        id,
        id,
        member.openId,
        JSON.stringify({ ask: question }),
      );
      state.storage.sql.exec("INSERT INTO task_where(task_id,target) VALUES(?,?)", id, address);
      state.storage.sql.exec(
        "INSERT INTO outbox(idem,target,text,ask,status,private,next_at,created_at) VALUES(?,?,?,?,'sent',1,0,0)",
        question,
        address,
        "",
        JSON.stringify({ id: question, code: "AB12", detail: "Private approval" }),
      );
    });
    for (const linked of [false, true]) {
      if (linked) connect();
      expect((await (await browser("works")).json<{ works: unknown[] }>()).works).toEqual([]);
      expect((await browser("works/" + id)).status).toBe(404);
      expect(
        (
          await browser(
            "works/" + id + "/notes",
            "POST",
            {},
            { id: crypto.randomUUID(), text: "private note" },
          )
        ).status,
      ).toBe(404);
      expect(
        (
          await browser(
            "works/" + id + "/decision",
            "POST",
            {},
            { question: "ask:" + id + ":1", option: "allow" },
          )
        ).status,
      ).toBe(404);
    }
  }, 15_000);


});

it("GET /v1/web/agents/{agent}/identity reports unavailable, none, pending, then the confirmed display name", async () => {
  const off = await browser("identity-acceptance-off");
  const status = async (tenant: string, cookie: string) => {
    const response = await webRequest(identityPath(tenant), undefined, cookie);
    expect(response.status).toBe(200);
    return response.json();
  };
  expect(await status("identity-acceptance-off", off.cookie)).toEqual({
    linking: "unavailable", link: { state: "none" }, linked_entry_kinds: [],
  });
  const { web, dm, base, issue, tenant } = await setupLink("identity-acceptance");
  try {
    // This fixture links by code in a direct message; a provider sign-in could not finish here, and the report says so.
    expect(await status(tenant, web.cookie)).toEqual({
      linking: "available", oauth: "not_configured", link: { state: "none" }, linked_entry_kinds: [],
    });
    const code = await issue(web.cookie);
    expect(await status(tenant, web.cookie)).toEqual({
      linking: "available", oauth: "not_configured", link: { state: "pending", expires_at: code.expires_at }, linked_entry_kinds: [],
    });
    await dm("/link " + code.code);
    await runDurableObjectAlarm(registry(env as unknown as Env));
    await dm("确认");
    expect((await webRequest(base() + "/confirm", { attempt: code.attempt }, web.cookie)).status).toBe(200);
    expect(await status(tenant, web.cookie)).toEqual({
      linking: "available", link: { state: "linked", display_name: "Test colleague", linked_at:expect.any(Number) }, linked_entry_kinds: ["feishu"],
    });
  } finally {
    vi.unstubAllGlobals();
  }
});
