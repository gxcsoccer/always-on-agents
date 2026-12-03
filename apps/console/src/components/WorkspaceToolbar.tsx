import type { ReactNode } from "react";

export function WorkspaceToolbar({
  navigation,
  title,
  context,
  leading,
  status,
  action,
}: {
  navigation: ReactNode;
  title: string;
  context?: string;
  leading?: ReactNode;
  status?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <header className="workspace-toolbar" data-detail={leading ? true : undefined}>
      <div className="toolbar-leading">
        {navigation}
        {leading}
      </div>
      <h1 id="workspace-title" title={title}>
        {title}
      </h1>
      {context && <span className="toolbar-context">{context}</span>}
      {status}
      {action && <div className="toolbar-actions">{action}</div>}
    </header>
  );
}
