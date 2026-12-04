import { useEffect, useRef } from "react";
import { Tooltip } from "radix-ui";
import { IconButton } from "./IconButton";
import { WorkbenchIcon } from "./WorkbenchIcon";

export function SidebarToggle({
  expanded,
  controls,
  onToggle,
  className = "",
}: {
  expanded: boolean;
  controls: string;
  onToggle: () => void;
  className?: string;
}) {
  const button = useRef<HTMLButtonElement>(null);
  const mac = /Mac|iPhone|iPad/.test(navigator.platform);
  const label = expanded ? "收起侧栏" : "展开侧栏";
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
  return (
    <Tooltip.Provider delayDuration={350}>
      <Tooltip.Root>
        <Tooltip.Trigger asChild>
          <IconButton
            ref={button}
            label={label}
            title={undefined}
            className={"sidebar-toggle " + className}
            aria-controls={controls}
            aria-expanded={expanded}
            aria-keyshortcuts={mac ? "Meta+Shift+S" : "Control+Shift+S"}
            onClick={onToggle}
          >
            <WorkbenchIcon name="sidebar" />
          </IconButton>
        </Tooltip.Trigger>
        <Tooltip.Portal>
          <Tooltip.Content
            className="shortcut-tooltip"
            side="bottom"
            sideOffset={6}
            collisionPadding={8}
          >
            {label}
            <kbd>{mac ? "⇧⌘S" : "Ctrl+Shift+S"}</kbd>
          </Tooltip.Content>
        </Tooltip.Portal>
      </Tooltip.Root>
    </Tooltip.Provider>
  );
}
