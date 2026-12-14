/** Browser navigation and the Worker's HTML fallback must recognize the same pages. */
const agentPages = [
  ["chat", /^$/],
  ["members", /^\/(?:settings\/)?members$/],
  ["settings", /^\/settings$/],
  ["channel-settings", /^\/settings\/channels\/([a-z0-9_-]+)$/],
  ["github", /^\/settings\/github$/],
  ["tools", /^\/settings\/tools$/],
  ["authorizations", /^\/settings\/authorizations(?:\/([a-f0-9]{32}))?$/],
  ["account-settings", /^\/settings\/account$/],
  ["workflows", /^\/workflows(?:\/([a-f0-9]{64}|mcpwf_[a-f0-9]{16}))?$/],
  ["works", /^\/works(?:\/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}))?$/],
  ["runs", /^\/runs\/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/],
] as const;

type ConsoleRoute = {
  page: (typeof agentPages)[number][0] | "home" | "agents";
  agent?: string;
  id?: string;
};

const workspacePath = /^\/a\/([a-z0-9][a-z0-9-]{0,39})(\/.*)?$/;

// Only extensionless workspace links are browser page candidates.
export function workspacePageAgent(path: string): string | undefined {
  const match = workspacePath.exec(path);
  if (match?.[2] && /^(?:\/[a-zA-Z0-9_-]+)+\/?$/.test(match[2])) return match[1];
}

// Pages that expose both an index and a detail may use either template at that route.
export const consoleRouteTemplates = {
  chat: ["ConversationPage", "ListPage"],
  members: ["FormPage"],
  settings: ["FormPage"],
  github: ["FormPage"],
  tools: ["FormPage"],
  "channel-settings": ["FormPage"],
  authorizations: ["FormPage"],
  "account-settings": ["FormPage"],
  workflows: ["ListPage", "DetailPanel"],
  works: ["ListPage", "DetailPanel"],
  runs: ["TracePage"],
  home: ["ListPage"],
  agents: ["ListPage"],
} as const satisfies Record<ConsoleRoute["page"], readonly string[]>;

export function matchConsoleRoute(pathname: string): ConsoleRoute | undefined {
  if (pathname === "/") return { page: "home" };
  if (pathname === "/settings") return { page: "settings" };
  if (pathname === "/account/agents") return { page: "agents" };

  const match = workspacePath.exec(pathname);
  if (!match) return;
  const path = (match[2] ?? "").replace(/\/$/, "");
  for (const [page, pattern] of agentPages) {
    const detail = pattern.exec(path);
    if (detail) return { page, agent: match[1], id: detail[1] };
  }
}
