import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { OAuthIdentity } from "../src/OAuthIdentity";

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
