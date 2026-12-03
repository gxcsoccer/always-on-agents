import { Fragment, useLayoutEffect, useEffect, useRef, useState } from "react";
import { Prose } from "./Prose";
import { dayOf, type WorkSummary } from "./work";
import { ArrowUp, CornerUpLeft, X } from "lucide-react";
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

export function Composer({
  name,
  quote,
  quoteId,
  clearQuote,
  send,
  initial,
  small = false,
}: {
  name: string;
  quote?: string;
  quoteId?: string;
  clearQuote?: () => void;
  send: (text: string, id: string) => Promise<void>;
  initial?: { text: string };
  small?: boolean;
}) {
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const input = useRef<HTMLTextAreaElement>(null);
  const attempt = useRef({ text: "", id: "", busy: false });
  useEffect(() => {
    if (initial) {
      setDraft(initial.text);
      input.current?.focus();
    }
  }, [initial]);
  useEffect(() => {
    if (quote) input.current?.focus();
  }, [quote, quoteId]);
  useLayoutEffect(() => {
    const el = input.current;
    if (el && el.offsetWidth) {
      el.style.height = "auto";
      el.style.height = Math.min(220, el.scrollHeight) + "px";
    }
  }, [draft]);
  async function post() {
    const text = draft.trim();
    if (!text || attempt.current.busy) return;
    const identity = JSON.stringify([quoteId, text]);
    if (attempt.current.text !== identity)
      attempt.current = { text: identity, id: crypto.randomUUID(), busy: false };
    attempt.current.busy = true;
    setBusy(true);
    setError("");
    try {
      await send(text, attempt.current.id);
      setDraft("");
      clearQuote?.();
      attempt.current.text = "";
    } catch (e) {
      setError(e instanceof Error ? e.message : "发送失败，内容已保留。");
    } finally {
      attempt.current.busy = false;
      setBusy(false);
      input.current?.focus();
    }
  }
  return (
    <form
      className={"composer-wrap" + (small ? " small" : "")}
      onSubmit={(e) => {
        e.preventDefault();
        void post();
      }}
    >
      {error && <p role="alert">{error}</p>}
      <div className="composer">
        {quote && (
          <div className="quote">
            <span>{quote}</span>
            <button type="button" aria-label="取消引用" onClick={clearQuote}>
              <X size={14} />
            </button>
          </div>
        )}
        <textarea
          rows={2}
          ref={input}
          aria-label={"发给 " + name}
          placeholder={small ? "给这件工作补充一句…" : "交给它一件事，或者问它点什么…"}
          maxLength={small ? 4000 : 16000}
          readOnly={busy}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (
              e.key === "Enter" &&
              !e.shiftKey &&
              !e.nativeEvent.isComposing &&
              e.nativeEvent.keyCode !== 229
            ) {
              e.preventDefault();
              void post();
            }
          }}
        />
        <div className="send-row">
          <small>{small ? "补充到这件工作" : `发给 ${name}`}</small>
          <button className="primary send" disabled={!draft.trim() || busy} aria-label="发送">
            <ArrowUp size={15} />
          </button>
        </div>
      </div>
      {!small && <small className="hint">⏎ 发送 · ⇧⏎ 换行</small>}
    </form>
  );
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
