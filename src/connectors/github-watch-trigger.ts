import { eventMatches } from "../connector-triggers";
import { registeredTrigger } from "../registered-triggers";
import { WATCH_EVENTS } from "./github-capabilities";
import type { SetterEvent, SetterWatchSpec } from "./github-watch";

type Subscription = Pick<SetterWatchSpec, "repo" | "repoId" | "installation" | "kinds" | "requested">;

// The adapter supplies the verified event kind and installation-scoped repository ID.
// The legacy subscription also pins the repository spelling and its activation window.
export function watchTriggerMatches(spec: Subscription, event: SetterEvent, activeAt: number | null, setupAt: number | null | undefined) {
  if (activeAt === null || spec.repo !== event.repo) return false;
  const kind = "watch" in event ? event.watch : event.kind;
  const when = Math.min(event.received_at, "at" in event ? event.at : event.opened_at);
  const signal = { connector: "github", channel: "repository", event: WATCH_EVENTS[kind].event,
    trigger: "watch." + kind, resource: JSON.stringify([event.installation, event.repo_id]) };
  const resource = JSON.stringify([spec.installation, spec.repoId]);
  const matches = (subscribed: typeof kind) => {
    const key = "watch." + subscribed;
    const definition = registeredTrigger("github", key);
    return definition.source === "event" && eventMatches({ connector: "github", key, resource,
      channel: definition.channel, event: definition.event }, signal);
  };
  if (when >= activeAt && spec.kinds.some(matches)) return true;
  return setupAt != null && when >= setupAt && !!spec.requested?.includes(kind) && matches(kind);
}
