import { useContext, useEffect, useRef, useState } from "react";
import type { TimerDetail, TimerRepository } from "../../../src/workflow-types";
import { WorkspaceChannels } from "./workspace";
import { ApiError } from "./api";
import { placePath } from "./PlaceDirectory";
import { RunDetails } from "./RunDetails";
import { dateTime, sameRun, type RunTarget } from "./run-status";
import {
  day,
  runDate,
  runSentence,
  timerPlace,
  repositoryExplanation,
  timerExplanation,
  timerHeadline,
  timerSchedule,
} from "./timer-display";
import { Button, DetailPanel, Dialog, RecordRow, StatusWord, TextLink } from "./ui";
import { submitTimerRepositoryAction, timerRepositoryAction } from "./workflow-feed";

export type TimerFeedback = { role: "alert" | "status"; message: string };
type Props = {
  feedback?: TimerFeedback;
  inform: (feedback?: TimerFeedback) => void;
  agent: string;
  timer: TimerDetail;
  params: URLSearchParams;
  navigate: (path: string, replace?: boolean) => void;
  close: () => void;
  row: () => HTMLElement | null;
  onExpired: () => void;
  refresh: () => void;
  invalidate: () => void;
};

function RepositoryAction({
  repo,
  timer,
  agent,
  refresh,
  invalidate,
  onExpired,
  inform,
  place,
}: Pick<Props, "agent" | "timer" | "refresh" | "invalidate" | "onExpired" | "inform"> & {
  repo: TimerRepository;
  place?: string;
}) {
  const action = timerRepositoryAction(repo);
  const request = useRef<AbortController | null>(null);
  const [key] = useState(() => crypto.randomUUID());
  const [busy, setBusy] = useState(false);
  const [receipt, setReceipt] = useState("");
  const [error, setError] = useState("");
  const [retryAt, setRetryAt] = useState<number>();
  useEffect(() => () => request.current?.abort(), []);
  useEffect(() => {
    if (!retryAt) return;
    const timeout = setTimeout(() => setRetryAt(undefined), Math.max(0, retryAt - Date.now()));
    return () => clearTimeout(timeout);
  }, [retryAt]);
  if (!action) return null;
  const native = action.kind === "resume";
  const label = native
    ? "确认恢复读取"
    : repo.next === "reply_to_prompt"
      ? "重新发一条"
      : "发一条新的确认";
  async function submit() {
    if (!action || request.current || retryAt || receipt) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    inform();
    setError("");
    try {
      const result = await submitTimerRepositoryAction(
        agent,
        timer,
        repo.repo,
        action.kind,
        key,
        controller.signal,
      );
      if (!controller.signal.aborted) {
        const message =
          result === "resumed"
            ? "已恢复这个仓库的读取。"
            : "已请求发送新的确认。送达后，请在" + (place ?? "原会话") + "回复。";
        setReceipt(message);
        inform({ role: "status", message });
        refresh();
      }
    } catch (e) {
      if (controller.signal.aborted) return;
      if (e instanceof ApiError && e.status === 401) return onExpired();
      if (e instanceof ApiError && [403, 404, 409, 412, 503].includes(e.status)) {
        const message = e.status === 503
          ? "暂时无法确认仓库读取状态，请稍后重试。"
          : e.status === 409 || e.status === 412
            ? "仓库读取状态已变化，请查看最新状态后再决定。"
            : "当前无法执行这个仓库操作，请查看最新的可用操作。";
        inform({ role: "alert", message });
        return invalidate();
      }
      if (e instanceof ApiError && e.status === 429) {
        setRetryAt(e.retryAt);
        setError(
          e.retryAt ? "请在 " + dateTime(e.retryAt) + " 后重试。" : "请求过于频繁，请稍后重试。",
        );
      } else setError("操作结果未确认，可以重试。");
    } finally {
      if (!controller.signal.aborted) {
        request.current = null;
        setBusy(false);
      }
    }
  }
  const trigger = (
    <Button variant="primary" disabled={busy || !!receipt || !!retryAt}>
      {label}
    </Button>
  );
  return (
    <div className="detail-actions" style={{ marginTop: "var(--aoa-space-3)" }}>
      {native ? (
        <Dialog
          trigger={trigger}
          title={"恢复读取 " + repo.repo + "？"}
          description={
            "仓库编号 " +
            action.facts.repoId +
            "。使用" +
            (action.facts.basis === "public"
              ? "公开访问"
              : action.facts.basis === "chat_installation"
                ? "原会话关联的 GitHub 应用"
                : "个人 GitHub 授权" +
                  (action.facts.accountLogin ? "（" + action.facts.accountLogin + "）" : "")) +
            "读取这个仓库。"
          }
          confirm="确认恢复"
          onConfirm={submit}
        />
      ) : (
        <Button variant="primary" disabled={busy || !!receipt || !!retryAt} onClick={submit}>
          {label}
        </Button>
      )}
      {error && <p role="alert">{error}</p>}
    </div>
  );
}

export function TimerPanel(props: Props) {
  const { agent, timer, params, navigate, close, row } = props;
  const { read, recentRuns } = timer;
  const channels = useContext(WorkspaceChannels);
  const place = timerPlace(
    timer.place,
    channels.find((channel) => channel.id === "feishu")?.display_name,
  );
  const account = [
    timer.isSetter ? "你设定" : timer.setter?.name && timer.setter.name + "设定",
    read.repositories.length > 0 &&
      "读取范围：" + read.repositories.map((repo) => repo.repo).join("、"),
  ]
    .filter(Boolean)
    .join(" · ");
  const activeRead = timer.status === "active" && read.state !== "normal";
  const mayAct = read.repositories.filter((repo) => timerRepositoryAction(repo));
  const repoAction = (repo: TimerRepository) => (
    <RepositoryAction
      key={JSON.stringify([timer.etag, repo.repo])}
      {...props}
      repo={repo}
      place={place}
    />
  );
  const base = "/a/" + encodeURIComponent(agent);
  const path = base + "/workflows/" + encodeURIComponent(timer.detailRef);
  const source =
    timer.place &&
    (timer.place.channel === "web" ? base : placePath(base, undefined, timer.place.id));
  const turn = params.get("turn"),
    scope = params.get("scope");
  const requested = turn && scope ? { turn_id: turn, scope } : undefined;
  const merged = useRef<{ origin: RunTarget; next: RunTarget } | undefined>(undefined);
  const direct = recentRuns.find(entry => sameRun(entry.run, requested))?.run;
  const mergedFrom = sameRun(requested, merged.current?.next) ? merged.current?.origin : undefined;
  const origin = direct ?? recentRuns.find(entry => sameRun(entry.run, mergedFrom))?.run;
  const target = origin ? requested : undefined;
  const returnRun = useRef<RunTarget | undefined>(undefined);
  const runLink = () => {
    const record = recentRuns.findIndex((run) => sameRun(run.run, returnRun.current));
    return document.querySelector<HTMLElement>('[data-timer-run="' + record + '"] a');
  };
  useEffect(() => {
    if (!target && returnRun.current) {
      runLink()?.focus({ preventScroll: true });
      returnRun.current = undefined;
    }
  }, [turn, scope]);
  const runPath = (run?: RunTarget) => {
    const q = new URLSearchParams(params);
    if (run) {
      q.set("turn", run.turn_id);
      q.set("scope", run.scope);
    } else {
      q.delete("turn");
      q.delete("scope");
    }
    return path + (q.size ? "?" + q : "");
  };
  const invalidPath = (params.has("turn") || params.has("scope")) && !target ? runPath() : undefined;
  useEffect(() => {
    if (invalidPath) navigate(invalidPath, true);
  }, [invalidPath, navigate]);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!turn || !scope) return;
    const tick = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(tick);
  }, [turn, scope]);
  if (target && origin)
    return (
      <RunDetails
        key={JSON.stringify(target)}
        agent={agent}
        target={target}
        context={timer.name}
        works={[]}
        now={now}
        onExpired={props.onExpired}
        returnTarget={runLink}
        escapeScope={row}
        close={() => navigate(runPath(), true)}
        openMerged={(run) => {
          // RunDetails passes the merged target from the currently visible server response.
          merged.current = { origin, next: run };
          navigate(runPath(run), true);
        }}
      />
    );
  return (
    <DetailPanel
      focusTitle
      onClose={close}
      returnTarget={row}
      escapeScope={row}
      context={timer.name}
      headline={
        <span className="detail-actions" style={{ alignItems: "baseline" }}>
          <StatusWord
            level={activeRead ? (timer.attention === "viewer" ? "wait" : "unsure") : undefined}
          >
            {timerHeadline(timer)}
          </StatusWord>
          {activeRead && read.firstPausedAt !== null && (
            <small className="detail-context">{day(read.firstPausedAt)}起</small>
          )}
        </span>
      }
      summary={timerExplanation(timer, place)}
      actions={
        mayAct.length === 1 && (
          <>
            {read.repositories.length > 1 && <span className="detail-note">{mayAct[0].repo}</span>}
            {repoAction(mayAct[0])}
          </>
        )
      }
      footer={
        source && (
          <div className="access-pager">
            <TextLink standalone href={source} onClick={(event) => {
              if (event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
              event.preventDefault();
              navigate(source);
            }}>回到原会话</TextLink>
            {timer.status !== "stopped" && (
              <span className="detail-note">可在原会话中请求停止这个定时。</span>
            )}
          </div>
        )
      }
    >
      {props.feedback && <p role={props.feedback.role}>{props.feedback.message}</p>}
      <section style={{ marginTop: "var(--aoa-space-8)" }}>
        <div className="aoa-section">
          <h2>它读的仓库</h2>{" "}
          <small className="detail-note">
            {read.totalCount} 个
            {read.pausedCount > 0 &&
              read.pausedCount < read.totalCount &&
              " · " + read.pausedCount + " 个暂停"}
          </small>
        </div>
        {read.repositories.map((repo) => {
          const note = repositoryExplanation(repo, place);
          const state =
            repo.state === "normal"
              ? "正常"
              : repo.state === "pending_confirmation" ||
                  repo.next === "reply_to_prompt" ||
                  repo.next === "request_prompt"
                ? "待确认"
                : "已暂停";
          return (
            <div key={repo.repo} style={{ paddingBlock: "var(--aoa-space-2)" }}>
              <div className="aoa-panel__title" style={{ justifyContent: "space-between" }}>
                <code style={{ font: "var(--aoa-type-code)" }}>{repo.repo}</code>
                <strong style={{ font: "var(--aoa-type-body-strong)" }}>{state}</strong>
              </div>
              {note && <p className="aoa-panel__note">{note}</p>}
              {mayAct.length > 1 && repoAction(repo)}
            </div>
          );
        })}
        {!read.repositories.length && (
          <p>{read.incomplete ? "暂无可显示的仓库。" : "这个定时没有读取仓库。"}</p>
        )}
        {read.incomplete && <p>仅列出当前可确认的仓库。</p>}
      </section>
      <section style={{ marginTop: "var(--aoa-space-8)" }}>
        <div className="aoa-section">
          <h2>最近几次</h2>
        </div>
        {recentRuns.length ? (
          recentRuns.map((entry, i) => (
            <div
              key={JSON.stringify([entry.at, entry.run, i])}
              data-timer-run={i}
              style={{ borderBlockEnd: "1px solid var(--aoa-line)" }}
            >
              <RecordRow
                fitTime
                href={entry.run ? runPath(entry.run) : undefined}
                onOpen={
                  entry.run
                    ? () => {
                        returnRun.current = entry.run!;
                        navigate(runPath(entry.run!));
                      }
                    : undefined
                }
                time={<span style={{ whiteSpace: "nowrap" }}>{runDate(entry.at)}</span>}
              >
                {runSentence(entry.outcome)}
              </RecordRow>
            </div>
          ))
        ) : (
          <p>还没有运行记录。</p>
        )}
      </section>
      <div
        style={{
          marginTop: "var(--aoa-space-8)",
          borderBlockStart: "1px solid var(--aoa-line)",
          paddingTop: "var(--aoa-space-4)",
        }}
      >
        <p className="detail-note">{timerSchedule(timer, place)}</p>
        {account && <p>{account}</p>}
      </div>
    </DetailPanel>
  );
}
