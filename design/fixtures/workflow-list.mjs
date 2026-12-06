// Synthetic responses for walking the built workflow list with a mix of visible timer and event records.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const day = new Date();
function at(days, hour, minute = 0) {
  const time = new Date(day);
  time.setDate(time.getDate() + days);
  time.setHours(hour, minute, 0, 0);
  return time.getTime();
}
const group = { id: "sample-group", name: "测试 aoa", channel: "feishu_group" };
const release = { ...group, id: "release-group", name: "发布协作" };
const ref = n => n.toString(16).padStart(64, "0");
function timer(n, name, place, hour, state, pausedCount, totalCount, attention, status = "active") {
  return {
    kind: "timer", id: String(n), detailRef: ref(n), name, status, place, isSetter: attention !== "other",
    setter: attention === "other" ? null : { name: "我" }, attention,
    lastRun: { run: null, outcome: "delivered", at: at(status === "stopped" ? -4 : 0, hour) },
    schedule: { nextDueAt: status === "active" ? at(1, hour) : null, repeatEverySeconds: 86400 },
    read: { state, firstPausedAt: pausedCount ? at(-2, hour) : null, pausedCount, totalCount, notice: pausedCount ? "delivered" : "none" },
  };
}
const timers = [
  timer(1, "每天 11 点检查 acme/click 所有未关闭的 Issue 和 PR", group, 11, "all_paused", 1, 1, "viewer"),
  timer(2, "汇总 acme/click 和 acme/docs 过去 24 小时新开的 PR", release, 10, "partly_paused", 1, 2, "other"),
  timer(3, "周报草稿", release, 18, "normal", 0, 0, null, "stopped"),
];
const event = {
  id: ref(4), name: "acme/click 的 CI 失败了，在群里说一声", playbook: "汇总失败检查", status: "active", generation: 1,
  scope: { kind: "chat", id: group.id, name: group.name }, createdBy: { memberId: "sample", name: "你" },
  limits: { dailyTokens: 8000, hopLimit: 3, windowMs: 60000 }, usageToday: { tokens: 240, turns: 1 },
  lastTurn: { at: at(0, 9, 12), outcome: "delivered", workId: null }, trigger: { kind: "event", events: ["check_run"] },
  runsAs: { kind: "installation" }, can: { stop: false },
};
const stoppedEvent = {
  ...event, id: ref(5), name: "有人请我评审 PR 时，先看一遍再提醒我", status: "stopped",
  stoppedAt: at(-4, 10), createdBy: { memberId: "lin", name: "小林" }, trigger: { kind: "event", events: ["pull_request"] },
};
const a = "/v1/web/agents/acme/";
const directory = p => ({ items: [group, release], ...p });
const samples = {
  "/v1/web/session": { email: "review@example.invalid", agents: [{ id: "acme", name: "安溥", role: "owner", chat_channels: [{ id: "feishu", display_name: "飞书" }] }] },
  [a + "places"]: directory(), [a + "messages"]: { messages: [], more: false },
  [a + "works"]: { works: [] }, [a + "works/badge"]: { count: 0 },
  [a + "workflows/" + stoppedEvent.id]: { ...stoppedEvent, recentTurns: [], etag: "sample-stop" },
  [a + "workflows/" + event.id]: { ...event, recentTurns: [], etag: "sample" },
};
for (const row of timers) {
  samples[a + "workflows/" + row.detailRef] = {
    ...row, etag: "demo", recentRuns: [row.lastRun], read: { ...row.read, repositories: [] },
  };
}
const dist = fileURLToPath(new URL("../../apps/console/dist/", import.meta.url));
const mime = { ".js": "text/javascript", ".css": "text/css", ".woff2": "font/woff2", ".html": "text/html", ".png": "image/png", ".svg": "image/svg+xml" };
const server = createServer(async (req, res) => {
  const { pathname, searchParams } = new URL(req.url, "http://localhost");
  if (pathname.startsWith("/v1/web/")) {
    let data = samples[pathname];
    if (pathname === a + "places" && searchParams.get("view") === "recent") {
      data = { channels: [{ channel: "feishu_group", items: [group, release], total: 2 }], notices: [] };
    }
    if (pathname === a + "workflows") {
      const cursor = searchParams.get("cursor");
      if (!cursor) data = { items: [event, stoppedEvent, ...timers.slice(0, 2)], nextCursor: "timer." + ref(2) };
      else if (cursor === "timer." + ref(2)) data = { items: timers.slice(2) };
      else if (cursor === "incomplete") data = { items: [], incomplete: true };
      else if (cursor === "empty") data = { items: [] };
      else if (cursor === "paged") data = { items: [event], nextCursor: "next" };
      else if (cursor === "next") data = { items: timers.slice(0, 2) };
    }
    res.writeHead(data ? 200 : 404, { "Content-Type": "application/json", "Cache-Control": "no-store" }).end(JSON.stringify(data ?? { error: "not_found" }));
    return;
  }
  const file = pathname.startsWith("/assets/") || pathname.startsWith("/licenses/") ? resolve(dist, "." + pathname) : resolve(dist, "index.html");
  if (!file.startsWith(resolve(dist) + sep)) { res.writeHead(404).end(); return; }
  try {
    const bytes = await readFile(file);
    res.writeHead(200, { "Content-Type": mime[extname(file)] ?? "application/octet-stream" }).end(bytes);
  } catch { res.writeHead(404).end(); }
});
server.listen(Number(process.env.PORT ?? 15611), "127.0.0.1");
