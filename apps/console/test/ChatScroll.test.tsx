import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { Chat, type Message } from "../src/Chat";

it("follows a growing composer until the reader moves up, and preserves the visible position when loading history", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let resized = () => {};
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: () => void) { resized = callback; }
    observe() {}
    disconnect() {}
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const message = (seq: number): Message => ({
    id: String(seq), seq, at: seq, author: "person", text: "检查结果",
    quote: seq % 2 ? "__init__ <details>" : "**检查完成**",
    quote_author: seq % 2 ? "person" : "agent",
  });
  let height = 900;
  let top = 0;
  const messages = [message(3), message(4)];
  let capture: (() => void) | undefined;
  const render = (rows: Message[], active: boolean) => act(async () => root.render(
    <Chat active={active} messages={rows} pending={[]} works={[]} name="安薄" avatar="/avatar"
      send={vi.fn()} openWork={vi.fn()} older={{loading: false, load: fn => { capture = fn; }}} />
  ));
  try {
    await render(messages, false);
    const scroller = host.querySelector<HTMLElement>(".chat-scroll")!;
    Object.defineProperties(scroller, {
      scrollHeight: { get: () => scroller.querySelectorAll("article").length * 400 },
      clientHeight: { get: () => height - (host.querySelector(".aoa-composer__quote") ? 40 : 0) },
      scrollTop: { get: () => top, set: (value: number) => { top = Math.max(0, Math.min(scroller.scrollHeight - scroller.clientHeight, value)); } },
    });
    await render(messages, true);
    expect(top).toBe(0);
    scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -1, bubbles: true }));
    height = 500;
    resized();
    expect(top).toBe(300);
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="引用回复"]')!.click());
    expect(top).toBe(340);
    await act(async () => host.querySelector("textarea")!.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true })
    ));
    expect(top).toBe(300);
    height = 420;
    resized();
    expect(top).toBe(380);
    scroller.dispatchEvent(new WheelEvent("wheel", {deltaY: -1, bubbles: true}));
    scroller.scrollTop = 379;
    scroller.dispatchEvent(new Event("scroll"));
    height = 390;
    resized();
    expect(top).toBe(379);
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true }));
    scroller.scrollTop = 410;
    scroller.dispatchEvent(new Event("scroll"));
    height = 385;
    resized();
    expect(top).toBe(415);
    scroller.scrollTop = 109;
    scroller.dispatchEvent(new Event("scroll"));
    await act(async () => host.querySelector<HTMLButtonElement>(".older")!.click());
    capture!();
    await render([message(1), message(2), ...messages], true);
    resized();
    expect(top).toBe(909);
    expect(Array.from(host.querySelectorAll(".aoa-quote")).slice(-2).map(q => q.textContent))
      .toEqual(["__init__ <details>", "检查完成"]);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
