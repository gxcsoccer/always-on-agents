#!/usr/bin/env node
// Minimal zero-dependency stdio <-> HTTP JSON-RPC 2.0 MCP bridge for the sandbox container.
// Forwards every MCP JSON-RPC line on stdin to `MCP_GATEWAY_URL` (`http://brain.internal/mcp`)
// authenticated only with `x-task-token: $TASK_PASS`. Holds zero upstream URLs or secrets.
import { createInterface } from "node:readline";

const gatewayUrl = process.env.MCP_GATEWAY_URL || "http://brain.internal/mcp";
const taskPass = process.env.TASK_PASS || "";
const timeoutMs = Number(process.env.MCP_BRIDGE_TIMEOUT_MS || 30_000);

async function forward(line) {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    process.stdout.write(
      JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }) + "\n",
    );
    return;
  }

  try {
    const res = await fetch(gatewayUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-task-token": taskPass,
      },
      body: JSON.stringify(parsed),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 204) return;
    const text = await res.text();
    if (text.trim()) {
      process.stdout.write(text.trim() + "\n");
    }
  } catch (err) {
    if (parsed.id !== undefined) {
      process.stdout.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: parsed.id,
          error: {
            code: -32000,
            message: `Scoped MCP gateway unreachable: ${err instanceof Error ? err.message : String(err)}`,
          },
        }) + "\n",
      );
    }
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
let chain = Promise.resolve();
rl.on("line", (line) => {
  chain = chain.then(() => forward(line));
});
rl.on("close", () => {
  chain.finally(() => process.exit(0));
});
