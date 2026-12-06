import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { OAuthChannelSettings, OAuthIdentity } from "../src/OAuthIdentity";

const channel = { id: "feishu", display_name: "飞书", linking: "oauth" } as const;
const base = "/v1/web/agents/w/identity/oauth/feishu/";
const record = {
  ok: true, state: "confirmation", channel: "feishu", web_account: "fixture@example.invalid",
  chat_account: "阿澄", chat_second_name: null, chat_avatar_url: null,
  scope: ["authorizations", "workflows"], private_history: false,
};
const fetchMock = vi.fn<typeof fetch>();
const navigate = vi.fn();
let host: HTMLElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", fetchMock);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});
function reply(body: object, status = 200) {
  fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(body), { status }));
}
async function mount(attempt: string | null = "sample") {
  await act(async () => root.render(<OAuthIdentity agent="w" attempt={attempt} channel={channel} navigate={navigate} />));
}
async function click(label: string) {
  const button = [...host.querySelectorAll("button")].find(el => el.textContent === label);
  expect(button).toBeDefined();
  await act(async () => button!.click());
}
it.each([["取消", "cancel", "cancelled"], ["确认关联", "confirm", "linked"]])(
  "submits %s exactly for the current attempt before clearing the callback", async (label, path, state) => {
    reply(record);
    await mount();
    expect(fetchMock.mock.calls[0][0]).toBe(base + "confirmation?attempt=sample");
    expect(document.activeElement?.textContent).toBe("确认关联这两个账号？");
    expect(host.querySelector("img")).toBeNull();
    document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    reply({ ok: true, state });
    await click(label);
    expect(fetchMock).toHaveBeenLastCalledWith(base + path, expect.objectContaining({
      method: "POST", body: '{"attempt":"sample"}', headers: expect.objectContaining({ "X-AOA-Web": "1" }),
    }));
    expect(navigate).toHaveBeenCalledWith("/a/w/settings/account", true);
  });
it.each([{ ...record, private_history: true }, { ...record, channel: "other" }, { ...record, scope: ["workflows"] }])(
  "withholds confirmation on an unexpected sharing scope or channel", async response => {
    reply(response);
    await mount();
    expect(host.textContent).toContain("暂时无法读取账号关联。");
    expect(host.querySelector("h3")).toBeNull();
    expect(navigate).not.toHaveBeenCalled();
  });
it("keeps an expired cancel attempt on the refusal screen until the member restarts", async () => {
  reply(record);
  await mount();
  reply({ error: "expired" }, 410);
  await click("取消");
  expect(host.textContent).toContain("这次关联请求已过期。");
  expect(navigate).not.toHaveBeenCalled();
  await click("重新开始关联");
  expect(navigate).toHaveBeenCalledWith("/a/w/settings/account", true);
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it("falls back to the account initial when the provider avatar fails", async () => {
  reply({ ...record, chat_avatar_url: "https://sample.invalid/avatar", chat_second_name: "Cheng" });
  await mount();
  const image = host.querySelector("img");
  expect(image?.referrerPolicy).toBe("no-referrer");
  expect(image?.width).toBe(24);
  await act(async () => image!.dispatchEvent(new Event("error")));
  expect(host.querySelector("img")).toBeNull();
  expect(host.querySelector(".aoa-avatar")?.textContent).toBe("阿");
  expect(host.textContent).toContain("Cheng");
});
it("copies the exact configured redirect URL and explains unknown delivery", async () => {
  const uri = "https://sample.invalid/v1/identity/feishu/oauth/callback";
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", Object.create(window.navigator, { clipboard: { value: { writeText } } }));
  await act(async () => root.render(<OAuthChannelSettings channel={channel} config={{
    redirect_uri: uri, installed: true, delivery: { connected: null, observed_at: null },
  }} />));
  expect(host.textContent).toContain("暂时无法确认事件是否送达。");
  const button = host.querySelector<HTMLButtonElement>('button[aria-label="复制"]');
  expect(button).toBeTruthy();
  await act(async () => button!.click());
  expect(writeText).toHaveBeenCalledWith(uri);
  expect(host.querySelector('button[aria-label="已复制"]')).toBeTruthy();
});

it("explains a rate-limited start and returns to the account without another POST", async () => {
  const unlinked = { linking: "available", link: { state: "none" } };
  reply(unlinked);
  await mount(null);
  reply({ error: "limited" }, 429);
  await click("关联飞书账号");
  expect(host.textContent).toContain("关联请求过于频繁，请稍后再试。");
  reply(unlinked);
  await click("重新开始关联");
  expect(host.textContent).toContain("尚未关联");
  expect(fetchMock.mock.calls.filter(([, opts]) => opts?.method === "POST")).toHaveLength(1);
  expect(navigate).not.toHaveBeenCalled();
});

it.each([{}, { display_name: "上次关联的姓名", linked_at: 1 }])("shows stored link details when supplied and rereads the temporary identity: %o", async stored => {
  vi.useFakeTimers();
  try {
    reply({ linking: "available", link: { state: "temporarily_unconfirmed", ...stored }, linked_entry_kinds: [] });
    await act(async () => root.render(<OAuthIdentity agent="w" attempt={null}
      channel={{ ...channel, display_name: "团队聊天" }} navigate={navigate} />));
    expect(host.textContent).toContain("暂时无法确认你的团队聊天账号，系统会自动重试，无需操作。");
    expect(host.querySelector("button")).toBeNull();
    expect(host.textContent?.includes("上次关联的姓名")).toBe("display_name" in stored);
    expect(host.textContent?.includes("1970")).toBe("linked_at" in stored);
    reply({ linking: "available", link: { state: "linked", display_name: "阿澄", linked_at: 1 }, linked_entry_kinds: ["feishu"] });
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(host.textContent).toContain("阿澄");
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(Array(2).fill("/v1/web/agents/w/identity"));
  } finally { vi.useRealTimers(); }
});

it("shows the link date and time in the console format, including the year only for older dates", async () => {
  for (const year of [new Date().getFullYear(), new Date().getFullYear() - 1]) {
    const date = new Date(year, 3, 5, 7, 8);
    reply({ linking: "available", link: { state: "linked", display_name: "阿澄", linked_at: date.getTime() }, linked_entry_kinds: ["feishu"] });
    await mount(null);
    expect(host.querySelector("small")?.textContent).toBe(" · " + (year === new Date().getFullYear() ? "" : year + " 年 ") + "4 月 5 日 07:08");
    await act(async () => root.render(null));
  }
});

it.each([["pending", "关联飞书账号"], ["suspended", "重新关联"]])(
  "lets a %s member start OAuth and leaves the start button locked during navigation", async (state, button) => {
    const assign = vi.spyOn(window.location, "assign").mockImplementation(() => {});
    try {
      reply({ linking: "available", link: { state, expires_at: Date.now() + 30_000 }, linked_entry_kinds: [] });
      await mount(null);
      reply({ ok: true, authorize_url: "https://example.invalid/consent" });
      await click(button);
      await click(button);
      expect(assign).toHaveBeenCalledOnce();
      expect(fetchMock.mock.calls.filter(([url]) => url === base + "start")).toHaveLength(1);
      expect(host.querySelector("button")?.disabled).toBe(true);
    } finally { assign.mockRestore(); }
  },
);

it("rereads a changed account after an unlink precondition fails", async () => {
  fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
    linking: "available", link: { state: "linked", display_name: "阿澄", linked_at: 1 }, linked_entry_kinds: ["feishu"],
  }), { headers: { ETag: '"12"' } }));
  await mount(null);
  await click("解除关联");
  const confirm = [...document.querySelectorAll("button")].find(el => el.textContent === "确认解除关联");
  expect(confirm).toBeDefined();
  reply({ error: "precondition" }, 412);
  reply({ linking: "available", link: { state: "suspended", reason: "reconnect_required" }, linked_entry_kinds: [] });
  await act(async () => confirm!.click());
  expect(host.textContent).toContain("需要重新关联");
  expect(fetchMock.mock.calls[1][0]).toBe("/v1/web/agents/w/identity/unlink");
  expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body))).toEqual({ generation: 12 });
});

it("declines a non-HTTPS authorization destination and a path masquerading as a provider avatar", async () => {
  reply({ ...record, chat_avatar_url: "/not-a-provider-image" });
  await mount();
  expect(host.querySelector("img")).toBeNull();
  reply({ linking: "available", link: { state: "none" }, linked_entry_kinds: [] });
  await mount(null);
  reply({ ok: true, authorize_url: "ftp://example.invalid/" });
  await click("关联飞书账号");
  expect(host.textContent).toContain("暂时无法读取账号关联。");
});
