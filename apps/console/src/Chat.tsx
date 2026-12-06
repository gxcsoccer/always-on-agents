import { Fragment, useLayoutEffect, useRef, useState } from "react";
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
  send: (text: string, id: string, replyTo?: string) => Promise<void>;
}) {
  const [quote, setQuote] = useState<Message>();
  const [initial, prefill] = useState<{ text: string }>();
  const links = chatWorkLinks(messages, works);
  const viewport = useRef<HTMLDivElement>(null);
  const transcript = useRef<HTMLDivElement>(null);
  const hasMessages = messages.length + pending.length > 0;
  const pinned = useRef(true);
  const lastTop = useRef(0);
  const touchY = useRef<number | undefined>(undefined);
  const anchor = useRef<{ height: number; top: number } | null>(null);
  const suppressPin = useRef(false);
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
    if (active && el && pinned.current) {
      el.scrollTop = el.scrollHeight;
      lastTop.current = el.scrollTop;
    }
  }, [active, quote]);
  useLayoutEffect(() => {
    const scroller = viewport.current;
    const content = transcript.current;
    if (!active || !scroller || !content) return;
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
  }, [active, hasMessages]);
  return (
    <section className="aoa chat">
      <div
        ref={viewport}
        className="chat-scroll"
        onWheel={(e) => {
          if (e.deltaY !== 0) {
            suppressPin.current = e.deltaY < 0;
            if (suppressPin.current) pinned.current = false;
          }
        }}
        onTouchStart={(event) => { touchY.current = event.touches[0]?.clientY; }}
        onTouchMove={(event) => {
          const y = event.touches[0]?.clientY;
          if (y !== undefined && touchY.current !== undefined && y !== touchY.current) {
            suppressPin.current = y > touchY.current;
            if (suppressPin.current) pinned.current = false;
          }
          touchY.current = y;
        }}
        onPointerDown={() => { suppressPin.current = false; }}
        onKeyDown={(e) => {
          if (["ArrowUp", "PageUp", "Home"].includes(e.key)) {
            pinned.current = false;
            suppressPin.current = true;
          } else if (["ArrowDown", "PageDown", "End"].includes(e.key)) suppressPin.current = false;
        }}
        onScroll={(e) => {
          const el = e.currentTarget;
          const bottom = el.scrollHeight - el.clientHeight;
          if (el.scrollTop < Math.min(lastTop.current, bottom)) pinned.current = false;
          else if (!suppressPin.current && bottom - el.scrollTop <= 1) pinned.current = true;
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
            {older && <button className="older" disabled={older.loading} onClick={() => older.load(() => {
              const el = viewport.current;
              if (el) {
                pinned.current = false;
                anchor.current = { height: el.scrollHeight, top: el.scrollTop };
              }
            })}>加载更早的消息</button>}
            {messages.map((m, index) => (
              <Fragment key={m.id}>
                {(index === 0 ||
                  new Date(messages[index - 1].at).toDateString() !==
                    new Date(m.at).toDateString()) && (
                  <time className="chat-day" dateTime={new Date(m.at).toISOString()}>
                    {dayOf(m.at)}
                  </time>
                )}
                <ChatMessage
                  speaker={m.author === "person" ? "mine" : "agent"}
                  name={m.author === "person" ? "你" : name}
                  avatar={avatar}
                  time={clock.format(m.at)}
                  quote={m.quote ?? undefined}
                  quoteMarkdown={m.quote_author === "agent"}
                  selected={sameRun(m.run, target)}
                  onOpenDetails={m.run && openRun ? (source) => openRun(m.run!, source) : undefined}
                  status={
                    m.run && openRun
                      ? {
                          ...runStatus(m.run.outcome),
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
                        <button
                          className="message-reply"
                          aria-label="引用回复"
                          onClick={() => setQuote(m)}
                        >
                          <WorkbenchIcon name="reply" size={14} /> 回复
                        </button>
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
              </Fragment>
            ))}
            {pending.map((input) => (
              <ChatMessage
                key={input.id}
                speaker="mine"
                name="你"
                selected={sameRun(input.run, target)}
                status={
                  openRun
                    ? {
                        ...("outcome" in input.run
                          ? {
                              ...runStatus(input.run.outcome),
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
      <Composer
        name={name}
        initial={initial}
        quote={quote?.text}
        quoteMarkdown={quote?.author === "agent"}
        quoteId={quote?.id}
        clearQuote={() => setQuote(undefined)}
        send={async (text, id) => {
          pinned.current = true;
          suppressPin.current = false;
          await send(text, id, quote?.id);
          prefill(undefined);
        }}
      />
    </section>
  );
}
