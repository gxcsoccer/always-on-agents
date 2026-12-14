import { useCallback, useContext, useEffect, useState } from "react";
import { Tabs } from "radix-ui";
import type { McpWorkflowView } from "../../../src/ontology/mcp-workflow-types";
import type { TimerListItem } from "../../../src/workflow-types";
import { useWorkFeed } from "./WorkFeed";
import { timeOf } from "./work";
import { calendarDay } from "./workflow-date";
import { dateTime, runStatus } from "./run-status";
import { mcpWorkflowStatusView, mcpWorkflowTriggerLabel } from "./mcp-workflow-api";
import { pauseNotice, trigger, usage, why, workflowListStatus } from "./workflow-display";
import { readWorkflowListPage, workflowDetailRef, type WorkflowPage, type WorkflowRow } from "./workflow-feed";
import { Button, Glyph, ListPage, ListRow, TabList, WorkflowHeader } from "./ui";
import { IconPlus } from "./ui/icons";
import { WorkspaceChannels } from "./workspace";

type Kind = "all" | "needs" | "timer" | "event" | "mcp";
const baseFilters = [
  { value: "all", label: "全部" }, { value: "timer", label: "定时" }, { value: "event", label: "事件触发" },
] as const;

type UnifiedRow =
  | { source: "native"; row: WorkflowRow }
  | { source: "mcp"; wf: McpWorkflowView };

function mcpNeedsAttention(wf: McpWorkflowView): boolean {
  if (wf.status === "stopped") return false;
  return Boolean(mcpWorkflowStatusView(wf).attention);
}

function matchesUnified(entry: UnifiedRow, kind: Kind): boolean {
  if (kind === "all") return true;
  if (kind === "needs") {
    return entry.source === "mcp" ? mcpNeedsAttention(entry.wf) : Boolean(workflowListStatus(entry.row).attention);
  }
  if (kind === "mcp") return entry.source === "mcp";
  if (entry.source === "mcp") {
    return kind === "timer" ? Boolean(entry.wf.mcpPoll) : !entry.wf.mcpPoll;
  }
  if (entry.row.kind === "timer") return kind === "timer";
  return entry.row.trigger.kind === "mixed" || entry.row.trigger.kind === (kind === "timer" ? "schedule" : "event");
}

function timerSchedule({ nextDueAt, repeatEverySeconds: seconds }: TimerListItem["schedule"]) {
  const clock = nextDueAt == null ? "" : " " + timeOf(nextDueAt);
  if (seconds === 86_400) return "每天" + clock;
  if (seconds === 604_800 && nextDueAt != null) {
    const weekday = new Intl.DateTimeFormat("zh-CN", { weekday: "short" }).format(nextDueAt);
    return "每" + weekday + clock;
  }
  if (!seconds) return nextDueAt == null ? "单次" : dateTime(nextDueAt);
  for (const [unit, label] of [[86_400, "天"], [3600, "小时"], [60, "分钟"], [1, "秒"]] as const) {
    if (seconds % unit === 0) return "每 " + seconds / unit + " " + label;
  }
}

function priority(row: WorkflowRow) {
  if (row.status === "stopped") return 3;
  if (row.kind === "timer" && row.status === "active" && row.read.pausedCount && row.attention === "viewer") return 0;
  if (workflowListStatus(row).attention) return 1;
  return 2;
}

function listHeading(rows: WorkflowRow[]) {
  const mine = rows.filter(row => row.kind === "timer" && row.status === "active" && row.attention === "viewer" && row.read.pausedCount);
  const others = rows.filter(row => row.kind === "timer" && row.status === "active" && row.attention !== "viewer" && row.read.pausedCount);
  const stopped = rows.filter(row => row.status === "stopped").length;
  const paused = rows.filter(row => row.status === "paused").length;
  const active = rows.length - mine.length - others.length - paused - stopped;
  const headline = mine.length ? mine.length + " 个定时在等你确认"
    : others.length ? others.length + " 个在等别人处理"
    : stopped === rows.length ? "工作流均已停止"
    : paused ? paused + " 个工作流已暂停"
    : !stopped ? "工作流都在运行" : active + " 个工作流在运行";
  const descriptions = [];
  const row = mine.length === 1 ? mine[0] : undefined;
  if (row?.kind === "timer" && row.read.state === "all_paused" && !row.read.incomplete && row.read.firstPausedAt != null && row.read.totalCount === 1) {
    descriptions.push("它从 " + calendarDay(row.read.firstPausedAt) + " 起没有检查过仓库。");
  }
  const totals = [
    mine.length && others.length ? "另有 " + others.length + " 个在等别人处理" : null,
    active ? active + " 个运行中" : null, paused ? paused + " 个已暂停" : null, stopped ? stopped + " 个已停止" : null,
  ].filter(Boolean);
  if (totals.length) descriptions.push(totals.join("，") + "。");
  if (!descriptions.length) descriptions.push("在列表里查看暂停的仓库和最近运行。");
  return { headline, summary: descriptions.join("") };
}

function rowView(row: WorkflowRow, channel?: string) {
  const status = workflowListStatus(row);
  if (row.kind === "timer") {
    const place = row.place;
    const prefix = place?.channel === "feishu_group" ? (channel ?? "") + "群" : place?.channel === "feishu_dm" ? (channel ?? "") + "私聊" : "";
    const source = place && [prefix, place.name].filter(Boolean).join(" ");
    return { status, at: row.lastRun?.at, stoppedAt: null,
      note: ["定时", timerSchedule(row.schedule), source].filter(Boolean).join(" · "),
      setter: row.isSetter === false ? row.setter?.name : undefined, facts: undefined };
  }
  const last = row.lastTurn && runStatus(row.lastTurn.outcome);
  const today = usage(row);
  return { status, at: row.lastTurn?.at, stoppedAt: row.stoppedAt,
    note: trigger(row, { groupChannel: channel }), setter: undefined,
    facts: [why(row), pauseNotice(row), today.label, today.detail, last?.label].filter(Boolean).join(" · ") };
}

function unifiedPriority(entry: UnifiedRow): number {
  if (entry.source === "native") return priority(entry.row);
  if (entry.wf.status === "stopped") return 3;
  if (entry.wf.pendingApprovals.length > 0) return 0;
  if (mcpWorkflowStatusView(entry.wf).attention) return 1;
  return 2;
}

export function WorkflowIndex({
  agent,
  id,
  params,
  navigate,
  onExpired,
  mcpWorkflows = [],
  mcpAvailable = false,
  onOpenCreate,
}: {
  agent: string;
  id?: string;
  params: URLSearchParams;
  navigate: (path: string, replace?: boolean) => void;
  onExpired: () => void;
  mcpWorkflows?: McpWorkflowView[];
  mcpAvailable?: boolean;
  onOpenCreate?: () => void;
}) {
  const cursor = params.get("cursor");
  const base = "/a/" + encodeURIComponent(agent) + "/workflows";
  const read = useCallback((_path: string, _data: undefined, signal: AbortSignal, publish: (page: WorkflowPage) => void) => readWorkflowListPage(agent, cursor, signal, publish), [agent, cursor]);
  const { data, error, loadingMore, refresh } = useWorkFeed<WorkflowPage>(base + "?" + new URLSearchParams(cursor ? { cursor } : {}), onExpired, read, 30_000);
  const rows = data?.items ?? [];
  const allEntries: UnifiedRow[] = [
    ...rows.map((row): UnifiedRow => ({ source: "native", row })),
    ...(cursor ? [] : mcpWorkflows.map((wf): UnifiedRow => ({ source: "mcp", wf }))),
  ];
  const needsCount = allEntries.filter((e) => matchesUnified(e, "needs")).length;
  const activeFilters: { value: Kind; label: string }[] = [
    { value: "all", label: "全部" },
    ...(mcpAvailable && needsCount > 0 ? [{ value: "needs" as const, label: "需要你" }] : []),
    ...baseFilters.slice(1),
    ...(mcpWorkflows.length > 0 ? [{ value: "mcp" as const, label: "外部工具" }] : []),
  ];
  const kind = activeFilters.find((item) => item.value === params.get("kind"))?.value ?? "all";
  const channel = useContext(WorkspaceChannels).find(item => item.id === "feishu")?.display_name;
  const more = Boolean(cursor || data?.nextCursor);
  const unavailable = error && !allEntries.length;
  const complete = data && !error && !loadingMore && !more && !data.incomplete && !data.requestLimitReached;
  const empty = complete && !allEntries.length;
  const nativeHeading = complete && rows.length && !mcpWorkflows.length ? listHeading(rows) : undefined;
  const mcpHeading = complete && allEntries.length && mcpWorkflows.length
    ? {
        headline: needsCount > 0 ? `${needsCount} 件事等你处理` : `${allEntries.filter((e) => (e.source === "mcp" ? e.wf.status === "active" : e.row.status === "active")).length} 条工作流都在安静运行`,
        summary: [
          needsCount > 0 ? `${needsCount} 条待你确认或核验` : null,
          `${allEntries.length} 条已登记工作流`,
          mcpWorkflows.reduce((acc, w) => acc + w.filterSkipCount, 0) > 0
            ? `已自动跳过 ${mcpWorkflows.reduce((acc, w) => acc + w.filterSkipCount, 0)} 次无关事件`
            : null,
        ].filter(Boolean).join("；") + "。",
      }
    : undefined;
  const heading = nativeHeading ?? mcpHeading;
  const visibleEntries = allEntries.filter((entry) => matchesUnified(entry, kind)).sort((a, b) => unifiedPriority(a) - unifiedPriority(b));
  const partialHeadline = data && (allEntries.length || !loadingMore) ? `已显示 ${visibleEntries.length} 个工作流` : "工作流";
  const partial = !loadingMore && (error || data?.incomplete || data?.requestLimitReached);

  function path(filter: Kind, page: string | null, ref?: string) {
    const search = new URLSearchParams();
    if (page) search.set("cursor", page);
    if (filter !== "all") search.set("kind", filter);
    return base + (ref ? "/" + encodeURIComponent(ref) : "") + (search.size ? "?" + search : "");
  }

  // Silent keyboard cruise (J/K/Enter/C) when the list is active without an open drawer/dialog.
  const [kbdIndex, setKbdIndex] = useState(-1);
  useEffect(() => {
    setKbdIndex(-1);
  }, [kind, cursor, allEntries.length]);
  useEffect(() => {
    if (!mcpAvailable || id) return;
    function onKey(event: KeyboardEvent) {
      if (event.metaKey || event.ctrlKey || event.altKey || event.defaultPrevented) return;
      const active = document.activeElement;
      if (active && active.closest('input,textarea,select,[contenteditable="true"],[role="dialog"],[role="alertdialog"]')) return;
      if (event.key === "c" && onOpenCreate) {
        event.preventDefault();
        onOpenCreate();
        return;
      }
      if (!visibleEntries.length) return;
      if (event.key === "j") {
        event.preventDefault();
        setKbdIndex((prev) => (prev < 0 ? 0 : (prev + 1) % visibleEntries.length));
      } else if (event.key === "k") {
        event.preventDefault();
        setKbdIndex((prev) => (prev <= 0 ? visibleEntries.length - 1 : prev - 1));
      } else if (event.key === "Enter" && kbdIndex >= 0 && visibleEntries[kbdIndex]) {
        event.preventDefault();
        const picked = visibleEntries[kbdIndex];
        const ref = picked.source === "mcp" ? picked.wf.id : workflowDetailRef(picked.row);
        navigate(path(kind, cursor, ref));
      }
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [mcpAvailable, id, onOpenCreate, visibleEntries, kbdIndex, kind, cursor, navigate]);

  const hint = mcpAvailable
    ? "点击上方「新建工作流」直接创建并检查配置，或在对话里说明要定时/触发做什么。"
    : "在对话里说明要定时做什么，或者什么事发生时做什么。";
  const createAction = mcpAvailable && onOpenCreate && !empty ? (
    <Button variant="primary" onClick={onOpenCreate}>
      <Glyph icon={IconPlus} inline />
      <span>新建工作流</span>
    </Button>
  ) : undefined;

  const pageHeadline = heading?.headline ?? (unavailable ? "暂时无法查看工作流" : empty ? "还没有工作流" : partialHeadline);
  const pageSummary = heading?.summary ?? (empty ? hint : undefined);

  return (
    <ListPage
      aria-labelledby="workspace-title"
      contentClassName={id ? "workflow-index work-list-rows work-list-rows-open" : "workflow-index work-list-rows wf-shell"}
    >
      <WorkflowHeader title={pageHeadline} summary={pageSummary} actions={createAction} />
      {unavailable ? <p role="alert">暂时无法查看工作流。 <Button onClick={refresh}>再查一次</Button></p>
        : !data && !mcpWorkflows.length ? <footer className="workflow-index-footer"><span role="status">正在读取工作流…</span></footer>
        : empty ? (
          <div className="detail-actions">
            {mcpAvailable && onOpenCreate ? (
              <>
                <Button variant="primary" onClick={onOpenCreate}>
                  <Glyph icon={IconPlus} inline />
                  <span>新建工作流</span>
                </Button>
                <Button onClick={() => navigate("/a/" + encodeURIComponent(agent))}>去对话</Button>
              </>
            ) : (
              <Button onClick={() => navigate("/a/" + encodeURIComponent(agent))}>去对话</Button>
            )}
          </div>
        )
        : <>
          {!!allEntries.length && <Tabs.Root value={kind} onValueChange={value => navigate(path(value as Kind, cursor))}>
            <TabList label="工作流类型" items={activeFilters.map(filter => ({
              ...filter, count: allEntries.filter(entry => matchesUnified(entry, filter.value)).length,
            }))} />
            {activeFilters.map(filter => <Tabs.Content key={filter.value} value={filter.value}>
              {filter.value === kind && visibleEntries.map((entry, idx) => {
                if (entry.source === "mcp") {
                  const wf = entry.wf;
                  const statusInfo = mcpWorkflowStatusView(wf);
                  const href = path(kind, cursor, wf.id);
                  const stopped = wf.status === "stopped";
                  const lastRunAt = wf.runs[0]?.at ?? wf.updatedAt;
                  const time = stopped ? "已停止" : calendarDay(lastRunAt) + " " + timeOf(lastRunAt);
                  const note = [
                    mcpWorkflowTriggerLabel(wf),
                    `汇报到 ${wf.destinationLabel}`,
                    wf.filterSkipCount > 0 ? `已跳过 ${wf.filterSkipCount} 次` : null,
                  ].filter(Boolean).join(" · ");
                  const status = stopped ? undefined : <span className={statusInfo.attention ? undefined : "sr-only"}>{statusInfo.text}</span>;
                  return (
                    <ListRow
                      key={wf.id}
                      title={wf.name}
                      titleSuffix={`v${wf.generation}`}
                      note={note}
                      description={[wf.name, statusInfo.text, note].join(" · ")}
                      status={status}
                      attention={statusInfo.attention}
                      time={time}
                      selected={id === wf.id || kbdIndex === idx}
                      href={href}
                      onOpen={() => navigate(href)}
                    />
                  );
                }
                const row = entry.row;
                const view = rowView(row, channel);
                const ref = workflowDetailRef(row);
                const href = path(kind, cursor, ref);
                const stopped = row.status === "stopped";
                const time = stopped ? (view.stoppedAt == null ? "已停止" : calendarDay(view.stoppedAt) + "停止")
                  : view.at == null ? "尚无运行" : calendarDay(view.at) + " " + timeOf(view.at);
                const setter = view.setter ? view.setter + "设定" : undefined;
                // The time column carries a stop. Routine rows only need attention text for screen readers.
                const status = stopped ? undefined : <span className={view.status.attention ? undefined : "sr-only"}>{view.status.text}</span>;
                return <ListRow key={ref} title={row.name} titleSuffix={setter} note={view.note}
                  description={setter ? row.name + " · " + setter : view.facts} status={status}
                  attention={view.status.attention} time={time} selected={id === ref || kbdIndex === idx} href={href} onOpen={() => navigate(href)} />;
              })}
              {filter.value === kind && !loadingMore && !visibleEntries.length && <p>本页没有此类工作流。</p>}
            </Tabs.Content>)}
          </Tabs.Root>}
          <footer className="workflow-index-footer">
            {error ? <span role="alert">工作流未能全部更新。 <Button variant="quiet" onClick={refresh}>重试</Button></span>
              : loadingMore ? <span role="status">正在读取后续工作流…</span>
              : data?.incomplete ? <span>部分工作流暂时无法确认，未在此列出。 <Button variant="quiet" onClick={refresh}>重试</Button></span>
              : <span>{mcpAvailable ? `${hint}（支持按 J/K 浏览、C 新建）` : `要新建一个，${hint}`}</span>}
            {(partial || more) && <div className="access-pager">
              {partial && <span>类型筛选与计数仅含本页。</span>}
              {cursor && <Button onClick={() => navigate(path(kind, null))}>回到首页</Button>}
              {!loadingMore && data?.nextCursor && <Button onClick={() => navigate(path(kind, data.nextCursor!))}>下一页</Button>}
            </div>}
          </footer>
        </>}
    </ListPage>
  );
}
