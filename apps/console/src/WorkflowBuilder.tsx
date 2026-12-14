import { useContext, useState } from "react";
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
import { Action, Button, Disclosure, Input, ListPage, Panel, PanelRow, Segment, StatusWord, Toast } from "./ui";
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
  const base = "/a/" + encodeURIComponent(agent) + "/workflows";
  const toolsUrl = "/a/" + encodeURIComponent(agent) + "/settings/tools";

  const [step, setStep] = useState<BuilderStep>("describe");
  const [prompt, setPrompt] = useState("");
  const [compiling, setCompiling] = useState(false);
  const [activating, setActivating] = useState(false);
  const [error, setError] = useState("");
  const [toast, setToast] = useState("");

  const [missingResult, setMissingResult] = useState<Extract<McpWorkflowCompileResponse, { outcome: "missing_capability" }> | null>(null);
  const [draft, setDraft] = useState<McpWorkflowDraftInput | null>(null);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [compilerMode, setCompilerMode] = useState<"model" | "heuristic">("heuristic");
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
        setCompilerMode(res.compilerMode);
        setPreviewMode("mandate");
        setStep("preview");
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onExpired();
        return;
      }
      setError(err instanceof Error ? err.message : "暂时无法编译工作流预览，请稍后重试。");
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
      (f) => f.field === preset.filter.field && f.op === preset.filter.op && JSON.stringify(f.value) === JSON.stringify(preset.filter.value),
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

  const toolbar = <WorkspaceToolbar navigation={navigation} title={workflowPageTitle} locationOnly />;
  const backLink = (
    <Action className="access-back" onClick={() => navigate(base)}>
      ← {workflowPageTitle}
    </Action>
  );

  // Step 1: Plain-language goal + contextual starters
  if (step === "describe") {
    return (
      <ListPage
        workspaceToolbar={toolbar}
        contentClassName="workflow-page"
        beforeHead={backLink}
        headline="你想让工作台长期帮你盯什么？"
        summary="用大白话说清目标。系统会严格基于当前已接入的外部工具编译出可核对的预览草稿，确认前不会创建任何订阅或外部写入。"
      >
        {error && <p role="alert">{error}</p>}

        <Panel title="描述你的工作流">
          <div className="aoa-panel__row">
            <div className="aoa-panel__main" style={{ display: "grid", gap: "12px" }}>
              <Input
                type="text"
                aria-label="描述你的工作流"
                placeholder="例如：每 15 分钟检查 Cloudflare Docs 或 Sentry 关键变化，提炼 3 条结论汇报给我"
                value={prompt}
                disabled={compiling}
                onChange={(e) => setPrompt(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    void runCompile();
                  }
                }}
              />
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "12px", flexWrap: "wrap" }}>
                <span className="access-summary">
                  {enabledServers.length
                    ? `已接入外部工具：${enabledServers.map((s) => s.label).join(" · ")}`
                    : "当前尚未接入外部工具，可先前往「外部工具」一键添加。"}
                </span>
                <div className="detail-actions">
                  {canManageTools && (
                    <Button variant="quiet" onClick={() => navigate(toolsUrl)}>
                      管理外部工具
                    </Button>
                  )}
                  <Button variant="primary" disabled={compiling} onClick={() => void runCompile()}>
                    {compiling ? "正在编译预览…" : "生成预览"}
                  </Button>
                </div>
              </div>
            </div>
          </div>
        </Panel>

        <Panel title="或从一个场景模板开始">
          {starters.map((s) => (
            <PanelRow
              key={s.id}
              title={s.title}
              description={
                <span style={{ display: "grid", gap: "4px" }}>
                  <span>{s.prompt}</span>
                  <span className="access-summary">{s.tag}</span>
                </span>
              }
              action={
                <Button disabled={compiling} onClick={() => void runCompile(s.prompt)}>
                  使用并预览
                </Button>
              }
            />
          ))}
        </Panel>
      </ListPage>
    );
  }

  // Step 2a: Zero-Hallucination Missing Capability Interception
  if (step === "missing" && missingResult) {
    return (
      <ListPage
        workspaceToolbar={toolbar}
        contentClassName="workflow-page"
        beforeHead={backLink}
        headline="需要先接入缺失的外部能力"
        summary="为保证零幻觉与安全边界，系统不会捏造尚未接入的工具。完成接入后即可一键继续编译。"
        actions={<Button onClick={() => setStep("describe")}>修改需求描述</Button>}
      >
        <Panel title="能力目录核验拦截 · 0 幻觉工具生成">
          <PanelRow
            title={`当前工作台尚未接入：${missingResult.missingServices.join("、")}`}
            description={
              <span style={{ display: "grid", gap: "6px" }}>
                <span>{missingResult.reason}</span>
                <span className="access-summary">原始需求：「{prompt}」</span>
                <span className="access-summary">{missingResult.suggestion}</span>
              </span>
            }
          />
          <div className="aoa-panel__row">
            <div className="detail-actions">
              <Button variant="primary" onClick={() => navigate(toolsUrl)}>
                前往「外部工具」接入
              </Button>
              <Button onClick={() => setStep("describe")}>改用已有工具重写</Button>
            </div>
          </div>
        </Panel>
      </ListPage>
    );
  }

  // Step 2b: Compiled Preview (Plain-Language Mandate vs 4-Stage Pipeline & Readonly JSON)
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

  return (
    <ListPage
      workspaceToolbar={toolbar}
      contentClassName="workflow-page"
      beforeHead={backLink}
      headline={draft.name || "未命名工作流草稿"}
      summary={`核对下面的触发起点、前置筛选与安全边界（${compilerMode === "model" ? "模型语义编译" : "目录规则编译"} · 草稿 v1）。确认启用前不会创建任何订阅或外部写入。`}
      actions={
        <div className="detail-actions" style={{ marginTop: "12px" }}>
          <Segment
            label="视图层级"
            value={previewMode}
            options={[
              { value: "mandate", label: "人话委托书" },
              { value: "pipeline", label: "4 段流水线 & JSON" },
            ]}
            onChange={(value) => setPreviewMode(value as PreviewMode)}
          />
          <Button variant="primary" disabled={activating || !pinnedViews.length} onClick={() => void handleActivate()}>
            {activating ? "正在启用…" : "确认并启用"}
          </Button>
        </div>
      }
    >
      {error && <p role="alert">{error}</p>}
      {warnings.map((w, i) => (
        <p key={i} className="workflow-note">
          <StatusWord level="wait">{w}</StatusWord>
        </p>
      ))}

      {previewMode === "mandate" ? (
        <>
          <Panel title="工作流委托书">
            <div className="aoa-panel__row">
              <div className="aoa-panel__main" style={{ display: "grid", gap: "12px" }}>
                <div style={{ display: "grid", gap: "4px" }}>
                  <span className="access-summary">工作流名称</span>
                  <Input
                    type="text"
                    aria-label="工作流名称"
                    value={draft.name}
                    onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                  />
                </div>
                <div style={{ display: "grid", gap: "4px" }}>
                  <span className="access-summary">触发后让工作台做什么</span>
                  <Input
                    type="text"
                    aria-label="执行说明"
                    value={draft.markdown}
                    onChange={(e) => setDraft({ ...draft, markdown: e.target.value })}
                  />
                </div>
                <div style={{ display: "grid", gap: "6px" }}>
                  <span className="access-summary">什么时候启动</span>
                  <div className="detail-actions">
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
                    <span className="access-summary">
                      当前只读巡检工具：{draft.mcpPoll.serverId}/{draft.mcpPoll.toolName}（每 {draft.mcpPoll.intervalMinutes} 分钟拉取增量，基线首轮不刷屏）
                    </span>
                  )}
                </div>

                {draft.mcpPoll && (
                  <div style={{ display: "grid", gap: "6px" }}>
                    <span className="access-summary">0 消耗前置筛选（不命中事件直接跳过，不消耗模型额度）</span>
                    <div className="detail-actions">
                      {FILTER_PRESETS.map((preset) => {
                        const active = (draft.filters ?? []).some(
                          (f) =>
                            f.field === preset.filter.field &&
                            f.op === preset.filter.op &&
                            JSON.stringify(f.value) === JSON.stringify(preset.filter.value),
                        );
                        return (
                          <Button
                            key={preset.key}
                            variant={active ? "secondary" : "quiet"}
                            aria-pressed={active}
                            onClick={() => toggleFilterPreset(preset.key)}
                          >
                            {active ? `✓ ${preset.label}` : `+ ${preset.label}`}
                          </Button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            </div>
          </Panel>

          <Panel title="能力与安全边界（编译器自动锁定）">
            {pinnedViews.map((t) => {
              const risk = toolRiskDisplay(t);
              return (
                <PanelRow
                  key={`${t.serverId}/${t.toolName}`}
                  title={`${t.serverId}/${t.toolName}`}
                  description={
                    <span style={{ display: "grid", gap: "2px" }}>
                      {t.description && <span>{t.description}</span>}
                      <span className="access-summary">锁定指纹 {t.pinnedDigest.slice(0, 8)}</span>
                    </span>
                  }
                  action={<StatusWord level={risk.level}>{risk.label}</StatusWord>}
                />
              );
            })}
            {enabledAllTools.length > 1 && (
              <div className="aoa-panel__row">
                <div className="aoa-panel__main">
                  <Disclosure label="调整绑定的外部工具">
                    <div style={{ display: "grid", gap: "8px", marginTop: "8px" }}>
                      {enabledAllTools.map((t) => {
                        const ref = `${t.serverId}/${t.toolName}`;
                        const isPoll =
                          draft.mcpPoll?.serverId === t.serverId && draft.mcpPoll?.toolName === t.toolName;
                        const bound =
                          isPoll || draft.mcpTools.some((r) => r.toLowerCase() === ref.toLowerCase());
                        return (
                          <div
                            key={ref}
                            style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "12px" }}
                          >
                            <span>
                              {ref} <span className="access-summary">({t.serverLabel})</span>
                            </span>
                            <div className="detail-actions">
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
                </div>
              </div>
            )}
          </Panel>
        </>
      ) : (
        <Panel title="4 段精密流水线（只读本体投影）">
          <PanelRow
            title="01 · 触发起点"
            description={
              draft.mcpPoll
                ? `每 ${draft.mcpPoll.intervalMinutes} 分钟只读巡检 ${draft.mcpPoll.serverId}/${draft.mcpPoll.toolName}`
                : "按需手动触发"
            }
            action={<span className="access-summary">{draft.mcpPoll ? "原语：poll" : "原语：manual"}</span>}
          />
          <PanelRow
            title="02 · 前置筛选（0 消耗）"
            description={
              draft.filters?.length
                ? draft.filters.map(formatFilterLabel).join("、")
                : "未设置结构化前置筛选"
            }
            action={<span className="access-summary">{draft.filters?.length ?? 0} 条规则</span>}
          />
          <PanelRow
            title="03 · 模型研判与受控能力"
            description={draft.markdown}
            action={<span className="access-summary">{pinnedViews.length} 个锁定工具</span>}
          />
          <PanelRow
            title="04 · 交付与安全留证"
            description="结果汇报至「我的网页私聊」；外部写入由编译器硬锁人工确认，工具定义漂移自动暂停。"
            action={<span className="access-summary">停止条件：{draft.stopWhen}</span>}
          />
          <div className="aoa-panel__row">
            <div className="aoa-panel__main">
              <Disclosure label="锁定本体规格（只读 WorkflowOntologyIR v2 JSON）">
                <div style={{ display: "grid", gap: "8px", marginTop: "8px" }}>
                  <div>
                    <Button
                      variant="quiet"
                      onClick={() => {
                        navigator.clipboard?.writeText(irJson).catch(() => {});
                        setToast("已复制只读 WorkflowOntologyIR v2 JSON");
                      }}
                    >
                      复制 JSON
                    </Button>
                  </div>
                  <pre style={{ overflowX: "auto", margin: 0 }}>{irJson}</pre>
                </div>
              </Disclosure>
            </div>
          </div>
        </Panel>
      )}

      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "16px", flexWrap: "wrap", marginTop: "20px" }}>
        <p className="workflow-note">{accountability}</p>
        <div className="detail-actions">
          <Button variant="quiet" onClick={() => setStep("describe")}>
            ← 返回重写
          </Button>
          <Button variant="quiet" onClick={() => navigate(base)}>
            放弃草稿
          </Button>
        </div>
      </div>

      {toast && <Toast message={toast} onDismiss={() => setToast("")} />}
    </ListPage>
  );
}
