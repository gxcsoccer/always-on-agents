import { MissingPage } from "./MissingPage";
import { Action } from "./ui/controls";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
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
export function placePath(base: string, cursor?: string, place?: string, channel?: string | null) {
  const query = new URLSearchParams(place ? { place } : { places: "1" });
  if (channel) query.set("channel", channel);
  if (cursor) query.set("directoryPage", cursor);
  return base + "?" + query;
}

export function directoryRetryAt(error: ApiError, now: number): number {
  const raw = error.retryAfterHeader?.trim() ?? "";
  let delay = 10_000;
  if (error.retryAt !== undefined) delay = error.retryAt - now;
  else if (/^\d+$/.test(raw)) delay = Number(raw) * 1000;
  else if (raw) {
    const date = new Date(raw);
    if (Number.isFinite(date.getTime()) && date.toUTCString() === raw) delay = date.getTime() - now;
  }
  return now + Math.min(60_000, Math.max(0, delay));
}

const quotaDisplayMs = 5 * 60_000;
type DirectoryState<T> = {
  key: string;
  data?: T;
  verifiedAt?: number;
  status?: number;
  viewerQuota?: boolean;
  retryAt?: number;
  retrying?: boolean;
};

// The component may briefly keep this page after a refusal at admission. The deadline
// belongs to the successful read, including when a retry returns another quota refusal.
export function directoryQuotaSnapshot<T>(
  previous: DirectoryState<T> | undefined,
  key: string,
  path: string,
  now: number,
): Pick<DirectoryState<T>, "data" | "verifiedAt"> {
  if (previous?.key !== key || previous.verifiedAt === undefined ||
      now >= previous.verifiedAt + quotaDisplayMs || !path.split("?")[0].endsWith("/places")) return {};
  return { data: previous.data, verifiedAt: previous.verifiedAt };
}
export function useDirectoryPage<T>(
  viewer: string | undefined,
  path: string | null,
  expired: () => void,
  { active = true, minInterval = 0 }: { active?: boolean; minInterval?: number } = {},
) {
  const lastRead = useRef<{ key: string; revision: number; at: number }>(undefined);
  const key = JSON.stringify([viewer, path]);
  const [state, setState] = useState<DirectoryState<T>>();
  const retainedUntil = state?.key === key && state.viewerQuota && state.verifiedAt !== undefined
    ? state.verifiedAt + quotaDisplayMs : undefined;
  useEffect(() => {
    if (retainedUntil === undefined) return;
    const deadline = retainedUntil;
    function expire() {
      if (Date.now() < deadline) return;
      setState((previous) => previous?.key === key && previous.viewerQuota &&
        previous.verifiedAt !== undefined && previous.verifiedAt + quotaDisplayMs === retainedUntil
        ? { ...previous, data: undefined, verifiedAt: undefined }
        : previous);
    }
    const timer = setTimeout(expire, Math.max(0, retainedUntil - Date.now()));
    document.addEventListener("visibilitychange", expire);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", expire);
    };
  }, [key, retainedUntil]);
  const [revision, setRevision] = useState(0);
  const retry = useCallback(() => {
    setState((previous) => previous?.key === key ? { ...previous, retrying: true } : previous);
    setRevision((v) => v + 1);
  }, [key]);
  useEffect(() => {
    if (!path || !viewer) {
      lastRead.current = undefined;
      setState(undefined);
      return;
    }
    setState((previous) => previous?.key === key ? previous : undefined);
    if (!active) return;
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
      const previous = lastRead.current;
      if (previous?.key === key && previous.revision === revision && Date.now() < previous.at + minInterval) return;
      reading = true;
      hasRead = true;
      const verifiedAt = Date.now();
      try {
        const data = await api<T>(path, undefined, controller.signal);
        if (!controller.signal.aborted) setState({ key, data, verifiedAt });
      } catch (error) {
        if (controller.signal.aborted) return;
        const status = error instanceof ApiError ? error.status : 503;
        retryAfter = error instanceof ApiError && status === 429 ? directoryRetryAt(error, Date.now()) : 0;
        const viewerQuota = status === 429 && error instanceof ApiError && error.code === "directory_viewer_quota";
        const requestedPath = path;
        setState((previous) => ({
          key, status, viewerQuota, retryAt: retryAfter || undefined,
          ...(viewerQuota && directoryQuotaSnapshot(previous, key, requestedPath, Date.now())),
        }));
        if (status === 401) expired();
      } finally {
        if (minInterval && !controller.signal.aborted) lastRead.current = { key, revision, at: Date.now() };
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
  }, [key, path, viewer, revision, expired, active, minInterval]);
  return { ...(state?.key === key ? state : {}), retry };
}
export type DirectoryRead = ReturnType<typeof useDirectoryPage<PlacesPage>>;

export function DirectoryRetry({ read }: { read: Pick<DirectoryRead, "retryAt" | "retry" | "retrying"> }) {
  const { retryAt, retrying, retry } = read;
  const [now, tick] = useState(Date.now);
  useEffect(() => {
    if (!retryAt) return;
    let timer: ReturnType<typeof setTimeout>;
    function update() {
      const time = Date.now();
      tick(time);
      if (time < retryAt!) timer = setTimeout(update, Math.min(1000, retryAt! - time));
    }
    update();
    return () => clearTimeout(timer);
  }, [retryAt]);
  const remaining = Math.max(0, Math.ceil(((retryAt ?? 0) - now) / 1000));
  return (
    <Action type="button" onClick={retry} disabled={retrying || remaining > 0}>
      {retrying ? "正在重试…" : remaining ? remaining + " 秒后重试" : "重试"}
    </Action>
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
          部分会话暂时无法确认。 <DirectoryRetry read={read} />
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
  first?: () => void;
  next?: (cursor: string) => void;
}) {
  const page = read.data;
  if (!cursor && !page?.nextCursor && (!read.status || read.status === 404)) return null;
  return (
    <div className="directory-notice">
      {read.status && read.status !== 404 && (
        <p><span role="alert">{read.viewerQuota ? "会话目录读取次数已达上限，请稍后重试。" : "暂时无法读取会话。"}</span> <DirectoryRetry read={read} /></p>
      )}
      {cursor && read.status === 404 && <p>此页已不可用。</p>}
      <div>
        {first && cursor && (
          <Action type="button" onClick={first}>
            返回会话首页
          </Action>
        )}
        {next && page?.nextCursor && (
          <Action type="button" onClick={() => next(page.nextCursor!)}>
            下一页会话 ›
          </Action>
        )}
      </div>
    </div>
  );
}

export function PlaceLoading() {
  return <div role="status" aria-label="正在读取会话" className="aoa place-loading">
    {[0, 1].map(row => <div key={row} className="aoa-msg" aria-hidden="true">
      <span className="aoa-avatar" /><div className="aoa-msg__body"><i /><i /></div>
    </div>)}
  </div>;
}

export function PlaceView({
  agent,
  placeId,
  navigation,
  viewer,
  expired,
  unavailable,
  renderGroup,
  onWebPlace,
}: {
  agent: string;
  placeId: string;
  navigation: ReactNode;
  viewer: string;
  expired: () => void;
  unavailable: () => void;
  renderGroup?: (place: Place, fallback: ReactNode) => ReactNode;
  onWebPlace?: (id: string | null) => void;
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
  useEffect(() => {
    if (place?.channel !== "web" || !onWebPlace) return;
    onWebPlace(placeId);
    return () => onWebPlace(null);
  }, [place?.channel, placeId, onWebPlace]);
  if (renderGroup && !cursor) {
    if (!placeId || read.status === 403 || read.status === 404 || (data && !place))
      return <MissingPage workspace={agent} navigation={navigation} />;
    if (!data && !read.status) return <PlaceLoading />;
  }
  if (place?.channel === "feishu_group" && place.groupMessages && renderGroup)
    return renderGroup(place, <PlaceView {...{ agent, placeId, navigation, viewer, expired, unavailable }} />);
  const empty = data && !read.status && !data.items.length && !data.incomplete && !data.nextCursor;
  return (
    <>
      <WorkspaceToolbar
        navigation={navigation}
        title={place?.name ?? "会话"}
        context={place ? placeKinds[place.channel] + " · 只读" : undefined}
      />
      <section className="aoa place-page">
        {!data && !read.status && placeId ? <PlaceLoading /> : !placeId || (read.status === 404 && !cursor) ? (
          <>
            <p role="status">此会话暂时不可用。</p>
            <Button onClick={unavailable}>返回会话目录</Button>
          </>
        ) : (
          <>
            <p className="place-history">这里暂未展示这个会话的历史消息。</p>
            {empty ? <section aria-label="此处的工作流">
              <div className="aoa-section"><h2>此处的工作流</h2></div>
              <p className="place-history">{cursor ? "本页没有可见的工作流。" : "这里还没有可见的工作流。"}</p>
              {cursor && <Action onClick={() => setCursor("")}>返回第一页</Action>}
            </section> : <Panel title="此处的工作流">
              {read.status ? (
                <p>
                  <span role="alert">{read.status === 404 ? "此页已不可用。" : "暂时无法读取工作流。"}</span>
                  {read.status !== 404 && <> <DirectoryRetry read={read} /></>}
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
                  {data.incomplete && (
                    <p>
                      部分工作流暂时无法确认。 <DirectoryRetry read={read} />
                    </p>
                  )}
                </>
              )}
              {cursor && <Action onClick={() => setCursor("")}>返回第一页</Action>}
              {data?.nextCursor && (
                <Action onClick={() => setCursor(data.nextCursor!)}>下一页工作流 ›</Action>
              )}
            </Panel>}
          </>
        )}
      </section>
    </>
  );
}
