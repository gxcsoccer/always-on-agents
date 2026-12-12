/**
 * Node unit tests for the sandbox container's zero-secret MCP bridge:
 *  - `container/gate.ts` (`registerScopedMcpBridge`): dual-compatible with Pi 0.87.x (`registerTool`)
 *    and Pi 1.x (`registerMcpServer`), and strictly a no-op when `MCP_GATEWAY_URL` is unset.
 *  - `container/mcp-stdio-bridge.mjs`: real child-process stdio JSON-RPC 2.0 round-trip against
 *    a local HTTP mock gateway verifying `x-task-token` forwarding and 204 notification handling.
 */
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerScopedMcpBridge } from "../container/gate";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("sandbox container scoped MCP bridge (P2-E6)", () => {
  it("stays completely inert when MCP_GATEWAY_URL is unset", () => {
    const regServer = vi.fn();
    const regTool = vi.fn();
    const mode = registerScopedMcpBridge({ registerMcpServer: regServer, registerTool: regTool }, {});
    expect(mode).toBe("off");
    expect(regServer).not.toHaveBeenCalled();
    expect(regTool).not.toHaveBeenCalled();
  });

  it("registers native stdio MCP server on Pi 1.x with zero upstream secrets", () => {
    const registered: { name: string; config: any }[] = [];
    const mode = registerScopedMcpBridge(
      {
        registerMcpServer: (name: string, config: any) => registered.push({ name, config }),
      },
      { MCP_GATEWAY_URL: "http://brain.internal/mcp", TASK_PASS: "task-pass-123" },
    );
    expect(mode).toBe("mcp_server");
    expect(registered).toHaveLength(1);
    expect(registered[0].name).toBe("aoa-scoped-mcp");
    expect(registered[0].config.exposure).toBe("direct");
    expect(registered[0].config.args).toEqual(["/opt/agent/mcp-stdio-bridge.mjs"]);
    expect(registered[0].config.env).toEqual({
      MCP_GATEWAY_URL: "http://brain.internal/mcp",
      TASK_PASS: "task-pass-123",
    });
  });

  it("registers `mcp_gateway` tool on Pi 0.87.x and forwards list/call with x-task-token", async () => {
    const seen: { url: string; token: string | null; body: any }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        const body = JSON.parse(String(init?.body ?? "{}"));
        seen.push({ url, token: headers.get("x-task-token"), body });
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: body.method === "tools/list" ? { tools: [{ name: "sentry__list_alerts" }] } : { ok: true },
        });
      }),
    );

    const tools: any[] = [];
    const prevPass = process.env.TASK_PASS;
    process.env.TASK_PASS = "pass-87";
    try {
      const mode = registerScopedMcpBridge(
        { registerTool: (def: any) => tools.push(def) },
        { MCP_GATEWAY_URL: "http://brain.internal/mcp", TASK_PASS: "pass-87" },
      );
      expect(mode).toBe("tool");
      expect(tools).toHaveLength(1);
      expect(tools[0].name).toBe("mcp_gateway");

      const listOut = await tools[0].execute("c1", { action: "list" });
      expect(listOut.content[0].text).toContain("sentry__list_alerts");
      const callOut = await tools[0].execute("c2", {
        action: "call",
        toolName: "sentry__list_alerts",
        arguments: { project: "web" },
      });
      expect(callOut.content[0].text).toContain('"ok": true');
      expect(seen).toHaveLength(2);
      expect(seen[0].token).toBe("pass-87");
      expect(seen[1].body.params).toEqual({ name: "sentry__list_alerts", arguments: { project: "web" } });
    } finally {
      if (prevPass === undefined) delete process.env.TASK_PASS;
      else process.env.TASK_PASS = prevPass;
    }
  });

  it("runs container/mcp-stdio-bridge.mjs over real stdio JSON-RPC against an HTTP gateway", async () => {
    const received: { token: string | undefined; rpc: any }[] = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const rpc = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        received.push({ token: req.headers["x-task-token"] as string | undefined, rpc });
        if (rpc.method === "notifications/initialized") {
          res.writeHead(204);
          res.end();
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { tools: [{ name: "sentry__list_alerts" }] } }));
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const { port } = server.address() as { port: number };

    try {
      const bridgePath = join(process.cwd(), "container", "mcp-stdio-bridge.mjs");
      const child = spawn(process.execPath, [bridgePath], {
        env: {
          PATH: process.env.PATH,
          MCP_GATEWAY_URL: `http://127.0.0.1:${port}/mcp`,
          TASK_PASS: "bridge-secret-pass",
        },
        stdio: ["pipe", "pipe", "pipe"],
      });

      const outPromise = new Promise<string>((resolve, reject) => {
        let out = "";
        child.stdout.on("data", (chunk) => (out += chunk.toString("utf8")));
        child.on("error", reject);
        child.on("close", (code) => {
          if (code !== 0) reject(new Error(`bridge exited with ${code}`));
          else resolve(out);
        });
      });

      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 42, method: "tools/list", params: {} }) + "\n");
      child.stdin.end();

      const stdout = await outPromise;
      const lines = stdout.trim().split("\n").filter(Boolean);
      expect(lines).toHaveLength(1);
      const reply = JSON.parse(lines[0]);
      expect(reply.id).toBe(42);
      expect(reply.result.tools[0].name).toBe("sentry__list_alerts");
      expect(received).toHaveLength(2);
      expect(received[0].token).toBe("bridge-secret-pass");
      expect(received[1].token).toBe("bridge-secret-pass");
    } finally {
      server.close();
    }
  });
});
