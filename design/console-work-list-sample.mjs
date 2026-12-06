// Synthetic fixture for the real cross-place list and its scope-qualified run links.
const clock = new Date().setHours(12, 5, 0, 0);
const places = {
  group: { id: "test-room", channel: "feishu_group", name: "测试 aoa" },
  chat: { id: "web-room", channel: "web", name: "我的网页私聊" },
  repo: { id: "repo", channel: "github", name: "acme/click" },
};
const records = [
  ["把结果同步到发布协作群", "group", "execution_error", "finished"],
  ["跑一下 Click 的哨兵测试", "group", "delivery_unconfirmed", "finished"],
  ["检查 PR 的测试影响", "repo", "executing", "open"],
  ["核对构建记录", "chat", null, "open"],
  ["周报草稿", "repo", "incomplete", "finished"],
].map(([title, location, outcome, status], i) => {
  const place = places[location];
  const at = i === 4 ? clock - (18 * 60 + 5) * 60000 : clock - i * 25 * 60000;
  const id = i === 3 ? "00000000-0000-4000-8000-000000000009" : (i + 1).toString().repeat(32);
  return {
    id,
    place,
    source: i === 4 ? "timer" : place.channel,
    title,
    outcome,
    status,
    needsMe: false,
    startedAt: at,
    updatedAt: at,
    endedAt: status === "finished" ? at : null,
    run: outcome ? { scope: place.id, turn_id: (i + 1).toString().repeat(32) } : null,
  };
});
export function workListSample(url) {
  if (
    url.pathname.endsWith("/works") &&
    url.searchParams.get("view") === "all" &&
    !url.searchParams.has("place")
  ) {
    const status = url.searchParams.get("status");
    return {
      items: records.filter(
        (row) =>
          !status ||
          (status === "issues"
            ? row.outcome === "execution_error" ||
              row.outcome === "delivery_unconfirmed" ||
              row.outcome === "incomplete"
            : row.status === status),
      ),
    };
  }
  const work = records.find(
    (row) =>
      row.run &&
      url.pathname.endsWith("/runs/" + row.run.turn_id) &&
      url.searchParams.get("scope") === row.run.scope,
  );
  if (!work) return undefined;
  return {
    ...work.run,
    title: work.title,
    outcome: work.outcome,
    started_at: work.startedAt,
    ended_at: work.endedAt,
    decided_at: work.updatedAt,
    repository: null,
    root_trace_id: null,
    origin: { kind: "chat", label: work.place.name },
    requested_by: null,
    subject: null,
    wait: null,
    can: { stop: false },
    steps: [],
    deliveries: [],
    not_reached: [],
    revision: 1,
    reason_code: {
      execution_error: "runtime_failed",
      delivery_unconfirmed: "receipt_missing",
      executing: "task_accepted",
      incomplete: "step_limit",
    }[work.outcome],
  };
}
