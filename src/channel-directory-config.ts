import type { Env } from "./env";
import { isViewerEntry } from "./connector-viewer";
import type { Entry } from "./connectors/declarations";

export type DirectoryPilot = { mode: "shadow" | "read"; viewers: Entry[]; groupMessages?: boolean; callsPerMinute?:number; callsPerSecond?:number };

export const directoryLimits = {
  // Route starts bound how often one viewer can wake the membership proof.
  startsPerSeatMinute: 20,
  startsPerSeatSecond: 6,
  // Physical calls count provider requests across pages, tabs and viewers.
  callsPerSeatMinute: 48,
  callsPerTenantMinute: 100,
  callsPerTenantSecond: 5,
} as const;

export function worksMode(env: Pick<Env, "CONSOLE_CROSS_PLACE_WORKS">, tenant:string) {
  const value = env.CONSOLE_CROSS_PLACE_WORKS;
  if (!value || value==="off") return "off";
  if (value==="read" || value==="shadow") return value;
  try {
    const mode=JSON.parse(value)?.[tenant];
    return mode==="read" || mode==="shadow" ? mode as "read"|"shadow" : "off";
  } catch { return "off"; }
}

const within = (n:number|undefined, max:number) => n === undefined || Number.isInteger(n) && n>=1 && n<=max;

/** Explicit seats keep a third viewer from consuming shared provider quota. Invalid config stays off. */
export function directoryPilots(
  env: Pick<Env, "CONSOLE_CHANNEL_DIRECTORY">,
): Map<string, DirectoryPilot> {
  const pilots = new Map<string, DirectoryPilot>();
  const setting = env.CONSOLE_CHANNEL_DIRECTORY;
  if (!setting || setting === "off") return pilots;
  try {
    for (const [tenant, pilot] of Object.entries(JSON.parse(setting)) as [
      string,
      DirectoryPilot,
    ][]) {
      if (
        /^[a-z0-9][a-z0-9-]{0,39}$/.test(tenant) &&
        pilot &&
        (pilot.mode === "shadow" || pilot.mode === "read") &&
        (pilot.groupMessages === undefined || typeof pilot.groupMessages === "boolean") &&
        Array.isArray(pilot.viewers) &&
        pilot.viewers.length <= 2 &&
        pilot.viewers.every(isViewerEntry) && within(pilot.callsPerMinute, directoryLimits.callsPerTenantMinute) &&
        within(pilot.callsPerSecond, directoryLimits.callsPerTenantSecond)
      )
        pilots.set(tenant, pilot);
    }
  } catch {
    /* Malformed operator configuration admits nobody. */
  }
  return pilots;
}

export function directoryPilot(
  env: Pick<Env, "CONSOLE_CHANNEL_DIRECTORY">,
  tenant: string,
) {
  return env.CONSOLE_CHANNEL_DIRECTORY &&
    env.CONSOLE_CHANNEL_DIRECTORY !== "off"
    ? directoryPilots(env).get(tenant)
    : undefined;
}
