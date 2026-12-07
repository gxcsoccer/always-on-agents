import { matchConsoleRoute } from "../../../src/web/console-routes";

// A tab-local salt keeps addresses scoped across reloads without storing the viewer's email in history.
export async function navigationScope(email: string): Promise<string> {
  let salt = sessionStorage.getItem("aoa.navigation-salt");
  if (!salt) {
    salt = crypto.randomUUID();
    sessionStorage.setItem("aoa.navigation-salt", salt);
  }
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(salt + ":" + email));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

type Origin = { viewer: string; address: string };

function workspaceAgent(address: string) {
  const route = matchConsoleRoute(address.split("?")[0]);
  if (route && ["chat", "private-chat", "works", "workflows"].includes(route.page)) return route.agent;
}

export function settingsAgent(address: string) {
  const route = matchConsoleRoute(address.split("?")[0]);
  if (route && ["settings", "github", "account-settings", "members", "authorizations"].includes(route.page)) {
    return route.agent;
  }
}

export function returnToWork(saved: unknown, viewer: string, agent?: string): string {
  if (viewer && agent && saved && typeof saved === "object" && "viewer" in saved && saved.viewer === viewer &&
      "address" in saved && typeof saved.address === "string" && workspaceAgent(saved.address) === agent) {
    return saved.address;
  }
  return agent ? "/a/" + agent : "/";
}

export function settingsOrigin(from: string, to: string, viewer: string, saved: unknown): Origin | undefined {
  const agent = settingsAgent(to);
  if (!viewer || !agent) return;
  if (workspaceAgent(from) === agent) return { viewer, address: from };
  if (settingsAgent(from) === agent) return { viewer, address: returnToWork(saved, viewer, agent) };
}
