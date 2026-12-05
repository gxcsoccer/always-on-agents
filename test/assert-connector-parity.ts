import { afterEach, beforeEach, expect, vi } from "vitest";

/** Exercise the native workflows and fail the scenario that produced a shadow disagreement. */
export function assertConnectorParity() {
  let differences: string[];
  let restore: () => void;
  beforeEach(() => {
    differences = [];
    const warn = console.warn.bind(console);
    const spy = vi.spyOn(console, "warn").mockImplementation((...args) => {
      const [text] = args;
      if (typeof text === "string" && /^\{"connector_(authority|policy)":"shadow"/.test(text))
        differences.push(text);
      else warn(...args);
    });
    restore = () => spy.mockRestore();
  });
  afterEach(() => {
    restore();
    expect(differences).toEqual([]);
  });
}
