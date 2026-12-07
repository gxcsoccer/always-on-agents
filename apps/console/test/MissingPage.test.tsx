import { act } from "react";
import { createRoot } from "react-dom/client";
import { App } from "../src/main";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { matchConsoleRoute, workspacePageAgent } from "../../../src/web/console-routes";
import { MissingPage } from "../src/MissingPage";

it("returns members to their own workspace and other visitors to a neutral entry", () => {
  const agent = workspacePageAgent("/a/acme/removed");
  expect(matchConsoleRoute("/a/acme/removed")).toBeUndefined();
  expect(agent).toBe("acme");
  expect(workspacePageAgent("/a/acme/missing.js")).toBeUndefined();
  expect(renderToStaticMarkup(<MissingPage workspace={agent} />)).toContain('href="/a/acme"');
  const anonymous = renderToStaticMarkup(<MissingPage />);
  expect(anonymous).toContain('href="/"');
  expect(anonymous).not.toContain("acme");
});

it.each(["member", "other", "anonymous"])("resolves missing pages after retry for a %s", async (viewer) => {
  history.replaceState(null, "", "/a/acme/removed");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let complete!: (response: Response) => void;
  vi.spyOn(crypto.subtle, "digest").mockResolvedValue(new ArrayBuffer(32));
  const session = new Promise<Response>(resolve => { complete = resolve; });
  const http = vi.fn(async (url: string) => {
    if (url.endsWith("/session")) return session;
    return Response.json({items: [], works: [], rooms: [], messages: []});
  });
  http.mockResolvedValueOnce(Response.json({error: "暂时无法打开工作台"}, {status: 503}));
  vi.stubGlobal("fetch", http);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<App />));
    expect(host.textContent).toContain("重试");
    expect(host.textContent).not.toContain("找不到这个页面");
    await act(async () => host.querySelector<HTMLButtonElement>("button")!.click());
    expect(host.textContent).toContain("正在打开工作台");
    expect(host.querySelector("a")).toBeNull();
    await act(async () => complete(viewer === "anonymous" ? Response.json({}, {status:401}) :
      Response.json({email:"sample@example.invalid",agents:viewer === "member" ?
        [{id:"acme",name:"Acme",role:"member",chat_channels:[]}] : []})));
    expect(host.querySelector(".template-head h1")?.textContent).toBe("找不到这个页面");
    expect(host.querySelector("main .missing-return")?.getAttribute("href")).toBe(viewer === "member" ? "/a/acme" : "/");
    if (viewer !== "member") expect(http.mock.calls.every(([url]) => url.endsWith("/session"))).toBe(true);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    history.replaceState(null, "", "/");
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it.each(["off", "unlinked", "consented"])("opens the channel private chat for a %s workspace member", async state => {
  history.replaceState(null, "", "/a/acme/channels/feishu/private");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(crypto.subtle, "digest").mockResolvedValue(new ArrayBuffer(32));
  const allowed = state === "consented";
  const http = vi.fn(async (url: string) => {
    if (url.endsWith("/session")) return Response.json({
      email: "member@example.invalid",
      agents: [{ id: "acme", name: "示例工作台", role: "member", private_history_available: state !== "off",
        chat_channels: [{ id: "feishu", display_name: "团队聊天" }] }],
    });
    if (url.endsWith("/channels/feishu/private"))
      return allowed ? Response.json({available:true}) : Response.json({error:"not_found"}, {status:404});
    return Response.json({ channels:[], works:[], items:[], messages:[], more:false });
  });
  vi.stubGlobal("fetch", http);
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(<App />));
    const nav = host.querySelector('aside [aria-label="私聊"]');
    expect(!!nav).toBe(allowed);
    expect(!!host.querySelector(".missing-return")).toBe(!allowed);
    expect(host.querySelector("textarea")).toBeNull();
    expect(http.mock.calls.some(([url]) => url.endsWith("/private/messages"))).toBe(allowed);
    expect(http.mock.calls.some(([url]) => url.endsWith("/acme/messages"))).toBe(false);
    if (allowed) expect(host.querySelector("footer")?.textContent).toContain("请在团队聊天中回复。");
  } finally {
    await act(async () => root.unmount());
    history.replaceState(null, "", "/");
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
