import type { Env } from "../env";

/** Whether the deployment has this connector turned on (see Env.CONNECTORS_OFF): asked afresh each time, wherever it matters. */
export function isOn(env: Env, name: string): boolean {
  return !(env.CONNECTORS_OFF ?? "").split(/[\s,]+/).includes(name);
}
