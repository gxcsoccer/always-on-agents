import { Workflows } from "../src/Workflows";
import { renderToStaticMarkup } from "react-dom/server";
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { AccountabilityLine, DetailPanel, ListRow, StatusWord } from "../src/ui";

it("shows one attention mark for an actionable row and keeps routine and reply text unmarked", () => {
  const html = renderToStaticMarkup(
    <>
      <ListRow title="读取仓库" status="待确认" attention="wait" href="/read" />
      <ListRow title="检查发布" status="已完成" href="/release" />
      <StatusWord level="fail" reply>
        回执失败
      </StatusWord>
    </>,
  );
  const host = document.createElement("div");
  host.innerHTML = html;
  expect(host.querySelectorAll(".status-mark")).toHaveLength(1);
  expect(host.querySelector(".status-mark")?.getAttribute("data-attention")).toBe("wait");
  expect(host.querySelectorAll("a")).toHaveLength(2);
});

it("includes only recorded accountability facts and preserves explicit negative evidence", () => {
  expect(renderToStaticMarkup(<AccountabilityLine />)).toBe("");
  const host = document.createElement("div");
  host.innerHTML = renderToStaticMarkup(
    <AccountabilityLine setter="你设定" read="未读仓库" write="没有写入" />,
  );
  expect(host.textContent).toBe("你设定 · 未读仓库；没有写入");
  host.innerHTML = renderToStaticMarkup(<AccountabilityLine setter="你设定" />);
  expect(host.textContent).toBe("你设定");
});

it.each([[false, false], [true, false], [false, true], [true, true]])(
  "moves focus into detail and returns it on Escape (docked=%s, trigger removed=%s)",
  async (docked, remove) => {
    vi.stubGlobal("matchMedia", (media: string) => ({
      media,
      matches: docked,
      addEventListener() {},
      removeEventListener() {},
    }));
    const host = document.createElement("div");
    document.body.append(host);
    host.getBoundingClientRect = () => new DOMRect(0, 0, docked ? 1400 : 620, 800);
    const root = createRoot(host);
    function Sample() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <main className="workspace">
            <h1>工作记录</h1>
            <input aria-label="搜索" />
            {(!remove || !open) && <button onClick={() => setOpen(true)}>打开记录</button>}
          </main>
          {open && (
            <DetailPanel headline="这次运行" onClose={() => setOpen(false)}>
              已收到
            </DetailPanel>
          )}
        </>
      );
    }
    try {
      await act(async () => root.render(<Sample />));
      const trigger = host.querySelector("button")!;
      trigger.focus();
      await act(async () => trigger.click());
      const panel = document.querySelector('[data-template="detail"]')!;
      expect(panel.tagName === "ASIDE").toBe(docked);
      const name = panel.getAttribute("aria-labelledby")!.split(" ").map(id => document.getElementById(id)?.textContent).join(" ");
      expect(name).toBe(docked ? "详情 这次运行" : "详情 · 这次运行");
      await vi.waitFor(() => expect(panel.contains(document.activeElement)).toBe(true));
      if (docked) {
        const search = host.querySelector("input")!;
        search.focus();
        await act(async () => search.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
        expect(document.querySelector('[data-template="detail"]')).toBe(panel);
        panel.querySelector<HTMLElement>(".template-detail-body")!.focus();
      }
      await act(async () =>
        document.activeElement!.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
        ),
      );
      await vi.waitFor(() => {
        expect(document.querySelector('[data-template="detail"]')).toBeNull();
        expect(document.activeElement).toBe(remove ? host.querySelector("h1") : trigger);
      });
    } finally {
      await act(async () => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  },
);

it.each([
  ["paused", 10, "已暂停"],
  ["active", 10, "100%"],
  ["active", 2, "发送失败"],
])("marks the current blocker before the previous outcome (%s, %d)", async (standing, tokens, marked) => {
  const item = {
    id: "check",
    name: "检查回执",
    scope: { name: "发布协作" },
    trigger: { kind: "event", events: [] },
    usageToday: { tokens, turns: 1 },
    limits: { dailyTokens: 10 },
    status: standing,
    lastTurn: { outcome: "send_failed", at: null },
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ items: [item] })),
  );
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        <Workflows
          agent="test"
          params={new URLSearchParams()}
          navigate={() => {}}
          onExpired={() => {}}
          works={[]}
        />,
      ),
    );
    const row = host.querySelector(".template-list-row")!;
    const status = row.querySelector(".template-row-status")!;
    expect(status.textContent).toContain(marked);
    const facts = row.getAttribute("aria-description");
    expect(facts).toContain("发送失败");
    expect(facts).toContain("今天已用 " + (Number(tokens) * 10) + "%");
    expect(row.querySelectorAll(".status-mark")).toHaveLength(1);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("renders mixed timer and event records with scoped links and the viewer's actual attention", async () => {
  const makeTimer = (id: string, state: string, attention: string | null, status = "active") => ({
    kind: "timer", id, detailRef: "detail-" + id, name: id, status, attention, setter: null, isSetter: false,
    schedule: { nextDueAt: null, repeatEverySeconds: 86400 }, lastRun: null,
    read: { state, pausedCount: Number(state !== "normal"), totalCount: 2, firstPausedAt: null, notice: "none" },
  });
  const mixed = {
    id: "mixed-workflow", name: "事件与定时", status: "active", trigger: { kind: "mixed", events: [] },
    createdBy: { memberId: "named", name: "小林" }, scope: { kind: "chat", name: "发布协作" }, limits: { dailyTokens: 0 }, usageToday: { tokens: 0, turns: 0 },
  };
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ items: [
    mixed, { ...makeTimer("other", "partly_paused", "other"), setter: { name: "小林" } },
    { ...makeTimer("mine", "all_paused", "viewer"), setter: { name: "小林" }, isSetter: true },
    makeTimer("stopped", "all_paused", "viewer", "stopped"),
  ] })));
  const host = document.createElement("div");
  const root = createRoot(host);
  const navigate = vi.fn();
  const expired = () => {};
  const render = async (params: string) => act(async () => root.render(<Workflows
    agent="sample" params={new URLSearchParams(params)} navigate={navigate} onExpired={expired} works={[]} />));
  try {
    await render("");
    expect(host.querySelector("h1")?.textContent).toBe("1 个定时在等你确认");
    const rows = [...host.querySelectorAll<HTMLAnchorElement>(".template-list-row")];
    expect(rows.map(row => row.querySelector(".template-row-status")?.textContent)).toEqual(["待确认，未检查", "部分仓库暂停检查", "运行中", ""]);
    expect(rows.map(row => row.querySelector(".status-mark")?.getAttribute("data-attention"))).toEqual(["wait", "unsure", undefined, undefined]);
    expect(rows[2].querySelector(".template-row-status .sr-only")?.textContent).toBe("运行中");
    expect(rows[3].querySelector(".template-time")?.textContent).toBe("已停止");
    expect(rows[2].querySelector(".template-row-main small")?.textContent).toBe("事件与定时触发 · 群 发布协作");
    expect(rows.map(row => row.querySelector(".template-row-title small")?.textContent)).toEqual([undefined, "小林设定", undefined, undefined]);
    expect(rows[0].pathname).toBe("/a/sample/workflows/detail-mine");
    expect([...host.querySelectorAll('[role="tab"]')].map(el => el.textContent)).toEqual(["全部4", "定时4", "事件触发1"]);
    await render("kind=event&cursor=next");
    expect(host.querySelector("h1")?.textContent).toBe("已显示 1 个工作流");
    expect(host.querySelector(".access-pager")?.textContent).toBe("回到首页");
    expect(host.querySelectorAll(".template-list-row")).toHaveLength(1);
    expect(host.querySelector<HTMLAnchorElement>(".template-list-row")?.search).toBe("?cursor=next&kind=event");
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});


it("keeps burst visibility changes within one workflow refresh interval", async () => {
  vi.useFakeTimers();
  const http = vi.fn(async (url: string) =>
    String(url).includes("/mcp-workflows")
      ? new Response(null, { status: 404 })
      : Response.json({ items: [] }),
  );
  vi.stubGlobal("fetch", http);
  const workflowFeedCalls = () => http.mock.calls.filter(([url]) => String(url).endsWith("/workflows")).length;
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => root.render(<Workflows agent="sample" params={new URLSearchParams()}
      navigate={() => {}} onExpired={() => {}} works={[]} />));
    await act(async () => {
      for (let i = 0; i < 12; i++) {
        document.dispatchEvent(new Event("visibilitychange"));
        await vi.advanceTimersByTimeAsync(100);
      }
    });
    expect(workflowFeedCalls()).toBe(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(workflowFeedCalls()).toBe(2);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});
