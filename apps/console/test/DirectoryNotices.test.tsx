import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { App } from "../src/main";

const agent = { id: "acme", name: "Acme", role: "owner" as const, chat_channels: [{ id: "feishu", display_name: "飞书" }] };
let root: ReturnType<typeof createRoot>;
let host: HTMLElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const LINE = "部分大群暂不在这里显示";
it.each([
  ["feishu_group", true],
  ["", true],
  ["github", false],
  ["webhook", false],
  ["web", false],
] as const)("shows the large-group line on the %s directory page: %s", async (channel, shown) => {
  vi.stubGlobal("fetch", async (input: string) => {
    const url = new URL(input, "http://fixture.invalid");
    if (url.pathname.endsWith("/session")) return Response.json({ email: "owner@example.invalid", agents: [agent] });
    if (url.pathname.endsWith("/places")) {
      if (url.searchParams.get("view") === "recent") return Response.json({ channels: [], notices: ["large_groups_omitted"] });
      return Response.json({ items: [], canContinue: false, notices: ["large_groups_omitted"] });
    }
    return Response.json({ items: [], works: [], channels: [] });
  });
  vi.spyOn(crypto.subtle, "digest").mockResolvedValue(new ArrayBuffer(32));
  history.replaceState(null, "", "/a/acme?places=1" + (channel ? "&channel=" + channel : ""));
  await act(() => root.render(<App />));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  const main = host.querySelector("main")!;
  expect(main).not.toBeNull();
  expect(main.textContent?.includes(LINE)).toBe(shown);
});

it.each([
  [true, "这一批暂未找到可查看的仓库，可继续查找。", false],
  [false, "这里还没有可查看的仓库。", true],
] as const)("distinguishes an unfinished empty GitHub directory scan from a finished empty one (canContinue=%s)", async (canContinue, expected, claimsNone) => {
  vi.stubGlobal("fetch", async (input: string) => {
    const url = new URL(input, "http://fixture.invalid");
    if (url.pathname.endsWith("/session")) return Response.json({ email: "owner@example.invalid", agents: [agent] });
    if (url.pathname.endsWith("/places")) {
      if (url.searchParams.get("view") === "recent") return Response.json({ channels: [], notices: ["large_groups_omitted"] });
      return Response.json({ items: [], canContinue, notices: ["large_groups_omitted"] });
    }
    return Response.json({ items: [], works: [], channels: [] });
  });
  vi.spyOn(crypto.subtle, "digest").mockResolvedValue(new ArrayBuffer(32));
  history.replaceState(null, "", "/a/acme?places=1&channel=github");
  await act(() => root.render(<App />));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  const text = host.querySelector("main")?.textContent ?? "";
  expect(text).toContain(expected);
  expect(text.includes("这里还没有可查看的仓库。")).toBe(claimsNone);
  expect(text.includes("继续查找")).toBe(canContinue);
});
