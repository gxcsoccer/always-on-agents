import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { GitHubSettings, MyAuthorizations } from "../src/ChannelAccess";
import { readinessLabel } from "../src/github-access";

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

it("maps raw GitHub capability keys to readable Chinese and hoists shared verification times", async () => {
  expect(
    readinessLabel({
      action: "ci.check_run",
      kind: "trigger",
      label: { en: "Repository capability · ci.check_run", "zh-CN": "仓库能力 · ci.check_run" },
      state: "ready",
      reason: "requirements_met",
      fixLink: null,
      observedAt: null,
      required: { events: [], permissions: {} },
      granted: null,
    }),
  ).toBe("CI 检查运行通知");
  expect(
    readinessLabel({
      action: "custom_watch",
      kind: "trigger",
      label: { en: "Watch · pr.review", "zh-CN": "订阅 · pr.review" },
      state: "ready",
      reason: "requirements_met",
      fixLink: null,
      observedAt: null,
      required: { events: [], permissions: {} },
      granted: null,
    }),
  ).toBe("监听代码评审意见");

  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const at = Date.UTC(2026, 11, 5, 9, 19);
  vi.stubGlobal("fetch", async (url: string) => {
    if (url.includes("/readiness")) {
      return Response.json({
        resource: { repository: "acme/aoa", id: 1 },
        actions: [
          {
            action: "ci.check_run",
            kind: "trigger",
            label: { en: "Repository capability · ci.check_run", "zh-CN": "仓库能力 · ci.check_run" },
            state: "ready",
            reason: "requirements_met",
            fixLink: null,
            observedAt: at,
            required: { events: [], permissions: {} },
            granted: null,
          },
          {
            action: "watch.pr",
            kind: "trigger",
            label: { en: "Watch · pr", "zh-CN": "订阅 · pr" },
            state: "ready",
            reason: "requirements_met",
            fixLink: null,
            observedAt: at,
            required: { events: [], permissions: {} },
            granted: null,
          },
        ],
      });
    }
    return Response.json({ authorizations: [], can: { viewMembers: false }, nextPage: null });
  });
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        <GitHubSettings
          name="Acme"
          agent="acme"
          navigate={vi.fn()}
          onExpired={vi.fn()}
          params={new URLSearchParams({ repository: "acme/aoa" })}
        />,
      ),
    );
    expect(host.querySelector("h1")?.textContent).toBe("acme/aoa 的仓库能力");
    expect(host.textContent).toContain("CI 检查运行通知");
    expect(host.textContent).toContain("Check Run 状态变更时触发跟进");
    expect(host.textContent).toContain("监听新拉取请求");
    expect(host.querySelectorAll(".access-kind")).toHaveLength(2);
    expect(host.textContent).not.toContain("ci.check_run");
    expect(host.textContent!.match(/核对于/g)).toHaveLength(1);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
