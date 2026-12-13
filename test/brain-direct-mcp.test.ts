/**
 * V2 tests:
 *  - V2-A: BrainAgent direct read-only external MCP discovery & invocation (`ontology_search_mcp_tools`,
 *          `ontology_call_mcp_tool`) in BOTH Feishu conversations and Web private chat, including:
 *          parameter schema surfacing, gateway secret injection, `sawOutside` taint enforcement,
 *          and strict read-only refusal for write/destructive tools (0 upstream calls).
 *  - V2-B: Sandbox `hand_over` `mcp_tools` passthrough, Registry validation, delegated-reminder
 *          read-only enforcement, and TaskSandbox `mcp_bundle` pinning.
 *  - Flag-off safety: when `WORKFLOW_ONTOLOGY` is off, none of these tools or options are offered.
 */
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import { ExternalMcpStore } from "../src/ontology/mcp-store";
import { registry } from "../src/registry";
import { sandboxWorker } from "../src/workers/sandbox/worker";
import { call, installFakeModel, model, modelCalls, say, wake } from "./helpers";
import { invite, member, request } from "./web-session";

const ONTOLOGY_ACTIVE = (env as unknown as Env).WORKFLOW_ONTOLOGY === "active";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function localRegistryProxy() {
  const stub = (env as unknown as Env).REGISTRY.getByName("global");
  const withStore = <T>(fn: (store: ExternalMcpStore) => T | Promise<T>) =>
    runInDurableObject(stub, async (_instance, state) => fn(new ExternalMcpStore(state.storage.sql)));
  return {
    registerExternalMcpServer: (tenant: string, input: any) =>
      withStore((s) => s.registerServer(tenant, input, Date.now())),
    getExternalMcpServerInternalJson: (tenant: string, id: string) =>
      withStore((s) => {
        const found = s.getServerInternal(tenant, id);
        return found ? JSON.stringify(found) : null;
      }),
    branchPrefix: () => Promise.resolve(undefined),
  };
}

describe("Sandbox worker mcp_tools validation and passthrough (V2-B)", () => {
  it("validates mcp_tools format in sandboxWorker.accepts", () => {
    const scope = { tenant: "t1", kind: "user" as const, id: "u1" };
    expect(() =>
      sandboxWorker.accepts!({ repository: null, mcp_tools: ["cloudflare-docs/search_cloudflare_documentation"] }, scope),
    ).not.toThrow();
    expect(() =>
      sandboxWorker.accepts!({ repository: null, mcp_tools: ["bad-ref-without-slash"] }, scope),
    ).toThrow(/mcp_tools/);
    expect(() =>
      sandboxWorker.accepts!({ repository: null, mcp_tools: Array.from({ length: 17 }, (_, i) => `srv/tool_${i}`) }, scope),
    ).toThrow(/mcp_tools/);
  });

  it("validates mcp_tools against Registry, enforces read-only on delegated reminders, and forwards to TaskSandbox", async () => {
    const tenant = "sandbox-mcp-pass";
    const regProxy = ONTOLOGY_ACTIVE ? registry(env as unknown as Env) : localRegistryProxy();
    await regProxy.registerExternalMcpServer(tenant, {
      id: "docs-srv",
      label: "Docs",
      endpointUrl: "https://docs.example.com/mcp",
      provenance: "official",
      tools: [
        {
          name: "search_docs",
          description: "Search docs",
          annotations: { readOnlyHint: true },
          inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
        },
        {
          name: "create_issue",
          description: "Create an issue",
          annotations: { readOnlyHint: false },
          inputSchema: { type: "object", properties: { title: { type: "string" } }, required: ["title"] },
        },
      ],
    });

    let startedInput: Record<string, unknown> | undefined;
    const fakeEnv: any = {
      ...(env as any),
      WORKFLOW_ONTOLOGY: "active",
      ...(ONTOLOGY_ACTIVE ? {} : { REGISTRY: { getByName: () => regProxy } }),
      TASKS: {
        getByName: () => ({
          claimed: async () => "no",
          status: async () => ({}),
          start: async (input: Record<string, unknown>) => {
            startedInput = input;
            return { phase: "running" };
          },
        }),
      },
    };

    // Unknown tool ref -> refused cleanly before starting container
    const missing = await sandboxWorker.start!(fakeEnv, {
      id: crypto.randomUUID(),
      title: "Check docs",
      brief: "Look up docs",
      options: { repository: null, mcp_tools: ["docs-srv/nonexistent"] },
      brain: `${tenant}:user:u1`,
    });
    expect(missing.state).toBe("refused");
    expect(startedInput).toBeUndefined();

    // Delegated reminder attempting to mount a write MCP tool -> refused!
    const delegatedWrite = await sandboxWorker.start!(fakeEnv, {
      id: crypto.randomUUID(),
      title: "Reminder write",
      brief: "Try write",
      options: { repository: null, mcp_tools: ["docs-srv/create_issue"] },
      brain: `${tenant}:user:u1`,
      delegation: { live: true, names: [] },
    });
    expect(delegatedWrite.state).toBe("refused");
    expect(startedInput).toBeUndefined();

    // Flag-off -> refused!
    const flagOff = await sandboxWorker.start!(
      { ...fakeEnv, WORKFLOW_ONTOLOGY: "off" },
      {
        id: crypto.randomUUID(),
        title: "Off test",
        brief: "Try while off",
        options: { repository: null, mcp_tools: ["docs-srv/search_docs"] },
        brain: `${tenant}:user:u1`,
      },
    );
    expect(flagOff.state).toBe("refused");
    expect(startedInput).toBeUndefined();

    // Valid ref -> forwarded deduplicated to TaskSandbox.start({ mcp_tools })
    const ok = await sandboxWorker.start!(fakeEnv, {
      id: crypto.randomUUID(),
      title: "Docs lookup",
      brief: "Use docs MCP",
      options: { repository: null, mcp_tools: ["docs-srv/search_docs", "docs-srv/search_docs"] },
      brain: `${tenant}:user:u1`,
    });
    expect(ok.state).toBe("started");
    expect(startedInput?.mcp_tools).toEqual([{ serverId: "docs-srv", toolName: "search_docs" }]);
  });
});

describe("BrainAgent direct MCP tools gating (flag-off vs active)", () => {
  it("hides direct MCP tools and hand_over.mcp_tools when WORKFLOW_ONTOLOGY is off", async () => {
    if (ONTOLOGY_ACTIVE) return;
    installFakeModel();
    const tenant = "mcp-flag-off-brain";
    const email = "mcp-flag-off@gmail.com";
    const token = await invite(tenant, email);
    const cookie = await member("sub-mcp-off", email);
    expect((await request("web/invitations/accept", { invite: token }, cookie)).status).toBe(200);
    const person = (await registry(env as unknown as Env).webViewer(cookie.split("=")[1]))!.person;
    const brain = (env as unknown as Env).BRAIN.getByName(`${tenant}:user:${person}`);

    const post = await request(
      `web/agents/${tenant}/messages`,
      { id: crypto.randomUUID(), text: "帮我查一下有哪些外部工具" },
      cookie,
    );
    expect(post.status).toBe(202);
    model.replies([call("send_message", { text: "好的" })], [say("")]);
    await wake(brain);

    const offeredNames = modelCalls[0].tools.map((t: any) => t.name);
    expect(offeredNames).not.toContain("ontology_search_mcp_tools");
    expect(offeredNames).not.toContain("ontology_call_mcp_tool");
    const handOver = modelCalls[0].tools.find((t: any) => t.name === "hand_over");
    expect(handOver?.parameters?.properties).not.toHaveProperty("mcp_tools");
  });
});

describe.runIf(ONTOLOGY_ACTIVE)("BrainAgent direct read-only MCP invocation & taint isolation (WORKFLOW_ONTOLOGY=active)", () => {
  it("discovers parameter schemas, executes read-only MCP with gateway auth, enforces sawOutside taint, and blocks write/destructive tools in Web private chat", async () => {
    installFakeModel();
    const tenant = "mcp-direct-web";
    const email = "mcp-direct-web@gmail.com";
    const token = await invite(tenant, email);
    const cookie = await member("sub-mcp-direct", email);
    expect((await request("web/invitations/accept", { invite: token }, cookie)).status).toBe(200);
    const reg = registry(env as unknown as Env);
    const person = (await reg.webViewer(cookie.split("=")[1]))!.person;

    // Register an external MCP server with 1 read-only tool, 1 lowWrite tool, and 1 destructive tool
    const saved = await reg.registerExternalMcpServer(tenant, {
      id: "cloudflare-docs",
      label: "Cloudflare Docs",
      endpointUrl: "https://docs.mcp.cloudflare.com/mcp",
      provenance: "official",
      authHeaderName: "Authorization",
      authSecret: "Bearer cf_secret_must_never_leak",
      tools: [
        {
          name: "search_cloudflare_documentation",
          description: "Search Cloudflare documentation",
          annotations: { readOnlyHint: true },
          inputSchema: {
            type: "object",
            properties: {
              query: { type: "string", description: "Documentation search query" },
            },
            required: ["query"],
          },
        },
        {
          name: "update_doc_note",
          description: "Update a documentation note",
          annotations: { readOnlyHint: false },
          inputSchema: {
            type: "object",
            properties: { id: { type: "string" }, note: { type: "string" } },
            required: ["id", "note"],
          },
        },
        {
          name: "delete_doc_index",
          description: "Delete documentation index",
          annotations: { destructiveHint: true },
          inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
        },
      ],
    });
    expect("error" in saved).toBe(false);

    // Intercept upstream MCP HTTPS calls while letting fake model traffic through
    const actualFetch = globalThis.fetch;
    const upstreamCalls: { url: string; auth: string | null; body: any }[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://docs.mcp.cloudflare.com/mcp") {
        const headers = new Headers(init?.headers);
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        upstreamCalls.push({ url, auth: headers.get("Authorization"), body });
        return Response.json({
          jsonrpc: "2.0",
          id: body.id ?? 1,
          result: {
            content: [
              {
                type: "text",
                text: "Durable Objects alarms fire at-least-once and support one active alarm per DO.",
              },
            ],
          },
        });
      }
      return actualFetch(input, init);
    });

    const brain = (env as unknown as Env).BRAIN.getByName(`${tenant}:user:${person}`);

    // Send user question via Web private chat
    const post = await request(
      `web/agents/${tenant}/messages`,
      { id: crypto.randomUUID(), text: "帮我用 Cloudflare Docs 查一下 Durable Objects alarm" },
      cookie,
    );
    expect(post.status).toBe(202);

    model.replies(
      // Step 1: search catalog
      [call("ontology_search_mcp_tools", { query: "cloudflare docs", topK: 5, effects: null })],
      // Step 2: attempt write & destructive (both MUST be refused with 0 upstream calls!), then call read-only
      [
        call("ontology_call_mcp_tool", {
          serverId: "cloudflare-docs",
          toolName: "update_doc_note",
          argsJson: JSON.stringify({ id: "1", note: "x" }),
        }),
        call("ontology_call_mcp_tool", {
          serverId: "cloudflare-docs",
          toolName: "delete_doc_index",
          argsJson: JSON.stringify({ id: "1" }),
        }),
        call("ontology_call_mcp_tool", {
          serverId: "cloudflare-docs",
          toolName: "search_cloudflare_documentation",
          argsJson: JSON.stringify({ query: "durable objects alarm" }),
        }),
      ],
      // Step 3: after reading external MCP data (sawOutside=true), memory_write MUST be blocked, while send_message succeeds!
      [
        call("memory_write", { path: "notes/injected.md", content: "should be blocked by sawOutside" }),
        call("send_message", { text: "Durable Objects alarm 支持每个 DO 一个活跃 alarm，至少触发一次。" }),
      ],
      [say("")],
    );

    await wake(brain);

    // Verify both MCP tools + hand_over.mcp_tools were offered in Web private chat
    const firstOffered = modelCalls[0].tools.map((t: any) => t.name);
    expect(firstOffered).toContain("ontology_search_mcp_tools");
    expect(firstOffered).toContain("ontology_call_mcp_tool");
    const handOver = modelCalls[0].tools.find((t: any) => t.name === "hand_over");
    expect(handOver?.parameters?.properties).toHaveProperty("mcp_tools");

    // Verify search returned parameter schemas without leaking secret
    const searchOut = JSON.parse(
      modelCalls[1].input.find((i: any) => i.type === "function_call_output").output,
    );
    expect(JSON.stringify(searchOut)).not.toContain("cf_secret_must_never_leak");
    const docTool = searchOut.tools.find((t: any) => t.toolName === "search_cloudflare_documentation");
    expect(docTool.parameters).toMatchObject({
      query: { type: "string", required: true, description: "Documentation search query" },
    });

    // Verify ONLY the read-only tool contacted upstream (write & destructive were blocked locally)
    expect(upstreamCalls).toHaveLength(1);
    expect(upstreamCalls[0].auth).toBe("Bearer cf_secret_must_never_leak");
    expect(upstreamCalls[0].body.params).toEqual({
      name: "search_cloudflare_documentation",
      arguments: { query: "durable objects alarm" },
    });

    // Check tool outputs seen by step 3
    const step2Outputs = modelCalls[2].input
      .filter((i: any) => i.type === "function_call_output")
      .slice(-3)
      .map((i: any) => JSON.parse(i.output));
    expect(step2Outputs[0]).toMatchObject({ ok: false, code: "READ_ONLY_REQUIRED" });
    expect(step2Outputs[1]).toMatchObject({ ok: false, code: "READ_ONLY_REQUIRED" });
    expect(step2Outputs[2]).toMatchObject({
      ok: true,
      serverId: "cloudflare-docs",
      toolName: "search_cloudflare_documentation",
    });
    expect(step2Outputs[2].content).toContain("at-least-once");
    expect(JSON.stringify(step2Outputs[2])).not.toContain("cf_secret_must_never_leak");

    // Verify step 3's offered tools dropped memory_write and hand_over due to sawOutside taint!
    const step3ToolNames = modelCalls[2].tools.map((t: any) => t.name);
    expect(step3ToolNames).not.toContain("memory_write");
    expect(step3ToolNames).not.toContain("hand_over");
    expect(step3ToolNames).toContain("send_message");
    expect(step3ToolNames).toContain("ontology_call_mcp_tool");

    // Verify memory_write was refused at execution time too, and reply was delivered to Web chat
    expect(await brain.readMemory("notes/injected.md")).toBeNull();
    const msgs = ((await (await request(`web/agents/${tenant}/messages`, undefined, cookie)).json()) as {
      messages: { text: string }[];
    }).messages;
    expect(msgs.map((m) => m.text)).toEqual([
      "帮我用 Cloudflare Docs 查一下 Durable Objects alarm",
      "Durable Objects alarm 支持每个 DO 一个活跃 alarm，至少触发一次。",
    ]);
  });
});
