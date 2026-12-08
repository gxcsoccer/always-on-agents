import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GitHubSettings } from "../src/ChannelAccess";
import { workspaceRooms } from "../src/workspace";
import { SidebarToggle } from "../src/components/SidebarToggle";
import { linkPromptLabel, WorkspaceSidebar } from "../src/components/WorkspaceSidebar";

const agent = { id: "acme", name: "Acme", role: "member", chat_channels: [] } satisfies import("../src/workspace").Agent;
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});
it.each([
  [true, "members", "成员授权"], [true, "unknown", "能用什么"], [false, "members", "能用什么"],
] as const)("selects an available GitHub tab for its URL and viewer", async (canView, tab, label) => {
  vi.stubGlobal("fetch", async (url: string) => Response.json(url.includes("/authorizations") ?
    { authorizations: [], can: { viewMembers: canView } } : { resource: null, actions: [] }));
  await act(async () => root.render(<GitHubSettings name="Acme" agent="acme"
    params={new URLSearchParams({ tab })} onExpired={vi.fn()} navigate={vi.fn()} />));
  if (canView) expect(host.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe(label);
  else {
    expect(host.querySelector("h2")?.textContent).toBe(label);
    expect(host.querySelector('[role="tab"]')).toBeNull();
    expect(host.textContent).not.toContain("成员的 GitHub 授权");
  }
});
it("uses the saved work address when the sidebar return control is clicked", async () => {
  const navigate = vi.fn();
  const address = "/a/acme/works?page=2&status=issues";
  await act(async () => root.render(<WorkspaceSidebar viewer={{ email: "review@example.invalid", agents: [agent] }}
    agent={agent} compact={false} area="settings" returnAddress={address} rooms={[]} path="/a/acme/settings"
    waitingCount={0} works={[]} directory={{ retry: vi.fn() }} openDirectory={vi.fn()} expand={vi.fn()} navigate={navigate} />));
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="回到工作"]')!.click());
  expect(navigate).toHaveBeenCalledWith(address);
});

it.each([
  { total: 0, count: 0, children: false, all: null },
  { total: 1, count: 1, children: false, all: null },
  { total: 2, count: 2, children: true, all: null },
  { total: 4, count: 2, children: true, all: "全部 4 个会话 ›" },
  { total: null, count: 2, children: true, all: "全部会话 ›" },
])("groups only visible web conversations under Chat ($total total, $count recent)", async ({ total, count, children, all }) => {
  const base = "/a/acme";
  const web = ["回归讨论", "发布交接"].slice(0, count).map((name, i) => ({ channel: "web" as const, name, id: "web-" + i }));
  const others = [
    { channel: "webhook", name: "发布系统", id: "hook" }, { channel: "github", name: "acme/ui", id: "repo" },
    { channel: "feishu_group", name: "发布协作", id: "group" },
  ] as const;
  const rooms = workspaceRooms(agent, [...web, ...others], id => base + "?place=" + id);
  const navigate = vi.fn(), openDirectory = vi.fn();
  const row = (label: string) => host.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`);
  const render = async (compact: boolean) => act(async () => root.render(
    <WorkspaceSidebar viewer={{ email: "review@example.invalid", agents: [agent] }}
      agent={agent} compact={compact} area="chat" returnAddress={base} path={base + "?place=older"}
      activeChannel="web" rooms={rooms} recentChannels={[{ channel: "web", items: web, total }]}
      waitingCount={0} works={[]} directory={{ retry: vi.fn() }} openDirectory={openDirectory} expand={vi.fn()} navigate={navigate} />
  ));
  await render(false);
  expect(row("网页")).toBeNull();
  const top = [...host.querySelectorAll(".aoa-sidebar__items .aoa-nav:not(.aoa-nav--sub)")].map(el => el.getAttribute("aria-label"));
  expect(top).toEqual(["对话", "全部工作", "工作流", "聊天渠道", "GitHub", "Webhook"]);
  expect([...host.querySelectorAll(".settings-group-label")].map(el => el.textContent)).toEqual(["渠道"]);
  expect(row("对话")?.getAttribute("aria-current")).toBe("page");
  expect(!!row("回归讨论")).toBe(children);
  if (children) {
    expect(row("对话")!.parentElement?.contains(row("发布交接"))).toBe(true);
    await act(async () => row("发布交接")!.click());
    expect(navigate).toHaveBeenCalledWith(base + "?place=web-1");
  }
  if (all) {
    await act(async () => row(all)!.click());
    expect(openDirectory).toHaveBeenCalledWith("web");
  } else expect(host.textContent).not.toContain("会话 ›");
  await render(true);
  expect(row("回归讨论")).toBeNull();
  expect(row("网页")).toBeNull();
  expect(row("对话")?.getAttribute("aria-current")).toBe("page");
  await act(async () => row("对话")!.click());
  expect(navigate).toHaveBeenCalledWith(base);
});

it("omits the visible search button in Settings while keeping keyboard palette search functional", async () => {
  await act(async () => root.render(<WorkspaceSidebar viewer={{ email: "review@example.invalid", agents: [agent] }}
    agent={agent} compact={false} area="settings" returnAddress="/a/acme" rooms={[]} path="/a/acme/settings"
    searchOpen waitingCount={0} works={[]} directory={{ retry: vi.fn() }} openDirectory={vi.fn()} expand={vi.fn()} navigate={vi.fn()} />));
  expect(host.querySelector('[aria-label="搜索会话和工作"]')).toBeNull();
  const dialog = document.querySelector('[role="dialog"]')!;
  expect(dialog.querySelector('[role="status"]')?.textContent).toBe("暂无最近会话或工作。");
  expect(dialog.querySelector('[role="option"]')).toBeNull();
  expect(host.querySelector("nav input")).toBeNull();
  await act(async () => root.render(<WorkspaceSidebar viewer={{ email: "review@example.invalid", agents: [agent] }}
    agent={agent} compact area="settings" returnAddress="/a/acme" rooms={[]} path="/a/acme/settings"
    waitingCount={0} works={[]} directory={{ retry: vi.fn() }} openDirectory={vi.fn()} expand={vi.fn()} navigate={vi.fn()} />));
  expect(host.querySelector('[aria-label="搜索会话和工作"]')).toBeNull();
});

it("selects the verified source in the compact rail, including rooms outside the recent page", async () => {
  const base = "/a/acme";
  const rooms = workspaceRooms(agent, [{ channel: "feishu_group", name: "最近群", id: "group" }], id => base + "?place=" + id);
  const render = (compact: boolean, id: string, activeChannel?: string) => act(() => root.render(
    <WorkspaceSidebar viewer={{ email: "member", agents: [agent] }} agent={agent} area="chat"
      returnAddress={base} path={base + "?place=" + id} compact={compact} activeChannel={activeChannel} rooms={rooms}
      waitingCount={0} works={[]} directory={{ retry: vi.fn() }} openDirectory={vi.fn()} expand={vi.fn()} navigate={vi.fn()} />,
  ));
  const current = () => [...host.querySelectorAll('[aria-current="page"]')].map(row => row.getAttribute("aria-label"));
  await render(false, "group", "feishu");
  expect(current()).toEqual(["最近群"]);
  await render(true, "group", "feishu");
  expect(current()).toEqual(["聊天渠道"]);
  await render(true, "deep", "github");
  expect(current()).toEqual(["GitHub"]);
  await render(true, "unverified");
  expect(current()).toEqual([]);
});

it("uses channel-appropriate collection labels in the expanded sidebar", async () => {
  const base = "/a/acme";
  const repo = { channel: "github" as const, name: "acme/click", id: "repo" };
  const hook = { channel: "webhook" as const, name: "发布系统", id: "hook" };
  const rooms = workspaceRooms(agent, [repo, hook], id => base + "?place=" + id);
  await act(() => root.render(
    <WorkspaceSidebar viewer={{ email: "member", agents: [agent] }} agent={agent} area="chat"
      returnAddress={base} path={base + "?place=repo"} compact={false} activeChannel="github" rooms={rooms}
      recentChannels={[{ channel: "github", items: [repo], total: 4 }, { channel: "webhook", items: [hook], total: null }]}
      waitingCount={0} works={[]} directory={{ retry: vi.fn() }} openDirectory={vi.fn()} expand={vi.fn()} navigate={vi.fn()} />,
  ));
  expect(host.querySelector('[aria-label="全部 4 个仓库 ›"]')).not.toBeNull();
  expect(host.querySelector('[aria-label="全部 4 个会话 ›"]')).toBeNull();
  await act(() => host.querySelector<HTMLButtonElement>('[aria-label="Webhook"]')!.click());
  expect(host.querySelector('[aria-label="全部来源 ›"]')).not.toBeNull();
});

it("groups settings navigation into workspace and personal sections and marks overview current", async () => {
  const owner = { ...agent, role: "owner" as const };
  await act(() => root.render(
    <WorkspaceSidebar viewer={{ email: "owner@example.invalid", agents: [owner] }} agent={owner} area="settings"
      returnAddress="/a/acme" path="/a/acme/settings" compact={false} rooms={[]}
      waitingCount={0} works={[]} directory={{ retry: vi.fn() }} openDirectory={vi.fn()} expand={vi.fn()} navigate={vi.fn()} />,
  ));
  expect([...host.querySelectorAll(".settings-group-label")].map(el => el.textContent)).toEqual(["工作台", "个人"]);
  expect(host.querySelector('[aria-current="page"]')?.getAttribute("aria-label")).toBe("概览");
});

it("only promotes an API-verified repository into the GitHub heading and wires FormPage aria-labelledby", async () => {
  vi.stubGlobal("fetch", async (url: string) => {
    if (url.includes("/authorizations")) return Response.json({ authorizations: [], can: { viewMembers: false } });
    if (url.includes("repository=bad%2Frepo")) return new Response(null, { status: 400 });
    return Response.json({ resource: { repository: "acme/click", id: 1 }, actions: [] });
  });
  await act(async () => root.render(<GitHubSettings name="Acme" agent="acme"
    params={new URLSearchParams({ repository: "bad/repo" })} onExpired={vi.fn()} navigate={vi.fn()} />));
  const heading = host.querySelector("h1")!;
  expect(heading.textContent).toBe("GitHub 仓库能力");
  expect(host.querySelector('[data-template="form"]')?.getAttribute("aria-labelledby")).toBe(heading.id);
  await act(async () => root.render(<GitHubSettings name="Acme" agent="acme"
    params={new URLSearchParams({ repository: "acme/click" })} onExpired={vi.fn()} navigate={vi.fn()} />));
  expect(host.querySelector("h1")?.textContent).toBe("acme/click 的仓库能力");
});

it("keeps the same button element and keyboard focus across SidebarToggle collapse and expand", async () => {
  const render = (expanded: boolean) =>
    act(() => root.render(<SidebarToggle controls="workspace-sidebar" expanded={expanded} onToggle={vi.fn()} />));
  await render(true);
  const button = host.querySelector<HTMLButtonElement>("button.sidebar-toggle")!;
  button.focus();
  expect(document.activeElement).toBe(button);
  await render(false);
  expect(host.querySelector("button.sidebar-toggle")).toBe(button);
  expect(document.activeElement).toBe(button);
  await render(true);
  expect(host.querySelector("button.sidebar-toggle")).toBe(button);
  expect(document.activeElement).toBe(button);
});

it("renders the footer personal account menu with Settings, My Authorizations, and Sign out", async () => {
  const navigate = vi.fn();
  const onLogout = vi.fn();
  await act(async () => root.render(
    <WorkspaceSidebar viewer={{ email: "owner@example.invalid", agents: [agent] }} agent={agent} area="chat"
      returnAddress="/a/acme" path="/a/acme" compact={false} rooms={[]} waitingCount={0} works={[]}
      directory={{ retry: vi.fn() }} openDirectory={vi.fn()} expand={vi.fn()} navigate={navigate} onLogout={onLogout} />,
  ));
  const trigger = host.querySelector<HTMLButtonElement>('.account-trigger[aria-label="账号与设置，owner@example.invalid"]')!;
  expect(trigger).not.toBeNull();
  expect(trigger.textContent).toContain("owner@example.invalid");
  await act(async () => {
    trigger.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, ctrlKey: false }));
  });
  const menu = document.querySelector('[role="menu"][aria-label="账号与设置"]')!;
  expect(menu).not.toBeNull();
  const items = [...menu.querySelectorAll<HTMLElement>('[role="menuitem"]')];
  expect(items.map(el => el.textContent?.trim())).toEqual(["设置", "我的授权", "退出登录"]);
  await act(async () => items[2]!.click());
  expect(onLogout).toHaveBeenCalledTimes(1);
});

it("renders All Works as a clean single row with accent waiting badge, folds omitted-group notice into tooltip, and splits account email", async () => {
  const navigate = vi.fn();
  const base = "/a/acme";
  const group = { channel: "feishu_group" as const, name: "测试 aoa", id: "group" };
  const rooms = workspaceRooms(agent, [group], id => base + "?place=" + id);
  await act(async () => root.render(
    <WorkspaceSidebar viewer={{ email: "owner@example.invalid", agents: [agent] }} agent={agent} area="works"
      returnAddress={base} path={base + "/works/w1"} compact={false}
      rooms={rooms} recentChannels={[{ channel: "feishu_group", items: [group], total: 2 }]}
      waitingCount={1}
      works={[{ id: "w1", title: "哨兵测试", state: "待确认", author: "owner", place: "网页私聊", worker: "", updatedAt: 1, needsMe: true, message: null, askMessage: null, replies: [] }]}
      directory={{ data: { items: [], notices: ["large_groups_omitted"] }, retry: vi.fn() }}
      openDirectory={vi.fn()} expand={vi.fn()} navigate={navigate} />,
  ));
  const badge = host.querySelector<HTMLElement>('[data-nav-count]')!;
  expect(badge.textContent).toBe("1");
  expect(badge.className).toContain("aoa-badge--needs");
  const allWorks = host.querySelector<HTMLButtonElement>('[aria-label="全部工作"]')!;
  expect(allWorks.getAttribute("aria-description")).toBe("有 1 件待你处理");
  expect(allWorks.getAttribute("aria-current")).toBe("page");
  expect(host.querySelector('[aria-label="哨兵测试"]')).toBeNull();
  expect(host.querySelector(".directory-notice")).toBeNull();
  const allRooms = host.querySelector<HTMLButtonElement>('[aria-label="全部会话 ›"]')!;
  expect(allRooms.getAttribute("aria-description")).toBe("部分大群暂不在这里显示");
  expect(allRooms.querySelector(".sidebar-info-mark")).not.toBeNull();
  expect(host.querySelector(".sidebar-subtree")).not.toBeNull();
  expect(host.querySelector(".account-email small")?.textContent).toBe("@example.invalid");
  await act(async () => allWorks.click());
  expect(navigate).toHaveBeenCalledWith(base + "/works");
});

it("hides redundant all-channel links when every item is shown and highlights the all-channel row on directory pages", async () => {
  const base = "/a/acme";
  const repo = { channel: "github" as const, name: "acme/click", id: "repo" };
  const rooms = workspaceRooms(agent, [repo], id => base + "?place=" + id);
  await act(() => root.render(
    <WorkspaceSidebar viewer={{ email: "member@example.invalid", agents: [agent] }} agent={agent} area="chat"
      returnAddress={base} path={base + "?place=repo"} compact={false} activeChannel="github" rooms={rooms}
      recentChannels={[{ channel: "github", items: [repo], total: 1 }]}
      waitingCount={0} works={[]} directory={{ retry: vi.fn() }} openDirectory={vi.fn()} expand={vi.fn()} navigate={vi.fn()} />,
  ));
  expect(host.querySelector('[aria-label="全部 1 个仓库 ›"]')).toBeNull();
  await act(() => root.render(
    <WorkspaceSidebar viewer={{ email: "member@example.invalid", agents: [agent] }} agent={agent} area="chat"
      returnAddress={base} path={base + "?places=1&channel=github"} compact={false} activeChannel="github" rooms={rooms}
      recentChannels={[{ channel: "github", items: [repo], total: 4 }]}
      waitingCount={0} works={[]} directory={{ retry: vi.fn() }} openDirectory={vi.fn()} expand={vi.fn()} navigate={vi.fn()} />,
  ));
  expect(host.querySelector('[aria-label="全部 4 个仓库 ›"]')?.getAttribute("aria-current")).toBe("page");
  expect(host.querySelector('[aria-label="GitHub"]')?.getAttribute("aria-current")).toBeNull();
});

it("keeps the Feishu all-conversations row and its ⓘ while large groups are left out, even when every listed room is shown", async () => {
  const base = "/a/acme";
  const group = { channel: "feishu_group" as const, name: "测试 aoa", id: "group" };
  const rooms = workspaceRooms(agent, [group], id => base + "?place=" + id);
  const render = (notices: ["large_groups_omitted"] | undefined) => act(() => root.render(
    <WorkspaceSidebar viewer={{ email: "member@example.invalid", agents: [agent] }} agent={agent} area="chat"
      returnAddress={base} path={base} compact={false} rooms={rooms}
      recentChannels={[{ channel: "feishu_group", items: [group], total: 1 }]}
      waitingCount={0} works={[]} directory={{ data: { items: [], ...(notices && { notices }) }, retry: vi.fn() }}
      openDirectory={vi.fn()} expand={vi.fn()} navigate={vi.fn()} />,
  ));
  await render(undefined);
  expect(host.querySelector('[aria-label="全部 1 个会话 ›"]')).toBeNull();
  await render(["large_groups_omitted"]);
  expect(host.querySelector('[aria-label="全部 1 个会话 ›"]')).toBeNull();
  const all = host.querySelector<HTMLButtonElement>('[aria-label="全部会话 ›"]')!;
  expect(all).not.toBeNull();
  expect(all.getAttribute("aria-description")).toBe("部分大群暂不在这里显示");
  expect(all.querySelector(".sidebar-info-mark")).not.toBeNull();
  // Opening it: the Feishu directory page says the line itself, so the row stays current without its ⓘ.
  await act(() => root.render(
    <WorkspaceSidebar viewer={{ email: "member@example.invalid", agents: [agent] }} agent={agent} area="chat"
      returnAddress={base} path={base + "?places=1&channel=feishu_group"} compact={false} activeChannel="feishu" rooms={rooms}
      recentChannels={[{ channel: "feishu_group", items: [group], total: 1 }]} showDirectoryNotices={false}
      waitingCount={0} works={[]} directory={{ data: { items: [], notices: ["large_groups_omitted"] }, retry: vi.fn() }}
      openDirectory={vi.fn()} expand={vi.fn()} navigate={vi.fn()} />,
  ));
  const open = host.querySelector<HTMLButtonElement>('[aria-label="全部会话 ›"]')!;
  expect(open).not.toBeNull();
  expect(open.getAttribute("aria-current")).toBe("page");
  expect(host.querySelector(".sidebar-info-mark")).toBeNull();
  expect([...host.querySelectorAll('[aria-current="page"]')]).toEqual([open]);
});

it("marks the web all-conversations row, not 对话, as current on the web directory page", async () => {
  const base = "/a/acme";
  const web = [{ channel: "web" as const, name: "我的网页私聊", id: "w1" }, { channel: "web" as const, name: "发布交接", id: "w2" }];
  const render = (path: string, activeChannel?: string) => act(() => root.render(
    <WorkspaceSidebar viewer={{ email: "member@example.invalid", agents: [agent] }} agent={agent} area="chat"
      returnAddress={base} path={path} compact={false} activeChannel={activeChannel}
      rooms={workspaceRooms(agent, web, id => base + "?place=" + id)}
      recentChannels={[{ channel: "web", items: web, total: 3 }]}
      waitingCount={0} works={[]} directory={{ retry: vi.fn() }} openDirectory={vi.fn()} expand={vi.fn()} navigate={vi.fn()} />,
  ));
  await render(base + "?places=1&channel=web", "web");
  expect(host.querySelector('[aria-label="全部 3 个会话 ›"]')?.getAttribute("aria-current")).toBe("page");
  expect(host.querySelector('[aria-label="对话"]')?.getAttribute("aria-current")).toBeNull();
  await render(base);
  expect(host.querySelector('[aria-label="对话"]')?.getAttribute("aria-current")).toBe("page");
  expect(host.querySelector('[aria-label="全部 3 个会话 ›"]')?.getAttribute("aria-current")).toBeNull();
});

it("shows the way to link a chat account under that channel until the account is linked", async () => {
  const navigate = vi.fn();
  const base = "/a/acme";
  const linkable = { id: "feishu", display_name: "飞书" };
  const render = (linkChannel?: typeof linkable) => act(() => root.render(
    <WorkspaceSidebar viewer={{ email: "owner@example.invalid", agents: [agent] }} agent={agent} area="chat"
      returnAddress={base} path={base} compact={false} rooms={[]} waitingCount={0} works={[]}
      directory={{ retry: vi.fn() }} linkChannel={linkChannel}
      openDirectory={vi.fn()} expand={vi.fn()} navigate={navigate} />,
  ));
  await render(linkable);
  // The channel is listed even with no conversations, so the way in has a place.
  expect(host.querySelector('[aria-label="飞书"]')).not.toBeNull();
  const prompt = host.querySelector<HTMLButtonElement>('[aria-label="' + linkPromptLabel("飞书") + '"]')!;
  expect(prompt).not.toBeNull();
  expect(prompt.closest(".sidebar-subtree")).not.toBeNull();
  expect(prompt.hasAttribute("data-muted")).toBe(true);
  await act(async () => prompt.click());
  expect(navigate).toHaveBeenCalledWith(base + "/settings/account?section=identity");
  await render(undefined);
  expect(host.querySelector('[aria-label="' + linkPromptLabel("飞书") + '"]')).toBeNull();
});
