import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useWorkFeed, WorkView } from "../src/WorkFeed";

const expired = vi.fn();
const fetcher = vi.fn<typeof fetch>();
let host: HTMLElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", fetcher);
  host = document.createElement("main");
  root = createRoot(host);
});
afterEach(async () => {
  await act(() => root.unmount());
  vi.resetAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it.each(["已完成", "失败", "已取消", "失去联系"])("finishes the grace reads after %s, then reads again on the next visit", async finalState => {
  let state = "待确认";
  fetcher.mockImplementation(async () => Response.json({ id: "one", title: "核对构建", state, steps: [], replies: [] }));
  const visit = (id: string) => act(() => root.render(<WorkView agent="acme" id={id} navigation={null}
    all={vi.fn()} chat={vi.fn()} onExpired={expired} pane="过程" selectPane={vi.fn()} />));
  await visit("one");
  expect(host.textContent).toContain("核对构建");
  state = finalState;
  await act(() => vi.advanceTimersByTimeAsync(5_000));
  expect(fetcher).toHaveBeenCalledTimes(2);
  await act(() => vi.advanceTimersByTimeAsync(10_000));
  expect(fetcher).toHaveBeenCalledTimes(4);
  await act(() => vi.advanceTimersByTimeAsync(60_000));
  await act(() => document.dispatchEvent(new Event("visibilitychange")));
  expect(fetcher).toHaveBeenCalledTimes(4);
  await visit("two");
  await visit("one");
  expect(fetcher).toHaveBeenCalledTimes(6);
});

it("reads configuration once per visit, defers a hidden first read and supports explicit retry", async () => {
  let hidden = true;
  const visibility = vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
  function Config({ path }: { path: string | null }) {
    const feed = useWorkFeed(path, expired, undefined, false);
    return <button onClick={feed.refresh}>{feed.error || "重读"}</button>;
  }
  const visit = (path: string | null) => act(() => root.render(<Config path={path} />));
  const config = "agents/acme/identity/oauth/feishu/config";
  try {
    fetcher.mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockImplementation(async () => Response.json({}));
    await visit(config);
    expect(fetcher).not.toHaveBeenCalled();
    hidden = false;
    await act(() => document.dispatchEvent(new Event("visibilitychange")));
    expect(fetcher).toHaveBeenCalledTimes(1);
    await act(() => vi.advanceTimersByTimeAsync(10));
    await act(() => document.dispatchEvent(new Event("visibilitychange")));
    expect(fetcher).toHaveBeenCalledTimes(1);
    await act(() => host.querySelector("button")!.click());
    expect(fetcher).toHaveBeenCalledTimes(2);
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    await act(() => document.dispatchEvent(new Event("visibilitychange")));
    expect(fetcher).toHaveBeenCalledTimes(2);
    await visit(null);
    await visit(config);
    expect(fetcher).toHaveBeenCalledTimes(3);
  } finally {
    visibility.mockRestore();
  }
});

it("shows the delivered summary and the later trace without reopening terminal work", async () => {
  const work = { id: "one", title: "核对构建", state: "已完成", replies: [], steps: [] };
  const delivered = { id: "result", label: "结果", actor: "执行器", text: "任务结束", at: 1, summary: "十二项检查全部通过" };
  fetcher.mockResolvedValueOnce(Response.json(work))
    .mockResolvedValueOnce(Response.json({ ...work, steps: [delivered] }))
    .mockResolvedValueOnce(Response.json({ ...work, steps: [delivered], trace: [
      { id: "delivery", name: "outbox.web.deliver", state: "ok", start: 1, duration: 10 },
    ] }));
  const visit = (pane: string) => act(() => root.render(<WorkView agent="acme" id="one" navigation={null}
    all={vi.fn()} chat={vi.fn()} onExpired={expired} pane={pane} selectPane={vi.fn()} />));
  await visit("过程");
  expect(host.textContent).not.toContain(delivered.summary);
  await act(() => vi.advanceTimersByTimeAsync(5000));
  expect(host.textContent).toContain(delivered.summary);
  await visit("链路");
  expect(host.textContent).not.toContain("发送网页回复");
  await act(() => vi.advanceTimersByTimeAsync(5000));
  expect(host.textContent).toContain("发送网页回复");
  await act(() => vi.advanceTimersByTimeAsync(60_000));
  expect(fetcher).toHaveBeenCalledTimes(3);
});

it("bounds failing grace reads and lets the viewer explicitly retry the open work", async () => {
  const work = { id: "one", title: "核对构建", state: "已完成", steps: [], replies: [] };
  fetcher.mockResolvedValueOnce(Response.json(work))
    .mockImplementation(async () => new Response(null, { status: 503 }));
  await act(() => root.render(<WorkView agent="acme" id="one" navigation={null} all={vi.fn()}
    chat={vi.fn()} onExpired={expired} pane="过程" selectPane={vi.fn()} />));
  await act(() => vi.advanceTimersByTimeAsync(60_000));
  expect(fetcher).toHaveBeenCalledTimes(3);
  const retry = host.querySelector<HTMLButtonElement>('[role="alert"] button');
  expect(retry?.textContent).toBe("重试");
  fetcher.mockResolvedValueOnce(Response.json(work));
  await act(() => retry!.click());
  expect(fetcher).toHaveBeenCalledTimes(4);
  expect(host.querySelector('[role="alert"]')).toBeNull();
});
