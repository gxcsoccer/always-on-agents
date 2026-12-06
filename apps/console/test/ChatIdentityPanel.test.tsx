import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ChatIdentityPanel } from "../src/ChatIdentityPanel";

const code = "TEST-CODE-HERE";
const attempt = "opaque-attempt";
const path = "/v1/web/agents/fixture/identity";
const none = { linking: "available", link: { state: "none" }, linked_entry_kinds: [] };
const http = vi.fn<typeof fetch>();
let root: Root;
let host: HTMLElement;
let expires: number;

function reply(body: object, status = 200, headers?: Record<string, string>) {
  http.mockResolvedValueOnce(new Response(JSON.stringify(body), { status, headers }));
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
  expires = Date.now() + 60000;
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
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
async function mount(configuredChannels?: readonly string[]) {
  await act(async () => root.render(
    <ChatIdentityPanel agent="fixture" name="测试伙伴" focus={false} configuredChannels={configuredChannels} onExpired={vi.fn()} />,
  ));
}
it.each([
  [[], "聊天"],
  [["飞书"], "飞书"],
  [["飞书", "Slack"], "聊天"],
] as const)("uses only a single configured channel name", async (channels, expected) => {
  reply(none);
  await mount(channels);
  expect(host.textContent).toContain("先关联你的" + expected + "账号");
  expect(host.querySelector("button")?.textContent).toBe("关联" + expected + "账号");
});

async function click(label: string, scope: ParentNode = host) {
  const button = Array.from(scope.querySelectorAll("button")).find(b => b.textContent === label);
  expect(button, label).toBeDefined();
  await act(async () => button!.click());
}
async function start() {
  reply(none);
  await mount();
  reply({ code, attempt, expires_at: expires }, 201);
  await click("关联聊天账号");
}
async function advance(ms: number) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}
const live = () => host.querySelector("[aria-live=polite]")?.textContent;
const displayedCode = () => host.querySelector(".identity-code")?.textContent;
const pollPaths = () => http.mock.calls.map(([url]) => String(url)).filter(url => url.includes("/challenge"));

it("retains the code during a polling 503, then recovers on the same attempt", async () => {
  await start();
  reply({ error: "chat_verification_unavailable" }, 503);
  await advance(3000);
  expect(displayedCode()).toBe(code);
  expect(host.textContent).toContain("稍后会自动重试");
  reply({ state: "awaiting_browser", attempt, expires_at: expires, display_name: "林澈" });
  await advance(3000);
  expect(pollPaths()).toEqual(Array(2).fill(path + "/challenge?attempt=" + attempt));
  expect(host.textContent).toContain("林澈");
  expect(live()).toContain("请核对聊天账号");
});

it("honors a polling 429 without reissuing the code or resetting its deadline", async () => {
  await start();
  reply({ error: "retry_later", retry_at: Date.now() + 12000 }, 429);
  await advance(3000);
  await advance(8999);
  expect(pollPaths()).toHaveLength(1);
  expect(displayedCode()).toBe(code);
  expect(host.querySelector(".identity-time")?.textContent).toContain("0:49");
  reply({ state: "refused" });
  await advance(1);
  expect(pollPaths()).toEqual(Array(2).fill(path + "/challenge?attempt=" + attempt));
  expect(live()).toBe("聊天端已拒绝关联");
});

it("expires at the original deadline even when the rate limit lasts longer", async () => {
  expires = Date.now() + 8000;
  await start();
  reply({ error: "retry_later", retry_at: Date.now() + 120000 }, 429);
  await advance(3000);
  await advance(5000);
  expect(displayedCode()).toBeUndefined();
  expect(live()).toBe("关联码已过期");
  await advance(30000);
  expect(pollPaths()).toHaveLength(1);
});

it("focuses the issued step and keeps the code out of storage, navigation and request URLs", async () => {
  const storage = vi.spyOn(Storage.prototype, "setItem");
  const push = vi.spyOn(history, "pushState"), replace = vi.spyOn(history, "replaceState");
  const original = location.href;
  await start();
  expect(document.activeElement).toBe(host.querySelector(".identity-step h3"));
  expect(live()).toBe("关联码已准备好。");
  reply({ state: "waiting", attempt, expires_at: expires });
  await advance(3000);
  reply({ state: "cancelled" });
  await click("取消");
  expect(live()).toBe("此次关联已取消");
  expect(storage).not.toHaveBeenCalled();
  expect(push).not.toHaveBeenCalled();
  expect(replace).not.toHaveBeenCalled();
  expect(location.href).toBe(original);
  expect(JSON.stringify([localStorage, sessionStorage, http.mock.calls])).not.toContain(code);
});

it("unlinks using the generation observed on the linked response and rereads the account", async () => {
  reply({ ...none, link: { state: "linked", display_name: "林澈" } }, 200, { ETag: '"7"' });
  await mount();
  expect(live()).toBe("已关联聊天账号。");
  await click("解除关联");
  reply({ state: "unlinked" });
  reply(none);
  await click("解除关联", document.querySelector("[role=alertdialog]")!);
  const unlink = http.mock.calls.find(([url]) => url === path + "/unlink");
  expect(unlink?.[1]?.method).toBe("POST");
  expect(JSON.parse(String(unlink?.[1]?.body))).toEqual({ generation: 7 });
  expect(http.mock.calls.at(-1)?.[0]).toBe(path);
  expect(host.textContent).toContain("先关联你的聊天账号");
});
