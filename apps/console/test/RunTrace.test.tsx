import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { RunTrace, traceRows } from "../src/RunTrace";
import { RunDetails } from "../src/RunDetails";

const start = 1796505600000;
const step = (span: string, title: string, kind: string, from: number, to: number | null, extra: object = {}) => ({
  trace_id: "t", span_id: span, stage: kind === "io" ? "receipt" : "assistant", state: "done", title, summary: null,
  detail_hidden: false, evidence: [], started_at: start + from, ended_at: to === null ? null : start + to,
  duration_ms: to === null ? null : to - from, kind, ...extra,
});
const steps = [
  step("m1", "思考", "model", 100, 6100, { detail: { model: "sample-model", input_tokens: 11999, output_tokens: 70 } }),
  step("t1", "查 PR 评审", "tool", 6200, 7000, { state: "problem", summary: "没有成功" }),
  step("m2", "思考", "model", 7100, 8000, { detail: { model: "sample-model", input_tokens: 12085, output_tokens: 4 } }),
  step("s1", "发出回复", "io", 8100, 8500, { summary: "渠道已接收" }),
];
const panel = {
  turn_id: "turn", outcome: "partial", reason_code: "step_failed", origin: { kind: "chat" }, title: "调研一下", started_at: start,
  ended_at: start + 11000, steps, deliveries: [], not_reached: [], can: { stop: false }, root_trace_id: "4bf92f3577b34da6a3ce929d0e0e4736",
  technical_detail: { ref: "/v1/web/agents/acme/runs/turn/technical?scope=web" },
};
const technical = { turn_id: "turn", scope: "web", outcome: "partial", reason_code: "step_failed", started_at: start, ended_at: start + 11000, steps, deliveries: [] };

it("places the round and its steps on one scale; leaves share the whole and the round keeps its own time", () => {
  const rows = traceRows(technical as never, start + 20000);
  expect(rows.total).toBe(11000);
  expect(rows.round).toMatchObject({ pct: "", kind: "round" });
  expect(rows.leaves.map((r) => r.pct)).toEqual(["54%", "7%", "8%", "3%"]);
  expect(rows.leaves.reduce((sum, r) => sum + parseInt(r.pct), 0)).toBeLessThanOrEqual(100);
  // 11s in all, 8.1s covered by steps.
  expect(rows.own).toBe(2900);
  expect(rows.leaves.map((r) => r.ordinal)).toEqual([1, undefined, 2, undefined]);
});

it("shares overlapping time between the steps running then, so 占全程 never adds up past 100%", () => {
  const overlapping = [step("a", "思考", "model", 0, 8000), step("b", "查看记忆", "tool", 5000, 10000)];
  const rows = traceRows({ ...technical, ended_at: start + 10000, steps: overlapping } as never, start + 20000);
  expect(rows.total).toBe(10000);
  // 0–5s is a's alone, 5–8s is split, 8–10s is b's alone: 6.5s and 3.5s of the 10s.
  expect(rows.leaves.map((r) => r.pct)).toEqual(["65%", "35%"]);
  expect(rows.leaves.reduce((sum, r) => sum + parseInt(r.pct), 0)).toBeLessThanOrEqual(100);
  // Each step keeps its own full duration.
  expect(rows.leaves.map((r) => r.end - r.start)).toEqual([8000, 5000]);
  expect(rows.own).toBe(0);
});

it("never shows a raw operation name as a step's subline", () => {
  const hidden = [
    step("r1", "receive", "io", 0, 50, { stage: "inbound", detail_hidden: true }),
    step("p1", "process work", "io", 60, 90, { stage: "executor", detail_hidden: true }),
    step("x1", "send", "io", 95, 99, { detail_hidden: true, summary: "accepted" }),
  ];
  const rows = traceRows({ ...technical, steps: hidden } as never, start + 20000);
  expect(rows.leaves.map((r) => [r.label, r.sub])).toEqual([["接收请求", ""], ["执行任务", ""], ["发送回复", ""]]);
});

async function render(fetched: Record<string, unknown>) {
  const host = document.createElement("main");
  document.body.append(host);
  const root = createRoot(host);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const copied: string[] = [];
  vi.stubGlobal("navigator", { clipboard: { writeText: async (text: string) => void copied.push(text) } });
  vi.stubGlobal("fetch", async (url: string) => Response.json(url.includes("/technical") ? fetched.technical : fetched.panel));
  await act(async () => root.render(<RunTrace agent="acme" turn="turn" scope="web" back={vi.fn()} onExpired={vi.fn()} />));
  await act(async () => {});
  return { host, copied, done: async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); } };
}
const title = (host: HTMLElement) => host.querySelector(".trace-inspector-title h2")?.textContent;
const key = (target: Element, k: string) => target.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true }));

it("opens on the first failed step, moves with J and K, and leaves keys typed into a field alone", async () => {
  const { host, copied, done } = await render({ panel, technical });
  try {
    expect(host.querySelector(".trace-status h1")?.textContent).toBe("部分完成");
    expect(host.querySelector('.trace-status h1 .status-mark[data-attention="unsure"]')).not.toBeNull();
    expect(title(host)).toBe("查 PR 评审");
    expect(host.querySelector(".trace-inspector-title .status-word[data-attention='fail']")?.textContent).toBe("失败");
    expect(host.querySelector(".trace-row[data-trace-row='round'] .trace-share")?.textContent).toBe("");
    const layout = host.querySelector(".trace-layout")!;
    await act(async () => void key(layout, "j"));
    expect(title(host)).toBe("思考 · 第 2 次");
    await act(async () => void key(layout, "k"));
    await act(async () => void key(layout, "k"));
    expect(title(host)).toBe("思考 · 第 1 次");
    expect(host.querySelector(".trace-fields")?.textContent).toContain("输入 11,999 · 输出 70");
    const field = document.createElement("input");
    layout.append(field);
    await act(async () => void key(field, "j"));
    expect(title(host)).toBe("思考 · 第 1 次");
    // A tap on a step shows it, and on a phone switches to 「这一步」.
    await act(async () => host.querySelector<HTMLButtonElement>(".trace-row[data-trace-row='s1']")!.click());
    expect(title(host)).toBe("发出回复");
    expect(host.querySelector(".trace-inspector")?.hasAttribute("data-active")).toBe(true);
    // The whole-round JSON is what this read returned, nothing more.
    const exported = [...host.querySelectorAll("button")].find((b) => b.textContent === "复制整轮 JSON")!;
    await act(async () => exported.click());
    expect(JSON.parse(copied.at(-1)!)).toEqual({ turn_id: "turn", trace_id: panel.root_trace_id, scope: "web", outcome: "partial",
      reason_code: "step_failed", started_at: start, ended_at: start + 11000, steps, deliveries: [] });
    // 跳到出错的一步 goes back to the failed step.
    await act(async () => [...host.querySelectorAll("button")].find((b) => b.textContent === "跳到出错的一步")!.click());
    expect(title(host)).toBe("查 PR 评审");
  } finally {
    await done();
  }
});

it("opens the folded round when a step inside it is chosen, and shows the chosen row", async () => {
  const { host, done } = await render({ panel, technical });
  try {
    const layout = host.querySelector(".trace-layout")!;
    const roundRow = () => host.querySelector<HTMLButtonElement>(".trace-row[data-trace-row='round']")!;
    await act(async () => roundRow().click());
    await act(async () => roundRow().click());
    expect(host.querySelectorAll(".trace-row").length).toBe(1);
    await act(async () => void key(layout, "j"));
    expect(title(host)).toBe("思考 · 第 1 次");
    const shown = host.querySelectorAll(".trace-row[aria-selected='true']");
    expect(shown.length).toBe(1);
    expect(shown[0].getAttribute("data-trace-row")).toBe("m1");
    expect(host.querySelectorAll(".trace-row").length).toBe(5);
    // 跳到出错的一步 from the folded round does the same.
    await act(async () => roundRow().click());
    await act(async () => roundRow().click());
    expect(host.querySelectorAll(".trace-row").length).toBe(1);
    await act(async () => [...host.querySelectorAll("button")].find((b) => b.textContent === "跳到出错的一步")!.click());
    expect(title(host)).toBe("查 PR 评审");
    expect(host.querySelector(".trace-row[aria-selected='true']")?.getAttribute("data-trace-row")).toBe("t1");
  } finally {
    await done();
  }
});

it("brings the chosen row into view when the step list comes back after a jump made from the other tab", async () => {
  const long = Array.from({ length: 55 }, (_, i) => step("s" + (i + 1), "查看记忆", "tool", i * 100, i * 100 + 90,
    i === 54 ? { state: "problem", summary: "没有成功" } : {}));
  const scrolled: (string | null)[] = [];
  const original = Element.prototype.scrollIntoView;
  Element.prototype.scrollIntoView = function (this: Element) { scrolled.push(this.getAttribute("data-trace-row")); };
  const { host, done } = await render({ panel: { ...panel, steps: long }, technical: { ...technical, steps: long } });
  try {
    const roundRow = () => host.querySelector<HTMLButtonElement>(".trace-row[data-trace-row='round']")!;
    const list = () => host.querySelector(".trace-list-pane")!;
    // The list opens on the failed step, the last one.
    expect(title(host)).toBe("查看记忆");
    expect(host.querySelector(".trace-row[aria-selected='true']")?.getAttribute("data-trace-row")).toBe("s55");
    await act(async () => roundRow().click());
    await act(async () => roundRow().click());
    expect(host.querySelectorAll(".trace-row").length).toBe(1);
    await act(async () => [...host.querySelectorAll("button")].find((b) => b.textContent === "跳到出错的一步")!.click());
    expect(list().hasAttribute("data-active")).toBe(false);
    scrolled.length = 0;
    const back = [...host.querySelectorAll('[role="tab"]')].find((t) => t.textContent === "链路")!;
    await act(async () => void back.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 })));
    expect(list().hasAttribute("data-active")).toBe(true);
    expect(host.querySelector(".trace-row[aria-selected='true']")?.getAttribute("data-trace-row")).toBe("s55");
    expect(scrolled).toContain("s55");
  } finally {
    Element.prototype.scrollIntoView = original;
    await done();
  }
});

it("says there are no technical details when the round offers none", async () => {
  const { host, done } = await render({ panel: { ...panel, technical_detail: undefined }, technical });
  try {
    // One centred line, and no empty step list, inspector or 链路 / 这一步 tabs around it.
    expect(host.querySelector(".trace-empty")?.textContent).toBe("这一轮没有可看的技术细节。");
    expect(host.querySelector(".trace-row")).toBeNull();
    expect(host.querySelector(".trace-panes, .trace-pane, .trace-tabs, [role='tab'], .trace-status")).toBeNull();
    // Copying the link still says so, in the bar.
    await act(async () => [...host.querySelectorAll("button")].find((b) => b.textContent === "复制链接")!.click());
    expect(host.querySelector(".trace-bar-top [role='status']")?.textContent).toBe("链接已复制。");
  } finally {
    await done();
  }
});

it("opens the trace page from the detail panel when the round has technical details", async () => {
  const host = document.createElement("main");
  host.getBoundingClientRect = () => new DOMRect(0, 0, 1200, 800);
  document.body.append(host);
  const root = createRoot(host);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  vi.stubGlobal("fetch", async () => Response.json(panel));
  const moved = vi.fn();
  addEventListener("popstate", moved);
  try {
    await act(async () => root.render(<RunDetails agent="acme" target={{ turn_id: "turn", scope: "web" }} works={[]} close={vi.fn()}
      onExpired={vi.fn()} now={start + 20000} />));
    const link = host.querySelector<HTMLAnchorElement>("footer a")!;
    expect(link.textContent).toBe("技术细节 ↗");
    expect(link.getAttribute("href")).toBe("/a/acme/runs/turn?scope=web");
    await act(async () => link.click());
    expect(location.pathname + location.search).toBe("/a/acme/runs/turn?scope=web");
    expect(moved).toHaveBeenCalled();
  } finally {
    removeEventListener("popstate", moved);
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
