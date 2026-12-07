// Same synthetic workspace for the board comparisons and the control regression checks.
const group = { id: "release", name: "发布协作", channel: "feishu_group" };
const privateChat = { id: "my-feishu", name: "我的飞书私聊", channel: "feishu_dm" };
const github = { id: "repo", name: "acme/click", channel: "github" };
const web = { id: "web-room", name: "我的网页私聊", channel: "web" };
const places = [privateChat, group, github, web,
  { id: "web-release", name: "发布交接", channel: "web" },
  { id: "web-regression", name: "回归讨论", channel: "web" },
];
const turn = "b".repeat(32);
const started = Date.UTC(2026, 11, 6, 2);
const timer = {
  kind: "timer", id: "sample", detailRef: "a".repeat(64), name: "每日检查", status: "active",
  isSetter: true, setter: { name: "我" }, place: group, attention: "viewer", lastRun: null,
  schedule: { nextDueAt: started, repeatEverySeconds: 86400 },
  read: { state: "all_paused", firstPausedAt: started, totalCount: 1, pausedCount: 1, notice: "delivered" },
};
const run = { scope: "web", turn_id: turn, started_at: started, ended_at: started + 7250, outcome: "delivered", reason_code: null };
// A stored timer instruction can also be its display title.
const longTitle = "每个工作日九点检查订单、支付和退款三条链路的回归结果，按仓库整理失败用例和对应的构建记录，把需要负责人跟进的事项汇总到发布协作群。遇到无法核实的结果时，保留原始日志和最近一次通过的记录，等发布负责人确认后再发送最终摘要。同时附上失败用例的负责人、复测时间以及最终处理结果。";
export const detailNames = {
  task: longTitle,
  group: "订单、支付与退款平台跨区域发布协作群｜" + "发布审批、客户端回归、支付验证与异常回执复核｜".repeat(4) + "发布负责人",
  repo: "release-infrastructure-and-integrations/" + "workflow-validation-".repeat(4) + "compatibility-matrix",
};
const groupTimer = {
  kind: "timer", id: "group-timer", detailRef: "d".repeat(64), name: longTitle, place: group,
  standing: "active", setter: null, lastRun: null,
  read: { state: "normal", incomplete: true, totalCount: 0, pausedCount: 0, firstPausedAt: null, notice: "none" },
};
const trace = "c".repeat(32);
const operations = [["inbound", "receive"], ["executor", "sandbox.start"], ["receipt", "send"]];
export function fidelitySample(url) {
  const path = url.pathname.replace("/v1/web/agents/acme/", "");
  if (path === "places") {
    if (url.searchParams.get("view") === "recent") return {
      channels: ["feishu_dm", "feishu_group", "github", "webhook", "web"].map(channel => ({
        channel, items: places.filter(p => p.channel === channel).slice(0, Number(url.searchParams.get("limit") || 2)), total: ["github", "feishu_group"].includes(channel) ? null : places.filter(p => p.channel === channel).length,
      })), notices: ["large_groups_omitted"],
    };
    if (url.searchParams.get("view") === "search") return { items: places.filter(p => (!url.searchParams.has("channel") || p.channel === url.searchParams.get("channel")) && p.name.includes(url.searchParams.get("q") || "")), canContinue: false, notices: ["large_groups_omitted"] };
    return { items: places, nextCursor: "sample-page-2", notices: ["large_groups_omitted"] };
  }
  if (path === "works/badge") return { count: 3 };
  if (path === "workflows/" + groupTimer.detailRef) return {
    ...groupTimer, status: "active", isSetter: true, attention: null,
    schedule: { nextDueAt: started, repeatEverySeconds: 86400 }, can: { stop: false },
    etag: "layout", recentRuns: [], read: { ...groupTimer.read, repositories: [] },
  };
  if (path === "bindings" && url.searchParams.get("place") === "header-group") return {
    place: { ...group, id: "header-group", groupMessages: true, name: detailNames.group }, items: [],
  };
  if (path === "places/header-group/messages") return { items: [] };
  if (path === "bindings" && url.searchParams.get("place") === "header-repo") return {
    place: { ...github, id: "header-repo", name: detailNames.repo }, items: [],
  };
  if (path === "workflows" && url.searchParams.get("cursor") === "layout") {
    const timer = {
      ...groupTimer, status: "active", isSetter: true,
      schedule: { nextDueAt: started, repeatEverySeconds: 86400 },
    };
    return { items: [
      timer,
      { ...timer, id: "stopped", detailRef: "e".repeat(64), status: "stopped" },
      { ...timer, id: "running", detailRef: "f".repeat(64), read: { ...timer.read, incomplete: false } },
    ] };
  }
  if (path === "workflows" && url.searchParams.get("place") === group.id && !url.searchParams.has("cursor")) {
    return {
      items: [{ kind: "workflow", id: "release-report", name: longTitle, status: "active",
        lastTurn: { at: started, outcome: "delivered" } }],
      nextCursor: "older",
    };
  }
  if (path === "workflows") {
    if (url.searchParams.has("place")) return { items: [] };
    return { items: [timer] };
  }
  if (path === "workflows/" + timer.detailRef) return {
    ...timer, can: { stop: false }, etag: "sample", recentRuns: [], instruction: "用 github_read 查看当天的发布结果。",
    read: { ...timer.read, repositories: [{ repo: "acme/click", state: "paused", reason: "awaiting_confirmation",
      firstPausedAt: started, notice: "delivered", can: { resume: false }, next: "wait_for_other", resume: null }] },
  };
  if (path === "bindings") {
    const place = places.find(p => p.id === url.searchParams.get("place"));
    if (place?.id === github.id) return {
      place, items: [{ ...groupTimer, id: "repo-timer", detailRef: "9".repeat(64), place }],
    };
    return place ? { place, items: place.id === group.id ? [groupTimer] : [] } : undefined;
  }
  if (path === "places/release/messages") return { items: [] };
  if (path === "works" && url.searchParams.has("place")) return {
    items: url.searchParams.get("place") === group.id ? [{
      id: "daily-report", title: longTitle, place: group, source: "timer", status: "finished",
      outcome: "delivery_unconfirmed", updatedAt: started, run: { scope: group.id, turn_id: turn },
    }] : [],
  };
  if (path === "connectors/github/authorizations") return {
    authorizations: [{ id: "sample-grant", authorization: { state: "active", providerLogin: "release-reviewer",
      kind: "personalOAuth", entryType: "feishu", linkedAt: started, lastUsedAt: started,
      member: { issuer: "feishu", realm: "sample", subject: "ou_fixture_member_466" },
    } }], can: { viewMembers: true }, nextPage: null,
  };
  if (path === "connectors/github/readiness") return { resource: null, actions: [] };
  if (path === "runs/" + turn) return {
    ...run, title: "核对回归结果", origin: {kind:"chat", label:"网页"}, root_trace_id: trace,
    subject: null, requested_by: {ref:"self",label:"你"}, repository:null, wait:null, not_reached:[],
    can:{stop:false}, revision:1, decided_at:started, deliveries:[], steps:operations.map(([stage,title],i)=>({
      stage,title,trace_id:trace,span_id:(i+1).toString().repeat(16),state:"done",
      duration_ms:125,detail_hidden:true,summary:null,evidence:[],started_at:started+i*1000,ended_at:started+i*1000+125,
    })),
  };
  return undefined;
}
