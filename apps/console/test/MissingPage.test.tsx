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
  const placesMissing = renderToStaticMarkup(<MissingPage workspace={agent} places />);
  expect(placesMissing).toContain('href="/a/acme?places=1"');
  expect(placesMissing).toContain("查看全部会话");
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
