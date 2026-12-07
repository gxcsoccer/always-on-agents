import { Tooltip as RadixTooltip } from "radix-ui";
import { Glyph } from "./icons";
import { OverlaySurface } from "./Surface";
export { Glyph } from "./icons";
import type { ComponentPropsWithRef, ReactElement, ReactNode } from "react";
import type { TablerIcon } from "./icons";

export type Attention = "wait" | "unsure" | "fail";
type ButtonProps = ComponentPropsWithRef<"button">;
export function Button({
  variant = "secondary",
  className = "",
  type = "button",
  ...props
}: ButtonProps & {
  variant?: "primary" | "secondary" | "quiet" | "danger";
}) {
  return <button type={type} className={`aoa-btn aoa-btn--${variant} ${className}`} {...props} />;
}
// Native form behavior and event forwarding also apply to controls with a bespoke layout.
export function Action({ className = "", ...props }: ComponentPropsWithRef<"button">) {
  const selected = [props["aria-current"], props["aria-pressed"], props["aria-selected"]]
    .some(value => value != null && value !== false && value !== "false" && value !== "mixed");
  return <button {...props} data-selected={selected || undefined} className={("aoa-action " + className).trim()} />;
}
export function TextLink({ className = "", standalone = false, ...props }: ComponentPropsWithRef<"a"> & {standalone?: boolean}) {
  return <a {...props} className={["aoa-link", standalone && "aoa-link--standalone", className].filter(Boolean).join(" ")} />;
}
export function Tooltip({ children, label, side = "bottom", disabled = false }: {
  children: ReactElement;
  label: ReactNode;
  side?: "right" | "bottom";
  disabled?: boolean;
}) {
  return (
    <RadixTooltip.Provider delayDuration={350} disableHoverableContent>
      <RadixTooltip.Root open={disabled ? false : undefined}>
        <RadixTooltip.Trigger asChild>{children}</RadixTooltip.Trigger>
        <RadixTooltip.Portal>
          <OverlaySurface>
            <RadixTooltip.Content className="shortcut-tooltip" side={side} sideOffset={6} collisionPadding={8}>
              {label}
            </RadixTooltip.Content>
          </OverlaySurface>
        </RadixTooltip.Portal>
      </RadixTooltip.Root>
    </RadixTooltip.Provider>
  );
}

export function IconButton({
  icon, label, children, className = "", side, shortcut, ...button
}: Omit<ButtonProps, "title"> & {
  icon?: TablerIcon;
  label: string;
  side?: "right" | "bottom";
  shortcut?: string;
}) {
  return (
    <Tooltip side={side} label={<>{label}{shortcut && <kbd>{shortcut}</kbd>}</>}>
      <button type="button" {...button} aria-describedby={undefined} aria-description={shortcut} className={("aoa-iconbtn " + className).trim()} aria-label={label}>
        {icon ? <Glyph icon={icon} /> : children}
      </button>
    </Tooltip>
  );
}

export function Input({
  className = "",
  insideLabel = false,
  ...props
}: ComponentPropsWithRef<"input"> & { insideLabel?: boolean }) {
  const field = <input {...props} className={("aoa-field " + className).trim()} />;
  return insideLabel ? field : <label className="aoa-field-target">{field}</label>;
}
export function Badge({
  count,
  label,
  suffix,
  needsAttention = false,
}: {
  count?: number | string;
  label: string;
  suffix?: string;
  needsAttention?: boolean;
}) {
  return (
    <span
      role="img"
      data-nav-count={count !== undefined || undefined}
      aria-label={label}
      className={
        count === undefined
          ? "aoa-dot"
          : needsAttention
            ? "aoa-badge aoa-badge--needs"
            : "aoa-badge"
      }
    >
      {count}{suffix && " " + suffix}
    </span>
  );
}
export function EmptyState({
  title,
  reason,
  action,
}: {
  title: string;
  reason?: string;
  action?: ReactNode;
}) {
  return (
    <div className="aoa-empty">
      <b>{title}</b>
      {reason && <p>{reason}</p>}
      {action}
    </div>
  );
}
