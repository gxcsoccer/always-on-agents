import { Action } from "./ui/controls";
import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import type { McpCatalogServerSummary, McpWorkflowView } from "../../../src/ontology/mcp-workflow-types";
import type { WorkflowDetailResponse, WorkflowFeedDetail } from "../../../src/workflow-types";
import { WorkspaceNavigation, WorkspaceToolbar } from "./components/WorkspaceToolbar";
import { TimerPanel, type TimerFeedback } from "./TimerPanel";
import { api, ApiError } from "./api";
import { useWorkFeed } from "./WorkFeed";
import { useWorkflowRun, workflowRunQuery } from "./use-workflow-run";
import { WorkflowIndex } from "./WorkflowList";
import { WorkflowBuilder } from "./WorkflowBuilder";
import { McpWorkflowDetail } from "./McpWorkflowDetail";
import { isMcpWorkflowId, listMcpWorkflows } from "./mcp-workflow-api";
import { RunDetails } from "./RunDetails";
import { dateTime, runStatus, sameRun, type RunTarget } from "./run-status";
import { Button, Dialog, DetailPanel, Disclosure, Facts, ListPage, Panel, StatusWord } from "./ui";
import type { WorkSummary } from "./work";

import {
  count,
  events,
  identity,
  pauseNotice,
  state,
  trigger,
  usage,
  why,
  workflowPageTitle,
} from "./workflow-display";
export const LinkedWorkPolling = createContext<((active: boolean) => void) | null>(null);

type Props = {
  agent: string;
  id?: string;
  params: URLSearchParams;
  navigate: (path: string, replace?: boolean) => void;
  onExpired: () => void;
  works: WorkSummary[];
};
export function Workflows(props: Props) {
  const { agent, id, params, navigate, onExpired } = props;
  const navigation = useContext(WorkspaceNavigation);
  const [feedback, setFeedback] = useState<{ id: string; value: TimerFeedback }>();
  const currentFeedback = feedback?.id === id ? feedback?.value : undefined;
  useEffect(() => setFeedback(undefined), [id]);

  const isCreating = !id && params.get("new") === "1";
  const isMcpDetail = isMcpWorkflowId(id);
  const [mcpAvailable, setMcpAvailable] = useState(false);
  const [mcpWorkflows, setMcpWorkflows] = useState<McpWorkflowView[]>([]);
  const [mcpCatalog, setMcpCatalog] = useState<McpCatalogServerSummary[]>([]);
  const [canManageTools, setCanManageTools] = useState(false);

  const loadMcp = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const res = await listMcpWorkflows(agent, signal);
        if (signal?.aborted) return;
        setMcpAvailable(res.available);
        if (res.available && res.data) {
          setMcpWorkflows(res.data.workflows);
          setMcpCatalog(res.data.catalog);
          setCanManageTools(res.data.canManageTools);
        }
      } catch (err) {
        if (signal?.aborted) return;
        if (err instanceof ApiError && err.status === 401) onExpired();
      }
    },
    [agent, onExpired],
  );

  useEffect(() => {
    if (isMcpDetail) return;
    const controller = new AbortController();
    void loadMcp(controller.signal);
    return () => controller.abort();
  }, [isMcpDetail, isCreating, loadMcp]);

  const toolbar = <WorkspaceToolbar navigation={navigation} title={workflowPageTitle} locationOnly />;
  const base = "/a/" + encodeURIComponent(agent) + "/workflows";
  const feed = useWorkFeed<WorkflowFeedDetail>(id && !isMcpDetail ? "agents/" + agent + "/workflows/" + id : null, onExpired);
  const query = workflowRunQuery(params);
  const close = () => navigate(base + (query.size ? "?" + query : ""));
  const row = () => document.querySelector<HTMLElement>('main .workflow-index .template-list-row[aria-current="true"]');

  if (isCreating) {
    return (
      <WorkflowBuilder
        agent={agent}
        catalog={mcpCatalog}
        canManageTools={canManageTools}
        navigate={navigate}
        onExpired={onExpired}
        onCreated={(workflow) => {
          setMcpWorkflows((prev) => [workflow, ...prev.filter((w) => w.id !== workflow.id)]);
          navigate(base + "/" + encodeURIComponent(workflow.id));
        }}
      />
    );
  }
  if (isMcpDetail && id) {
    return <McpWorkflowDetail key={id} agent={agent} id={id} navigate={navigate} onExpired={onExpired} />;
  }
  if (id && feed.data && feed.data.kind !== "timer" && !feed.error)
    return <WorkflowView key={id} {...props} id={id} detail={feed.data} refresh={feed.refresh} invalidate={feed.invalidate} />;
  return (
    <div className="run-layout" data-open={!!id || undefined}>
      <div className="workspace" style={{ flex: 1 }}>
        {toolbar}
        <WorkflowIndex
          {...props}
          mcpWorkflows={mcpWorkflows}
          mcpAvailable={mcpAvailable}
          onOpenCreate={() => navigate(base + "?new=1")}
        />
      </div>
      {id && (feed.data?.kind === "timer" && !feed.error ? (
        <TimerPanel key={id} {...props} timer={feed.data} close={close} row={row}
          feedback={currentFeedback} inform={value => setFeedback(value ? { id, value } : undefined)}
          refresh={feed.refresh} invalidate={feed.invalidate} />
      ) : (
        <DetailPanel focusTitle headline="工作流" onClose={close} returnTarget={row} escapeScope={row}>
          {currentFeedback && <p role={currentFeedback.role}>{currentFeedback.message}</p>}
          {feed.error ? <p role="alert">暂时无法查看这个工作流。 <Button onClick={feed.refresh}>再查一次</Button></p> : <p role="status">正在读取详情…</p>}
        </DetailPanel>
      ))}
    </div>
  );
}
function WorkflowView({ agent, id, params, navigate, onExpired, works, detail, refresh, invalidate }: Props & { id: string; detail: WorkflowDetailResponse; refresh: () => void; invalidate: () => void }) {
  const navigation = useContext(WorkspaceNavigation);
  const path = "agents/" + agent + "/workflows/" + id,
    base = "/a/" + agent + "/workflows";
  const item = !("view" in detail) ? detail : undefined;
  const [busy, setBusy] = useState(false),
    [notice, setNotice] = useState("");
  const attempt = useRef<{ version: string; key: string } | null>(null);
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);
  const turns = item?.recentTurns ?? [];
  const { target: run, verifying, via, onRead } = useWorkflowRun(params, turns);
  const onLinkedWorksChange = useContext(LinkedWorkPolling);
  const showingLinkedWorks = Boolean(run && item);
  useEffect(() => {
    if (!showingLinkedWorks) return;
    onLinkedWorksChange?.(true);
    return () => onLinkedWorksChange?.(false);
  }, [showingLinkedWorks, onLinkedWorksChange]);
  const baseline = params.get("cursor")
    ? new URLSearchParams({ cursor: params.get("cursor")! })
    : new URLSearchParams();
  const kind = params.get("kind");
  if (kind === "timer" || kind === "event") baseline.set("kind", kind);
  if (params.has("place")) {
    for (const field of ["place", "groupPage", "directoryPage"]) {
      const value = params.get(field);
      if (value) baseline.set(field, value);
    }
  }
  const baseQuery = baseline.size ? "?" + baseline : "";
  const invalidPath = (params.has("turn") || params.has("scope") || params.has("via")) && !run ? base + "/" + id + baseQuery : undefined;
  useEffect(() => {
    if (invalidPath) navigate(invalidPath, true);
  }, [invalidPath, navigate]);
  const triggerRef = useRef<HTMLElement | null>(null);
  const wasOpen = useRef(false);
  useEffect(() => {
    if (!run && wasOpen.current) triggerRef.current?.focus({ preventScroll: true });
    wasOpen.current = !!run;
  }, [!!run]);
  const [now, tick] = useState(Date.now);
  useEffect(() => {
    if (!run) return;
    const timer = setInterval(() => tick(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [!!run]);
  function openRun(ref: RunTarget, ancestors?: string[]) {
    navigate(base + "/" + id + "?" + workflowRunQuery(baseline, ref, ancestors), !!ancestors);
  }
  async function stop() {
    if (!detail.can.stop || !attempt.current || controller.current) return;
    const request = attempt.current,
      c = new AbortController();
    controller.current = c;
    setBusy(true);
    setNotice("");
    try {
      await api(path + "/stop", {}, c.signal, {
        method: "POST",
        headers: { "If-Match": '"' + request.version + '"', "Idempotency-Key": request.key },
      });
      if (!c.signal.aborted) {
        setNotice("工作流已停止。");
        attempt.current = null;
        refresh();
      }
    } catch (e) {
      if (c.signal.aborted) return;
      if (e instanceof ApiError && e.status === 401) {
        onExpired();
        return;
      }
      const status = e instanceof ApiError ? e.status : 0;
      if ([403, 404, 409, 412].includes(status)) {
        attempt.current = null;
        refresh();
      }
      if (status === 503) {
        invalidate();
        setNotice("暂时无法确认这个工作流的状态，请稍后重试。");
        return;
      }
      setNotice(
        status === 412
          ? "工作流已变化，请查看最新状态后再决定。"
          : status === 403 || status === 404
            ? "当前无法停止这个工作流。"
            : "尚未确认停止结果，可以重试。",
      );
    } finally {
      if (!c.signal.aborted) {
        controller.current = null;
        setBusy(false);
      }
    }
  }
  const stopControl = detail.can.stop && (
    <div className="workflow-stop">
      <Dialog
        title="停止这个工作流？"
        description="停止后不再响应新的事件，已发出的消息保留。如需再次启用，请建立新的工作流。"
        confirm="确认停止"
        irreversible
        onConfirm={stop}
        trigger={
          <Button
            variant="danger"
            className="workflow-stop-button"
            disabled={busy}
            onClick={() => {
              if (attempt.current?.version !== detail.etag)
                attempt.current = { key: crypto.randomUUID(), version: detail.etag };
            }}
          >
            停止工作流
          </Button>
        }
      />
    </div>
  );
  const linked = new Set(turns.filter((t) => sameRun(t.run, run)).map((t) => t.workId));
  const panel = run && item && (
    <RunDetails
      key={JSON.stringify(run)}
      agent={agent}
      target={run}
      returnTarget={() => triggerRef.current}
      escapeScope={() => triggerRef.current}
      works={works.filter((w) => linked.has(w.id))}
      verifyingMerge={verifying}
      openMerged={next => openRun(next, [...via, run.turn_id])}
      close={() => navigate(base + "/" + id + baseQuery)}
      context={item.name}
      openRepository={repository => {
        const query = workflowRunQuery(baseline, run, via);
        query.set("workflow", id!);
        query.set("repository", repository);
        navigate("/a/" + agent + "/settings/github?" + query);
      }}
      onRead={onRead}
      onExpired={onExpired}
      now={now}
    />
  );
  return (
    <ListPage
      workspaceToolbar={<WorkspaceToolbar navigation={navigation} title={workflowPageTitle} locationOnly />}
      detail={panel}
      contentClassName="workflow-page"
      headline={item?.name ?? "私聊里的工作流"}
      summary={item ? [state(item), why(item)].filter(Boolean).join(" · ") : "状态 · " + state(detail)}
      actions={stopControl}
      beforeHead={<Action className="access-back" onClick={() => navigate(base + baseQuery)}>← {workflowPageTitle}</Action>}
    >
      {notice && <p role="status">{notice}</p>}
      {!item ? (
        <p className="workflow-note">这条工作流设在私聊里，这里只显示状态。</p>
      ) : (
        <>
          {pauseNotice(item) && <small>{pauseNotice(item)}</small>}
          <section className="workflow-rules">
            <h2>运行规则</h2>
            <Facts
              values={{
                触发条件: trigger(item),
                所在会话: item.scope.name,
                运行身份: identity(item),
                创建人: item.createdBy.name,
                今日用量: (
                  <span>
                    <StatusWord level={usage(item).atLimit ? "unsure" : undefined}>{usage(item).label}</StatusWord>
                    <small>{usage(item).detail}</small>
                  </span>
                ),
                停止时间: item.stoppedAt != null ? dateTime(item.stoppedAt) : null,
                停止人: item.stoppedBy?.name,
              }}
            />
            <Disclosure label="运行限制">每轮最多 {count(item.limits.hopLimit)} 步</Disclosure>
          </section>
          <Panel title="最近运行">
            {turns.length ? (
              turns.map((t, i) => (
                <div className="aoa-panel__row" key={i}>
                  <div className="aoa-panel__main">
                    <b><StatusWord level={runStatus(t.outcome).level}>{runStatus(t.outcome).label}</StatusWord></b>
                    <small>
                      {[
                        t.at === null ? null : dateTime(t.at),
                        events[t.trigger] ?? t.trigger,
                        t.tokens === null ? null : "用量 " + count(t.tokens),
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </small>
                  </div>
                  {t.run && (
                    <Button
                      onClick={(e) => {
                        triggerRef.current = e.currentTarget;
                        openRun(t.run!);
                      }}
                    >
                      详情
                    </Button>
                  )}
                </div>
              ))
            ) : (
              <p className="workflow-no-runs">还没有运行记录。</p>
            )}
          </Panel>
        </>
      )}
    </ListPage>
  );
}
