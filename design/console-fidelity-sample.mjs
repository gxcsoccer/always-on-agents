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
    if (url.searchParams.get("view") === "search") return { items: places.filter(p => p.channel === url.searchParams.get("channel")), canContinue: false };
    return { items: places, nextCursor: "sample-page-2", notices: ["large_groups_omitted"] };
  }
  if (path === "works/badge") return { count: 3 };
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
    return place ? { place, items: [] } : undefined;
  }
  if (path === "places/release/messages") return { items: [] };
  if (path === "works" && url.searchParams.has("place")) return { items: [] };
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
