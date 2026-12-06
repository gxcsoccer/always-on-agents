import { useContext } from "react";
import { Tabs } from "radix-ui";
import type { Page, WorkSummary as DirectoryWork } from "../../../src/channel-directory-types";
import { DirectoryRetry, useDirectoryPage } from "./PlaceDirectory";
import { RunDetails } from "./RunDetails";
import { useWorkFeed } from "./WorkFeed";
import { runStatus, sameRun, type RunTarget } from "./run-status";
import { Action, Button, EmptyState, ListRow, TabList, type Attention } from "./ui";
import { attentionFor, dayOf, timeOf, WORK_PAGE_SIZE, type WorkSummary } from "./work";
import { WorkspaceChannels } from "./workspace";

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
  status: string;
  level?: Attention;
  updatedAt: number;
  href?: string;
};

function legacyMatches(work: WorkSummary, filter: Filter) {
  if (filter === "all") return true;
  if (filter === "issues") return ["fail", "unsure"].includes(attentionFor(work) ?? "");
  if (filter === "finished") return ["已完成", "已取消", "失败", "失去联系"].includes(work.state);
  return ["排队中", "正在启动", "等待启动回执", "进行中"].includes(work.state);
}

function listUrl(base: string, filter: Filter, page = 0, cursor?: string, run?: RunTarget) {
  const query = new URLSearchParams();
  if (filter !== "all") query.set("status", filter);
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
  viewer,
  params,
  page,
  legacy,
  navigate,
  expired,
}: {
  agent?: string;
  viewer?: string;
  params: URLSearchParams;
  page: number;
  legacy: ReturnType<typeof useWorkFeed<{ works: WorkSummary[] }>>;
  navigate: (url: string) => void;
  expired: () => void;
}) {
  const base = "/a/" + encodeURIComponent(agent ?? "") + "/works";
  const endpoint = "agents/" + encodeURIComponent(agent ?? "") + "/works?view=all";
  const filter = filters.find((tab) => tab.value === params.get("status"))?.value ?? "all";
  const cursor = params.get("cursor") || undefined;
  const first = useDirectoryPage<DirectoryPage>(viewer, agent ? endpoint : null, expired);
  // An unfiltered 404 is the pilot-off contract. Neither a refused filtered page nor
  // a timed-out permission check should silently switch the viewer's work list.
  const enabled = Array.isArray(first.data?.items) && !first.status;
  const fallback = first.status === 404 && !cursor;
  const issues = useDirectoryPage<DirectoryPage>(
    viewer,
    enabled ? endpoint + "&status=issues" : null,
    expired,
  );
  const query = new URLSearchParams();
  if (filter !== "all") query.set("status", filter);
  if (cursor) query.set("cursor", cursor);
  const otherPage = useDirectoryPage<DirectoryPage>(
    viewer,
    enabled && (cursor || (filter !== "all" && filter !== "issues")) ? endpoint + "&" + query : null,
    expired,
  );
  const read = !enabled
    ? first
    : cursor
      ? otherPage
      : filter === "all"
        ? first
        : filter === "issues"
          ? issues
          : otherPage;
  const channels = useContext(WorkspaceChannels);
  const rows = legacy.data?.works ?? [];
  const legacyFiltered = rows.filter((row) => legacyMatches(row, filter));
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
  const issueCount = fallback
    ? rows.filter((row) => legacyMatches(row, "issues")).length
    : pageCount(issues.data);
  const tabs = filters.map((tab) => ({ ...tab, count: tab.value === "issues" ? issueCount : undefined }));
  const headline =
    typeof issueCount === "number" && issueCount > 0
      ? issueCount + " 件事出了问题"
      : typeof issueCount === "string"
        ? "至少 " + issueCount.slice(0, -1) + " 件事出了问题"
        : issueCount === 0
          ? "当前没有需排查的工作"
          : "查看最近的工作";
  const items: ListItem[] = fallback
    ? legacyFiltered.slice(current * WORK_PAGE_SIZE, (current + 1) * WORK_PAGE_SIZE).map((work) => ({
        key: work.id,
        title: work.title,
        note: [work.place, work.author, work.worker].filter(Boolean).join(" · "),
        status: work.state,
        level: attentionFor(work),
        updatedAt: work.updatedAt,
        href: base + "/" + encodeURIComponent(work.id),
      }))
    : visible.map((work) => {
        const channelId = work.source.startsWith("feishu_") ? "feishu" : work.source;
        const source =
          channels.find((channel) => channel.id === channelId)?.display_name ??
          {
            github: "GitHub",
            webhook: "Webhook",
            timer: "定时任务",
            web: "网页",
            feishu_group: "群聊",
            feishu_dm: "私聊",
          }[work.source];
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
          status: status.label,
          level: status.level,
          updatedAt: work.updatedAt,
          href: personal
            ? base + "/" + encodeURIComponent(personal.id)
            : work.run
              ? listUrl(base, filter, 0, cursor, work.run)
              : undefined,
        };
      });
  if (fallback && !legacy.data)
    return {
      headline: null,
      content: (
        <div className="loading" role="status">
          {legacy.error || "正在读取工作…"} {legacy.error && <Action onClick={legacy.refresh}>重试</Action>}
        </div>
      ),
    };
  const loadingFilter = enabled && !read.data && !read.status;
  if (!fallback && !loadingFilter && (!read.data || !Array.isArray(read.data.items) || read.status)) {
    if (!read.status && !read.data)
      return {
        headline: null,
        content: (
          <div className="loading" role="status">
            正在读取工作…
          </div>
        ),
      };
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
  return {
    headline,
    summary:
      filter === "issues"
        ? fallback
          ? "这里显示失败、失去联系或等待启动回执的工作。"
          : "这里显示失败、失去联系或等待启动回执的工作，以及执行出错、发送失败、没有完成、送达未确认或状态未知的运行。"
        : fallback
          ? "这里显示与你有关的工作。"
          : "这里显示你有权查看的会话和运行记录。",
    detail: selectedRun && agent && (
      <RunDetails
        agent={agent}
        target={selectedRun}
        works={[]}
        context={selected.title}
        close={() => navigate(listUrl(base, filter, 0, cursor))}
        onExpired={expired}
        now={Date.now()}
      />
    ),
    content: (
      <>
        {fallback && legacy.error && (
          <p className="notice" role="alert">
            {legacy.error} <Action onClick={legacy.refresh}>重试</Action>
          </p>
        )}
        <Tabs.Root value={filter} onValueChange={(value) => navigate(listUrl(base, value as Filter))}>
          <TabList label="工作筛选" items={tabs} />
          <Tabs.Content className="works-results" value={filter}>
            {loadingFilter && <p role="status">正在读取工作…</p>}
            {items.map((item) => (
              <ListRow
                key={item.key}
                title={item.title}
                note={item.note}
                status={item.status}
                attention={item.level}
                time={
                  <time
                    dateTime={new Date(item.updatedAt).toISOString()}
                    title={new Date(item.updatedAt).toLocaleString("zh-CN")}
                  >
                    {dayOf(item.updatedAt)} {timeOf(item.updatedAt)}
                  </time>
                }
                href={item.href}
                onOpen={item.href ? () => navigate(item.href!) : undefined}
              />
            ))}
            {!fallback && read.data?.incomplete && (
              <p role="status">
                部分记录暂时无法确认。 <DirectoryRetry read={read} />
              </p>
            )}
            {!loadingFilter && !items.length && !(enabled && read.data?.incomplete) && (
              <EmptyState
                title={filter === "all" ? "还没有工作" : "当前筛选下没有工作"}
                reason={filter === "all" ? "在对话里，把第一件事交给它。" : "可以查看其他状态的工作。"}
                action={
                  <Button
                    onClick={() =>
                      navigate(filter === "all" ? "/a/" + encodeURIComponent(agent ?? "") : base)
                    }
                  >
                    {filter === "all" ? "去对话" : "查看全部工作"}
                  </Button>
                }
              />
            )}
            {fallback && pages > 1 && (
              <nav className="list-pager" aria-label="工作分页">
                <Button disabled={!current} onClick={() => navigate(listUrl(base, filter, current - 1))}>
                  上一页
                </Button>
                <span>
                  {current + 1} / {pages}
                </span>
                <Button
                  disabled={current + 1 >= pages}
                  onClick={() => navigate(listUrl(base, filter, current + 1))}
                >
                  下一页
                </Button>
              </nav>
            )}
            {enabled && (cursor || read.data?.nextCursor) && (
              <nav className="list-pager" aria-label="工作分页">
                {cursor && <Button onClick={() => navigate(listUrl(base, filter))}>返回第一页</Button>}
                {read.data?.nextCursor && (
                  <Button onClick={() => navigate(listUrl(base, filter, 0, read.data?.nextCursor))}>
                    下一页
                  </Button>
                )}
              </nav>
            )}
            {filter === "issues" && items.length > 0 && (
              <p className="template-accountability">
                找不到某个人说的那条？这里只能说明当前条件下没有找到记录。
              </p>
            )}
          </Tabs.Content>
        </Tabs.Root>
      </>
    ),
  };
}
