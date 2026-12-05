import { eventMatches, type TriggerDefinition, type VerifiedEvent } from "../connector-triggers";
import type { EventBindingPort } from "./declarations";
import { registeredTrigger } from "../registered-triggers";
import { WATCH_EVENTS } from "./github-capabilities";
import type { SetterEvent, SetterWatchSpec } from "./github-watch";

type Subscription = Pick<SetterWatchSpec, "repo" | "repoId" | "installation" | "kinds" | "requested">;

export function watchSignal(event: SetterEvent): VerifiedEvent {
  const kind = "watch" in event ? event.watch : event.kind;
  return { connector: "github", channel: "repository", event: WATCH_EVENTS[kind].event,
    trigger: "watch." + kind, resource: JSON.stringify([event.installation, event.repo_id]) };
}

// The adapter supplies the verified event kind and installation-scoped repository ID.
// The legacy subscription also pins the repository spelling and its activation window.
export function watchTriggerMatches(spec: Subscription, event: SetterEvent, activeAt: number | null, setupAt: number | null | undefined,
  resolve: (key: string) => TriggerDefinition = key => registeredTrigger("github", key)) {
  if (activeAt === null || spec.repo !== event.repo) return false;
  const kind = "watch" in event ? event.watch : event.kind;
  const when = Math.min(event.received_at, "at" in event ? event.at : event.opened_at);
  const signal = watchSignal(event);
  const resource = JSON.stringify([spec.installation, spec.repoId]);
  const matches = (subscribed: typeof kind) => {
    const key = "watch." + subscribed;
    const definition = resolve(key);
    return definition.source === "event" && eventMatches({ connector: "github", key, resource,
      channel: definition.channel, event: definition.event }, signal);
  };
  if (when >= activeAt && spec.kinds.some(matches)) return true;
  return setupAt != null && when >= setupAt && !!spec.requested?.includes(kind) && matches(kind);
}

// The Brain owns the frozen row, generation and destination. Only the existing authoritative
// claim can read as the setter and write the outbox. Old rows already carry these binding fields.
export function watchHandoffPort(binding: { definition: TriggerDefinition; generation: number; resource: string;
  place: string; delivery: string }, claim: () => ReturnType<EventBindingPort["recheckBeforeHandoff"]>):
  Pick<EventBindingPort, "recheckBeforeHandoff"> {
  return { async recheckBeforeHandoff(generation, signal, place) {
    const trigger = binding.definition;
    if (generation !== binding.generation || place !== binding.place || signal.delivery !== binding.delivery ||
        trigger.source !== "event" || !eventMatches({ connector: "github", key: trigger.key,
          channel: trigger.channel, event: trigger.event, resource: binding.resource }, signal)) return "void";
    return claim();
  } };
}
