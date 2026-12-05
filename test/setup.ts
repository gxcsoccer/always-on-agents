import { afterAll, afterEach, expect } from "vitest";

declare const __RYSTIC_REVIEW__: null | { bridge: string };

// Local Workers service bindings use their own fetch. Only the opt-in Rystic test uses a TCP bridge.
const bridge = __RYSTIC_REVIEW__ && new URL(__RYSTIC_REVIEW__.bridge);
const allowedOrigins = new Set(bridge?.protocol === "http:" && bridge.hostname === "127.0.0.1" ? [bridge.origin] : []);
const networkFetch = globalThis.fetch.bind(globalThis);
const unexpected = new Set<string>();

// Install beneath test mocks, including mocks that restore or capture fetch during module setup.
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input.toString());
  if (allowedOrigins.has(url.origin) && expect.getState().currentTestName?.endsWith("publishes one Rystic inline review from a Feishu reply")) {
    return networkFetch(input, { ...init, redirect: "manual" });
  }
  // Include the destination without credentials, tokens in query strings, or fragments.
  const destination = url.origin + url.pathname;
  unexpected.add(destination);
  throw new Error("Unmocked outbound fetch in test: " + destination);
};

// A connector can catch the rejection and return a fallback. The test still needs to fail.
function checkOutbound() {
  if (!unexpected.size) return;
  const urls = [...unexpected];
  unexpected.clear();
  throw new Error("Unmocked outbound fetch in test: " + urls.join(", "));
}
afterEach(checkOutbound);
afterAll(checkOutbound);
