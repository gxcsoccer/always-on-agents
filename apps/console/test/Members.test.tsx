import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Members } from "../src/Members";

const directory = { entries: [{ id: "member", email: "sample@gmail.com", role: "member", state: "active", expires: null, joinedAt: null }] };
let host: HTMLDivElement, root: ReturnType<typeof createRoot>;
const http = vi.fn<typeof fetch>(), expired = vi.fn();
beforeEach(() => {
  http.mockReset();
  expired.mockReset();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", http);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
const render = () => act(async () => root.render(<Members agent="acme" role="owner" viewerEmail="owner@gmail.com" onExpired={expired} />));
async function tab(label: string) {
  const button = [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(el => el.textContent === label)!;
  expect(button.disabled).toBe(false);
  await act(async () => button.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 })));
  expect(button.getAttribute("aria-selected")).toBe("true");
}
const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find(el => el.textContent === label)!;
const denied = (status: number) => Response.json({ error: "member_directory_unavailable" }, { status });

it("opens the requests tab and explains that applications are unavailable", async () => {
  http.mockResolvedValue(Response.json(directory));
  await render();
  await tab("申请");
  expect(host.querySelector('[role="tabpanel"][data-state="active"]')?.textContent).toContain("加入申请尚未开放");
  expect(http).toHaveBeenCalledTimes(1);
});

it.each([403, 404])("clears a denied directory and retries only on request after HTTP %s", async status => {
  vi.useFakeTimers();
  http.mockResolvedValueOnce(Response.json(directory)).mockResolvedValueOnce(denied(status));
  await render();
  expect(host.textContent).toContain("sample@gmail.com");
  await act(async () => document.dispatchEvent(new Event("visibilitychange")));
  expect(expired).not.toHaveBeenCalled();
  expect(host.textContent).not.toContain("sample@gmail.com");
  expect(host.textContent).not.toContain("正在读取成员");
  await tab("申请");
  await tab("成员");
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("成员名单");
  await act(async () => {
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(60_000);
  });
  expect(http).toHaveBeenCalledTimes(2);
  http.mockResolvedValueOnce(Response.json(directory));
  await act(async () => button("刷新列表").click());
  expect(http).toHaveBeenCalledTimes(3);
  expect(host.textContent).toContain("sample@gmail.com");
  expect(host.querySelector('[role="alert"]')).toBeNull();
});

it("closes a sensitive confirmation if its mutation loses permission", async () => {
  http.mockResolvedValueOnce(Response.json(directory)).mockResolvedValueOnce(denied(403));
  await render();
  await act(async () => button("移除").click());
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("sample@gmail.com");
  await act(async () => button("移除成员").click());
  expect(expired).not.toHaveBeenCalled();
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(document.body.textContent).not.toContain("sample@gmail.com");
  expect(host.querySelector('[role="alert"]')).not.toBeNull();
  expect(http).toHaveBeenCalledTimes(2);
});

it("refreshes the identity when the session expires", async () => {
  http.mockResolvedValueOnce(denied(401));
  await render();
  expect(expired).toHaveBeenCalledOnce();
});
