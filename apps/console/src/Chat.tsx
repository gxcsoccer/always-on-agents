import { Action, TextLink } from "./ui/controls";
import { Fragment, useId, useLayoutEffect, useRef, useState } from "react";
import {
  type AcceptedInput,
  elapsed,
  runStatus,
  sameRun,
  type RunTarget,
  type WebRunReference,
} from "./run-status";
import { Prose } from "./Prose";
import { attentionFor, dayOf, type WorkSummary } from "./work";
import { chatWorkLinks } from "./chat-work";
import { Button, Composer, Message as ChatMessage, ReplyStatus } from "./ui";
import { WorkbenchIcon } from "./components/WorkbenchIcon";
const clock = new Intl.DateTimeFormat("zh-CN", {
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

export interface Message {
  id: string;
  author: "person" | "agent";
  text: string;
  at: number;
  seq: number;
  quote?: string | null;
  quote_author?: "person" | "agent" | null;
  run?: WebRunReference | null;
}

export function Chat({
  name,
  avatar,
  messages,
  pending,
  active,
  send,
  older,
  works,
  openWork,
  selectedWork,
  target,
  openRun,
  now,
}: {
  target?: RunTarget;
  openRun?: (run: RunTarget, source: HTMLElement) => void;
  now?: number;
  name: string;
  avatar: string;
  messages: Message[];
  pending: AcceptedInput[];
  active: boolean;
  older?: { loading: boolean; load: (beforePrepend: () => void) => void };
  works: WorkSummary[];
  openWork: (id: string) => void;
  selectedWork?: string;
  send: (text: string, id: string, replyTo?: string) => Promise<void>;
}) {
  const [quote, setQuote] = useState<Message>();
  const [initial, prefill] = useState<{ text: string }>();
  const links = chatWorkLinks(messages, works);
  const viewport = useRef<HTMLDivElement>(null);
  const transcript = useRef<HTMLDivElement>(null);
  const hasMessages = messages.length + pending.length > 0;
  // Keep the inspection entry on the reply. An unanswered turn still needs an entry of its own.
  const runKey = (run: RunTarget) => JSON.stringify([run.scope, run.turn_id]);
  const runAnchors = new Map<string, Message>();
  for (const message of messages) {
    if (!message.run) continue;
    const key = runKey(message.run);
    if (!runAnchors.has(key) || message.author === "agent") runAnchors.set(key, message);
  }
  function ownsStatus(message: Message) {
    return !!message.run && runAnchors.get(runKey(message.run)) === message;
  }
  const inputId = useId();
  const workByMessage = new Map<string, string | null>();
  for (const work of works) {
    for (const id of [work.message, work.askMessage, work.resultMessage, ...work.replies]) {
      if (id) workByMessage.set(id, workByMessage.has(id) && workByMessage.get(id) !== work.id ? null : work.id);
    }
  }
  const rounds: {key:string; date:string; rows:Message[]; selected:boolean}[] = [];
  for (const m of messages) {
    const work = workByMessage.get(m.id);
    const key = m.run ? runKey(m.run) : work ? "work/" + work : "message/" + m.id;
    const date = new Date(m.at).toDateString();
    const last = rounds.at(-1);
    const selected = sameRun(m.run, target) || (!!selectedWork && work === selectedWork);
    if (last && last.key === key && last.date === date) {
      last.rows.push(m);
      last.selected ||= selected;
    } else {
      rounds.push({ key, date, rows:[m], selected });
    }
  }
  const pinned = useRef(true);
  const inspecting = Boolean(target || selectedWork);
  const selectedRound = useRef<HTMLDivElement>(null);
  const selectedKey = rounds.find(round => round.selected)?.key;
  const lastTop = useRef(0);
  const anchor = useRef<{ height: number; top: number } | null>(null);
  useLayoutEffect(() => {
    const el = viewport.current;
    if (el && anchor.current) {
      const saved = anchor.current;
      anchor.current = null;
      el.scrollTop = saved.top + el.scrollHeight - saved.height;
      lastTop.current = el.scrollTop;
    }
  });
  useLayoutEffect(() => {
    const el = viewport.current;
    if (active && !inspecting && el && pinned.current) {
      el.scrollTop = el.scrollHeight;
      lastTop.current = el.scrollTop;
    }
  }, [active, inspecting, quote]);
  useLayoutEffect(() => {
    const scroller = viewport.current;
    const content = transcript.current;
    if (!active || inspecting || !scroller || !content) return;
    const follow = () => {
      if (pinned.current) {
        scroller.scrollTop = scroller.scrollHeight;
        lastTop.current = scroller.scrollTop;
      }
    };
    follow();
    const observer = new ResizeObserver(follow);
    observer.observe(scroller);
    observer.observe(content);
    return () => observer.disconnect();
  }, [active, hasMessages, inspecting]);
  useLayoutEffect(() => {
    const scroller = viewport.current;
    if (!active || !selectedKey || !scroller || !selectedRound.current) return;
    selectedRound.current.scrollIntoView({ block: "nearest" });
    lastTop.current = scroller.scrollTop;
    pinned.current = scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop < 1;
  }, [active, selectedKey]);
  return (
    <section className="aoa chat">
      <TextLink standalone className="composer-skip" href={"#" + inputId} onClick={event => {
        event.preventDefault();
        document.getElementById(inputId)?.focus();
      }}>跳到输入框</TextLink>
      <div
        ref={viewport}
        className="chat-scroll"
        onScroll={(e) => {
          const el = e.currentTarget;
          const bottom = el.scrollHeight - el.clientHeight;
          if (bottom - el.scrollTop < 1) pinned.current = true;
          else if (el.scrollTop < lastTop.current) pinned.current = false;
          lastTop.current = el.scrollTop;
        }}
      >
        {messages.length === 0 && pending.length === 0 ? (
          <div className="greeting">
            <img src={avatar} alt="" />
            <h2>我是「{name}」</h2>
            <p>把第一件事交给我，做完会在这里告诉你。</p>
            <div className="examples">
              {["帮我梳理一个问题", "整理一份本周进展", "帮我提炼一段文字"].map((x) => (
                <Button key={x} onClick={() => prefill({ text: x })}>
                  {x}
                </Button>
              ))}
            </div>
          </div>
        ) : (
          <div ref={transcript} className="transcript">
            {older && <Action className="older" disabled={older.loading} onClick={() => older.load(() => {
              const el = viewport.current;
              if (el) {
                pinned.current = false;
                anchor.current = { height: el.scrollHeight, top: el.scrollTop };
              }
            })}>加载更早的消息</Action>}
            {rounds.map((round, index) => (
              <Fragment key={round.rows[0].id}>
                {round.date !== rounds[index - 1]?.date && (
                  <time className="chat-day" dateTime={new Date(round.rows[0].at).toISOString()}>{dayOf(round.rows[0].at)}</time>
                )}
                <div className="chat-round" ref={round.selected ? selectedRound : undefined} data-selected={round.selected || undefined}>
                  {round.rows.map(m => (
                <ChatMessage key={m.id}
                  speaker={m.author === "person" ? "mine" : "agent"}
                  name={m.author === "person" ? "你" : name}
                  avatar={avatar}
                  time={clock.format(m.at)}
                  quote={m.quote ?? undefined}
                  quoteMarkdown={m.quote_author === "agent"}
                  onOpenDetails={
                    ownsStatus(m) && m.run && openRun
                      ? (source) => openRun(m.run!, source)
                      : undefined
                  }
                  status={
                    ownsStatus(m) && m.run && openRun
                      ? {
                          ...(m.author === "person" && m.run.outcome === "delivered"
                            ? { label: "已提交" }
                            : runStatus(m.run.outcome)),
                          duration: elapsed(m.run, now ?? Date.now()),
                          onDetails: (source) => openRun(m.run!, source),
                          detailLabel: "查看这次处理的详情",
                        }
                      : undefined
                  }
                  actions={
                    <>
                      {(!m.run || !openRun) &&
                        links
                          .get(m.id)
                          ?.map(({ work, label }, _, siblings) => (
                            <ReplyStatus
                              key={work.id}
                              label={work.state}
                              level={attentionFor(work)}
                              context={siblings.length > 1 ? work.title : undefined}
                              detailLabel={label + "，" + work.title}
                              onDetails={() => openWork(work.id)}
                            />
                          ))}
                      <div className="reply-actions">
                        <Action
                          className="message-reply"
                          aria-label="引用回复"
                          onClick={() => setQuote(m)}
                        >
                          <WorkbenchIcon name="reply" size={14} /> 回复
                        </Action>
                      </div>
                    </>
                  }
                >
                  {m.author === "agent" ? (
                    <Prose text={m.text} />
                  ) : (
                    <p className="preserve">{m.text}</p>
                  )}
                </ChatMessage>
                  ))}
                </div>
              </Fragment>
            ))}
            {pending.map((input) => (
              <ChatMessage
                key={input.id}
                speaker="mine"
                name="你"
                selected={sameRun(input.run, target)}
                status={
                  !runAnchors.has(runKey(input.run)) && openRun
                    ? {
                        ...("outcome" in input.run
                          ? {
                              ...(input.run.outcome === "delivered"
                                ? { label: "已提交" }
                                : runStatus(input.run.outcome)),
                              duration: elapsed(input.run, now ?? Date.now()),
                            }
                          : { label: "已提交" }),
                        detailLabel: "查看这次处理的详情",
                        onDetails: (source) => openRun(input.run, source),
                      }
                    : undefined
                }
              >
                <p className="preserve">{input.text}</p>
              </ChatMessage>
            ))}
          </div>
        )}
      </div>
      <Composer inputId={inputId}
        name={name}
        initial={initial}
        quote={quote?.text}
        quoteMarkdown={quote?.author === "agent"}
        quoteId={quote?.id}
        clearQuote={() => setQuote(undefined)}
        send={async (text, id) => {
          pinned.current = true;
          await send(text, id, quote?.id);
          prefill(undefined);
        }}
      />
    </section>
  );
}
