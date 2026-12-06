import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { TimerDetail, TimerRepository } from "../../../src/workflow-types";
import { Workflows } from "../src/Workflows";

const detailRef = "a".repeat(64),
  itemRef = "b".repeat(64);
const repo: TimerRepository = {
  repo: "acme/click",
  state: "paused",
  next: "request_prompt",
  itemRef,
  firstPausedAt: 100,
  reason: "awaiting_confirmation",
  can: { resume: false },
  notice: "none",
  resume: null,
};
const timer: TimerDetail = {
  kind: "timer",
  id: "daily",
  detailRef,
  name: "每日检查",
  status: "active",
  isSetter: false,
  etag: "c".repeat(64),
  attention: "viewer",
  setter: null,
  read: {
    state: "all_paused",
    totalCount: 1,
    pausedCount: 1,
    firstPausedAt: 100,
    notice: "none",
    repositories: [repo],
  },
  schedule: { nextDueAt: null, repeatEverySeconds: 86400 },
  lastRun: null,
  recentRuns: [
    { at: 100, outcome: "delivered", run: null },
    { at: 99, outcome: "stopped", run: { scope: "web", turn_id: "r1" } },
  ],
};
it.each([true, false])(
  "opens a timer over the list using its visible detail, run references and source (visible=%s)",
  async (visible) => {
    const detail: TimerDetail = visible
      ? { ...timer, place: { id: "group", name: "开发群", channel: "feishu_group" } }
      : {
          ...timer,
          attention: "other",
          read: { ...timer.read, repositories: [{ ...repo, next: "wait_for_other" }] },
        };
    const http = vi.fn(async (path: string, init?: RequestInit) =>
      path.endsWith("/workflows")
        ? Response.json({ items: [detail] })
        : init?.method === "POST"
          ? Response.json({ state: "queued" }, { status: 202 })
          : Response.json(detail),
    );
    vi.stubGlobal("fetch", http);
    const measure = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockReturnValue(new DOMRect(0, 0, 1100, 860));
    const host = document.createElement("main");
    document.body.append(host);
    const root = createRoot(host),
      navigate = vi.fn();
    try {
      await act(async () =>
        root.render(
          <Workflows
            agent="acme"
            id={detailRef}
            params={new URLSearchParams("kind=timer")}
            navigate={navigate}
            onExpired={() => {}}
            works={[]}
          />,
        ),
      );
      const panel = host.querySelector<HTMLElement>('[data-template="detail"]')!;
      expect(host.querySelector('[data-template="list"]')).toBeTruthy();
      expect(panel.querySelector("h2")?.textContent).toContain(
        visible ? "待确认，未检查" : "仓库读取已暂停",
      );
      expect(document.activeElement).toBe(panel.querySelector(".template-detail-bar > span"));
      expect(panel.querySelector("section .detail-note")?.textContent?.trim()).toBe("1 个");
      expect(panel.textContent).toContain("这次运行的回复已送达。");
      expect(panel.textContent).not.toContain("没有写入");
      expect(panel.querySelectorAll("[data-timer-run]")).toHaveLength(2);
      expect(panel.querySelectorAll("[data-timer-run] a")).toHaveLength(1);
      expect(panel.querySelector("[data-timer-run] a")?.getAttribute("href")).toContain(
        "kind=timer&turn=r1&scope=web",
      );
      expect(panel.querySelector("footer a")?.getAttribute("href")).toBe(
        visible ? "/a/acme?place=group" : undefined,
      );
      const action = panel.querySelector<HTMLButtonElement>(
        ".template-head .detail-actions button",
      );
      if (visible) {
        await act(async () => action!.click());
        expect(http.mock.calls.filter(([_, init]) => init?.method === "POST")).toHaveLength(1);
        expect(panel.querySelector('[role="status"]')?.textContent).toContain("已请求发送");
      } else expect(action).toBeNull();
      await act(async () =>
        panel
          .querySelector<HTMLButtonElement>('[aria-label="关闭详情"]')!
          .dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
      );
      expect(navigate).toHaveBeenLastCalledWith("/a/acme/workflows?kind=timer");
    } finally {
      await act(async () => root.unmount());
      host.remove();
      measure.mockRestore();
      vi.unstubAllGlobals();
    }
  },
);
