import { afterAll, afterEach, vi } from "vitest";

// Keep the same fail-closed outbound fetch guard as test/setup.ts for stateless tests
// without booting Miniflare's Durable Objects or preloading the Worker entrypoint.
// Idempotent across files when isolate: false reuses the worker global scope.
const STATE = Symbol.for("aoa.test.setupUnitFetch");
const host = globalThis as Record<PropertyKey, unknown>;

let unexpected = host[STATE] as Set<string> | undefined;
if (!unexpected) {
  unexpected = new Set<string>();
  host[STATE] = unexpected;
  const recorded = unexpected;
  globalThis.fetch = async (input) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    const destination = url.origin + url.pathname;
    recorded.add(destination);
    throw new Error("Unmocked outbound fetch in test: " + destination);
  };
}

function checkOutbound() {
  if (!unexpected!.size) return;
  const urls = [...unexpected!];
  unexpected!.clear();
  throw new Error("Unmocked outbound fetch in test: " + urls.join(", "));
}

afterEach(() => {
  vi.unstubAllGlobals();
  checkOutbound();
});
afterAll(checkOutbound);
