import { useEffect, useId, useRef, useState, type ReactElement, type ReactNode } from "react";
import { Dialog } from "radix-ui";
import { Action, IconButton, Input } from "./controls";
import { Glyph, IconSearch, WorkbenchIcon, type TablerIcon } from "./icons";
import { OverlaySurface } from "./Surface";

export interface CommandGroup {
  label: string;
  recentLabel: string;
  items: { id: string; title: string; detail: string; icon: TablerIcon }[];
}

interface PaletteProps {
  label: string;
  trigger?: ReactElement | null;
  groups: CommandGroup[];
  empty: string;
  noMatch: string;
  readStatus?: string;
  resultNote?: string;
  onQueryChange?: (query: string) => void;
  footer?: (query: string) => ReactNode;
  open?: boolean;
  onOpenChange?: (value: boolean) => void;
  onSelect: (id: string) => void;
}

function isImeKey(event: KeyboardEvent) {
  // Safari can end composition just before the candidate-confirming keydown.
  return event.isComposing || event.keyCode === 229;
}

export function CommandPalette({ trigger, open, onOpenChange, ...props }: PaletteProps) {
  const [localOpen, setLocalOpen] = useState(false);
  const change = (value: boolean) => {
    setLocalOpen(value);
    onOpenChange?.(value);
  };
  return (
    <Dialog.Root open={open ?? localOpen} onOpenChange={change}>
      {trigger && <Dialog.Trigger asChild>{trigger}</Dialog.Trigger>}
      <Dialog.Portal>
        <OverlaySurface>
          <Dialog.Overlay className="aoa-command-overlay" />
          <PaletteContents {...props} onSelect={id => { change(false); props.onSelect(id); }} />
        </OverlaySurface>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function PaletteContents({ label, groups, empty, noMatch, readStatus, resultNote, onQueryChange, footer, onSelect }: Omit<PaletteProps, "trigger" | "open" | "onOpenChange">) {
  const listId = useId();
  const input = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [activeId, setActiveId] = useState<string | null>(null);
  const term = query.trim().normalize("NFC").toLocaleLowerCase();
  const matches = groups.map(group => ({
    ...group,
    items: group.items.filter(item => (item.title + " " + item.detail).normalize("NFC").toLocaleLowerCase().includes(term)),
  })).filter(group => group.items.length);
  const items = matches.flatMap(group => group.items);
  const index = Math.max(0, items.findIndex(item => item.id === activeId));
  const active = items[index]?.id;
  const optionId = (id: string) => listId + "-" + id;
  useEffect(() => {
    if (active) document.getElementById(listId + "-" + active)?.scrollIntoView?.({ block: "nearest" });
  }, [active, listId]);
  return (
    <Dialog.Content className="aoa-command" aria-describedby={undefined}
      onEscapeKeyDown={event => { if (isImeKey(event)) event.preventDefault(); }}
      onOpenAutoFocus={event => { event.preventDefault(); input.current?.focus(); }}>
      <Dialog.Title className="sr-only">{label}</Dialog.Title>
      <div className="aoa-command-field">
        <Glyph icon={IconSearch} />
        <Input ref={input} insideLabel role="combobox" aria-label={label} placeholder={label}
          maxLength={100} autoComplete="off" aria-autocomplete="list" aria-expanded="true" aria-controls={listId}
          aria-activedescendant={active ? optionId(active) : undefined}
          value={query} onChange={event => { setQuery(event.target.value); onQueryChange?.(event.target.value); setActiveId(null); }}
          onKeyDown={event => {
            if (isImeKey(event.nativeEvent) || !items.length) return;
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              const offset = event.key === "ArrowDown" ? 1 : -1;
              setActiveId(items[(index + offset + items.length) % items.length].id);
            } else if (event.key === "Enter" && active) {
              event.preventDefault();
              onSelect(active);
            }
          }} />
        <Dialog.Close asChild><IconButton label="关闭搜索"><WorkbenchIcon name="close" /></IconButton></Dialog.Close>
      </div>
      <div className="aoa-command-list" id={listId} role="listbox" aria-label="搜索结果">
        {matches.map(group => (
          <div role="group" key={group.label} aria-label={term ? group.label : group.recentLabel}>
            <p aria-hidden="true">{term ? group.label : group.recentLabel}</p>
            {group.items.map(item => (
              <Action type="button" key={item.id} id={optionId(item.id)} role="option" aria-selected={item.id === active}
                tabIndex={-1} onMouseDown={event => event.preventDefault()} onClick={() => onSelect(item.id)}>
                <Glyph icon={item.icon} /><span>{item.title}</span><small>{item.detail}</small>
              </Action>
            ))}
          </div>
        ))}
      </div>
      {(resultNote || !items.length) && <p className="aoa-command-empty" role="status">{resultNote ?? readStatus ?? (term ? noMatch : empty)}</p>}
      {footer && (
        <footer>
          {footer(query)}
          <small
            aria-hidden="true"
            style={{
              marginInlineStart: "auto",
              color: "var(--aoa-secondary)",
              font: "var(--aoa-type-caption)",
            }}
          >
            ↑↓ 选择 · ↵ 打开 · Esc 关闭
          </small>
        </footer>
      )}
    </Dialog.Content>
  );
}
