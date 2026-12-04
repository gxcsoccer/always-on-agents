// OPENAI_API_KEY=... node e2e/live-tool-contract.mjs [vitest file/filter arguments]
// Replay only the tool definitions seen at the model boundary, with a constant synthetic input.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { unstable_readConfig } from "wrangler";

const key = process.env.OPENAI_API_KEY;
assert.ok(key, "set OPENAI_API_KEY for the opt-in provider contract");
const { vars } = unstable_readConfig({ config: "wrangler.jsonc" });
const url = vars.OPENAI_BASE_URL + "/responses";
const tables = new Map();
const child = spawn("pnpm", ["exec", "vitest", "run", "--mode", "live-tool-contract", ...process.argv.slice(2)], {
  stdio: ["ignore", "pipe", "inherit"], env: { ...process.env, OPENAI_API_KEY: "" },
});
const end = once(child, "close");
for await (const line of createInterface({ input: child.stdout })) {
  if (line.startsWith("AOA_TOOL_TABLE ")) {
    const json = line.slice("AOA_TOOL_TABLE ".length);
    if (!tables.has(json)) tables.set(json, JSON.parse(json));
  } else if (/FAIL|Test Files|Tests {2}/.test(line)) console.log(line);
}
assert.equal((await end)[0], 0, "the Workers tests must pass before checking the provider");
assert.ok(tables.size > 0, "expected at least one tool table captured on the wire");

async function submit(tools) {
  return fetch(url, { method: "POST", headers: { authorization: "Bearer " + key, "content-type": "application/json" },
    body: JSON.stringify({ model: vars.BRAIN_MODEL, store: false, input: "Reply OK.", tools, tool_choice: "none", max_output_tokens: 32 }),
    signal: AbortSignal.timeout(60000) });
}
const broken = { type: "function", name: "github_api", description: "Negative control", strict: true,
  parameters: { type: "object", properties: { body: { type: "object", additionalProperties: true } }, required: ["body"], additionalProperties: false } };
const refused = await submit([broken]);
const why = await refused.json();
assert.equal(refused.status, 400);
assert.match(why.error?.message ?? "", /schema/i);
for (const tools of tables.values()) {
  const response = await submit(tools);
  const result = await response.json();
  assert.equal(response.status, 200, JSON.stringify({ tools: tools.map(t => t.name), error: result.error }));
}
console.log(`${vars.BRAIN_MODEL} accepted all ${tables.size} distinct serialized tables and rejected the open-object control (400).`);
