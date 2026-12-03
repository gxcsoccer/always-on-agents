import { Tabs } from "radix-ui";

export type SectionTab = {
  value: string;
  label?: string;
  unavailable?: string;
};

export function SectionTabs({
  label,
  items,
  disabled,
}: {
  label: string;
  items: SectionTab[];
  disabled?: boolean;
}) {
  return (
    <Tabs.List className="section-tabs" aria-label={label}>
      {items.map((item) => (
        <Tabs.Trigger
          key={item.value}
          value={item.value}
          disabled={disabled || !!item.unavailable}
          title={item.unavailable}
          aria-description={item.unavailable}
        >
          {item.label ?? item.value}
        </Tabs.Trigger>
      ))}
    </Tabs.List>
  );
}
