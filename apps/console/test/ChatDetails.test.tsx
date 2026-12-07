import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { Chat, type Message } from "../src/Chat";
import type { WorkSummary } from "../src/work";

it("opens the run panel once even when the reply also has a work result, and preserves the legacy work link", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  const run = {
    scope: "web",
    turn_id: "turn",
    started_at: 1,
    ended_at: 2001,
    outcome: "delivered",
    reason_code: "channel_accepted",
  } as const;
  const reply: Message = { id: "reply", seq: 1, at: 2001, author: "agent", text: "已发出。", run };
  const work: WorkSummary = {
    id: "work",
    title: "回归摘要",
    state: "已完成",
    author: "你",
    place: "网页",
    worker: "",
    updatedAt: 2001,
    needsMe: false,
    message: null,
    askMessage: null,
    resultMessage: reply.id,
    replies: [reply.id],
  };
  const openRun = vi.fn(),
    openWork = vi.fn();
  const render = (...messages: Message[]) =>
    act(async () =>
      root.render(
        <Chat
          active={false}
          name="工作伙伴"
          avatar=""
          messages={messages}
          pending={[]}
          works={[work]}
          openWork={openWork}
          openRun={openRun}
          send={vi.fn()}
        />,
      ),
    );
  try {
    const request: Message = { ...reply, author: "person", id: "input", seq: 0 };
    await render(request);
    expect(host.querySelector(".aoa-statusline")?.textContent).toContain("已提交");
    await render(request, reply);
    expect(host.querySelectorAll(".aoa-statusline")).toHaveLength(1);
    expect(host.querySelector("article.aoa-msg--mine .aoa-statusline")).toBeNull();
    const row = host.querySelector("article.aoa-msg--agent")!;
    const actions = Array.from(row.querySelectorAll("button")).filter(
      (b) => b.getAttribute("aria-label") !== "引用回复",
    );
    expect(actions.map((b) => b.textContent)).toEqual(["详情"]);
    await act(async () => actions[0].click());
    expect(openRun.mock.calls[0][0]).toEqual(run);
    expect(openWork).not.toHaveBeenCalled();
    const failed = { ...run, outcome: "send_failed", reason_code: "channel_refused" } as const;
    await render(
      { ...request, run: failed },
      { ...reply, run: failed },
      { ...reply, id: "last", seq: 2, run: failed },
    );
    expect(host.querySelectorAll(".aoa-statusline")).toHaveLength(1);
    expect(
      Array.from(host.querySelectorAll("article"))
        .at(-1)
        ?.querySelector(".status-word")
        ?.getAttribute("data-attention"),
    ).toBe("fail");
    await render({ ...reply, run: null });
    await act(async () =>
      host.querySelector<HTMLButtonElement>('button[aria-label="查看工作结果，回归摘要"]')!.click(),
    );
    expect(openWork).toHaveBeenCalledWith("work");
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("keeps the private channel status and offers a channel-specific read-only footer", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  const message: Message = {
    id: "feishu:a:1", seq: 1, at: 2, text: "已发出。", author: "agent",
    run: { scope:"chat", turn_id:"original", outcome:"delivered", reason_code:"channel_accepted", started_at:1, ended_at:2 },
  };
  try {
    await act(async () => root.render(<Chat active={false} name="工作伙伴" avatar="" messages={[message]}
      pending={[]} works={[]} openWork={vi.fn()} openRun={vi.fn()} channelName="团队聊天" />));
    expect(host.querySelector("footer")?.textContent).toBe("请在团队聊天中回复。");
    expect(host.querySelector(".aoa-statusline button")).toBeTruthy();
    expect(host.querySelector("textarea, .composer-skip, [aria-label='引用回复']")).toBeNull();
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
