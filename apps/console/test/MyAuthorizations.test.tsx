import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { MyAuthorizations } from "../src/ChannelAccess";

it.each([
  [{ linking: "unavailable", link: null }, "这里还看不到你的 GitHub 授权"],
  [{ linking: "available", link: { state: "none" } }, "先关联你的聊天账号"],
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

it.each([
  ["unavailable", false, 200, 200, "自己的账号"],
  ["none", false, 200, 200, "自己的账号"],
  ["pending", false, 200, 200, "自己的账号"],
  ["linked", false, 200, 200, "自己的账号"],
  ["none", true, 500, 200, "暂时无法核对你的授权"],
  ["linked", true, 503, 200, "暂时无法确认你的聊天账号"],
  ["linked", false, 503, 200, "暂时无法确认你的聊天账号"],
  ["linked", true, 200, 503, "暂时无法确认你的聊天账号"],
  ["none", false, 500, 200, "自己的账号"],
] as const)("renders verified grants and distinguishes read failures", async (state, empty, identityStatus, listStatus, expected) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", async (url: string) => {
    if (url.endsWith("/identity")) return Response.json(
      state === "unavailable" ? { linking: "unavailable", link: null } : { linking: "available", link: { state } },
      { status: identityStatus },
    );
    return Response.json(listStatus === 503 ? { error: "chat_verification_unavailable" } : {
      authorizations: empty ? [] : [{ id: "mine", authorization: { providerLogin: "自己的账号", version: "one", state: "active" } }],
      can: { viewMembers: true }, nextPage: null,
    }, { status: listStatus });
  });
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(<MyAuthorizations name="Acme" agent="sample" navigate={vi.fn()} onExpired={vi.fn()} />));
    expect(host.textContent).toContain(expected);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
