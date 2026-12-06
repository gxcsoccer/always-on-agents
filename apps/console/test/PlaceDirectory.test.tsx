import { ApiError } from "../src/api";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { directoryFixtures } from "../../../test/fixtures/channel-directory";
import type { PlacesPage } from "../../../src/channel-directory-types";
import {
  directoryRetryAt,
  DirectoryNotice,
  DirectoryScope,
  PlaceView,
  useDirectoryPage,
} from "../src/PlaceDirectory";

const http = vi.fn<typeof fetch>();
const expired = vi.fn();
const first = vi.fn();
const next = vi.fn();
let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", http);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  http.mockReset();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
function Directory({ viewer, cursor }: { viewer: string; cursor?: string }) {
  const read = useDirectoryPage<PlacesPage>(
    viewer,
    "agents/test/places" + (cursor ? "?cursor=" + cursor : ""),
    expired,
  );
  return (
    <>
      {read.data?.items.map((p) => (
        <span key={p.id}>{p.name}</span>
      ))}
      <DirectoryScope read={read} />
      <DirectoryNotice read={read} cursor={cursor} first={first} next={next} />
    </>
  );
}
const ok = (body: unknown) => Response.json(body);
it("drops old place names on incomplete and failed reads and keeps the same pilot notice on an empty page", async () => {
  http.mockResolvedValueOnce(ok(directoryFixtures.severalGroups.places));
  await act(async () => root.render(<Directory viewer="member" />));
  expect(host.textContent).toContain("客户支持");
  http.mockResolvedValueOnce(
    ok({ ...directoryFixtures.unknownEligibility.places, items: [], nextCursor: "next" }),
  );
  await act(async () => {
    await vi.advanceTimersByTimeAsync(3_600_000);
  });
  expect(http).toHaveBeenCalledTimes(1);
  const hidden = vi.spyOn(document, "hidden", "get");
  async function leaveAndReturn(ms: number) {
    await act(async () => {
      hidden.mockReturnValue(true);
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(ms);
      hidden.mockReturnValue(false);
      document.dispatchEvent(new Event("visibilitychange"));
    });
  }
  await leaveAndReturn(2 * 60_000);
  expect(http).toHaveBeenCalledTimes(1);
  await leaveAndReturn(5 * 60_000);
  expect(http).toHaveBeenCalledTimes(2);
  hidden.mockRestore();
  expect(host.textContent).not.toContain("客户支持");
  expect(host.textContent).toContain("部分大群暂不在这里显示");
  expect(host.textContent).toContain("部分会话暂时无法确认");
  await act(async () =>
    Array.from(host.querySelectorAll("button"))
      .find((b) => b.textContent?.includes("下一页"))!
      .click(),
  );
  expect(next).toHaveBeenCalledWith("next");
  http.mockResolvedValueOnce(new Response(null, { status: 404 }));
  await act(async () => root.render(<Directory viewer="member" cursor="next" />));
  expect(host.textContent).toContain("返回会话首页");
  expect(host.textContent).not.toContain("部分大群");
});
it("discards a late page from the previous viewer", async () => {
  let finish!: (response: Response) => void;
  http.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  await act(async () => root.render(<Directory viewer="one" />));
  http.mockResolvedValueOnce(ok(directoryFixtures.noGroup.places));
  await act(async () => root.render(<Directory viewer="two" />));
  await act(async () => finish(ok(directoryFixtures.severalGroups.places)));
  expect(host.textContent).toContain("我的网页会话");
  expect(host.textContent).not.toContain("产品讨论");
});
it("limits the directory wait and ignores invalid Retry-After values", () => {
  const now = Date.UTC(2026, 11, 6);
  for (const [header, seconds] of [[null, 10], ["3.5", 10], ["forever", 10], ["9999", 60],
    [new Date(now + 7000).toUTCString(), 7]] as const) {
    expect(directoryRetryAt(new ApiError(429, "later", undefined, header), now)).toBe(now + seconds * 1000);
  }
});
it("starts a new wait on a second 429 and clears the notice on viewer switch", async () => {
  const limited = (seconds: number) => new Response("{}", { status: 429, headers: { "Retry-After": String(seconds) } });
  http.mockResolvedValueOnce(limited(1)).mockResolvedValueOnce(limited(4));
  await act(async () => root.render(<Directory viewer="one" />));
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  await act(async () => host.querySelector("button")!.click());
  expect(host.querySelector("button")!.textContent).toBe("4 秒后重试");
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  expect(host.querySelector("button")!.textContent).toBe("1 秒后重试");
  expect(host.querySelector("button")!.disabled).toBe(true);
  expect(host.querySelector('[role="alert"]')!.textContent).not.toContain("秒");
  http.mockResolvedValueOnce(ok({ items: [] }));
  await act(async () => root.render(<Directory viewer="two" />));
  expect(host.textContent).not.toContain("重试");
});
it("counts down the server delay and shows retry progress until the refetch finishes", async () => {
  http.mockResolvedValueOnce(new Response("{}", { status: 429, headers: { "Retry-After": "3" } }));
  await act(async () => root.render(<Directory viewer="member" />));
  const button = host.querySelector("button")!;
  expect(button.textContent).toBe("3 秒后重试");
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  expect(button.textContent).toBe("2 秒后重试");
  expect(button.disabled).toBe(true);
  await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
  expect(button.disabled).toBe(false);
  let finish!: (response: Response) => void;
  http.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  await act(async () => button.click());
  expect(button.textContent).toBe("正在重试…");
  expect(button.disabled).toBe(true);
  await act(async () => finish(ok(directoryFixtures.severalGroups.places)));
  expect(host.textContent).toContain("客户支持");
  expect(http).toHaveBeenCalledTimes(2);
});
it("requests bindings only for the visible handle and leaves group history read-only", async () => {
  const sample = directoryFixtures.severalGroups;
  const place = sample.bindings.items[0].place;
  http.mockResolvedValueOnce(ok({ ...sample.bindings, place }));
  await act(async () =>
    root.render(
      <PlaceView
        agent="test"
        viewer="member"
        placeId={place.id}
        navigation={null}
        expired={expired}
        unavailable={first}
      />,
    ),
  );
  await act(async () => {
    await vi.advanceTimersByTimeAsync(3_600_000);
  });
  expect(http.mock.calls.map(([url]) => url)).toEqual([
    "/v1/web/agents/test/bindings?place=" + place.id,
  ]);
  expect(host.querySelector("h1")?.textContent).toBe(place.name);
  expect(host.textContent).toContain("每周汇总");
  expect(host.textContent).toContain("这里暂未展示这个会话的历史消息。");
  expect(host.querySelector("textarea")).toBeNull();
});

it("opens a valid place with no bindings using its handle alone and drops its name on a later denial", async () => {
  const place = directoryFixtures.severalGroups.bindings.items[0].place;
  http.mockResolvedValueOnce(ok({ items: [], place }));
  await act(async () =>
    root.render(
      <PlaceView
        placeId={place.id}
        navigation={null}
        agent="test"
        viewer="member"
        expired={expired}
        unavailable={first}
      />,
    ),
  );
  expect(http.mock.calls.map(([url]) => url)).toEqual([
    "/v1/web/agents/test/bindings?place=" + place.id,
  ]);
  expect(host.querySelector("h1")?.textContent).toBe(place.name);
  expect(host.textContent).toContain("这里还没有可见的工作流");
  http.mockResolvedValueOnce(new Response(null, { status: 404 }));
  const hidden = vi.spyOn(document, "hidden", "get");
  try {
    await act(async () => {
      hidden.mockReturnValue(true);
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      hidden.mockReturnValue(false);
      document.dispatchEvent(new Event("visibilitychange"));
    });
  } finally {
    hidden.mockRestore();
  }
  expect(host.textContent).toContain("此会话暂时不可用");
  expect(host.textContent).not.toContain(place.name);
});
