import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { TimerDetail, TimerRepository, WorkflowDetail } from "../../../src/workflow-types";
import { App } from "../src/main";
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
  can: { stop: false },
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
        const source = panel.querySelector<HTMLAnchorElement>("footer a")!;
        const modified = new MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true });
        expect(source.dispatchEvent(modified)).toBe(true);
        expect(navigate).not.toHaveBeenCalled();
        await act(async () => source.click());
        expect(navigate).toHaveBeenLastCalledWith("/a/acme?place=group");
        await act(async () => action!.click());
        expect(http.mock.calls.filter(([_, init]) => init?.method === "POST")).toHaveLength(1);
        expect(panel.querySelector('[role="status"]')?.textContent).toContain("送达后，请在群「开发群」回复。");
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

const secondRef = "d".repeat(64);
const origin = "/a/acme/workflows";
const first = { ...timer, place: { id: "group", name: "开发群", channel: "feishu_group" as const } };
const second: TimerDetail = {
  ...first, id: "another", detailRef: secondRef, name: "第二个定时",
  read: { ...first.read, state: "partly_paused", totalCount: 2, repositories: [
    repo, { repo: "acme/docs", state: "normal", next: null, reason: null, notice: "none", firstPausedAt: null, can: { resume: false }, resume: null },
  ] },
  recentRuns: [{ at: 98, outcome: "answered", run: { turn_id: "r2", scope: "web" } }],
};

const eventWorkflow: WorkflowDetail = {
  id: "f".repeat(64), name: "检查 CI 结果", playbook: "", status: "active", generation: 1, etag: "v1",
  scope: { kind: "chat", id: "release", name: "发布群" }, createdBy: { memberId: "m" },
  limits: { dailyTokens: 1000, hopLimit: 2, windowMs: 1000 }, usageToday: { tokens: 0, turns: 0 },
  trigger: { kind: "event", events: ["check_run"] }, runsAs: { kind: "public" }, can: { stop: false },
  recentTurns: [{ at: 100, trigger: "check_run", tokens: null, outcome: "merged", workId: null,
    run: { turn_id: "event1", scope: "release" } }],
};

it("polls works at five seconds for chat, the work list and linked runs, and at sixty for sidebar-only views", async () => {
  const base = "/a/acme";
  history.replaceState(null, "", base + "/workflows");
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const digest = vi.spyOn(crypto.subtle, "digest").mockResolvedValue(new ArrayBuffer(32));
  let worksReads = 0;
  vi.stubGlobal("fetch", async (input: string) => {
    const url = new URL(input, "http://fixture.invalid");
    const path = url.pathname.replace("/v1/web/agents/acme/", "");
    if (url.pathname.endsWith("/session")) return Response.json({ email: "viewer@example.invalid", agents: [{ id: "acme", name: "Acme", role: "member" }] });
    if (path === "works" && !url.search) { worksReads++; return Response.json({ works: [] }); }
    if (path === "workflows") return Response.json({ items: [eventWorkflow] });
    if (path === "workflows/" + eventWorkflow.id) return Response.json(eventWorkflow);
    if (path === "places") return Response.json({ channels: [] });
    if (path === "messages") return Response.json({ messages: [], more: false });
    return Response.json({}, { status: 404 });
  });
  const host = document.createElement("div"), root = createRoot(host);
  const visit = (path: string) => act(async () => {
    history.pushState(null, "", base + path);
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
  async function expectPoll(interval: number) {
    const start = worksReads;
    await act(() => vi.advanceTimersByTimeAsync(interval - 1));
    expect(worksReads).toBe(start);
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(worksReads).toBe(start + 1);
  }
  try {
    await act(async () => root.render(<App />));
    expect(worksReads).toBeGreaterThan(0);
    await expectPoll(60_000);
    await visit("");
    await expectPoll(5_000);
    await visit("/works");
    await expectPoll(5_000);
    const workflow = "/workflows/" + eventWorkflow.id;
    await visit(workflow + "?turn=event1&scope=release");
    await expectPoll(5_000);
    await visit(workflow);
    await expectPoll(60_000);
  } finally {
    await act(async () => root.unmount());
    history.replaceState(null, "", "/");
    digest.mockRestore();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

async function walk(initial: string, run: (view: {
  host: HTMLElement;
  navigation: ReturnType<typeof vi.fn>;
  requests: { path: string; method: string }[];
}) => Promise<void>, failure?: number) {
  const host = document.createElement("main");
  document.body.append(host);
  const root = createRoot(host);
  const measure = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect")
    .mockReturnValue(new DOMRect(0, 0, 1100, 860));
  const requests: { path: string; method: string }[] = [];
  const expired = vi.fn();
  const navigation = vi.fn((path: string) => render(path));
  function render(address: string) {
    const url = new URL(address, "http://localhost");
    root.render(<Workflows agent="acme" params={url.searchParams} id={url.pathname.split("/")[4]}
      navigate={navigation} onExpired={expired} works={[]} />);
  }
  vi.stubGlobal("fetch", vi.fn(async (address: string, init?: RequestInit) => {
    const url = new URL(address, "http://localhost");
    const route = url.pathname.split("/acme/")[1];
    const method = init?.method ?? "GET";
    requests.push({ path: route, method });
    if (method === "POST") return Response.json({}, { status: failure ?? 202 });
    if (route === "workflows") return Response.json({ items: [first, second, eventWorkflow] });
    if (route === "workflows/" + eventWorkflow.id) return Response.json(eventWorkflow);
    if (route === "workflows/" + first.detailRef) return Response.json(first);
    if (route === "workflows/" + second.detailRef) return Response.json(second);
    if (["runs/r1", "runs/r3", "runs/event1", "runs/event2"].includes(route)) {
      const merged = route === "runs/r1" || route === "runs/event1";
      return Response.json({
        turn_id: route.split("/")[1], scope: url.searchParams.get("scope"), started_at: 99, ended_at: 101,
        outcome: merged ? "merged" : "answered", reason_code: merged ? "merged" : "answered",
        ...(merged && { merged_into: route === "runs/event1" ? "event2" : "r3" }), title: "一次运行", revision: 1, can: { stop: false },
        origin: { kind: "timer" }, steps: [], deliveries: [], not_reached: [],
      });
    }
    return Response.json({}, { status: 404 });
  }));
  try {
    await act(async () => render(initial));
    await run({ host, navigation, requests });
  } finally {
    await act(async () => root.unmount());
    host.remove();
    measure.mockRestore();
    vi.unstubAllGlobals();
  }
}

it.each(["turn=r2&scope=web", "turn=r1&scope=other", "turn=r3&scope=web", "turn=r1"])(
  "replaces an unverified run URL without requesting that run (%s)", async query => {
    const path = origin + "/" + first.detailRef + "?kind=timer";
    await walk(path + "&" + query, async ({ host, navigation, requests }) => {
      expect(navigation).toHaveBeenLastCalledWith(path, true);
      expect(host.querySelector("[data-timer-run]")).toBeTruthy();
      expect(requests.filter(r => r.path.startsWith("runs/"))).toEqual([]);
    });
  },
);

it("follows a server-projected merge and clears the nested run when switching timers", async () => {
  const path = origin + "/" + first.detailRef + "?kind=timer";
  await walk(path + "&turn=r1&scope=web", async ({ host, navigation, requests }) => {
    const merged = [...host.querySelectorAll("button")].find(b => b.textContent === "查看合并后的处理");
    expect(merged).toBeTruthy();
    await act(async () => merged!.click());
    expect(navigation).toHaveBeenLastCalledWith(path + "&turn=r3&scope=web&via=r1", true);
    expect(requests.some(r => r.path === "runs/r3")).toBe(true);
    const next = host.querySelector<HTMLAnchorElement>(`a[href*="${secondRef}"]`)!;
    expect(next.getAttribute("href")).toBe(origin + "/" + secondRef + "?kind=timer");
    await act(async () => next.click());
    const panel = host.querySelector("[data-template=detail]");
    expect(panel?.textContent).toContain("第二个定时");
    const calm = [...panel!.querySelectorAll("code")].find(code => code.textContent === "acme/docs");
    expect(calm?.parentElement?.textContent).toBe("acme/docs");
    expect(panel?.textContent).not.toContain("正常");
    expect(host.querySelector("[data-timer-run]")).toBeTruthy();
  });
});

it.each([
  [403, "当前无法执行"], [404, "当前无法执行"], [409, "状态已变化"],
  [412, "状态已变化"], [503, "暂时无法确认"],
] as const)("keeps a failed operation visible after the detail reloads (%i)", async (status, reason) => {
  await walk(origin + "/" + first.detailRef, async ({ host, requests }) => {
    const action = host.querySelector<HTMLButtonElement>(".template-head .detail-actions button")!;
    await act(async () => action.click());
    expect(host.querySelector("[data-template=detail] [role=alert]")?.textContent).toContain(reason);
    expect(requests.filter(r => r.path === "workflows/" + first.detailRef)).toHaveLength(2);
  }, status);
});


it.each(["turn=r1&scope=web", "turn=r1&scope=release", "turn=event1&scope=web", "turn=event1", "turn=event2&scope=release"])(
  "clears a foreign or incomplete event run reference before fetching any run (%s)", async query => {
    const path = origin + "/" + eventWorkflow.id + "?kind=event";
    await walk(path + "&" + query, async ({ host, navigation, requests }) => {
      expect(navigation).toHaveBeenLastCalledWith(path, true);
      expect(host.textContent).toContain(eventWorkflow.name);
      expect(host.querySelector("[data-template=detail]")).toBeNull();
      expect(requests.filter(r => r.path.startsWith("runs/"))).toEqual([]);
    });
  },
);

it("opens a verified event run and follows its server-projected merged run", async () => {
  const path = origin + "/" + eventWorkflow.id + "?kind=event";
  await walk(path + "&turn=event1&scope=release", async ({ host, navigation, requests }) => {
    const panel = host.querySelector("[data-template=detail]");
    expect(panel?.textContent).toContain(eventWorkflow.name);
    const split = host.querySelector(".run-layout[data-open]");
    expect(split?.querySelector(":scope > .workspace > .workspace-toolbar")).toBeTruthy();
    expect(panel?.parentElement).toBe(split);
    const next = [...host.querySelectorAll("button")].find(button => button.textContent === "查看合并后的处理");
    expect(next).toBeTruthy();
    await act(async () => next!.click());
    expect(navigation).toHaveBeenLastCalledWith(path + "&turn=event2&scope=release&via=event1", true);
    expect(requests.filter(r => r.path.startsWith("runs/")).map(r => r.path))
      .toEqual(["runs/event1", "runs/event2"]);
  });
});

it.each([
  [first.detailRef, "web", "r1", "r3"],
  [eventWorkflow.id, "release", "event1", "event2"],
])("restores a merged run after a cold open and preserves its history entry when closed (%s)", async (id, scope, source, target) => {
  const path = origin + "/" + id;
  await walk(path + "?" + new URLSearchParams({ turn: target, scope, via: source }), async ({ host, requests, navigation }) => {
    expect(requests.filter(row => row.path.startsWith("runs/")).map(row => row.path)).toEqual(["runs/" + source, "runs/" + target]);
    expect(host.querySelector(".detail-records")).not.toBeNull();
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="关闭详情"]')!.click());
    expect(navigation.mock.calls.at(-1)).toEqual([path]);
  });
});

it("discards an incorrect merge destination after reading only the verified origin", async () => {
  const path = origin + "/" + eventWorkflow.id;
  await walk(path + "?turn=unrelated&scope=release&via=event1", async ({ requests, navigation }) => {
    expect(requests.filter(row => row.path.startsWith("runs/")).map(row => row.path)).toEqual(["runs/event1"]);
    expect(navigation).toHaveBeenLastCalledWith(path, true);
  });
});

it.each([false, true])("distinguishes unrecorded repositories from incomplete verification (incomplete=%s)", async incomplete => {
  const detail = { ...timer, instruction: "完整任务指令 m33", read: {
    ...timer.read, state: "normal", repositories: [], totalCount: 0, pausedCount: 0, incomplete,
  } };
  vi.stubGlobal("fetch", vi.fn(async (path: string) => Response.json(path.endsWith("/workflows") ? { items: [timer] } : detail)));
  const host = document.createElement("main");
  document.body.append(host);
  const measure = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 1100, 860));
  const root = createRoot(host);
  try {
    await act(async () => root.render(<Workflows agent="acme" id={detailRef} params={new URLSearchParams()}
      navigate={vi.fn()} onExpired={() => {}} works={[]} />));
    const panel = host.querySelector<HTMLElement>('[data-template="detail"]')!;
    expect(panel.textContent).toContain(incomplete ? "暂无可显示的仓库。" : "我没有记下这个定时会读哪些仓库。");
    expect(panel.textContent?.includes("仅列出当前可确认的仓库。")).toBe(incomplete);
    const disclosure = panel.querySelector<HTMLDetailsElement>("details")!;
    expect(disclosure.open).toBe(false);
    expect(disclosure.querySelector("summary")?.textContent).toBe("完整执行指令");
    disclosure.querySelector("summary")!.click();
    expect(disclosure.open).toBe(true);
    expect(disclosure.textContent).toContain(detail.instruction);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    measure.mockRestore();
    vi.unstubAllGlobals();
  }
});
