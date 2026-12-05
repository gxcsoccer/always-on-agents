import type { ComponentProps, ReactNode } from "react";
import { Composer as MessageInput } from "../components/Composer";
import { IconChevronRight } from "@tabler/icons-react";
import { Glyph, type Attention } from "./controls";

export function Composer(props: ComponentProps<typeof MessageInput>) {
  return <MessageInput {...props} appearance="moon" />;
}
type Status = { label: string; level?: Attention; duration?: string; onDetails: () => void };
export function Message({
  speaker,
  name,
  time,
  avatar,
  quote,
  status,
  children,
}: {
  speaker: "agent" | "mine" | "member";
  name: string;
  time?: string;
  avatar?: string;
  quote?: string;
  status?: Status;
  children: ReactNode;
}) {
  return (
    <article className={"aoa-msg aoa-msg--" + speaker}>
      {speaker !== "mine" && (
        <span aria-hidden="true" className={"aoa-avatar aoa-avatar--" + speaker}>
          {avatar ? <img src={avatar} alt="" /> : name.slice(0, 1)}
        </span>
      )}
      <div className="aoa-msg__body">
        <div className="aoa-msg__who">
          {name}
          {time && <time>{time}</time>}
        </div>
        <div className={"aoa-bubble aoa-bubble--" + speaker}>
          {quote && <div className="aoa-quote">{quote}</div>}
          {children}
        </div>
        {status && (
          <div className="aoa-statusline">
            <span data-level={status.level}>{status.label}</span>
            {status.duration && <span>{status.duration}</span>}
            <button type="button" onClick={status.onDetails}>
              详情 <Glyph inline icon={IconChevronRight} />
            </button>
          </div>
        )}
      </div>
    </article>
  );
}
export type Step = {
  id: string;
  title: string;
  reason?: string;
  evidence?: { label: string; href?: string }[];
} & (
  | { state: "off"; time?: never; level?: never }
  | { state?: "done" | "now"; time?: string; level?: Attention }
);
export function Steps({
  items,
  conclusion,
}: {
  items: Step[];
  conclusion?: {
    label: string;
    level?: Attention;
    outcome: string;
    advice?: string;
    actions?: ReactNode;
  };
}) {
  return (
    <div>
      {conclusion && (
        <header className="aoa-verdict">
          <h3>
            <span data-level={conclusion.level}>{conclusion.label}</span>
          </h3>
          <p>{conclusion.outcome}</p>
          {conclusion.advice && <p>{conclusion.advice}</p>}
          {conclusion.actions && <div className="aoa-verdict__actions">{conclusion.actions}</div>}
        </header>
      )}
      <ol className="aoa-timeline" aria-label="执行步骤">
        {items.map((step) => (
          <li className="aoa-tl" key={step.id} data-state={step.state} data-level={step.level}>
            <div className="aoa-tl__head">
              <b>{step.title}</b>
              {step.time && <span>{step.time}</span>}
            </div>
            {step.reason && <p className="aoa-tl__desc">{step.reason}</p>}
            {!!step.evidence?.length && (
              <div className="aoa-tl__chips">
                {step.evidence.map((item) =>
                  item.href ? (
                    <a href={item.href} key={item.label}>
                      {item.label}
                    </a>
                  ) : (
                    <span key={item.label}>{item.label}</span>
                  ),
                )}
              </div>
            )}
          </li>
        ))}
      </ol>
    </div>
  );
}
