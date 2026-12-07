import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const src = fileURLToPath(new URL("../../src/", import.meta.url));
const files = readdirSync(src, { recursive: true }).filter((f) => /\.tsx?$/.test(f));

// The Workers runtime throws on redirect: "error" before sending, and the test suite stubs fetch,
// so only a source check catches it. Use "manual" and treat a 3xx status as a failure.
test("no fetch asks the Workers runtime for an unsupported redirect mode", () => {
  const offenders = files.filter((f) => /redirect\s*:\s*["']error["']/.test(readFileSync(path.join(src, f), "utf8")));
  assert.deepEqual(offenders, []);
});
