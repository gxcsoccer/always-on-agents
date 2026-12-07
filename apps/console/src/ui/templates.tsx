import { Action, EmptyState, TextLink, IconButton, Tooltip } from "./controls";
import { useEffect, useLayoutEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode, type ComponentProps, type KeyboardEvent as ReactKeyboardEvent, type Ref } from "react";
import { WorkspaceToolbar } from "../components/WorkspaceToolbar";
import { WorkbenchIcon } from "../components/WorkbenchIcon";
import { Dialog, Tabs as RadixTabs } from "radix-ui";
import { StatusMark, StatusWord } from "./status";
import { type Attention } from "./controls";
import { OverlaySurface } from "./Surface";
import { TabList } from "./lists";
import "./templates.css";

type PageProps = {
  children: ReactNode;
  headline?: ReactNode;
  "aria-labelledby"?: string;
  summary?: ReactNode;
  actions?: ReactNode;
  tabs?: ReactNode;
  beforeHead?: ReactNode;
  contentClassName?: string;
};

function PageContent({ children, headline, headingId, summary, actions, tabs, beforeHead, contentClassName }: PageProps & { headingId?: string }) {
  return (
    <div className={["template-content", contentClassName].filter(Boolean).join(" ")}>
      {beforeHead}
      {(headline || summary || actions) && (
        <header className="template-head">
          {headline && <h1 id={headingId}>{headline}</h1>}
          {summary && <p>{summary}</p>}
          {actions}
        </header>
      )}
      {tabs && <div className="template-tabs">{tabs}</div>}
      {children}
    </div>
  );
}

export function ListPage({ detail, toolbar, workspaceToolbar, ...props }: PageProps & { detail?: ReactNode; workspaceToolbar?: ReactNode; toolbar?: Omit<ComponentProps<typeof WorkspaceToolbar>, "title" | "list"> }) {
  const headingId = useId();
  const shellHeader = toolbar && typeof props.headline === "string" ? <WorkspaceToolbar {...toolbar} list title={props.headline} /> : null;
  const pageHeadline = shellHeader ? null : props.headline;
  const labelledBy = shellHeader ? "workspace-title" : props["aria-labelledby"] ?? (pageHeadline ? headingId : undefined);
  const page = (
    <section className="aoa template-page" data-template="list" aria-labelledby={labelledBy}>
      <PageContent {...props} headline={pageHeadline} headingId={pageHeadline ? headingId : undefined} />
    </section>
  );
  if (workspaceToolbar) return (
    <div className="run-layout" data-open={detail ? true : undefined}>
      <div className="workspace" style={{ flex: 1 }}>{workspaceToolbar}{page}</div>
      {detail}
    </div>
  );
  return <>{shellHeader}{detail ? <div className="run-layout" data-open>{page}{detail}</div> : page}</>;
}

export function FormPage(props: PageProps) {
  const headingId = useId();
  const labelledBy = props["aria-labelledby"] ?? (props.headline ? headingId : undefined);
  return (
    <section className="aoa template-page" data-template="form" aria-labelledby={labelledBy}>
      <PageContent {...props} headingId={props.headline ? headingId : undefined} />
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

/** A whole page for one round's trace. Its one child lays the page out with TraceLayout. */
export function TracePage({ children }: { children: ReactNode }) {
  return <section className="aoa trace-page" data-template="trace">{children}</section>;
}

export type TracePane = "list" | "step";
/** The trace page: a fixed bar and status, then the steps and the selected step side by side, each
 * scrolling on its own. Narrow screens show one of the two at a time, switched by tabs. */
export function TraceEmpty({ bar, text }: { bar: ReactNode; text: string }) {
  const headingId = useId();
  // Nothing to lay out, yet or at all: one centred line under the bar, with no empty panes or tabs.
  return (
    <div className="trace-layout" aria-labelledby={headingId} role="region">
      <header className="trace-bar-top">{bar}</header>
      <div className="trace-empty" id={headingId} role="status"><EmptyState title={text} /></div>
    </div>
  );
}

export function TraceLayout({ bar, headline, summary, meta, list, inspector, listLabel, inspectorLabel, pane, onPane, onKeyDown, rootRef }: {
  bar: ReactNode; headline: ReactNode; summary?: ReactNode; meta?: ReactNode;
  list: ReactNode; inspector: ReactNode; listLabel: string; inspectorLabel: string;
  pane: TracePane; onPane: (pane: TracePane) => void;
  onKeyDown?: (event: ReactKeyboardEvent<HTMLDivElement>) => void;
  rootRef?: Ref<HTMLDivElement>;
}) {
  const headingId = useId();
  return (
    <div className="trace-layout" aria-labelledby={headingId} role="region" tabIndex={-1} ref={rootRef} onKeyDown={onKeyDown}>
      <header className="trace-bar-top">{bar}</header>
      <div className="trace-status">
        <h1 id={headingId}>{headline}</h1>
        {summary && <p>{summary}</p>}
        {meta}
      </div>
      <RadixTabs.Root className="trace-tabs" value={pane} onValueChange={(value) => onPane(value as TracePane)}>
        <TabList label="查看" items={[{ value: "list", label: listLabel }, { value: "step", label: inspectorLabel }]} />
      </RadixTabs.Root>
      <div className="trace-panes">
        <section className="trace-pane trace-list-pane" aria-label={listLabel} data-active={pane === "list" || undefined}>{list}</section>
        <aside className="trace-pane trace-inspector" aria-label={inspectorLabel} data-active={pane === "step" || undefined}>{inspector}</aside>
      </div>
    </div>
  );
}

type DetailProps = PageProps & {
  onClose: () => void;
  context?: ReactNode;
  focusTitle?: boolean;
  footer?: ReactNode;
  accountability?: ReactNode;
  returnTarget?: () => HTMLElement | null;
  escapeScope?: () => HTMLElement | null;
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
const isDocked = () => dockMedia().matches;
export function DetailPanel({
  headline,
  summary,
  actions,
  children,
  footer,
  accountability,
  context,
  focusTitle,
  onClose,
  returnTarget,
  escapeScope,
}: DetailProps) {
  const id = useId();
  const [opener] = useState(() =>
    typeof document !== "undefined" && document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null,
  );
  const docked = useSyncExternalStore(subscribeDock, isDocked, neverDock);
  const anchor = useRef<HTMLSpanElement>(null);
  const [fitsSheet, setFitsSheet] = useState<boolean>();
  useLayoutEffect(() => {
    const host = anchor.current?.parentElement;
    if (!host) return;
    // A sheet needs at least 360px while the adjacent page keeps 480px.
    const measure = () => setFitsSheet(host.getBoundingClientRect().width >= 840);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(host);
    return () => observer.disconnect();
  }, []);
  const sideSheet = fitsSheet ?? false;
  const panelBody = useRef<HTMLDivElement>(null);
  const titleElement = useRef<HTMLSpanElement>(null);
  const initialFocus = focusTitle ? titleElement : panelBody;
  const lastTarget = useRef<HTMLElement | null>(null);
  useEffect(() => {
    lastTarget.current = returnTarget?.() ?? lastTarget.current;
  });
  useEffect(() => {
    if (sideSheet) initialFocus.current?.focus({ preventScroll: true });
  }, [sideSheet, initialFocus]);
  const restoreFocus = () => {
    const target = returnTarget?.() ?? lastTarget.current;
    if (target?.isConnected) {
      target.focus({ preventScroll: true });
      if (document.activeElement === target) return;
    }
    if (opener?.isConnected && opener !== document.body && !opener.closest("[hidden], [inert]")) {
      opener.focus({ preventScroll: true });
      if (document.activeElement === opener) return;
    }
    const workspace = document.querySelector<HTMLElement>("main.workspace, main");
    if (!workspace) return;
    const candidates = workspace.querySelectorAll<HTMLElement>('[data-detail-return], textarea:not([disabled]), h1');
    for (const target of [...candidates, workspace]) {
      if (target.closest("[hidden], [inert]")) continue;
      if (!target.hasAttribute("tabindex") && !target.matches("textarea,button,a[href]")) target.tabIndex = -1;
      target.focus({ preventScroll: true });
      if (document.activeElement === target) return;
    }
  };
  const close = () => {
    lastTarget.current = returnTarget?.() ?? lastTarget.current;
    onClose();
    if (sideSheet) requestAnimationFrame(restoreFocus);
  };
  useEffect(() => {
    if (!sideSheet) return;
    function onKey(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.defaultPrevented || !(event.target instanceof Element)) return;
      if (event.target.closest('[role="alertdialog"],[role="dialog"],[role="menu"],input,textarea,[contenteditable="true"]')) return;
      if (!panelBody.current?.parentElement?.contains(event.target) && !escapeScope?.()?.contains(event.target)) return;
      event.preventDefault();
      close();
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  });
  const content = (
    <>
      <div className="template-detail-bar">
        <span id={id + "-label"} ref={titleElement} tabIndex={focusTitle ? -1 : undefined} data-focus-target="">
          详情
          {context && <small className="detail-context">{context}</small>}
        </span>
        <IconButton onClick={close} label="关闭详情" onKeyDownCapture={(event) => {
          if (focusTitle && event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            close();
          }
        }}>
          <WorkbenchIcon name="close" />
        </IconButton>
      </div>
      <div className="template-detail-body" ref={panelBody} tabIndex={-1} data-focus-target="" aria-labelledby={headline ? id : undefined}>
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
  const marker = <span hidden ref={anchor} />;
  if (fitsSheet === undefined) return marker;
  if (sideSheet)
    return (<>
      {marker}
      <aside
        className={docked ? "aoa template-detail" : "aoa template-detail template-detail-sheet"}
        data-template="detail"
        aria-labelledby={headline ? id + "-label " + id : id + "-label"}
      >
        {content}
      </aside>
    </>);
  return (<>
    {marker}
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
            onOpenAutoFocus={(event) => {
              event.preventDefault();
              initialFocus.current?.focus({ preventScroll: true });
            }}
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              restoreFocus();
            }}
          >
            <Dialog.Title asChild><span className="sr-only">{headline ? <>详情 · {headline}</> : "详情"}</span></Dialog.Title>
            {content}
          </Dialog.Content>
        </OverlaySurface>
      </Dialog.Portal>
    </Dialog.Root>
  </>);
}

type RowProps = {
  title: ReactNode;
  titleSuffix?: string;
  note?: ReactNode;
  status?: ReactNode;
  attention?: Attention;
  time?: ReactNode;
  selected?: boolean;
};
type OpenRow = { href?: string; onOpen?: () => void; description?: string };
export function ListRow({
  title,
  titleSuffix,
  note,
  status,
  attention,
  time,
  selected,
  href,
  onOpen,
  description,
}: RowProps & OpenRow) {
  const content = (
    <>
      <span className="template-row-main">
        <span
          className="template-row-title"
          title={typeof title === "string" ? title : undefined}
          data-with-suffix={titleSuffix ? true : undefined}
        >
          {titleSuffix ? <><span>{title}</span><small>{titleSuffix}</small></> : title}
        </span>
        {note && <small>{note}</small>}
      </span>
      <span data-row-meta="">
        <span className="template-row-status">
          {status && <StatusWord level={attention}>{status}</StatusWord>}
        </span>
        {time != null && <span className="template-time">{time}</span>}
      </span>
    </>
  );
  if (href) {
    const link = (
      <TextLink
        href={href}
        aria-current={selected ? "true" : undefined}
        aria-description={description}
        className="template-list-row"
        onClick={(e) => {
          if (onOpen && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey) {
            e.preventDefault();
            onOpen();
          }
        }}
      >
        {content}
      </TextLink>
    );
    return description ? <Tooltip label={description}>{link}</Tooltip> : link;
  }
  if (!onOpen) return <div className="template-list-row">{content}</div>;
  return (
    <Action
      type="button"
      className="template-list-row"
      aria-current={selected ? "true" : undefined}
      onClick={onOpen}
    >
      {content}
    </Action>
  );
}
export function RecordRow({
  children,
  time,
  level,
  href,
  onOpen,
  fitTime,
}: {
  children: ReactNode;
  time?: ReactNode;
  level?: Attention;
  href?: string;
  onOpen?: () => void;
  fitTime?: boolean;
}) {
  const layout = fitTime ? { gridTemplateColumns: "minmax(0, 1fr) auto" } : undefined;
  const content = (
    <>
      <span>{children}</span>
      <span className="template-time">{time}</span>
    </>
  );
  return href ? (
    <TextLink className="template-record" style={layout} href={href} onClick={e => {
      if (onOpen && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) { e.preventDefault(); onOpen(); }
    }}>
      {content}
    </TextLink>
  ) : (
    <div className="template-record" style={layout} data-attention={level}>{level && <StatusMark level={level} />}{content}</div>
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
