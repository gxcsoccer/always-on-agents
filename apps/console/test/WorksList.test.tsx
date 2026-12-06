import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useWorkList } from "../src/WorksList";
import { ListPage } from "../src/ui";
import { WORK_PAGE_SIZE, type WorkSummary } from "../src/work";

const row = {
  id: "private",
  title: "核对构建",
  place: "网页私聊",
  state: "已完成",
  needsMe: false,
  worker: "沙盒",
  author: "你",
  updatedAt: 1000,
  message: null,
  askMessage: null,
  replies: [],
} satisfies WorkSummary;
const run = { scope: "test-group", turn_id: "c".repeat(32) };
const groupWork = {
  id: "group-work",
  place: { id: "group", channel: "feishu_group", name: "测试群" },
  source: "feishu_group",
  title: "发布通知",
  status: "finished",
  outcome: "delivery_unconfirmed",
  startedAt: 1000,
  updatedAt: 1000,
  endedAt: 1000,
  needsMe: false,
  run,
};
const fetcher = vi.fn<typeof fetch>();
const navigate = vi.fn();
const expired = vi.fn();
const legacy = {
  data: { works: [row] },
  refresh: vi.fn(),
  invalidate: vi.fn(),
  status: undefined,
  error: undefined,
};
const url = (input: RequestInfo | URL) => new URL(String(input), "http://fixture.invalid");
let root: ReturnType<typeof createRoot>;
let host: HTMLElement;

function Works({ query, viewer, rows }: { query: string; viewer: string; rows: WorkSummary[] }) {
  const params = new URLSearchParams(query);
  const page = useWorkList({
    agent: "acme",
    channels: [{ id: "feishu", display_name: "工作消息" }],
    params,
    viewer,
    page: Number(params.get("page")),
    navigate,
    expired,
    legacy: { ...legacy, data: { works: rows } },
  });
  return (
    <ListPage headline={page.headline} summary={page.summary} detail={page.detail}>
      {page.content}
    </ListPage>
  );
}
const show = (query = "", viewer = "owner", rows = [row]) =>
  act(() => root.render(<Works query={query} viewer={viewer} rows={rows} />));

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", fetcher);
  host = document.createElement("main");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

it("counts the authorised scopes and keeps the private detail apart from a cross-place turn", async () => {
  fetcher.mockImplementation(async (input) => {
    const status = url(input).searchParams.get("status");
    return Response.json({
      items:
        status === "issues"
          ? [groupWork]
          : [
              groupWork,
              {
                ...groupWork,
                id: row.id,
                place: { id: "web", channel: "web", name: "网页私聊" },
                source: "web",
                run: null,
              },
              { ...groupWork, id: "unlinked", run: null },
            ],
    });
  });
  await show();
  expect(host.querySelector("h1")?.textContent).toBe("1 件事出了问题");
  const items = host.querySelectorAll<HTMLElement>(".template-list-row");
  expect(items.length).toBe(3);
  expect(items[0].textContent).toContain("工作消息 · 测试群");
  expect(items[0].getAttribute("href")).toContain("scope=test-group&turn=" + run.turn_id);
  expect(items[1].getAttribute("href")).toBe("/a/acme/works/private");
  expect(items[2].tagName).toBe("DIV");
  expect([...host.querySelectorAll('[role="tab"]')].map((tab) => tab.textContent)).toEqual([
    "全部",
    "出问题的1",
    "在做",
    "做完",
  ]);
  await show("status=issues");
  expect(host.querySelectorAll(".template-list-row")).toHaveLength(1);
  expect(host.querySelector(".template-head p")?.textContent).toBe("这里显示你有权查看的会话和运行记录。");
  expect(host.querySelector("footer.template-list-footer")?.textContent).toContain("当前条件下");
  expect(host.querySelector(".template-list-row")?.getAttribute("href")).toContain("status=issues&scope=");
  expect(host.textContent).not.toContain("当前网页私聊");
  fetcher.mockResolvedValue(new Response(null, { status: 403 }));
  await show("", "revoked");
  expect(host.textContent).toContain("暂时无法读取");
  expect(host.textContent).not.toContain("测试群");
  expect(host.textContent).not.toContain(row.title);
});

it("does not claim complete counts, empty results or a legacy fallback on a rejected cursor", async () => {
  fetcher.mockImplementation(async (input) => {
    const params = url(input).searchParams;
    if (params.get("cursor") === "stale") return new Response(null, { status: 404 });
    if (params.has("status")) return Response.json({ items: [], incomplete: true });
    return Response.json({ items: [groupWork], nextCursor: "next" });
  });
  await show();
  expect(host.querySelector('[role="tab"]')?.textContent).toBe("全部");
  expect(host.querySelector("h1")?.textContent).toBe("查看最近的工作");
  await act(() =>
    [...host.querySelectorAll("button")].find((button) => button.textContent === "下一页")!.click(),
  );
  expect(navigate).toHaveBeenCalledWith("/a/acme/works?cursor=next");
  await show("status=issues");
  expect(host.textContent).toContain("部分记录暂时无法确认");
  expect(host.textContent).not.toContain("没有工作");
  await show("cursor=stale");
  expect(host.textContent).toContain("返回全部工作");
  expect(host.querySelector(".template-list-row")).toBeNull();
});

it("keeps the pilot-off page, filtered links and a working empty-state action", async () => {
  fetcher.mockImplementation(async () => new Response(null, { status: 404 }));
  const rows = Array.from({ length: WORK_PAGE_SIZE + 1 }, (_, i) => ({
    ...row,
    id: String(i),
    state: "失败",
  }));
  await show("status=issues&page=1", "owner", rows);
  expect(host.querySelectorAll(".template-list-row")).toHaveLength(1);
  expect(host.querySelector(".template-list-row")?.getAttribute("href")).toBe(
    "/a/acme/works/" + WORK_PAGE_SIZE,
  );
  await show("status=open", "owner", rows);
  expect(host.textContent).toContain("当前筛选下没有工作");
  await act(() =>
    [...host.querySelectorAll("button")].find((button) => button.textContent === "查看全部工作")!.click(),
  );
  expect(navigate).toHaveBeenCalledWith("/a/acme/works");
});
