import { MissingPage } from "./MissingPage";
import { Action } from "./ui/controls";
import { useCallback, useEffect, useEffectEvent, useRef, useState, type ReactNode } from "react";
import type { BindingsPage, Place, PlacesPage } from "../../../src/channel-directory-types";
import { WorkspaceToolbar } from "./components/WorkspaceToolbar";
import { api, ApiError } from "./api";
import { workflowListStatus } from "./workflow-display";
import { Button, ListRow } from "./ui";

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
  generation?: number;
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
export const placeReadDeadline = { timeoutMs: 8000 };

export function useDirectoryPage<T>(
  viewer: string | undefined,
  path: string | null,
  expired: () => void,
  { active = true, minInterval = 0, timeoutMs }: { active?: boolean; minInterval?: number; timeoutMs?: number } = {},
) {
  const lastRead = useRef<{ key: string; revision: number; at: number }>(undefined);
  const generationRef = useRef(0);
  const key = JSON.stringify([viewer, path]);
  const [state, setState] = useState<DirectoryState<T>>();
  const hasPage = useEffectEvent((readKey: string) => state?.key === readKey && state.data !== undefined);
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
    let disposed = false;
    let pending: AbortController | undefined;
    let timeout: ReturnType<typeof setTimeout>;
    let retryAfter = 0;
    let hasRead = false;
    let hiddenAt: number | undefined;
    async function read() {
      if (
        document.hidden ||
        pending ||
        disposed ||
        !path ||
        Date.now() < retryAfter
      )
        return;
      const previous = lastRead.current;
      if (previous?.key === key && previous.revision === revision && Date.now() < previous.at + minInterval) return;
      const controller = new AbortController();
      pending = controller;
      const verifiedAt = Date.now();
      // Only an empty page needs a loading deadline. An admitted page stays visible until its refresh resolves.
      if (timeoutMs && !hasPage(key)) {
        timeout = setTimeout(() => {
          controller.abort();
          const generation = ++generationRef.current;
          setState({ key, status: 408, generation });
        }, timeoutMs);
      }
      hasRead = true;
      try {
        const data = await api<T>(path, undefined, controller.signal);
        if (!controller.signal.aborted) {
          const generation = ++generationRef.current;
          setState({ key, data, verifiedAt, generation });
        }
      } catch (error) {
        if (controller.signal.aborted) return;
        const generation = ++generationRef.current;
        const status = error instanceof ApiError ? error.status : 503;
        retryAfter = error instanceof ApiError && status === 429 ? directoryRetryAt(error, Date.now()) : 0;
        const viewerQuota = status === 429 && error instanceof ApiError && error.code === "directory_viewer_quota";
        const requestedPath = path;
        setState((previous) => ({
          key, status, viewerQuota, generation, retryAt: retryAfter || undefined,
          ...(viewerQuota && directoryQuotaSnapshot(previous, key, requestedPath, Date.now())),
        }));
        if (status === 401) expired();
      } finally {
        if (minInterval && !controller.signal.aborted) lastRead.current = { key, revision, at: Date.now() };
        clearTimeout(timeout);
        pending = undefined;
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
      disposed = true;
      clearTimeout(timeout);
      pending?.abort();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [key, path, viewer, revision, expired, active, minInterval, timeoutMs]);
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
export function DirectoryScope({ read, omitLargeGroupNotice = false }: { read: DirectoryRead; omitLargeGroupNotice?: boolean }) {
  const page = read.data;
  const showOmitted = !omitLargeGroupNotice && Boolean(page?.notices?.includes("large_groups_omitted"));
  if (!page?.incomplete && !showOmitted) return null;
  return (
    <div className="directory-notice">
      {showOmitted && <p>部分大群暂不在这里显示</p>}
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

export function PlaceReadState({ navigation, read, message = "暂时无法读取会话。" }: {
  navigation: ReactNode;
  read: Pick<DirectoryRead, "status" | "retryAt" | "retrying" | "retry">;
  message?: string;
}) {
  return <>
    <WorkspaceToolbar title="会话" navigation={navigation} list />
    {read.status
      ? <div className="place-page"><p role="alert">{message}</p><DirectoryRetry read={read} /></div>
      : <PlaceLoading />}
  </>;
}

export type RecentDirectoryState = {
  items: Place[];
  hasData: boolean;
  generation?: number;
  status?: number;
  retrying?: boolean;
  retry: () => void;
};

export function PlaceView({
  agent,
  placeId,
  navigation,
  viewer,
  expired,
  unavailable,
  renderGroup,
  onPlace,
  navigate,
  recent,
  replacePlace,
}: {
  agent: string;
  placeId: string;
  navigation: ReactNode;
  viewer: string;
  expired: () => void;
  unavailable: () => void;
  renderGroup?: (place: Place, fallback: ReactNode) => ReactNode;
  onPlace?: (place: Place | null) => void;
  navigate?: (path: string) => void;
  recent?: RecentDirectoryState;
  replacePlace?: (id: string) => void;
}) {
  const [cursor, setCursor] = useState("");
  const [recovery, setRecovery] = useState<{
    phase: "idle" | "refreshing" | "retrying" | "exhausted";
    known?: Pick<Place, "channel" | "name">;
    baselineGen?: number;
    retryBaselineGen?: number;
  }>({ phase: "idle" });
  const query = new URLSearchParams({ place: placeId });
  if (cursor) query.set("cursor", cursor);
  const read = useDirectoryPage<BindingsPage>(
    viewer,
    placeId ? "agents/" + encodeURIComponent(agent) + "/bindings?" + query : null,
    expired, placeReadDeadline,
  );
  const data = read.data;
  const place = data?.place;
  useEffect(() => {
    if (!place || place.id !== placeId || !onPlace) return;
    onPlace(place);
    return () => onPlace(null);
  }, [place, placeId, onPlace]);
  // A sidebar handle can expire or rotate on a place revision bump before the sidebar reloads,
  // or race against the initial /places?view=recent request on a fresh page load. Recover once.
  const hasRecent = Boolean(recent);
  const recentItems = recent?.items;
  const recentGeneration = recent?.generation;
  const recentStatus = recent?.status;
  const recentRetrying = recent?.retrying;
  const recentRetry = recent?.retry;
  const recentLoading = Boolean(recent && (recent.retrying || (!recent.hasData && !recent.status)));
  const recentMatch = recentItems?.find((item) => item.id === placeId);
  const readRetry = read.retry;
  useEffect(() => {
    if (!renderGroup || cursor || !placeId || read.status !== 404 || read.retrying || !hasRecent) return;
    if (recovery.phase !== "idle") return;
    if (!recentMatch && !recentLoading) {
      setRecovery({ phase: "exhausted" });
      return;
    }
    const known = recentMatch ? { channel: recentMatch.channel, name: recentMatch.name } : undefined;
    if (!recentLoading) recentRetry?.();
    setRecovery({ phase: "refreshing", known, baselineGen: recentGeneration });
  }, [renderGroup, cursor, placeId, read.status, read.retrying, hasRecent, recentMatch, recentLoading, recentRetry, recentGeneration, recovery.phase]);
  useEffect(() => {
    if (recovery.phase !== "refreshing" || !hasRecent) return;
    if (recentRetrying || recentGeneration === recovery.baselineGen) return;
    if (recentStatus) {
      setRecovery({ phase: "exhausted" });
      return;
    }
    if (recentItems?.some((item) => item.id === placeId)) {
      setRecovery({ phase: "retrying", retryBaselineGen: read.generation });
      readRetry();
      return;
    }
    const matches = recovery.known && recentItems
      ? recentItems.filter(
          (item) => item.channel === recovery.known!.channel && item.name === recovery.known!.name,
        )
      : [];
    setRecovery({ phase: "exhausted" });
    if (matches.length === 1 && replacePlace) replacePlace(matches[0].id);
  }, [recovery.phase, recovery.baselineGen, recovery.known, hasRecent, recentRetrying, recentGeneration, recentStatus, recentItems, placeId, read.generation, readRetry, replacePlace]);
  useEffect(() => {
    if (recovery.phase !== "retrying") return;
    if (read.retrying || read.generation === recovery.retryBaselineGen) return;
    setRecovery({ phase: !read.status && place?.id === placeId ? "idle" : "exhausted" });
  }, [recovery.phase, recovery.retryBaselineGen, read.retrying, read.generation, read.status, place?.id, placeId]);
  const recovering =
    Boolean(renderGroup && !cursor && placeId && recent) &&
    read.status === 404 &&
    (recovery.phase === "refreshing" ||
      recovery.phase === "retrying" ||
      (recovery.phase === "idle" && (Boolean(recentMatch) || recentLoading)));
  if (renderGroup && !cursor) {
    if (recovering) return <PlaceReadState navigation={navigation} read={{ retry: read.retry }} />;
    if (!placeId || read.status === 403 || read.status === 404 || (data && !place))
      return <MissingPage workspace={agent} navigation={navigation} />;
    if (!data) return <PlaceReadState navigation={navigation} read={read} />;
  }
  if (place?.channel === "feishu_group" && place.groupMessages && renderGroup)
    return renderGroup(place, <PlaceView {...{ agent, placeId, navigation, viewer, expired, unavailable, navigate }} />);
  const empty = data && !read.status && !data.items.length && !data.incomplete && !data.nextCursor;
  return (
    <>
      <WorkspaceToolbar
        list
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
            <p className="place-history">
              {place?.channel === "github"
                ? "这里暂未展示这个仓库的动态记录。"
                : place?.channel === "webhook"
                  ? "这里暂未展示这个来源的事件记录。"
                  : "这里暂未展示这个会话的历史消息。"}
            </p>
            <section aria-label="此处的工作流">
              <div className="aoa-section"><h2>此处的工作流</h2></div>
              {empty ? (
                <>
                  <p className="place-history">{cursor ? "本页没有可见的工作流。" : "这里还没有可见的工作流。"}</p>
                  {cursor && <Action onClick={() => setCursor("")}>返回第一页</Action>}
                </>
              ) : (
                <>
                  {read.status ? (
                    <p>
                      <span role="alert">{read.status === 404 ? "此页已不可用。" : "暂时无法读取工作流。"}</span>
                      {read.status !== 404 && <> <DirectoryRetry read={read} /></>}
                    </p>
                  ) : !data ? (
                    <p role="status">正在读取工作流…</p>
                  ) : (
                    <div className="work-list-rows">
                      {data.items.map(item => {
                        const ref = item.kind === "timer" ? item.detailRef : item.id;
                        const href = ref ? "/a/" + encodeURIComponent(agent) + "/workflows/" + encodeURIComponent(ref) : undefined;
                        const status = workflowListStatus(item);
                        return <ListRow key={JSON.stringify([item.kind, item.id])}
                          title={item.name} note={item.kind === "timer" ? "定时" : "事件触发"}
                          status={status.text} attention={status.attention} href={href}
                          onOpen={href && navigate ? () => navigate(href) : undefined} />;
                      })}
                      {data.incomplete && (
                        <p>
                          部分工作流暂时无法确认。 <DirectoryRetry read={read} />
                        </p>
                      )}
                    </div>
                  )}
                  {cursor && <Action onClick={() => setCursor("")}>返回第一页</Action>}
                  {data?.nextCursor && (
                    <Action onClick={() => setCursor(data.nextCursor!)}>下一页工作流 ›</Action>
                  )}
                </>
              )}
            </section>
          </>
        )}
      </section>
    </>
  );
}
