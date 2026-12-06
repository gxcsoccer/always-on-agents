import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { Composer } from "../src/components/Composer";

it("shows the readable quote and cancels with Escape while keeping the draft focused", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const clearQuote = vi.fn();
  try {
    await act(async () => root.render(<Composer name="Acme" quote="**完成**，保留 `a_b`"
      quoteMarkdown quoteId="sample" clearQuote={clearQuote} send={vi.fn()} />));
    expect(host.querySelector(".quote span")?.textContent).toBe("完成，保留 a_b");
    const cancel = host.querySelector<HTMLButtonElement>('[aria-label="取消引用"]')!;
    cancel.focus();
    await act(async () => { cancel.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(clearQuote).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(host.querySelector("textarea"));
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
