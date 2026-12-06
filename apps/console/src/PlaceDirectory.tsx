import { useCallback, useEffect, useState, type ReactNode } from "react";
import type { BindingsPage, Place, PlacesPage } from "../../../src/channel-directory-types";
import { WorkspaceToolbar } from "./components/WorkspaceToolbar";
import { api, ApiError } from "./api";
import { state as workflowState } from "./workflow-display";
import { Button, Panel, PanelRow } from "./ui";

export const placeKinds: Record<Place["channel"], string> = {
  feishu_group: "飞书群",
  feishu_dm: "飞书私聊",
  github: "GitHub 仓库",
  webhook: "Webhook 来源",
  web: "网页私聊",
};
export function placePath(base: string, cursor?: string, place?: string) {
  const query = new URLSearchParams(place ? { place } : { places: "1" });
  if (cursor) query.set("directoryPage", cursor);
  return base + "?" + query;
}

// Only the last page returned for this viewer is displayed. A later, partial or failed
// proof must not leave previously visible groups and their names in the sidebar.
export function useDirectoryPage<T>(
  viewer: string | undefined,
  path: string | null,
  expired: () => void,
) {
  const key = JSON.stringify([viewer, path]);
  const [state, setState] = useState<{
    key: string;
    data?: T;
    status?: number;
    retryAt?: number;
  }>();
  const [revision, setRevision] = useState(0);
  const retry = useCallback(() => setRevision((v) => v + 1), []);
  useEffect(() => {
    if (!path || !viewer) {
      setState(undefined);
      return;
    }
    const controller = new AbortController();
    let reading = false;
    let retryAfter = 0;
    let hasRead = false;
    let hiddenAt: number | undefined;
    async function read() {
      if (
        document.hidden ||
        reading ||
        controller.signal.aborted ||
        !path ||
        Date.now() < retryAfter
      )
        return;
      reading = true;
      hasRead = true;
      try {
        const data = await api<T>(path, undefined, controller.signal);
        if (!controller.signal.aborted) setState({ key, data });
      } catch (error) {
        if (controller.signal.aborted) return;
        const status = error instanceof ApiError ? error.status : 503;
        retryAfter = status === 429 ? Date.now() + 10_000 : 0;
        setState({ key, status, retryAt: retryAfter || undefined });
        if (status === 401) expired();
      } finally {
        reading = false;
      }
    }
    function onVisibility() {
      if (document.hidden) {
        hiddenAt = Date.now();
        return;
      }
      if (!hasRead || (hiddenAt !== undefined && Date.now() - hiddenAt >= 5 * 60_000)) void read();
      hiddenAt = undefined;
    }
    void read();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      controller.abort();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [key, path, viewer, revision, expired]);
  return { ...(state?.key === key ? state : {}), retry };
}
export type DirectoryRead = ReturnType<typeof useDirectoryPage<PlacesPage>>;

function Retry({ retryAt, retry }: { retryAt?: number; retry: () => void }) {
  const [now, tick] = useState(Date.now);
  useEffect(() => {
    if (!retryAt) return;
    const timer = setTimeout(() => tick(Date.now()), Math.max(0, retryAt - Date.now()) + 1);
    return () => clearTimeout(timer);
  }, [retryAt]);
  return (
    <button type="button" onClick={retry} disabled={!!retryAt && now < retryAt}>
      重试
    </button>
  );
}
export function DirectoryScope({ read }: { read: DirectoryRead }) {
  const page = read.data;
  if (!page?.incomplete && !page?.notices?.includes("large_groups_omitted")) return null;
  return (
    <div className="directory-notice">
      {page?.notices?.includes("large_groups_omitted") && <p>部分大群暂不在这里显示</p>}
      {page?.incomplete && (
        <p>
          部分会话暂时无法确认。 <Retry retry={read.retry} />
        </p>
      )}
    </div>
  );
}
export function DirectoryNotice({
  read,
  cursor,
  first,
  next,
}: {
  read: DirectoryRead;
  cursor?: string;
  first: () => void;
  next: (cursor: string) => void;
}) {
  const page = read.data;
  if (!cursor && !page?.nextCursor && (!read.status || read.status === 404)) return null;
  return (
    <div className="directory-notice">
      {read.status && read.status !== 404 && (
        <p role="alert">
          暂时无法读取会话。 <Retry retry={read.retry} retryAt={read.retryAt} />
        </p>
      )}
      {cursor && read.status === 404 && <p>此页已不可用。</p>}
      <div>
        {cursor && (
          <button type="button" onClick={first}>
            返回会话首页
          </button>
        )}
        {page?.nextCursor && (
          <button type="button" onClick={() => next(page.nextCursor!)}>
            下一页会话 ›
          </button>
        )}
      </div>
    </div>
  );
}

export function PlaceView({
  agent,
  placeId,
  navigation,
  viewer,
  expired,
  unavailable,
}: {
  agent: string;
  placeId: string;
  navigation: ReactNode;
  viewer: string;
  expired: () => void;
  unavailable: () => void;
}) {
  const [cursor, setCursor] = useState("");
  const query = new URLSearchParams({ place: placeId });
  if (cursor) query.set("cursor", cursor);
  const read = useDirectoryPage<BindingsPage>(
    viewer,
    placeId ? "agents/" + agent + "/bindings?" + query : null,
    expired,
  );
  const data = read.data;
  const place = data?.place;
  return (
    <>
      <WorkspaceToolbar
        navigation={navigation}
        title={place?.name ?? "会话"}
        context={place ? placeKinds[place.channel] + " · 只读" : undefined}
      />
      <section className="aoa place-page">
        {!placeId || (read.status === 404 && !cursor) ? (
          <>
            <p role="status">此会话暂时不可用。</p>
            <Button onClick={unavailable}>返回会话目录</Button>
          </>
        ) : (
          <>
            <p className="place-history">这里暂未展示这个会话的历史消息。</p>
            <Panel title="此处的工作流">
              {read.status ? (
                <p role="alert">
                  {read.status === 404 ? (
                    "此页已不可用。"
                  ) : (
                    <>
                      暂时无法读取工作流。 <Retry retry={read.retry} retryAt={read.retryAt} />
                    </>
                  )}
                </p>
              ) : !data ? (
                <p role="status">正在读取工作流…</p>
              ) : (
                <>
                  {data.items.map((item) => (
                    <PanelRow
                      key={JSON.stringify([item.kind, item.id])}
                      title={item.name}
                      description={
                        (item.kind === "timer" ? "定时" : "事件触发") +
                        " · " +
                        workflowState({ status: item.standing })
                      }
                    />
                  ))}
                  {!data.items.length && !data.incomplete && !data.nextCursor && (
                    <p>{cursor ? "本页没有可见的工作流。" : "这里还没有可见的工作流。"}</p>
                  )}
                  {data.incomplete && (
                    <p>
                      部分工作流暂时无法确认。 <Retry retry={read.retry} />
                    </p>
                  )}
                </>
              )}
              {cursor && <button onClick={() => setCursor("")}>返回第一页</button>}
              {data?.nextCursor && (
                <button onClick={() => setCursor(data.nextCursor!)}>下一页工作流 ›</button>
              )}
            </Panel>
          </>
        )}
      </section>
    </>
  );
}
