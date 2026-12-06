import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CommandPalette } from "../src/ui/CommandPalette";
import { IconMessages } from "../src/ui/icons";

const groups = [{
  label: "会话",
  recentLabel: "最近会话",
  items: [{ id: "release", title: "发布协作", detail: "飞书", icon: IconMessages }],
}];
const onSelect = vi.fn();
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let input: HTMLInputElement;

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  onSelect.mockClear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(
    <CommandPalette label="搜索会话和工作" trigger={<button>搜索</button>}
      groups={groups} noMatch="没有匹配项" empty="暂无记录" onSelect={onSelect} />,
  ));
  await act(async () => host.querySelector("button")!.click());
  input = document.querySelector<HTMLInputElement>('[role="combobox"]')!;
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

async function press(key: string, keyCode: number, isComposing: boolean) {
  const event = new KeyboardEvent("keydown", { key, keyCode, isComposing, bubbles: true, cancelable: true });
  await act(async () => { input.dispatchEvent(event); });
}

it.each([
  ["Enter", 13, true],
  ["Enter", 229, false],
  ["Escape", 27, true],
  ["Escape", 229, false],
] as const)("keeps the palette open during IME %s (keyCode %d, isComposing %s)", async (key, keyCode, isComposing) => {
  await press(key, keyCode, isComposing);
  expect(onSelect).not.toHaveBeenCalled();
  expect(document.querySelector('[role="combobox"]')).toBe(input);
  await press(key, key === "Enter" ? 13 : 27, false);
  expect(onSelect.mock.calls).toEqual(key === "Enter" ? [["release"]] : []);
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});
