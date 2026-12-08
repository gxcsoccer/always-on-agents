import { afterAll, afterEach } from "vitest";

// Keep the same fail-closed outbound fetch guard as test/setup.ts for pure unit tests
// without booting Miniflare or preloading the Worker entrypoint.
const unexpected = new Set<string>();

globalThis.fetch = async (input) => {
  const url = new URL(input instanceof Request ? input.url : input.toString());
  const destination = url.origin + url.pathname;
  unexpected.add(destination);
  throw new Error("Unmocked outbound fetch in test: " + destination);
};

function checkOutbound() {
  if (!unexpected.size) return;
  const urls = [...unexpected];
  unexpected.clear();
  throw new Error("Unmocked outbound fetch in test: " + urls.join(", "));
}

afterEach(checkOutbound);
afterAll(checkOutbound);
