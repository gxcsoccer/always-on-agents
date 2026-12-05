import { githubDispatchModes } from "../src/connectors/github-dispatch-modes";
import { afterAll, afterEach, beforeAll, expect } from "vitest";

// Load the Worker after the file has registered its module mocks and before its first test pays for startup.
beforeAll(async () => { await import("./entry"); });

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

declare const __TEST_GITHUB_DISPATCH__: string;
const dispatch = githubDispatchModes(__TEST_GITHUB_DISPATCH__);
if (dispatch.read !== "off" || dispatch.write !== "off" || dispatch.triggers !== "off") {
  // shadow() contains observer exceptions. Fail after the scenario, outside the observed action.
  const differences = new Set<string>();
  for (const level of ["warn", "log"] as const) {
    const write = console[level].bind(console);
    console[level] = (...args) => {
      const [line] = args;
      if (typeof line === "string" && /"connector_(?:authority|policy)"|"trigger_shadow_(?:mismatch|error)"/.test(line)) {
        let record;
        try { record = JSON.parse(line); } catch { /* Plain console output. */ }
        if (record?.event === "trigger_shadow_mismatch" || (dispatch.triggers !== "off" && record?.event === "trigger_shadow_error"))
          differences.add(record.event + ": " + record.site);
        if ((record?.connector_authority === "shadow" || record?.connector_policy === "shadow") &&
            (record.mismatch === true || ("live" in record && "shadow" in record))) {
          differences.add(record.port ?? record.tier ?? "connector");
        }
      }
      write(...args);
    };
  }
  const checkParity = () => {
    if (!differences.size) return;
    const seen = [...differences].join(", ");
    differences.clear();
    throw new Error("Unexpected connector shadow mismatch: " + seen);
  };
  afterEach(checkParity);
  afterAll(checkParity);
}
