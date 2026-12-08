import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { App } from "../src/main";
import { OAuthChannelSettings, OAuthIdentity } from "../src/OAuthIdentity";
import { linkPromptLabel } from "../src/components/WorkspaceSidebar";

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
  vi.restoreAllMocks();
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

it("explains a rate-limited start under the account row, which keeps its own button as the way to try later", async () => {
  reply({ linking: "available", link: { state: "none" } });
  await mount(null);
  reply({ error: "limited" }, 429);
  await click("关联飞书账号");
  expect(host.querySelector(".identity-problem")?.textContent).toBe("关联请求过于频繁，请稍后再试。");
  expect(host.querySelector(".aoa-panel__row")?.textContent).toContain("尚未关联");
  expect([...host.querySelectorAll("button")].map(b => b.textContent)).toEqual(["关联飞书账号"]);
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

it.each([[409, "conflict", "这个聊天账号暂时无法关联。"], [503, "", "暂时无法读取账号关联。"]] as const)(
  "announces and focuses a failed start (%d)", async (status, error, message) => {
    reply({ linking: "available", link: { state: "none" } });
    await mount(null);
    reply({ error }, status);
    await click("关联飞书账号");
    expect(document.activeElement).toBe(host.querySelector('[role="alert"]'));
    expect(document.activeElement?.textContent).toBe(message);
  },
);
it("handles an unknown state without offering to link the account", async () => {
  reply({ linking: "available", link: { state: "unexpected" } });
  await mount(null);
  expect(host.querySelector('[role="alert"]')?.textContent).toBe("暂时无法读取账号关联。");
  // The row stays, so the page still says what this is about, but it offers no way to start linking.
  expect(host.querySelector(".aoa-panel__title")?.textContent).toBe("飞书账号");
  expect([...host.querySelectorAll("button")].map(b => b.textContent)).not.toContain("关联飞书账号");
});

it.each([
  [{ state: "none" }, "尚未关联", "关联飞书账号"],
  [{ state: "suspended" }, "授权已失效", "重新关联"],
])("keeps the account row when a start fails (%o), with only the problem under it: the row's own button is the retry", async (link, text, label) => {
  reply({ linking: "available", link });
  await mount(null);
  reply({ error: "not_ready" }, 503);
  await click(label);
  const row = host.querySelector(".aoa-panel__row");
  expect(row?.textContent).toContain(text);
  const problem = host.querySelector(".identity-problem");
  expect(problem?.previousElementSibling).toBe(row);
  expect(problem?.querySelector('[role="alert"]')?.textContent).toBe("这个工作台的聊天渠道还没准备好，请稍后再试。");
  // One action, not two for the same thing.
  expect(problem?.querySelector("button")).toBeNull();
  expect([...host.querySelectorAll("button")].map(b => b.textContent)).toEqual([label]);
  reply({ error: "not_ready" }, 503);
  await click(label);
  expect(fetchMock).toHaveBeenCalledTimes(3);
  expect(host.querySelector(".identity-problem [role=\"alert\"]")).not.toBeNull();
});

it("offers an ordinary retry button under a problem when the row has no action of its own", async () => {
  reply(record);
  await mount();
  reply({ error: "expired" }, 410);
  await click("取消");
  const retry = [...host.querySelectorAll(".identity-problem button")].find(b => b.textContent === "重新开始关联");
  expect(retry?.className).toContain("aoa-btn");
  expect(retry?.className).not.toMatch(/quiet/);
});

it("says up front when linking cannot work on this deployment, and offers no start", async () => {
  reply({ linking: "available", oauth: "not_configured", link: { state: "none" }, linked_entry_kinds: [] });
  await mount(null);
  expect(host.querySelector(".aoa-panel__title")?.textContent).toBe("飞书账号");
  expect(host.querySelector(".aoa-panel__note")?.textContent).toBe("账号关联暂时不可用，需要管理员完成配置。");
  expect(host.querySelectorAll("button")).toHaveLength(0);
  expect(host.textContent).not.toContain("稍后再试");
});

it.each(["timeout", "pageshow"])("unlocks the start after %s", async reason => {
  vi.useFakeTimers();
  const assign = vi.spyOn(window.location, "assign").mockImplementation(() => {});
  try {
    const account = { linking: "available", link: { state: "none" } };
    reply(account);
    await mount(null);
    reply({ ok: true, authorize_url: "https://example.invalid/consent" });
    await click("关联飞书账号");
    expect(host.querySelector("button")?.disabled).toBe(true);
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(host.querySelector("button")?.disabled).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    if (reason === "timeout") {
      await act(async () => vi.advanceTimersByTimeAsync(12_000));
      expect(document.activeElement?.textContent).toContain("授权页没有打开，可以再点一次关联。");
      reply(account);
      await act(async () => window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true })));
      expect(fetchMock).toHaveBeenCalledTimes(3);
    } else {
      reply(account);
      await act(async () => window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true })));
      expect(fetchMock).toHaveBeenCalledTimes(3);
    }
    expect(host.querySelector("button")?.disabled).toBe(false);
  } finally { assign.mockRestore(); vi.useRealTimers(); }
});

it.each([200, 503])("keeps the linked member visible until an unlink is confirmed (%d)", async status => {
  const linked = { linking: "available", link: { state: "linked", display_name: "阿澄", linked_at: 1 } };
  fetchMock.mockResolvedValueOnce(Response.json(linked, { headers: { ETag: '"7"' } }));
  await mount(null);
  await click("解除关联");
  reply(status === 200 ? { ok: true } : { error: "unavailable" }, status);
  if (status === 200) reply({ linking: "available", link: { state: "none" } });
  const submit = [...document.querySelectorAll("button")].find(button => button.textContent === "确认解除关联");
  await act(async () => submit!.click());
  if (status === 200) expect(host.textContent).toContain("尚未关联");
  else {
    expect(host.textContent).toContain("阿澄");
    expect(document.activeElement).toBe(host.querySelector('[role="alert"]'));
    expect(document.activeElement?.textContent).toContain("不确定有没有解除成功，请稍后刷新看看。");
  }
});


function settingsSession(role: "member" | "admin", status: number | (() => number)) {
  vi.spyOn(crypto.subtle, "digest").mockResolvedValue(new ArrayBuffer(32));
  const http = vi.fn(async (url: string) => {
    if (url.endsWith("/session")) return Response.json({ email: "lin@example.invalid", agents: [{
      id: "acme", name: "Acme", role, chat_channels: [{ ...channel, display_name: "团队聊天" }],
    }] });
    if (url.endsWith("/config")) {
      const code = typeof status === "function" ? status() : status;
      return Response.json(code === 200
        ? { redirect_uri: "https://example.invalid/callback", installed: true } : { error: "unavailable" }, { status: code });
    }
    if (url.includes("/confirmation?")) return Response.json(record);
    return Response.json({ items: [], channels: [], works: [], messages: [] });
  });
  vi.stubGlobal("fetch", http);
  return http;
}

it.each([
  ["admin", 404, "找不到这个页面"], ["admin", 503, "现在查不了，请稍后再试。"],
  ["member", 200, "找不到这个页面"], ["admin", 200, "回调地址"],
] as const)("shows channel settings according to the viewer and config result (%s, %d)", async (role, status, label) => {
  const http = settingsSession(role, status);
  history.replaceState(null, "", "/a/acme/settings/channels/feishu");
  try {
    await act(async () => root.render(<App />));
    expect(host.querySelector("main")?.textContent).toContain(label);
    expect(host.querySelectorAll("main h1")).toHaveLength(1);
    if (role === "admin" && status === 200) expect(host.querySelector("main h1")?.textContent).toBe("团队聊天");
    expect(http.mock.calls.some(([url]) => url.endsWith("/config"))).toBe(role === "admin");
    expect(host.querySelector('button[aria-label="复制"]') !== null).toBe(role === "admin" && status === 200);
  } finally { history.replaceState(null, "", "/"); }
});

it("removes callback parameters from history and still reads the exact confirmation", async () => {
  const http = settingsSession("member", 200);
  history.replaceState({ keep: 1 }, "", "/a/acme/settings/account?lang=zh&identity_channel=feishu&identity_attempt=sample#account");
  try {
    await act(async () => root.render(<App />));
    expect(location.search + location.hash).toBe("?lang=zh#account");
    expect(history.state).toEqual({ keep: 1 });
    expect(http.mock.calls.some(([url]) => url.endsWith("/confirmation?attempt=sample"))).toBe(true);
    expect(host.textContent).toContain("确认关联这两个账号？");
  } finally { history.replaceState(null, "", "/"); }
});

it("recovers the channel settings action on the overview and uses the configured channel name", async () => {
  let status = 503;
  const http = settingsSession("admin", () => status);
  history.replaceState(null, "", "/a/acme/settings");
  try {
    await act(async () => root.render(<App />));
    expect(host.querySelector("main")?.textContent).toContain("暂时无法读取渠道设置。");
    status = 200;
    await click("再查一次");
    expect(host.querySelector("main")?.textContent).toContain("查看团队聊天账号授权与应用配置。");
    expect(host.querySelector("main")?.textContent).toContain("查看渠道设置");
    expect(http.mock.calls.filter(([url]) => url.endsWith("/config"))).toHaveLength(2);
    await click("查看渠道设置");
    expect(location.pathname).toBe("/a/acme/settings/channels/feishu");
  } finally { history.replaceState(null, "", "/"); }
});

function linkingSession(identity: () => object) {
  vi.spyOn(crypto.subtle, "digest").mockResolvedValue(new ArrayBuffer(32));
  const http = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith("/session")) return Response.json({ email: "lin@example.invalid", agents: [{
      id: "acme", name: "Acme", role: "member", chat_channels: [channel],
    }] });
    if (url.endsWith("/agents/acme/identity")) return Response.json(identity());
    if (url.includes("/confirmation?")) return Response.json(record);
    if (url.endsWith("/oauth/feishu/confirm") && init?.method === "POST") return Response.json({ ok: true, state: "linked" });
    return Response.json({ items: [], channels: [], works: [], messages: [] });
  });
  vi.stubGlobal("fetch", http);
  return http;
}
const prompt = () => host.querySelector('[aria-label="' + linkPromptLabel("飞书") + '"]');

it("stops showing the sidebar way to link once the account is linked in the same tab", async () => {
  let link: object = { state: "none" };
  linkingSession(() => ({ linking: "available", link, linked_entry_kinds: [] }));
  history.replaceState(null, "", "/a/acme");
  try {
    await act(async () => root.render(<App />));
    expect(prompt()).not.toBeNull();
    await act(async () => (prompt() as HTMLElement).click());
    expect(location.pathname + location.search).toBe("/a/acme/settings/account?section=identity");
    // The provider sends the person back with an attempt to confirm.
    await act(async () => { history.pushState(null, "", "/a/acme/settings/account?identity_channel=feishu&identity_attempt=sample"); dispatchEvent(new PopStateEvent("popstate")); });
    expect(host.textContent).toContain("确认关联这两个账号？");
    link = { state: "linked", display_name: "阿澄", linked_at: 1, generation: "g1" };
    await click("确认关联");
    expect(host.textContent).toContain("阿澄");
    await click("回到工作");
    expect(location.pathname).toBe("/a/acme");
    expect(prompt()).toBeNull();
  } finally { history.replaceState(null, "", "/"); }
});

it("shows no sidebar way to link while linking cannot be configured here; the account page says why", async () => {
  linkingSession(() => ({ linking: "available", oauth: "not_configured", link: { state: "none" }, linked_entry_kinds: [] }));
  history.replaceState(null, "", "/a/acme");
  try {
    await act(async () => root.render(<App />));
    expect(host.textContent).toContain("对话");
    expect(prompt()).toBeNull();
    history.replaceState(null, "", "/a/acme/settings/account?section=identity");
    await act(async () => root.unmount());
    root = createRoot(host);
    await act(async () => root.render(<App />));
    expect(host.querySelector("main")?.textContent).toContain("账号关联暂时不可用，需要管理员完成配置。");
  } finally { history.replaceState(null, "", "/"); }
});
