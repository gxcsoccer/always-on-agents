import { createContext, type ReactNode } from "react";

// A docked detail shares the workspace, while its list keeps the navigation trigger.
export const WorkspaceNavigation = createContext<ReactNode>(null);

export function WorkspaceToolbar({
  list,
  navigation,
  title,
  context,
  locationOnly = false,
  conversation = false,
  leading,
  status,
  action,
}: {
  list?: boolean;
  navigation: ReactNode;
  title: string;
  context?: string;
  locationOnly?: boolean;
  conversation?: boolean;
  leading?: ReactNode;
  status?: ReactNode;
  action?: ReactNode;
}) {
  const Title = locationOnly ? "span" : "h1";
  return (
    <header className="workspace-toolbar" data-conversation={conversation || undefined} data-list={list || undefined} data-detail={leading ? true : undefined}>
      <div className="toolbar-leading">
        {navigation}
        {leading}
      </div>
      <Title
        id="workspace-title"
        style={
          locationOnly
            ? { color: "var(--aoa-secondary)", font: "var(--aoa-type-label)" }
            : undefined
        }
      >
        {title}
      </Title>
      {context && <span className="toolbar-context">{context}</span>}
      {status}
      {action && <div className="toolbar-actions">{action}</div>}
    </header>
  );
}
