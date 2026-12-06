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
    const row = host.querySelector(".workflow-row")!;
    expect(row.textContent).toContain("发送失败");
    expect(row.textContent).toContain("今天已用 " + (Number(tokens) * 10) + "%");
    expect(row.querySelectorAll(".status-mark")).toHaveLength(1);
    expect(row.querySelector("b .status-mark")?.parentElement?.textContent).toContain(marked);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
