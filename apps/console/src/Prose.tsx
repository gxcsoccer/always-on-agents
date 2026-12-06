import { memo, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import Markdown, { type Components } from "react-markdown";

import { emphasised } from "../../../src/connectors/markdown";

export function QuoteText({ text }: { text: string }) {
  return <Markdown skipHtml allowedElements={["code", "strong", "em"]} unwrapDisallowed>{emphasised(text)}</Markdown>;
}

function CodeBlock({ children }: { children?: ReactNode }) {
  const pre = useRef<HTMLPreElement>(null);
  const [overflow, setOverflow] = useState(false);
  useLayoutEffect(() => {
    const el = pre.current;
    if (!el) return;
    const measure = () => setOverflow(el.scrollWidth > el.clientWidth + 1);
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
      <pre ref={pre} role={overflow ? "region" : undefined} tabIndex={overflow ? 0 : undefined}
        aria-label={overflow ? "代码块，可横向滚动" : undefined}>{children}</pre>
      {overflow && <small className="code-scroll-hint">横向滚动查看完整代码</small>}
    </>
  );
}

const components: Components = {
  pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
  // Reading a report never fetches resources named inside it. Links open only
  // when the reader follows an explicit web address.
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
