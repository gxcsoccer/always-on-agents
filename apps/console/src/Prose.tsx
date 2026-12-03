import { memo } from "react";
import Markdown, { type Components } from "react-markdown";

import { emphasised } from "../../../src/connectors/markdown";

const components: Components = {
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
