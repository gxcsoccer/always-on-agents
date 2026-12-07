import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WorkPage } from "../src/WorkPage";
import type { WorkDetail } from "../src/work";

const work: WorkDetail = {
  id: "sample", title: "核对结果", state: "已完成", author: "你", place: "网页私聊", worker: "安薄",
  updatedAt: 1, needsMe: false, message: null, askMessage: null, replies: [], request: "请核对结果",
  canAdd: false, steps: [{ id: "step", label: "结果", text: "已核对", actor: "安薄", at: 1 }],
};

let host: HTMLDivElement, root: ReturnType<typeof createRoot>;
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

function Page({ detail, chat = vi.fn() }: { detail: WorkDetail; chat?: () => void }) {
  const [pane, setPane] = useState("过程");
  return <WorkPage work={detail} pane={pane} selectPane={setPane} chat={chat} submit={vi.fn()} />;
}

async function openTab(group: string, label: string) {
  const tab = [...host.querySelectorAll<HTMLButtonElement>(`[role="tablist"][aria-label="${group}"] [role="tab"]`)]
    .find(button => button.textContent === label)!;
  expect(tab.disabled).toBe(false);
  await act(async () => tab.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 })));
  expect(tab.getAttribute("aria-selected")).toBe("true");
}

it.each([false, true])("shows the selected evidence tab with its own empty state (compact=%s)", async compact => {
  vi.stubGlobal("matchMedia", () => ({ matches: compact, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  await act(async () => root.render(<Page detail={work} />));
  if (compact) await openTab("工作详情", "工作台");
  const panel = () => host.querySelector('.bench [role="tabpanel"][data-state="active"]')!.textContent;
  for (const [tab, message] of [["改动", "文件改动"], ["计划", "计划记录"], ["产出", "产出记录"]]) {
    await openTab("工作台", tab);
    expect(panel()).toContain(message);
  }
  await act(async () => root.render(<Page detail={{ ...work, steps: [{ ...work.steps[0], outputs: ["核对摘要"] }] }} />));
  expect(panel()).toBe("核对摘要");
  const chat = vi.fn();
  await openTab("工作台", "步骤");
  await act(async () => root.render(<Page chat={chat} detail={{ ...work, steps: [{ ...work.steps[0], actor: "你", text: "" }] }} />));
  expect(panel()).toContain("这一步没有详细记录。");
  const stepLink = host.querySelector<HTMLButtonElement>(".step-link")!;
  expect(stepLink.textContent).toContain("查看完整结果");
  expect(stepLink.getAttribute("aria-pressed")).toBe("true");
  const backToChat = host.querySelector<HTMLButtonElement>(".work-ended button")!;
  expect(backToChat.textContent).toBe("回到对话");
  await act(async () => backToChat.click());
  expect(chat).toHaveBeenCalledOnce();
});
