import { Fragment, useEffect, useRef, useState } from "react";
import { Prose } from "./Prose";
import { dayOf, type WorkSummary } from "./work";
import { Composer } from "./components/Composer";
import { CornerUpLeft } from "lucide-react";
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
}

export function Chat({
  name,
  avatar,
  messages,
  active,
  allWorks,
  send,
  older,
  works,
  openWork,
}: {
  name: string;
  avatar: string;
  messages: Message[];
  active: boolean;
  allWorks: () => void;
  older?: React.ReactNode;
  works: WorkSummary[];
  openWork: (id: string) => void;
  send: (text: string, id: string, replyTo?: string) => Promise<void>;
}) {
  const [quote, setQuote] = useState<Message>();
  const [initial, prefill] = useState<{ text: string }>();
  const links = new Map<string, WorkSummary[]>();
  for (const work of works) {
    for (const message of new Set([work.message, work.askMessage, ...work.replies])) {
      if (message) links.set(message, [...(links.get(message) ?? []), work]);
    }
  }
  const end = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  useEffect(() => {
    if (active && pinned.current) end.current?.scrollIntoView({ block: "nearest" });
  }, [active, messages.at(-1)?.id]);
  return (
    <section className="chat">
      <header className="chat-head">
        <strong>{name}</strong>
        <small>网页私聊</small>
        <button className="chat-all" onClick={allWorks}>
          全部工作{works.length > 0 && " " + works.length}
        </button>
      </header>
      <div
        className="chat-scroll"
        onScroll={(e) => {
          const el = e.currentTarget;
          pinned.current = el.scrollHeight - el.clientHeight - el.scrollTop < 80;
        }}
      >
        {messages.length === 0 ? (
          <div className="greeting">
            <img src={avatar} alt="" />
            <h1>我是「{name}」</h1>
            <p>把第一件事交给我，做完会在这里告诉你。</p>
            <div className="examples">
              {["帮我梳理一个问题", "整理一份本周进展", "帮我提炼一段文字"].map((x) => (
                <button key={x} onClick={() => prefill({ text: x })}>
                  {x}
                </button>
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
                <article
                  className={"message " + m.author}
                  aria-label={m.author === "person" ? "你" : name}
                >
                  {m.author === "agent" && <img className="message-avatar" src={avatar} alt="" />}
                  <div className="message-content">
                    {m.quote && <blockquote>{m.quote}</blockquote>}
                    {m.author === "person" ? (
                      <p className="bubble">{m.text}</p>
                    ) : (
                      <Prose text={m.text} />
                    )}
                    <div className="message-tools">
                      <time dateTime={new Date(m.at).toISOString()}>{clock.format(m.at)}</time>
                      {links.get(m.id)?.map((w) => (
                        <button
                          className="work-link"
                          key={w.id}
                          onClick={() => openWork(w.id)}
                          title={w.title}
                          aria-label={w.state + "，查看工作：" + w.title}
                        >
                          {w.state} · 查看工作
                        </button>
                      ))}
                      <button
                        className="message-reply"
                        aria-label="引用回复"
                        onClick={() => setQuote(m)}
                      >
                        <CornerUpLeft size={13} /> 回复
                      </button>
                    </div>
                  </div>
                </article>
              </Fragment>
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
          await send(text, id, quote?.id);
          prefill(undefined);
        }}
      />
    </section>
  );
}
