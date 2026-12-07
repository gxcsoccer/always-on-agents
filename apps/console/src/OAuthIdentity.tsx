import { useEffect, useRef, useState } from "react";
import { Popover } from "radix-ui";
import type { WebIdentityResponse } from "../../../src/person-identity";
import { calendarDateTime } from "./work";
import { identityGeneration } from "./chat-identity";
import { api, apiResponse, ApiError } from "./api";
import { Action, Button, IconButton, Input, Panel, PanelRow, PanelValue, StatusWord } from "./ui";
import { OverlaySurface } from "./ui/Surface";
import { Glyph, IconCheck, IconCopy } from "./ui/icons";
import "./ChatIdentityPanel.css";

export type LinkingChannel = { id: string; display_name: string; linking?: "oauth" | "code" };
export type ChannelConfig = {
  redirect_uri: string;
  installed: boolean;
  delivery?: { connected: boolean | null; observed_at: number | null };
};
type Confirmation = {
  ok: true; state: "confirmation"; channel: string; web_account: string; chat_account: string;
  chat_avatar_url?: string | null; chat_second_name?: string | null; private_history: boolean; history_available?: boolean; scope: string[];
};
const refusal = {
  expired: "这次关联请求已过期。",
  session: "请在发起关联的浏览器会话中打开账号设置。",
  organization: "这个聊天账号无法用于当前工作台。",
  conflict: "这个聊天账号暂时无法关联。",
  limited: "关联请求过于频繁，请稍后再试。",
  not_ready: "这个工作台的聊天渠道还没准备好，请稍后再试。",
} as const;
type View = { state: "loading" | "none" | "suspended" } |
  { state: "temporarily_unconfirmed"; history?: boolean; generation?: number; name?: string | null; time?: number | null } |
  { state: "linked"; name: string; time?: number | null; generation?: number; history?: boolean } |
  { state: "confirmation"; record: Confirmation } | { state: "error"; message: string };

function accountError(error: unknown) {
  const code = error instanceof ApiError ? error.code ?? "" : "";
  return Object.hasOwn(refusal, code) ? refusal[code as keyof typeof refusal] : "暂时无法读取账号关联。";
}

function channelAvatar(value: string | null | undefined) {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.port && !url.username && !url.password ? url.href : undefined;
  } catch { return undefined; }
}

function historyDescription(channel: string, name: string) {
  return `开启后，可以在网页里查看你在${channel}私聊中的消息，${name}在两边都能参考最近的对话。`;
}

function ConfirmationCard({ record, channel, name, busy, confirm, cancel }: {
  record: Confirmation; channel: string; name: string; busy: boolean; confirm: (history: boolean) => void; cancel: () => void;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { heading.current?.focus(); }, []);
  const [history, setHistory] = useState(false);
  const [avatarFailed, setAvatarFailed] = useState(false);
  const avatar = channelAvatar(record.chat_avatar_url);
  return <div className="identity-step">
    <h3 tabIndex={-1} ref={heading}>确认关联这两个账号？</h3>
    <PanelValue label="网页账号" value={record.web_account} />
    <PanelValue label={channel + "账号"} value={<span className="aoa-panel__title" style={{ alignItems: "center", flexWrap: "wrap" }}>
      <span className="aoa-avatar" aria-hidden="true">
        {avatar && !avatarFailed ? <img src={avatar} alt="" width={24} height={24} referrerPolicy="no-referrer" onError={() => setAvatarFailed(true)} /> : Array.from(record.chat_account)[0]}
      </span>
      {record.chat_account}{record.chat_second_name && <small>{record.chat_second_name}</small>}
    </span>} />
    <p style={{ color: "var(--aoa-ink)" }}>请确认这是你本人的{channel}账号。</p>
    <p>关联后，这里会显示你在{channel}中的授权和工作流。你可以撤销自己的授权、停止自己的工作流。{!record.history_available && "私聊记录不会显示。"}</p>
    {record.history_available && <label style={{display:"flex",alignItems:"baseline",gap:"var(--aoa-space-2)"}}><Input insideLabel type="checkbox" style={{height:"auto",width:"auto"}} checked={history} disabled={busy} onChange={e=>setHistory(e.target.checked)} />
      <span>共享我的{channel}私聊记录<br/><small>{historyDescription(channel, name)}包括关联前仍保留的消息。你可以随时关闭。</small></span></label>}
    <div className="identity-actions"><Button variant="primary" disabled={busy} onClick={()=>confirm(history)}>确认关联</Button><Button variant="quiet" disabled={busy} onClick={cancel}>取消</Button></div>
  </div>;
}

function Unlink({ name, channel, busy, submit }: { name: string; channel: string; busy: boolean; submit: () => void }) {
  const submitted = useRef(false);
  return <Popover.Root><Popover.Trigger asChild><Button disabled={busy}>解除关联</Button></Popover.Trigger>
    <Popover.Portal><OverlaySurface><Popover.Content className="aoa-menu identity-step" align="end" sideOffset={4} collisionPadding={12} aria-label="解除账号关联"
      onCloseAutoFocus={event => {
        if (submitted.current) event.preventDefault();
        submitted.current = false;
      }}>
      <h3>解除{channel}账号关联？</h3>
      <p>解除后，你将无法从这个网页账号查看「{name}」在{channel}中的授权和工作流。已有授权和工作流会保留。</p>
      <div className="identity-actions"><Popover.Close asChild><Button>取消</Button></Popover.Close>
        <Popover.Close asChild><Button variant="danger" onClick={() => { submitted.current = true; submit(); }}>确认解除关联</Button></Popover.Close></div>
    </Popover.Content></OverlaySurface></Popover.Portal>
  </Popover.Root>;
}

export function OAuthIdentity({ agent, name, channel, attempt, navigate, onExpired }: {
  agent: string; name: string; channel: LinkingChannel; attempt: string | null; navigate: (url: string, replace?: boolean) => void; onExpired?: () => void;
}) {
  const [view, setView] = useState<View>({ state: "loading" });
  const [busy, setBusy] = useState(false);
  const [revision, refresh] = useState(0);
  const request = useRef<AbortController | null>(null);
  const retryStartAt = useRef<number | null>(null);
  const navigationTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [notice, setNotice] = useState("");
  const result = useRef<HTMLParagraphElement>(null);
  const errorMessage = view.state === "error" ? view.message : notice;
  useEffect(() => { if (errorMessage) result.current?.focus(); }, [errorMessage]);
  function resumeStart() {
    if (retryStartAt.current === null || document.hidden || Date.now() < retryStartAt.current) return;
    clearTimeout(navigationTimer.current);
    retryStartAt.current = null;
    setBusy(false);
    setNotice("授权页没有打开，可以再点一次关联。");
  }
  const accountPage = "/a/" + encodeURIComponent(agent) + "/settings/account";
  const identity = "agents/" + encodeURIComponent(agent) + "/identity";
  const oauth = identity + "/oauth/" + encodeURIComponent(channel.id) + "/";
  const title = channel.display_name + "账号";
  useEffect(() => {
    const controller = new AbortController();
    request.current = controller;
    retryStartAt.current = null;
    setBusy(false);
    setNotice("");
    setView({ state: "loading" });
    let retry: ReturnType<typeof setTimeout> | undefined;
    async function read() {
      if (attempt) {
        const record = await api<Confirmation>(oauth + "confirmation?" + new URLSearchParams({ attempt }), undefined, controller.signal);
        if (controller.signal.aborted) return;
        if (!record.ok || record.state !== "confirmation" || record.channel !== channel.id || record.private_history !== false ||
          !record.web_account || !record.chat_account || !Array.isArray(record.scope) || record.scope.length !== 2 ||
          !record.scope.includes("authorizations") || !record.scope.includes("workflows")) throw new Error("Unexpected confirmation");
        setView({ state: "confirmation", record });
      } else {
        const { data, headers } = await apiResponse<WebIdentityResponse>(identity, undefined, controller.signal);
        if (controller.signal.aborted) return;
        if (data.linking !== "available") throw new Error("Identity unavailable");
        const link = data.link;
        if (link?.state === "linked") {
          const generation = identityGeneration(headers.get("ETag"));
          setView({ state: "linked", name: link.display_name || title, time: link.linked_at,
            generation,history:link.private_history });
        } else if (link?.state === "temporarily_unconfirmed") {
          setView({ state: link.state, name: link.display_name, time: link.linked_at, history: link.private_history, generation:identityGeneration(headers.get("ETag")) });
          retry = setTimeout(check, 30_000);
        } else if (link?.state === "pending" || link?.state === "none") {
          setView({ state: "none" });
        } else if (link?.state === "suspended") setView({ state: link.state });
        else throw new Error("Unknown identity state");
      }
    }
    function check() {
      void read().catch(error => {
        if (controller.signal.aborted) return;
        if (error instanceof ApiError && error.status === 401) onExpired?.();
        setView({ state: "error", message: accountError(error) });
      });
    }
    function onPageShow(event: PageTransitionEvent) {
      if (event.persisted) refresh(value => value + 1);
    }
    check();
    window.addEventListener("pageshow", onPageShow);
    window.addEventListener("focus", resumeStart);
    document.addEventListener("visibilitychange", resumeStart);
    return () => {
      clearTimeout(retry);
      clearTimeout(navigationTimer.current);
      window.removeEventListener("focus", resumeStart);
      document.removeEventListener("visibilitychange", resumeStart);
      window.removeEventListener("pageshow", onPageShow);
      controller.abort();
      request.current?.abort();
    };
  }, [oauth, identity, channel.id, title, attempt, revision, onExpired]);
  function historyChanged() {
    if (typeof BroadcastChannel === "undefined") {
      window.dispatchEvent(new CustomEvent("aoa-channel-history", { detail: agent }));
      return;
    }
    const changes = new BroadcastChannel("aoa-channel-history");
    changes.postMessage(agent);
    changes.close();
  }
  async function act(action: "start" | "confirm" | "cancel" | "unlink" | "history", history = false) {
    if (busy || retryStartAt.current !== null) return;
    setNotice("");
    setBusy(true);
    const controller = new AbortController();
    request.current?.abort();
    request.current = controller;
    try {
      if (action === "start") {
        const result = await api<{ok: boolean; authorize_url: string}>(oauth + action, {}, controller.signal);
        const url = new URL(result.authorize_url);
        const local = url.origin === location.origin && ["127.0.0.1", "localhost"].includes(url.hostname);
        if (!result.ok || url.username || url.password || (url.protocol !== "https:" && !local)) throw new Error("Invalid authorization destination");
        if (!controller.signal.aborted) {
          window.location.assign(url.href);
          const timeout = 12_000;
          retryStartAt.current = Date.now() + timeout;
          navigationTimer.current = setTimeout(resumeStart, timeout);
        }
      } else if (action === "history" && (view.state === "linked" || view.state === "temporarily_unconfirmed" && !history) && view.generation) {
        await api(identity + "/history", {generation:view.generation,enabled:history},controller.signal);
        historyChanged();
        if (!controller.signal.aborted) refresh(value => value + 1);
      } else if (action === "unlink" && view.state === "linked" && view.generation) {
        await api(identity + "/unlink", { generation: view.generation }, controller.signal);
        historyChanged();
        if (!controller.signal.aborted) refresh(value => value + 1);
      } else if ((action === "confirm" || action === "cancel") && attempt) {
        const result = await api<{ok: boolean; state: string}>(oauth + action, { attempt, ...(action === "confirm" && history && {private_history:true}) }, controller.signal);
        if (!result.ok || result.state !== (action === "cancel" ? "cancelled" : "linked")) throw new Error("Unexpected account status");
        if (action === "confirm" && history) historyChanged();
        if (!controller.signal.aborted) navigate(accountPage, true);
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        if (error instanceof ApiError && error.status === 401) onExpired?.();
        if (action === "unlink" && error instanceof ApiError && error.status === 412) refresh(value => value + 1);
        else if (action === "unlink" && (!(error instanceof ApiError) || error.status >= 500)) {
          setNotice("不确定有没有解除成功，请稍后刷新看看。");
        } else setView({ state: "error", message: accountError(error) });
      }
    } finally { if (!controller.signal.aborted && retryStartAt.current === null) setBusy(false); }
  }
  const hasStoredLink = view.state === "linked" || (view.state === "temporarily_unconfirmed" && (view.name || typeof view.time === "number"));
  return <Panel inset title="账号关联">
    {view.state === "loading" && <p className="identity-step" role="status">正在核对账号…</p>}
    {view.state === "none" && <PanelRow title={title} description="尚未关联" action={<Button disabled={busy} onClick={() => void act("start")}>关联{title}</Button>} />}

    {view.state === "suspended" && <PanelRow title="需要重新关联" description={channel.display_name + "那边的授权已失效。重新关联后，这里会恢复显示你的授权和工作流。"}
      action={<Button disabled={busy} onClick={() => void act("start")}>重新关联</Button>} />}
    {(view.state === "linked" || view.state === "temporarily_unconfirmed") && <PanelRow title={view.name || title}
      description={<>{hasStoredLink && <>已关联{title}{typeof view.time === "number" && Number.isFinite(view.time) &&
        <small> · {calendarDateTime(view.time)}</small>}</>}
        {view.state === "temporarily_unconfirmed" && <>{hasStoredLink && <br />}暂时无法确认你的{channel.display_name}账号，系统会自动重试，无需操作。</>}</>}
      action={view.state === "temporarily_unconfirmed" ? undefined : view.generation ? <Unlink name={view.name} channel={channel.display_name} busy={busy} submit={() => void act("unlink")} /> :
        <Button onClick={() => refresh(value => value + 1)}>重新核对关联</Button>} />}
    {(view.state === "linked" || view.state === "temporarily_unconfirmed" && view.history) && typeof view.history === "boolean" && view.generation && <PanelRow
      title={channel.display_name + "私聊记录"}
      description={view.history ? `在侧栏「${channel.display_name} → 私聊」中查看。${name}在两边都能参考最近的对话。` : historyDescription(channel.display_name, name) + "包括关联前仍保留的消息。"}
      action={<Button disabled={busy} onClick={() => void act("history",!view.history)}>{view.history ? "停止共享" : "同意共享"}</Button>} />}
    {view.state === "confirmation" && <ConfirmationCard name={name} record={view.record} channel={channel.display_name} busy={busy} confirm={choice => void act("confirm",choice)} cancel={() => void act("cancel")} />}
    {errorMessage && <p className="identity-problem" ref={result} role="alert" tabIndex={-1}>{errorMessage}</p>}
    {view.state === "error" && <div className="identity-actions"><Button variant="quiet" onClick={() => { if (attempt) navigate(accountPage, true); else refresh(value => value + 1); }}>重新开始关联</Button></div>}
  </Panel>;
}

export function OAuthChannelSettings({ channel, config }: { channel: LinkingChannel; config: ChannelConfig }) {
  const [copy, setCopy] = useState<"idle" | "copied" | "manual">("idle");
  useEffect(() => {
    if (copy === "idle") return;
    const timeout = setTimeout(() => setCopy("idle"), 2200);
    return () => clearTimeout(timeout);
  }, [copy]);
  const connected = config.delivery?.connected;
  return <>
    <Panel inset title="渠道状态">
      <div className="identity-step">
      {config.installed && <PanelValue label="安装状态" value="已安装" />}
      <PanelValue label="事件投递" value={<StatusWord level={connected === true ? undefined : "unsure"}>{connected === true && <Glyph inline icon={IconCheck} />}
        {connected === true ? "正常" : connected === false ? "异常" : "未知"}</StatusWord>} />
      {connected == null && <p>暂时无法确认事件是否送达。</p>}
      </div>
    </Panel>
    <Panel inset title="账号关联">
      <div className="identity-step">
        <h3>回调地址</h3>
        <p>将这个地址登记到{channel.display_name}开发者后台的应用重定向 URL 列表。</p>
        <div className="identity-code-row"><code style={{ font: "var(--aoa-type-code)", userSelect: "all", overflowWrap: "anywhere", flex: "1 1 12em" }}>{config.redirect_uri}</code>
          <IconButton icon={copy === "copied" ? IconCheck : IconCopy} label={copy === "copied" ? "已复制" : "复制"} onClick={async () => {
            try { await navigator.clipboard.writeText(config.redirect_uri); setCopy("copied"); }
            catch { setCopy("manual"); }
          }} /></div>
        <span className="sr-only" role="status">{copy === "copied" ? "已复制回调地址" : ""}</span>
        {copy === "manual" && <p role="status">请选中上方地址复制。</p>}
      </div>
    </Panel>
  </>;
}
