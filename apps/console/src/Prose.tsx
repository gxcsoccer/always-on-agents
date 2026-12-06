import { memo, useLayoutEffect, useRef, type ReactNode } from "react";
import Markdown, { type Components } from "react-markdown";

import { emphasised } from "../../../src/connectors/markdown";

export function QuoteText({ text }: { text: string }) {
  return <Markdown skipHtml allowedElements={["code", "strong", "em"]} unwrapDisallowed>{emphasised(text)}</Markdown>;
}

function CodeBlock({ children }: { children?: ReactNode }) {
  const pre = useRef<HTMLPreElement>(null);
  const hint = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const el = pre.current;
    const cue = hint.current;
    if (!el || !cue) return;
    // Set the cue in this layout pass so the parent can anchor prepended history.
    const measure = () => {
      const overflow = el.scrollWidth > el.clientWidth + 1;
      cue.hidden = !overflow;
      if (overflow) {
        el.tabIndex = 0;
        el.setAttribute("role", "region");
        el.setAttribute("aria-label", "代码块，可横向滚动");
      } else {
        el.removeAttribute("tabindex");
        el.removeAttribute("role");
        el.removeAttribute("aria-label");
      }
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    // The code child can grow horizontally while its viewport keeps the same width.
    const code = el.querySelector("code");
    if (code) observer.observe(code);
    const changes = new MutationObserver(measure);
    changes.observe(el, { subtree: true, childList: true, characterData: true });
    return () => { observer.disconnect(); changes.disconnect(); };
  }, []);
  return (
    <>
      <pre ref={pre}>{children}</pre>
      <small ref={hint} className="code-scroll-hint" hidden>横向滚动查看完整代码</small>
    </>
  );
}

const components: Components = {
  pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
  // Reading a report never fetches resources named inside it. Links open only
  // when the reader follows an explicit web address.
  pre: ({ children }) => (
    <pre role="region" tabIndex={0} aria-label="代码块">
      {children}
    </pre>
  ),
  img: ({ alt }) => alt || null,
  a: ({ href, children }) =>
    href && /^https?:\/\//i.test(href) ? (
      <a href={href} target="_blank" rel="noopener noreferrer">
        {children}
      </a>
    ) : (
      <>{children}</>
    ),
};

export const Prose = memo(function Prose({ text }: { text: string }) {
  return (
    <div className="report-prose">
      <Markdown components={components}>{emphasised(text)}</Markdown>
    </div>
  );
});
