import type { Need, Text } from "./declarations";
import type { EventSource } from "./github/bundle";
import { CAPABILITIES, TOKEN_PERMISSIONS, watchRequirements, WATCH_EVENTS, type AppEvent } from "./github-capabilities";

type Facts = { event?: AppEvent; permissions: Readonly<Need["permissions"]> };
const text = (en: string, zh: string): Text => ({ en, "zh-CN": zh });
function need(key: string, label: Text, facts: Facts, when?: string): Need {
  const events = facts.event ? [facts.event] : [];
  return { key, label, reason: events.length
    ? text("Receive the repository event for this action.", "接收此操作所需的仓库事件。")
    : text("Use the repository permissions required for this action.", "使用此操作所需的仓库权限。"),
    permissions: { ...facts.permissions }, events, ...(when && { when }) };
}

// The deployed capability tables own the permission levels. Repository webhook delivery
// and reading private data through an installation are separate facts of the same watch.
export const githubRequirements: Need[] = [];
export const githubEventSources: EventSource[] = [];
for (const [use, permissions] of Object.entries(TOKEN_PERMISSIONS)) {
  githubRequirements.push(need("token." + use, text("Installation access · " + use, "安装授权 · " + use),
    { permissions }, "usesInstallation"));
}
for (const [key, capability] of Object.entries(CAPABILITIES)) {
  const label = text("Repository capability · " + key, "仓库能力 · " + key);
  const requirement = need("cap." + key, label, capability);
  githubRequirements.push(requirement);
  if ("event" in capability && capability.event) githubEventSources.push({ key, label, event: capability.event, needs: [requirement.key],
    match: key.startsWith("ci.") ? "ciMatch" : "mentionMatch" });
}
for (const kind of Object.keys(WATCH_EVENTS) as (keyof typeof WATCH_EVENTS)[]) {
  const label = text("Watch · " + kind, "订阅 · " + kind);
  const base = "watch." + kind;
  const delivery = need(base + ".event", label, watchRequirements(kind, false, false), "usesInstallationWebhook");
  const privateRead = need(base + ".private", label, watchRequirements(kind, true, true), "usesPrivateInstallationRead");
  githubRequirements.push(delivery, privateRead);
  githubEventSources.push({ key: base, label, event: WATCH_EVENTS[kind].event,
    needs: [delivery.key, privateRead.key], match: kind === "issue" || kind === "pr" ? "openedMatch" : "updateMatch" });
}
