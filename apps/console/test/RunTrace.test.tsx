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

async function render(fetched: Record<string, unknown>, part?: (url: URL) => unknown) {
  const host = document.createElement("main");
  document.body.append(host);
  const root = createRoot(host);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const copied: string[] = [];
  vi.stubGlobal("navigator", { clipboard: { writeText: async (text: string) => void copied.push(text) } });
  vi.stubGlobal("fetch", async (url: string) => {
    const at = new URL(url, "https://console.test");
    if (part && at.searchParams.has("part")) {
      const answer = await part(at);
      return answer instanceof Response ? answer : Response.json(answer);
    }
    return Response.json(url.includes("/technical") ? fetched.technical : fetched.panel);
  });
  await act(async () => root.render(<RunTrace agent="acme" turn="turn" scope="web" back={vi.fn()} onExpired={vi.fn()} />));
  await act(async () => {});
  const unmount = async () => { await act(async () => root.unmount()); host.remove(); };
  return { host, copied, unmount, done: async () => { if (host.isConnected) await unmount(); vi.unstubAllGlobals(); } };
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

const request = JSON.stringify({
  model: "sample-model", instructions: "You are an always-on agent.",
  tools: [{ type: "function", name: "send_message" }, { type: "function", name: "memory_list" }],
  input: [
    { role: "user", content: "[16:39] hello" },
    { type: "function_call", name: "send_message", arguments: "{\"text\":\"Hi\"}", call_id: "c1" },
    { type: "function_call_output", call_id: "c1", output: "{\"ok\":true}" },
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "" }] },
    { role: "user", content: "[2026-12-07T10:21:05.000Z] message from web/p1 (person, id web/p1, addressing you): 看看你记得什么\n[ ] 待办\n[说明](https://example.com)\n  (ref m3)" },
  ],
});
const decision = JSON.stringify([{ type: "function_call", name: "memory_list", arguments: "{\"limit\":5}", call_id: "c2" }]);
const contentSteps = [
  step("m1", "思考", "model", 100, 6100, { detail: { model: "sample-model", input_tokens: 7688, output_tokens: 14, cached_input_tokens: 4363,
    input: { chars: request.length, truncated: false }, output: { chars: decision.length, truncated: false } } }),
  step("t1", "查看记忆", "tool", 6200, 7000, { detail: { input: { chars: 40, truncated: false }, output: { chars: 12, truncated: false } } }),
  step("m2", "思考", "model", 7100, 8000, { detail: { model: "sample-model", input_tokens: 9000, output_tokens: 4, withheld: "recalled" } }),
];
const contentTechnical = { ...technical, outcome: "delivered", steps: contentSteps };
const contentPanel = { ...panel, outcome: "delivered", steps: contentSteps };
const pieces: Record<string, string> = {
  "m1:input": request, "m1:output": decision,
  "t1:input": JSON.stringify({ tool: "memory_list", arguments: "{\"limit\":5}" }), "t1:output": "{\"files\":[]}",
};

it("shows what a model call was given and what it decided, read a part at a time through the technical endpoint", async () => {
  const asked: string[] = [];
  const { host, copied, done } = await render({ panel: contentPanel, technical: contentTechnical }, (url) => {
    const key = url.searchParams.get("span") + ":" + url.searchParams.get("part");
    asked.push(key + "@" + url.searchParams.get("offset"));
    const text = pieces[key];
    return { text, offset: 0, next: null, total: text.length, truncated: false };
  });
  try {
    await act(async () => {});
    expect(title(host)).toBe("思考 · 第 1 次");
    expect(asked.sort()).toEqual(["m1:input@0", "m1:output@0"]);
    const sections = [...host.querySelectorAll(".trace-section h3")].map((h) => h.textContent);
    expect(sections).toEqual(["模型的决定", "发给模型的内容输入 7,688 token · 命中缓存 4,363"]);
    expect(host.querySelector(".trace-call-head")?.textContent).toBe("调用工具memory_list");
    expect([...host.querySelectorAll(".trace-call .trace-pairs dt, .trace-call .trace-pairs dd")].map((n) => n.textContent)).toEqual(["limit", "5"]);
    expect(host.textContent).toContain("系统提示27 字");
    expect(host.textContent).toContain("可用工具2 个");
    const lines = [...host.querySelectorAll(".trace-conversation .trace-pairs > div")];
    const heardAt = new Date("2026-12-07T10:21:05.000Z");
    const hhmm = String(heardAt.getHours()).padStart(2, "0") + ":" + String(heardAt.getMinutes()).padStart(2, "0");
    // A line the model heard shows who and when, then the words, without its envelope.
    expect(lines.map((n) => n.querySelector("dt")?.textContent)).toEqual(["用户", "调用工具", "工具结果", "用户 " + hhmm]);
    // A checklist or a Markdown link in someone's own words is not taken for another event.
    expect(lines.at(-1)?.querySelector("dd")?.textContent).toBe("看看你记得什么\n[ ] 待办\n[说明](https://example.com)这一次的请求");
    expect(lines.at(-1)?.hasAttribute("data-now")).toBe(true);
    expect(lines.at(-1)?.textContent).toContain("这一次的请求");

    // The tool step: its arguments and what came back.
    await act(async () => key(host.querySelector(".trace-layout")!, "j"));
    await act(async () => {});
    expect(title(host)).toBe("查看记忆");
    expect(host.querySelector(".trace-section h3")?.textContent).toBe("参数和结果");
    expect([...host.querySelectorAll(".trace-call .trace-pairs dt")].map((n) => n.textContent)).toEqual(["limit", "结果"]);

    // The round's JSON carries the words read so far, and none for a withheld step.
    const json = [...host.querySelectorAll("button")].find((b) => b.textContent === "复制整轮 JSON")!;
    await act(async () => json.click());
    const round = JSON.parse(copied.at(-1)!);
    expect(round.steps[0].content).toEqual({ input: { text: request, complete: true }, output: { text: decision, complete: true } });
    expect(round.steps[1].content.output.text).toBe("{\"files\":[]}");
    expect(round.steps[2].content).toBeUndefined();
  } finally {
    await done();
  }
});

it("puts a placeholder in place of a withheld step's words and keeps its time, model and tokens", async () => {
  const asked: string[] = [];
  const { host, done } = await render({ panel: contentPanel, technical: contentTechnical }, (url) => {
    asked.push(url.searchParams.get("span")!);
    return { withheld: "recalled" };
  });
  try {
    const row = host.querySelector('[data-trace-row="m2"]') as HTMLElement;
    await act(async () => row.click());
    await act(async () => {});
    expect(title(host)).toBe("思考 · 第 2 次");
    expect(asked).not.toContain("m2");
    const card = host.querySelector(".trace-withheld")!;
    expect(card.textContent).toContain("原文不可见");
    expect(card.textContent).toContain("用到的消息后来被撤回或改过，原文不再显示。");
    expect(host.querySelector(".trace-raw, .trace-call")).toBeNull();
    const fields = [...host.querySelectorAll(".trace-fields dt")].map((n) => n.textContent);
    expect(fields).toEqual(["开始", "耗时", "模型", "token", "span"]);
    // A source that changed after the summary was read is withheld too, by the part's own answer.
    const first = host.querySelector('[data-trace-row="m1"]') as HTMLElement;
    await act(async () => first.click());
    await act(async () => {});
    expect(host.querySelector(".trace-withheld")?.textContent).toContain("用到的消息后来被撤回或改过");
  } finally {
    await done();
  }
});

it("reads a large part on request, a piece at a time", async () => {
  const big = "x".repeat(200_000);
  const large = [step("m1", "思考", "model", 100, 6100, { detail: { model: "sample-model", input: { chars: big.length, truncated: true } } })];
  const asked: string[] = [];
  const { host, done } = await render({ panel: { ...contentPanel, steps: large }, technical: { ...contentTechnical, steps: large } }, (url) => {
    const offset = Number(url.searchParams.get("offset"));
    asked.push(String(offset));
    const next = offset + 64_000 < big.length ? offset + 64_000 : null;
    return { text: big.slice(offset, offset + 64_000), offset, next, total: big.length, truncated: true };
  });
  try {
    await act(async () => {});
    expect(asked).toEqual(["0"]);
    expect(host.querySelector(".trace-note")?.textContent).toContain("已读 64,000 / 200,000 字");
    const more = [...host.querySelectorAll("button")].find((b) => b.textContent === "继续读取")!;
    await act(async () => more.click());
    await act(async () => {});
    expect(asked).toEqual(["0", "64000"]);
    expect(host.querySelector(".trace-note")?.textContent).toContain("已读 128,000 / 200,000 字");
  } finally {
    await done();
  }
});

it("says when a part was cut where it was kept, and copies only what was kept", async () => {
  const kept = "y".repeat(100_000);
  const cut = [step("m1", "思考", "model", 100, 6100, { detail: { model: "sample-model", input: { chars: kept.length, truncated: true } } })];
  const { host, copied, done } = await render({ panel: { ...contentPanel, steps: cut }, technical: { ...contentTechnical, steps: cut } }, (url) => {
    const offset = Number(url.searchParams.get("offset"));
    const next = offset + 64_000 < kept.length ? offset + 64_000 : null;
    return { text: kept.slice(offset, offset + 64_000), offset, next, total: kept.length, truncated: true };
  });
  try {
    await act(async () => {});
    await act(async () => {});
    const notes = [...host.querySelectorAll(".trace-section .trace-note")].map((n) => n.textContent);
    expect(notes).toContain("原文超出保留上限，后面的部分没有留下。");
    const button = [...host.querySelectorAll("button")].find((b) => b.textContent === "复制已保留输入（JSON）")!;
    expect(button).toBeDefined();
    await act(async () => button.click());
    expect(copied.at(-1)).toBe(kept);
    expect([...host.querySelectorAll("button")].some((b) => b.textContent === "复制完整输入（JSON）")).toBe(false);
  } finally {
    await done();
  }
});

it("keeps a tool's read arguments in view while a large result is still to be read", async () => {
  const result = "z".repeat(200_000);
  const tool = [step("t1", "查看记忆", "tool", 100, 900, { detail: { input: { chars: 40, truncated: false }, output: { chars: result.length, truncated: false } } })];
  const { host, done } = await render({ panel: { ...contentPanel, steps: tool }, technical: { ...contentTechnical, steps: tool } }, (url) => {
    if (url.searchParams.get("part") === "input") { const text = pieces["t1:input"]; return { text, offset: 0, next: null, total: text.length, truncated: false }; }
    return { text: result.slice(0, 64_000), offset: 0, next: 64_000, total: result.length, truncated: false };
  });
  try {
    await act(async () => {});
    expect([...host.querySelectorAll(".trace-call .trace-pairs dt")].map((n) => n.textContent)).toEqual(["limit"]);
    expect(host.querySelector(".trace-section .trace-raw")?.textContent?.length).toBe(64_000);
    expect(host.textContent).toContain("已读 64,000 / 200,000 字");
  } finally {
    await done();
  }
});

it("words a withheld tool step without model or tokens", async () => {
  const tool = [step("t1", "查看记忆", "tool", 100, 900, { detail: { withheld: "outside" } })];
  const { host, done } = await render({ panel: { ...contentPanel, steps: tool }, technical: { ...contentTechnical, steps: tool } }, () => ({}));
  try {
    const card = host.querySelector(".trace-withheld")!;
    expect(card.textContent).toContain("下面的开始时间和耗时仍然照常显示。");
    expect(card.textContent).not.toContain("token");
  } finally {
    await done();
  }
});

it("stops reading a part once the page has gone", async () => {
  const big = "x".repeat(150_000);
  const large = [step("m1", "思考", "model", 100, 6100, { detail: { model: "sample-model", input: { chars: big.length, truncated: false } } })];
  const asked: string[] = [];
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const { unmount, done } = await render({ panel: { ...contentPanel, steps: large }, technical: { ...contentTechnical, steps: large } }, async (url) => {
    const offset = Number(url.searchParams.get("offset"));
    asked.push(String(offset));
    await gate;
    return { text: big.slice(offset, offset + 64_000), offset, next: offset + 64_000 < big.length ? offset + 64_000 : null, total: big.length, truncated: false };
  });
  try {
    await unmount();
    release();
    await new Promise((resolve) => setTimeout(resolve, 10));
    // The first piece was asked for; once it came back to a page that had gone, no further piece was.
    expect(asked).toEqual(["0"]);
  } finally {
    await done();
  }
});

const copyRound = async (host: HTMLElement, copied: string[]) => {
  const json = [...host.querySelectorAll("button")].find((b) => b.textContent === "复制整轮 JSON")!;
  await act(async () => json.click());
  return JSON.parse(copied.at(-1)!);
};

it("drops what was read of a step when a later read is refused, on the page and in the round's JSON", async () => {
  const args = JSON.stringify({ tool: "memory_list", arguments: "{\"limit\":5}" }) + " ".repeat(199_000);
  const tool = [step("t1", "查看记忆", "tool", 100, 900, { detail: { input: { chars: args.length, truncated: false }, output: { chars: 12, truncated: false } } })];
  let refuse = false;
  const { host, copied, done } = await render({ panel: { ...contentPanel, steps: tool }, technical: { ...contentTechnical, steps: tool } }, (url) => {
    if (refuse) return Response.json({ error: "not_found" }, { status: 404 });
    if (url.searchParams.get("part") === "output") return { text: "{\"files\":[]}", offset: 0, next: null, total: 12, truncated: false };
    return { text: args.slice(0, 64_000), offset: 0, next: 64_000, total: args.length, truncated: false };
  });
  try {
    await act(async () => {});
    expect(host.querySelector(".trace-section .trace-raw")).not.toBeNull();
    expect((await copyRound(host, copied)).steps[0].content.input.text.length).toBe(64_000);
    refuse = true;
    const more = [...host.querySelectorAll("button")].find((b) => b.textContent === "继续读取")!;
    await act(async () => more.click());
    await act(async () => {});
    expect(host.querySelector(".trace-withheld")?.textContent).toContain("这一步的原文现在读不到了");
    expect(host.querySelector(".trace-raw, .trace-call, .trace-copies")).toBeNull();
    expect((await copyRound(host, copied)).steps[0].content).toBeUndefined();
  } finally {
    await done();
  }
});

it("carries in the round's JSON only the parts the newest summary still offers", async () => {
  const fetched: Record<string, unknown> = { panel: contentPanel, technical: contentTechnical };
  const { host, copied, done } = await render(fetched, (url) => {
    const text = pieces[url.searchParams.get("span") + ":" + url.searchParams.get("part")];
    return { text, offset: 0, next: null, total: text.length, truncated: false };
  });
  try {
    await act(async () => {});
    expect(Object.keys((await copyRound(host, copied)).steps[0].content)).toEqual(["input", "output"]);
    // The next summary no longer offers the first model call's input; its output stays.
    const first = contentSteps[0] as unknown as Record<string, unknown> & { detail: Record<string, unknown> };
    const { input: _, ...rest } = first.detail;
    fetched.technical = { ...contentTechnical, steps: [{ ...first, detail: rest }, ...contentSteps.slice(1)] };
    const later = Date.now() + 60_000;
    vi.spyOn(Date, "now").mockReturnValue(later);
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    await act(async () => {});
    const sections = [...host.querySelectorAll(".trace-section h3")].map((h) => h.textContent);
    expect(sections).toEqual(["模型的决定"]);
    expect((await copyRound(host, copied)).steps[0].content).toEqual({ output: { text: decision, complete: true } });
  } finally {
    vi.restoreAllMocks();
    await done();
  }
});

it("reads the summary again at once when a read is refused, so the card gives the reason and other steps follow", async () => {
  const args = JSON.stringify({ tool: "memory_list", arguments: "{}" }) + " ".repeat(199_000);
  const both = [
    step("m1", "思考", "model", 100, 6100, { detail: { model: "sample-model", input: { chars: request.length, truncated: false }, output: { chars: decision.length, truncated: false } } }),
    step("t1", "查看记忆", "tool", 6200, 7000, { detail: { input: { chars: args.length, truncated: false } } }),
  ];
  const state: Record<string, unknown> = { panel: { ...contentPanel, steps: both }, technical: { ...contentTechnical, steps: both } };
  let technicalReads = 0, refuse = false;
  const counted = new Proxy(state, { get: (t, k) => { if (k === "technical") technicalReads++; return t[k as string]; } });
  const { host, copied, done } = await render(counted, (url) => {
    if (refuse) return Response.json({ error: "not_found" }, { status: 404 });
    if (url.searchParams.get("span") === "t1") return { text: args.slice(0, 64_000), offset: 0, next: 64_000, total: args.length, truncated: false };
    const text = pieces["m1:" + url.searchParams.get("part")];
    return { text, offset: 0, next: null, total: text.length, truncated: false };
  });
  try {
    await act(async () => {});
    await act(async () => (host.querySelector('[data-trace-row="t1"]') as HTMLElement).click());
    await act(async () => {});
    const round = await copyRound(host, copied);
    expect(round.steps.map((s: { content?: unknown }) => !!s.content)).toEqual([true, true]);
    // Since then both steps were withheld; the next read is refused.
    state.technical = { ...contentTechnical, steps: both.map((s) => ({ ...s, detail: { ...(s as unknown as { detail: object }).detail, withheld: "recalled" } })) };
    refuse = true;
    const before = technicalReads;
    const more = [...host.querySelectorAll("button")].find((b) => b.textContent === "继续读取")!;
    await act(async () => more.click());
    await act(async () => {});
    // Read again without waiting for the next poll: the card names the reason, and the other step's words go too.
    expect(technicalReads).toBeGreaterThan(before);
    expect(host.querySelector(".trace-withheld")?.textContent).toContain("用到的消息后来被撤回或改过");
    expect((await copyRound(host, copied)).steps.map((s: { content?: unknown }) => !!s.content)).toEqual([false, false]);
  } finally {
    await done();
  }
});

it("keeps a refused step refused when an earlier read answers late", async () => {
  const body = JSON.stringify({ tool: "memory_list", arguments: "{}" }) + " ".repeat(99_000);
  const tool = [step("t1", "查看记忆", "tool", 100, 900, { detail: { input: { chars: body.length, truncated: false }, output: { chars: 12, truncated: false } } })];
  const asked: string[] = [];
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const { host, copied, done } = await render({ panel: { ...contentPanel, steps: tool }, technical: { ...contentTechnical, steps: tool } }, async (url) => {
    const part = url.searchParams.get("part"), offset = Number(url.searchParams.get("offset"));
    asked.push(part + "@" + offset);
    if (part === "output") return Response.json({ error: "not_found" }, { status: 404 });
    await gate;
    return { text: body.slice(offset, offset + 64_000), offset, next: offset + 64_000 < body.length ? offset + 64_000 : null, total: body.length, truncated: false };
  });
  try {
    await act(async () => {});
    expect(host.querySelector(".trace-withheld")?.textContent).toContain("这一步的原文现在读不到了");
    // The input's first piece arrives after the refusal: it is not shown, and no further piece is asked for.
    await act(async () => { release(); await new Promise((resolve) => setTimeout(resolve, 10)); });
    expect(host.querySelector(".trace-withheld")).not.toBeNull();
    expect(host.querySelector(".trace-raw, .trace-call")).toBeNull();
    expect(asked.filter((a) => a.startsWith("input"))).toEqual(["input@0"]);
    expect((await copyRound(host, copied)).steps[0].content).toBeUndefined();
  } finally {
    await done();
  }
});
