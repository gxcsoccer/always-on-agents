import { Action, TextLink } from "./ui/controls";
import { useEffect, useRef, useState } from "react";
import type { WorkflowDetailResponse, WorkflowItem } from "../../../src/workflow-types";
import { api, ApiError } from "./api";
import { useWorkFeed } from "./WorkFeed";
import { RunDetails } from "./RunDetails";
import { dateTime, runStatus, sameRun, type RunTarget } from "./run-status";
import { Button, Dialog, Disclosure, Facts, PageHeader, Panel, StatusWord } from "./ui";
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
type Props = {
  agent: string;
  id?: string;
  params: URLSearchParams;
  navigate: (path: string, replace?: boolean) => void;
  onExpired: () => void;
  works: WorkSummary[];
};
export function Workflows(props: Props) {
  return props.id ? (
    <WorkflowView key={props.id} {...props} id={props.id} />
  ) : (
    <WorkflowIndex {...props} />
  );
}
function WorkflowIndex({ agent, params, navigate, onExpired }: Props) {
  const cursor = params.get("cursor"),
    base = "/a/" + agent + "/workflows";
  const path =
    "agents/" + agent + "/workflows" + (cursor ? "?" + new URLSearchParams({ cursor }) : "");
  const feed = useWorkFeed<{ items: WorkflowItem[]; nextCursor?: string; incomplete?: true }>(path, onExpired);
  return (
    <section className="aoa work-list workflow-page">
      <PageHeader title={workflowPageTitle} />
      {feed.error ? (
        <p role="alert">
          暂时无法查看工作流。 <Button onClick={feed.refresh}>再查一次</Button>
        </p>
      ) : !feed.data ? (
        <p role="status">正在读取工作流…</p>
      ) : (
        <>
          {!feed.data.items.length ? (
            !feed.data.incomplete && <p>这里还没有你可以查看的工作流。</p>
          ) : (
            <div className="workflow-table">
              <div className="workflow-cols" aria-hidden="true">
                <span>名称</span>
                <span>状态</span>
                <span>今日用量</span>
                <span>最近运行</span>
              </div>
              {feed.data.items.map((item) => {
                const today = usage(item);
                const last = item.lastTurn && runStatus(item.lastTurn.outcome);
                // Mark the one field that best explains why this row needs attention.
                const paused = item.status === "paused" && !last?.level;
                const limited = today.atLimit && !paused && !last?.level;
                return (
                  <TextLink
                    className="workflow-row"
                    key={item.id}
                    href={
                      base + "/" + item.id + (cursor ? "?" + new URLSearchParams({ cursor }) : "")
                    }
                    onClick={(e) => {
                      if (!e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) {
                        e.preventDefault();
                        navigate(e.currentTarget.pathname + e.currentTarget.search);
                      }
                    }}
                  >
                    <span>
                      <b>{item.name}</b>
                      <small title={trigger(item, true)}>{trigger(item, true)}</small>
                      {pauseNotice(item) && <small title={pauseNotice(item)}>{pauseNotice(item)}</small>}
                    </span>
                    <span>
                      <b><StatusWord level={paused ? "unsure" : undefined}>{state(item)}</StatusWord></b>
                      {why(item) && <small title={why(item)}>{why(item)}</small>}
                    </span>
                    <span>
                      <b><StatusWord level={limited ? "unsure" : undefined}>{today.label}</StatusWord></b>
                      <small title={today.detail}>{today.detail}</small>
                    </span>
                    <span>
                      <span className="workflow-mobile-label">最近运行</span>
                      <b><StatusWord level={last?.level}>{last?.label ?? "还没有运行"}</StatusWord></b>
                      {item.lastTurn?.at != null && <small title={dateTime(item.lastTurn.at)}>{dateTime(item.lastTurn.at)}</small>}
                    </span>
                  </TextLink>
                );
              })}
            </div>
          )}
          {feed.data.incomplete && (
            <p className="workflow-note">部分会话暂时无法确认，未在此列出。</p>
          )}
          <div className="access-pager">
            {cursor && <Button onClick={() => navigate(base)}>回到首页</Button>}
            {feed.data.nextCursor && (
              <Button
                onClick={() =>
                  navigate(base + "?" + new URLSearchParams({ cursor: feed.data!.nextCursor! }))
                }
              >
                下一页
              </Button>
            )}
          </div>
        </>
      )}
    </section>
  );
}

function WorkflowView({ agent, id, params, navigate, onExpired, works }: Props & { id: string }) {
  const path = "agents/" + agent + "/workflows/" + id,
    base = "/a/" + agent + "/workflows";
  const { data: detail, error, refresh, invalidate } = useWorkFeed<WorkflowDetailResponse>(path, onExpired);
  const item = detail && !error && !("view" in detail) ? detail : undefined;
  const [busy, setBusy] = useState(false),
    [notice, setNotice] = useState("");
  const attempt = useRef<{ version: string; key: string } | null>(null);
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);
  const run =
    item && params.get("turn") && params.get("scope")
      ? { turn_id: params.get("turn")!, scope: params.get("scope")! }
      : undefined;
  const baseline = params.get("cursor")
    ? new URLSearchParams({ cursor: params.get("cursor")! })
    : new URLSearchParams();
  const baseQuery = baseline.size ? "?" + baseline : "";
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
  function openRun(ref: RunTarget, replace = false) {
    baseline.set("turn", ref.turn_id);
    baseline.set("scope", ref.scope);
    navigate(base + "/" + id + "?" + baseline, replace);
  }
  async function stop() {
    if (error || !detail?.can.stop || !attempt.current || controller.current) return;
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
  const stopControl = detail?.can.stop && !error && (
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
  const turns = item?.recentTurns ?? [];
  const linked = new Set(turns.filter((t) => sameRun(t.run, run)).map((t) => t.workId));
  return (
    <div className="run-layout" data-open={!!run || undefined}>
      <section className="aoa work-list workflow-page">
        <Action className="access-back" onClick={() => navigate(base + baseQuery)}>
          ← {workflowPageTitle}
        </Action>
        {notice && <p role="status">{notice}</p>}
        {error ? (
          <p role="alert">
            暂时无法查看这个工作流。 <Button onClick={refresh}>再查一次</Button>
          </p>
        ) : detail && "view" in detail ? (
          <div className="workflow-heading">
            <div>
              <PageHeader title="私聊里的工作流" description={"状态 · " + state(detail)} />
              <p className="workflow-note">这条工作流设在私聊里，这里只显示状态。</p>
            </div>
            {stopControl}
          </div>
        ) : !item ? (
          <p role="status">正在读取详情…</p>
        ) : (
          <>
            <div className="workflow-heading">
              <div>
                <PageHeader
                  title={item.name}
                  description={[state(item), why(item)].filter(Boolean).join(" · ")}
                />
                {pauseNotice(item) && <small>{pauseNotice(item)}</small>}
              </div>
              {stopControl}
            </div>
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
      </section>
      {run && item && (
        <RunDetails
          key={JSON.stringify(run)}
          agent={agent}
          target={run}
          returnTarget={() => triggerRef.current}
          escapeScope={() => triggerRef.current}
          works={works.filter((w) => linked.has(w.id))}
          openMerged={(r) => openRun(r, true)}
          close={() => navigate(base + "/" + id + baseQuery, true)}
          context={item.name}
          openRepository={(repository) =>
            navigate(
              "/a/" +
                agent +
                "/settings/github?" +
                new URLSearchParams({
                  repository,
                  workflow: id,
                  turn: run.turn_id,
                  scope: run.scope,
                  ...(params.has("cursor") ? { cursor: params.get("cursor")! } : {}),
                }),
            )
          }
          onRead={ignoreRead}
          onExpired={onExpired}
          now={now}
        />
      )}
    </div>
  );
}
const ignoreRead = () => {};
