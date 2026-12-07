import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { App } from "../src/main";
import { WorkspaceSearch } from "../src/components/WorkspaceSearch";

const agent = { id: "acme", name: "Acme", role: "owner" as const, chat_channels: [] };
const match = { id: "one", title: "Review PR", place: { name: "仓库", channel: "github" } };
let root: ReturnType<typeof createRoot>;
let host: HTMLElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it.each([
  ["budget", "PR", "只找了最近的工作，更早的可以去全部工作里找。", true],
  ["budget", "absent", "最近的工作里没有找到，可以去全部工作里继续找。", false],
  ["failure", "PR", "有些工作暂时读不到。", true],
  ["complete", "PR", null, true],
] as const)("bounds work reads and describes %s results for %s", async (scenario, term, note, hasMatch) => {
  const pages: string[] = [];
  vi.stubGlobal("fetch", async (input: string) => {
    const url = new URL(input, "http://fixture.invalid");
    if (!url.pathname.endsWith("/works")) return Response.json({ items: [] });
    pages.push(url.searchParams.get("cursor") ?? "first");
    if (pages.length === 1) return Response.json({ items: [match], nextCursor: "second" });
    if (scenario === "failure") return Response.json({ error: "quota" }, { status: 429 });
    return Response.json({ items: [], nextCursor: scenario === "budget" ? "third" : null });
  });
  await act(() => root.render(<WorkspaceSearch open agent={agent} viewer="owner" rooms={[]} works={[]}
    compact={false} expired={vi.fn()} navigate={vi.fn()} />));
  const input = document.querySelector<HTMLInputElement>('[role="combobox"]')!;
  await act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, term);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => vi.advanceTimersByTimeAsync(250));
  expect(pages).toEqual(["first", "second"]);
  const dialog = document.querySelector('[role="dialog"]')!;
  expect(dialog.querySelector('[role="option"]')?.textContent?.includes(match.title) ?? false).toBe(hasMatch);
  expect(dialog.querySelector('[role="status"]')?.textContent ?? null).toBe(note);
});

it.each(["MacIntel", "Linux x86_64"])("opens search only with the platform shortcut on %s", async platform => {
  vi.stubGlobal("navigator", Object.create(window.navigator, { platform: { value: platform } }));
  vi.stubGlobal("fetch", async (url: string) => Response.json(url.endsWith("/session")
    ? { email: "owner@example.invalid", agents: [agent] } : { channels: [], works: [], items: [] }));
  const digest = vi.spyOn(crypto.subtle, "digest").mockResolvedValue(new ArrayBuffer(32));
  history.replaceState(null, "", "/a/acme/settings");
  try {
    await act(() => root.render(<App />));
    const mac = platform === "MacIntel";
    for (const expected of [false, true]) {
      const metaKey = expected === mac;
      const event = new KeyboardEvent("keydown", { key: "k", metaKey, ctrlKey: !metaKey, bubbles: true, cancelable: true });
      await act(() => { window.dispatchEvent(event); });
      expect(event.defaultPrevented).toBe(expected);
      expect(!!document.querySelector(".aoa-command")).toBe(expected);
    }
  } finally {
    history.replaceState(null, "", "/");
    digest.mockRestore();
  }
});

it.each([
  ["owner", true],
  ["member", false],
] as const)("searches role-permitted settings destinations when typing as %s and shows keyboard hints", async (role, seesMembers) => {
  vi.stubGlobal("fetch", async () => Response.json({ items: [] }));
  const navigate = vi.fn();
  await act(() => root.render(<WorkspaceSearch open agent={{ ...agent, role }} viewer={role} rooms={[]} works={[]}
    compact={false} expired={vi.fn()} navigate={navigate} />));
  const dialog = document.querySelector('[role="dialog"]')!;
  expect(dialog.querySelector("footer")?.textContent).toContain("↑↓ 选择 · ↵ 打开 · Esc 关闭");
  expect(dialog.querySelector('[aria-label="设置"]')).toBeNull();
  const input = document.querySelector<HTMLInputElement>('[role="combobox"]')!;
  await act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "成员");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const options = [...dialog.querySelectorAll('[aria-label="设置"] [role="option"]')].map(el => el.textContent);
  expect(options.some(text => text?.includes("成员管理"))).toBe(seesMembers);
});
