import type { AdapterPorts, Binding, Slot } from "./declarations";

type Run<S extends Slot> = Extract<Binding, { slot: S }>["run"];
type Args<S extends Slot> = Parameters<Run<S>> extends [AdapterPorts, ...infer A] ? A : never;
type Output<S extends Slot> = Awaited<ReturnType<Run<S>>>;
type Native = (...args: never[]) => unknown;

/** Native calls still require their original trusted arguments. The host supplies
 * that context for exactly one binding. Plain adapter ports, JSON, or a different slot
 * cannot look up a native function or run it. Send is owned separately by the claim winner.
 */
export function pinGithubSlot<S extends Exclude<Slot, "send">, F extends Native>(
  name: string, slot: S, resolve: () => F,
) {
  type Invoke = (native: F, ...args: Args<S>) => Promise<Output<S>>;
  const calls = new WeakMap<AdapterPorts, Invoke>();
  const binding = { name, slot, async run(ports: AdapterPorts, ...args: Args<S>): Promise<Output<S>> {
    const call = calls.get(ports);
    if (!call) throw new Error("GitHub binding requires its owner's invocation: " + name);
    calls.delete(ports);
    return await call(resolve(), ...args);
  } };
  function forOwner(call: Invoke): AdapterPorts {
    const ports: AdapterPorts = { async provider() { throw new Error("this invocation has no generic provider access"); } };
    calls.set(ports, call);
    return ports;
  }
  return { binding, forOwner };
}

/** Native ABIs for declaration dispatch carry host-owned values that cannot
 * cross the JSON SDK (a grant stub, an outbox claim, or a complete legacy receipt).
 * Only these stages can prepare a native executor, and only for their registered binding. */
export function pinGithubDispatch<S extends "read.execute" | "lowWrite.execute" | "route.verify" | "freeze" | "recheck" | "readback" | "normalize" | "standing" | "deliver" | "match" | "validate" | "fingerprint", F extends Native, H extends Native = F>(
  name: string, slot: S, resolve: () => F, host?: () => H,
) {
  const pin = pinGithubSlot(name, slot, resolve);
  return { ...pin, nativeForOwner(selected: Binding) {
    if (!Object.is(selected, pin.binding)) throw new Error("unexpected GitHub binding for " + slot);
    return (host ?? resolve)() as H;
  } };
}
