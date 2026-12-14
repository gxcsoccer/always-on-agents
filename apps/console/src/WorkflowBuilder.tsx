import { useContext, useId, useState } from "react";
import type {
  McpCatalogServerSummary,
  McpWorkflowCompileResponse,
  McpWorkflowDraftInput,
  McpWorkflowToolView,
  McpWorkflowView,
} from "../../../src/ontology/mcp-workflow-types";
import { ApiError } from "./api";
import { WorkspaceNavigation, WorkspaceToolbar } from "./components/WorkspaceToolbar";
import {
  allEnabledReadTools,
  allEnabledTools,
  buildAccountabilityLine,
  buildContextualStarters,
  buildReadonlyOntologyIr,
  compileMcpWorkflow,
  createMcpWorkflow,
  FILTER_PRESETS,
  formatFilterLabel,
  toolRiskDisplay,
} from "./mcp-workflow-api";
import {
  Button,
  Disclosure,
  Input,
  ListPage,
  Segment,
  StatusWord,
  Toast,
  WorkflowAccountability,
  WorkflowChipBar,
  WorkflowComposer,
  WorkflowCrumb,
  WorkflowDecisionBox,
  WorkflowHeader,
  WorkflowMandate,
  WorkflowSpine,
  WorkflowTextarea,
  WorkflowToolList,
} from "./ui";
import { workflowPageTitle } from "./workflow-display";

type BuilderStep = "describe" | "missing" | "preview";
type PreviewMode = "mandate" | "pipeline";

const INTERVAL_OPTIONS = [
  { value: "5", label: "每 5 分钟" },
  { value: "15", label: "每 15 分钟" },
  { value: "30", label: "每 30 分钟" },
  { value: "60", label: "每 60 分钟" },
];

export function WorkflowBuilder({
  agent,
  catalog,
  canManageTools,
  navigate,
  onExpired,
  onCreated,
}: {
  agent: string;
  catalog: McpCatalogServerSummary[];
  canManageTools: boolean;
  navigate: (path: string, replace?: boolean) => void;
  onExpired: () => void;
  onCreated: (workflow: McpWorkflowView) => void;
}) {
  const navigation = useContext(WorkspaceNavigation);
  const headingId = useId();
  const base = "/a/" + encodeURIComponent(agent) + "/workflows";
  const toolsUrl = "/a/" + encodeURIComponent(agent) + "/settings/tools";

  const [step, setStep] = useState<BuilderStep>("describe");
  const [prompt, setPrompt] = useState("");
  const [compiling, setCompiling] = useState(false);
  const [activating, setActivating] = useState(false);
  const [error, setError] = useState("");
  const [toast, setToast] = useState("");

  const [missingResult, setMissingResult] = useState<
    Extract<McpWorkflowCompileResponse, { outcome: "missing_capability" }> | null
  >(null);
  const [draft, setDraft] = useState<McpWorkflowDraftInput | null>(null);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [previewMode, setPreviewMode] = useState<PreviewMode>("mandate");

  const enabledServers = catalog.filter((s) => s.enabled && s.tools.length > 0);
  const enabledReadTools = allEnabledReadTools(catalog);
  const enabledAllTools = allEnabledTools(catalog);
  const starters = buildContextualStarters(catalog);

  async function runCompile(rawPrompt?: string) {
    const text = (rawPrompt ?? prompt).trim();
    if (!text) {
      setError("请先用一句话描述希望长期盯住的事情。");
      return;
    }
    if (rawPrompt !== undefined) setPrompt(rawPrompt);
    setCompiling(true);
    setError("");
    try {
      const res = await compileMcpWorkflow(agent, text);
      if (res.outcome === "missing_capability") {
        setMissingResult(res);
        setDraft(null);
        setStep("missing");
      } else {
        setMissingResult(null);
        setDraft(res.draft);
        setWarnings(res.warnings);
        setPreviewMode("mandate");
        setStep("preview");
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onExpired();
        return;
      }
      setError(err instanceof Error ? err.message : "暂时无法生成工作流预览，请稍后重试。");
    } finally {
      setCompiling(false);
    }
  }

  async function handleActivate() {
    if (!draft || activating) return;
    setActivating(true);
    setError("");
    try {
      const { workflow } = await createMcpWorkflow(agent, draft);
      onCreated(workflow);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onExpired();
        return;
      }
      setError(err instanceof Error ? err.message : "启用工作流失败，请核对配置后重试。");
    } finally {
      setActivating(false);
    }
  }

  function resolvePinnedToolViews(currentDraft: McpWorkflowDraftInput): McpWorkflowToolView[] {
    const refs = new Set<string>(currentDraft.mcpTools.map((r) => r.toLowerCase()));
    if (currentDraft.mcpPoll) {
      refs.add(`${currentDraft.mcpPoll.serverId}/${currentDraft.mcpPoll.toolName}`.toLowerCase());
    }
    return enabledAllTools
      .filter((t) => refs.has(`${t.serverId}/${t.toolName}`.toLowerCase()))
      .map((t) => ({
        qualifiedName: `${t.serverId}__${t.toolName}`.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64),
        serverId: t.serverId,
        toolName: t.toolName,
        pinnedDigest: t.definitionDigest,
        liveDigest: t.definitionDigest,
        digestDrifted: false,
        driftSummary: null,
        effect: t.effect,
        destructive: t.destructive,
        description: t.description,
      }));
  }

  function toggleFilterPreset(presetKey: string) {
    if (!draft) return;
    const preset = FILTER_PRESETS.find((p) => p.key === presetKey);
    if (!preset) return;
    const existing = draft.filters ?? [];
    const idx = existing.findIndex(
      (f) =>
        f.field === preset.filter.field &&
        f.op === preset.filter.op &&
        JSON.stringify(f.value) === JSON.stringify(preset.filter.value),
    );
    const next = idx >= 0 ? existing.filter((_, i) => i !== idx) : [...existing, preset.filter];
    setDraft({ ...draft, filters: next });
  }

  function toggleDraftTool(serverId: string, toolName: string) {
    if (!draft) return;
    const ref = `${serverId}/${toolName}`;
    const exists = draft.mcpTools.some((r) => r.toLowerCase() === ref.toLowerCase());
    const next = exists
      ? draft.mcpTools.filter((r) => r.toLowerCase() !== ref.toLowerCase())
      : [...draft.mcpTools, ref];
    if (!next.length && !draft.mcpPoll) {
      setError("至少需要保留一个已接入的外部工具。");
      return;
    }
    setError("");
    setDraft({ ...draft, mcpTools: next });
  }

  const toolbarTitle =
    step === "preview" ? "核对工作流预览" : step === "missing" ? "缺少外部工具" : "新建工作流";
  const toolbar = (
    <WorkspaceToolbar
      navigation={navigation}
      leading={<WorkflowCrumb label={workflowPageTitle} onClick={() => navigate(base)} />}
      title={toolbarTitle}
      locationOnly
    />
  );

  // Step 1: Plain-language Composer + 2x2 starter grid
  if (step === "describe") {
    return (
      <ListPage workspaceToolbar={toolbar} aria-labelledby={headingId} contentClassName="wf-shell">
        <WorkflowHeader
          headingId={headingId}
          title="你想让工作台长期帮你盯什么？"
          summary="用大白话说清目标。系统会只使用当前已接入的外部工具生成预览草稿，确认前不会创建任何定时任务或修改外部系统。"
        />

        {error && <p role="alert">{error}</p>}

        <WorkflowComposer
          label="描述你的工作流"
          placeholder="例如：每 15 分钟检查 Cloudflare Docs 或 Sentry 关键变化，提炼 3 条结论汇报给我"
          value={prompt}
          disabled={compiling}
          meta={
            enabledServers.length
              ? `已接入外部工具：${enabledServers.map((s) => s.label).join(" · ")}`
              : "当前尚未接入外部工具，可先前往「外部工具」一键添加。"
          }
          actions={
            <>
              {canManageTools && (
                <Button variant="quiet" onClick={() => navigate(toolsUrl)}>
                  管理外部工具
                </Button>
              )}
              <Button variant="primary" disabled={compiling} onClick={() => void runCompile()}>
                {compiling ? "正在生成预览…" : "生成预览"}
              </Button>
            </>
          }
          startersTitle="或从一个场景模板开始"
          starters={starters}
          onChange={setPrompt}
          onSubmit={() => void runCompile()}
          onPickStarter={(starterPrompt) => void runCompile(starterPrompt)}
        />
      </ListPage>
    );
  }

  // Step 2a: Missing capability decision card
  if (step === "missing" && missingResult) {
    return (
      <ListPage workspaceToolbar={toolbar} aria-labelledby={headingId} contentClassName="wf-shell">
        <WorkflowHeader
          headingId={headingId}
          title="需要先接入对应的外部工具"
          summary="未接入的服务不会自动生成工具。完成接入后即可继续创建。"
          actions={<Button onClick={() => setStep("describe")}>修改需求描述</Button>}
        />

        <WorkflowDecisionBox
          statusLabel="缺少所需外部工具"
          statusLevel="unsure"
          title={`当前工作台尚未接入：${missingResult.missingServices.join("、")}`}
          consequence={missingResult.reason}
          facts={{
            原始需求: prompt,
            建议操作: missingResult.suggestion,
          }}
          actions={
            <>
              <Button variant="primary" onClick={() => navigate(toolsUrl)}>
                前往「外部工具」接入
              </Button>
              <Button onClick={() => setStep("describe")}>改用已有工具重写</Button>
            </>
          }
        />
      </ListPage>
    );
  }

  // Step 2b: Compiled Preview (Frameless L1 Mandate vs Connected L2 Spine)
  if (!draft) return null;
  const pinnedViews = resolvePinnedToolViews(draft);
  const accountability = buildAccountabilityLine(
    { pinnedTools: pinnedViews, destinationLabel: "我的网页私聊", mcpPoll: draft.mcpPoll ?? null },
    true,
  );
  const irJson = buildReadonlyOntologyIr({
    name: draft.name,
    generation: 1,
    markdown: draft.markdown,
    stopWhen: draft.stopWhen,
    filters: draft.filters ?? [],
    mcpPoll: draft.mcpPoll ?? null,
    pinnedTools: pinnedViews,
    destinationLabel: "我的网页私聊",
  });

  const pollMode = draft.mcpPoll ? "poll" : "manual";
  const currentInterval = String(draft.mcpPoll?.intervalMinutes ?? 15);
  const pollIntervalValue = INTERVAL_OPTIONS.some((o) => o.value === currentInterval) ? currentInterval : "15";

  const mandateSections = [
    {
      id: "name",
      label: "工作流名称",
      body: (
        <Input
          type="text"
          aria-label="工作流名称"
          value={draft.name}
          onChange={(e) => setDraft({ ...draft, name: e.target.value })}
        />
      ),
    },
    {
      id: "trigger",
      label: "什么时候启动",
      body: (
        <>
          <div className="wf-mandate-controls">
            <Segment
              label="触发方式"
              value={pollMode}
              options={[
                ...(enabledReadTools.length ? [{ value: "poll", label: "定时只读巡检" }] : []),
                { value: "manual", label: "按需手动" },
              ]}
              onChange={(mode) => {
                if (mode === "manual") {
                  setDraft({ ...draft, mcpPoll: null });
                } else if (enabledReadTools[0]) {
                  const first = enabledReadTools[0];
                  setDraft({
                    ...draft,
                    mcpPoll: { serverId: first.serverId, toolName: first.toolName, intervalMinutes: 15 },
                  });
                }
              }}
            />
            {draft.mcpPoll && (
              <Segment
                label="巡检频率"
                value={pollIntervalValue}
                options={INTERVAL_OPTIONS}
                onChange={(v) =>
                  setDraft({
                    ...draft,
                    mcpPoll: { ...draft.mcpPoll!, intervalMinutes: Number(v) },
                  })
                }
              />
            )}
          </div>
          {draft.mcpPoll && (
            <span className="wf-mandate-sub">
              每 {draft.mcpPoll.intervalMinutes} 分钟检查一次 {draft.mcpPoll.serverId}/{draft.mcpPoll.toolName}（首次巡检仅建立基线不刷屏）
            </span>
          )}
        </>
      ),
    },
    ...(draft.mcpPoll
      ? [
          {
            id: "filters",
            label: "前置筛选",
            body: (
              <>
                <WorkflowChipBar
                  presets={FILTER_PRESETS.map((preset) => {
                    const active = (draft.filters ?? []).some(
                      (f) =>
                        f.field === preset.filter.field &&
                        f.op === preset.filter.op &&
                        JSON.stringify(f.value) === JSON.stringify(preset.filter.value),
                    );
                    return {
                      key: preset.key,
                      label: preset.label,
                      active,
                      onToggle: () => toggleFilterPreset(preset.key),
                    };
                  })}
                />
                <span className="wf-mandate-sub">不满足筛选条件的变更会直接跳过，减少无效通知。</span>
              </>
            ),
          },
        ]
      : []),
    {
      id: "markdown",
      label: "触发后做什么",
      body: (
        <WorkflowTextarea
          label="执行说明"
          value={draft.markdown}
          onChange={(next) => setDraft({ ...draft, markdown: next })}
        />
      ),
    },
    {
      id: "tools",
      label: "使用的外部工具",
      body: (
        <>
          <WorkflowToolList
            items={pinnedViews.map((t) => {
              const risk = toolRiskDisplay(t);
              return {
                id: `${t.serverId}/${t.toolName}`,
                title: `${t.serverId}/${t.toolName}`,
                description: t.description || "已核对当前外部工具定义",
                riskLabel: risk.label,
                riskLevel: risk.level,
              };
            })}
          />
          {enabledAllTools.length > 1 && (
            <Disclosure label="调整绑定的外部工具">
              <div className="wf-tool-list">
                {enabledAllTools.map((t) => {
                  const ref = `${t.serverId}/${t.toolName}`;
                  const isPoll =
                    draft.mcpPoll?.serverId === t.serverId && draft.mcpPoll?.toolName === t.toolName;
                  const bound =
                    isPoll || draft.mcpTools.some((r) => r.toLowerCase() === ref.toLowerCase());
                  return (
                    <div key={ref} className="wf-tool-row">
                      <div className="wf-tool-main">
                        <span className="wf-tool-name">{ref}</span>
                        <span className="wf-tool-desc">{t.serverLabel}</span>
                      </div>
                      <div className="wf-tool-aside">
                        {t.effect === "read" && !t.destructive && draft.mcpPoll && !isPoll && (
                          <Button
                            variant="quiet"
                            onClick={() =>
                              setDraft({
                                ...draft,
                                mcpPoll: {
                                  serverId: t.serverId,
                                  toolName: t.toolName,
                                  intervalMinutes: draft.mcpPoll!.intervalMinutes,
                                },
                              })
                            }
                          >
                            设为巡检源
                          </Button>
                        )}
                        <Button
                          variant="quiet"
                          disabled={isPoll}
                          onClick={() => toggleDraftTool(t.serverId, t.toolName)}
                        >
                          {isPoll ? "巡检源（已绑定）" : bound ? "移除" : "+ 绑定"}
                        </Button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </Disclosure>
          )}
        </>
      ),
    },
  ];

  const spineStages = [
    {
      step: "01",
      title: "触发方式",
      tag: draft.mcpPoll ? "定时检查" : "按需触发",
      description: draft.mcpPoll
        ? `每 ${draft.mcpPoll.intervalMinutes} 分钟检查一次 ${draft.mcpPoll.serverId}/${draft.mcpPoll.toolName}`
        : "按需手动触发，不开启后台定时轮询",
      detail: (
        <span className="wf-mandate-sub">
          {draft.mcpPoll ? `轮询工具：${draft.mcpPoll.serverId}/${draft.mcpPoll.toolName}（只读校验通过）` : "无后台轮询源"}
        </span>
      ),
    },
    {
      step: "02",
      title: "筛选条件",
      tag: `${draft.filters?.length ?? 0} 条规则`,
      description: draft.filters?.length
        ? draft.filters.map(formatFilterLabel).join("、")
        : "未设置额外筛选条件，新增变更都会进入后续处理",
      detail: (
        <span className="wf-mandate-sub">
          {draft.filters?.length ? JSON.stringify(draft.filters) : "无结构化筛选表达式"}
        </span>
      ),
    },
    {
      step: "03",
      title: "处理规则与工具",
      tag: `${pinnedViews.length} 个工具`,
      description: draft.markdown,
      detail: (
        <WorkflowToolList
          items={pinnedViews.map((t) => {
            const risk = toolRiskDisplay(t);
            return {
              id: `${t.serverId}/${t.toolName}`,
              title: `${t.serverId}/${t.toolName}`,
              description: t.description,
              riskLabel: risk.label,
              riskLevel: risk.level,
            };
          })}
        />
      ),
    },
    {
      step: "04",
      title: "汇报与保护",
      tag: "需审批写入",
      description: `结果汇报至「我的网页私聊」；高风险写入前会先征求你的批准，外部工具定义变化时自动暂停。`,
      detail: <span className="wf-mandate-sub">停止条件：{draft.stopWhen}</span>,
    },
  ];

  return (
    <ListPage workspaceToolbar={toolbar} aria-labelledby={headingId} contentClassName="wf-shell">
      <WorkflowHeader
        headingId={headingId}
        title={draft.name || "未命名工作流草稿"}
        badge="草稿 v1"
        summary="核对下面的触发方式、筛选条件和工具权限。确认启用前不会创建任何定时任务或修改外部系统。"
        actions={
          <>
            <Segment
              label="视图层级"
              value={previewMode}
              options={[
                { value: "mandate", label: "规则说明" },
                { value: "pipeline", label: "流程概览与配置" },
              ]}
              onChange={(value) => setPreviewMode(value as PreviewMode)}
            />
            <Button variant="primary" disabled={activating || !pinnedViews.length} onClick={() => void handleActivate()}>
              {activating ? "正在启用…" : "确认并启用"}
            </Button>
          </>
        }
      />

      {error && <p role="alert">{error}</p>}
      {warnings.map((w, i) => (
        <p key={i} className="workflow-note">
          <StatusWord level="wait">{w}</StatusWord>
        </p>
      ))}

      {previewMode === "mandate" ? (
        <WorkflowMandate sections={mandateSections} />
      ) : (
        <WorkflowSpine
          metaLeft={
            <>
              <span>{draft.mcpPoll ? `每 ${draft.mcpPoll.intervalMinutes} 分钟检查` : "按需触发"}</span>
              <span>·</span>
              <span>{pinnedViews.length} 个已核对工具</span>
            </>
          }
          metaRight={<span>4 个阶段</span>}
          stages={spineStages}
          specLabel="查看配置详情（JSON）"
          specJson={irJson}
          onCopySpec={() => {
            navigator.clipboard?.writeText(irJson).catch(() => {});
            setToast("已复制配置 JSON");
          }}
        />
      )}

      <WorkflowAccountability
        text={accountability}
        actions={
          <>
            <Button variant="quiet" onClick={() => setStep("describe")}>
              ← 返回重写
            </Button>
            <Button variant="quiet" onClick={() => navigate(base)}>
              放弃草稿
            </Button>
          </>
        }
      />

      {toast && <Toast message={toast} onDismiss={() => setToast("")} />}
    </ListPage>
  );
}
