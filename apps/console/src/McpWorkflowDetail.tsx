import { useCallback, useContext, useEffect, useId, useState } from "react";
import { Tabs } from "radix-ui";
import type {
  McpCatalogServerSummary,
  McpWorkflowDraftInput,
  McpWorkflowDryRunResponse,
  McpWorkflowRefinePreviewResponse,
  McpWorkflowRunView,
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
  AccountabilityLine,
  Button,
  DetailPanel,
  Glyph,
  HoldConfirmDialog,
  IconButton,
  ListPage,
  Menu,
  Segment,
  TabList,
  Toast,
  WorkflowAccountability,
  WorkflowCheckStrip,
  WorkflowChipBar,
  WorkflowCrumb,
  WorkflowDecisionBox,
  WorkflowDrawerTimeline,
  WorkflowHeader,
  WorkflowMandate,
  WorkflowRecordList,
  WorkflowRefiner,
  WorkflowSpine,
  WorkflowToolList,
  type WorkflowDiffLine,
} from "./ui";
import { IconDots, IconPlayerPlay } from "./ui/icons";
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
  const headingId = useId();
  const base = "/a/" + encodeURIComponent(agent) + "/workflows";

  const [workflow, setWorkflow] = useState<McpWorkflowView | null>(null);
  const [catalog, setCatalog] = useState<McpCatalogServerSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [readError, setReadError] = useState("");
  const [actionError, setActionError] = useState("");
  const [busy, setBusy] = useState(false);

  const [tab, setTab] = useState<DetailTab>("rules");
  const [rulesMode, setRulesMode] = useState<RulesMode>("mandate");

  // Configuration check (renders inline on L2 spine or as sleek strip on L1)
  const [dryRunning, setDryRunning] = useState(false);
  const [dryRunResult, setDryRunResult] = useState<McpWorkflowDryRunResponse | null>(null);

  // Quiet bottom NL refiner + optical red/green diff
  const [refineInput, setRefineInput] = useState("");
  const [refining, setRefining] = useState(false);
  const [pendingRefine, setPendingRefine] = useState<McpWorkflowRefinePreviewResponse | null>(null);

  // Selected run for 560px right DetailPanel drawer
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);

  // Controlled hold-to-confirm dialog for irreversible stop (tucked inside More menu)
  const [stopDialogOpen, setStopDialogOpen] = useState(false);

  // Reversible Undo Toast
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
    setSelectedRunId(null);
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const crumb = <WorkflowCrumb label={workflowPageTitle} onClick={() => navigate(base)} />;
  const toolbar = (
    <WorkspaceToolbar
      navigation={navigation}
      leading={crumb}
      title={workflow?.name ?? "工作流详情"}
      locationOnly
    />
  );

  if (loading && !workflow) {
    return (
      <ListPage workspaceToolbar={toolbar} aria-labelledby={headingId} contentClassName="wf-shell">
        <WorkflowHeader headingId={headingId} title="工作流" />
        <p role="status">正在读取详情…</p>
      </ListPage>
    );
  }

  if (readError && !workflow) {
    return (
      <ListPage workspaceToolbar={toolbar} aria-labelledby={headingId} contentClassName="wf-shell">
        <WorkflowHeader headingId={headingId} title="工作流" />
        <p role="alert">
          {readError} <Button onClick={() => void load()}>再查一次</Button>
        </p>
      </ListPage>
    );
  }

  if (!workflow) return null;

  const statusView = mcpWorkflowStatusView(workflow);
  const driftedTools = workflow.pinnedTools.filter((t) => t.digestDrifted);
  const hasDriftedTool = driftedTools.length > 0;
  const hasToolChangePause =
    workflow.pauseReason === "rug_pull_digest_mismatch" || (workflow.status === "paused" && hasDriftedTool);
  const pendingApproval = workflow.pendingApprovals[0] ?? null;
  const hasDecisionBox = Boolean(pendingApproval || hasToolChangePause);
  const selectedRun: McpWorkflowRunView | null =
    workflow.runs.find((r) => r.id === selectedRunId) ?? null;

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
      setActionError(err instanceof Error ? err.message : "检查配置失败，请重试。");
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
    statusView.text,
    workflow.mcpPoll ? mcpWorkflowTriggerLabel(workflow) : "按需手动触发",
    workflow.filterSkipCount > 0 ? `已跳过 ${workflow.filterSkipCount} 次无关事件` : null,
  ].filter(Boolean);

  // Build plain-language red/green diff lines for drifted tools
  const driftDiffLines: WorkflowDiffLine[] = driftedTools.flatMap((t) => [
    { kind: "ctx", text: `${t.serverId}/${t.toolName}` },
    { kind: "del", text: `原锁定定义：${toolRiskDisplay({ ...t, digestDrifted: false }).label}` },
    { kind: "add", text: `当前变化：${t.driftSummary || "工具定义已更新"}` },
  ]);

  // Build red/green diff lines for pending natural-language refinement
  const refineDiffLines: WorkflowDiffLine[] = pendingRefine
    ? pendingRefine.changes.flatMap((c) => [
        { kind: "ctx", text: c.label },
        { kind: "del", text: c.before },
        { kind: "add", text: c.after },
      ])
    : [];

  const toolItems = workflow.pinnedTools.map((t) => {
    const risk = toolRiskDisplay(t);
    const trustNote =
      t.digestDrifted && t.driftSummary
        ? t.driftSummary
        : t.trust?.waived
          ? "已开启同类操作自动放行"
          : t.trust?.relockedReason
            ? "已恢复为每次需确认"
            : t.trust && t.trust.consecutiveApprovals > 0
              ? `已连续批准 ${t.trust.consecutiveApprovals} 次`
              : "已按当前定义锁定";
    return {
      id: `${t.serverId}/${t.toolName}`,
      title: `${t.serverId}/${t.toolName}`,
      description: t.description,
      note: trustNote,
      riskLabel: risk.label,
      riskLevel: risk.level,
    };
  });

  const mandateSections = [
    {
      id: "trigger",
      label: "什么时候启动",
      body: <span className="wf-mandate-primary">{mcpWorkflowTriggerLabel(workflow)}</span>,
    },
    ...(workflow.mcpPoll || workflow.filters.length > 0
      ? [
          {
            id: "filters",
            label: "筛选条件",
            body: workflow.filters.length ? (
              <WorkflowChipBar chips={workflow.filters.map(formatFilterLabel)} />
            ) : (
              <span className="wf-mandate-sub">未设置额外筛选条件，新增变更都会进入后续处理。</span>
            ),
          },
        ]
      : []),
    {
      id: "markdown",
      label: "触发后做什么",
      body: <p className="wf-mandate-prose">{workflow.markdown}</p>,
    },
    {
      id: "tools",
      label: "使用的外部工具",
      body: <WorkflowToolList items={toolItems} />,
    },
    {
      id: "delivery",
      label: "汇报与停止",
      body: (
        <>
          <span className="wf-mandate-primary">汇报至「{workflow.destinationLabel}」</span>
          <span className="wf-mandate-sub">
            停止条件：{workflow.stopWhen} · 最近更新 {dateTime(workflow.updatedAt)}
          </span>
        </>
      ),
    },
  ];

  // Map dryRunResult steps directly onto the 4 spine stages (On-Spine Live Check!)
  const checkByStep = new Map(dryRunResult?.steps.map((s) => [s.step, s]) ?? []);
  const spineStages = [
    {
      step: "01",
      title: "触发方式",
      tag: workflow.mcpPoll ? "定时检查" : "按需触发",
      description: mcpWorkflowTriggerLabel(workflow),
      checkState: checkByStep.get("01")?.kind,
      checkReceipt: checkByStep.get("01")?.detail,
      detail: (
        <span className="wf-mandate-sub">
          {workflow.nextPollAt ? `下次检查时间：${dateTime(workflow.nextPollAt)}` : "当前未排期定时轮询"}
        </span>
      ),
    },
    {
      step: "02",
      title: "筛选条件",
      tag: workflow.filterSkipCount > 0 ? `已跳过 ${workflow.filterSkipCount} 次` : `${workflow.filters.length} 条规则`,
      description: workflow.filters.length
        ? workflow.filters.map(formatFilterLabel).join("、")
        : "未设置额外筛选条件",
      checkState: checkByStep.get("02")?.kind,
      checkReceipt: checkByStep.get("02")?.detail,
      detail: (
        <span className="wf-mandate-sub">
          {workflow.filters.length ? JSON.stringify(workflow.filters) : "无结构化筛选表达式"}
        </span>
      ),
    },
    {
      step: "03",
      title: "处理规则与工具",
      tag: `${workflow.pinnedTools.length} 个工具`,
      description: workflow.markdown,
      checkState: checkByStep.get("03")?.kind,
      checkReceipt: checkByStep.get("03")?.detail,
      detail: <WorkflowToolList items={toolItems} />,
    },
    {
      step: "04",
      title: "汇报与保护",
      tag: `v${workflow.generation}`,
      description: `结果汇报至「${workflow.destinationLabel}」；高风险写入前会先征求你的批准，外部工具定义变化时自动暂停。`,
      checkState: checkByStep.get("04")?.kind,
      checkReceipt: checkByStep.get("04")?.detail,
      detail: <span className="wf-mandate-sub">停止条件：{workflow.stopWhen}</span>,
    },
  ];

  // Right 560px DetailPanel for a selected run record
  const runDetailDrawer = selectedRun ? (
    <DetailPanel
      context={`${workflow.name} · v${workflow.generation}`}
      headline={(RUN_OUTCOMES[selectedRun.outcome]?.label ?? selectedRun.outcome)}
      summary={`${dateTime(selectedRun.at)} · 处理 ${selectedRun.eventCount} 条增量变更`}
      onClose={() => setSelectedRunId(null)}
      accountability={<AccountabilityLine read={accountability} />}
    >
      <WorkflowDrawerTimeline
        steps={[
          {
            id: "trigger",
            title: "触发检查",
            detail: mcpWorkflowTriggerLabel(workflow),
            time: dateTime(selectedRun.at),
          },
          {
            id: "events",
            title: `处理 ${selectedRun.eventCount} 条增量变更`,
            detail: `运行编号：${selectedRun.id}`,
          },
          {
            id: "outcome",
            title: RUN_OUTCOMES[selectedRun.outcome]?.label ?? selectedRun.outcome,
            detail:
              selectedRun.outcome === "awaiting_approval"
                ? "已暂停等待你批准外部写入操作。"
                : selectedRun.outcome === "rug_pull_relocked"
                  ? "检测到外部工具定义变化，已自动拦截并暂停工作流。"
                  : `结果已按规则同步至「${workflow.destinationLabel}」。`,
            level: RUN_OUTCOMES[selectedRun.outcome]?.level,
          },
        ]}
      />
    </DetailPanel>
  ) : undefined;

  return (
    <ListPage
      workspaceToolbar={toolbar}
      aria-labelledby={headingId}
      contentClassName="wf-shell"
      detail={runDetailDrawer}
    >
      <div className="wf-shell" data-drawer={selectedRun ? "open" : undefined}>
        <WorkflowHeader
          headingId={headingId}
          title={workflow.name}
          badge={`v${workflow.generation}`}
          summary={summaryParts.join(" · ")}
          actions={
            workflow.canControl && workflow.status !== "stopped" ? (
              <>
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
                <Menu
                  label="更多工作流操作"
                  trigger={<IconButton label="更多操作" icon={IconDots} disabled={busy} />}
                  items={[
                    { label: "检查配置", onSelect: () => void handleDryRun() },
                    { label: "永久停止工作流", onSelect: () => setStopDialogOpen(true) },
                  ]}
                />
              </>
            ) : undefined
          }
        />

        {actionError && <p role="alert">{actionError}</p>}

        {pendingApproval && (
          <WorkflowDecisionBox
            statusLabel="待你确认 · 外部写入"
            statusLevel={pendingApproval.destructive ? "fail" : "wait"}
            metaRight={dateTime(pendingApproval.createdAt)}
            title={`申请调用外部写入：${pendingApproval.serverId}/${pendingApproval.toolName}`}
            consequence={
              pendingApproval.promptText || "批准后将执行一次外部写入；拒绝则不做任何改动。"
            }
            facts={{
              目标工具: `${pendingApproval.serverId}/${pendingApproval.toolName}`,
              拟传参数: JSON.stringify(pendingApproval.arguments),
              安全说明: pendingApproval.destructive
                ? "破坏性操作，每次执行前都需要你确认"
                : "执行前会再次核对外部工具定义是否变化",
            }}
            actions={
              <>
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
              </>
            }
            hint={pendingApproval.destructive ? "不可逆操作，永不免批" : "连续批准 3 次后可按当前版本开启免批"}
          />
        )}

        {hasToolChangePause && (
          <WorkflowDecisionBox
            statusLabel="外部工具定义有变化，工作流已暂停"
            statusLevel="unsure"
            title="已自动暂停，未执行外部写入"
            consequence="检测到已绑定的外部工具与启用时的定义不一致，系统已自动暂停并取消免批。请先核对下方具体变化，再决定是否恢复运行。"
            diffLines={driftDiffLines}
            actions={
              workflow.canControl && workflow.status !== "stopped" ? (
                <>
                  <Button
                    variant={pendingApproval ? "secondary" : "primary"}
                    disabled={busy}
                    onClick={() => void handleStateChange("resume")}
                  >
                    {driftedTools.length ? "确认以上变化并恢复" : "确认并恢复"}
                  </Button>
                  <Button variant="quiet" disabled={busy} onClick={() => setStopDialogOpen(true)}>
                    永久停止工作流
                  </Button>
                </>
              ) : undefined
            }
            hint="恢复后仍需重新确认写入权限"
          />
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
                <div className="wf-head-actions">
                  {rulesMode === "mandate" && (
                    <Button variant="quiet" disabled={dryRunning} onClick={() => void handleDryRun()}>
                      <Glyph icon={IconPlayerPlay} inline />
                      <span>{dryRunning ? "正在检查…" : dryRunResult ? "重新检查" : "检查配置"}</span>
                    </Button>
                  )}
                  <Segment
                    label="视图层级"
                    value={rulesMode}
                    options={[
                      { value: "mandate", label: "规则说明" },
                      { value: "pipeline", label: "流程概览与配置" },
                    ]}
                    onChange={(v) => setRulesMode(v as RulesMode)}
                  />
                </div>
              ) : undefined
            }
          />

          <Tabs.Content value="rules">
            {rulesMode === "mandate" ? (
              <>
                {dryRunResult && (
                  <WorkflowCheckStrip
                    summary={dryRunResult.summary}
                    steps={dryRunResult.steps}
                    onClose={() => setDryRunResult(null)}
                  />
                )}
                <WorkflowMandate sections={mandateSections} />
              </>
            ) : (
              <WorkflowSpine
                metaLeft={
                  <>
                    <span>{mcpWorkflowTriggerLabel(workflow)}</span>
                    <span>·</span>
                    <span>{workflow.pinnedTools.length} 个工具</span>
                  </>
                }
                metaRight={dryRunResult ? <span>{dryRunResult.summary}</span> : <span>4 个阶段</span>}
                stages={spineStages}
                checkActionLabel={dryRunResult ? "重新检查" : "检查配置"}
                checking={dryRunning}
                onRunCheck={() => void handleDryRun()}
                onClearCheck={() => setDryRunResult(null)}
                specLabel="查看配置详情（JSON）"
                specJson={irJson}
                onCopySpec={() => {
                  navigator.clipboard?.writeText(irJson).catch(() => {});
                  setToast({ message: "已复制配置 JSON" });
                }}
              />
            )}

            {workflow.canControl && workflow.status !== "stopped" && (
              <WorkflowRefiner
                value={refineInput}
                placeholder={`用一句话微调规则，例如：「${quickRefineHints[0] ?? "结果限制在 3 行以内"}」`}
                busy={refining}
                hints={quickRefineHints}
                pendingSummary={
                  pendingRefine
                    ? `${pendingRefine.changes.length} 处待应用变更 · ${pendingRefine.summary}`
                    : undefined
                }
                pendingDiff={pendingRefine ? refineDiffLines : undefined}
                applyLabel={`应用为 v${workflow.generation + 1}`}
                applyVariant={hasDecisionBox ? "secondary" : "primary"}
                onChange={setRefineInput}
                onPreview={(text) => void handleRefinePreview(text)}
                onDiscard={() => setPendingRefine(null)}
                onApply={() => pendingRefine && void handleRefineApply(pendingRefine.patchedDraft)}
              />
            )}
          </Tabs.Content>

          <Tabs.Content value="runs">
            <WorkflowRecordList
              skippedCount={workflow.filterSkipCount}
              selectedId={selectedRunId}
              records={workflow.runs.map((run) => {
                const outcome = RUN_OUTCOMES[run.outcome] ?? { label: run.outcome };
                return {
                  id: run.id,
                  summary: `处理 ${run.eventCount} 条增量变更`,
                  statusLabel: outcome.label,
                  statusLevel: outcome.level,
                  meta: run.id.slice(0, 12),
                  time: dateTime(run.at),
                };
              })}
              emptyText={
                workflow.mcpPoll
                  ? "尚无运行记录。首次定时巡检会自动建立基线而不刷屏，之后仅在出现新变化时执行并汇报。"
                  : "尚无运行记录。"
              }
              onSelect={(runId) => setSelectedRunId(runId === selectedRunId ? null : runId)}
            />
          </Tabs.Content>
        </Tabs.Root>

        <WorkflowAccountability text={accountability} />
      </div>

      <HoldConfirmDialog
        open={stopDialogOpen}
        onOpenChange={setStopDialogOpen}
        title={`永久停止「${workflow.name}」？`}
        description="停止后不再接收新事件或执行轮询，历史运行记录会保留，未处理的审批也会一并作废。此操作不可撤销。"
        onConfirm={() => void handleStateChange("stop")}
      />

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
