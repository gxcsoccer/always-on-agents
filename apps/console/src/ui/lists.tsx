import { Action, TextLink, Input } from "./controls";
import { WorkbenchIcon } from "../components/WorkbenchIcon";
import type { ReactNode } from "react";
import { RadioGroup, Tabs as RadixTabs } from "radix-ui";
import { IconSearch } from "./icons";
import { Glyph, type Attention } from "./controls";

export type WorkRow = {
  id: string;
  title: string;
  note?: string;
  href?: string;
  dateTime?: string;
  fullTime?: string;
  time: string;
  source: string;
  result: string;
  level?: Attention;
};
export function WorkRows({
  rows,
  onOpen,
  empty,
}: {
  rows: WorkRow[];
  onOpen: (row: WorkRow) => void;
  empty: ReactNode;
}) {
  if (!rows.length) return <>{empty}</>;
  return (
    <div className="aoa-rows">
      <div aria-hidden="true" className="aoa-rows__head">
        <span>时间</span>
        <span>工作</span>
        <span>来源</span>
        <span>结果</span>
      </div>
      {rows.map((row) => {
        const content = (
          <>
            <time className="aoa-row__time" dateTime={row.dateTime} title={row.fullTime}>
              {row.time}
            </time>
            <span className="aoa-row__main">
              <span className="aoa-row__title" title={row.title}>
                {row.title}
              </span>
              {row.note && <span className="aoa-row__note">{row.note}</span>}
            </span>
            <span className="aoa-row__where">{row.source}</span>
            <span className="aoa-row__result" data-level={row.level}>
              {row.result}
            </span>
          </>
        );
        return row.href ? (
          <TextLink
            className="aoa-row"
            key={row.id}
            href={row.href}
            onClick={(e) => {
              if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
              e.preventDefault();
              onOpen(row);
            }}
          >
            {content}
          </TextLink>
        ) : (
          <Action type="button" key={row.id} className="aoa-row" onClick={() => onOpen(row)}>
            {content}
          </Action>
        );
      })}
    </div>
  );
}
type Option = { value: string; label: string };
type SegmentProps = {
  label: string;
  options: Option[];
  value: string;
  onChange: (value: string) => void;
};
export function Segment({ label, options, value, onChange }: SegmentProps) {
  return (
      <RadioGroup.Root
        className="aoa-seg"
        aria-label={label}
        value={value}
        onValueChange={onChange}
      >
        {options.map((item) => (
          <RadioGroup.Item className="aoa-segment" key={item.value} value={item.value}>
            {item.label}
          </RadioGroup.Item>
        ))}
      </RadioGroup.Root>
  );
}
export function Filters({ children, ...props }: SegmentProps & { children?: ReactNode }) {
  return <div className="aoa-filters"><Segment {...props} />{children}</div>;
}
export function SearchField({
  label,
  value,
  onChange,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <label className="aoa-field-target">
      <span className="aoa-input">
        <Glyph icon={IconSearch} inline />
        <Input
          insideLabel
          type="search"
          aria-label={label}
          placeholder={label}
          value={value}
          onChange={(e) => onChange(e.target.value)}
        />
      </span>
    </label>
  );
}
export function TabList({
  label,
  items,
  disabled,
  end,
}: {
  label: string;
  items: { value: string; label?: string; count?: number | string; unavailable?: string }[];
  disabled?: boolean;
  end?: ReactNode;
}) {
  const list = (
    <RadixTabs.List className="aoa-tabs" aria-label={label}>
      {items.map((item) => (
        <RadixTabs.Trigger
          key={item.value}
          value={item.value}
          disabled={disabled || !!item.unavailable}
          aria-description={item.unavailable}
        >
          {item.label ?? item.value}{item.count !== undefined && <small>{item.count}</small>}
        </RadixTabs.Trigger>
      ))}
    </RadixTabs.List>
  );
  if (!end) return list;
  return (
    <div className="aoa-tabs-bar">
      {list}
      {end}
    </div>
  );
}

export function Tabs({
  label,
  items,
  defaultValue,
  value,
  onValueChange,
}: {
  label: string;
  items: (Option & { content: ReactNode })[];
  defaultValue?: string;
  value?: string;
  onValueChange?: (value: string) => void;
}) {
  return (
    <RadixTabs.Root defaultValue={defaultValue} value={value} onValueChange={onValueChange}>
      <TabList label={label} items={items} />
      {items.map((item) => (
        <RadixTabs.Content className="aoa-tabbody" key={item.value} value={item.value}>
          {item.content}
        </RadixTabs.Content>
      ))}
    </RadixTabs.Root>
  );
}

export function Panel({ title, children, inset = false }: { title: string; children: ReactNode; inset?: boolean }) {
  return (
    <section aria-label={title}>
      <div className="aoa-section">
        <h2>{title}</h2>
      </div>
      <div className="aoa-panel" style={inset ? { borderRadius: "var(--aoa-radius-control)" } : undefined}>{children}</div>
    </section>
  );
}
export function PanelRow({
  title,
  description,
  action,
}: {
  title: string;
  description?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="aoa-panel__row">
      <div className="aoa-panel__main">
        <div className="aoa-panel__title">{title}</div>
        {description && <p className="aoa-panel__note">{description}</p>}
      </div>
      {action}
    </div>
  );
}
export function PanelValue({ label, value }: { label: string; value: ReactNode }) {
  return (
    <dl className="aoa-panel__row aoa-panel__row--kv">
      <dt>{label}</dt>
      <dd>{value}</dd>
    </dl>
  );
}

export function Facts({ values }: { values: Record<string, ReactNode> }) {
  return (
    <dl className="run-facts">
      {Object.entries(values).map(
        ([label, value]) =>
          value != null &&
          value !== "" && (
            <div key={label}>
              <dt>{label}</dt>
              <dd>{value}</dd>
            </div>
          ),
      )}
    </dl>
  );
}

export function Disclosure({ label, children }: { label: ReactNode; children: ReactNode }) {
  return (
    <details className="fact-disclosure">
      <summary>
        <WorkbenchIcon name="disclosure" size={14} />
        {label}
      </summary>
      {children}
    </details>
  );
}
