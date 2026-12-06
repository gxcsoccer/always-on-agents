import { act } from "react";
import { createRoot } from "react-dom/client";
import { WorkflowIndex } from "../src/WorkflowList";
import { afterEach, expect, it, vi } from "vitest";
import type { TimerDetail, TimerRepository, WorkflowItem } from "../../../src/workflow-types";
import {
  readWorkflowDetail,
  readWorkflowListPage,
  readWorkflowPage,
  submitTimerRepositoryAction,
  timerRepositoryAction,
  workflowAttention,
  workflowDetailRef,
  type WorkflowPage,
} from "../src/workflow-feed";

const timer: TimerDetail = {
  kind: "timer",
  id: "daily",
  detailRef: "a".repeat(64),
  name: "每日发布巡检",
  status: "active",
  attention: "viewer",
  schedule: { nextDueAt: 900_000, repeatEverySeconds: 86_400 },
  isSetter: false,
  setter: null,
  lastRun: null,
  recentRuns: [],
  can: { stop: false },
  etag: "c".repeat(64),
  read: {
    state: "all_paused",
    totalCount: 1,
    pausedCount: 1,
    firstPausedAt: 100,
    notice: "delivered",
    incomplete: true,
    repositories: [
      {
        repo: "acme/click",
        state: "paused",
        reason: "awaiting_confirmation",
        firstPausedAt: 100,
        notice: "delivered",
        next: "reply_to_prompt",
        itemRef: "b".repeat(64),
        promptExpiresAt: 1_800_000_000_000,
        can: { resume: false },
        resume: null,
      },
    ],
  },
};

const freshSignal = () => new AbortController().signal;
function servePages(pages: WorkflowPage[]) {
  const http = vi.fn<typeof fetch>();
  for (const page of pages) http.mockResolvedValueOnce(Response.json(page));
  vi.stubGlobal("fetch", http);
  return http;
}
afterEach(() => vi.unstubAllGlobals());

it("continues through empty pages, retaining uncertainty and the next unconsumed cursor", async () => {
  const http = servePages([
    { items: [], nextCursor: "next+1", incomplete: true },
    { items: [], nextCursor: "next/2" },
    { items: [timer], nextCursor: "next3" },
  ]);
  const page = await readWorkflowPage("acme", null, freshSignal());
  expect(page).toEqual({ items: [timer], incomplete: true, nextCursor: "next3" });
  expect(http.mock.calls.map(([url]) => url)).toEqual([
    "/v1/web/agents/acme/workflows",
    "/v1/web/agents/acme/workflows?cursor=next%2B1",
    "/v1/web/agents/acme/workflows?cursor=next%2F2",
  ]);
});
it("fills the visible list across two-candidate timer pages and keeps incomplete access visible", async () => {
  const next = "timer." + "b".repeat(64);
  const http = servePages([
    { items: [timer], nextCursor: next }, { items: [{ ...timer, id: "second" }], incomplete: true },
  ]);
  const page = await readWorkflowListPage("acme", null, freshSignal());
  expect(page.items.map(item => item.id)).toEqual(["daily", "second"]);
  expect(page.incomplete).toBe(true);
  expect(http).toHaveBeenCalledTimes(2);
});

it.each([200, 503, 403])("renders the first visible rows while the continuation is pending (%i)", async status => {
  const stopped = { ...timer, status: "stopped" as const };
  const http = servePages([{ items: [stopped], nextCursor: "timer.second" }]);
  let finish!: (response: Response) => void;
  http.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(<WorkflowIndex agent="acme" params={new URLSearchParams()}
      navigate={vi.fn()} onExpired={vi.fn()} />));
    expect(host.querySelector("a")?.textContent).toContain(timer.name);
    expect(host.querySelector('[role="status"]')?.textContent).toContain("正在读取后续");
    expect(host.querySelector("h1")?.textContent).toBe("已显示 1 个工作流");
    expect(host.querySelector(".template-head p")).toBeNull();
    expect(host.textContent).not.toContain("类型筛选与计数仅含本页");
    expect(host.textContent).not.toContain("下一页");
    await act(async () => finish(Response.json(status === 200 ? {
      items: [{ ...stopped, detailRef: "second", name: "后续工作流" }], nextCursor: "events",
    } : {}, { status })));
    if (status === 200) {
      expect(host.querySelectorAll("a")).toHaveLength(2);
      expect(host.textContent).toContain("下一页");
      expect(host.querySelector("h1")?.textContent).toBe("已显示 2 个工作流");
      expect(host.querySelector(".template-head p")).toBeNull();
      expect(host.textContent).not.toContain("类型筛选与计数仅含本页");
    } else {
      expect(host.querySelector('[role="alert"]')).not.toBeNull();
      if (status === 503) {
        expect(host.querySelector("h1")?.textContent).toBe("已显示 1 个工作流");
        expect(host.querySelector(".template-head p")).toBeNull();
        expect(host.textContent).toContain("类型筛选与计数仅含本页");
      }
      expect(host.querySelectorAll("a")).toHaveLength(status === 403 ? 0 : 1);
    }
  } finally {
    await act(async () => root.unmount());
  }
});

it.each([
  { incomplete: true, cursor: "", title: "已显示 1 个工作流" },
  { incomplete: false, cursor: "last", title: "已显示 1 个工作流" },
  { incomplete: false, cursor: "", title: "工作流均已停止" },
])("limits status conclusions to a complete first page ($incomplete, $cursor)", async ({ incomplete, cursor, title }) => {
  servePages([{ items: [{ ...timer, status: "stopped" }], ...(incomplete && { incomplete: true }) }]);
  const host = document.createElement("div"), root = createRoot(host);
  try {
    await act(async () => root.render(<WorkflowIndex agent="acme" params={new URLSearchParams(cursor ? { cursor } : {})}
      navigate={vi.fn()} onExpired={vi.fn()} />));
    expect(host.querySelector("h1")?.textContent).toBe(title);
    const summary = host.querySelector(".template-head p")?.textContent;
    expect(summary).toBe(incomplete || cursor ? undefined : "1 个已停止。");
  } finally {
    await act(async () => root.unmount());
  }
});

it("keeps the complete workflow page and its cursor after a poll or retry fails on page two", async () => {
  vi.useFakeTimers();
  const next = "events";
  const http = servePages([
    { items: [timer], nextCursor: "timer.initial" },
    { items: [{ ...timer, detailRef: "second", name: "已显示的后续工作流" }], nextCursor: next },
  ]);
  const host = document.createElement("div"), root = createRoot(host);
  const navigate = vi.fn();
  const failContinuation = () => http
    .mockResolvedValueOnce(Response.json({ items: [{ ...timer, name: "未完成的更新" }], nextCursor: "timer.failed" }))
    .mockResolvedValueOnce(Response.json({}, { status: 503 }));
  try {
    await act(async () => root.render(<WorkflowIndex agent="acme" params={new URLSearchParams()} navigate={navigate} onExpired={vi.fn()} />));
    expect(host.textContent).toContain("已显示的后续工作流");
    failContinuation();
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("未能全部更新");
    expect(host.textContent).toContain("已显示的后续工作流");
    failContinuation();
    await act(async () => host.querySelector<HTMLButtonElement>('[role="alert"] button')!.click());
    expect(host.textContent).toContain("已显示的后续工作流");
    expect(host.textContent).not.toContain("未完成的更新");
    await act(async () => [...host.querySelectorAll("button")].find(b => b.textContent === "下一页")!.click());
    expect(navigate).toHaveBeenCalledWith("/a/acme/workflows?cursor=" + next);
  } finally {
    await act(async () => root.unmount());
    vi.useRealTimers();
  }
});

it("shows a retryable error when an empty first page has a failed continuation", async () => {
  const http = servePages([{ items: [], nextCursor: "timer.failed" }]);
  http.mockResolvedValueOnce(Response.json({}, { status: 503 }));
  const host = document.createElement("div"), root = createRoot(host);
  try {
    await act(async () => root.render(<WorkflowIndex agent="acme" params={new URLSearchParams()} navigate={vi.fn()} onExpired={vi.fn()} />));
    expect(host.querySelector("h1")?.textContent).toBe("暂时无法查看工作流");
    expect(host.querySelector('[role="alert"] button')).not.toBeNull();
    expect(host.textContent).not.toContain("本页没有工作流");
    expect(host.textContent).not.toContain("下一页");
    http.mockResolvedValueOnce(Response.json({ items: [timer] }));
    await act(async () => host.querySelector<HTMLButtonElement>('[role="alert"] button')!.click());
    expect(host.querySelector("a")?.textContent).toContain(timer.name);
  } finally {
    await act(async () => root.unmount());
  }
});

it("ignores a late continuation from a previous workspace", async () => {
  const http = servePages([{ items: [timer], nextCursor: "timer.more" }]);
  let finish!: (r: Response) => void;
  http.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockResolvedValueOnce(Response.json({ items: [] }));
  const host = document.createElement("div");
  const root = createRoot(host), navigate = vi.fn(), onExpired = vi.fn();
  const show = (agent: string) => act(async () => root.render(<WorkflowIndex agent={agent}
    params={new URLSearchParams()} navigate={navigate} onExpired={onExpired} />));
  try {
    await show("acme");
    expect(host.textContent).toContain(timer.name);
    await show("other");
    expect(http.mock.calls[1][1]?.signal?.aborted).toBe(true);
    await act(async () => finish(Response.json({ items: [timer] })));
    expect(host.textContent).toContain("还没有工作流");
    expect(host.textContent).not.toContain(timer.name);
  } finally {
    await act(async () => root.unmount());
  }
});

it("leaves the next timer page unopened after the list fills", async () => {
  const next = "timer." + "d".repeat(64);
  const http = servePages([{ items: Array.from({ length: 20 }, (_, i) => ({ ...timer, id: String(i) })), nextCursor: next }]);
  expect((await readWorkflowListPage("acme", null, freshSignal())).nextCursor).toBe(next);
  expect(http).toHaveBeenCalledTimes(1);
});

it.each([readWorkflowPage, readWorkflowListPage])("bounds consecutive invisible pages and resumes at the unconsumed cursor", async (read) => {
  const pages = Array.from({ length: 10 }, (_, i) => ({ items: [], nextCursor: "timer." + (i + 1) }));
  const http = servePages([...pages, { items: [timer] }]);
  const page = await read("acme", null, freshSignal());
  expect(http).toHaveBeenCalledTimes(10);
  expect(page).toEqual({ items: [], nextCursor: "timer.10", ...(read === readWorkflowPage ? { incomplete: true } : { requestLimitReached: true }) });
  expect(await read("acme", page.nextCursor!, freshSignal())).toEqual({ items: [timer] });
  expect(http.mock.calls.at(-1)?.[0]).toBe("/v1/web/agents/acme/workflows?cursor=timer.10");
});

it("shares one request budget across visible and invisible timer candidate pages", async () => {
  const pages = Array.from({ length: 10 }, (_, i) => ({
    items: i === 0 || i === 9 ? [{ ...timer, id: String(i) }] : [], nextCursor: "timer." + (i + 1),
  }));
  const http = servePages(pages);
  const page = await readWorkflowListPage("acme", null, freshSignal());
  expect(http).toHaveBeenCalledTimes(10);
  expect(page.items.map(row => row.id)).toEqual(["0", "9"]);
  expect(page.nextCursor).toBe("timer.10");
  expect(page.incomplete).toBeUndefined();
});

it("rejects a non-advancing cursor even on nonempty timer pages", async () => {
  const next = "timer." + "d".repeat(64);
  servePages([{ items: [timer], nextCursor: next }]);
  await expect(readWorkflowListPage("acme", next, freshSignal())).rejects.toThrow("分页");
});
it.each([{}, { incomplete: true as const }])(
  "preserves the terminal empty result %o",
  async (flags) => {
    const page = { items: [], ...flags };
    const http = servePages([page]);
    expect(await readWorkflowPage("acme", "last", freshSignal())).toEqual(page);
    expect(http).toHaveBeenCalledTimes(1);
  },
);
it("stops on a repeated empty-page cursor or cancellation", async () => {
  const http = servePages([{ items: [], nextCursor: "last" }]);
  await expect(readWorkflowPage("acme", "last", freshSignal())).rejects.toThrow("分页");
  await expect(readWorkflowPage("acme", null, AbortSignal.abort())).rejects.toThrow();
  expect(http).toHaveBeenCalledTimes(1);
});
it("reads an off-page timer directly with its scoped ref and preserves the visible snapshot", async () => {
  const http = vi.fn<typeof fetch>().mockResolvedValue(Response.json(timer));
  vi.stubGlobal("fetch", http);
  const ref = workflowDetailRef(timer);
  const detail = await readWorkflowDetail("acme", ref, freshSignal());
  expect(http.mock.calls.map(([url]) => url)).toEqual([
    "/v1/web/agents/acme/workflows/" + timer.detailRef,
  ]);
  expect(detail).toEqual(timer);
});
it("uses the list attention hint directly, including a missing hint and explicit null", () => {
  const event: WorkflowItem = {
    id: "event",
    name: "发布",
    playbook: "",
    status: "active",
    generation: 1,
    scope: { kind: "chat", id: "group", name: "发布" },
    createdBy: { memberId: "member" },
    limits: { dailyTokens: 0, hopLimit: 1, windowMs: 1000 },
    usageToday: { tokens: 0, turns: 0 },
    trigger: { kind: "event", events: [] },
    runsAs: { kind: "public" },
    can: { stop: false },
  };
  expect(workflowAttention(event)).toBe("other");
  expect(workflowAttention({ ...timer, attention: null })).toBeNull();
  expect(workflowAttention({ ...timer, attention: "other" })).toBe("other");
  expect(workflowAttention({ ...timer, attention: "viewer" })).toBe("viewer");
});
const row = timer.read.repositories[0];
const facts = { itemRef: "d".repeat(64), basis: "public" as const, repoId: 91 };
const native: TimerRepository = { ...row, next: "resume_here", resume: facts };
const detailWith = (repo: TimerRepository): TimerDetail => ({
  ...timer,
  read: { ...timer.read, repositories: [repo] },
});
const post = (repo = row, intent: "request-prompt" | "resume" = "request-prompt") =>
  submitTimerRepositoryAction(
    "acme",
    detailWith(repo),
    repo.repo,
    intent,
    "one-user-attempt",
    freshSignal(),
  );

it.each(["wait_for_delivery", "wait_for_access", "wait_for_other", null] as const)(
  "offers no mutation when the server says %s even with visible handles",
  async (next) => {
    const http = servePages([]);
    const waiting = { ...native, can: { resume: true }, next };
    expect(timerRepositoryAction(waiting)).toBeNull();
    await expect(post(waiting)).rejects.toThrow("当前记录");
    expect(http).not.toHaveBeenCalled();
  },
);
it.each(["reply_to_prompt", "request_prompt"] as const)(
  "can request a fresh chat prompt for %s",
  async (next) => {
    const http = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => Response.json({ state: "queued" }, { status: 202 }));
    vi.stubGlobal("fetch", http);
    const prompt = { ...native, next };
    expect(timerRepositoryAction(prompt)).toEqual({ kind: "request-prompt", itemRef: row.itemRef });
    expect(await post(prompt)).toBe("queued");
    expect(await post(prompt)).toBe("queued");
    expect(http).toHaveBeenCalledTimes(2);
    for (const [url, init] of http.mock.calls) {
      expect(url).toBe(
        "/v1/web/agents/acme/workflows/" +
          timer.detailRef +
          "/timer-reads/" +
          row.itemRef +
          "/request-prompt",
      );
      expect(init).toMatchObject({
        method: "POST",
        body: "{}",
        headers: {
          "If-Match": '"' + timer.etag + '"',
          "Idempotency-Key": "one-user-attempt",
          "X-AOA-Web": "1",
        },
      });
    }
    await expect(post(prompt, "resume")).rejects.toThrow("当前记录");
    await expect(post({ ...prompt, itemRef: undefined })).rejects.toThrow("当前记录");
    expect(http).toHaveBeenCalledTimes(2);
  },
);
it("submits native resume only with matching next and explicit repository facts", async () => {
  const http = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ state: "resumed" }));
  vi.stubGlobal("fetch", http);
  expect(timerRepositoryAction(native)).toEqual({ kind: "resume", itemRef: facts.itemRef, facts });
  expect(await post(native, "resume")).toBe("resumed");
  expect(http.mock.calls[0][0]).toBe(
    "/v1/web/agents/acme/workflows/" +
      timer.detailRef +
      "/timer-reads/" +
      facts.itemRef +
      "/resume",
  );
  await expect(post(native)).rejects.toThrow("当前记录");
  await expect(post({ ...native, resume: null }, "resume")).rejects.toThrow("当前记录");
  await expect(
    submitTimerRepositoryAction("acme", timer, "unlisted", "request-prompt", "k", freshSignal()),
  ).rejects.toThrow("当前记录");
  expect(http).toHaveBeenCalledTimes(1);
});
it.each([
  [200, "queued"],
  [202, "delivered"],
  [200, "resumed"],
] as const)(
  "does not report a successful prompt for an unexpected %i/%s receipt",
  async (status, state) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ state }, { status })));
    await expect(post()).rejects.toThrow("暂时无法确认操作结果");
  },
);
it.each([403, 404, 409, 412, 503])(
  "returns status %i without issuing another request",
  async (status) => {
    const http = vi.fn().mockResolvedValue(Response.json({}, { status }));
    vi.stubGlobal("fetch", http);
    await expect(post()).rejects.toMatchObject({ status, retryAt: undefined });
    expect(http).toHaveBeenCalledTimes(1);
  },
);
const now = Date.UTC(2026, 11, 5, 12);
it.each([
  ["37", undefined, now + 37_000],
  ["0", undefined, now],
  [new Date(now + 13_000).toUTCString(), undefined, now + 13_000],
  ["5", now + 20_000, now + 20_000],
  [undefined, now + 9000, now + 9000],
  ["1.5", undefined, undefined],
  ["-1", undefined, undefined],
  ["later", undefined, undefined],
  [undefined, undefined, undefined],
] as const)(
  "propagates the real retry deadline for header %s and body %s",
  async (header, retry_at, expected) => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      const http = vi.fn().mockResolvedValue(
        Response.json(
          { retry_at },
          {
            status: 429,
            headers: header === undefined ? {} : { "Retry-After": header },
          },
        ),
      );
      vi.stubGlobal("fetch", http);
      await expect(post()).rejects.toMatchObject({ status: 429, retryAt: expected });
      expect(http).toHaveBeenCalledTimes(1);
    } finally {
      clock.mockRestore();
    }
  },
);
