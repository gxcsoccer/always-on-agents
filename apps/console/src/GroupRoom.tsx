import { zhText } from "./zh-text";
import { Fragment, useContext, useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import type { BindingsPage, Place, Page } from "../../../src/channel-directory-types";
import type { WorkflowItem } from "../../../src/workflow-types";
import avatar from "../../../brand/avatars-blob/png/manbo.png";
import { MissingPage } from "./MissingPage";
import { WorkspaceChannels } from "./workspace";
import { WorkspaceToolbar } from "./components/WorkspaceToolbar";
import { useDirectoryPage, DirectoryRetry, PlaceReadState, placeReadDeadline } from "./PlaceDirectory";
import { dayOf, timeOf } from "./work";
import { Prose } from "./Prose";
import { RunDetails } from "./RunDetails";
import {
  dateTime,
  elapsed,
  runStatus,
  sameRun,
  type RunTarget,
  type WebRunReference,
} from "./run-status";
import { workflowListStatus } from "./workflow-display";
import { Action, ListRow, Message } from "./ui";

// The view reads the representations served by the group-history and cross-place works endpoints.
type GroupMessage = { id: string; at: number; replyTo?: string } & (
  | { kind: "message"; author: "person"; senderName?: string; text: string | null }
  | {
      kind: "message";
      author: "agent";
      text: string | null;
      triggerLabel?: string;
      run?: WebRunReference | null;
    }
  | {
      kind: "delivery";
      author: "agent";
      state: "unconfirmed" | "failed";
      run?: WebRunReference | null;
    }
);
type GroupWork = {
  id: string;
  title: string;
  updatedAt: number;
  status: "open" | "waiting" | "finished";
  source: Place["channel"] | "timer";
  outcome: WebRunReference["outcome"] | null;
  run: RunTarget | null;
};

type Props = {
  fallback?: ReactNode;
  firstReadAt?: number;
  place: Place;
  agent: string;
  name: string;
  viewer: string;
  params: URLSearchParams;
  navigation: ReactNode;
  navigate: (url: string, replace?: boolean) => void;
  expired: () => void;
};

function groupRounds(messages: GroupMessage[]) {
  const rounds: { id: string; messages: GroupMessage[] }[] = [];
  const byMessage = new Map<string, (typeof rounds)[number]>();
  for (const message of messages) {
    const original = message.replyTo && byMessage.get(message.replyTo);
    const round = original || { id: message.id, messages: [] };
    if (!original) rounds.push(round);
    round.messages.push(message);
    byMessage.set(message.id, round);
  }
  return rounds;
}

type View = "messages" | "works" | "workflows";
type ReadProps = Pick<Props, "agent" | "viewer" | "params" | "expired">;
function useGroupReads(
  { agent, viewer, params, expired }: ReadProps,
  placeId: string | undefined,
  section: View,
  firstReadAt?: number,
) {
  const root = "agents/" + encodeURIComponent(agent);
  const base = "/a/" + encodeURIComponent(agent);
  const cursor = params.get("groupPage");
  function path(view: View, run?: RunTarget, page?: string | null, item?: string) {
    const next = new URLSearchParams({ place: placeId ?? "" });
    const directory = params.get("directoryPage");
    if (directory) next.set("directoryPage", directory);

    if (page) next.set("groupPage", page);
    if (run) {
      next.set("turn", run.turn_id);
      next.set("scope", run.scope);
    }
    return (
      base +
      (view === "messages" ? "" : "/" + view) +
      (item ? "/" + encodeURIComponent(item) : "") +
      "?" +
      next
    );
  }
  const older = (view: string) =>
    cursor && section === view ? "cursor=" + encodeURIComponent(cursor) : "";
  const filter = "place=" + encodeURIComponent(placeId ?? "");
  const history = useDirectoryPage<Page<GroupMessage>>(
    viewer,
    placeId
      ? root +
          "/places/" +
          encodeURIComponent(placeId) +
          "/messages" +
          (older("messages") ? "?" + older("messages") : "")
      : null,
    expired, { ...placeReadDeadline, firstReadAt },
  );
  // Links appear only after the corresponding scoped list has actually admitted the viewer.
  const list = (suffix: string, view: string) =>
    Array.isArray(history.data?.items) && !history.status
      ? root + suffix + (older(view) ? "&" + older(view) : "")
      : null;
  const workflows = useDirectoryPage<Page<WorkflowItem>>(
    viewer,
    section === "works" ? null : list("/workflows?" + filter, "workflows"),
    expired, placeReadDeadline,
  );
  const works = useDirectoryPage<Page<GroupWork>>(
    viewer,
    section === "workflows" ? null : list("/works?view=all&" + filter, "works"),
    expired, placeReadDeadline,
  );
  const read = section === "messages" ? history : section === "workflows" ? workflows : works;
  const lost =
    history.status === 404 || history.status === 403 || read.status === 404 || read.status === 403;
  const available = !lost && Array.isArray(history.data?.items) && !history.status;
  const unsupported = Boolean(
    (history.data && !Array.isArray(history.data.items)) ||
      (read.data && !Array.isArray(read.data.items)),
  );
  return {
    history,
    workflows,
    works,
    read,
    lost,
    available,
    unsupported,
    cursor,
    path,
  };
}

export function useGroupList(props: ReadProps, id: string | null, section: "works" | "workflows") {
  const bindings = useDirectoryPage<BindingsPage>(
    props.viewer,
    id
      ? "agents/" +
          encodeURIComponent(props.agent) +
          "/bindings?" +
          new URLSearchParams({ place: id })
      : null,
    props.expired, placeReadDeadline,
  );
  const place = bindings.data?.place;
  const reads = useGroupReads(
    props,
    place?.channel === "feishu_group" ? place.id : undefined,
    section,
  );
  const lost =
    !id ||
    bindings.status === 404 ||
    bindings.status === 403 ||
    (bindings.data && place?.channel !== "feishu_group") ||
    reads.lost ||
    reads.unsupported;
  const failure = bindings.status
    ? bindings
    : reads.history.status
      ? reads.history
      : reads.read.status
        ? reads.read
        : null;
  const ready = !lost && !failure && reads.available && Array.isArray(reads.read.data?.items);
  return { ...reads, place, ready, lost, failure };
}

export function GroupRoom(props: Props) {
  const { place, agent, name, navigation, navigate, expired, params } = props;
  const channel = useContext(WorkspaceChannels).find((item) => item.id === "feishu")?.display_name;
  const { history, works, workflows, lost, unsupported, available, cursor, path } = useGroupReads(
    props,
    place.id,
    "messages",
    props.firstReadAt,
  );
  const latest = useDirectoryPage<Page<GroupMessage>>(props.viewer,
    cursor && history.status === 404 ? "agents/"+encodeURIComponent(agent)+"/places/"+encodeURIComponent(place.id)+"/messages" : null, expired, placeReadDeadline);
  const requested = {
    turn_id: params.get("turn") ?? "",
    scope: params.get("scope") ?? "",
  };
  const rounds = available ? groupRounds(history.data!.items) : [];
  const source = rounds
    .flatMap((round) => round.messages)
    .find((row) => row.author === "agent" && sameRun(row.run, requested));
  const target = source?.author === "agent" ? source.run : null;
  const scroll = useRef<HTMLDivElement>(null);
  const last = useRef<{
    place: string;
    cursor: string | null;
    selected?: string;
    pinned: boolean;
  } | null>(null);
  useLayoutEffect(() => {
    const viewport = scroll.current;
    if (!viewport) {
      last.current = null;
      return;
    }
    const previous = last.current;
    const changed = previous?.place !== place.id || previous.cursor !== cursor;
    const selected = target ? JSON.stringify([target.scope, target.turn_id]) : undefined;
    if (selected && (changed || selected !== previous?.selected)) {
      viewport.querySelector('[data-selected="true"]')?.scrollIntoView({ block: "nearest" });
    } else if (changed || (!selected && !previous?.selected && previous?.pinned)) {
      viewport.scrollTop = cursor ? 0 : viewport.scrollHeight;
    }
    last.current = {
      place: place.id,
      cursor,
      selected,
      pinned: viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight < 8,
    };
  }, [place.id, target?.turn_id, target?.scope, history.data, cursor]);
  const selectedRound = () =>
    scroll.current?.querySelector<HTMLElement>(".chat-round[data-selected]") ?? null;
  const opener = useRef<HTMLElement | null>(null);
  const select = (run: RunTarget) => {
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    navigate(path("messages", run, cursor));
  };
  // An expired or unknown page cursor answers 404 like a lost group; once the latest page proves
  // the group is still readable, drop the cursor in place instead of stranding the reader.
  const stale = Boolean(cursor && history.status === 404 && Array.isArray(latest.data?.items));
  useEffect(() => {
    if (stale) navigate(path("messages"), true);
  }, [stale]);
  if (history.status === 404) {
    if (stale || (cursor && !latest.status && !latest.data)) return <PlaceReadState navigation={navigation} read={latest} />;
    if (cursor && latest.status && latest.status !== 404 && latest.status !== 403)
      return <PlaceReadState navigation={navigation} read={latest} message="暂时无法读取群内记录。" />;
    if ((!cursor || latest.status === 404) && props.fallback) return <>{props.fallback}</>;
  }
  if (lost || unsupported) return <MissingPage workspace={agent} navigation={navigation} />;
  if (!available) return <PlaceReadState navigation={navigation} read={history} message="暂时无法读取群内记录。" />;

  return (
    <>
      <WorkspaceToolbar
        navigation={navigation}
        title={place.name}
        context={[channel || "群聊", "只读"].join(" · ")}
        list
      />
      <div className="run-layout group-layout" data-open={target ? true : undefined}>
        <section className="aoa chat group-body">
          <div
            className="chat-scroll"
            ref={scroll}
            onScroll={(event) => {
              const el = event.currentTarget;
              if (last.current)
                last.current.pinned = el.scrollHeight - el.scrollTop - el.clientHeight < 8;
            }}
          >
            <div className="transcript group-column">
              {history.data?.nextCursor && (
                <Action
                  className="older"
                  onClick={() => navigate(path("messages", undefined, history.data?.nextCursor))}
                >
                  加载更早的消息
                </Action>
              )}
              {cursor && (
                <Action className="older" onClick={() => navigate(path("messages"))}>
                  回到最新消息
                </Action>
              )}
              {!cursor && !rounds.length && !history.data?.nextCursor && (
                <div>
                  <strong>这个群里还没有和 {name} 有关的对话</strong>
                  <p className="detail-note">有人在群里 @{name} 之后，对话会出现在这里。</p>
                </div>
              )}
              {rounds.map((round, index) => (
                <Fragment key={round.id}>
                  {(!index ||
                    dayOf(round.messages[0].at) !== dayOf(rounds[index - 1].messages[0].at)) && (
                    <time
                      className="chat-day"
                      dateTime={new Date(round.messages[0].at).toISOString()}
                    >
                      {dayOf(round.messages[0].at)}
                    </time>
                  )}
                  <div
                    className="chat-round"
                    data-selected={(source && round.messages.includes(source)) || undefined}
                  >
                    {round.messages.map((row) => {
                      const run = row.author === "agent" ? row.run : null;
                      return (
                        <Message
                          key={row.id}
                          name={row.author === "person" ? row.senderName || "群成员" : name}
                          triggerLabel={
                            row.kind === "message" && row.author === "agent" ? row.triggerLabel : undefined
                          }
                          avatar={row.author === "agent" ? avatar : undefined}
                          time={timeOf(row.at)}
                          speaker={row.author === "agent" ? "agent" : "member"}
                          status={
                            run
                              ? {
                                  ...runStatus(run.outcome),
                                  duration: elapsed(run, Date.now()),
                                  onDetails: () => select(run),
                                }
                              : undefined
                          }
                        >
                          {row.kind === "delivery" ? (
                            <p>{row.state === "failed" ? "发送失败" : "送达未确认"}</p>
                          ) : row.text === null ? (
                            <p>原文不可用</p>
                          ) : row.author === "agent" ? (
                            <Prose text={row.text} />
                          ) : (
                            <p className="preserve">{row.text}</p>
                          )}
                        </Message>
                      );
                    })}
                  </div>
                </Fragment>
              ))}
            </div>
          </div>
          <footer className="group-readonly">
            <span>{place.name} · 这里只读。要交办事情，请到{channel ? zhText(channel, "的这个群") : "这个群"}里 @{name}。</span>
            <nav className="aoa group-links" aria-label="群内记录">
              {Array.isArray(workflows.data?.items) && (
                <Action onClick={() => navigate(path("workflows"))}>工作流</Action>
              )}
              {Array.isArray(works.data?.items) && (
                <Action onClick={() => navigate(path("works"))}>工作</Action>
              )}
            </nav>
          </footer>
        </section>
        {target && (
          <RunDetails
            key={JSON.stringify([target.scope, target.turn_id])}
            agent={agent}
            target={target}
            returnTarget={() =>
              opener.current ??
              selectedRound()?.querySelector<HTMLElement>(".aoa-statusline button") ??
              null
            }
            escapeScope={selectedRound}
            works={[]}
            context={source ? zhText(name, "的回复 · ") + dateTime(source.at) : undefined}
            close={() => navigate(path("messages", undefined, cursor))}
            onExpired={expired}
            now={Date.now()}
          />
        )}
      </div>
    </>
  );
}

export function GroupListRows({
  list,
  section,
  navigate,
}: {
  list: ReturnType<typeof useGroupList>;
  section: "works" | "workflows";
  navigate: Props["navigate"];
}) {
  const { read, works, workflows, cursor, path } = list;
  if (!list.ready || !read.data) return null;
  return (
    <>
      {section === "workflows" &&
        workflows.data?.items.map((item) => (
          <ListRow
            key={item.id}
            title={item.name}
            note="工作流"
            status={workflowListStatus(item).text}
            time={item.lastTurn?.at != null ? dateTime(item.lastTurn.at) : undefined}
            href={path("workflows", undefined, cursor, item.id)}
            onOpen={() => navigate(path("workflows", undefined, cursor, item.id))}
          />
        ))}
      {section === "works" &&
        works.data?.items.map((item) => {
          const run = item.run;
          const status = item.outcome
            ? runStatus(item.outcome)
            : {
                label: {
                  open: "进行中",
                  waiting: "等待中",
                  finished: "已完成",
                }[item.status],
                level: undefined,
              };
          return (
            <ListRow
              key={item.id}
              title={item.title}
              note={item.source === "timer" ? "定时任务" : "群内工作"}
              status={status.label}
              attention={status.level}
              time={dateTime(item.updatedAt)}
              href={run ? path("works", run, cursor) : undefined}
              onOpen={run ? () => navigate(path("works", run, cursor)) : undefined}
            />
          );
        })}
      {Array.isArray(read.data.items) && !read.data.items.length && !read.data.incomplete && (
        <p className="detail-note">这里还没有可查看的{section === "works" ? "工作" : "工作流"}。</p>
      )}
      {read.data.incomplete && (
        <p>
          部分记录暂时无法确认。 <DirectoryRetry read={read} />
        </p>
      )}
      {read.data.nextCursor && (
        <Action onClick={() => navigate(path(section, undefined, read.data?.nextCursor))}>
          下一页
        </Action>
      )}
      {cursor && <Action onClick={() => navigate(path(section))}>返回第一页</Action>}
    </>
  );
}
