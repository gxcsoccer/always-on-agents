import type { ButtonHTMLAttributes, ReactNode } from "react";
import type { TablerIcon } from "@tabler/icons-react";

export type Attention = "wait" | "unsure" | "fail";
export function Glyph({ icon: Icon, inline = false }: { icon: TablerIcon; inline?: boolean }) {
  return <Icon className="aoa-icon" aria-hidden="true" size={inline ? 14 : 16} stroke={1.3} />;
}

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement>;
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
export function IconButton({
  icon,
  label,
  ...props
}: Omit<ButtonProps, "children"> & { icon: TablerIcon; label: string }) {
  return (
    <button type="button" {...props} className="aoa-iconbtn" aria-label={label} title={label}>
      <Glyph icon={icon} />
    </button>
  );
}
export function Badge({
  count,
  label,
  needsAttention = false,
}: {
  count?: number;
  label: string;
  needsAttention?: boolean;
}) {
  return (
    <span
      role="img"
      title={label}
      aria-label={label}
      className={
        count === undefined
          ? "aoa-dot"
          : needsAttention
            ? "aoa-badge aoa-badge--needs"
            : "aoa-badge"
      }
    >
      {count}
    </span>
  );
}
export function EmptyState({
  title,
  reason,
  action,
}: {
  title: string;
  reason: string;
  action?: ReactNode;
}) {
  return (
    <div className="aoa-empty">
      <b>{title}</b>
      <p>{reason}</p>
      {action}
    </div>
  );
}
