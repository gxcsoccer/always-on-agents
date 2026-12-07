import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useWorkList } from "../src/WorksList";
import { ListPage } from "../src/ui";
import { useDirectoryPage } from "../src/PlaceDirectory";
import { useMissingWorkCapabilities } from "../src/use-missing-work-capability";
import { useWorkBadge } from "../src/use-work-badge";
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
  id: run.turn_id,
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

function Works({ query, viewer, rows, capability = "available" }: {
  query: string; viewer: string; rows?: WorkSummary[]; capability?: "available" | "pending" | "missing";
}) {
  const params = new URLSearchParams(query);
  const { directory: workDirectory } = useMissingWorkCapabilities(viewer, "acme");
  const page = useWorkList({
    workDirectory,
    agent: "acme",
    capability,
    channels: [{ id: "feishu", display_name: "工作消息" }],
    params,
    viewer,
    page: Number(params.get("page")),
    navigate,
    expired,
    legacy: { ...legacy, data: rows && { works: rows } },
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
  expect(host.querySelector("h1")?.textContent).toBe("查看最近的工作");
  const items = host.querySelectorAll<HTMLElement>(".template-list-row");
  expect(items.length).toBe(3);
  expect(items[0].textContent).toContain("工作消息 · 测试群");
  expect(items[0].getAttribute("href")).toContain("scope=test-group&turn=" + run.turn_id);
  expect(items[1].getAttribute("href")).toBe("/a/acme/works/private");
  expect(items[2].tagName).toBe("DIV");
  expect([...host.querySelectorAll('[role="tab"]')].map((tab) => tab.textContent)).toEqual([
    "全部",
    "出问题的",
    "在做",
    "做完",
  ]);
  await show("status=issues");
  expect(host.querySelector("h1")?.textContent).toBe("1 件事出了问题");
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
  await act(() => root.render(<Works query="status=issues&page=1" viewer="owner" rows={rows} capability="missing" />));
  expect(host.querySelectorAll(".template-list-row")).toHaveLength(1);
  expect(host.querySelector(".template-list-row")?.getAttribute("href")).toBe(
    "/a/acme/works/" + WORK_PAGE_SIZE,
  );
  await act(() => root.render(<Works query="status=open" viewer="owner" rows={rows} capability="missing" />));
  expect(host.textContent).toContain("当前筛选下没有工作");
  await act(() =>
    [...host.querySelectorAll("button")].find((button) => button.textContent === "查看全部工作")!.click(),
  );
  expect(navigate).toHaveBeenCalledWith("/a/acme/works");
});

it("reads only the requested filter or cursor and reuses only a proven issue count for the same viewer", async () => {
  const requests: string[] = [];
  fetcher.mockImplementation(async input => {
    const { searchParams } = url(input);
    requests.push(searchParams.toString());
    const status = searchParams.get("status");
    if (status === "issues") return Response.json({ items: [groupWork], nextCursor: "another" });
    if (status === "open") return Response.json({ items: [] });
    return Response.json({ items: [groupWork] });
  });
  await show("status=open");
  expect(requests).toEqual(["view=all&status=open"]);
  expect(host.querySelector("h1")?.textContent).toBe("正在进行的工作");
  await show();
  expect(host.querySelector("h1")?.textContent).toBe("1 件事出了问题");
  await show("status=issues");
  expect(host.querySelector("h1")?.textContent).toBe("至少 1 件事出了问题");
  await show("status=issues&cursor=another");
  expect(host.querySelector("h1")?.textContent).toBe("至少 1 件事出了问题");
  await show("status=open");
  expect(host.querySelector("h1")?.textContent).toBe("正在进行的工作");
  expect(host.querySelector("[role=tablist]")?.textContent).toContain("出问题的1+");
  await show("status=open", "different");
  expect(host.querySelector("h1")?.textContent).toBe("正在进行的工作");
  expect(host.querySelector("[role=tablist]")?.textContent).not.toContain("1+");
  expect(requests).toEqual([
    "view=all&status=open", "view=all", "view=all&status=issues",
    "view=all&status=issues&cursor=another", "view=all&status=open", "view=all&status=open",
  ]);
});

it("keeps the selected tab and honours Retry-After without automatically retrying a viewer quota refusal", async () => {
  vi.useFakeTimers();
  try {
    fetcher.mockImplementation(async input => url(input).searchParams.get("status") === "issues"
      ? Response.json({ items: [groupWork] })
      : Response.json({ error: "directory_viewer_quota" }, { status: 429, headers: { "Retry-After": "2" } }));
    await show("status=issues");
    await show("status=open");
    expect(host.querySelector('[aria-selected="true"]')?.textContent).toBe("在做");
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("现在查不了，请稍后再试。");
    expect(host.querySelector("p[role=alert] button")?.hasAttribute("disabled")).toBe(true);
    expect(host.textContent).not.toContain(groupWork.title);
    await show("status=finished");
    expect(host.querySelector('[aria-selected="true"]')?.textContent).toBe("做完");
    await act(() => vi.advanceTimersByTimeAsync(3000));
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(host.querySelector("p[role=alert] button")?.textContent).toBe("重试");
    await act(() => host.querySelector<HTMLButtonElement>("p[role=alert] button")!.click());
    expect(fetcher).toHaveBeenCalledTimes(3);
  } finally {
    vi.useRealTimers();
  }
});

it("waits for the private task read before choosing the destination of a web row", async () => {
  const web = { ...groupWork, id: row.id, source: "web", place: { id: "web", name: "网页", channel: "web" } };
  fetcher.mockResolvedValueOnce(Response.json({ items: [groupWork, web] }));
  await act(() => root.render(<Works query="" viewer="owner" />));
  expect(host.querySelectorAll(".template-list-row")).toHaveLength(1);
  expect(host.textContent).toContain("正在读取工作");
  await show();
  expect(host.querySelectorAll(".template-list-row")).toHaveLength(2);
  expect(host.querySelectorAll(".template-list-row")[1].getAttribute("href")).toBe("/a/acme/works/private");
});

it("reuses the workspace sidebar on a return from settings and isolates the next signed-in viewer", async () => {
  vi.useFakeTimers();
  const recent = "agents/acme/places?view=recent&limit=2";
  function Sidebar({ viewer, active }: { viewer: string; active: boolean }) {
    const rooms = useDirectoryPage<{ label: string }>(viewer, recent, expired, { active, minInterval: 60_000 });
    const { badge } = useMissingWorkCapabilities(viewer, "acme");
    useWorkBadge("acme", viewer, expired, badge, active);
    return <span>{active && rooms.data?.label}</span>;
  }
  const render = (viewer: string, active: boolean) => act(() => root.render(<Sidebar viewer={viewer} active={active} />));
  try {
    fetcher.mockImplementation(async input => Response.json(url(input).pathname.endsWith("/badge") ? { pending: true } : { label: "可见会话" }));
    await render("member", true);
    expect(fetcher).toHaveBeenCalledTimes(2);
    await render("member", false);
    await act(() => vi.advanceTimersByTimeAsync(12_000));
    await render("member", true);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(host.textContent).toBe("可见会话");
    await act(() => vi.advanceTimersByTimeAsync(48_001));
    expect(fetcher).toHaveBeenCalledTimes(3);
    fetcher.mockImplementation(() => new Promise(() => {}));
    await render("other", true);
    expect(fetcher).toHaveBeenCalledTimes(5);
    expect(host.textContent).not.toContain("可见会话");
  } finally {
    vi.useRealTimers();
  }
});

function Badge({ agent = "acme", viewer = "owner", active = true }: {
  agent?: string; viewer?: string; active?: boolean;
}) {
  const { badge } = useMissingWorkCapabilities(viewer, agent);
  const result = useWorkBadge(agent, viewer, expired, badge, active);
  return <output>{result?.data && "count" in result.data ? result.data.count : ""}</output>;
}

it("encodes the agent as one path segment when reading the works badge", async () => {
  fetcher.mockResolvedValueOnce(Response.json({ count: 3 }));
  await act(() => root.render(<Badge agent="a/b #team" />));
  expect(String(fetcher.mock.calls[0][0])).toBe("/v1/web/agents/a%2Fb%20%23team/works/badge");
});

it.each([401, 403, 404])("keeps a verified count through transient failure and clears it on %s", async status => {
  vi.useFakeTimers();
  try {
    fetcher.mockResolvedValueOnce(Response.json({ count: 3 }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 429 }))
      .mockResolvedValueOnce(new Response(null, { status }));
    await act(() => root.render(<Badge />));
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(host.textContent).toBe("3");
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(host.textContent).toBe("3");
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(host.textContent).toBe("");
    expect(expired).toHaveBeenCalledTimes(status === 401 ? 1 : 0);
    if (status !== 404) {
      fetcher.mockResolvedValueOnce(Response.json({ count: 4 }));
      await act(() => vi.advanceTimersByTimeAsync(60_000));
      expect(host.textContent).toBe("4");
    }
  } finally {
    vi.useRealTimers();
  }
});

it.each(["seconds", "date", "body"])("honours the badge %s retry deadline across a return from settings", async kind => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-10-01T00:00:00Z"));
  try {
    const deadline = Date.now() + 125_000;
    fetcher.mockResolvedValueOnce(Response.json(kind === "body" ? { retry_at: deadline } : {}, {
      status: 429, headers: kind === "body" ? {} : { "Retry-After": kind === "date" ? new Date(deadline).toUTCString() : "125" },
    })).mockResolvedValueOnce(Response.json({ count: 2 }));
    await act(() => root.render(<Badge />));
    await act(() => root.render(<Badge active={false} />));
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    await act(() => root.render(<Badge />));
    await act(() => vi.advanceTimersByTimeAsync(64_999));
    expect(fetcher).toHaveBeenCalledTimes(1);
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(host.textContent).toBe("2");
  } finally {
    vi.useRealTimers();
  }
});

it("drops the badge count for another viewer or workspace, and for an unfinished count", async () => {
  vi.useFakeTimers();
  try {
    fetcher.mockResolvedValueOnce(Response.json({ count: 3 }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ count: 2 }))
      .mockResolvedValueOnce(Response.json({ pending: true }))
      .mockResolvedValueOnce(new Response(null, { status: 429 }));
    await act(() => root.render(<Badge />));
    expect(host.textContent).toBe("3");
    await act(() => root.render(<Badge viewer="member" />));
    expect(host.textContent).toBe("");
    await act(() => root.render(<Badge agent="other" viewer="member" />));
    expect(host.textContent).toBe("2");
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(host.textContent).toBe("");
    await act(() => root.render(<Badge viewer="member" />));
    expect(host.textContent).toBe("");
  } finally {
    vi.useRealTimers();
  }
});

it("keeps calm work rows free of status words and describes the selected finished tab", async () => {
  const updatedAt = new Date().setHours(12, 5, 0, 0);
  const visible = ["executing", "delivered", "execution_error"].map((outcome, i) => ({
    ...groupWork, id: String(i), updatedAt, outcome,
  }));
  fetcher.mockImplementation(async input => Response.json({
    items: url(input).searchParams.get("status") === "finished" ? visible.slice(1) : visible,
  }));
  await show();
  expect([...host.querySelectorAll(".template-row-status")].map(el => el.textContent)).toEqual(["", "", "执行出错"]);
  expect(host.querySelector("time")?.title).toBe("今天 12:05");
  expect(host.querySelector("time")?.textContent).toBe("今天 12:05");
  await show("status=finished");
  expect(host.querySelector("h1")?.textContent).toBe("已经结束的工作");
  expect(host.querySelectorAll(".template-row-status .status-word")).toHaveLength(1);
});

it("remembers a missing root work directory across visits and filters only within the signed-in workspace", async () => {
  fetcher.mockImplementation(async () => Response.json({ error: "unavailable" }, { status: 404 }));
  const visit = (agent: string | undefined, viewer: string | undefined, query = "") =>
    act(() => root.render(<DirectoryVisit agent={agent} viewer={viewer} query={query} />));
  function DirectoryVisit({ agent, viewer, query }: { agent?: string; viewer?: string; query: string }) {
    const { directory: workDirectory } = useMissingWorkCapabilities(viewer, agent);
    const list = useWorkList({ workDirectory, agent, viewer, params: new URLSearchParams(query), channels: [], capability: "missing",
      page: 0, expired, navigate, legacy });
    return <>{list.content}</>;
  }
  await visit("acme", "owner", "status=finished");
  expect(host.textContent).toContain(row.title);
  await visit(undefined, "owner");
  await visit("acme", "owner", "status=finished");
  expect(host.textContent).toContain(row.title);
  expect(fetcher).toHaveBeenCalledTimes(1);
  await visit("other", "owner");
  await visit("acme", "owner");
  expect(fetcher).toHaveBeenCalledTimes(2);
  await visit("acme", "guest");
  expect(fetcher).toHaveBeenCalledTimes(3);
  await visit(undefined, undefined);
  await visit("acme", "guest");
  expect(fetcher).toHaveBeenCalledTimes(4);
});

it("continues to fetch the unfiltered directory after filtered or cursor-specific 404s", async () => {
  fetcher.mockImplementation(async input => url(input).searchParams.size > 1
    ? new Response(null, { status: 404 }) : Response.json({ items: [groupWork] }));
  await show("status=finished");
  expect(host.textContent).toContain("暂时无法读取工作列表");
  await show("cursor=gone");
  expect(host.textContent).toContain("返回全部工作");
  await show();
  expect(host.textContent).toContain(groupWork.title);
  expect(fetcher).toHaveBeenCalledTimes(3);
});

it("stops missing badge probes across timers, settings and workspace switches and probes again after logout", async () => {
  vi.useFakeTimers();
  const visit = (agent?: string, viewer?: string, active = true) =>
    act(() => root.render(<SessionBadge agent={agent} viewer={viewer} active={active} />));
  function SessionBadge({ agent, viewer, active }: { agent?: string; viewer?: string; active: boolean }) {
    const capabilities = useMissingWorkCapabilities(viewer, agent);
    const badge = useWorkBadge(agent, viewer, expired, capabilities.badge, active);
    return <output>{badge?.unavailable ? "unavailable" : ""}</output>;
  }
  try {
    fetcher.mockImplementation(async () => Response.json({ error: "unavailable" }, { status: 404 }));
    await visit("acme", "owner");
    await act(() => vi.advanceTimersByTimeAsync(120_000));
    await visit("acme", "owner", false);
    await visit("acme", "owner");
    expect(host.textContent).toBe("unavailable");
    expect(fetcher).toHaveBeenCalledTimes(1);
    await visit("other", "owner");
    await visit("acme", "owner");
    expect(fetcher).toHaveBeenCalledTimes(2);
    await visit("acme", "guest");
    await visit(undefined, undefined);
    await visit("acme", "guest");
    expect(fetcher).toHaveBeenCalledTimes(4);
  } finally {
    vi.useRealTimers();
  }
});

it.each([401, 403, 503])("can retry the same unfiltered root after a %s response", async status => {
  fetcher.mockResolvedValueOnce(new Response(null, { status }))
    .mockResolvedValueOnce(Response.json({ items: [groupWork] }));
  await show();
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("暂时无法读取工作列表");
  expect(expired).toHaveBeenCalledTimes(status === 401 ? 1 : 0);
  await act(() => [...host.querySelectorAll("button")].find(button => button.textContent === "重试")!.click());
  expect(host.textContent).toContain(groupWork.title);
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it.each(["badge", "directory"] as const)("remembers the missing %s endpoint when its readers remount and still reads the other endpoint", async missingEndpoint => {
  const reads = { badge: 0, directory: 0 };
  fetcher.mockImplementation(async input => {
    const endpoint = url(input).pathname.endsWith("/badge") ? "badge" : "directory";
    reads[endpoint]++;
    if (endpoint === missingEndpoint) return Response.json({ error: "unavailable" }, { status: 404 });
    return Response.json(endpoint === "badge" ? { count: 3 } : { items: [groupWork] });
  });
  function Session({ visible }: { visible: boolean }) {
    const capabilities = useMissingWorkCapabilities("owner", "acme");
    return visible ? <Readers {...capabilities} /> : null;
  }
  function Readers({ directory: workDirectory, badge }: ReturnType<typeof useMissingWorkCapabilities>) {
    const result = useWorkBadge("acme", "owner", expired, badge);
    const list = useWorkList({ workDirectory, agent: "acme", viewer: "owner", channels: [], params: new URLSearchParams(),
      capability: result?.unavailable ? "missing" : "available", page: 0, expired, navigate, legacy });
    return <>{list.content}<output>{result?.data && "count" in result.data ? result.data.count : ""}</output></>;
  }
  await act(() => root.render(<Session visible />));
  expect(reads).toEqual({ badge: 1, directory: 1 });
  await act(() => root.render(<Session visible={false} />));
  await act(() => root.render(<Session visible />));
  expect(reads[missingEndpoint]).toBe(1);
  expect(reads[missingEndpoint === "badge" ? "directory" : "badge"]).toBe(2);
  expect(host.textContent).toContain(missingEndpoint === "badge" ? groupWork.title : row.title);
});

it("keeps the typed case and offers the next page when a filtered page has no match", async () => {
  fetcher.mockImplementation(async input => Response.json(url(input).searchParams.has("cursor")
    ? { items: [{ ...groupWork, title: "Check pull request" }] } : { items: [groupWork], nextCursor: "next" }));
  await show("q=PuLl");
  expect(host.querySelector("h1")?.textContent).toBe("查找工作 · PuLl");
  expect(host.textContent).toContain("这一页没有匹配的工作。");
  await act(() => [...host.querySelectorAll("button")].find(button => button.textContent === "下一页")!.click());
  const next = new URL(navigate.mock.lastCall![0], "http://fixture.invalid");
  expect(next.searchParams.get("q")).toBe("PuLl");
  await show(next.search);
  expect(host.querySelector(".template-list-row")?.textContent).toContain("Check pull request");
});

it("leads with a calm conclusion on a verified healthy page and filters sources client-side", async () => {
  const calmGroup = { ...groupWork, outcome: "delivered" };
  const calmRepo = {
    ...groupWork,
    id: "d".repeat(32),
    place: { id: "repo", channel: "github", name: "acme/click" },
    source: "github",
    title: "检查依赖升级",
    outcome: "delivered",
    run: { scope: "repo", turn_id: "d".repeat(32) },
  };
  fetcher.mockResolvedValue(Response.json({ items: [calmGroup, calmRepo] }));
  await show();
  expect(host.querySelector("h1")?.textContent).toBe("当前没有需排查的工作");
  const radios = [...host.querySelectorAll<HTMLButtonElement>('[aria-label="按来源筛选"] [role="radio"]')];
  expect(radios.map(el => el.textContent)).toEqual(["全部来源", "工作消息", "GitHub"]);
  await act(() => radios[2]!.click());
  expect(navigate).toHaveBeenCalledWith("/a/acme/works?source=github");
  await show("source=github");
  expect(host.querySelector("h1")?.textContent).toBe("GitHub 的工作");
  expect(host.querySelectorAll(".template-list-row")).toHaveLength(1);
  expect(host.querySelector(".template-list-row")?.textContent).toContain("检查依赖升级");
  expect(fetcher).toHaveBeenCalledTimes(1);
  fetcher.mockResolvedValueOnce(Response.json({ items: [] }));
  await show("source=github", "empty-viewer");
  expect(host.querySelector("h1")?.textContent).toBe("查看最近的工作");
  expect(host.textContent).not.toContain("本页其他来源仍有记录");
});

it("exposes top cross-place sidebarWorks with needsMe items prioritized first", async () => {
  const waitingRepo = {
    ...groupWork,
    id: "e".repeat(32),
    place: { id: "repo", channel: "github", name: "acme/click" },
    source: "github",
    title: "待你批准发布 PR",
    outcome: "waiting_confirmation",
    status: "waiting",
    needsMe: true,
    run: { scope: "repo", turn_id: "e".repeat(32) },
  };
  fetcher.mockResolvedValue(Response.json({ items: [groupWork, waitingRepo] }));
  let captured: ReturnType<typeof useWorkList>["sidebarWorks"];
  function Probe() {
    const { directory: workDirectory } = useMissingWorkCapabilities("sidebar-probe", "acme");
    const list = useWorkList({
      workDirectory,
      agent: "acme",
      capability: "available",
      viewer: "sidebar-probe",
      channels: [],
      params: new URLSearchParams(),
      page: 0,
      legacy,
      navigate,
      expired,
    });
    captured = list.sidebarWorks;
    return <>{list.content}</>;
  }
  await act(() => root.render(<Probe />));
  expect(captured).toEqual([
    {
      id: JSON.stringify(["repo", "e".repeat(32)]),
      title: "待你批准发布 PR",
      href: "/a/acme/works?scope=repo&turn=" + "e".repeat(32),
      needsMe: true,
    },
    {
      id: JSON.stringify(["group", "c".repeat(32)]),
      title: "发布通知",
      href: "/a/acme/works?scope=test-group&turn=" + "c".repeat(32),
      needsMe: false,
    },
  ]);
});
