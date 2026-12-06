import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { MyAuthorizations } from "../src/ChannelAccess";

it.each([
  [{ linking: "unavailable", link: null }, "暂时无法查看你的 GitHub 授权"],
  [{ linking: "available", link: { state: "none" } }, "先关联聊天身份"],
  [{ linking: "available", link: { state: "pending" } }, "继续关联"],
  [{ linking: "available", link: { state: "linked" } }, "你现在没有 GitHub 授权"],
] as const)("reports the evidence available for the current viewer", async (identity, expected) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", async (url: string) => Response.json(url.endsWith("/identity") ? identity : {
    authorizations: [{ id: "peer", authorization: { providerLogin: "other-member", state: "active" } }],
    can: { viewMembers: true }, nextPage: null,
  }));
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(<MyAuthorizations name="Acme" agent="sample" navigate={vi.fn()} onExpired={vi.fn()} />));
    expect(host.textContent).toContain(expected);
    expect(host.textContent).not.toContain("other-member");
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
