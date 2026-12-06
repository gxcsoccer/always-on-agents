import { matchConsoleRoute } from "../../../src/web/console-routes";

type Origin = { viewer: string; address: string };

function workspaceAgent(address: string) {
  const route = matchConsoleRoute(address.split("?")[0]);
  if (route && ["chat", "works", "workflows"].includes(route.page)) return route.agent;
}

export function settingsAgent(address: string) {
  const route = matchConsoleRoute(address.split("?")[0]);
  if (route && ["settings", "github", "account-settings", "members", "authorizations"].includes(route.page)) {
    return route.agent;
  }
}

export function returnToWork(saved: unknown, viewer: string, agent?: string): string {
  if (agent && saved && typeof saved === "object" && "viewer" in saved && saved.viewer === viewer &&
      "address" in saved && typeof saved.address === "string" && workspaceAgent(saved.address) === agent) {
    return saved.address;
  }
  return agent ? "/a/" + agent : "/";
}

export function settingsOrigin(from: string, to: string, viewer: string, saved: unknown): Origin | undefined {
  const agent = settingsAgent(to);
  if (!agent) return;
  if (workspaceAgent(from) === agent) return { viewer, address: from };
  if (settingsAgent(from) === agent) return { viewer, address: returnToWork(saved, viewer, agent) };
}
