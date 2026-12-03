import { useCallback, useEffect, useState } from "react";
import { api, ApiError } from "./api";
import { Composer } from "./components/Composer";
import { WorkPage } from "./WorkPage";
import type { WorkDetail } from "./work";

export function useWorkFeed<T>(path: string | null, onExpired: () => void) {
  const [state, setState] = useState<{ path: string; data?: T; error?: string }>();
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision((v) => v + 1), []);
  useEffect(() => {
    if (!path) {
      setState(undefined);
      return;
    }
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let reading = false;
    async function read() {
      if (!path || controller.signal.aborted || document.hidden || reading) return;
      clearTimeout(timer);
      reading = true;
      try {
        const data = await api<T>(path, undefined, controller.signal);
        if (!controller.signal.aborted) setState({ path, data });
      } catch (e) {
        if (controller.signal.aborted) return;
        if (e instanceof ApiError && e.status === 401) {
          onExpired();
          return;
        }
        const error = e instanceof Error ? e.message : "暂时无法连接，请重试。";
        const inaccessible = e instanceof ApiError && (e.status === 403 || e.status === 404);
        setState((old) => ({
          path,
          error,
          data: !inaccessible && old?.path === path ? old.data : undefined,
        }));
      } finally {
        reading = false;
        if (!controller.signal.aborted) timer = setTimeout(read, 5000);
      }
    }
    void read();
    document.addEventListener("visibilitychange", read);
    return () => {
      controller.abort();
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", read);
    };
  }, [path, onExpired, revision]);
  return {
    data: state?.path === path ? state?.data : undefined,
    error: state?.path === path ? state?.error : undefined,
    refresh,
  };
}

export function WorkView({
  agent,
  id,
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
  all: () => void;
  chat: () => void;
  onExpired: () => void;
}) {
  const url = "agents/" + encodeURIComponent(agent) + "/works/" + encodeURIComponent(id);
  const { data, error, refresh } = useWorkFeed<WorkDetail>(url, onExpired);
  if (!data)
    return (
      <div className="loading" role="status">
        {error || "正在读取工作…"} {error && <button onClick={refresh}>重试</button>}
      </div>
    );
  return (
    <>
      {error && (
        <p role="alert" className="notice">
          {error}
        </p>
      )}
      <WorkPage
        work={data}
        pane={pane}
        selectPane={selectPane}
        all={all}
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
  );
}
