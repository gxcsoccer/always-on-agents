import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GroupRoom, GroupListRows, useGroupList } from "../src/GroupRoom";
import { WorkspaceChannels } from "../src/workspace";
import { PlaceView } from "../src/PlaceDirectory";
import type { Place } from "../../../src/channel-directory-types";

const place: Place = {
  id: "group-a",
  name: "发布协作",
  channel: "feishu_group",
  groupMessages: true,
};
const fetcher = vi.fn<typeof fetch>();
const navigate = vi.fn();
const expired = vi.fn();
let host: HTMLElement;
let root: ReturnType<typeof createRoot>;
function show(query = "", viewer = "member") {
  const params = new URLSearchParams(query);
  return act(async () =>
    root.render(
      <PlaceView
        agent="acme"
        placeId={place.id}
        navigation={null}
        viewer={viewer}
        expired={expired}
        unavailable={navigate}
        renderGroup={(verified, fallback) => (
          <GroupRoom
            agent="acme"
            fallback={fallback}
            place={verified}
            name="安溥"
            viewer={viewer}
            params={params}
            navigation={null}
            navigate={navigate}
            expired={expired}
          />
        )}
      />,
    ),
  );
}
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", fetcher);
  host = document.createElement("main");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});
it("keeps the bindings view after group history is switched off", async () => {
  fetcher.mockImplementation(async () => Response.json({ place: { ...place, groupMessages: undefined }, items: [] }));
  await show();
  expect(host.textContent).toContain("这里暂未展示这个会话的历史消息");
  expect(fetcher.mock.calls.some(([url]) => String(url).includes("/messages"))).toBe(false);
});

it("drops an expired message cursor in place once the latest page is readable", async () => {
  // The server answers an expired or unknown cursor with the same 404 it uses for a lost group.
  fetcher.mockImplementation(async (url) => String(url).includes("/bindings?")
    ? Response.json({ place, items: [] })
    : String(url).includes("cursor=") ? Response.json({ error: "unavailable" }, { status: 404 }) : Response.json({ items: [] }));
  await show("groupPage=expired");
  expect(navigate).toHaveBeenCalledTimes(1);
  expect(navigate).toHaveBeenCalledWith("/a/acme?place=group-a", true);
  expect(host.querySelector('[aria-label="正在读取会话"]')).not.toBeNull();
  expect([...host.querySelectorAll("button")].some(button => button.textContent === "回到最新消息")).toBe(false);
  await show();
  expect(host.textContent).toContain(place.name);
  expect(navigate).toHaveBeenCalledTimes(1);
});

it("keeps the page frame when the latest page fails after an expired cursor", async () => {
  fetcher.mockImplementation(async (url) => String(url).includes("/bindings?")
    ? Response.json({ place, items: [] })
    : String(url).includes("cursor=") ? Response.json({ error: "unavailable" }, { status: 404 }) : new Response(null, { status: 503 }));
  await show("groupPage=expired");
  expect(navigate).not.toHaveBeenCalled();
  expect(host.querySelector('[role="alert"]')?.textContent).toBe("暂时无法读取群内记录。");
});

it("keeps group names and dependent links hidden until the same viewer can read group history", async () => {
  let finish!: (res: Response) => void;
  fetcher.mockResolvedValueOnce(Response.json({ place, items: [] })).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  await show();
  expect(host.textContent).not.toContain(place.name);
  expect(host.querySelector('[aria-label="正在读取会话"]')).not.toBeNull();
  fetcher.mockResolvedValueOnce(new Response(null, { status: 404 }));
  await act(async () => finish(new Response(null, { status: 404 })));
  expect(host.textContent).toContain("此会话暂时不可用");
  expect(host.textContent).not.toContain(place.name);
  expect(host.querySelector(".group-links")).toBeNull();
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
    "/v1/web/agents/acme/bindings?place=group-a",
    "/v1/web/agents/acme/places/group-a/messages",
    "/v1/web/agents/acme/bindings?place=group-a",
  ]);
});
it("exposes proved empty lists and pages by group, links only recorded turns, and drops a revoked viewer", async () => {
  fetcher.mockImplementation(async (url) => {
    const path = String(url);
    if (path.includes("/bindings")) return Response.json({ place, items: [] });
    if (path.includes("/messages?cursor=older")) return Response.json({ items: [] });
    if (path.includes("/messages"))
      return Response.json({
        items: [
          {
            id: "1",
            at: 1000,
            kind: "message",
            author: "person",
            text: "构建好了吗",
          },
          {
            id: "2",
            at: 2000,
            kind: "message",
            author: "agent",
            replyTo: "1",
            text: null,
          },
          {
            id: "3",
            at: 3000,
            kind: "delivery",
            author: "agent",
            state: "unconfirmed",
          },
        ],
        nextCursor: "older",
      });
    if (path.includes("/workflows?place=group-a")) return Response.json({ items: [] });
    return new Response(null, { status: 404 });
  });
  await show("scope=web&turn=unrelated&directoryPage=directory");
  expect(host.querySelector("h1")?.textContent).toBe(place.name);
  expect(host.querySelectorAll(".chat-round").length).toBe(2);
  expect(host.textContent).toContain("原文不可用");
  expect(host.textContent).toContain("送达未确认");
  expect(host.querySelector("textarea")).toBeNull();
  expect(host.querySelector('[data-template="detail"]')).toBeNull();
  expect(fetcher.mock.calls.filter(([url]) => String(url).includes("/runs/"))).toHaveLength(0);
  const links = [...host.querySelectorAll<HTMLButtonElement>(".group-links button")];
  expect(links.map((el) => el.textContent)).toEqual(["工作流"]);
  await act(async () => links[0].click());
  expect(navigate).toHaveBeenCalledWith("/a/acme/workflows?place=group-a&directoryPage=directory");
  await show("groupPage=older");
  expect(host.textContent).toContain("回到最新消息");
  fetcher.mockResolvedValue(new Response(null, { status: 404 }));
  await show("", "visitor");
  expect(host.textContent).not.toContain(place.name);
  expect(host.textContent).not.toContain("构建好了吗");
});

it("labels group messages with their supplied sender and delivered reports with their trigger", async () => {
  const items = [
    { id: "1", at: 1, author: "person", kind: "message", senderName: "小林", text: "查看构建" },
    { id: "2", at: 2, author: "person", kind: "message", senderName: "群成员", text: "还有一项" },
    { id: "3", at: 3, author: "person", kind: "message", text: "旧消息" },
    { id: "4", at: 4, author: "agent", kind: "message", text: "已回复" },
    { id: "5", at: 5, author: "agent", kind: "message", triggerLabel: "定时任务触发", text: "已巡检" },
    { id: "6", at: 6, author: "agent", kind: "delivery", state: "failed" },
  ];
  fetcher.mockImplementation(async (url) =>
    Response.json(String(url).endsWith("/messages") ? { items } : { place, items: [] }),
  );
  await show();
  const messages = [...host.querySelectorAll(".group-column article.aoa-msg")];
  expect(messages.map((row) => row.getAttribute("aria-label"))).toEqual([
    "小林", "群成员", "群成员", "安溥", "安溥", "安溥",
  ]);
  expect(messages.map((row) => row.querySelector(".aoa-msg__who small")?.textContent)).toEqual([
    undefined, undefined, undefined, undefined, "定时任务触发", undefined,
  ]);
  expect(messages[4].querySelector(".aoa-bubble")?.textContent).toBe("已巡检");
});

it.each(["", "groupPage=middle"])("offers the earlier page without announcing an empty conversation or fetching ahead: %s", async query => {
  fetcher.mockImplementation(async url => String(url).includes("/bindings?")
    ? Response.json({ place, items: [] }) : Response.json({ items: [], nextCursor: "older" }));
  await show(query);
  expect(host.textContent?.includes("回到最新消息")).toBe(!!query);
  expect(host.textContent).not.toContain("还没有和");
  const earlier = [...host.querySelectorAll("button")].find(button => button.textContent === "加载更早的消息");
  expect(earlier).toBeDefined();
  expect(fetcher.mock.calls.filter(([url]) => String(url).includes("/messages"))).toHaveLength(1);
  await act(async () => earlier!.click());
  expect(navigate).toHaveBeenCalledWith("/a/acme?place=group-a&groupPage=older");
});

it("returns to the latest messages from an empty last page", async () => {
  fetcher.mockImplementation(async url => String(url).includes("/bindings?")
    ? Response.json({ place, items: [] }) : Response.json({ items: [] }));
  await show("groupPage=last");
  expect(host.textContent).not.toContain("还没有和");
  expect(host.textContent).not.toContain("加载更早的消息");
  const latest = [...host.querySelectorAll("button")].find(button => button.textContent === "回到最新消息");
  expect(latest).toBeDefined();
  await act(async () => latest!.click());
  expect(navigate).toHaveBeenCalledWith("/a/acme?place=group-a");
});

it("uses the configured channel and workspace names only after a proved empty history", async () => {
  fetcher.mockResolvedValue(Response.json({ items: [] }));
  await act(async () =>
    root.render(
      <WorkspaceChannels.Provider value={[{ id: "feishu", display_name: "项目飞书" }]}>
        <GroupRoom
          place={place}
          agent="acme"
          name="测试助手"
          viewer="member"
          params={new URLSearchParams()}
          navigation={null}
          navigate={navigate}
          expired={expired}
        />
      </WorkspaceChannels.Provider>,
    ),
  );
  expect(host.textContent).toContain("这个群里还没有和 测试助手 有关的对话");
  expect(host.textContent).toContain("有人在群里 @测试助手 之后，对话会出现在这里。");
  expect(host.textContent).toContain("这里只读。要交办事情，请到项目飞书的这个群里 @测试助手。");
  expect(host.textContent).toContain("项目飞书 · 只读");
});

it("keeps the group filter across list pages and renders receiptless work as a plain row", async () => {
  function ScopedWorks() {
    const list = useGroupList(
      { agent: "acme", viewer: "member", params: new URLSearchParams(), expired },
      place.id,
      "works",
    );
    return <GroupListRows list={list} section="works" navigate={navigate} />;
  }
  fetcher.mockImplementation(async (input) => {
    const url = String(input);
    if (url.includes("/bindings?place=group-a")) return Response.json({ place, items: [] });
    if (url.includes("/places/group-a/messages")) return Response.json({ items: [] });
    if (url.endsWith("/works?view=all&place=group-a"))
      return Response.json({
        items: [
          {
            id: "job",
            title: "发布测试",
            requesterName: "林青",
            reason: null,
            updatedAt: 100000,
            source: "feishu_group",
            status: "waiting",
            run: null,
            outcome: null,
          },
        ],
        nextCursor: "page-two",
      });
    return new Response(null, { status: 404 });
  });
  await act(async () => root.render(<ScopedWorks />));
  const row = host.querySelector(".template-list-row");
  expect(row?.tagName).toBe("DIV");
  expect(row?.querySelector(".template-row-status")?.textContent).toBe("等待中");
  await act(async () => host.querySelector<HTMLButtonElement>("button")!.click());
  expect(navigate).toHaveBeenCalledWith("/a/acme/works?place=group-a&groupPage=page-two");
});

it("gives history a full eight seconds after a slow bindings read, with a fresh budget on retry", async () => {
  vi.useFakeTimers();
  try {
    fetcher.mockImplementationOnce(() => new Promise(resolve => {
      setTimeout(() => resolve(Response.json({ place, items: [] })), 7000);
    })).mockImplementationOnce(() => new Promise(() => {}))
      .mockImplementation(async () => Response.json({ items: [] }));
    await show();
    await act(() => vi.advanceTimersByTimeAsync(7000));
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
      "/v1/web/agents/acme/bindings?place=group-a", "/v1/web/agents/acme/places/group-a/messages",
    ]);
    await act(() => vi.advanceTimersByTimeAsync(7999));
    expect(host.querySelector(".place-loading")).not.toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("暂时无法读取群内记录。");
    expect(host.querySelector(".workspace-toolbar h1")?.textContent).toBe("会话");
    await act(() => [...host.querySelectorAll("button")].find(button => button.textContent === "重试")!.click());
    expect(host.querySelector(".workspace-toolbar h1")?.textContent).toBe(place.name);
  } finally {
    vi.useRealTimers();
  }
});

it.each([200, 403])("keeps the admitted group visible while refreshing, then applies HTTP %s", async status => {
  vi.useFakeTimers();
  const hidden = vi.spyOn(document, "hidden", "get");
  try {
    let refreshing = false;
    let finishBindings!: (res: Response) => void;
    let finishHistory!: (res: Response) => void;
    const history = (text: string) => Response.json({
      items: [{ id: "m1", at: 1, author: "person", kind: "message", text }],
    });
    fetcher.mockImplementation(async input => {
      const url = String(input);
      if (url.includes("/bindings?")) return refreshing
        ? new Promise(resolve => { finishBindings = resolve; }) : Response.json({ place, items: [] });
      if (url.endsWith("/messages")) return refreshing
        ? new Promise(resolve => { finishHistory = resolve; }) : history("原来的消息");
      return Response.json({ items: [] });
    });
    await show();
    expect(host.textContent).toContain("原来的消息");
    refreshing = true;
    await act(async () => {
      hidden.mockReturnValue(true);
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      hidden.mockReturnValue(false);
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await act(() => vi.advanceTimersByTimeAsync(9000));
    expect(host.querySelector(".workspace-toolbar h1")?.textContent).toBe(place.name);
    expect(host.textContent).toContain("原来的消息");
    expect(host.querySelector('[role="alert"], .place-loading')).toBeNull();
    await act(async () => {
      finishBindings(Response.json({ place, items: [] }));
      finishHistory(status === 200 ? history("更新后的消息") : new Response(null, { status }));
    });
    expect(host.textContent).toContain(status === 200 ? "更新后的消息" : "找不到这个页面");
    expect(host.textContent).not.toContain("原来的消息");
    if (status === 403) expect(host.textContent).not.toContain(place.name);
  } finally {
    hidden.mockRestore();
    vi.useRealTimers();
  }
});
