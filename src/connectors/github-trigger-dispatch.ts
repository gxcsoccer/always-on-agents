import { accepts, compareTrigger, probeTurn, tickDue, type ProbeObservation } from "../connector-triggers";
import { shadow } from "../connector-shadow";
import type { Env } from "../env";
import { githubCatalogue, type GithubCatalogue } from "./github-dispatch";
import { githubDispatchModes } from "./github-dispatch-modes";
import { WATCH_EVENTS } from "./github-capabilities";
import { openedOf, updateOf } from "./github-watch";
import type { Connector, TimerProbe } from "./types";

type Site = Parameters<typeof compareTrigger>[0];
type Log = Parameters<typeof compareTrigger>[3];
const log: Log = (event, fields) => console.warn(JSON.stringify({ event, ...fields }));
export const triggerMode = (env?: Env) => githubDispatchModes(env?.CONNECTOR_DECLARATIONS).triggers;
export interface GithubTriggers {
  choose<T>(site: Site, native: () => T, project: (c: GithubCatalogue) => T, equal?: (a: T, b: T) => boolean, report?: Log): T;
  serving?: GithubCatalogue;
}

// Prepare immutable definitions ahead of synchronous owner transactions. Only pure decisions
// or function references enter the comparison. The caller invokes the selected effect once.
export async function prepareGithubTriggers(env: Env): Promise<GithubTriggers | undefined> {
  const mode = triggerMode(env);
  if (mode === "off") return;
  let compiled: GithubCatalogue;
  try {
    compiled = await githubCatalogue();
  } catch (error) {
    await shadow(() => log("trigger_shadow_error", { site: "catalogue" }));
    if (mode === "github-triggers") throw error;
    return;
  }
  return {
    serving: mode === "github-triggers" ? compiled : undefined,
    choose<T>(site: Site, native: () => T, project: (c: GithubCatalogue) => T, equal = Object.is, report = log) {
      if (mode === "github-triggers-shadow") {
        const selected = native();
        compareTrigger(site, true, () => equal(selected, project(compiled)), report);
        return selected;
      }
      const selected = project(compiled);
      compareTrigger(site, true, () => equal(native(), selected), report);
      return selected;
    },
  };
}

export function declaredSchedule(c: GithubCatalogue, cadence: "once" | "recurring") {
  const trigger = c.trigger("schedule." + cadence);
  if (trigger.source !== "schedule" || trigger.cadence !== cadence) throw Error("missing GitHub schedule");
  return trigger;
}
export function dueGithubTick(triggers: GithubTriggers, native: boolean, cadence: "once" | "recurring",
  ended: boolean, pending: boolean, final: boolean, report: Log) {
  return triggers.choose("timer", () => native, c => tickDue(declaredSchedule(c, cadence).cadence, ended, pending, final), Object.is, report);
}

type Probe = NonNullable<Connector["timerProbe"]>;
// Decode just the v1 schedule.probeInput fields from the persisted TimerProbe. The reader's
// grant, audience, identity and change baseline are supplied separately by the timer owner.
function probeInput(resource: TimerProbe): TimerProbe | undefined {
  if (typeof resource.repository !== "string" || !Array.isArray(resource.resources) ||
      !resource.resources.every(item => item && typeof item === "object")) return;
  return { connector: resource.connector, repository: resource.repository,
    resources: resource.resources.map(({ path, fields, last }) => ({ path, fields, last })) };
}

export function githubChangeProbe(triggers: GithubTriggers, resource: TimerProbe, native: Probe | undefined) {
  if (!native) return;
  const input = probeInput(resource);
  return triggers.choose("probe", () => ({ input: resource, valid: !!input && native.validate(resource),
    readTool: native.readTool, fingerprint: native.fingerprint }), c => {
    const probe = declaredSchedule(c, "recurring").changeProbe;
    if (!probe || (probe.readTool !== "github_api" && probe.readTool !== "github_read")) throw Error("missing declared GitHub probe reader");
    const reader = c.read(probe.readTool);
    const validate = c.pins.validateProbe.nativeForOwner(c.binding(probe.validate, "validate"));
    const fingerprint = c.pins.probeFingerprint.nativeForOwner(c.binding(probe.fingerprint, "fingerprint"));
    return { input: input ?? resource, valid: !!input && accepts(probe.input, input) && validate(input),
      readTool: reader.key, fingerprint };
  }, (a, b) => a.valid === b.valid && a.readTool === b.readTool && a.fingerprint === b.fingerprint);
}

export function skipGithubProbe(triggers: GithubTriggers, native: boolean, observation: ProbeObservation, report: Log) {
  return triggers.choose("probe", () => native, c => probeTurn(declaredSchedule(c, "recurring"), observation) === "skip", Object.is, report);
}

type WatchKind = keyof typeof WATCH_EVENTS;

// Binding uses the caller's requested kinds, in order. Permission and installation reach are
// checked by the original owner against the same repository before it writes any subscription.
export async function acceptsGithubWatch(env: Env, repository: string, kinds: WatchKind[]) {
  const triggers = await prepareGithubTriggers(env);
  if (!triggers) return true;
  return triggers.choose("watch", () => true, c => kinds.every(kind => {
    const trigger = c.trigger("watch." + kind);
    return trigger.source === "event" && trigger.channel === c.channel.key && trigger.event === WATCH_EVENTS[kind].event &&
      accepts(trigger.input, { repository });
  }));
}

const nativeWatches = { opened: openedOf, update: updateOf };
export async function githubWatchMatchers(env: Env, event: string, openedEvent: boolean) {
  const triggers = await prepareGithubTriggers(env);
  if (!triggers) return nativeWatches;
  const plan = triggers.choose("watch", () => ({
    keys: Object.entries(WATCH_EVENTS).filter(([, hook]) => hook.event === event).map(([kind]) => "watch." + kind),
    ...nativeWatches,
  }), c => {
    const entries = c.triggers.filter(d => d.kind === "trigger" && d.source === "event" && d.key.startsWith("watch.") &&
      d.channel === c.channel.key && d.event === event);
    let opened = openedOf, update = updateOf;
    for (const tool of entries) {
      if (tool.kind !== "trigger" || tool.source !== "event") continue;
      const handler = c.binding(tool.match, "match");
      if (tool.key === "watch.issue" || tool.key === "watch.pr") opened = c.pins.openedMatch.nativeForOwner(handler);
      else update = c.pins.updateMatch.nativeForOwner(handler);
    }
    return { keys: entries.map(d => d.key), opened, update };
  }, (a, b) => a.keys.length === b.keys.length && a.keys.every(k => b.keys.includes(k)) && a.opened === b.opened && a.update === b.update);
  if (!triggers.serving) return nativeWatches;
  const keys = new Set(plan.keys);
  return {
    opened: (...args: Parameters<typeof openedOf>) => {
      if (!openedEvent || (!keys.has("watch.issue") && !keys.has("watch.pr"))) return;
      const found = plan.opened(...args);
      return found && keys.has("watch." + found.kind) ? found : undefined;
    },
    update: (...args: Parameters<typeof updateOf>) => {
      if (openedEvent || !plan.keys.some(k => k !== "watch.issue" && k !== "watch.pr")) return;
      const found = plan.update(...args);
      return found && keys.has("watch." + found.watch) ? found : undefined;
    },
  };
}
