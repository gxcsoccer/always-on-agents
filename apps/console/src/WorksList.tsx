import { Tabs } from "radix-ui";
import { useEffect, useRef, useState } from "react";
import { issueRunOutcomes, type Page, type WorkSummary as DirectoryWork } from "../../../src/channel-directory-types";
import { DirectoryRetry, useDirectoryPage } from "./PlaceDirectory";
import { RunDetails } from "./RunDetails";
import { isFinishedWork, useWorkFeed } from "./WorkFeed";
import type { WorkCapability } from "./use-missing-work-capability";
import { runStatus, sameRun, type RunTarget } from "./run-status";
import { Action, Button, EmptyState, ListRow, Segment, TabList, type Attention } from "./ui";
import { attentionFor, timeOf, WORK_PAGE_SIZE, type WorkSummary } from "./work";
import type { Agent } from "./workspace";
import { zhText } from "./zh-text";
import { calendarDay } from "./workflow-date";

const filters = [
  { value: "all", label: "全部" },
  { value: "issues", label: "出问题的" },
  { value: "open", label: "在做" },
  { value: "finished", label: "做完" },
] as const;
type Filter = (typeof filters)[number]["value"];
type DirectoryPage = Page<DirectoryWork>;
type ListItem = {
  key: string;
  title: string;
  note: string;
  sourceKey?: string;
  sourceLabel?: string;
  status: string;
  level?: Attention;
  updatedAt: number;
  href?: string;
};
export type SidebarWork = {
  id: string;
  title: string;
  href: string;
  needsMe: boolean;
};

function legacyMatches(work: WorkSummary, filter: Filter) {
  if (filter === "all") return true;
  if (filter === "issues") return ["fail", "unsure"].includes(attentionFor(work) ?? "");
  if (filter === "finished") return isFinishedWork(work);
  return ["排队中", "正在启动", "等待启动回执", "进行中"].includes(work.state);
}

function listUrl(base: string, filter: Filter, page = 0, cursor?: string, run?: RunTarget, term?: string, source?: string) {
  const query = new URLSearchParams();
  if (term) query.set("q", term);
  if (filter !== "all") query.set("status", filter);
  if (source && source !== "all") query.set("source", source);
  if (page) query.set("page", String(page));
  if (cursor) query.set("cursor", cursor);
  if (run) {
    query.set("scope", run.scope);
    query.set("turn", run.turn_id);
  }
  return base + (query.size ? "?" + query : "");
}

function pageCount(page?: DirectoryPage, count = page?.items?.length) {
  if (!page || count === undefined) return undefined;
  return page.incomplete || page.nextCursor ? (count ? count + "+" : undefined) : count;
}

function visibleIssueCount(page: DirectoryPage, privateWorks: WorkSummary[]) {
  if (page.incomplete || page.nextCursor) return undefined;
  let count = 0;
  for (const row of page.items) {
    if (row.run?.turn_id === row.id && row.outcome) {
      if (issueRunOutcomes.has(row.outcome)) count++;
    } else {
      // A task's linked run can have a different outcome from the task itself.
      const task = row.place.channel === "web" && privateWorks.find(work => work.id === row.id);
      if (!task) return undefined;
      if (legacyMatches(task, "issues")) count++;
    }
  }
  return count;
}

function directoryStatus(work: DirectoryWork, onIssuesPage: boolean): { label: string; level?: Attention } {
  if (work.needsMe) return { label: "待你确认", level: "wait" as const };
  if (!work.outcome) {
    // A finished issue with no recorded outcome cannot be called a success.
    if (onIssuesPage) return { label: "需排查", level: "unsure" as const };
    return {
      label: { finished: "已结束", open: "进行中", waiting: "等待中" }[work.status],
    };
  }
  const status = runStatus(work.outcome);
  if (work.outcome === "incomplete" || work.outcome === "no_reply")
    return { ...status, level: "fail" as const };
  return {
    ...status,
    level: status.level === "wait" ? undefined : status.level,
  };
}

export function useWorkList({
  agent,
  channels,
  capability,
  workDirectory,
  viewer,
  params,
  page,
  legacy,
  navigate,
  expired,
}: {
  agent?: string;
  channels: Agent["chat_channels"];
  workDirectory: WorkCapability;
  capability: "pending" | "available" | "missing";
  viewer?: string;
  params: URLSearchParams;
  page: number;
  legacy: Pick<ReturnType<typeof useWorkFeed<{ works: WorkSummary[] }>>, "data" | "status" | "error" | "refresh">;
  navigate: (url: string) => void;
  expired: () => void;
}) {
  const base = "/a/" + encodeURIComponent(agent ?? "") + "/works";
  const endpoint = "agents/" + encodeURIComponent(agent ?? "") + "/works?view=all";
  const filter = filters.find((tab) => tab.value === params.get("status"))?.value ?? "all";
  const sourceParam = params.get("source") || "all";
  const searchText = params.get("q")?.trim() ?? "";
  const term = searchText.normalize("NFC").toLocaleLowerCase();
  const matchesTerm = (title: string, place: string) => (title + " " + place).normalize("NFC").toLocaleLowerCase().includes(term);
  const resultUrl = (category: Filter, page?: number, pageCursor?: string, run?: RunTarget, source = sourceParam) =>
    listUrl(base, category, page, pageCursor, run, searchText, source);
  const cursor = params.get("cursor") || undefined;
  const identity = JSON.stringify([viewer, agent]);
  const [verifiedDirectory, setVerifiedDirectory] = useState<string>();
  const [refusal, setRefusal] = useState<{ identity: string; path: string; until: number }>();
  const [lastCount, setLastCount] = useState<{ identity: string; at: number; value: number | string }>();
  const { missing, markMissing } = workDirectory;
  const knownMissing = missing && !cursor;
  const needsCapability = filter !== "all" && !cursor && verifiedDirectory !== identity;
  const probe = needsCapability && capability === "missing";
  const query = new URLSearchParams();
  if (filter !== "all" && !probe) query.set("status", filter);
  if (cursor) query.set("cursor", cursor);
  const path = agent && !(needsCapability && capability === "pending")
    ? endpoint + (query.size ? "&" + query : "") : null;
  const blocked = refusal?.identity === identity && (refusal.path === path || Date.now() < refusal.until);
  const request = useDirectoryPage<DirectoryPage>(viewer, blocked || knownMissing ? null : path, expired);
  const rootNotFound = path === endpoint && request.status === 404;
  useEffect(() => {
    if (rootNotFound) markMissing();
  }, [rootNotFound, markMissing]);
  useEffect(() => {
    if (path && request.status === 429 && request.retryAt !== undefined) {
      setRefusal({ identity, path, until: request.retryAt });
    } else if (!agent || request.data) setRefusal(undefined);
  }, [identity, agent, path, request.status, request.retryAt, request.data]);
  // A quota refusal applies to this viewer across tabs. Navigation must not
  // turn it into a burst of new requests or reveal an older work page.
  const read = blocked
    ? { ...request, data: undefined, status: 429, retryAt: refusal.until, retry: () => {
        if (Date.now() >= refusal.until) setRefusal(undefined);
      } }
    : request;
  const enabled = Array.isArray(read.data?.items) && !read.status;
  const fallback = knownMissing || rootNotFound;
  useEffect(() => {
    if (enabled) setVerifiedDirectory(identity);
    else if (!agent || read.status === 403 || read.status === 404) setVerifiedDirectory(undefined);
  }, [enabled, agent, identity, read.status]);
  const rows = legacy.data?.works ?? [];
  const legacyFiltered = rows.filter((row) => legacyMatches(row, filter) && matchesTerm(row.title, row.place));
  const pages = Math.ceil(legacyFiltered.length / WORK_PAGE_SIZE);
  const current = Math.min(page, Math.max(0, pages - 1));
  const visible = read.data?.items ?? [];
  const selected =
    enabled &&
    visible.find((row) =>
      sameRun(row.run, {
        scope: params.get("scope") ?? "",
        turn_id: params.get("turn") ?? "",
      }),
    );
  const selectedRun = selected && selected.run;
  const listRef = useRef<HTMLDivElement>(null);
  const selectedHref = selectedRun ? resultUrl(filter, 0, cursor, selectedRun) : undefined;
  const selectedRow = () =>
    Array.from(listRef.current?.querySelectorAll<HTMLAnchorElement>("a[href]") ?? [])
      .find((link) => link.getAttribute("href") === selectedHref) ?? null;
  const [now, tick] = useState(Date.now);
  const live = !!selectedRun && selected.endedAt === null;
  useEffect(() => {
    if (!live) return;
    tick(Date.now());
    const timer = setInterval(() => tick(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [live]);
  // Cache only a number from a verified first page. Rows and opaque cursors always
  // come from the current request. A filtered or partial list cannot prove a total.
  const measured = !cursor && enabled && !probe && read.data
    ? filter === "issues" ? pageCount(read.data)
      : filter === "all" ? visibleIssueCount(read.data, legacy.error ? [] : rows) : undefined
    : undefined;
  useEffect(() => {
    if (!agent || read.status) setLastCount(undefined);
    else if (measured !== undefined && read.verifiedAt !== undefined)
      setLastCount({ identity, at: read.verifiedAt, value: measured });
  }, [identity, agent, read.status, read.verifiedAt, measured]);
  useEffect(() => {
    if (!lastCount) return;
    const timeout = setTimeout(() => setLastCount(undefined), Math.max(0, lastCount.at + 60_000 - Date.now()));
    return () => clearTimeout(timeout);
  }, [lastCount]);
  const cachedCount = lastCount?.identity === identity && !read.status &&
    Date.now() < lastCount.at + 60_000 ? lastCount.value : undefined;
  const issueCount = fallback ? rows.filter(row => legacyMatches(row, "issues")).length : measured ?? cachedCount;
  const tabs = filters.map((tab) => ({ ...tab, count: tab.value === "issues" ? issueCount : undefined }));
  const checkingPrivate = !fallback && !legacy.data && legacy.status !== 403 && legacy.status !== 404 && visible.some(work => work.place.channel === "web");
  const unfilteredItems: ListItem[] = fallback
    ? legacyFiltered.slice(current * WORK_PAGE_SIZE, (current + 1) * WORK_PAGE_SIZE).map((work) => ({
        key: work.id,
        title: work.title,
        note: [work.place, work.author, work.worker].filter(Boolean).join(" · "),
        status: work.state,
        level: attentionFor(work),
        updatedAt: work.updatedAt,
        href: base + "/" + encodeURIComponent(work.id),
      }))
    : visible.filter(work => matchesTerm(work.title, work.place.name) && !(checkingPrivate && work.place.channel === "web")).map((work) => {
        const rawSource = work.source ?? work.place.channel;
        const channelId = rawSource.startsWith("feishu_") ? "feishu" : rawSource;
        const source =
          channels.find((channel) => channel.id === channelId)?.display_name ??
          {
            github: "GitHub",
            webhook: "Webhook",
            timer: "定时任务",
            web: "网页",
            feishu_group: "群聊",
            feishu_dm: "私聊",
          }[rawSource];
        const personal = work.place.channel === "web" && rows.find((row) => row.id === work.id);
        const note = [source, work.place.name, personal && personal.author]
          .filter((part, index, parts) => part && parts.indexOf(part) === index)
          .join(" · ");
        const status = personal
          ? { label: personal.state, level: attentionFor(personal) }
          : directoryStatus(work, filter === "issues");
        return {
          key: JSON.stringify([work.place.id, work.id]),
          title: work.title,
          note,
          sourceKey: channelId,
          sourceLabel: source ?? channelId,
          status: status.label,
          level: status.level,
          updatedAt: work.updatedAt,
          href: personal
            ? base + "/" + encodeURIComponent(personal.id)
            : work.run
              ? resultUrl(filter, 0, cursor, work.run)
              : undefined,
        };
      });
  const loadingFilter = !fallback && ((!read.data && !read.status) || (probe && enabled));
  const sourceMap = new Map<string, string>();
  for (const item of unfilteredItems) {
    if (item.sourceKey && item.sourceLabel && !sourceMap.has(item.sourceKey)) {
      sourceMap.set(item.sourceKey, item.sourceLabel);
    }
  }
  const sourceOptions = Array.from(sourceMap, ([value, label]) => ({ value, label }));
  const sourceFilter = sourceParam !== "all" && (sourceMap.has(sourceParam) || !loadingFilter) ? sourceParam : "all";
  const items = sourceFilter === "all"
    ? unfilteredItems
    : unfilteredItems.filter((item) => item.sourceKey === sourceFilter);
  const selectedSourceLabel = sourceFilter !== "all" ? sourceMap.get(sourceFilter) : undefined;
  const issuesHeadline =
    sourceFilter !== "all"
      ? (selectedSourceLabel ? zhText(selectedSourceLabel, "里") : "") + "需要排查的工作"
      : typeof issueCount === "number" && issueCount > 0
        ? issueCount + " 件事出了问题"
        : typeof issueCount === "string"
          ? "至少 " + issueCount.slice(0, -1) + " 件事出了问题"
          : issueCount === 0
            ? "当前没有需排查的工作"
            : "需要排查的工作";
  const hasVisibleWork = fallback ? rows.length > 0 : visible.length > 0;
  // Lead the default tab with a verified conclusion only when unfiltered; never apply global counts to a narrowed slice.
  const allHeadline =
    sourceFilter !== "all"
      ? selectedSourceLabel
        ? zhText(selectedSourceLabel, "的工作")
        : "查看最近的工作"
      : typeof issueCount === "number" && issueCount > 0
        ? issueCount + " 件事出了问题"
        : typeof issueCount === "string"
          ? "至少 " + issueCount.slice(0, -1) + " 件事出了问题"
          : issueCount === 0 && !cursor && hasVisibleWork
            ? "当前没有需排查的工作"
            : "查看最近的工作";
  const headline = { all: allHeadline, issues: issuesHeadline, open: "正在进行的工作", finished: "已经结束的工作" }[filter];
  if (fallback && !legacy.data)
    return {
      headline: null,
      content: (
        <div className="loading" role="status">
          {legacy.error || "正在读取工作…"} {legacy.error && <Action onClick={legacy.refresh}>重试</Action>}
        </div>
      ),
    };
  const limited = read.status === 429;
  if (!fallback && !loadingFilter && !limited && (!read.data || !Array.isArray(read.data.items) || read.status)) {
    return {
      headline: null,
      content: (
        <div className="place-page">
          <p role="alert">暂时无法读取工作列表。</p>
          <DirectoryRetry read={read} />
          {(cursor || filter !== "all") && <Button onClick={() => navigate(base)}>返回全部工作</Button>}
        </div>
      ),
    };
  }
  const sidebarWorks: SidebarWork[] | undefined =
    !fallback && enabled && !loadingFilter && filter === "all" && !cursor && !term
      ? visible
          .filter((work) => !(checkingPrivate && work.place.channel === "web"))
          .map((work) => {
            const personal = work.place.channel === "web" && rows.find((row) => row.id === work.id);
            const href = personal
              ? base + "/" + encodeURIComponent(personal.id)
              : work.run
                ? listUrl(base, "all", 0, undefined, work.run)
                : base;
            return {
              id: JSON.stringify([work.place.id, work.id]),
              title: work.title,
              href,
              needsMe: personal ? personal.needsMe : Boolean(work.needsMe),
            };
          })
          .sort((a, b) => Number(b.needsMe) - Number(a.needsMe))
          .slice(0, 3)
      : undefined;
  return {
    sidebarWorks,
    headline: !enabled && !fallback ? null : term ? "查找工作 · " + searchText : headline,
    summary: "这里显示你有权查看的会话和运行记录。",
    detail: selectedRun && agent && (
      <RunDetails
        key={JSON.stringify([selectedRun.scope, selectedRun.turn_id])}
        agent={agent}
        returnTarget={selectedRow}
        escapeScope={selectedRow}
        target={selectedRun}
        works={[]}
        context={selected.title}
        close={() => navigate(resultUrl(filter, 0, cursor))}
        onExpired={expired}
        now={live ? now : Date.now()}
      />
    ),
    content: (
      <>
        {fallback && legacy.error && (
          <p className="notice" role="alert">
            {legacy.error} <Action onClick={legacy.refresh}>重试</Action>
          </p>
        )}
        <Tabs.Root value={filter} onValueChange={(value) => navigate(resultUrl(value as Filter, 0, undefined, undefined, "all"))}>
          <TabList label="工作筛选" items={tabs} />
          {!fallback && !loadingFilter && (sourceOptions.length > 1 || sourceFilter !== "all") && (
            <div className="aoa-filters" style={{ marginBlock: "var(--aoa-space-3) var(--aoa-space-1)" }}>
              <Segment
                label="按来源筛选"
                value={sourceFilter}
                options={[{ value: "all", label: "全部来源" }, ...sourceOptions]}
                onChange={(value) => navigate(resultUrl(filter, 0, cursor, undefined, value))}
              />
            </div>
          )}
          <Tabs.Content ref={listRef} className={selectedRun ? "works-results work-list-rows work-list-rows-open" : "works-results work-list-rows"} value={filter}>
            {(loadingFilter || (checkingPrivate && !legacy.error)) && <p role="status">正在读取工作…</p>}
            {checkingPrivate && legacy.error && <p role="alert">暂时无法读取网页交办的工作。 <Action onClick={legacy.refresh}>重试</Action></p>}
            {limited && <p role="alert">现在查不了，请稍后再试。 <DirectoryRetry read={read} /></p>}
            {!loadingFilter && items.map((item) => {
              const timestamp = calendarDay(item.updatedAt) + " " + timeOf(item.updatedAt);
              return (
                <ListRow
                  key={item.key}
                  title={item.title}
                  note={item.note}
                  status={item.level ? item.status : undefined}
                  attention={item.level}
                  time={<time dateTime={new Date(item.updatedAt).toISOString()} title={timestamp}>{timestamp}</time>}
                  selected={!!selectedHref && selectedHref === item.href}
                  href={item.href}
                  onOpen={item.href ? () => navigate(item.href!) : undefined}
                />
              );
            })}
            {!fallback && read.data?.incomplete && (
              <p role="status">
                部分记录暂时无法确认。 <DirectoryRetry read={read} />
              </p>
            )}
            {!limited && !loadingFilter && !checkingPrivate && !items.length && !(enabled && read.data?.incomplete) && (term ? <p>这一页没有匹配的工作。</p> : (
              <EmptyState
                title={filter === "all" && sourceFilter === "all" ? "还没有工作" : "当前筛选下没有工作"}
                reason={
                  filter === "all" && sourceFilter === "all"
                    ? "在对话里，把第一件事交给它。"
                    : sourceFilter !== "all"
                      ? unfilteredItems.length > 0
                        ? "本页其他来源仍有记录，或可切换状态查看。"
                        : "可以查看其他来源或状态的工作。"
                      : "可以查看其他状态的工作。"
                }
                action={
                  <Button
                    onClick={() =>
                      navigate(
                        sourceFilter !== "all"
                          ? resultUrl(filter, 0, cursor, undefined, "all")
                          : filter === "all"
                            ? "/a/" + encodeURIComponent(agent ?? "")
                            : base,
                      )
                    }
                  >
                    {sourceFilter !== "all" ? "查看全部来源" : filter === "all" ? "去对话" : "查看全部工作"}
                  </Button>
                }
              />
            ))}
            {fallback && pages > 1 && (
              <nav className="list-pager" aria-label="工作分页">
                <Button disabled={!current} onClick={() => navigate(resultUrl(filter, current - 1))}>
                  上一页
                </Button>
                <span>
                  {current + 1} / {pages}
                </span>
                <Button
                  disabled={current + 1 >= pages}
                  onClick={() => navigate(resultUrl(filter, current + 1))}
                >
                  下一页
                </Button>
              </nav>
            )}
            {enabled && (cursor || read.data?.nextCursor) && (
              <nav className="list-pager" aria-label="工作分页">
                {cursor && <Button onClick={() => navigate(resultUrl(filter))}>返回第一页</Button>}
                {read.data?.nextCursor && (
                  <Button onClick={() => navigate(resultUrl(filter, 0, read.data?.nextCursor))}>
                    下一页
                  </Button>
                )}
              </nav>
            )}
            {filter === "issues" && items.length > 0 && (
              <footer className="template-list-footer">
                找不到某个人说的那条？这里只能说明当前条件下没有找到记录。
              </footer>
            )}
          </Tabs.Content>
        </Tabs.Root>
      </>
    ),
  };
}
