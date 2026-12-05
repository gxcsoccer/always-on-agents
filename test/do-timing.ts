import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";

declare const __TEST_TIMINGS__: boolean;
const now = Date.now.bind(Date); // Some tests advance the application clock.

async function timed<T>(phase: string, rpc: () => Promise<T>): Promise<T> {
  const start = now();
  try {
    return await rpc();
  } finally {
    console.log("DO timing", { phase, start, end: now() });
  }
}

export const alarmRPC: typeof runDurableObjectAlarm = __TEST_TIMINGS__
  ? (stub) => timed("alarm", () => runDurableObjectAlarm(stub))
  : runDurableObjectAlarm;

export const storageRPC: typeof runInDurableObject = __TEST_TIMINGS__
  ? (stub, inspect) => timed("storage", () => runInDurableObject(stub, inspect))
  : runInDurableObject;
