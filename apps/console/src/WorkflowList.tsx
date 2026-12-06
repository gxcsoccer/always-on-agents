import { useCallback, useContext } from "react";
import { Tabs } from "radix-ui";
import type { TimerListItem } from "../../../src/workflow-types";
import { useWorkFeed } from "./WorkFeed";
import { timeOf } from "./work";
import { calendarDay } from "./workflow-date";
import { dateTime, runStatus } from "./run-status";
import { pauseNotice, trigger, usage, why } from "./workflow-display";
import { readWorkflowListPage, workflowAttention, workflowDetailRef, type WorkflowPage, type WorkflowRow } from "./workflow-feed";
import { Button, ListPage, ListRow, TabList, type Attention } from "./ui";
import { WorkspaceChannels } from "./workspace";

type Kind = "all" | "timer" | "event";
const filters = [
  { value: "all", label: "全部" }, { value: "timer", label: "定时" }, { value: "event", label: "事件触发" },
] as const;

function matches(row: WorkflowRow, kind: Kind) {
  if (kind === "all") return true;
  if (row.kind === "timer") return kind === "timer";
  return row.trigger.kind === "mixed" || row.trigger.kind === (kind === "timer" ? "schedule" : "event");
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

function listStatus(row: WorkflowRow): { text: string; attention?: Attention } {
  if (row.status === "stopped") return { text: "已停止" };
  if (row.status === "paused") return { text: "已暂停", attention: "unsure" };
  if (row.kind === "timer") {
    const attention = workflowAttention(row) === "viewer" ? "wait" : "unsure";
    if (row.read.state === "partly_paused") return { text: "部分仓库暂停检查", attention };
    if (row.read.state === "all_paused") {
      const text = row.read.incomplete ? "可见仓库暂停检查" : attention === "wait" ? "待确认，未检查" : "等待处理，未检查";
      return { text, attention };
    }
    if (row.read.incomplete) return { text: "部分状态待核实", attention: "unsure" };
  } else {
    const today = usage(row);
    if (today.atLimit) return { text: today.label, attention: "unsure" };
  }
  const last = row.kind === "timer" ? row.lastRun : row.lastTurn;
  const recent = last && runStatus(last.outcome);
  return recent?.level ? { text: recent.label, attention: recent.level } : { text: "运行中" };
}

function priority(row: WorkflowRow) {
  if (row.status === "stopped") return 3;
  if (row.kind === "timer" && row.status === "active" && row.read.pausedCount && row.attention === "viewer") return 0;
  if (listStatus(row).attention) return 1;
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
  const status = listStatus(row);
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

export function WorkflowIndex({ agent, id, params, navigate, onExpired }: {
  agent: string; id?: string; params: URLSearchParams;
  navigate: (path: string, replace?: boolean) => void; onExpired: () => void;
}) {
  const cursor = params.get("cursor");
  const kind = filters.find(item => item.value === params.get("kind"))?.value ?? "all";
  const base = "/a/" + encodeURIComponent(agent) + "/workflows";
  const read = useCallback((_path: string, _data: undefined, signal: AbortSignal, publish: (page: WorkflowPage) => void) => readWorkflowListPage(agent, cursor, signal, publish), [agent, cursor]);
  const { data, error, loadingMore, refresh } = useWorkFeed<WorkflowPage>(base + "?" + new URLSearchParams(cursor ? { cursor } : {}), onExpired, read, 30_000);
  const rows = data?.items ?? [];
  const channel = useContext(WorkspaceChannels).find(item => item.id === "feishu")?.display_name;
  const more = Boolean(cursor || data?.nextCursor);
  const unavailable = error && !rows.length;
  const complete = data && !error && !loadingMore && !more && !data.incomplete && !data.requestLimitReached;
  const empty = complete && !rows.length;
  const heading = complete && rows.length ? listHeading(rows) : undefined;
  const visibleRows = rows.filter(row => matches(row, kind));
  const partialHeadline = data && (rows.length || !loadingMore) ? `已显示 ${visibleRows.length} 个工作流` : "工作流";
  const partial = !loadingMore && (error || data?.incomplete || data?.requestLimitReached);
  function path(filter: Kind, page: string | null, ref?: string) {
    const search = new URLSearchParams();
    if (page) search.set("cursor", page);
    if (filter !== "all") search.set("kind", filter);
    return base + (ref ? "/" + encodeURIComponent(ref) : "") + (search.size ? "?" + search : "");
  }
  const hint = "在对话里说明要定时做什么，或者什么事发生时做什么。";
  return (
    <ListPage aria-labelledby="workspace-title" headline={heading?.headline ?? (unavailable ? "暂时无法查看工作流"
      : empty ? "还没有工作流" : partialHeadline)}
      summary={heading?.summary ?? (empty ? hint : undefined)} contentClassName={id ? "workflow-index work-list-rows work-list-rows-open" : "workflow-index work-list-rows"}>
      {unavailable ? <p role="alert">暂时无法查看工作流。 <Button onClick={refresh}>再查一次</Button></p>
        : !data ? <footer className="workflow-index-footer"><span role="status">正在读取工作流…</span></footer>
        : empty ? <Button onClick={() => navigate("/a/" + encodeURIComponent(agent))}>去对话</Button>
        : <>
          {!!rows.length && <Tabs.Root value={kind} onValueChange={value => navigate(path(value as Kind, cursor))}>
            <TabList label="工作流类型" items={filters.map(filter => ({
              ...filter, count: rows.filter(row => matches(row, filter.value)).length,
            }))} />
            {filters.map(filter => <Tabs.Content key={filter.value} value={filter.value}>
              {filter.value === kind && visibleRows.sort((a, b) => priority(a) - priority(b)).map(row => {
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
                  attention={view.status.attention} time={time} selected={id === ref} href={href} onOpen={() => navigate(href)} />;
              })}
              {filter.value === kind && !loadingMore && !visibleRows.length && <p>本页没有此类工作流。</p>}
            </Tabs.Content>)}
          </Tabs.Root>}
          <footer className="workflow-index-footer">
            {error ? <span role="alert">工作流未能全部更新。 <Button variant="quiet" onClick={refresh}>重试</Button></span>
              : loadingMore ? <span role="status">正在读取后续工作流…</span>
              : data.incomplete ? <span>部分工作流暂时无法确认，未在此列出。 <Button variant="quiet" onClick={refresh}>重试</Button></span> : <span>要新建一个，{hint}</span>}
            {(partial || more) && <div className="access-pager">
              {partial && <span>类型筛选与计数仅含本页。</span>}
              {cursor && <Button onClick={() => navigate(path(kind, null))}>回到首页</Button>}
              {!loadingMore && data.nextCursor && <Button onClick={() => navigate(path(kind, data.nextCursor!))}>下一页</Button>}
            </div>}
          </footer>
        </>}
    </ListPage>
  );
}
