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

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  setter.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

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

it("shows streamlined confirmation card for no-auth presets without exposing raw Authorization inputs", async () => {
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

  expect(host.textContent).toContain("确认接入 · Cloudflare Docs");
  expect(host.textContent).toContain("连接成功：发现 2 个工具");
  expect(host.textContent).toContain("search_cloudflare_documentation");
  // No raw Authorization input or unlabelled password box shown for free preset!
  expect(host.querySelector('input[type="password"]')).toBeNull();
  expect(host.querySelector('input[value="Authorization"]')).toBeNull();

  await act(async () => button("确认接入")!.click());

  const saveCall = http.mock.calls.find(
    ([url, init]) => String(url).endsWith("/mcp-servers") && init?.method === "POST",
  );
  expect(saveCall).toBeDefined();
  const sentBody = JSON.parse(String(saveCall![1]?.body)) as Record<string, unknown>;
  expect(sentBody.id).toBe("cloudflare-docs");
  expect(sentBody.introspect).toBe(true);
  expect(sentBody).not.toHaveProperty("tools");
  // Once connected, the connected list renders above presets
  const headings = [...host.querySelectorAll("h2")].map((h) => h.textContent);
  expect(headings[0]).toContain("已接入的外部工具");
  expect(headings[1]).toBe("快速接入常用工具");
});

it("auto-prefixes Bearer for token presets and hides secret inputs in custom no-auth mode", async () => {
  http
    .mockResolvedValueOnce(Response.json({ canManage: true, servers: [] }))
    .mockResolvedValueOnce(
      Response.json({
        ok: true,
        endpointUrl: "https://mcp.linear.app/mcp",
        manifestDigest: "lin1234567890",
        summary: { total: 1, read: 1, lowWrite: 0, proposeHighWrite: 0, destructive: 0 },
        tools: [],
      }),
    );

  await act(async () => {
    root.render(<ExternalTools agent="acme" name="Acme" canManage={true} onExpired={expired} />);
  });

  // Token preset (Linear): paste raw token without "Bearer " -> auto-formatted as Authorization: Bearer ...
  const tokenPresetButtons = [...host.querySelectorAll<HTMLButtonElement>("button")].filter(
    (el) => el.textContent?.trim() === "填写密钥接入",
  );
  await act(async () => tokenPresetButtons[0]!.click());
  expect(host.textContent).toContain("填写密钥并接入 · Linear");
  const keyInput = host.querySelector<HTMLInputElement>('input[aria-label="API 密钥"]')!;
  expect(keyInput).not.toBeNull();
  await act(async () => setInputValue(keyInput, "raw_demo_token_123"));
  await act(async () => button("测试连接并预览工具")!.click());

  const probeCall = http.mock.calls.find(([url]) => String(url).endsWith("/probe"));
  expect(probeCall).toBeDefined();
  expect(JSON.parse(String(probeCall![1]?.body))).toMatchObject({
    endpointUrl: "https://mcp.linear.app/mcp",
    authHeaderName: "Authorization",
    authSecret: "Bearer raw_demo_token_123",
  });

  // Custom form defaults to "无需密钥" -> hides password input until user chooses API 密钥 / 自定义请求头
  await act(async () => button("添加自定义工具")!.click());
  expect(host.querySelector('input[aria-label="服务地址（HTTPS）"]')).not.toBeNull();
  expect(host.querySelector('input[type="password"]')).toBeNull();
  expect(host.querySelector('input[aria-label="请求头名称"]')).toBeNull();
});

it("supports refresh with rug-pull notice, toggle, manual relock, and confirmed delete", async () => {
  http
    .mockResolvedValueOnce(Response.json({ canManage: true, servers: [sampleServer] }))
    .mockResolvedValueOnce(
      Response.json({
        server: sampleServer,
        relockedTools: [{ toolName: "comment_issue", oldDigest: "a", newDigest: "b" }],
      }),
    )
    .mockResolvedValueOnce(Response.json({ canManage: true, servers: [sampleServer] }))
    .mockResolvedValueOnce(Response.json({ server: { ...sampleServer, enabled: false }, relockedTools: [] }))
    .mockResolvedValueOnce(Response.json({ canManage: true, servers: [{ ...sampleServer, enabled: false }] }))
    .mockResolvedValueOnce(Response.json({ ok: true, server: sampleServer }))
    .mockResolvedValueOnce(Response.json({ canManage: true, servers: [{ ...sampleServer, enabled: false }] }))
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
