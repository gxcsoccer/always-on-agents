import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GitHubSettings } from "../src/ChannelAccess";
import { WorkspaceSidebar } from "../src/components/WorkspaceSidebar";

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

it.each([1, 2, null])("retains a Web directory entry unless its count is exactly one (%s)", async total => {
  const web = { channel: "web" as const, name: "我的网页私聊", id: "my-web" };
  const navigate = vi.fn();
  await act(async () => root.render(<WorkspaceSidebar viewer={{ email: "review@example.invalid", agents: [agent] }}
    agent={agent} compact={false} area="chat" returnAddress="/a/acme" path="/a/acme"
    rooms={[{ channel: "web", channelName: "网页", name: web.name, path: "/a/acme" }]}
    recentChannels={[{ channel: "web", items: [web], total }]} waitingCount={0} works={[]}
    directory={{ retry: vi.fn() }} openDirectory={vi.fn()} expand={vi.fn()} navigate={navigate} />));
  expect(!!host.querySelector('[aria-label="网页"]')).toBe(total !== 1);
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="对话"]')!.click());
  expect(navigate).toHaveBeenCalledWith("/a/acme");
});
