import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { WorkspaceChannels } from "../src/workspace";
import { dateTime } from "../src/run-status";
import { WorkReceipt, RunDetails } from "../src/RunDetails";

it("keeps unrecorded durations out of the panel and opens the scoped trace in place", async () => {
  const host = document.createElement("main");
  document.body.append(host);
  host.getBoundingClientRect = () => new DOMRect(0, 0, 1200, 800);
  const root = createRoot(host);
  const start = 1796505600000;
  const steps = [
    {title:"receive", duration_ms:0, detail_hidden:true, summary:"hidden", evidence:[]},
    {title:"在云端运行哨兵测试", duration_ms:2400, detail_hidden:false, summary:null, evidence:[]},
  ].map((s,i) => ({...s,stage:"executor", state:"done",started_at:start,ended_at:start+1000,trace_id:"trace",span_id:"s"+i}));
  const run = {turn_id:"turn",scope:"web"};
  const panel = {...run,outcome:"waiting_confirmation",reason_code:"question_shown",wait:{on:{label:"小林"}},requested_by:{label:"你",ref:"self"},
    origin:{kind:"chat"}, started_at:start,ended_at:null,steps,not_reached:[],deliveries:[],can:{stop:false},root_trace_id:"trace"};
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);
  vi.stubGlobal("matchMedia",()=>({matches:true,addEventListener:vi.fn(),removeEventListener:vi.fn()}));
  vi.stubGlobal("fetch",async()=>Response.json(panel));
  try {
    await act(async()=>root.render(<RunDetails agent="acme" target={run} works={[]} close={vi.fn()} openMerged={vi.fn()}
      openRepository={vi.fn()} onExpired={vi.fn()} onRead={vi.fn()} now={start+7000} />));
    expect(host.querySelector("h2")?.textContent).toBe("等小林确认");
    expect(host.querySelector("h2 .status-mark")).toBeNull();
    const rows = host.querySelector(".detail-records")!.textContent;
    expect(rows).toContain("你发起请求");
    expect(rows).not.toMatch(/\d+\/\d+/);
    expect(rows).toContain("在云端运行哨兵测试2 秒");
    expect(rows).not.toMatch(/0 秒|hidden|receive/);
    const address = location.href;
    await act(async () => host.querySelector<HTMLButtonElement>('footer.template-detail-footer button')!.click());
    expect(host.querySelector(".detail-technical")?.textContent).toContain("Trace ID · trace");
    expect(location.href).toBe(address);
  } finally {
    await act(async()=>root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it.each([
  ["chat", "delivered", "channel_accepted", null],
  ["workflow", "delivered", "channel_accepted", "工作流触发"],
  ["timer", "delivered", "channel_accepted", "定时任务触发"],
  ["event", "unknown", "missing_evidence", null],
  ["chat", "send_failed", "channel_refused", "向验收渠道发送回复"],
])("uses the recorded origin and receipt for %s / %s", async (kind, outcome, reason_code, first) => {
  const host = document.createElement("main");
  host.getBoundingClientRect = () => new DOMRect(0, 0, 1200, 800);
  document.body.append(host);
  const root = createRoot(host);
  const target = {turn_id:"sample", scope:"web"};
  const refused = outcome === "send_failed";
  const panel = { ...target, started_at:1000, ended_at:1500, origin:{kind}, requested_by:null,
    steps:[], deliveries:refused ? [{outbound_ref:"reply",receipt:{channel:"feishu",state:"refused",at:1100},attempts:[]}] : [],
    not_reached:[], can:{stop:false}, outcome, reason_code };
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", async () => Response.json(panel));
  try {
    await act(async () => root.render(<WorkspaceChannels.Provider value={[{id:"feishu",display_name:"验收渠道"}]}>
      <RunDetails agent="acme" target={target} works={[]} close={vi.fn()} openMerged={vi.fn()}
        openRepository={vi.fn()} onRead={vi.fn()} onExpired={vi.fn()} now={2000} />
    </WorkspaceChannels.Provider>));
    const rows = host.querySelectorAll(".detail-records .template-record");
    expect(rows.length).toBe(first ? 1 : 0);
    if (first) expect(rows[0]?.textContent).toContain(first);
    expect(!!host.querySelector('.detail-records [data-attention="fail"]')).toBe(refused);
    expect(host.textContent).not.toContain("发起人未记录");
    if (outcome === "unknown") expect(host.textContent).toContain("记录不足");
    if (refused) {
      await act(async () => host.querySelector<HTMLButtonElement>("footer.template-detail-footer button")!.click());
      expect(host.querySelector(".detail-technical")?.textContent).toContain("验收渠道 · 渠道拒绝接收");
    }
  } finally { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});

it("opens the legacy work receipt with the same status and technical disclosure", async () => {
  const host = document.createElement("main");
  host.getBoundingClientRect = () => new DOMRect(0, 0, 1200, 800);
  document.body.append(host);
  const root = createRoot(host);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const read = vi.fn(async (_path: RequestInfo | URL) => Response.json({title:"发布摘要", needsMe:true, state:"待确认", steps:[], trace:[]}));
  vi.stubGlobal("fetch", read);
  try {
    await act(async () => root.render(<WorkReceipt agent="acme" id="legacy" close={vi.fn()} openWork={vi.fn()} onExpired={vi.fn()} />));
    expect(read.mock.calls[0]?.[0]).toBe("/v1/web/agents/acme/works/legacy");
    expect(host.querySelector('h2 [data-attention="wait"]')?.textContent).toBe("待确认");
    const button = host.querySelector<HTMLButtonElement>("footer.template-detail-footer button")!;
    expect(button.textContent).toBe("技术细节");
    await act(async () => button.click());
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(button.textContent).toBe("收起技术细节");
    expect(host.querySelector(".detail-technical")).not.toBeNull();
  } finally { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});


it("formats run times with local calendar days, including days in earlier years", () => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date(2026, 11, 6, 18));
    expect(dateTime(new Date(2026, 11, 6, 11).getTime())).toBe("今天 11:00");
    expect(dateTime(new Date(2026, 11, 5, 11).getTime())).toBe("昨天 11:00");
    expect(dateTime(new Date(2026, 11, 4, 11).getTime())).toBe("12 月 4 日 11:00");
    expect(dateTime(new Date(2025, 11, 6, 11).getTime())).toBe("2025 年 12 月 6 日 11:00");
  } finally { vi.useRealTimers(); }
});

it("renders recorded processing duration and delivery receipts without inventing hidden steps", async () => {
  const host = document.createElement("main");
  host.getBoundingClientRect = () => new DOMRect(0, 0, 1200, 800);
  document.body.append(host);
  const root = createRoot(host);
  const start = 1796505600000;
  const run = { turn_id: "direct", scope: "web" };
  const panel = {
    ...run,
    outcome: "delivered",
    reason_code: "channel_accepted",
    requested_by: { label: "你", ref: "self" },
    origin: { kind: "chat" },
    repository: "acme/aoa",
    started_at: start,
    ended_at: start + 7000,
    steps: [
      { title: "receive", stage: "inbound", state: "done", duration_ms: 0, detail_hidden: true, summary: null, evidence: [], started_at: start, ended_at: start, trace_id: "t", span_id: "s1" },
      { title: "send", stage: "receipt", state: "done", duration_ms: 100, detail_hidden: true, summary: null, evidence: [], started_at: start + 6900, ended_at: start + 7000, trace_id: "t", span_id: "s2" },
    ],
    not_reached: [],
    deliveries: [{ outbound_ref: "out-1", receipt: { channel: "web", state: "accepted", at: start + 7000 }, attempts: [] }],
    can: { stop: false },
    root_trace_id: "t",
  };
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  vi.stubGlobal("fetch", async () => Response.json(panel));
  try {
    await act(async () => root.render(<RunDetails agent="acme" target={run} works={[]} close={vi.fn()} onExpired={vi.fn()} now={start + 9000} />));
    const rows = Array.from(host.querySelectorAll(".detail-records .template-record"), el => el.textContent);
    expect(rows).toHaveLength(3);
    expect(rows[0]).toContain("你发起请求");
    expect(rows[1]).toContain("处理请求7 秒");
    expect(rows[2]).toContain("发出回复");
    expect(rows[2]).toContain("网页 · 渠道已接收");
    expect(host.querySelector("footer.template-detail-footer")?.textContent).toContain("acme/aoa · 耗时 7 秒");
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const toggle = host.querySelector<HTMLButtonElement>("footer.template-detail-footer button")!;
    expect(toggle.textContent).toBe("技术细节");
    await act(async () => toggle.click());
    expect(toggle.textContent).toBe("收起技术细节");
    const copy = host.querySelector<HTMLButtonElement>('[aria-label="复制 Trace ID"]')!;
    expect(copy.textContent).toBe("复制");
    await act(async () => copy.click());
    expect(writeText).toHaveBeenCalledWith("t");
    expect(copy.textContent).toBe("已复制");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it("keeps a failed send step with summary visible in partial runs and aligns multi-reply numbering", async () => {
  const host = document.createElement("main");
  host.getBoundingClientRect = () => new DOMRect(0, 0, 1200, 800);
  document.body.append(host);
  const root = createRoot(host);
  const start = 1796505600000;
  const run = { turn_id: "partial-send", scope: "web" };
  const panel = {
    ...run,
    outcome: "partial",
    reason_code: "partial_delivery",
    requested_by: { label: "你", ref: "self" },
    origin: { kind: "chat" },
    repository: null,
    started_at: start,
    ended_at: start + 5000,
    steps: [
      { title: "send", stage: "receipt", state: "problem", duration_ms: 400, detail_hidden: false, summary: "第二条回复未能送达", evidence: [], started_at: start + 4600, ended_at: start + 5000, trace_id: "t", span_id: "s2" },
    ],
    not_reached: [],
    deliveries: [
      { outbound_ref: "out-1", receipt: { channel: "web", state: "accepted", at: start + 3000 }, attempts: [] },
      { outbound_ref: "out-2", receipt: { channel: "web", state: "unconfirmed", at: start + 5000 }, attempts: [] },
    ],
    can: { stop: false },
    root_trace_id: "t",
  };
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  vi.stubGlobal("fetch", async () => Response.json(panel));
  try {
    await act(async () => root.render(<RunDetails agent="acme" target={run} works={[]} close={vi.fn()} onExpired={vi.fn()} now={start + 6000} />));
    const timeline = host.querySelector(".detail-records")!.textContent!;
    expect(timeline).toContain("第二条回复未能送达");
    expect(timeline).toContain("发出回复 1");
    expect(timeline).toContain("发出回复 2");
    await act(async () => host.querySelector<HTMLButtonElement>("footer.template-detail-footer button")!.click());
    const technical = host.querySelector(".detail-technical")!.textContent!;
    expect(technical).toContain("发出回复 1 ·");
    expect(technical).toContain("发出回复 2 ·");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it("does not duplicate the reply row when a localized receipt step accompanies a delivery receipt", async () => {
  const host = document.createElement("main");
  host.getBoundingClientRect = () => new DOMRect(0, 0, 1200, 800);
  document.body.append(host);
  const root = createRoot(host);
  const start = 1796505600000;
  const run = { turn_id: "localized-receipt", scope: "web" };
  const panel = {
    ...run,
    outcome: "delivered",
    reason_code: "channel_accepted",
    requested_by: { label: "你", ref: "self" },
    origin: { kind: "chat" },
    repository: null,
    started_at: start,
    ended_at: start + 9000,
    steps: [
      { title: "receive", stage: "inbound", state: "done", duration_ms: 0, detail_hidden: true, summary: null, evidence: [], started_at: start, ended_at: start, trace_id: "t", span_id: "s1" },
      { title: "思考", stage: "assistant", state: "done", duration_ms: 3000, detail_hidden: false, summary: "接着：发出回复", evidence: [], started_at: start + 1000, ended_at: start + 4000, trace_id: "t", span_id: "s2" },
      { title: "发出回复", stage: "receipt", state: "done", duration_ms: 0, detail_hidden: false, summary: "渠道已接收", evidence: [], started_at: start + 9000, ended_at: start + 9000, trace_id: "t", span_id: "s3" },
    ],
    not_reached: [],
    deliveries: [{ outbound_ref: "11", receipt: { channel: "web", state: "accepted", at: start + 9000 }, attempts: [] }],
    can: { stop: false },
    root_trace_id: "t",
  };
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  vi.stubGlobal("fetch", async () => Response.json(panel));
  try {
    await act(async () => root.render(<RunDetails agent="acme" target={run} works={[]} close={vi.fn()} onExpired={vi.fn()} now={start + 10000} />));
    const rows = Array.from(host.querySelectorAll(".detail-records .template-record"), el => el.textContent ?? "");
    expect(rows).toHaveLength(3);
    expect(rows.filter(text => text.startsWith("发出回复"))).toHaveLength(1);
    expect(rows[2]).toContain("网页 · 渠道已接收");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
