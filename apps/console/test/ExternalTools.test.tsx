import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ExternalTools, type ExternalMcpServerView } from "../src/ExternalTools";

const sampleServer: ExternalMcpServerView = {
  id: "linear",
  sourceId: "mcp:linear",
  label: "Linear",
  endpointUrl: "https://mcp.linear.app/mcp",
  provenance: "official",
  authHeaderName: "Authorization",
  hasAuthSecret: true,
  enabled: true,
  manifestDigest: "abcdef0123456789abcdef0123456789",
  tools: [
    {
      name: "list_issues",
      effect: "read",
      readOnlySafe: true,
      destructive: false,
      description: "List project issues",
      requiredParams: ["team"],
      definitionDigest: "11112222333344445555",
    },
    {
      name: "comment_issue",
      effect: "lowWrite",
      readOnlySafe: false,
      destructive: false,
      description: "Post a comment",
      requiredParams: ["id"],
      definitionDigest: "66667777888899990000",
      trust: {
        pinnedDigest: "66667777888899990000",
        consecutiveApprovals: 5,
        waived: true,
        waivedDigest: "66667777888899990000",
        revoked: false,
        relockedReason: null,
      },
    },
    {
      name: "delete_project",
      effect: "proposeHighWrite",
      readOnlySafe: false,
      destructive: true,
      description: "Permanently delete a project",
      requiredParams: ["id"],
      definitionDigest: "aaaabbbbccccddddeeee",
    },
  ],
  createdAt: 1,
  updatedAt: 2,
};

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const http = vi.fn<typeof fetch>();
const expired = vi.fn();

beforeEach(() => {
  http.mockReset();
  expired.mockReset();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", http);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const button = (label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>("button")].find((el) => el.textContent?.trim() === label);

it("shows read-only server list and risk badges for regular members without write controls", async () => {
  http.mockResolvedValueOnce(Response.json({ canManage: false, servers: [sampleServer] }));
  await act(async () => {
    root.render(<ExternalTools agent="acme" name="Acme" canManage={false} onExpired={expired} />);
  });
  expect(host.textContent).toContain("Linear");
  expect(host.textContent).toContain("已配置密钥");
  expect(host.textContent).toContain("只读");
  expect(host.textContent).toContain("写入 · 需确认");
  expect(host.textContent).toContain("破坏性 · 永不免批");
  expect(host.textContent).not.toContain("快速接入常用工具");
  expect(button("重新同步")).toBeUndefined();
  expect(button("移除")).toBeUndefined();
  expect(button("撤销免批")).toBeUndefined();
});

it("probes a preset with risk preview and saves with introspect: true for admins", async () => {
  http
    .mockResolvedValueOnce(Response.json({ canManage: true, servers: [] }))
    .mockResolvedValueOnce(
      Response.json({
        ok: true,
        endpointUrl: "https://docs.mcp.cloudflare.com/mcp",
        manifestDigest: "cf1234567890abcdef",
        summary: { total: 2, read: 2, lowWrite: 0, proposeHighWrite: 0, destructive: 0 },
        tools: [
          {
            name: "search_cloudflare_documentation",
            effect: "read",
            readOnlySafe: true,
            destructive: false,
            description: "Search Cloudflare docs",
            requiredParams: ["query"],
            definitionDigest: "deadbeef12345678",
          },
        ],
      }),
    )
    .mockResolvedValueOnce(
      Response.json({
        server: {
          ...sampleServer,
          id: "cloudflare-docs",
          label: "Cloudflare Docs",
          endpointUrl: "https://docs.mcp.cloudflare.com/mcp",
          hasAuthSecret: false,
          tools: [
            {
              name: "search_cloudflare_documentation",
              effect: "read",
              readOnlySafe: true,
              destructive: false,
              description: "Search Cloudflare docs",
              requiredParams: ["query"],
              definitionDigest: "deadbeef12345678",
            },
          ],
        },
        relockedTools: [],
      }),
    )
    .mockResolvedValueOnce(
      Response.json({
        canManage: true,
        servers: [
          {
            ...sampleServer,
            id: "cloudflare-docs",
            label: "Cloudflare Docs",
            endpointUrl: "https://docs.mcp.cloudflare.com/mcp",
            hasAuthSecret: false,
          },
        ],
      }),
    );

  await act(async () => {
    root.render(<ExternalTools agent="acme" name="Acme" canManage={true} onExpired={expired} />);
  });
  expect(host.textContent).toContain("还没有接入外部工具");

  const oneClickButtons = [...host.querySelectorAll<HTMLButtonElement>("button")].filter(
    (el) => el.textContent?.trim() === "一键测试接入",
  );
  expect(oneClickButtons.length).toBeGreaterThan(0);
  await act(async () => oneClickButtons[0]!.click());

  expect(host.textContent).toContain("连接成功：发现 2 个工具");
  expect(host.textContent).toContain("search_cloudflare_documentation");

  await act(async () => button("确认接入")!.click());

  const saveCall = http.mock.calls.find(
    ([url, init]) => String(url).endsWith("/mcp-servers") && init?.method === "POST",
  );
  expect(saveCall).toBeDefined();
  const sentBody = JSON.parse(String(saveCall![1]?.body)) as Record<string, unknown>;
  expect(sentBody.id).toBe("cloudflare-docs");
  expect(sentBody.introspect).toBe(true);
  expect(sentBody).not.toHaveProperty("tools");
  expect(host.textContent).toContain("Cloudflare Docs");
});

it("supports refresh with rug-pull notice, toggle, manual relock, and confirmed delete", async () => {
  http
    .mockResolvedValueOnce(Response.json({ canManage: true, servers: [sampleServer] }))
    // Refresh returns a relocked tool
    .mockResolvedValueOnce(
      Response.json({
        server: sampleServer,
        relockedTools: [{ toolName: "comment_issue", oldDigest: "a", newDigest: "b" }],
      }),
    )
    .mockResolvedValueOnce(Response.json({ canManage: true, servers: [sampleServer] }))
    // Toggle enabled -> false
    .mockResolvedValueOnce(Response.json({ server: { ...sampleServer, enabled: false }, relockedTools: [] }))
    .mockResolvedValueOnce(Response.json({ canManage: true, servers: [{ ...sampleServer, enabled: false }] }))
    // Manual relock
    .mockResolvedValueOnce(Response.json({ ok: true, server: sampleServer }))
    .mockResolvedValueOnce(Response.json({ canManage: true, servers: [{ ...sampleServer, enabled: false }] }))
    // Delete
    .mockResolvedValueOnce(Response.json({ ok: true }))
    .mockResolvedValueOnce(Response.json({ canManage: true, servers: [] }));

  await act(async () => {
    root.render(<ExternalTools agent="acme" name="Acme" canManage={true} onExpired={expired} />);
  });

  await act(async () => button("重新同步")!.click());
  expect(host.textContent).toContain("检测到 1 个工具定义变更，已自动撤销免批并重新上锁");

  await act(async () => button("停用")!.click());
  expect(host.textContent).toContain("已停用");

  await act(async () => button("撤销免批")!.click());
  const relockCall = http.mock.calls.find(([url]) => String(url).endsWith("/linear/relock"));
  expect(relockCall).toBeDefined();
  expect(JSON.parse(String(relockCall![1]?.body))).toEqual({ toolName: "comment_issue" });

  await act(async () => button("移除")!.click());
  await act(async () => button("确认移除")!.click());
  const deleteCall = http.mock.calls.find(
    ([url, init]) => String(url).endsWith("/linear") && init?.method === "DELETE",
  );
  expect(deleteCall).toBeDefined();
  expect(host.textContent).toContain("还没有接入外部工具");
});

it("handles 404 feature-off gracefully and notifies session expiry on 401", async () => {
  http.mockResolvedValueOnce(Response.json({ error: { code: "not_found", message: "off" } }, { status: 404 }));
  await act(async () => {
    root.render(<ExternalTools agent="acme" name="Acme" canManage={true} onExpired={expired} />);
  });
  expect(host.textContent).toContain("尚未启用外部工具功能");
  expect(expired).not.toHaveBeenCalled();

  http.mockResolvedValueOnce(Response.json({ error: { code: "unauthenticated" } }, { status: 401 }));
  await act(async () => {
    root.render(<ExternalTools key="second" agent="acme" name="Acme" canManage={true} onExpired={expired} />);
  });
  expect(expired).toHaveBeenCalledOnce();
});
