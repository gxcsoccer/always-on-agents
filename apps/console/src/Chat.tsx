import { Fragment, useEffect, useRef, useState } from "react";
import {
  awaitingHistory,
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
  run?: WebRunReference | null;
}

export function Chat({
  name,
  avatar,
  messages,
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
  active: boolean;
  older?: React.ReactNode;
  works: WorkSummary[];
  openWork: (id: string) => void;
  send: (text: string, id: string, replyTo?: string) => Promise<RunTarget | null | undefined>;
}) {
  const [receipts, setReceipts] = useState<AcceptedInput[]>([]);
  const pending = awaitingHistory(receipts, messages);
  useEffect(() => {
    setReceipts((old) => {
      const left = awaitingHistory(old, messages);
      return left.length === old.length ? old : left;
    });
  }, [messages]);
  const [quote, setQuote] = useState<Message>();
  const [initial, prefill] = useState<{ text: string }>();
  const links = chatWorkLinks(messages, works);
  const end = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  useEffect(() => {
    if (active && pinned.current) end.current?.scrollIntoView({ block: "nearest" });
  }, [active, messages.at(-1)?.id, pending.at(-1)?.id]);
  return (
    <section className="aoa chat">
      <div
        className="chat-scroll"
        onScroll={(e) => {
          const el = e.currentTarget;
          pinned.current = el.scrollHeight - el.clientHeight - el.scrollTop < 80;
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
          <div className="transcript">
            {older}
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
                      {!m.run &&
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
                        {m.run &&
                          links.get(m.id)?.map(({ work, label }) => (
                            <button
                              type="button"
                              className="message-reply"
                              key={work.id}
                              onClick={() => openWork(work.id)}
                            >
                              {label}
                            </button>
                          ))}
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
                        label: "已提交",
                        detailLabel: "查看这次处理的详情",
                        onDetails: (source) => openRun(input.run, source),
                      }
                    : undefined
                }
              >
                <p className="preserve">{input.text}</p>
              </ChatMessage>
            ))}
            <div ref={end} />
          </div>
        )}
      </div>
      <Composer
        name={name}
        initial={initial}
        quote={quote?.text}
        quoteId={quote?.id}
        clearQuote={() => setQuote(undefined)}
        send={async (text, id) => {
          pinned.current = true;
          const run = await send(text, id, quote?.id);
          if (run)
            setReceipts((old) => [
              ...old.filter((r) => r.id !== "p:" + id),
              { id: "p:" + id, text, run },
            ]);
          prefill(undefined);
        }}
      />
    </section>
  );
}
