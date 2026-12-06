// Run after pnpm console:build to review timers without sending messages to an external account.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { resolve, join, extname } from "node:path";
import { fileURLToPath } from "node:url";
const dist = fileURLToPath(new URL("../../apps/console/dist/", import.meta.url));
const demo = (n) => n.repeat(64),
  group = { id: "test", name: "测试 aoa", channel: "feishu_group" },
  group2 = { id: "release", name: "发布协作", channel: "feishu_group" };
const start = Date.UTC(2026, 11, 6, 3),
  one = 86400000,
  turn = "e".repeat(32);
const consent = {
  state: "pending_confirmation",
  repo: "acme/click",
  reason: "awaiting_confirmation",
  firstPausedAt: start - 2 * one,
  notice: "delivered",
  can: { resume: false },
  next: "reply_to_prompt",
  promptExpiresAt: start + 5 * one,
  itemRef: demo("3"),
  resume: null,
};
const paused = {
  kind: "timer",
  id: "daily",
  detailRef: demo("a"),
  name: "每天 11 点检查 acme/click 所有未关闭的 Issue 和 PR",
  status: "active",
  attention: "viewer",
  isSetter: true,
  setter: { name: "你" },
  place: group,
  schedule: { nextDueAt: start + one, repeatEverySeconds: 86400 },
  read: {
    state: "all_paused",
    firstPausedAt: start - 2 * one,
    notice: "delivered",
    pausedCount: 1,
    totalCount: 1,
    repositories: [consent],
  },
  etag: demo("1"),
};
const partial = {
  ...paused,
  id: "daily-pr",
  detailRef: demo("b"),
  name: "汇总 acme/click 和 acme/docs 过去 24 小时新开的 PR",
  attention: "other",
  isSetter: false,
  setter: { name: "小林" },
  place: group2,
  schedule: { ...paused.schedule, nextDueAt: start + one - 3600000 },
  read: {
    ...paused.read,
    state: "partly_paused",
    firstPausedAt: start - one - 3600000,
    totalCount: 2,
    repositories: [
      {
        ...consent,
        state: "normal",
        reason: null,
        firstPausedAt: null,
        notice: "none",
        next: null,
        itemRef: undefined,
      },
      {
        ...consent,
        repo: "acme/docs",
        state: "paused",
        reason: "authorization_lapsed",
        firstPausedAt: start - one - 3600000,
        next: "wait_for_other",
        itemRef: undefined,
      },
    ],
  },
};
const normal = {
  ...paused,
  id: "weekly",
  detailRef: demo("c"),
  name: "周报草稿",
  attention: null,
  isSetter: true,
  setter: { name: "我" },
  place: { id: "web-room", name: "我的网页私聊", channel: "web" },
  schedule: { nextDueAt: start + 5 * one, repeatEverySeconds: 7 * 86400 },
  read: {
    state: "normal",
    totalCount: 0,
    pausedCount: 0,
    firstPausedAt: null,
    notice: "none",
    repositories: [],
  },
};
const event = {
  id: demo("d"),
  name: "acme/click 的 CI 失败了，在群里说一声",
  status: "active",
  playbook: "",
  generation: 1,
  scope: { name: group.name, id: group.id, kind: "chat" },
  createdBy: { memberId: "member", name: "你" },
  limits: { dailyTokens: 10000, hopLimit: 2, windowMs: 60000 },
  usageToday: { tokens: 100, turns: 1 },
  trigger: { kind: "event", events: ["check_run"] },
  runsAs: { kind: "installation" },
  can: { stop: false },
  lastTurn: { at: start - 6480000, outcome: "delivered", workId: null },
  recentTurns: [],
  etag: demo("1"),
};
const stopped = {
  ...event,
  id: demo("f"),
  name: "有人请我评审 PR 时，先看一遍再提醒我",
  status: "stopped",
  trigger: { kind: "event", events: ["pull_request"] },
};
for (const [i, t] of [paused, partial, normal].entries()) {
  t.recentRuns = (
    i === 0
      ? ["waiting_confirmation", "no_change", "waiting_confirmation", "delivered"]
      : i === 1
        ? ["partial", "partial", "delivered"]
        : []
  ).map((outcome, k) => ({
    at: start - i * 3600000 - k * one,
    run: k === 0 ? { turn_id: turn, scope: "web" } : null,
    outcome,
  }));
  t.lastRun = t.recentRuns[0] ?? null;
}
// Simulate a projection with missing repository facts and a page the service marks incomplete.
const incomplete = {
  ...partial,
  id: "limited",
  detailRef: demo("9"),
  name: "检查当前可见的仓库",
  read: { ...partial.read, incomplete: true },
};
const stoppedTimer = {
  ...normal,
  detailRef: demo("8"),
  id: "stopped-timer",
  name: "已停止的定时巡检",
  status: "stopped",
  schedule: { repeatEverySeconds: 86400, nextDueAt: null },
};
const flows = [paused, partial, event, normal, stopped];
let queued = false;
const panel = {
  scope: "web",
  turn_id: turn,
  started_at: start,
  ended_at: start + 7000,
  outcome: "waiting_confirmation",
  reason_code: "question_shown",
  title: "等待仓库读取确认",
  origin: { kind: "timer", label: "定时任务" },
  can: { stop: false },
  revision: 1,
  requested_by: null,
  subject: null,
  repository: null,
  wait: null,
  root_trace_id: null,
  not_reached: [],
  deliveries: [],
  steps: [],
};
const payload = (r, d, s = 200) =>
  r
    .writeHead(s, { "Content-Type": "application/json", "Cache-Control": "no-store" })
    .end(JSON.stringify(d));
createServer(async (q, r) => {
  let url = new URL(q.url, "http://localhost"),
    p = url.pathname;
  try {
    if (p === "/sample-reset" && q.method === "POST") {
      queued = false;
      return payload(r, {});
    }
    if (p === "/v1/web/session")
      return payload(r, {
        email: "review@example.invalid",
        agents: [
          {
            id: "acme",
            name: "安溥",
            role: "owner",
            chat_channels: [{ id: "feishu", display_name: "飞书" }],
          },
        ],
      });
    if (p.startsWith("/v1/web/agents/acme/")) {
      p = p.substring("/v1/web/agents/acme/".length);
      if (p === "workflows")
        return payload(r, {
          ...(url.searchParams.get("cursor") === "sample-incomplete" && { incomplete: true }),
          items: (url.searchParams.get("cursor") === "sample-incomplete"
            ? [incomplete, ...flows]
            : flows
          ).map(({ recentRuns, recentTurns, etag, ...t }) => {
            if (t.kind !== "timer") return t;
            const { repositories, ...read } = t.read;
            return { ...t, read };
          }),
        });
      if (p.startsWith("workflows/")) {
        let item = [incomplete, stoppedTimer, ...flows].find((t) => (t.detailRef ?? t.id) === p.split("/")[1]);
        if (!item) return payload(r, {}, 404);
        if (q.method === "POST") {
          if (
            item !== paused ||
            p !==
              "workflows/" +
                paused.detailRef +
                "/timer-reads/" +
                consent.itemRef +
                "/request-prompt"
          )
            return payload(r, {}, 403);
          if (q.headers["if-match"] !== '"' + paused.etag + '"' || !q.headers["idempotency-key"])
            return payload(r, {}, 412);
          queued = true;
          return payload(r, { state: "queued" }, 202);
        }
        if (queued && item === paused)
          return payload(r, {
            ...paused,
            etag: demo("2"),
            read: { ...paused.read, repositories: [{ ...consent, next: "wait_for_delivery" }] },
          });
        return payload(r, item);
      }
      if (p === "places") {
        return payload(r, { items: [group, group2], notices: [] });
      }
      if (p === "bindings") {
        let place = [group, group2].find((x) => x.id === url.searchParams.get("place"));
        return payload(r, { items: [], place });
      }
      if (p.endsWith("/messages")) return payload(r, { items: [] });
      if (p === "runs/" + turn) return payload(r, panel);
      if (p === "works/badge") return payload(r, { count: 0 });
      if (p === "works")
        return payload(r, url.searchParams.has("place") ? { items: [] } : { works: [] });
      if (p === "messages") return payload(r, { messages: [], more: false });
      return payload(r, {}, 404);
    }
    let f = p.startsWith("/assets/") ? resolve(dist, "." + p) : join(dist, "index.html");
    const bytes = await readFile(f);
    r.writeHead(200, {
      "Content-Type":
        {
          ".js": "text/javascript",
          ".css": "text/css",
          ".woff2": "font/woff2",
          ".html": "text/html",
          ".svg": "image/svg+xml",
        }[extname(f)] || "application/octet-stream",
    }).end(bytes);
  } catch {
    payload(r, {}, 404);
  }
}).listen(Number(process.env.PORT ?? 15612), "127.0.0.1");
