/**
 * Stdio CLI wrapper for WorkflowOntologyMcpServer (Node >= 22, zero external runtime dependencies).
 *
 * Usage:
 *   node bin/mcp-server.mjs [--workspace <id>] [--state <path.json>]
 *
 * Env overrides:
 *   WORKFLOW_ONTOLOGY_WORKSPACE=<id>
 *   WORKFLOW_ONTOLOGY_STATE=<path.json>
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline";
import { WorkflowOntologyMcpServer, type JsonRpcRequest } from "./mcp-server";
import { PortableOntologyStore, type PersistenceAdapter, type SerializedOntologyState } from "./store";

function parseArgs(argv: string[]): { workspaceId: string; statePath?: string } {
  let workspaceId = process.env.WORKFLOW_ONTOLOGY_WORKSPACE?.trim() || "default";
  let statePath = process.env.WORKFLOW_ONTOLOGY_STATE?.trim() || undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if ((arg === "--workspace" || arg === "-w") && argv[i + 1]) {
      workspaceId = argv[++i].trim() || workspaceId;
    } else if ((arg === "--state" || arg === "-s") && argv[i + 1]) {
      statePath = argv[++i].trim() || undefined;
    }
  }

  return { workspaceId, statePath: statePath ? resolve(statePath) : undefined };
}

function createJsonFilePersistence(filePath: string): PersistenceAdapter {
  return {
    load(): SerializedOntologyState | undefined {
      if (!existsSync(filePath)) return undefined;
      try {
        return JSON.parse(readFileSync(filePath, "utf8")) as SerializedOntologyState;
      } catch (err) {
        const backupPath = `${filePath}.corrupt-${Date.now()}`;
        try {
          renameSync(filePath, backupPath);
          process.stderr.write(
            `[workflow-ontology-mcp] failed to load state from ${filePath}: ${err instanceof Error ? err.message : String(err)}; moved aside to ${backupPath}\n`,
          );
        } catch (renameErr) {
          process.stderr.write(
            `[workflow-ontology-mcp] failed to load state from ${filePath}: ${err instanceof Error ? err.message : String(err)} (backup failed: ${renameErr instanceof Error ? renameErr.message : String(renameErr)})\n`,
          );
        }
        return undefined;
      }
    },
    save(state: SerializedOntologyState): void {
      mkdirSync(dirname(filePath), { recursive: true });
      const tmp = `${filePath}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", "utf8");
      renameSync(tmp, filePath);
    },
  };
}

const { workspaceId, statePath } = parseArgs(process.argv.slice(2));
const persistence = statePath ? createJsonFilePersistence(statePath) : undefined;
const store = new PortableOntologyStore(workspaceId, persistence);
const server = new WorkflowOntologyMcpServer(store);

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

// Process frames sequentially so concurrent state mutations stay deterministic.
let chain = Promise.resolve();
rl.on("line", (rawLine) => {
  const line = rawLine.trim();
  if (!line) return;
  chain = chain.then(async () => {
    let parsed: JsonRpcRequest;
    try {
      parsed = JSON.parse(line) as JsonRpcRequest;
    } catch {
      const errResp = {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error: invalid JSON" },
      };
      process.stdout.write(JSON.stringify(errResp) + "\n");
      return;
    }
    const response = await server.handleMessage(parsed);
    if (response) {
      process.stdout.write(JSON.stringify(response) + "\n");
    }
  });
});

rl.on("close", () => {
  chain.finally(() => process.exit(0));
});
