import { AlertDialog as RadixDialog, DropdownMenu } from "radix-ui";
import type { ReactElement, ReactNode } from "react";
import { useEffect } from "react";
import { OverlaySurface } from "./Surface";
import { Action, Button, Glyph } from "./controls";
import { IconCheck } from "./icons";

export function Dialog({
  trigger,
  title,
  description,
  confirm,
  irreversible = false,
  onConfirm,
}: {
  trigger: ReactElement;
  title: string;
  description: string;
  confirm: string;
  irreversible?: boolean;
  onConfirm: () => void;
}) {
  return (
    <RadixDialog.Root>
      <RadixDialog.Trigger asChild>{trigger}</RadixDialog.Trigger>
      <RadixDialog.Portal>
        <OverlaySurface>
          <RadixDialog.Overlay className="aoa-scrim" />
          <RadixDialog.Content className="aoa-dialog">
            <RadixDialog.Title>{title}</RadixDialog.Title>
            <RadixDialog.Description>{description}</RadixDialog.Description>
            <div className="aoa-dialog__foot">
              <RadixDialog.Cancel asChild>
                <Button>取消</Button>
              </RadixDialog.Cancel>
              <RadixDialog.Action asChild>
                <Button variant={irreversible ? "danger" : "primary"} onClick={onConfirm}>
                  {confirm}
                </Button>
              </RadixDialog.Action>
            </div>
          </RadixDialog.Content>
        </OverlaySurface>
      </RadixDialog.Portal>
    </RadixDialog.Root>
  );
}
export function Menu({
  label,
  trigger,
  items,
  selected,
}: {
  label?: string;
  selected?: string;
  trigger: ReactElement;
  items: { value?: string; label: string; onSelect: () => void }[];
}) {
  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger asChild>{trigger}</DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <OverlaySurface>
          <DropdownMenu.Content align="end" sideOffset={4} aria-label={label} className="aoa-menu">
            {selected !== undefined ? (
              <DropdownMenu.RadioGroup value={selected}>
                {items.map((item) => {
                  const value = item.value ?? item.label;
                  return (
                    <DropdownMenu.RadioItem
                      className="aoa-menu__item"
                      key={value}
                      value={value}
                      onSelect={item.onSelect}
                    >
                      {item.label}
                      <DropdownMenu.ItemIndicator className="aoa-menu__check">
                        <Glyph icon={IconCheck} inline />
                      </DropdownMenu.ItemIndicator>
                    </DropdownMenu.RadioItem>
                  );
                })}
              </DropdownMenu.RadioGroup>
            ) : (
              items.map((item) => (
                <DropdownMenu.Item
                  className="aoa-menu__item"
                  key={item.value ?? item.label}
                  onSelect={item.onSelect}
                >
                  {item.label}
                </DropdownMenu.Item>
              ))
            )}
          </DropdownMenu.Content>
        </OverlaySurface>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}
export function Banner({ children, action }: { children: ReactNode; action: ReactNode }) {
  return (
    <aside className="aoa-banner">
      <p>{children}</p>
      {action}
    </aside>
  );
}
export function Toast({
  message,
  onDismiss,
  action,
}: {
  message: string;
  onDismiss: () => void;
  action?: { label: string; onAction: () => void };
}) {
  useEffect(() => {
    const timer = window.setTimeout(onDismiss, action ? 5200 : 4000);
    return () => window.clearTimeout(timer);
  }, [message, onDismiss, action]);
  return (
    <div className="aoa-toast" role="status">
      <span>{message}</span>
      {action && (
        <Action
          type="button"
          onClick={() => {
            action.onAction();
            onDismiss();
          }}
          style={{ textDecoration: "underline", paddingInline: "4px" }}
        >
          {action.label}
        </Action>
      )}
    </div>
  );
}
