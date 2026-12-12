import { zhText } from "./zh-text";
import { Action } from "./ui/controls";
import { navigationScope, returnToWork, settingsOrigin } from "./settings-navigation";
import { MissingPage, MissingReturn, missingTitle, missingSummary, missingPlacesSummary } from "./MissingPage";
import { workspacePageAgent, matchConsoleRoute } from "../../../src/web/console-routes";
import { useMissingWorkCapabilities } from "./use-missing-work-capability";
import { useWorkBadge } from "./use-work-badge";
import type { Place, PlaceSearch, PlacesPage, RecentPlaces } from "../../../src/channel-directory-types";
import type { WebIdentityResponse } from "../../../src/person-identity";
import {
  PlaceView,
  PlaceLoading,
  DirectoryRetry,
  DirectoryNotice,
  DirectoryScope,
  useDirectoryPage,
  placePath,
} from "./PlaceDirectory";
import { OAuthChannelSettings, OAuthIdentity, type ChannelConfig } from "./OAuthIdentity";
import { ChatIdentityPanel } from "./ChatIdentityPanel";
import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { Dialog } from "radix-ui";
import { flushSync } from "react-dom";
import { ConversationPage, FormPage, ListPage, TracePage } from "./ui/templates";
import { WorkbenchIcon } from "./components/WorkbenchIcon";
import avatar from "../../../brand/avatars-blob/png/manbo.png";
import "../../../brand/spec/moon.css";
import "./style.css";
import "./components/components.css";
import { Button, Glyph, ListRow, Panel, PanelRow } from "./ui";
import { IconChevronRight } from "./ui/icons";
import { Chat, type Message } from "./Chat";
import { GroupRoom, useGroupList, GroupListRows } from "./GroupRoom";
import { WorkspaceChannels } from "./workspace";
import { RunDetails, WorkReceipt } from "./RunDetails";
import { RunTrace } from "./RunTrace";
import {
  awaitingHistory,
  type AcceptedInput,
  sameRun,
  type RunTarget,
  type RunPanel,
} from "./run-status";
import { GitHubSettings, MyAuthorizations } from "./ChannelAccess";
import { ExternalTools } from "./ExternalTools";
import { LinkedWorkPolling, Workflows } from "./Workflows";
import { workflowPageTitle } from "./workflow-display";
import { Members } from "./Members";
import { canManageAgent, roleName, sessionViewer, usesCommandKey, workspaceChannelName, workspaceRooms, type SessionResponse, type Agent, type Viewer } from "./workspace";
import { Login } from "./Login";
import { api, ApiError } from "./api";

import { WorkspaceSidebar } from "./components/WorkspaceSidebar";
import { useSidebarMenuFocus } from "./components/useSidebarMenuFocus";
import { WorkspaceNavigation, WorkspaceToolbar } from "./components/WorkspaceToolbar";
import { SidebarToggle } from "./components/SidebarToggle";
import { IconButton } from "./components/IconButton";
import { useWorkList } from "./WorksList";
import { WorkView, useWorkFeed } from "./WorkFeed";
import { type WorkSummary } from "./work";

interface Page {
  messages: Message[];
  more: boolean;
}
const cursor = (m: Message) => String(m.seq);
const failure = (e: unknown) => (e instanceof Error ? e.message : "请求中断，请重试。");

function Conversation({
  agent,
  onExpired,
  works,
  openWork,
  active,
  target,
  openRun,
  closeRun,
  workReceipt,
  openReceipt,
  openRepository,
}: {
  target?: RunTarget;
  openRun: (run: RunTarget) => void;
  closeRun: () => void;
  workReceipt?: string;
  openReceipt: (id: string) => void;
  openRepository: (run: RunTarget, repository: string) => void;
  agent: Agent;
  active: boolean;
  onExpired: () => void;
  works: WorkSummary[];
  openWork: (id: string) => void;
}) {
  const navigation = useContext(WorkspaceNavigation);
  const [messages, setMessages] = useState<Message[]>([]);
  const [receipts, setReceipts] = useState<AcceptedInput[]>([]);
  const pending = awaitingHistory(receipts, messages);
  useEffect(() => {
    setReceipts((old) => {
      const left = awaitingHistory(old, messages);
      return old.length === left.length ? old : left;
    });
  }, [messages]);
  const [now, setNow] = useState(Date.now);
  const returnTo = useRef<HTMLElement | null>(null);
  const rounds = useRef<HTMLDivElement>(null);
  const selectedRound = () => rounds.current?.querySelector<HTMLElement>(".chat-round[data-selected]") ?? null;
  const returnTarget = () => selectedRound()?.querySelector<HTMLElement>(".aoa-statusline button") ?? returnTo.current;
  const hasOpenRun = messages.some((m) => m.run && m.run.ended_at === null);
  useEffect(() => {
    if (!active || (!target && !hasOpenRun)) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [active, !!target, hasOpenRun]);
  const panelOpen = active && !!(target || workReceipt);
  useEffect(() => {
    if (!panelOpen && active && returnTo.current) {
      const button = returnTo.current.isConnected
        ? returnTo.current
        : document.querySelector<HTMLElement>(".chat textarea");
      button?.focus({ preventScroll: true });
      returnTo.current = null;
    }
  }, [panelOpen, active]);
  const updateRun = useCallback((scope: string, panel: RunPanel) => {
    const run = {
      turn_id: panel.turn_id,
      scope,
      outcome: panel.outcome,
      reason_code: panel.reason_code,
      ended_at: panel.ended_at,
      started_at: panel.started_at,
    };
    setReceipts((old) => old.map((input) => (sameRun(input.run, run) ? { ...input, run } : input)));
    setMessages((list) =>
      list.map((m) =>
        !m.run || !sameRun(m.run, { turn_id: panel.turn_id, scope })
          ? m
          : {
              ...m,
              run: {
                ...m.run,
                outcome: panel.outcome,
                reason_code: panel.reason_code,
                ended_at: panel.ended_at,
              },
            },
      ),
    );
  }, []);
  const selectedIds = new Set(messages.filter((m) => sameRun(m.run, target)).map((m) => m.id));
  const linkedWorks = works.filter((w) =>
    [w.message, w.askMessage, w.resultMessage, ...w.replies].some(
      (id) => id && selectedIds.has(id),
    ),
  );
  const [loaded, setLoaded] = useState(false);
  const [older, setOlder] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [error, setError] = useState("");
  const messageList = useRef(messages);
  messageList.current = messages;
  const latest = useRef<Message | undefined>(undefined);
  const [retry, setRetry] = useState(0);
  const url = `agents/${encodeURIComponent(agent.id)}/messages`;
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let reading = false;
    let checkedThrough = 0;
    async function refresh() {
      if (controller.signal.aborted || reading || document.hidden) return;
      reading = true;
      clearTimeout(timer);
      try {
        let page: Page;
        do {
          const current = latest.current;
          page = await api<Page>(
            url + (current ? "?after=" + cursor(current) : ""),
            undefined,
            controller.signal,
          );
          if (controller.signal.aborted) return;
          if (!current) setOlder(page.more);
          if (page.messages.length) {
            const incoming = page.messages;
            latest.current = incoming.at(-1);
            setMessages((list) => {
              const seen = new Set(list.map((m) => m.id));
              return [...list, ...incoming.filter((m) => !seen.has(m.id))];
            });
          }
          if (!current) break;
        } while (page.more && page.messages.length);
        // History cursors follow deliveries. A receipt or stop can change a row in place.
        const pending = messageList.current.filter(
          (m) =>
            m.run &&
            (m.run.ended_at === null ||
              m.run.outcome === "delivery_unconfirmed" ||
              m.run.outcome === "unknown"),
        );
        const anchor = pending.find((m) => m.seq > checkedThrough) ?? pending[0];
        if (anchor) {
          const page = await api<Page>(
            url + "?after=" + Math.max(0, anchor.seq - 1),
            undefined,
            controller.signal,
          );
          if (controller.signal.aborted) return;
          const updates = new Map(page.messages.map((m) => [m.id, m.run]));
          checkedThrough = page.messages.at(-1)?.seq ?? anchor.seq;
          setMessages((list) =>
            list.map((m) => (updates.has(m.id) ? { ...m, run: updates.get(m.id) } : m)),
          );
        }
        setLoaded(true);
        setError("");
      } catch (e) {
        if (!controller.signal.aborted) {
          if (e instanceof ApiError && [401, 404].includes(e.status)) {
            setMessages([]);
            onExpired();
          } else setError(failure(e));
        }
      } finally {
        reading = false;
        if (!controller.signal.aborted) timer = setTimeout(refresh, 2500);
      }
    }
    void refresh();
    document.addEventListener("visibilitychange", refresh);
    return () => {
      controller.abort();
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [url, retry, onExpired, active]);
  async function earlier(beforePrepend: () => void) {
    if (!messages.length || loadingOlder) return;
    setLoadingOlder(true);
    try {
      const page = await api<Page>(url + "?before=" + cursor(messages[0]));
      beforePrepend();
      setMessages((list) => [...page.messages, ...list]);
      setOlder(page.more);
    } catch (e) {
      if (e instanceof ApiError && [401, 404].includes(e.status)) onExpired();
      else setError(failure(e));
    } finally {
      setLoadingOlder(false);
    }
  }
  return (
    <>
      {error && (
        <div className="notice" role="alert">
          {error} <Action onClick={() => setRetry((i) => i + 1)}>重试</Action>
        </div>
      )}
      <div ref={rounds} className="run-layout" data-open={panelOpen || undefined}>
        <div className="workspace">
          {active && (
            <WorkspaceToolbar
              conversation
              navigation={navigation}
              title={agent.name}
              context="网页私聊"
            />
          )}
          {loaded ? (
            <Chat
              now={now}
              target={target}
              openRun={(run, source) => {
                returnTo.current =
                  source
                    .closest("article")
                    ?.querySelector<HTMLButtonElement>(".aoa-statusline button") ?? null;
                openRun(run);
              }}
              active={active}
              works={works}
              openWork={openReceipt}
              selectedWork={workReceipt}
              name={agent.name}
              avatar={avatar}
              pending={pending}
              messages={messages}
              older={older ? { loading: loadingOlder, load: earlier } : undefined}
              send={async (text, id, replyTo) => {
                try {
                  const receipt = await api<{ accepted: true; run?: RunTarget | null }>(url, {
                    text,
                    id,
                    replyTo,
                  });
                  setRetry((i) => i + 1);
                  if (receipt.run) {
                    const run = receipt.run,
                      messageId = "p:" + id;
                    setReceipts((old) => [
                      ...old.filter((r) => r.id !== messageId),
                      { id: messageId, text, run },
                    ]);
                  }
                } catch (e) {
                  if (e instanceof ApiError && [401, 404].includes(e.status)) onExpired();
                  throw e;
                }
              }}
            />
          ) : (
            <p className="loading" role="status">
              正在读取对话…
            </p>
          )}
        </div>
        {active && !target && workReceipt && <WorkReceipt returnTarget={returnTarget} escapeScope={selectedRound} key={workReceipt} agent={agent.id} id={workReceipt} close={closeRun} openWork={openWork} onExpired={onExpired} />}
        {active && target && (
          <RunDetails
            key={JSON.stringify([target.scope, target.turn_id])}
            agent={agent.id}
            target={target}
            returnTarget={returnTarget}
            escapeScope={selectedRound}
            openMerged={openRun}
            close={closeRun}
            works={linkedWorks}
            openWork={openWork}
            askedHere={messages.some(message => message.author === "person" && sameRun(message.run, target))}
            context={(() => {
              const message = messages.filter(m => m.author === "agent" && sameRun(m.run, target)).at(-1);
              return message ? zhText(agent.name, "的回复 · ") + new Date(message.at).toLocaleTimeString("zh-CN", {hour:"2-digit",minute:"2-digit",hour12:false}) : undefined;
            })()}
            openRepository={(repository) => openRepository(target, repository)}
            onRead={updateRun}
            now={now}
            onExpired={onExpired}
          />
        )}
      </div>
    </>
  );
}

const inviteKey = "aoa.owner-invitation";
function readInvite() {
  const value = new URLSearchParams(location.hash.slice(1)).get("invite");
  if (value && /^[a-f0-9]{64}$/.test(value)) {
    sessionStorage.setItem(inviteKey, value);
    history.replaceState(null, "", location.pathname);
  }
  return sessionStorage.getItem(inviteKey);
}
export function App() {
  useSidebarMenuFocus();
  const [invite, setInvite] = useState(readInvite);
  const [viewer, setViewer] = useState<(Viewer & { navigationScope: string }) | null | undefined>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [address, setAddress] = useState(location.pathname + location.search);
  const [path, query] = address.split("?");
  const params = new URLSearchParams(query);
  const requestedPage = Number(params.get("page"));
  const view = new URLSearchParams(query).get("view");
  const pane = view === "trace" ? "链路" : view === "bench" ? "工作台" : "过程";
  const listPage = Number.isSafeInteger(requestedPage) && requestedPage > 0 ? requestedPage : 0;
  const [collapsed, collapse] = useState(false);
  const collapsedBefore = useRef<boolean | null>(null);
  const [drawer, openDrawer] = useState(false);
  const [searchSurface, setSearchSurface] = useState<"desktop" | "drawer" | null>(null);
  const [openPlace, setOpenPlace] = useState<Place | null>(null);
  const [workflowReadsWorks, setWorkflowReadsWorks] = useState(false);
  const navigate = (to: string, replace = false, state: object | null = null) => {
    if (location.pathname + location.search !== to) {
      const origin = viewer && settingsOrigin(location.pathname + location.search, to, viewer.navigationScope, history.state?.settingsOrigin);
      const entry = origin ? { ...state, settingsOrigin: origin } : state;
      if (replace) history.replaceState(entry, "", to);
      else history.pushState(entry, "", to);
    }
    setSearchSurface(null);
    setAddress(to);
    openDrawer(false);
  };
  useEffect(() => {
    const back = () => {
      setSearchSurface(null);
      setAddress(location.pathname + location.search);
      openDrawer(false);
    };
    window.addEventListener("popstate", back);
    return () => window.removeEventListener("popstate", back);
  }, []);
  useEffect(() => {
    const narrow = matchMedia("(max-width: 900px)");
    const resized = () => {
      setSearchSurface(null);
      if (!narrow.matches) openDrawer(false);
    };
    narrow.addEventListener("change", resized);
    return () => narrow.removeEventListener("change", resized);
  }, []);
  const load = useCallback(async () => {
    setError("");
    try {
      const current = sessionViewer(await api<SessionResponse>("session"));
      setViewer({ ...current, navigationScope: await navigationScope(current.email).catch(() => "") });
      setError("");
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) {
        setViewer(null);
        setError("");
      } else {
        setError(failure(e));
        setViewer(undefined);
      }
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);
  const refreshIdentity = useCallback(() => {
    setViewer(undefined);
    void load();
  }, [load]);
  const route = matchConsoleRoute(path);
  const missingAgent = !route ? workspacePageAgent(path) : undefined;
  const agent = viewer?.agents.find((a) => a.id === (route?.agent ?? missingAgent));
  useEffect(() => {
    setSearchSurface(null);
    if (!agent) return;
    const commandKey = usesCommandKey();
    const shortcut = (event: KeyboardEvent) => {
      const modifier = commandKey ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
      if (!modifier || event.defaultPrevented || event.isComposing || event.repeat || event.altKey || event.shiftKey ||
        event.key.toLowerCase() !== "k") return;
      if (document.querySelector('[role="alertdialog"], [role="menu"], [role="dialog"]:not(.drawer,.aoa-command)')) return;
      event.preventDefault();
      if (matchMedia("(max-width: 900px)").matches) {
        // Mount the mobile trigger first so closing the nested dialog returns focus to it.
        flushSync(() => openDrawer(true));
        setSearchSurface("drawer");
      } else setSearchSurface("desktop");
    };
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, [agent?.id, viewer?.email]);
  const traceOpen = route?.page === "runs";
  useEffect(() => {
    // The trace needs the width between 901 and 1280: the sidebar folds on entering and comes back on leaving.
    if (!traceOpen || !matchMedia("(min-width: 901px) and (max-width: 1280px)").matches) return;
    collapse((now) => {
      collapsedBefore.current = now;
      return true;
    });
    return () => {
      if (collapsedBefore.current !== null) collapse(collapsedBefore.current);
      collapsedBefore.current = null;
    };
  }, [traceOpen]);
  const membersPage = route?.page === "members";
  const settingsHome = route?.page === "settings";
  const channelSettings = route?.page === "channel-settings";
  const githubSettings = route?.page === "github";
  const toolsSettings = route?.page === "tools";
  const authorizations = route?.page === "authorizations";
  const accountSettings = route?.page === "account-settings";
  useEffect(() => {
    if (!accountSettings || address !== location.pathname + location.search) return;
    const url = new URL(location.href);
    if (!url.searchParams.has("identity_attempt") && !url.searchParams.has("identity_channel")) return;
    // Retain the callback in this render's route state only, never in browser history.
    url.searchParams.delete("identity_attempt");
    url.searchParams.delete("identity_channel");
    history.replaceState(history.state, "", url.pathname + url.search + url.hash);
  }, [address, accountSettings]);
  const inSettings = !!(
    membersPage ||
    settingsHome ||
    channelSettings ||
    githubSettings ||
    toolsSettings ||
    authorizations ||
    accountSettings
  );
  const workflowsPage = route?.page === "workflows";
  const tracePage = route?.page === "runs";
  const worksPage = route?.page === "works";
  const base = agent ? "/a/" + agent.id : "";
  const scopedList = !route?.id && params.has("place") && (worksPage || workflowsPage);
  const directoryRoute = !!agent && route?.page === "chat" && (params.has("places") || params.has("place"));
  const group = useGroupList({agent:agent?.id ?? "", viewer:viewer?.email ?? "", params, expired:refreshIdentity},
    scopedList && agent ? params.get("place") : null, worksPage ? "works" : "workflows");
  const directoryCursor = directoryRoute || scopedList ? params.get("directoryPage") || undefined : undefined;
  const placeId = directoryRoute || scopedList ? params.get("place") : null;
  const groupRun = worksPage && group.ready ? group.works.data?.items.find(item =>
    sameRun(item.run, {scope:params.get("scope") ?? "", turn_id:params.get("turn") ?? ""})) : undefined;
  const directoryIndex = directoryRoute && placeId === null;
  const channel = params.get("channel");
  const directoryChannel = ["feishu_group", "github", "webhook", "web"].includes(channel ?? "") ? channel : null;
  const viewedPlace = scopedList ? group.place : directoryRoute && openPlace?.id === placeId ? openPlace : null;
  const sourceChannel = directoryIndex ? directoryChannel : viewedPlace?.channel;
  const activeChannel = sourceChannel?.startsWith("feishu_") ? "feishu" : sourceChannel ?? undefined;
  const indexQuery = new URLSearchParams();
  const searchTerm = directoryIndex ? params.get("q")?.trim() ?? "" : "";
  if (directoryChannel || searchTerm) {
    indexQuery.set("view", "search");
    if (directoryChannel) indexQuery.set("channel", directoryChannel);
    if (searchTerm) indexQuery.set("q", searchTerm);
    if (!directoryCursor && params.has("continue")) indexQuery.set("continue", "1");
  }
  if (directoryCursor) indexQuery.set("cursor", directoryCursor);
  const directory = useDirectoryPage<PlacesPage & Partial<Pick<PlaceSearch, "canContinue">>>(
    viewer?.email,
    agent && directoryIndex ? "agents/" + agent.id + "/places?" + indexQuery : null,
    refreshIdentity,
  );
  const recent = useDirectoryPage<RecentPlaces>(
    viewer?.email,
    agent ? "agents/" + encodeURIComponent(agent.id) + "/places?view=recent&limit=2" : null,
    refreshIdentity, { active: !inSettings || searchSurface !== null, minInterval: 60_000 },
  );
  const recentChannels = recent.data?.channels ?? [];
  const recentItems = recentChannels.flatMap(ch => ch.items);
  const recentRooms = workspaceRooms(agent, recentItems, id => placePath(base, undefined, id));
  const roomPath = (id: string) => placePath(base, directoryCursor, id, directoryChannel);
  // Feishu has one verified private conversation alongside the paged group results.
  const privateRooms = directoryChannel === "feishu_group" && !directoryCursor && !params.has("continue")
    ? recentChannels.find(ch => ch.channel === "feishu_dm")?.items ?? [] : [];
  const places = directory.data ? [...privateRooms, ...directory.data.items] : [];
  const rooms = workspaceRooms(agent, places, roomPath).filter(room => !directoryChannel ||
    room.channel === (directoryChannel === "feishu_group" ? "feishu" : directoryChannel));
  const openDirectory = (cursor?: string) =>
    navigate(placePath(base, cursor, undefined, directoryChannel) + (searchTerm ? "&" + new URLSearchParams({ q: searchTerm }) : ""));
  const { badge: badgeCapability, directory: workDirectory } = useMissingWorkCapabilities(viewer?.email, agent?.id);
  const workBadge = useWorkBadge(agent?.id, viewer?.email, refreshIdentity, badgeCapability, !inSettings);
  const privateChat = !!agent && !missingAgent && !inSettings && !worksPage && !workflowsPage && !directoryRoute && !tracePage;
  const workId = worksPage ? route.id : undefined;
  const globalWorkList = !!agent && !missingAgent && worksPage && !workId && !scopedList;
  const foregroundWorks = privateChat || globalWorkList || workflowReadsWorks;
  const feed = useWorkFeed<{ works: WorkSummary[] }>(
    agent
      ? "agents/" +
          agent.id +
          "/works" +
          (worksPage && !workId && listPage ? "?page=" + listPage : "")
      : null,
    refreshIdentity, undefined, foregroundWorks ? 5_000 : 60_000,
  );
  const workList = useWorkList({ workDirectory, agent: globalWorkList ? agent.id : undefined,
    capability: !workBadge ? "pending" : workBadge.unavailable ? "missing" : "available",
    viewer: viewer?.email, channels: agent?.chat_channels ?? [], params, page: listPage, legacy: feed, navigate, expired: refreshIdentity });
  const works = feed.data?.works ?? [];
  const badge = workBadge?.data;
  const waitingCount = badge && "count" in badge ? badge.count : badge && "atLeast" in badge ? "100+"
    : workBadge?.unavailable && !listPage && !feed.error ? works.filter(work => work.needsMe).length : 0;
  const openWork = (id: string) => navigate("/a/" + agent!.id + "/works/" + encodeURIComponent(id));
  const allWorks = () => navigate("/a/" + agent!.id + "/works");
  const canManage = canManageAgent(agent);
  const oauthChannel = agent?.chat_channels.find(item => item.linking === "oauth");
  const callbackChannel = params.get("identity_channel");
  const validCallback = !params.has("identity_attempt") || (callbackChannel === oauthChannel?.id && !!params.get("identity_attempt"));
  const configuration = useWorkFeed<ChannelConfig>(canManage && agent && oauthChannel && inSettings
    ? "agents/" + encodeURIComponent(agent.id) + "/identity/oauth/" + encodeURIComponent(oauthChannel.id) + "/config" : null, refreshIdentity, undefined, false);
  const managedChannel = !configuration.error && configuration.data?.redirect_uri ? oauthChannel : undefined;
  const ownIdentity = useWorkFeed<WebIdentityResponse>(agent && oauthChannel ? "agents/" + encodeURIComponent(agent.id) + "/identity" : null,
    refreshIdentity, undefined, false);
  const ownLink = ownIdentity.data?.link?.state;
  // Only while starting a link would work: when it cannot be configured from here, there is nothing to act on in the sidebar.
  const linkChannel = oauthChannel && ownIdentity.data?.linking === "available" && ownIdentity.data.oauth !== "not_configured" &&
    (ownLink === "none" || ownLink === "pending" || ownLink === "suspended") ? oauthChannel : undefined;
  useEffect(() => {
    if (viewer && !invite && path === "/" && viewer.agents.length) {
      const last = viewer.agents.find((a) => a.id === localStorage.getItem("aoa.last-agent"));
      navigate("/a/" + (last ?? viewer.agents[0]).id, true);
    }
    if (agent) localStorage.setItem("aoa.last-agent", agent.id);
  }, [path, viewer, invite, agent]);
  const action = async (fn: () => Promise<void>) => {
    setError("");
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      setError(failure(e));
    } finally {
      setBusy(false);
    }
  };
  const logout = () =>
    action(async () => {
      await api("logout", {});
      setViewer(null);
      navigate("/", true);
    });
  if (viewer === undefined)
    return (
      <FormPage headline="工作台">
        <p role="status">{error || "正在打开工作台…"}</p>
        {error && (
          <Button onClick={load}>
            重试
          </Button>
        )}
      </FormPage>
    );
  if (missingAgent && !agent) return <main className="center"><MissingPage /></main>;
  if (viewer === null) return <Login signedIn={load} />;
  if (invite)
    return (
      <FormPage headline="接受工作台邀请" summary={`你将用 ${viewer.email} 成为受邀 agent 的所有者。`}>
          {error && <p role="alert">{error}</p>}
          <Button
            variant="primary"
            disabled={busy}
            onClick={() =>
              action(async () => {
                const result = await api<{ agent: string }>("invitations/accept", { invite });
                sessionStorage.removeItem(inviteKey);
                setInvite(null);
                await load();
                navigate("/a/" + result.agent, true);
              })
            }
          >
            接受邀请
          </Button>{" "}
          <Action onClick={logout}>切换账号</Action>
          <p>
            <Action
              onClick={() => {
                sessionStorage.removeItem(inviteKey);
                setInvite(null);
                setError("");
                navigate("/");
              }}
            >
              返回工作台
            </Action>
          </p>
      </FormPage>
    );
  const channelNames = agent?.chat_channels.map((channel) => channel.display_name) ?? [];
  const area = inSettings
    ? "settings"
    : !agent
      ? "account"
      : membersPage
        ? "settings"
        : worksPage
          ? "works"
          : "chat";
  const side = (compact: boolean, mobile = false) => (
    <WorkspaceSidebar
      viewer={viewer}
      agent={agent}
      compact={compact}
      area={area}
      returnAddress={returnToWork(history.state?.settingsOrigin, viewer.navigationScope, agent?.id)}
      managedChannel={managedChannel}
      linkChannel={linkChannel}
      membersPage={membersPage}
      key={viewer.email + "/" + base}
      path={placeId ? placePath(base, undefined, placeId) : directoryRoute ? address : path.replace(/\/$/, "")}
      activeChannel={activeChannel}
      workDirectory={workDirectory}
      rooms={recentRooms}
      works={works}
      recentChannels={recentChannels}
      directory={{ ...recent, data: recent.data && {
        items: [], incomplete: recent.data.incomplete, notices: recent.data.notices,
      } }}
      localBadge={workBadge?.unavailable}
      showDirectoryNotices={!(directoryIndex && (!directoryChannel || directoryChannel === "feishu_group"))}
      openDirectory={id => navigate(placePath(base, undefined, undefined, id === "feishu" ? "feishu_group" : id))}
      expired={refreshIdentity}
      searchReadStatus={recent.status || feed.error ? "部分记录暂时无法加载。" :
        !recent.data || !feed.data ? "正在读取最近记录…" : undefined}
      searchOpen={searchSurface === (mobile ? "drawer" : "desktop")}
      onSearchOpenChange={value => setSearchSurface(value ? mobile ? "drawer" : "desktop" : null)}
      toggle={
        mobile ? (
          <Dialog.Close asChild><IconButton label="关闭导航"><WorkbenchIcon name="sidebar" /></IconButton></Dialog.Close>
        ) : (
          <SidebarToggle
            controls="workspace-sidebar"
            expanded={!compact}
            onToggle={() => collapse((value) => !value)}
          />
        )
      }
      onLogout={logout}
      loggingOut={busy}
      expand={() => collapse(false)}
      waitingCount={waitingCount}
      navigate={navigate}
    />
  );
  const navigation = (
    <Dialog.Trigger asChild>
      <IconButton className="sidebar-toggle mobile-toggle" label="打开导航">
        <WorkbenchIcon name="sidebar" />
      </IconButton>
    </Dialog.Trigger>
  );
  const validChannel = !!(canManage && oauthChannel && oauthChannel.id === route?.id);
  const channelMissing = channelSettings && (!validChannel || configuration.status === 403 || configuration.status === 404 ||
    (!configuration.error && !!configuration.data && !managedChannel));
  const channelReady = Boolean(channelSettings && managedChannel && managedChannel.id === route?.id && configuration.data);
  const pageHasHeading = Boolean(directoryIndex || channelMissing || channelReady || workflowsPage || githubSettings || toolsSettings || authorizations || settingsHome || accountSettings || (membersPage && canManage) || (worksPage && (workId || workList.headline)));
  const directoryHeadline = searchTerm
    ? "查找会话 · " + searchTerm
    : directoryChannel === "github"
      ? "全部 GitHub 仓库"
      : directoryChannel === "feishu_group"
        ? workspaceChannelName(agent, "feishu") + "会话"
        : directoryChannel === "webhook"
          ? "全部 Webhook 来源"
          : directoryChannel === "web"
            ? "网页会话"
            : "全部会话";
  const directorySummary =
    directoryChannel === "github"
      ? "这里显示你有权查看的 GitHub 仓库。"
      : directoryChannel === "webhook"
        ? "这里显示你有权查看的 Webhook 来源。"
        : directoryChannel
          ? "这里显示当前渠道下你有权查看的会话。"
          : "这里显示你有权查看的会话和仓库。";
  const pageTitle = directoryRoute
    ? directoryChannel === "github"
      ? "仓库目录"
      : "会话目录"
    : workflowsPage
      ? workflowPageTitle
      : area === "chat"
        ? agent!.name
        : area === "works"
          ? "全部工作"
          : area === "settings"
            ? channelSettings ? "设置 · " + (managedChannel?.id === route?.id ? managedChannel?.display_name ?? "渠道" : "渠道") : githubSettings
              ? "设置 · GitHub"
              : toolsSettings
                ? "设置 · 外部工具"
                : authorizations
                ? "设置 · 我的授权"
                : accountSettings
                  ? "设置 · 账号"
                  : settingsHome
                    ? "设置"
                    : "设置 · 成员"
            : path.startsWith("/a/")
              ? "无法打开此 agent"
              : "我的 agent";
  return (
    <Dialog.Root open={drawer} onOpenChange={openDrawer}>
      <div className={"shell" + (collapsed ? " collapsed" : "")}>
        <WorkspaceNavigation.Provider value={navigation}>
        <LinkedWorkPolling.Provider value={setWorkflowReadsWorks}>
        <WorkspaceChannels.Provider value={agent?.chat_channels ?? []}>
        <aside
          id="workspace-sidebar"
          className="aoa sidebar"
          data-compact={collapsed}
          aria-label="导航"
        >
          {side(collapsed)}
        </aside>
        <Dialog.Portal>
          <Dialog.Overlay className="overlay" />
          <Dialog.Content className="aoa drawer">
            <Dialog.Title className="sr-only">工作台导航</Dialog.Title>
            <Dialog.Description className="sr-only">切换 agent 或管理账号</Dialog.Description>
            {side(false, true)}
          </Dialog.Content>
        </Dialog.Portal>
        <main className="workspace" data-private-chat={privateChat || undefined}>
          {!(agent && tracePage) && !(agent && workId) && !globalWorkList && !(agent && workflowsPage && !scopedList) && placeId === null && !privateChat && (
            <WorkspaceToolbar
              navigation={navigation}
              title={missingAgent ? agent?.name ?? "工作台" : pageTitle}
              locationOnly={pageHasHeading}
              context={privateChat ? "网页私聊" : undefined}
            />
          )}
          {error && (
            <p role="alert" className="notice">
              {error}
            </p>
          )}
          {agent && (missingAgent || (scopedList && group.lost)) ? (
            <ListPage
              headline={missingTitle}
              summary={!missingAgent && scopedList ? missingPlacesSummary : missingSummary}
              toolbar={scopedList ? { navigation } : undefined}
            >
              <MissingReturn workspace={agent.id} places={!missingAgent && scopedList} />
            </ListPage>
          ) : agent && scopedList ? (
            <ListPage headline={group.ready ? (worksPage ? "工作" : "工作流") : null}
              toolbar={{
                navigation,
                context: group.place?.name,
                action: <Action onClick={() => navigate(group.path("messages"))}>返回{group.place?.name || "会话"}</Action>,
              }}
              detail={groupRun?.run && <RunDetails agent={agent.id} target={groupRun.run} works={[]} context={groupRun.title}
                  close={() => navigate(group.path("works", undefined, group.cursor))}
                  onExpired={refreshIdentity} now={Date.now()} />}>
              {group.failure ? (
                <p role="alert">暂时无法读取群内记录。 <DirectoryRetry read={group.failure} /></p>
              ) : !group.ready ? <PlaceLoading /> : <>
                <GroupListRows list={group} section={worksPage ? "works" : "workflows"} navigate={navigate} />

              </>}
            </ListPage>
          ) : agent && directoryRoute ? (
            placeId !== null ? (
              <ConversationPage>
                <PlaceView
                  key={viewer.email + "/" + agent.id + "/" + placeId}
                  viewer={viewer.email}
                  agent={agent.id}
                  placeId={placeId}
                  onPlace={setOpenPlace}
                  navigate={navigate}
                  navigation={navigation}
                  expired={refreshIdentity}
                  unavailable={() => openDirectory()}
                  recent={{
                    items: recentItems,
                    hasData: Boolean(recent.data),
                    generation: recent.generation,
                    status: recent.status,
                    retrying: recent.retrying,
                    retry: recent.retry,
                  }}
                  renderGroup={(place, fallback) => (
                    <GroupRoom place={place} fallback={fallback} agent={agent.id} name={agent.name}
                      viewer={viewer.email} params={params} navigation={navigation}
                      navigate={navigate} expired={refreshIdentity} />
                  )}
                />
              </ConversationPage>
            ) : (
              <ListPage
                aria-labelledby="workspace-title"
                headline={directoryHeadline}
                summary={directorySummary}
                contentClassName="work-list-rows"
              >
                {searchTerm && directory.data && !rooms.length && (
                  <p className="detail-note">本页没有匹配的会话。</p>
                )}
                {!searchTerm && directory.data && !rooms.length && !directory.status && !directory.data.incomplete && (
                  <p className="detail-note">
                    {directory.data.canContinue
                      ? directoryChannel === "github"
                        ? "还没找到可查看的仓库，可以继续查找。"
                        : directoryChannel === "webhook"
                          ? "还没找到可查看的来源，可以继续查找。"
                          : "还没找到可查看的会话，可以继续查找。"
                      : directoryChannel === "github"
                        ? "这里还没有可查看的仓库。"
                        : directoryChannel === "webhook"
                          ? "这里还没有可查看的来源。"
                          : "这里还没有可查看的会话。"}
                  </p>
                )}
                {rooms.map((room) => (
                  <ListRow
                    key={room.path}
                    title={room.name}
                    note={room.channelName}
                    href={room.path}
                    onOpen={() => navigate(room.path)}
                  />
                ))}
                {!directory.data && !directory.status && <p role="status">正在读取会话…</p>}
                {directory.data?.canContinue && !directory.data.nextCursor && (
                  <Action onClick={() => params.has("continue") && !directoryCursor ? directory.retry()
                    : navigate(placePath(base, undefined, undefined, directoryChannel) + "&continue=1" + (searchTerm ? "&" + new URLSearchParams({q:searchTerm}) : ""))}>继续查找</Action>
                )}
                {/* The large-group line belongs to Feishu groups: the full directory and the Feishu one. */}
                <DirectoryScope read={directory} omitLargeGroupNotice={!!directoryChannel && directoryChannel !== "feishu_group"} />
                <DirectoryNotice
                  read={directory}
                  cursor={directoryCursor}
                  first={() => openDirectory()}
                  next={openDirectory}
                />
              </ListPage>
            )
          ) : agent && tracePage ? (
            <TracePage>
              <RunTrace key={viewer.email + "/" + agent.id + "/" + route.id + "/" + (params.get("scope") ?? "")} agent={agent.id} turn={route.id!}
                scope={params.get("scope") ?? ""} onExpired={refreshIdentity}
                back={() => (history.state?.trace ? history.back() : navigate("/a/" + agent.id))} />
            </TracePage>
          ) : agent && workflowsPage ? (
            <Workflows
              key={viewer.email + "/" + agent.id}
              agent={agent.id}
              id={route.id}
              params={params}
              navigate={navigate}
              onExpired={refreshIdentity}
              works={works}
            />
          ) : agent && channelSettings ? (
            <FormPage
              aria-labelledby={channelReady ? undefined : "workspace-title"}
              headline={channelReady ? managedChannel!.display_name : undefined}
              summary={channelReady ? `查看${managedChannel!.display_name}渠道状态与账号关联配置。` : undefined}
              contentClassName="workspace-settings-page"
            >
              {channelReady ? <OAuthChannelSettings channel={managedChannel!} config={configuration.data!} /> :
                channelMissing ? <MissingPage workspace={agent.id} /> :
                configuration.error ? <PanelRow title="现在查不了，请稍后再试。" action={<Button onClick={configuration.refresh}>再查一次</Button>} /> :
                <p role="status">正在读取渠道设置…</p>}
            </FormPage>
          ) : agent && githubSettings ? (
            <GitHubSettings
              name={agent.name}
              key={viewer.email + "/" + agent.id}
              agent={agent.id}
              onExpired={refreshIdentity}
              navigate={navigate}
              params={params}
            />
          ) : agent && toolsSettings ? (
            <FormPage
              headline="外部工具"
              summary={`为 ${agent.name} 接入外部 MCP 工具；接入前可先测试连接并核对每个工具的风险分级。`}
              contentClassName="workspace-settings-page"
            >
              <ExternalTools
                key={viewer.email + "/" + agent.id}
                agent={agent.id}
                name={agent.name}
                canManage={canManage}
                onExpired={refreshIdentity}
              />
            </FormPage>
          ) : agent && authorizations ? (
            <MyAuthorizations
              configuredChannels={channelNames}
              name={agent.name}
              key={viewer.email + "/" + agent.id}
              agent={agent.id}
              onExpired={refreshIdentity}
              navigate={navigate}
              id={route.id}
            />
          ) : settingsHome || accountSettings ? (
            <FormPage
              headline={accountSettings ? "账号" : agent ? "工作台概览" : "我的账号"}
              summary={
                accountSettings
                  ? "管理聊天账号关联与当前登录状态。"
                  : agent
                    ? `管理 ${agent.name} 的渠道能力、成员与个人账号。`
                    : "管理当前登录账号与工作台入口。"
              }
              contentClassName="workspace-settings-page"
            >
              {agent && !accountSettings && (
                <Panel title="工作台">
                  <PanelRow
                    title="GitHub"
                    description="查看仓库里可用的操作"
                    action={
                      <Button variant="quiet" onClick={() => navigate("/a/" + agent.id + "/settings/github")}>
                        能用什么<Glyph inline icon={IconChevronRight} />
                      </Button>
                    }
                  />
                  <PanelRow
                    title="外部工具"
                    description="接入并管理外部 MCP 工具与风险分级"
                    action={
                      <Button variant="quiet" onClick={() => navigate("/a/" + agent.id + "/settings/tools")}>
                        {canManage ? "管理外部工具" : "查看外部工具"}<Glyph inline icon={IconChevronRight} />
                      </Button>
                    }
                  />
                  {managedChannel && (
                    <PanelRow
                      title={managedChannel.display_name}
                      description={`查看${managedChannel.display_name}账号授权与应用配置。`}
                      action={
                        <Button
                          variant="quiet"
                          onClick={() => navigate("/a/" + agent.id + "/settings/channels/" + managedChannel.id)}
                        >
                          查看渠道设置<Glyph inline icon={IconChevronRight} />
                        </Button>
                      }
                    />
                  )}
                  {canManage && oauthChannel && configuration.error && configuration.status !== 403 && configuration.status !== 404 && (
                    <PanelRow
                      title={oauthChannel.display_name}
                      description="暂时无法读取渠道设置。"
                      action={<Button onClick={configuration.refresh}>再查一次</Button>}
                    />
                  )}
                  {canManage && (
                    <PanelRow
                      title="成员"
                      description="管理成员及邀请"
                      action={
                        <Button variant="quiet" onClick={() => navigate("/a/" + agent.id + "/settings/members")}>
                          管理成员<Glyph inline icon={IconChevronRight} />
                        </Button>
                      }
                    />
                  )}
                </Panel>
              )}
              {accountSettings && agent && oauthChannel && !validCallback && <Panel inset title="账号关联"><PanelRow title="这次关联请求已过期。" action={<Button onClick={() => navigate(base + "/settings/account", true)}>重新开始关联</Button>} /></Panel>}
              {accountSettings && agent && oauthChannel && validCallback && <OAuthIdentity
                key={viewer.email + "/" + agent.id + "/" + (params.get("identity_attempt") ?? "")}
                channel={oauthChannel} agent={agent.id} onExpired={refreshIdentity} attempt={params.get("identity_attempt")} navigate={navigate}
                onLinkChanged={ownIdentity.refresh} />}
              {accountSettings && agent && !oauthChannel && (
                <ChatIdentityPanel
                  configuredChannels={channelNames}
                  key={agent.id}
                  agent={agent.id}
                  name={agent.name}
                  focus={params.get("section") === "identity"}
                  onExpired={refreshIdentity}
                />
              )}
              <Panel
                inset={!!(accountSettings && oauthChannel)}
                title={accountSettings ? (oauthChannel ? "登录" : "账号") : "个人与账号"}
              >
                {agent && !accountSettings && (
                  <PanelRow
                    title="我的授权"
                    description="查看和撤销个人授权"
                    action={
                      <Button
                        variant="quiet"
                        onClick={() => navigate("/a/" + agent.id + "/settings/authorizations")}
                      >
                        查看授权<Glyph inline icon={IconChevronRight} />
                      </Button>
                    }
                  />
                )}
                <PanelRow
                  title={viewer.email}
                  description="当前登录账号"
                  action={
                    <Button variant="quiet" onClick={() => navigate("/account/agents")}>
                      我的 agent<Glyph inline icon={IconChevronRight} />
                    </Button>
                  }
                />
                <PanelRow
                  title="退出当前账号"
                  description="退出后需要重新使用 Google 账号登录。"
                  action={
                    <Button disabled={busy} onClick={logout}>
                      退出登录
                    </Button>
                  }
                />
              </Panel>
            </FormPage>
          ) : agent ? (
            membersPage ? (
              canManage ? (
                <Members
                  key={agent.id}
                  agent={agent.id}
                  role={agent.role}
                  viewerEmail={viewer.email}
                  onExpired={refreshIdentity}
                />
              ) : (
                <FormPage aria-labelledby="workspace-title">
                  <p>只有所有者和管理员可以打开成员管理页。</p>
                  <Button onClick={() => navigate("/a/" + agent.id)}>
                    返回对话
                  </Button>
                </FormPage>
              )
            ) : worksPage ? (
              workId ? (
                <WorkView
                  key={agent.id + "/" + workId}
                  agent={agent.id}
                  id={workId}
                  navigation={navigation}
                  pane={pane}
                  selectPane={(value) =>
                    navigate(
                      path +
                        (value === "链路"
                          ? "?view=trace"
                          : value === "工作台"
                            ? "?view=bench"
                            : ""),
                      true,
                    )
                  }
                  all={allWorks}
                  chat={() => navigate("/a/" + agent.id)}
                  onExpired={refreshIdentity}
                />
              ) : (
                <ListPage aria-labelledby="workspace-title" headline={workList.headline} summary={workList.summary}
                  workspaceToolbar={<WorkspaceToolbar navigation={navigation} title={pageTitle} locationOnly={pageHasHeading} />}
                  detail={workList.detail}>
                  {workList.content}
                </ListPage>
              )
            ) : null
          ) : (
            <section className="page">
              {!viewer.agents.length && <p>请让管理员添加你的 Gmail，或打开所有者邀请链接。</p>}
              {viewer.agents.map((a) => (
                <Action className="agent-row" key={a.id} onClick={() => navigate("/a/" + a.id)}>
                  <img src={avatar} alt="" />
                  {a.name} <small>{roleName[a.role]}</small>
                </Action>
              ))}
            </section>
          )}
          {agent && !missingAgent && (
            <ConversationPage hidden={!privateChat}>
              <Conversation
                key={viewer.email + "/" + agent.id}
                agent={agent}
                active={privateChat}
                target={
                  privateChat && params.get("turn") && params.get("scope")
                    ? { turn_id: params.get("turn")!, scope: params.get("scope")! }
                    : undefined
                }
                openRun={(run) => {
                  const next = new URLSearchParams({ turn: run.turn_id, scope: run.scope });
                  navigate("/a/" + agent.id + "?" + next, !!params.get("turn"), {
                    fromConversation: !params.get("turn") || history.state?.fromConversation,
                  });
                }}
                openRepository={(run, repository) =>
                  navigate(
                    "/a/" +
                      agent.id +
                      "/settings/github?" +
                      new URLSearchParams({ repository, turn: run.turn_id, scope: run.scope }),
                  )
                }
                closeRun={() =>
                  history.state?.fromConversation
                    ? history.back()
                    : navigate("/a/" + agent.id, true)
                }
                workReceipt={params.get("receipt") ?? undefined}
                openReceipt={(id) => navigate("/a/" + agent.id + "?" + new URLSearchParams({receipt:id}), false, {fromConversation:true})}
                onExpired={refreshIdentity}
                works={works}
                openWork={openWork}
              />
            </ConversationPage>
          )}
        </main>
        </WorkspaceChannels.Provider>
        </LinkedWorkPolling.Provider>
        </WorkspaceNavigation.Provider>
      </div>
    </Dialog.Root>
  );
}
