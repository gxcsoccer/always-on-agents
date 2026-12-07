import { Action } from "./controls";
import { IconLayoutSidebar, IconSearch, IconSettings } from "./icons";
import type { TablerIcon } from "./icons";
import type { ReactNode } from "react";
import { Glyph, IconButton, Tooltip } from "./controls";

export function SidebarRow({
  label,
  description,
  hint,
  icon,
  dot,
  compact,
  sub,
  muted,
  current,
  expanded,
  end,
  onClick,
}: {
  label: string;
  description?: string;
  hint?: string;
  icon?: TablerIcon;
  dot?: boolean;
  compact?: boolean;
  sub?: boolean;
  muted?: boolean;
  current?: boolean;
  expanded?: boolean;
  end?: ReactNode;
  onClick: () => void;
}) {
  if (compact && sub) return null;
  const control = (
    <Action
      type="button"
      className={"aoa-nav" + (sub ? " aoa-nav--sub" : "")}
      data-muted={muted || undefined}
      aria-current={current ? "page" : undefined}
      aria-expanded={expanded}
      aria-label={description ?? label}
      aria-describedby={undefined}
      aria-description={hint}
      onClick={onClick}
    >
      {icon && <Glyph icon={icon} />}
      {!icon && dot && <span className="aoa-dot" aria-hidden="true" />}
      <span className="aoa-nav__label">{label}</span>
      {end}
    </Action>
  );
  const compactLabel = hint ? `${description ?? label} · ${hint}` : (description ?? label);
  return compact ? <Tooltip label={compactLabel} side="right">{control}</Tooltip> : control;
}

export function Sidebar({
  name,
  compact,
  header,
  subheader,
  footerEnd,
  onToggle,
  onSearch,
  onSettings,
  settingsCurrent,
  children,
}: {
  name: string;
  compact: boolean;
  header?: ReactNode;
  subheader?: ReactNode;
  footerEnd?: ReactNode;
  onToggle?: () => void;
  onSearch?: () => void;
  onSettings?: () => void;
  settingsCurrent?: boolean;
  children: ReactNode;
}) {
  return (
    <nav className="aoa-sidebar" data-compact={compact} aria-label={name + "导航"}>
      <div className="aoa-sidebar__head">
        {header ?? <span className="aoa-sidebar__name">{name}</span>}
        {onSearch && <IconButton label="搜索" icon={IconSearch} onClick={onSearch} />}
        {onToggle && (
          <IconButton
            label={compact ? "展开侧栏" : "收起侧栏"}
            aria-expanded={!compact}
            icon={IconLayoutSidebar}
            onClick={onToggle}
          />
        )}
      </div>
      {subheader}
      <div className="aoa-sidebar__items">{children}</div>
      {(onSettings || footerEnd) && (
        <div className="aoa-sidebar__foot">
          {footerEnd}
          {onSettings && (
            <SidebarRow
              label="设置"
              icon={IconSettings}
              compact={compact}
              current={settingsCurrent}
              onClick={onSettings}
            />
          )}
        </div>
      )}
    </nav>
  );
}

export function Toolbar({
  title,
  context,
  action,
}: {
  title: string;
  context?: string;
  action?: ReactNode;
}) {
  return (
    <header className="aoa-toolbar">
      <span className="aoa-toolbar__title">{title}</span>
      <span className="aoa-toolbar__sub">{context}</span>
      {action}
    </header>
  );
}
export function PageHeader({ title, description }: { title: string; description?: string }) {
  return (
    <header className="aoa-pagehead">
      <h1>{title}</h1>
      {description && <p>{description}</p>}
    </header>
  );
}
