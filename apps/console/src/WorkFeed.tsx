import { Action } from "./ui/controls";
import { MissingPage } from "./MissingPage";
import { useCallback, useEffect, useState } from "react";
import type { ReactNode } from "react";
import { WorkbenchIcon } from "./components/WorkbenchIcon";
import { WorkspaceToolbar } from "./components/WorkspaceToolbar";
import { WorkStatus } from "./components/WorkStatus";
import { api, ApiError } from "./api";
import { Composer } from "./ui";
import { WorkPage } from "./WorkPage";
import type { WorkDetail } from "./work";

export function useWorkFeed<T>(
  path: string | null,
  onExpired: () => void,
  load?: (path: string, data: undefined, signal: AbortSignal, publish: (data: T) => void) => Promise<T>,
  refreshIntervalMs: number | false = 5000,
  isTerminal?: (data: T) => boolean,
) {
  const [state, setState] = useState<{ path: string; data?: T; complete?: boolean; loadingMore?: boolean; error?: string; status?: number }>();
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision((v) => v + 1), []);
  const invalidate = useCallback(() => {
    setState(undefined);
    refresh();
  }, [refresh]);
  useEffect(() => {
    if (!path) {
      setState(undefined);
      return;
    }
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let reading = false;
    let nextFocusReadAt = 0;
    let finalReadsRemaining: number | undefined;
    async function read() {
      if (!path || controller.signal.aborted || document.hidden || reading || finalReadsRemaining === 0) return;
      clearTimeout(timer);
      reading = true;
      if (finalReadsRemaining !== undefined) finalReadsRemaining--;
      try {
        const data = load
          ? await load(path, undefined, controller.signal, partial => {
              // A routine poll keeps its complete page visible until the replacement is ready.
              if (!controller.signal.aborted) setState(old =>
                old?.path === path && old.complete ? old : { path, data: partial, loadingMore: true });
            })
          : await api<T>(path, undefined, controller.signal);
        if (!controller.signal.aborted) {
          // Delivery summaries and trace spans can arrive on separate writes after the task ends.
          if (isTerminal?.(data)) finalReadsRemaining ??= 2;
          else finalReadsRemaining = undefined;
          setState({ path, data, complete: true });
        }
      } catch (e) {
        if (controller.signal.aborted) return;
        if (e instanceof ApiError && e.status === 401) {
          setState(undefined);
          onExpired();
          return;
        }
        const error = e instanceof Error ? e.message : "请求失败，请重试。";
        const inaccessible = e instanceof ApiError && (e.status === 403 || e.status === 404);
        setState((old) => ({
          ...(!inaccessible && old?.path === path ? old : {}),
          path,
          loadingMore: false,
          error,
          status: e instanceof ApiError ? e.status : undefined,
        }));
      } finally {
        reading = false;
        if (refreshIntervalMs === false) finalReadsRemaining = 0;
        else if (!controller.signal.aborted && finalReadsRemaining !== 0) {
          nextFocusReadAt = Date.now() + refreshIntervalMs;
          timer = setTimeout(read, refreshIntervalMs);
        }
      }
    }
    function onVisibility() {
      if (Date.now() >= nextFocusReadAt) void read();
    }
    void read();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      controller.abort();
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [path, onExpired, revision, load, refreshIntervalMs, isTerminal]);
  return {
    data: state?.path === path ? state?.data : undefined,
    loadingMore: state?.path === path && state?.loadingMore === true,
    status: state?.path === path ? state?.status : undefined,
    error: state?.path === path ? state?.error : undefined,
    refresh,
    invalidate,
  };
}

export function isFinishedWork(work: Pick<WorkDetail, "state">) {
  return ["已完成", "失败", "已取消", "失去联系"].includes(work.state);
}

export function useWorkDetail(path: string, onExpired: () => void) {
  return useWorkFeed<WorkDetail>(path, onExpired, undefined, 5000, isFinishedWork);
}

export function WorkView({
  agent,
  id,
  navigation,
  all,
  chat,
  onExpired,
  pane,
  selectPane,
}: {
  pane: string;
  selectPane: (value: string) => void;
  agent: string;
  id: string;
  navigation: ReactNode;
  all: () => void;
  chat: () => void;
  onExpired: () => void;
}) {
  const url = "agents/" + encodeURIComponent(agent) + "/works/" + encodeURIComponent(id);
  const { data, error, status, refresh } = useWorkDetail(url, onExpired);
  return (
    <>
      <WorkspaceToolbar
        navigation={navigation}
        title={data?.title ?? "工作详情"}
        leading={
          <>
            <Action className="work-crumb" onClick={all} aria-label="全部工作">
              <WorkbenchIcon name="back" />
              <span>全部工作</span>
            </Action>
            <span className="crumb-separator" aria-hidden="true">
              /
            </span>
          </>
        }
        status={data && data.state !== "已完成" && <WorkStatus work={data} variant="badge" />}
        action={
          <Action className="to-chat" onClick={chat} aria-label="回到对话">
            <WorkbenchIcon name="chat" size={16} />
            <span>回到对话</span>
          </Action>
        }
      />
      {status === 404 ? (
        <MissingPage workspace={agent} work />
      ) : !data ? (
        <div className="loading" role="status">
          {error || "正在读取工作…"} {error && <Action onClick={refresh}>重试</Action>}
        </div>
      ) : (
        <>
          {error && (
            <p role="alert" className="notice">
              {error} <Action onClick={refresh}>重试</Action>
            </p>
          )}
          <WorkPage
            work={data}
            pane={pane}
            selectPane={selectPane}
            chat={chat}
            submit={async (question, option) => {
              try {
                await api(url + "/decision", { question, option });
              } finally {
                refresh();
              }
            }}
            composer={
              data.canAdd && (
                <Composer
                  name="这件工作"
                  small
                  send={async (text, id) => {
                    await api(url + "/notes", { id, text });
                    refresh();
                  }}
                />
              )
            }
          />
        </>
      )}
    </>
  );
}
