import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { QuoteText } from "../Prose";
import { WorkbenchIcon } from "./WorkbenchIcon";
import { IconButton } from "./IconButton";

export function Composer({
  name,
  quote,
  quoteId,
  quoteMarkdown,
  clearQuote,
  send,
  initial,
  small = false,
  appearance,
}: {
  name: string;
  quote?: string;
  quoteId?: string;
  quoteMarkdown?: boolean;
  clearQuote?: () => void;
  send: (text: string, id: string) => Promise<void>;
  initial?: { text: string };
  small?: boolean;
  appearance?: "moon";
}) {
  const moon = appearance === "moon";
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
  function dismissQuote() {
    clearQuote?.();
    input.current?.focus({ preventScroll: true });
  }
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
      className={
        moon
          ? "aoa aoa-composer-wrap" + (small ? " small" : "")
          : "composer-wrap" + (small ? " small" : "")
      }
      onKeyDown={(e) => {
        if (quote && !busy && e.key === "Escape" && !e.nativeEvent.isComposing) {
          e.preventDefault();
          e.stopPropagation();
          dismissQuote();
        }
      }}
      onSubmit={(e) => {
        e.preventDefault();
        void post();
      }}
    >
      {error && <p role="alert">{error}</p>}
      <div className={moon ? "aoa-composer" : "composer"}>
        {quote && (
          <div className={moon ? "aoa-composer__quote" : "quote"}>
            <span>{quoteMarkdown ? <QuoteText text={quote} /> : quote}</span>
            <IconButton label="取消引用" disabled={busy} onClick={dismissQuote}>
              <WorkbenchIcon name="close" size={14} />
            </IconButton>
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
        <div className={moon ? "aoa-composer__foot" : "send-row"}>
          <small>{small ? "补充到这件工作" : `发给 ${name}`}</small>
          <button
            type="submit"
            title="发送"
            className={moon ? "aoa-send" : "primary send"}
            disabled={!draft.trim() || busy}
            aria-label="发送"
          >
            <WorkbenchIcon name="send" />
          </button>
        </div>
      </div>
      {!small && !moon && (
        <small className="hint">
          <kbd>Enter</kbd> 发送 · <kbd>Shift + Enter</kbd> 换行
        </small>
      )}
    </form>
  );
}
