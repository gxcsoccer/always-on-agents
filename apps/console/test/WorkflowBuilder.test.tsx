import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { McpCatalogServerSummary, McpWorkflowView } from "../../../src/ontology/mcp-workflow-types";
import { Workflows } from "../src/Workflows";
import { McpWorkflowDetail } from "../src/McpWorkflowDetail";
import { WorkflowBuilder } from "../src/WorkflowBuilder";

const sampleCatalog: McpCatalogServerSummary[] = [
  {
    id: "cloudflare-docs",
    label: "Cloudflare Docs",
    enabled: true,
    tools: [
      {
        serverId: "cloudflare-docs",
        serverLabel: "Cloudflare Docs",
        toolName: "search_cloudflare_documentation",
        description: "Search official Cloudflare Workers documentation",
        effect: "read",
        destructive: false,
        readOnlySafe: true,
        requiredParams: ["query"],
        definitionDigest: "cf11223344556677",
      },
    ],
  },
  {
    id: "linear",
    label: "Linear",
    enabled: true,
    tools: [
      {
        serverId: "linear",
        serverLabel: "Linear",
        toolName: "create_issue",
        description: "Create a high-priority issue",
        effect: "proposeHighWrite",
        destructive: false,
        readOnlySafe: false,
        requiredParams: ["title"],
        definitionDigest: "ln99887766554433",
      },
    ],
  },
];

const sampleWorkflow: McpWorkflowView = {
  id: "mcpwf_0123456789abcdef",
  name: "Cloudflare 文档每日巡检",
  status: "active",
  pauseReason: null,
  generation: 1,
  markdown: "每 15 分钟检查 Cloudflare Workers 文档更新并提炼关键变化",
  stopWhen: "收到停止指令时停止",
  language: "zh-CN",
  filters: [{ field: "draft", op: "eq", value: false }],
  mcpPoll: {
    serverId: "cloudflare-docs",
    toolName: "search_cloudflare_documentation",
    intervalMinutes: 15,
  },
  pinnedTools: [
    {
      qualifiedName: "cloudflare_docs__search_cloudflare_documentation",
      serverId: "cloudflare-docs",
      toolName: "search_cloudflare_documentation",
      pinnedDigest: "cf11223344556677",
      liveDigest: "cf11223344556677",
      digestDrifted: false,
      effect: "read",
      destructive: false,
      description: "Search official Cloudflare Workers documentation",
    },
  ],
  nextPollAt: 1_797_000_000_000,
  createdAt: 1_796_900_000_000,
  updatedAt: 1_796_950_000_000,
  destinationLabel: "我的网页私聊",
  filterSkipCount: 12,
  runs: [],
  pendingApprovals: [],
  canControl: true,
};

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const http = vi.fn<typeof fetch>();

beforeEach(() => {
  http.mockReset();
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

function setTextareaValue(input: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  setter.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

it("renders unified workflows list with MCP workflows, create CTA, and silent keyboard cruise", async () => {
  http.mockImplementation(async (url: RequestInfo | URL) => {
    const s = String(url);
    if (s.includes("/mcp-workflows")) {
      return Response.json({ canManageTools: true, workflows: [sampleWorkflow], catalog: sampleCatalog });
    }
    return Response.json({ items: [] });
  });
  const navigate = vi.fn();

  await act(async () => {
    root.render(
      <Workflows agent="acme" params={new URLSearchParams()} navigate={navigate} onExpired={vi.fn()} works={[]} />,
    );
  });

  expect(host.textContent).toContain("Cloudflare 文档每日巡检");
  expect(host.textContent).toContain("已跳过 12 次");
  const createBtn = button("新建工作流");
  expect(createBtn).toBeTruthy();

  // Keyboard cruise: press 'c' opens create view
  await act(async () => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "c", bubbles: true }));
  });
  expect(navigate).toHaveBeenCalledWith("/a/acme/workflows?new=1");
});

it("handles missing capability interception and compiled preview activation in WorkflowBuilder", async () => {
  const navigate = vi.fn();
  const onCreated = vi.fn();

  await act(async () => {
    root.render(
      <WorkflowBuilder
        agent="acme"
        catalog={sampleCatalog}
        canManageTools
        navigate={navigate}
        onExpired={vi.fn()}
        onCreated={onCreated}
      />,
    );
  });

  expect(host.textContent).toContain("已接入外部工具：Cloudflare Docs · Linear");
  expect(host.querySelectorAll(".wf-starter-card").length).toBeGreaterThanOrEqual(2);

  // 1. Missing capability interception
  http.mockResolvedValueOnce(
    Response.json({
      outcome: "missing_capability",
      missingServices: ["Jira", "Slack"],
      reason: "当前工作台尚未接入：Jira、Slack。",
      suggestion: "前往外部工具接入。",
    }),
  );
  const promptInput = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="描述你的工作流"]')!;
  await act(async () => {
    setTextareaValue(promptInput, "Jira 一有新工单就发 Slack");
  });
  await act(async () => {
    button("生成预览")?.click();
  });
  expect(host.textContent).toContain("当前工作台尚未接入：Jira、Slack");
  expect(host.querySelectorAll(".aoa-btn--primary")).toHaveLength(1);

  // Back to describe & compile a real connected workflow
  await act(async () => {
    button("修改需求描述")?.click();
  });

  http.mockResolvedValueOnce(
    Response.json({
      outcome: "compiled",
      compilerMode: "model",
      warnings: [],
      draft: {
        name: "Cloudflare 文档每日巡检",
        markdown: "每 15 分钟检查 Cloudflare 文档并总结 3 条重点",
        stopWhen: "收到停止指令时停止",
        filters: [{ field: "draft", op: "eq", value: false }],
        mcpPoll: {
          serverId: "cloudflare-docs",
          toolName: "search_cloudflare_documentation",
          intervalMinutes: 15,
        },
        mcpTools: ["cloudflare-docs/search_cloudflare_documentation"],
      },
      pinnedPreview: sampleWorkflow.pinnedTools,
    }),
  );

  const promptInput2 = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="描述你的工作流"]')!;
  await act(async () => {
    setTextareaValue(promptInput2, "每 15 分钟检查 Cloudflare 文档并总结 3 条重点");
  });
  await act(async () => {
    button("生成预览")?.click();
  });

  expect(host.textContent).toContain("什么时候启动");
  expect(host.textContent).toContain("只读 · 自动执行");
  expect(host.querySelectorAll(".aoa-btn--primary")).toHaveLength(1);

  // Toggle connected milestone spine & config JSON
  await act(async () => {
    [...host.querySelectorAll<HTMLButtonElement>('[role="radio"]')]
      .find((el) => el.textContent?.includes("流程概览与配置"))
      ?.click();
  });
  expect(host.querySelectorAll(".wf-ms-row")).toHaveLength(4);
  expect(host.textContent).toContain("查看配置详情（JSON）");

  // Activate
  http.mockResolvedValueOnce(Response.json({ workflow: sampleWorkflow }, { status: 201 }));
  await act(async () => {
    button("确认并启用")?.click();
  });
  expect(onCreated).toHaveBeenCalledWith(sampleWorkflow);
});

it("exercises config check on spine, in-place NL refiner diff + apply + undo, and pause undo toast in McpWorkflowDetail", async () => {
  const wfWithRun: McpWorkflowView = {
    ...sampleWorkflow,
    runs: [{ id: "run_001", outcome: "completed", eventCount: 2, at: 1_796_950_000_000 }],
  };
  http.mockResolvedValueOnce(
    Response.json({ workflow: wfWithRun, catalog: sampleCatalog, canManageTools: true }),
  );
  const navigate = vi.fn();

  await act(async () => {
    root.render(<McpWorkflowDetail agent="acme" id={sampleWorkflow.id} navigate={navigate} onExpired={vi.fn()} />);
  });

  expect(host.textContent).toContain("Cloudflare 文档每日巡检");
  expect(host.textContent).toContain("v1");
  // Healthy active workflow keeps destructive stop tucked inside the overflow menu (no top-bar red stop button)
  expect(button("停止工作流")).toBeUndefined();

  // 1. Honest configuration check (renders check strip on L1 and inline receipts on L2 spine)
  http.mockResolvedValueOnce(
    Response.json({
      ok: true,
      externalWrites: 0,
      digestDriftedTools: [],
      summary: "配置检查通过：所有只读工具和筛选规则正常，未发送外部写请求。",
      steps: [
        { step: "01", title: "触发方式检查", kind: "ok", detail: "每 15 分钟检查一次", durationMs: 2 },
        { step: "02", title: "筛选规则检查", kind: "ok", detail: "排除草稿", durationMs: 1 },
      ],
    }),
  );
  await act(async () => {
    button("检查配置")?.click();
  });
  expect(host.textContent).toContain("配置检查通过");
  expect(host.textContent).toContain("01 · 触发方式检查");

  // Switch to L2 Spine and verify on-spine check receipt is rendered directly on milestone 01
  await act(async () => {
    [...host.querySelectorAll<HTMLButtonElement>('[role="radio"]')]
      .find((el) => el.textContent?.includes("流程概览与配置"))
      ?.click();
  });
  expect(host.querySelectorAll('.wf-ms-row[data-check="ok"]').length).toBeGreaterThanOrEqual(2);

  // Switch back to L1 rules
  await act(async () => {
    [...host.querySelectorAll<HTMLButtonElement>('[role="radio"]')]
      .find((el) => el.textContent?.includes("规则说明"))
      ?.click();
  });

  // 2. Quiet bottom NL Refiner preview (red/green diff) + apply + Undo Toast
  http.mockResolvedValueOnce(
    Response.json({
      mode: "preview",
      summary: "轮询频率已更新",
      changes: [{ field: "mcpPoll", label: "轮询频率", before: "每 15 分钟检查一次", after: "每 30 分钟检查一次" }],
      patchedDraft: {
        name: sampleWorkflow.name,
        markdown: sampleWorkflow.markdown,
        stopWhen: sampleWorkflow.stopWhen,
        filters: sampleWorkflow.filters,
        mcpPoll: { ...sampleWorkflow.mcpPoll!, intervalMinutes: 30 },
        mcpTools: ["cloudflare-docs/search_cloudflare_documentation"],
      },
    }),
  );
  await act(async () => {
    button("改为每 30 分钟检查")?.click();
  });
  expect(host.textContent).toContain("- 每 15 分钟检查一次");
  expect(host.textContent).toContain("+ 每 30 分钟检查一次");
  expect(host.querySelector(".wf-diff-line--del")).toBeTruthy();
  expect(host.querySelector(".wf-diff-line--add")).toBeTruthy();

  const v2Workflow: McpWorkflowView = {
    ...sampleWorkflow,
    generation: 2,
    mcpPoll: { ...sampleWorkflow.mcpPoll!, intervalMinutes: 30 },
  };
  http.mockResolvedValueOnce(
    Response.json({
      mode: "apply",
      workflow: v2Workflow,
      previousDraft: {
        name: sampleWorkflow.name,
        markdown: sampleWorkflow.markdown,
        stopWhen: sampleWorkflow.stopWhen,
        filters: sampleWorkflow.filters,
        mcpPoll: sampleWorkflow.mcpPoll,
        mcpTools: ["cloudflare-docs/search_cloudflare_documentation"],
      },
    }),
  );
  await act(async () => {
    button("应用为 v2")?.click();
  });
  expect(host.textContent).toContain("已应用规则变更，升级至 v2");
  expect(button("撤销")).toBeTruthy();

  // 3. Pause -> Reversible Undo Toast -> Undo resumes
  const pausedWf: McpWorkflowView = { ...v2Workflow, status: "paused", pauseReason: "manual" };
  http.mockResolvedValueOnce(Response.json({ workflow: pausedWf }));
  await act(async () => {
    button("暂停")?.click();
  });
  expect(host.textContent).toContain("已暂停「Cloudflare 文档每日巡检」");

  http.mockResolvedValueOnce(Response.json({ workflow: v2Workflow }));
  await act(async () => {
    button("撤销")?.click();
  });
  expect(host.textContent).toContain("已撤销暂停");
});

it("displays plain-language tool driftSummary before confirming resume on paused workflow", async () => {
  const driftedWorkflow: McpWorkflowView = {
    ...sampleWorkflow,
    status: "paused",
    pauseReason: "rug_pull_digest_mismatch",
    pinnedTools: [
      {
        ...sampleWorkflow.pinnedTools[0],
        digestDrifted: true,
        driftSummary: "权限由「只读」变为「高风险写入」；工具说明已更新",
      },
    ],
  };
  http.mockResolvedValueOnce(
    Response.json({ workflow: driftedWorkflow, catalog: sampleCatalog, canManageTools: true }),
  );

  await act(async () => {
    root.render(<McpWorkflowDetail agent="acme" id={driftedWorkflow.id} navigate={vi.fn()} onExpired={vi.fn()} />);
  });

  expect(host.textContent).toContain("外部工具定义有变化，工作流已暂停");
  expect(host.textContent).toContain("权限由「只读」变为「高风险写入」；工具说明已更新");
  expect(button("确认以上变化并恢复")).toBeTruthy();
});
