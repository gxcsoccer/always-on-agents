import { useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { Dialog, DropdownMenu } from "radix-ui";
import {
  ArrowLeft,
  Settings,
  LayoutGrid,
  ListTodo,
  Check,
  ChevronDown,
  MessageSquare,
  Users,
  PanelLeftClose,
  PanelLeftOpen,
  Menu,
  X,
  LogOut,
} from "lucide-react";
import avatar from "../../../brand/avatars-blob/png/manbo.png";
import "../../../brand/spec/moon.css";
import "./style.css";
import "./components/components.css";
import { Chat, type Message } from "./Chat";
import { Members, roleName } from "./Members";
import type { MemberRole } from "../../../src/web/member-types";
import { Login } from "./Login";
import { api, ApiError } from "./api";

import { WorkStatusIcon } from "./components/WorkStatus";
import { OverflowTitle } from "./components/OverflowTitle";
import { IconButton } from "./components/IconButton";
import { WorkList } from "./WorkPage";
import { WorkView, useWorkFeed } from "./WorkFeed";
import { updatedLabel, WORK_PAGE_SIZE, type WorkSummary } from "./work";

type Agent = { id: string; name: string; role: MemberRole };
interface Viewer {
  email: string;
  agents: Agent[];
}
interface Page {
  messages: Message[];
  more: boolean;
}
const cursor = (m: Message) => String(m.seq);
const failure = (e: unknown) => (e instanceof Error ? e.message : "连接中断，请重试。");

function Conversation({
  agent,
  onExpired,
  works,
  openWork,
  active,
  allWorks,
}: {
  agent: Agent;
  active: boolean;
  allWorks: () => void;
  onExpired: () => void;
  works: WorkSummary[];
  openWork: (id: string) => void;
}) {
  const [messages, setMessages] = useState<Message[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [older, setOlder] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [error, setError] = useState("");
  const latest = useRef<Message | undefined>(undefined);
  const [retry, setRetry] = useState(0);
  const url = `agents/${encodeURIComponent(agent.id)}/messages`;
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let reading = false;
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
  async function earlier() {
    if (!messages.length || loadingOlder) return;
    setLoadingOlder(true);
    try {
      const page = await api<Page>(url + "?before=" + cursor(messages[0]));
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
          {error} <button onClick={() => setRetry((i) => i + 1)}>重试</button>
        </div>
      )}
      {loaded ? (
        <Chat
          active={active}
          allWorks={allWorks}
          works={works}
          openWork={openWork}
          name={agent.name}
          avatar={avatar}
          messages={messages}
          older={
            older && (
              <button className="older" disabled={loadingOlder} onClick={earlier}>
                加载更早的消息
              </button>
            )
          }
          send={async (text, id, replyTo) => {
            try {
              await api(url, { text, id, replyTo });
              setRetry((i) => i + 1);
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
function App() {
  const [invite, setInvite] = useState(readInvite);
  const [viewer, setViewer] = useState<Viewer | null | undefined>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [address, setAddress] = useState(location.pathname + location.search);
  const [path, query] = address.split("?");
  const requestedPage = Number(new URLSearchParams(query).get("page"));
  const view = new URLSearchParams(query).get("view");
  const pane = view === "trace" ? "链路" : view === "bench" ? "工作台" : "过程";
  const listPage = Number.isSafeInteger(requestedPage) && requestedPage > 0 ? requestedPage : 0;
  const [collapsed, collapse] = useState(false);
  const [drawer, openDrawer] = useState(false);
  const navigate = (to: string, replace = false) => {
    if (location.pathname + location.search !== to) {
      if (replace) history.replaceState(null, "", to);
      else history.pushState(null, "", to);
    }
    setAddress(to);
    openDrawer(false);
  };
  useEffect(() => {
    const back = () => {
      setAddress(location.pathname + location.search);
      openDrawer(false);
    };
    window.addEventListener("popstate", back);
    return () => window.removeEventListener("popstate", back);
  }, []);
  const load = useCallback(async () => {
    try {
      setViewer(await api<Viewer>("session"));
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
  const route =
    /^\/a\/([a-z0-9-]+)(\/(?:settings\/)?members|\/works(?:\/([a-f0-9-]{36}))?)?\/?$/.exec(path);
  const agent = viewer?.agents.find((a) => a.id === route?.[1]);
  const membersPage = route?.[2]?.endsWith("/members") ?? false;
  const worksPage = route?.[2]?.startsWith("/works") ?? false;
  const workId = route?.[3];
  const feed = useWorkFeed<{ works: WorkSummary[] }>(
    agent && !membersPage
      ? "agents/" +
          agent.id +
          "/works" +
          (worksPage && !workId && listPage ? "?page=" + listPage : "")
      : null,
    refreshIdentity,
  );
  const works = feed.data?.works ?? [];
  const openWork = (id: string) => navigate("/a/" + agent!.id + "/works/" + encodeURIComponent(id));
  const allWorks = () => navigate("/a/" + agent!.id + "/works");
  const setListPage = (page: number) =>
    navigate("/a/" + agent!.id + "/works" + (page ? "?page=" + page : ""));
  const canManage = agent?.role === "owner" || agent?.role === "admin";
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
      <main className="center">
        <p role="status">{error || "正在打开工作台…"}</p>
        {error && (
          <button className="secondary" onClick={load}>
            重试
          </button>
        )}
      </main>
    );
  if (viewer === null) return <Login signedIn={load} />;
  if (invite)
    return (
      <main className="center">
        <section className="single">
          <img src={avatar} alt="" />
          <h1>接受工作台邀请</h1>
          <p>你将用 {viewer.email} 成为受邀 agent 的所有者。</p>
          {error && <p role="alert">{error}</p>}
          <button
            className="primary"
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
          </button>{" "}
          <button onClick={logout}>切换账号</button>
          <p>
            <button
              onClick={() => {
                sessionStorage.removeItem(inviteKey);
                setInvite(null);
                setError("");
                navigate("/");
              }}
            >
              返回工作台
            </button>
          </p>
        </section>
      </main>
    );
  const menu = (trigger: React.ReactNode, items: React.ReactNode, label: string) => (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger className="menu-trigger" aria-label={label}>
        {trigger}
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content className="menu" sideOffset={6}>
          {items}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
  const side = (compact: boolean) => (
    <>
      {agent && membersPage && canManage && (
        <button
          className="nav settings-back"
          aria-label="回到工作"
          onClick={() => navigate("/a/" + agent.id)}
        >
          <ArrowLeft size={16} />
          {!compact && "回到工作"}
        </button>
      )}
      {agent && membersPage && canManage && !compact && (
        <strong className="settings-title">设置</strong>
      )}
      <div className={"side-top" + (membersPage && canManage ? " settings-agent" : "")}>
        {menu(
          <>
            <img src={avatar} alt="" />
            {!compact && (
              <>
                <span className="agent-identity">
                  <strong>{agent?.name || "我的 agent"}</strong>
                  {agent && !membersPage && <small>{roleName[agent.role]}</small>}
                </span>
                <ChevronDown size={14} />
              </>
            )}
          </>,
          viewer.agents.map((a) => (
            <DropdownMenu.Item key={a.id} onSelect={() => navigate("/a/" + a.id)}>
              <img className="menu-avatar" src={avatar} alt="" />
              <span>{a.name}</span>
              {a.id === agent?.id && <Check size={14} aria-label="当前 agent" />}
            </DropdownMenu.Item>
          )),
          "切换 agent",
        )}
      </div>
      {agent && (!membersPage || !canManage) && (
        <button
          className={"nav" + (!membersPage && !worksPage ? " selected" : "")}
          aria-label="对话"
          aria-current={!membersPage && !worksPage ? "page" : undefined}
          onClick={() => navigate("/a/" + agent.id)}
        >
          <MessageSquare size={16} />
          {!compact && "对话"}
        </button>
      )}
      {agent && !membersPage && (
        <>
          {!compact && works.length > 0 && (
            <div className="side-work">
              <div className="work-group">
                <span>工作</span>
                {works.some((w) => w.needsMe) && (
                  <small className="attention">
                    {works.filter((w) => w.needsMe).length} 件需要你
                  </small>
                )}
              </div>
              {works.slice(0, WORK_PAGE_SIZE).map((w) => (
                <div key={w.id}>
                  <button
                    title={w.title + " · " + w.state}
                    aria-label={w.title + "，" + w.state}
                    aria-current={workId === w.id ? "page" : undefined}
                    onClick={() => openWork(w.id)}
                  >
                    <WorkStatusIcon work={w} />
                    <OverflowTitle text={w.title} />
                    <small className={w.needsMe ? "attention" : undefined}>
                      {w.needsMe ? w.state : updatedLabel(w.updatedAt)}
                    </small>
                  </button>
                </div>
              ))}
            </div>
          )}
          <button
            className={"nav" + (worksPage && !workId ? " selected" : "")}
            onClick={allWorks}
            aria-current={worksPage && !workId ? "page" : undefined}
            aria-label="全部工作"
          >
            <ListTodo size={16} />
            {!compact && (
              <>全部工作{feed.data && <small className="nav-count">{works.length}</small>}</>
            )}
          </button>
        </>
      )}
      {agent && canManage && membersPage && (
        <>
          <button
            className="nav selected"
            aria-label="成员"
            aria-current="page"
            onClick={() => navigate("/a/" + agent.id + "/settings/members")}
          >
            <Users size={16} />
            {!compact && "成员"}
          </button>
          {!compact && <span className="settings-group">账号</span>}
          <button
            className="nav"
            aria-label="我的 agent"
            onClick={() => navigate("/account/agents")}
          >
            <LayoutGrid size={16} />
            {!compact && "我的 agent"}
          </button>
        </>
      )}
      <div className="side-bottom">
        {menu(
          <>
            <span className="user-avatar">{viewer.email[0].toUpperCase()}</span>
            {!compact && <span>{viewer.email}</span>}
          </>,
          <>
            <DropdownMenu.Item onSelect={() => navigate("/account/agents")}>
              我的 agent
            </DropdownMenu.Item>
            <DropdownMenu.Item onSelect={logout}>
              <LogOut size={14} />
              退出登录
            </DropdownMenu.Item>
          </>,
          "账号菜单",
        )}
        {agent && canManage && !membersPage && (
          <IconButton
            className="icon"
            label="设置"
            onClick={() => navigate("/a/" + agent.id + "/settings/members")}
          >
            <Settings size={16} />
          </IconButton>
        )}
        {!drawer && (
          <IconButton
            className="icon"
            label={compact ? "展开侧栏" : "收起侧栏"}
            onClick={() => collapse(!compact)}
          >
            {compact ? <PanelLeftOpen size={16} /> : <PanelLeftClose size={16} />}
          </IconButton>
        )}
      </div>
    </>
  );
  return (
    <div className={"shell" + (collapsed ? " collapsed" : "")}>
      <aside className="sidebar" aria-label="导航">
        {side(collapsed)}
      </aside>
      <main className="workspace">
        <Dialog.Root open={drawer} onOpenChange={openDrawer}>
          <Dialog.Trigger className="mobile-toggle" aria-label="打开导航">
            <Menu size={17} />
          </Dialog.Trigger>
          <Dialog.Portal>
            <Dialog.Overlay className="overlay" />
            <Dialog.Content className="drawer">
              <Dialog.Title className="sr-only">工作台导航</Dialog.Title>
              <Dialog.Description className="sr-only">切换 agent 或管理账号</Dialog.Description>
              <Dialog.Close className="drawer-close" aria-label="关闭导航">
                <X size={16} />
              </Dialog.Close>
              {side(false)}
            </Dialog.Content>
          </Dialog.Portal>
        </Dialog.Root>
        {error && (
          <p role="alert" className="notice">
            {error}
          </p>
        )}
        {agent ? (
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
              <section className="page">
                <h1>成员管理</h1>
                <p>只有所有者和管理员可以打开成员管理页。</p>
                <button className="secondary" onClick={() => navigate("/a/" + agent.id)}>
                  返回对话
                </button>
              </section>
            )
          ) : worksPage ? (
            workId ? (
              <WorkView
                key={agent.id + "/" + workId}
                agent={agent.id}
                id={workId}
                pane={pane}
                selectPane={(value) =>
                  navigate(
                    path +
                      (value === "链路" ? "?view=trace" : value === "工作台" ? "?view=bench" : ""),
                    true,
                  )
                }
                all={allWorks}
                chat={() => navigate("/a/" + agent.id)}
                onExpired={refreshIdentity}
              />
            ) : feed.data ? (
              <>
                {feed.error && (
                  <p className="notice" role="alert">
                    {feed.error} <button onClick={feed.refresh}>重试</button>
                  </p>
                )}
                <WorkList
                  chat={() => navigate("/a/" + agent.id)}
                  rows={works}
                  page={listPage}
                  changePage={setListPage}
                  open={openWork}
                />
              </>
            ) : (
              <div className="loading" role="status">
                {feed.error || "正在读取工作…"}{" "}
                {feed.error && <button onClick={feed.refresh}>重试</button>}
              </div>
            )
          ) : null
        ) : (
          <section className="page">
            <h1>{path.startsWith("/a/") ? "无法打开此 agent" : "我的 agent"}</h1>
            {!viewer.agents.length && <p>请让管理员添加你的 Gmail，或打开所有者邀请链接。</p>}
            {viewer.agents.map((a) => (
              <button className="agent-row" key={a.id} onClick={() => navigate("/a/" + a.id)}>
                <img src={avatar} alt="" />
                {a.name} <small>{roleName[a.role]}</small>
              </button>
            ))}
          </section>
        )}
        {agent && (
          <div className="conversation-pane" hidden={membersPage || worksPage}>
            <Conversation
              key={viewer.email + "/" + agent.id}
              agent={agent}
              active={!membersPage && !worksPage}
              allWorks={allWorks}
              onExpired={refreshIdentity}
              works={works}
              openWork={openWork}
            />
          </div>
        )}
      </main>
    </div>
  );
}
createRoot(document.getElementById("root")!).render(<App />);
