import { useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { WorkbenchIcon } from "../components/WorkbenchIcon";
import { Dialog } from "radix-ui";
import { StatusWord } from "./status";
import { type Attention } from "./controls";
import { OverlaySurface } from "./Surface";
import "./templates.css";

type PageProps = {
  children: ReactNode;
  headline?: ReactNode;
  summary?: ReactNode;
  actions?: ReactNode;
  tabs?: ReactNode;
};

function PageContent({ children, headline, summary, actions, tabs }: PageProps) {
  return (
    <div className="template-content">
      {headline && (
        <header className="template-head">
          <h1>{headline}</h1>
          {summary && <p>{summary}</p>}
          {actions}
        </header>
      )}
      {tabs && <div className="template-tabs">{tabs}</div>}
      {children}
    </div>
  );
}

export function ListPage(props: PageProps) {
  return (
    <section className="aoa template-page" data-template="list">
      <PageContent {...props} />
    </section>
  );
}

export function FormPage({ standalone, ...props }: PageProps & { standalone?: boolean }) {
  // Login and invitations already provide their own single-task landmark.
  if (standalone) return <div data-template="form">{props.children}</div>;
  return (
    <section className="aoa template-page" data-template="form">
      <PageContent {...props} />
    </section>
  );
}

export function ConversationPage({ children, hidden }: { children: ReactNode; hidden?: boolean }) {
  return (
    <section className="conversation-pane" data-template="conversation" hidden={hidden}>
      {children}
    </section>
  );
}

type DetailProps = PageProps & {
  onClose?: () => void;
  footer?: ReactNode;
  accountability?: ReactNode;
};
function dockMedia() {
  const width = getComputedStyle(document.documentElement).getPropertyValue("--aoa-bp-dock").trim();
  return window.matchMedia("(min-width: " + width + ")");
}
function subscribeDock(change: () => void) {
  const media = dockMedia();
  media.addEventListener("change", change);
  return () => media.removeEventListener("change", change);
}
const neverDock = () => false;
const noopSubscription = () => () => {};
const isDocked = () => dockMedia().matches;
export function DetailPanel({
  headline,
  summary,
  actions,
  children,
  footer,
  accountability,
  onClose,
}: DetailProps) {
  const id = useId();
  const [opener] = useState(() =>
    onClose && document.activeElement instanceof HTMLElement ? document.activeElement : null,
  );
  const docked = useSyncExternalStore(
    onClose ? subscribeDock : noopSubscription,
    onClose ? isDocked : neverDock,
    neverDock,
  );
  const closeButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (docked) closeButton.current?.focus({ preventScroll: true });
  }, [docked]);
  const close = () => {
    onClose?.();
    opener?.focus();
  };
  const content = (
    <>
      {onClose && (
        <div className="template-detail-bar">
          <span>详情</span>
          <button type="button" ref={closeButton} onClick={close} aria-label="关闭详情">
            <WorkbenchIcon name="close" />
          </button>
        </div>
      )}
      <div className="template-detail-body">
        {headline && (
          <header className="template-head">
            <h2 id={id}>{headline}</h2>
            {summary && <p>{summary}</p>}
            {actions}
          </header>
        )}
        {children}
        {accountability}
      </div>
      {footer && <footer className="template-detail-footer">{footer}</footer>}
    </>
  );
  // A routed workbench already owns its toolbar and scrollable process/trace panes.
  if (!onClose)
    return (
      <section className="template-detail-route" data-template="detail">
        {headline || footer || accountability ? content : children}
      </section>
    );
  if (docked)
    return (
      <aside
        className="aoa template-detail"
        data-template="detail"
        aria-label={headline ? undefined : "详情"}
        aria-labelledby={headline ? id : undefined}
        onKeyDown={(event) => {
          if (event.key === "Escape") close();
        }}
      >
        {content}
      </aside>
    );
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <Dialog.Portal>
        <OverlaySurface>
          <Dialog.Overlay className="aoa-scrim" />
          <Dialog.Content
            className="template-detail template-detail-overlay"
            data-template="detail"
            aria-describedby={undefined}
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              opener?.focus();
            }}
          >
            <Dialog.Title className="sr-only">详情</Dialog.Title>
            {content}
          </Dialog.Content>
        </OverlaySurface>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

type RowProps = {
  title: ReactNode;
  note?: ReactNode;
  status?: ReactNode;
  attention?: Attention;
  time?: ReactNode;
  selected?: boolean;
};
type OpenRow = { href: string; onOpen?: () => void } | { href?: undefined; onOpen: () => void };
export function ListRow({
  title,
  note,
  status,
  attention,
  time,
  selected,
  href,
  onOpen,
}: RowProps & OpenRow) {
  const content = (
    <>
      <span className="template-row-main">
        <span className="template-row-title">{title}</span>
        {note && <small>{note}</small>}
      </span>
      <span className="template-row-status">
        {status && <StatusWord level={attention}>{status}</StatusWord>}
      </span>
      <span className="template-time">{time}</span>
    </>
  );
  if (href)
    return (
      <a
        href={href}
        aria-current={selected ? "true" : undefined}
        className="template-list-row"
        onClick={(e) => {
          if (onOpen && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey) {
            e.preventDefault();
            onOpen();
          }
        }}
      >
        {content}
      </a>
    );
  return (
    <button
      type="button"
      className="template-list-row"
      aria-current={selected ? "true" : undefined}
      onClick={onOpen}
    >
      {content}
    </button>
  );
}
export function RecordRow({
  children,
  time,
  href,
}: {
  children: ReactNode;
  time?: ReactNode;
  href?: string;
}) {
  const content = (
    <>
      <span>{children}</span>
      <span className="template-time">{time}</span>
    </>
  );
  return href ? (
    <a className="template-record" href={href}>
      {content}
    </a>
  ) : (
    <div className="template-record">{content}</div>
  );
}
export function AccountabilityLine({
  setter,
  authority,
  read,
  write,
}: {
  setter?: string;
  authority?: string;
  read?: string;
  write?: string;
}) {
  const facts = [setter, authority, read].filter(Boolean).join(" · ");
  if (!facts && !write) return null;
  return <p className="template-accountability">{[facts, write].filter(Boolean).join("；")}</p>;
}
