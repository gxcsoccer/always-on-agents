import { zhText } from "./zh-text";
import "./ChatIdentityPanel.css";
import { useCallback, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import type { WebIdentityResponse } from "../../../src/person-identity";
import type {
  IssueLinkCode,
  LinkChallenge,
  WebLinkRoutes,
} from "../../../src/person-links/web-contract";
import { api, ApiError, apiResponse } from "./api";
import {
  challengeView,
  chatChannelName,
  identityView,
  remainingTime,
  retryDelay,
  type IdentityView,
} from "./chat-identity";
import { Button, Dialog, Facts, Panel, PanelRow } from "./ui";

const pollInterval = 3000;
const finished = {
  expired: "关联码已过期",
  refused: "聊天端已拒绝关联",
  cancelled: "此次关联已取消",
};


async function readIdentity(path: string, signal: AbortSignal): Promise<IdentityView> {
  const read = async () => {
    const { data, headers } = await apiResponse<WebIdentityResponse>(path, undefined, signal);
    return identityView(data, headers.get("ETag"));
  };
  const view = await read();
  if (view !== "resume") return view;
  const current = challengeView(await api<LinkChallenge>(path + "/challenge", undefined, signal));
  if (current !== "refresh") return current;
  const refreshed = await read();
  return refreshed === "resume" ? { state: "error" } : refreshed;
}

export function ChatIdentityPanel({
  agent,
  name,
  focus,
  configuredChannels,
  onExpired,
}: {
  agent: string;
  name: string;
  focus: boolean;
  configuredChannels?: readonly string[];
  onExpired: () => void;
}) {
  const channel = chatChannelName(configuredChannels);
  const account = channel + "账号";
  const waiting = "等待你在" + channel + "里确认";
  const announcements: Partial<Record<IdentityView["state"], string>> = {
    ...finished,
    waiting: waiting + "。",
    awaiting_browser: channel + "端已确认，请核对" + account + "。",
    linked: "已关联" + account + "。",
  };
  const path = "agents/" + encodeURIComponent(agent) + "/identity";
  const [view, setView] = useState<IdentityView>({ state: "loading" });
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const [copyResult, setCopyResult] = useState<"copied" | "select">();
  const [now, setNow] = useState(Date.now);
  const request = useRef<AbortController | null>(null);
  const foreground = useRef(false);
  const pollNotBefore = useRef(0);
  const codeHeading = useRef<HTMLHeadingElement>(null);
  const section = useRef<HTMLDivElement>(null);
  const perform = useCallback(
    async (operation: (signal: AbortSignal) => Promise<IdentityView>, poll = false) => {
      if (request.current && !request.current.signal.aborted && (poll || foreground.current))
        return;
      request.current?.abort();
      const controller = new AbortController();
      request.current = controller;
      foreground.current = !poll;
      setBusy(!poll);
      if (!poll) {
        pollNotBefore.current = 0;
        setProblem("");
      }
      try {
        const result = await operation(controller.signal);
        if (!controller.signal.aborted) {
          setNow(Date.now());
          setView(result);
          if (!poll) setCopyResult(undefined);
          setProblem("");
        }
      } catch (error) {
        if (controller.signal.aborted) return;
        if (error instanceof ApiError && error.status === 401) {
          onExpired();
          return;
        }
        setProblem("");
        if (error instanceof ApiError && error.status === 429 && error.retryAt) {
          if (poll) {
            pollNotBefore.current = error.retryAt;
            setProblem("暂时无法核对关联进度，到时会自动重试。");
          } else {
            setView({ state: "locked", retryAt: error.retryAt });
          }
        } else if (error instanceof ApiError && error.status === 410) {
          setView({ state: "expired" });
        } else if (
          error instanceof ApiError &&
          (error.message === "refused" || error.message === "cancelled")
        ) {
          setView({ state: error.message });
        } else if (error instanceof ApiError && error.message === "linking_unavailable") {
          setView({ state: "unavailable" });
        } else if (!poll && error instanceof ApiError && error.status === 503) {
          setView({ state: "unverified" });
        } else if (poll && !(error instanceof ApiError && [403, 404].includes(error.status))) {
          setProblem("暂时无法核对关联进度，稍后会自动重试。");
        } else {
          setView({ state: "error" });
        }
      } finally {
        if (request.current === controller) {
          request.current = null;
          setBusy(false);
        }
      }
    },
    [onExpired],
  );
  const refresh = useCallback(
    () => perform((signal) => readIdentity(path, signal)),
    [path, perform],
  );
  useEffect(() => {
    void refresh();
    const forget = () => {
      request.current?.abort();
      flushSync(() => {
        setView({ state: "loading" });
        setProblem("");
      });
    };
    const restore = (event: PageTransitionEvent) => {
      if (event.persisted) void refresh();
    };
    window.addEventListener("pagehide", forget);
    window.addEventListener("pageshow", restore);
    return () => {
      request.current?.abort();
      window.removeEventListener("pagehide", forget);
      window.removeEventListener("pageshow", restore);
    };
  }, [refresh]);
  useEffect(() => {
    if (focus) section.current?.focus();
  }, [focus]);
  const active = view.state === "waiting" || view.state === "awaiting_browser" ? view : null;
  const codeAttempt = view.state === "waiting" && view.code ? view.attempt : undefined;
  useEffect(() => {
    if (codeAttempt) codeHeading.current?.focus();
  }, [codeAttempt]);
  const deadline = active?.expires;
  useEffect(() => {
    if (deadline === undefined) return;
    const timer = setTimeout(() => {
      if (!foreground.current) request.current?.abort();
      setProblem("");
      setView((current) =>
        (current.state === "waiting" || current.state === "awaiting_browser") &&
        current.expires === deadline ? { state: "expired" } : current,
      );
    }, Math.max(0, deadline - Date.now()));
    return () => clearTimeout(timer);
  }, [deadline]);
  const timed = active !== null || view.state === "locked";
  useEffect(() => {
    if (!timed) return;
    const clock = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(clock);
  }, [timed]);
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => {
      if (document.hidden || Date.now() < pollNotBefore.current) return;
      void perform(async (signal) => {
        const result = await api<LinkChallenge>(
          path + "/challenge?attempt=" + encodeURIComponent(active.attempt),
          undefined,
          signal,
        );
        const next = challengeView(result, active);
        return next === "refresh" ? readIdentity(path, signal) : next;
      }, true);
    }, pollInterval);
    return () => clearInterval(timer);
  }, [path, active, perform]);

  const issue = () =>
    perform(async (signal) => {
      const receipt = await api<IssueLinkCode>(path + "/code", {}, signal);
      return {
        state: "waiting",
        attempt: receipt.attempt,
        expires: receipt.expires_at,
        code: receipt.code,
      };
    });
  const respond = (action: "confirm" | "cancel") => {
    if (!active) return;
    void perform(async (signal) => {
      const result = await api<
        WebLinkRoutes["POST /confirm"]["response"] | WebLinkRoutes["POST /cancel"]["response"]
      >(path + "/" + action, { attempt: active.attempt }, signal);
      return result.state === "cancelled" ? { state: "cancelled" } : readIdentity(path, signal);
    });
  };
  const unlink = (generation: number) =>
    perform(async (signal) => {
      await api<WebLinkRoutes["POST /unlink"]["response"]>(
        path + "/unlink",
        { generation },
        signal,
      );
      // A stale generation can report unlinked while a newer link is still current.
      return readIdentity(path, signal);
    });
  async function copyCode() {
    if (view.state !== "waiting" || !view.code || Date.now() >= view.expires) return;
    try {
      await navigator.clipboard.writeText(view.code);
      setCopyResult("copied");
    } catch {
      setCopyResult("select");
    }
  }
  const canRespond = !!active && active.expires > now && !busy;
  return (
    <div className="identity-section" tabIndex={-1} ref={section} aria-label={account}>
      <span className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {codeAttempt ? "关联码已准备好。" : announcements[view.state]}
      </span>
      <Panel title={account}>
        {view.state === "loading" && <PanelRow title={"正在读取" + account + "…"} />}
        {(view.state === "error" || view.state === "unverified") && (
          <PanelRow
            title={
              view.state === "unverified"
                ? "暂时无法确认你的" + account
                : "暂时无法核对你的" + account
            }
            action={
              <Button disabled={busy} onClick={refresh}>
                {view.state === "unverified" ? "重试" : "重新查看"}
              </Button>
            }
          />
        )}
        {view.state === "unavailable" && <PanelRow title={"这个工作台还没有开放网页账号和" + account + "的关联"} />}
        {view.state === "none" && (
          <PanelRow
            title={"先关联你的" + account}
            description={"关联后，这里会显示你在" + channel + "中的授权和工作流。你可以撤销自己的授权、停止自己的工作流。私聊记录不会显示。"}
            action={
              <Button disabled={busy} onClick={issue}>
                {"关联" + account}
              </Button>
            }
          />
        )}
        {view.state === "waiting" && (
          <div className="identity-step">
            <h3 ref={codeHeading} tabIndex={-1}>{view.code ? zhText("把关联码发给", name) : waiting}</h3>
            <p>
              {view.code
                ? zhText("在", channel, "里打开和", name, "的一对一聊天，发送下面的关联码，再按提示回复「确认」。")
                : zhText("如果已发送关联码，请在和", name, "的私聊中确认。获取新码后，旧码会失效。")}
            </p>
            {view.code && view.expires > now && (
              <>
                <div className="identity-code-row">
                  <span className="sr-only">关联码</span>
                  <span className="identity-code">
                    {view.code}
                  </span>
                  <Button variant="quiet" onClick={copyCode}>
                    {copyResult === "copied" ? "已复制" : "复制"}
                  </Button>
                </div>
                {copyResult === "select" && <p role="status">请选中关联码并复制。</p>}
                <p>{zhText("只发给", name, "，不要发给其他人或群。")}</p>
              </>
            )}
            <div className="identity-actions">
              <span className="identity-time">
                {view.code && "等待你在" + channel + "里发送… · "}
                {view.expires > now
                  ? remainingTime(view.expires, now) + " 后过期"
                  : "正在核对有效期…"}
              </span>
              {!view.code && (
                <Button disabled={busy} onClick={issue}>
                  获取新关联码
                </Button>
              )}
              <Button variant="quiet" disabled={!canRespond} onClick={() => respond("cancel")}>
                取消
              </Button>
            </div>
          </div>
        )}
        {view.state === "awaiting_browser" && (
          <div className="identity-step">
            <h3>是这个账号吗？</h3>
            <Facts values={{ [account]: <strong>{view.name}</strong> }} />
            <p>确认后，这个工作台会显示这个账号在{channel}里的授权和工作流。</p>
            <div className="identity-actions">
              <Button variant="primary" disabled={!canRespond} onClick={() => respond("confirm")}>
                确认
              </Button>
              <Button disabled={!canRespond} onClick={() => respond("cancel")}>
                不是我
              </Button>
              <span className="identity-time">{remainingTime(view.expires, now)} 后过期</span>
            </div>
          </div>
        )}
        {view.state === "linked" && (
          <PanelRow
            title={view.name}
            description={"已关联" + account}
            action={
              view.generation ? (
                <Dialog
                  trigger={<Button disabled={busy}>解除关联</Button>}
                  title={"解除" + account + "关联？"}
                  description={
                    "解除后，你将无法从这个网页账号查看「" +
                    view.name +
                    "」在" + channel + "中的授权和工作流。已有授权和工作流会保留。"
                  }
                  confirm="解除关联"
                  irreversible
                  onConfirm={() => void unlink(view.generation!)}
                />
              ) : (
                <Button onClick={refresh} disabled={busy}>
                  重新核对关联
                </Button>
              )
            }
          />
        )}
        {(view.state === "expired" || view.state === "refused" || view.state === "cancelled") && (
          <PanelRow
            title={finished[view.state]}
            action={
              <Button disabled={busy} onClick={issue}>
                获取新关联码
              </Button>
            }
          />
        )}
        {view.state === "locked" && (
          <PanelRow
            title="暂时无法获取新关联码"
            description={retryDelay(view.retryAt, now)}
            action={
              <Button disabled={busy || now < view.retryAt} onClick={issue}>
                获取新关联码
              </Button>
            }
          />
        )}
        {problem && (
          <p className="identity-problem" role="status">
            {problem}
          </p>
        )}
      </Panel>
    </div>
  );
}
