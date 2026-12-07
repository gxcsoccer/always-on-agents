import { useEffect, useRef } from "react";
import { Action, Tooltip } from "../ui/controls";
import { IconButton } from "./IconButton";
import { WorkbenchIcon } from "./WorkbenchIcon";

export function SidebarToggle({
  expanded,
  controls,
  onToggle,
  row = false,
  className = "",
}: {
  expanded: boolean;
  controls: string;
  onToggle: () => void;
  row?: boolean;
  className?: string;
}) {
  const button = useRef<HTMLButtonElement>(null);
  const mac = /Mac|iPhone|iPad/.test(navigator.platform);
  const label = expanded ? "收起侧栏" : "展开侧栏";
  const keyHint = mac ? "⇧⌘S" : "Ctrl+Shift+S";
  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if (
        event.key.toLowerCase() !== "s" ||
        !event.shiftKey ||
        event.altKey ||
        !(mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey) ||
        event.defaultPrevented ||
        event.isComposing ||
        !button.current?.getClientRects().length
      )
        return;
      const origin = event.target;
      if (
        origin instanceof HTMLElement &&
        (origin.isContentEditable || origin.closest("input,textarea,select"))
      )
        return;
      if (
        document.querySelector(
          '[role="dialog"][data-state="open"],[role="menu"][data-state="open"]',
        )
      )
        return;
      event.preventDefault();
      if (event.repeat) return;
      if (origin instanceof Node && document.getElementById(controls)?.contains(origin)) {
        button.current.focus({ preventScroll: true });
      }
      button.current.click();
    }
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, [mac, controls]);
  if (row) {
    const control = (
      <Action
        ref={button}
        type="button"
        className={("aoa-nav sidebar-toggle " + className).trim()}
        aria-describedby={undefined}
        aria-description={keyHint}
        aria-label={label}
        aria-controls={controls}
        aria-expanded={expanded}
        aria-keyshortcuts={mac ? "Meta+Shift+S" : "Control+Shift+S"}
        onClick={onToggle}
      >
        <WorkbenchIcon name="sidebar" />
        <span className="aoa-nav__label">{label}</span>
        {expanded && <kbd>{keyHint}</kbd>}
      </Action>
    );
    // Keep one stable trigger element across expanded/collapsed states so keyboard focus never drops to body.
    return (
      <Tooltip side="right" disabled={expanded} label={<>{label}<kbd>{keyHint}</kbd></>}>
        {control}
      </Tooltip>
    );
  }
  return (
    <IconButton
      ref={button}
      label={label}
      side="right"
      shortcut={keyHint}
      className={"sidebar-toggle " + className}
      aria-controls={controls}
      aria-expanded={expanded}
      aria-keyshortcuts={mac ? "Meta+Shift+S" : "Control+Shift+S"}
      onClick={onToggle}
    >
      <WorkbenchIcon name="sidebar" />
    </IconButton>
  );
}
