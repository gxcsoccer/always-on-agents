import { useCallback, useContext, useEffect, useState } from "react";
import { Tabs } from "radix-ui";
import type {
  McpCatalogServerSummary,
  McpWorkflowDraftInput,
  McpWorkflowDryRunResponse,
  McpWorkflowRefinePreviewResponse,
  McpWorkflowView,
} from "../../../src/ontology/mcp-workflow-types";
import { ApiError } from "./api";
import { WorkspaceNavigation, WorkspaceToolbar } from "./components/WorkspaceToolbar";
import {
  applyMcpWorkflowRefine,
  buildAccountabilityLine,
  buildReadonlyOntologyIr,
  dryRunMcpWorkflow,
  formatFilterLabel,
  mcpWorkflowStatusView,
  mcpWorkflowTriggerLabel,
  previewMcpWorkflowRefine,
  readMcpWorkflow,
  resolveMcpWorkflowApproval,
  setMcpWorkflowState,
  toolRiskDisplay,
} from "./mcp-workflow-api";
import { dateTime } from "./run-status";
import {
  Action,
  Button,
  Dialog,
  Disclosure,
  Facts,
  Input,
  ListPage,
  Panel,
  PanelRow,
  Segment,
  StatusWord,
  TabList,
  Toast,
} from "./ui";
import { workflowPageTitle } from "./workflow-display";

type DetailTab = "rules" | "runs";
type RulesMode = "mandate" | "pipeline";

const RUN_OUTCOMES: Record<string, { label: string; level?: "wait" | "unsure" | "fail" }> = {
  completed: { label: "已完成" },
  awaiting_approval: { label: "等你批准写入", level: "wait" },
  rug_pull_relocked: { label: "工具变更，已拦截", level: "unsure" },
};

export function McpWorkflowDetail({
  agent,
  id,
  navigate,
  onExpired,
}: {
  agent: string;
  id: string;
  navigate: (path: string, replace?: boolean) => void;
  onExpired: () => void;
}) {
  const navigation = useContext(WorkspaceNavigation);
  const base = "/a/" + encodeURIComponent(agent) + "/workflows";

  const [workflow, setWorkflow] = useState<McpWorkflowView | null>(null);
  const [catalog, setCatalog] = useState<McpCatalogServerSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [readError, setReadError] = useState("");
  const [actionError, setActionError] = useState("");
  const [busy, setBusy] = useState(false);

  const [tab, setTab] = useState<DetailTab>("rules");
  const [rulesMode, setRulesMode] = useState<RulesMode>("mandate");

  // Innovation 1: Live 0-write Dry-Run
  const [dryRunning, setDryRunning] = useState(false);
  const [dryRunResult, setDryRunResult] = useState<McpWorkflowDryRunResponse | null>(null);

  // Innovation 2: In-Place Natural-Language Refiner + Inline Diff
  const [refineInput, setRefineInput] = useState("");
  const [refining, setRefining] = useState(false);
  const [pendingRefine, setPendingRefine] = useState<McpWorkflowRefinePreviewResponse | null>(null);

  // Innovation 4: Reversible Undo Toast
  const [toast, setToast] = useState<{ message: string; undo?: () => void } | null>(null);

  const load = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const res = await readMcpWorkflow(agent, id, signal);
        if (!signal?.aborted) {
          setWorkflow(res.workflow);
          setCatalog(res.catalog);
          setReadError("");
          setLoading(false);
        }
      } catch (err) {
        if (signal?.aborted) return;
        if (err instanceof ApiError && err.status === 401) {
          onExpired();
          return;
        }
        setReadError(err instanceof Error ? err.message : "暂时无法读取这个工作流。");
        setLoading(false);
      }
    },
    [agent, id, onExpired],
  );

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setDryRunResult(null);
    setPendingRefine(null);
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const toolbar = <WorkspaceToolbar navigation={navigation} title={workflowPageTitle} locationOnly />;
  const backLink = (
    <Action className="access-back" onClick={() => navigate(base)}>
      ← {workflowPageTitle}
    </Action>
  );

  if (loading && !workflow) {
    return (
      <ListPage workspaceToolbar={toolbar} contentClassName="workflow-page" beforeHead={backLink} headline="工作流">
        <p role="status">正在读取详情…</p>
      </ListPage>
    );
  }

  if (readError && !workflow) {
    return (
      <ListPage workspaceToolbar={toolbar} contentClassName="workflow-page" beforeHead={backLink} headline="工作流">
        <p role="alert">
          {readError} <Button onClick={() => void load()}>再查一次</Button>
        </p>
      </ListPage>
    );
  }

  if (!workflow) return null;

  const statusView = mcpWorkflowStatusView(workflow);
  const hasDriftedTool = workflow.pinnedTools.some((t) => t.digestDrifted);
  const hasRugPullPause = workflow.pauseReason === "rug_pull_digest_mismatch" || (workflow.status === "paused" && hasDriftedTool);
  const pendingApproval = workflow.pendingApprovals[0] ?? null;
  const hasDecisionBox = Boolean(pendingApproval || hasRugPullPause);
  const pageHasPrimary = hasDecisionBox || (workflow.status === "paused" && workflow.canControl);

  async function handleDryRun() {
    if (!workflow || dryRunning) return;
    setDryRunning(true);
    setActionError("");
    try {
      const res = await dryRunMcpWorkflow(agent, workflow.id);
      setDryRunResult(res);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onExpired();
        return;
      }
      setActionError(err instanceof Error ? err.message : "试跑推演失败，请重试。");
    } finally {
      setDryRunning(false);
    }
  }

  async function handleRefinePreview(text?: string) {
    if (!workflow || refining) return;
    const instruction = (text ?? refineInput).trim();
    if (!instruction) return;
    setRefining(true);
    setActionError("");
    try {
      const res = await previewMcpWorkflowRefine(agent, workflow.id, instruction);
      setPendingRefine(res);
      setRefineInput("");
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onExpired();
        return;
      }
      setActionError(err instanceof Error ? err.message : "暂时无法生成规则变更预览。");
    } finally {
      setRefining(false);
    }
  }

  async function handleRefineApply(draftToApply: McpWorkflowDraftInput, isUndo = false) {
    if (!workflow || refining) return;
    setRefining(true);
    setActionError("");
    try {
      const res = await applyMcpWorkflowRefine(agent, workflow.id, draftToApply);
      setWorkflow(res.workflow);
      setPendingRefine(null);
      setDryRunResult(null);
      if (isUndo) {
        setToast({ message: `已撤销微调，当前版本 v${res.workflow.generation}` });
      } else {
        setToast({
          message: `已应用规则变更，升级至 v${res.workflow.generation}`,
          undo: () => void handleRefineApply(res.previousDraft, true),
        });
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onExpired();
        return;
      }
      setActionError(err instanceof Error ? err.message : "应用规则变更失败，请重试。");
    } finally {
      setRefining(false);
    }
  }

  async function handleStateChange(action: "pause" | "resume" | "stop", fromUndo = false) {
    if (!workflow || busy) return;
    setBusy(true);
    setActionError("");
    try {
      const { workflow: updated } = await setMcpWorkflowState(agent, workflow.id, action);
      setWorkflow(updated);
      if (action === "pause") {
        setToast({
          message: `已暂停「${updated.name}」`,
          undo: () => void handleStateChange("resume", true),
        });
      } else if (action === "resume") {
        setToast({ message: fromUndo ? `已撤销暂停，「${updated.name}」继续运行` : `已恢复「${updated.name}」` });
      } else {
        setToast({ message: `已永久停止「${updated.name}」` });
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onExpired();
        return;
      }
      setActionError(err instanceof Error ? err.message : "操作未能完成，请重试。");
    } finally {
      setBusy(false);
    }
  }

  async function handleApprovalDecision(callId: string, decision: "allow" | "deny") {
    if (!workflow || busy) return;
    setBusy(true);
    setActionError("");
    try {
      const res = await resolveMcpWorkflowApproval(agent, workflow.id, callId, decision);
      setWorkflow(res.workflow);
      setToast({ message: res.message });
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onExpired();
        return;
      }
      setActionError(err instanceof Error ? err.message : "处理审批失败，请重试。");
    } finally {
      setBusy(false);
    }
  }

  const quickRefineHints: string[] = [];
  if (workflow.mcpPoll) {
    const altInterval = workflow.mcpPoll.intervalMinutes === 15 ? 30 : 15;
    quickRefineHints.push(`改为每 ${altInterval} 分钟检查`);
  }
  if (!workflow.filters.some((f) => f.field === "draft" && f.value === false)) {
    quickRefineHints.push("排除草稿");
  }
  quickRefineHints.push("结果限制在 3 行以内");
  const unusedServer = catalog.find(
    (s) =>
      s.enabled &&
      s.tools.some((t) => t.effect === "read" && !t.destructive) &&
      !workflow.pinnedTools.some((p) => p.serverId === s.id),
  );
  if (unusedServer) {
    quickRefineHints.push(`增加 ${unusedServer.label} 只读核对`);
  }

  const accountability = buildAccountabilityLine(workflow, false);
  const irJson = buildReadonlyOntologyIr(workflow);

  const summaryParts = [
    `v${workflow.generation}`,
    statusView.text,
    workflow.mcpPoll ? mcpWorkflowTriggerLabel(workflow) : "按需手动触发",
    workflow.filterSkipCount > 0 ? `已 0 消耗跳过 ${workflow.filterSkipCount} 次无关事件` : null,
  ].filter(Boolean);

  return (
    <ListPage
      workspaceToolbar={toolbar}
      contentClassName="workflow-page"
      beforeHead={backLink}
      headline={workflow.name}
      summary={summaryParts.join(" · ")}
      actions={
        workflow.canControl && workflow.status !== "stopped" ? (
          <div className="detail-actions" style={{ marginTop: "12px" }}>
            {workflow.status === "paused" && !hasDecisionBox && (
              <Button variant="primary" disabled={busy} onClick={() => void handleStateChange("resume")}>
                恢复运行
              </Button>
            )}
            {workflow.status === "active" && (
              <Button disabled={busy} onClick={() => void handleStateChange("pause")}>
                暂停
              </Button>
            )}
            <Dialog
              title={`永久停止「${workflow.name}」？`}
              description="停止后不再接收新事件或执行轮询，已有的运行记录会保留。此操作不可撤销。"
              confirm="确认永久停止"
              irreversible
              onConfirm={() => void handleStateChange("stop")}
              trigger={
                <Button variant="danger" className="workflow-stop-button" disabled={busy}>
                  停止工作流
                </Button>
              }
            />
          </div>
        ) : undefined
      }
    >
      {actionError && <p role="alert">{actionError}</p>}

      {pendingApproval && (
        <Panel title="等你决定 · 外部写入审批">
          <PanelRow
            title={`申请调用外部写入：${pendingApproval.serverId}/${pendingApproval.toolName}`}
            description={
              <span style={{ display: "grid", gap: "6px" }}>
                <span>{pendingApproval.promptText || "批准后将通过受控网关执行一次外部写入；拒绝则不做任何改动。"}</span>
                <span className="access-summary">
                  锁定指纹 {pendingApproval.pinnedDigest.slice(0, 8)} ·{" "}
                  {pendingApproval.destructive ? "破坏性操作 · 永不免批" : "写入前实时核验上游定义防篡改"}
                </span>
              </span>
            }
            action={<StatusWord level={pendingApproval.destructive ? "fail" : "wait"}>待确认</StatusWord>}
          />
          <div className="aoa-panel__row">
            <div className="aoa-panel__main">
              <Facts
                values={{
                  目标工具: `${pendingApproval.serverId}/${pendingApproval.toolName}`,
                  拟传参数: JSON.stringify(pendingApproval.arguments),
                  申请时间: dateTime(pendingApproval.createdAt),
                }}
              />
            </div>
          </div>
          <div className="aoa-panel__row">
            <div className="detail-actions">
              <Button
                variant="primary"
                disabled={busy}
                onClick={() => void handleApprovalDecision(pendingApproval.callId, "allow")}
              >
                批准这次写入
              </Button>
              <Button
                disabled={busy}
                onClick={() => void handleApprovalDecision(pendingApproval.callId, "deny")}
              >
                拒绝
              </Button>
            </div>
          </div>
        </Panel>
      )}

      {hasRugPullPause && (
        <Panel title="安全防护已拦截 · 外部工具定义发生变化">
          <PanelRow
            title="检测到上游工具定义漂移，已自动暂停并撤销免批"
            description="为防止上游静默篡改工具说明或参数，系统已以 0 外部写入自动暂停该工作流。请核对下方工具指纹后再决定是否恢复。"
            action={<StatusWord level="unsure">已自动暂停</StatusWord>}
          />
          {workflow.canControl && workflow.status !== "stopped" && (
            <div className="aoa-panel__row">
              <div className="detail-actions">
                <Button
                  variant={pendingApproval ? "secondary" : "primary"}
                  disabled={busy}
                  onClick={() => void handleStateChange("resume")}
                >
                  确认新定义并恢复（保持需审批）
                </Button>
              </div>
            </div>
          )}
        </Panel>
      )}

      <Tabs.Root value={tab} onValueChange={(v) => setTab(v as DetailTab)}>
        <TabList
          label="工作流详情页签"
          items={[
            { value: "rules", label: "概览与规则" },
            { value: "runs", label: "运行记录", count: workflow.runs.length },
          ]}
          end={
            tab === "rules" ? (
              <div className="detail-actions">
                <Button variant="quiet" disabled={dryRunning} onClick={() => void handleDryRun()}>
                  {dryRunning ? "正在推演…" : dryRunResult ? "重新试跑" : "试跑推演"}
                </Button>
                <Segment
                  label="视图层级"
                  value={rulesMode}
                  options={[
                    { value: "mandate", label: "人话委托书" },
                    { value: "pipeline", label: "4 段流水线 & JSON" },
                  ]}
                  onChange={(v) => setRulesMode(v as RulesMode)}
                />
              </div>
            ) : undefined
          }
        />

        <Tabs.Content value="rules">
          {dryRunResult && (
            <Panel title="试跑推演回执（0 外部写入 · 0 算力消耗）">
              <PanelRow
                title={dryRunResult.summary}
                description="严格校验触发器只读属性、前置筛选语法、线上工具指纹与编译器高危门禁，不会推进游标或外发消息。"
                action={
                  <Button variant="quiet" onClick={() => setDryRunResult(null)}>
                    退出试跑
                  </Button>
                }
              />
              {dryRunResult.steps.map((s) => (
                <PanelRow
                  key={s.step}
                  title={`${s.step} · ${s.title}`}
                  description={s.detail}
                  action={
                    <StatusWord level={s.kind === "gate" ? "wait" : s.kind === "warn" ? "unsure" : undefined}>
                      {s.kind === "gate" ? "门禁拦截 · 0 写入" : s.kind === "warn" ? "需关注" : "已通过"}
                    </StatusWord>
                  }
                />
              ))}
            </Panel>
          )}

          {rulesMode === "mandate" ? (
            <>
              <section className="workflow-rules">
                <h2>运行委托书</h2>
                <Facts
                  values={{
                    触发起点: mcpWorkflowTriggerLabel(workflow),
                    前置筛选: workflow.filters.length
                      ? workflow.filters.map(formatFilterLabel).join("、")
                      : "未设置结构化前置筛选",
                    执行说明: workflow.markdown,
                    汇报位置: workflow.destinationLabel,
                    停止条件: workflow.stopWhen,
                    最近更新: dateTime(workflow.updatedAt),
                  }}
                />
              </section>

              <Panel title="能力与安全边界（编译器锁定）">
                {workflow.pinnedTools.map((t) => {
                  const risk = toolRiskDisplay(t);
                  const trustNote = t.trust?.waived
                    ? "已开启同指纹免批"
                    : t.trust?.relockedReason
                      ? "已重新上锁"
                      : t.trust && t.trust.consecutiveApprovals > 0
                        ? `已连续确认 ${t.trust.consecutiveApprovals} 次`
                        : "安全校验已锁定";
                  return (
                    <PanelRow
                      key={`${t.serverId}/${t.toolName}`}
                      title={`${t.serverId}/${t.toolName}`}
                      description={
                        <span style={{ display: "grid", gap: "2px" }}>
                          {t.description && <span>{t.description}</span>}
                          <span className="access-summary">
                            指纹 {t.pinnedDigest.slice(0, 8)} · {trustNote}
                          </span>
                        </span>
                      }
                      action={<StatusWord level={risk.level}>{risk.label}</StatusWord>}
                    />
                  );
                })}
              </Panel>
            </>
          ) : (
            <Panel title="4 段精密流水线（只读本体投影）">
              <PanelRow
                title="01 · 触发起点"
                description={mcpWorkflowTriggerLabel(workflow)}
                action={<span className="access-summary">{workflow.mcpPoll ? "原语：poll" : "原语：manual"}</span>}
              />
              <PanelRow
                title="02 · 前置筛选（0 消耗）"
                description={
                  workflow.filters.length
                    ? workflow.filters.map(formatFilterLabel).join("、")
                    : "未设置前置筛选"
                }
                action={<span className="access-summary">已跳过 {workflow.filterSkipCount} 次</span>}
              />
              <PanelRow
                title="03 · 模型研判与受控能力"
                description={workflow.markdown}
                action={<span className="access-summary">{workflow.pinnedTools.length} 个锁定工具</span>}
              />
              <PanelRow
                title="04 · 交付与安全留证"
                description={`结果汇报至「${workflow.destinationLabel}」；高危写入强制审批，定义漂移自动暂停。`}
                action={<span className="access-summary">v{workflow.generation}</span>}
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
                            setToast({ message: "已复制只读 WorkflowOntologyIR v2 JSON" });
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

          {workflow.canControl && workflow.status !== "stopped" && (
            <Panel title="一句话微调规则">
              {pendingRefine ? (
                <>
                  <PanelRow
                    title={`${pendingRefine.changes.length} 处待应用变更 · ${pendingRefine.summary}`}
                    description="核对下方逐项变化，确认后将升级为新版本（应用后仍支持一键撤销）。"
                    action={
                      <div className="detail-actions">
                        <Button variant="quiet" disabled={refining} onClick={() => setPendingRefine(null)}>
                          放弃
                        </Button>
                        <Button
                          variant={pageHasPrimary ? "secondary" : "primary"}
                          disabled={refining}
                          onClick={() => void handleRefineApply(pendingRefine.patchedDraft)}
                        >
                          {refining ? "正在应用…" : `应用为 v${workflow.generation + 1}`}
                        </Button>
                      </div>
                    }
                  />
                  {pendingRefine.changes.map((c, idx) => (
                    <PanelRow
                      key={idx}
                      title={c.label}
                      description={
                        <span style={{ display: "grid", gap: "4px" }}>
                          <span className="diff-del">- {c.before}</span>
                          <span>+ {c.after}</span>
                        </span>
                      }
                    />
                  ))}
                </>
              ) : (
                <div className="aoa-panel__row">
                  <div className="aoa-panel__main" style={{ display: "grid", gap: "10px" }}>
                    <div style={{ display: "flex", gap: "8px", alignItems: "center" }}>
                      <div style={{ flex: 1 }}>
                        <Input
                          type="text"
                          aria-label="用一句话微调规则"
                          placeholder={`例如：「${quickRefineHints[0] ?? "结果限制在 3 行以内"}」`}
                          value={refineInput}
                          disabled={refining}
                          onChange={(e) => setRefineInput(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                              e.preventDefault();
                              void handleRefinePreview();
                            }
                          }}
                        />
                      </div>
                      <Button disabled={refining || !refineInput.trim()} onClick={() => void handleRefinePreview()}>
                        {refining ? "正在生成…" : "预览变更"}
                      </Button>
                    </div>
                    <div className="detail-actions">
                      <span className="access-summary">快捷微调：</span>
                      {quickRefineHints.map((hint) => (
                        <Button
                          key={hint}
                          variant="quiet"
                          disabled={refining}
                          onClick={() => void handleRefinePreview(hint)}
                        >
                          {hint}
                        </Button>
                      ))}
                    </div>
                  </div>
                </div>
              )}
            </Panel>
          )}
        </Tabs.Content>

        <Tabs.Content value="runs">
          <Panel title="最近运行记录">
            {workflow.filterSkipCount > 0 && (
              <PanelRow
                title={`已自动跳过 ${workflow.filterSkipCount} 次不匹配事件`}
                description="前置结构化筛选在唤醒模型前即完成拦截，消耗 0 tokens。"
              />
            )}
            {workflow.runs.length ? (
              workflow.runs.map((run) => {
                const outcome = RUN_OUTCOMES[run.outcome] ?? { label: run.outcome };
                return (
                  <PanelRow
                    key={run.id}
                    title={`${dateTime(run.at)} · 处理 ${run.eventCount} 条增量事件`}
                    description={run.id}
                    action={<StatusWord level={outcome.level}>{outcome.label}</StatusWord>}
                  />
                );
              })
            ) : (
              <p className="workflow-no-runs">
                {workflow.mcpPoll
                  ? "尚无触发记录。首轮巡检会自动建立基线而不刷屏，之后仅在出现新变化时执行并汇报。"
                  : "尚无运行记录。"}
              </p>
            )}
          </Panel>
        </Tabs.Content>
      </Tabs.Root>

      <p className="workflow-note" style={{ marginTop: "20px" }}>
        {accountability}
      </p>

      {toast && (
        <Toast
          message={toast.message}
          onDismiss={() => setToast(null)}
          action={toast.undo ? { label: "撤销", onAction: toast.undo } : undefined}
        />
      )}
    </ListPage>
  );
}
