import { Glyph, IconUser, WorkbenchIcon } from "./icons";
import { QuoteText } from "../Prose";
import { Action, TextLink } from "./controls";
import { StatusWord } from "./status";
import type { ComponentProps, ReactNode } from "react";
import { Composer as MessageInput } from "../components/Composer";
import { type Attention } from "./controls";

export function Composer(props: ComponentProps<typeof MessageInput>) {
  return <MessageInput {...props} appearance="moon" />;
}
type Status = {
  label: string;
  level?: Attention;
  duration?: string;
  onDetails: (source: HTMLButtonElement) => void;
  detailLabel?: string;
  context?: string;
};
export function ReplyStatus({ label, level, duration, onDetails, detailLabel, context }: Status) {
  return (
    <div className="aoa-statusline">
      {context && <span>{context}</span>}
      <StatusWord level={level} reply>{label}</StatusWord>
      {duration && (
        <>
          <span aria-hidden="true">·</span>
          <span>{duration}</span>
        </>
      )}
      <span aria-hidden="true">·</span>
      <Action
        type="button"
        aria-label={detailLabel}
        onClick={(event) => onDetails(event.currentTarget)}
      >
        详情
      </Action>
    </div>
  );
}
export function Message({
  speaker,
  name,
  time,
  triggerLabel,
  avatar,
  quote,
  quoteMarkdown,
  status,
  actions,
  selected,
  onOpenDetails,
  onQuoteReply,
  children,
}: {
  speaker: "agent" | "mine" | "member";
  name: string;
  time?: string;
  triggerLabel?: string;
  avatar?: string;
  quote?: string;
  quoteMarkdown?: boolean;
  status?: Status;
  actions?: ReactNode;
  selected?: boolean;
  onOpenDetails?: (source: HTMLElement) => void;
  onQuoteReply?: () => void;
  children: ReactNode;
}) {
  return (
    <article
      data-selected={selected || undefined}
      aria-label={name}
      className={"aoa-msg aoa-msg--" + speaker}
    >
      {speaker !== "mine" && (
        <span aria-hidden="true" className={"aoa-avatar aoa-avatar--" + speaker}>
          {avatar ? <img src={avatar} alt="" /> : speaker === "member" ? <Glyph icon={IconUser} /> : name.slice(0, 1)}
        </span>
      )}
      <div className="aoa-msg__body">
        <div className="aoa-msg__who">
          {name}
          {time && <time className="aoa-msg__meta">{time}</time>}
          {triggerLabel && <small className="aoa-msg__meta">{triggerLabel}</small>}
          {onQuoteReply && (
            <Action className="message-reply" aria-label="引用回复" onClick={onQuoteReply}>
              <WorkbenchIcon name="reply" /> 回复
            </Action>
          )}
        </div>
        <div
          className={"aoa-bubble aoa-bubble--" + speaker}
          data-inspectable={!!onOpenDetails || undefined}
          onClick={
            onOpenDetails &&
            ((event) => {
              if (
                !window.getSelection()?.isCollapsed ||
                (event.target as Element).closest(
                  "a, button, input, textarea, summary, pre, [role=button]",
                )
              )
                return;
              onOpenDetails(event.currentTarget);
            })
          }
        >
          {quote && <div className="aoa-quote">{quoteMarkdown ? <QuoteText text={quote} /> : quote}</div>}
          {children}
        </div>
        {status && <ReplyStatus {...status} />}
        {actions}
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
      {items.length > 0 && (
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
                      <TextLink href={item.href} key={item.label}>
                        {item.label}
                      </TextLink>
                    ) : (
                      <span key={item.label}>{item.label}</span>
                    ),
                  )}
                </div>
              )}
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
