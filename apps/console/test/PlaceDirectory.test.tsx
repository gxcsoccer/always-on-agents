import { ApiError } from "../src/api";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { directoryFixtures } from "../../../test/fixtures/channel-directory";
import type { PlacesPage } from "../../../src/channel-directory-types";
import {
  directoryQuotaSnapshot,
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
function Directory({ viewer, cursor, agent = "test" }: { viewer?: string; cursor?: string; agent?: string }) {
  const read = useDirectoryPage<PlacesPage>(
    viewer,
    "agents/" + agent + "/places" + (cursor ? "?cursor=" + cursor : ""),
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
const quota = () => Response.json({ error: "directory_viewer_quota" }, { status: 429 });
const visible = () => ok({ ...directoryFixtures.severalGroups.places, incomplete: true });
async function retryRead(response: Response) {
  http.mockResolvedValueOnce(response);
  const button = Array.from(host.querySelectorAll("button")).find(b => b.textContent === "重试" && !b.disabled);
  expect(button).toBeDefined();
  await act(async () => button!.click());
}

it.each([
  [429, "directory_proof_limited"], [429, "unknown"], [401, "unauthorized"], [403, "forbidden"],
  [404, "unavailable"], [503, "temporarily_unavailable"],
] as const)("keeps the identical places page on quota and clears it on %s %s", async (status, error) => {
  http.mockResolvedValueOnce(visible());
  await act(async () => root.render(<Directory viewer="member" />));
  await retryRead(quota());
  expect(host.textContent).toContain("客户支持");
  expect(host.textContent).toContain("次数已达上限");
  await act(async () => { await vi.advanceTimersByTimeAsync(11_000); });
  await retryRead(Response.json({ error }, { status }));
  expect(host.textContent).not.toContain("客户支持");
});

it("expires a retained list without a request; another quota refusal cannot extend its original deadline", async () => {
  http.mockResolvedValueOnce(visible());
  await act(async () => root.render(<Directory viewer="member" />));
  await retryRead(quota());
  await act(async () => { await vi.advanceTimersByTimeAsync(299_999); });
  await retryRead(quota());
  expect(host.textContent).toContain("客户支持");
  const requests = http.mock.calls.length;
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(host.textContent).not.toContain("客户支持");
  expect(http).toHaveBeenCalledTimes(requests);
  expect(host.textContent).toContain("次数已达上限");
});

it("clears an already stale success on the first quota refusal", async () => {
  http.mockResolvedValueOnce(visible());
  await act(async () => root.render(<Directory viewer="member" />));
  await act(async () => { await vi.advanceTimersByTimeAsync(300_000); });
  await retryRead(quota());
  expect(host.textContent).not.toContain("客户支持");
});

it("cannot copy another request key's snapshot into a quota response", () => {
  const previous = { key: "old", data: directoryFixtures.severalGroups.places, verifiedAt: 100 };
  expect(directoryQuotaSnapshot(previous, "new", "agents/test/places", 101)).toEqual({});
});

it.each([{ viewer: "another" }, { viewer: "member", cursor: "c2" }, { viewer: "member", agent: "other" }])(
  "forgets the old list immediately on navigation and a return while the new request is unresolved: %o", async (props) => {
    http.mockResolvedValueOnce(visible());
    await act(async () => root.render(<Directory viewer="member" />));
    http.mockImplementationOnce(() => new Promise(() => {}));
    await act(async () => root.render(<Directory {...props} />));
    expect(host.textContent).not.toContain("客户支持");
    http.mockResolvedValueOnce(quota());
    await act(async () => root.render(<Directory viewer="member" />));
    expect(host.textContent).not.toContain("客户支持");
  },
);

it.each(["member", "another"])("clears data across sign-out and sign-in as %s", async (viewer) => {
  http.mockResolvedValueOnce(visible());
  await act(async () => root.render(<Directory viewer="member" />));
  await retryRead(quota());
  expect(host.textContent).toContain("客户支持");
  const requests = http.mock.calls.length;
  await act(async () => root.render(<Directory />));
  expect(host.textContent).not.toContain("客户支持");
  expect(http).toHaveBeenCalledTimes(requests);
  http.mockResolvedValueOnce(quota());
  await act(async () => root.render(<Directory viewer={viewer} />));
  expect(host.textContent).not.toContain("客户支持");
});

it("drops the bindings page title and work names on viewer quota even for a fresh identical request", async () => {
  const { bindings } = directoryFixtures.severalGroups;
  const place = bindings.items[0].place;
  http.mockResolvedValueOnce(ok({ ...bindings, place, incomplete: true }));
  await act(async () => root.render(<PlaceView agent="test" viewer="member" placeId={place.id}
    navigation={null} expired={expired} unavailable={first} />));
  expect(host.querySelector("h1")?.textContent).toBe(place.name);
  expect(host.textContent).toContain("每周汇总");
  await retryRead(quota());
  expect(host.querySelector("h1")?.textContent).toBe("会话");
  expect(host.textContent).not.toContain(place.name);
  expect(host.textContent).not.toContain("每周汇总");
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
    expect(directoryRetryAt(new ApiError(429, "later", { retryAfterHeader: header }), now)).toBe(now + seconds * 1000);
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

it("keeps the conversation toolbar while pending and on timeout; retry ignores a late superseded response", async () => {
  const place = { id: "slow", channel: "feishu_group", name: "DO" };
  let finish!: (response: Response) => void;
  http.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockResolvedValueOnce(ok({ items: [], place }));
  await act(() => root.render(<PlaceView agent="test" placeId={place.id} viewer="member" navigation={<button>导航</button>}
    renderGroup={vi.fn()} expired={expired} unavailable={first} />));
  expect(host.querySelector(".workspace-toolbar")?.textContent).toBe("导航会话");
  const signal = http.mock.calls[0][1]?.signal;
  await act(() => vi.advanceTimersByTimeAsync(7999));
  expect(host.querySelector(".place-loading")).not.toBeNull();
  await act(() => vi.advanceTimersByTimeAsync(1));
  expect(signal?.aborted).toBe(true);
  expect(host.querySelector('[role="alert"]')?.textContent).toBe("暂时无法读取会话。");
  expect(host.querySelector(".workspace-toolbar")?.textContent).toBe("导航会话");
  await act(() => [...host.querySelectorAll("button")].find(el => el.textContent === "重试")!.click());
  expect(host.querySelector("h1")?.textContent).toBe("DO");
  await act(() => finish(ok({ items: [], place: { ...place, name: "旧的回复" } })));
  expect(host.querySelector("h1")?.textContent).toBe("DO");
  expect(http).toHaveBeenCalledTimes(2);
});

it("opens the same workflow detail from verified place bindings and keeps timers without a detail reference informational", async () => {
  const place = { id: "release", channel: "feishu_group", name: "发布协作" };
  const item = { place, standing: "active", lastRun: null };
  const navigate = vi.fn();
  http.mockResolvedValueOnce(ok({ place, items: [
    { ...item, kind: "timer", name: "定时检查", id: "private-id", detailRef: "opaque/one" },
    { ...item, kind: "workflow", name: "评审提醒", id: "event", standing: "paused" },
    { ...item, kind: "timer", name: "旧记录", id: "do-not-link" },
  ] }));
  await act(() => root.render(<PlaceView agent="test" placeId={place.id} viewer="member" navigation={null}
    navigate={navigate} expired={expired} unavailable={first} />));
  const rows = host.querySelectorAll(".template-list-row");
  expect([...rows].map(el => el.querySelector(".template-row-status")?.textContent)).toEqual(["运行中", "已暂停", "运行中"]);
  expect([...rows].map(el => el.getAttribute("href"))).toEqual(["/a/test/workflows/opaque%2Fone", "/a/test/workflows/event", null]);
  await act(() => (rows[0] as HTMLAnchorElement).click());
  expect(navigate).toHaveBeenCalledWith("/a/test/workflows/opaque%2Fone");
});

it("uses repository-specific copy and renders workflows without an outer panel box for GitHub places", async () => {
  const place = { id: "repo", channel: "github" as const, name: "acme/click" };
  http.mockResolvedValueOnce(ok({
    place,
    items: [{ place, kind: "workflow", name: "PR 审查提醒", id: "wf-1", standing: "active", lastRun: null }],
  }));
  await act(() => root.render(<PlaceView agent="test" placeId={place.id} viewer="member" navigation={null}
    navigate={vi.fn()} expired={expired} unavailable={first} />));
  expect(host.textContent).toContain("这里暂未展示这个仓库的动态记录。");
  expect(host.textContent).not.toContain("这个会话的历史消息");
  expect(host.querySelector('[aria-label="此处的工作流"]')).not.toBeNull();
  expect(host.querySelector(".aoa-panel")).toBeNull();
});

it("recovers from an initial-load 404 race once the in-flight recent directory revives the same handle", async () => {
  const place = { id: "revived-id", channel: "feishu_group" as const, name: "AI Native" };
  const retryRecent = vi.fn();
  http
    .mockResolvedValueOnce(Response.json({ error: "unavailable" }, { status: 404 }))
    .mockResolvedValueOnce(ok({ place, items: [] }));
  await act(async () =>
    root.render(
      <PlaceView
        agent="acme"
        placeId={place.id}
        viewer="member"
        navigation={null}
        expired={expired}
        unavailable={first}
        renderGroup={vi.fn()}
        recent={{ items: [], hasData: false, generation: undefined, retry: retryRecent }}
      />,
    ),
  );
  // While recent is still loading, keep the loading skeleton instead of flashing MissingPage.
  expect(host.querySelector(".place-loading")).not.toBeNull();
  expect(host.textContent).not.toContain("找不到这个页面");
  expect(retryRecent).not.toHaveBeenCalled();

  await act(async () =>
    root.render(
      <PlaceView
        agent="acme"
        placeId={place.id}
        viewer="member"
        navigation={null}
        expired={expired}
        unavailable={first}
        renderGroup={vi.fn()}
        recent={{ items: [place], hasData: true, generation: 1, retry: retryRecent }}
      />,
    ),
  );
  expect(http).toHaveBeenCalledTimes(2);
  expect(host.querySelector("h1")?.textContent).toBe("AI Native");
});

it("refreshes recent once on a stale sidebar handle, retries only on the same id, and otherwise links to the directory without matching by name", async () => {
  // Case 1: refreshing recent revives the exact same handle -> retries bindings once and opens the room.
  const revived = { id: "same-id", channel: "feishu_group" as const, name: "AI Native" };
  const retryRevived = vi.fn();
  http
    .mockResolvedValueOnce(Response.json({ error: "unavailable" }, { status: 404 }))
    .mockResolvedValueOnce(ok({ place: revived, items: [] }));
  await act(async () =>
    root.render(
      <PlaceView
        agent="acme"
        placeId={revived.id}
        viewer="member"
        navigation={null}
        expired={expired}
        unavailable={first}
        renderGroup={vi.fn()}
        recent={{ items: [revived], hasData: true, generation: 1, retry: retryRevived }}
      />,
    ),
  );
  expect(retryRevived).toHaveBeenCalledTimes(1);
  expect(host.querySelector(".place-loading")).not.toBeNull();
  expect(host.textContent).not.toContain("找不到这个页面");

  await act(async () =>
    root.render(
      <PlaceView
        agent="acme"
        placeId={revived.id}
        viewer="member"
        navigation={null}
        expired={expired}
        unavailable={first}
        renderGroup={vi.fn()}
        recent={{ items: [revived], hasData: true, generation: 2, retry: retryRevived }}
      />,
    ),
  );
  expect(http).toHaveBeenCalledTimes(2);
  expect(host.querySelector("h1")?.textContent).toBe("AI Native");

  // Case 2: a different handle appears with the exact same (channel, name) -> never redirect by name;
  // fall back to MissingPage linking to the conversation directory.
  await act(async () => root.unmount());
  root = createRoot(host);
  const stale = { id: "old-id", channel: "feishu_group" as const, name: "AI Native" };
  const sameNameOther = { id: "other-id", channel: "feishu_group" as const, name: "AI Native" };
  const retryRecent = vi.fn();
  http.mockResolvedValueOnce(Response.json({ error: "unavailable" }, { status: 404 }));
  await act(async () =>
    root.render(
      <PlaceView
        agent="acme"
        placeId={stale.id}
        viewer="member"
        navigation={null}
        expired={expired}
        unavailable={first}
        renderGroup={vi.fn()}
        recent={{ items: [stale], hasData: true, generation: 1, retry: retryRecent }}
      />,
    ),
  );
  expect(retryRecent).toHaveBeenCalledTimes(1);

  await act(async () =>
    root.render(
      <PlaceView
        agent="acme"
        placeId={stale.id}
        viewer="member"
        navigation={null}
        expired={expired}
        unavailable={first}
        renderGroup={vi.fn()}
        recent={{ items: [sameNameOther], hasData: true, generation: 2, retry: retryRecent }}
      />,
    ),
  );
  expect(http).toHaveBeenCalledTimes(3);
  expect(retryRecent).toHaveBeenCalledTimes(1);
  expect(host.textContent).toContain("找不到这个页面");
  const directoryLink = host.querySelector<HTMLAnchorElement>("a.missing-return");
  expect(directoryLink?.getAttribute("href")).toBe("/a/acme?places=1");
  expect(directoryLink?.textContent).toContain("查看全部会话");
});

it("shows MissingPage without looping when a lost place is absent after refresh or the URL handle is unknown", async () => {
  const stale = { id: "lost-id", channel: "feishu_group" as const, name: "旧群" };
  const retryRecent = vi.fn();
  http.mockResolvedValueOnce(Response.json({ error: "unavailable" }, { status: 404 }));
  await act(async () =>
    root.render(
      <PlaceView
        agent="acme"
        placeId={stale.id}
        viewer="member"
        navigation={null}
        expired={expired}
        unavailable={first}
        renderGroup={vi.fn()}
        recent={{ items: [stale], hasData: true, generation: 1, retry: retryRecent }}
      />,
    ),
  );
  expect(retryRecent).toHaveBeenCalledTimes(1);
  await act(async () =>
    root.render(
      <PlaceView
        agent="acme"
        placeId={stale.id}
        viewer="member"
        navigation={null}
        expired={expired}
        unavailable={first}
        renderGroup={vi.fn()}
        recent={{ items: [], hasData: true, generation: 2, retry: retryRecent }}
      />,
    ),
  );
  expect(host.textContent).toContain("找不到这个页面");
  expect(host.querySelector<HTMLAnchorElement>("a.missing-return")?.getAttribute("href")).toBe("/a/acme?places=1");
  expect(retryRecent).toHaveBeenCalledTimes(1);

  // An unknown handle not present in the loaded sidebar fails immediately without refreshing recent.
  await act(async () => root.unmount());
  root = createRoot(host);
  const retryBogus = vi.fn();
  http.mockResolvedValueOnce(Response.json({ error: "unavailable" }, { status: 404 }));
  await act(async () =>
    root.render(
      <PlaceView
        agent="acme"
        placeId="not-real"
        viewer="member"
        navigation={null}
        expired={expired}
        unavailable={first}
        renderGroup={vi.fn()}
        recent={{ items: [stale], hasData: true, generation: 1, retry: retryBogus }}
      />,
    ),
  );
  expect(host.textContent).toContain("找不到这个页面");
  expect(host.querySelector<HTMLAnchorElement>("a.missing-return")?.getAttribute("href")).toBe("/a/acme?places=1");
  expect(retryBogus).not.toHaveBeenCalled();
});

it("shows a retryable error instead of MissingPage when bindings returns transient 503", async () => {
  http.mockResolvedValueOnce(Response.json({ error: "temporarily_unavailable" }, { status: 503 }));
  await act(async () =>
    root.render(
      <PlaceView
        agent="acme"
        placeId="flaky-id"
        viewer="member"
        navigation={<button>导航</button>}
        expired={expired}
        unavailable={first}
        renderGroup={vi.fn()}
      />,
    ),
  );
  expect(host.querySelector('[role="alert"]')?.textContent).toBe("暂时无法读取会话。");
  expect(host.textContent).toContain("重试");
  expect(host.textContent).not.toContain("找不到这个页面");
});
