/**
 * Official Pi extension adapter for `@aoa/workflow-ontology`.
 *
 * Registers the zero-dependency stdio MCP server (`workflow-ontology`) via `pi.registerMcpServer()`
 * and adds a `/ontology` command to inspect persisted workspace state.
 *
 * Install in Pi:
 *   pi install ./packages/workflow-ontology
 *   # or try once without saving to settings:
 *   pi -e ./packages/workflow-ontology
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Structural subset of Pi's ExtensionAPI so this file stays type-clean even outside Pi's own repo.
interface PiExtensionContext {
  cwd: string;
  ui: {
    notify(message: string, level?: "info" | "warning" | "error"): void;
  };
}

interface PiExtensionAPI {
  registerMcpServer(
    name: string,
    config: {
      command: string;
      args?: string[];
      env?: Record<string, string>;
      cwd?: string;
      description?: string;
      exposure?: "direct" | "tool-search" | "codemode";
    },
  ): void;
  unregisterMcpServer?(name: string): void;
  registerCommand(
    name: string,
    options: {
      description: string;
      handler: (args: string, ctx: PiExtensionContext) => Promise<void> | void;
    },
  ): void;
  on?(event: string, handler: (event: unknown, ctx: PiExtensionContext) => Promise<void> | void): void;
}

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(here, "..");
const serverBin = resolve(pkgRoot, "bin", "mcp-server.mjs");

export default function workflowOntologyPiExtension(pi: PiExtensionAPI): void {
  const defaultStateFile = process.env.WORKFLOW_ONTOLOGY_STATE || join(".aoa", "workflow-ontology.json");
  const workspaceId = process.env.WORKFLOW_ONTOLOGY_WORKSPACE || "workspace";

  pi.registerMcpServer("workflow-ontology", {
    command: process.execPath,
    args: [serverBin, "--workspace", workspaceId, "--state", defaultStateFile],
    description:
      "Introspect arbitrary MCP/Skill/CLI tools into risk-tiered ontology snapshots, validate cross-channel operational links (rejecting same_person; advisory grounding unless host-supplied), and compile plain-language workflows.",
    exposure: "direct",
  });

  pi.registerCommand("ontology", {
    description: "Show current workspace workflow-ontology snapshot summary (objects, links, stale drift)",
    handler: async (_args, ctx) => {
      const statePath = resolve(ctx.cwd, defaultStateFile);
      if (!existsSync(statePath)) {
        ctx.ui.notify(
          `No ontology snapshot yet at ${statePath}. Load /skill:workflow-ontology to introspect connected tools.`,
          "info",
        );
        return;
      }
      try {
        const raw = JSON.parse(readFileSync(statePath, "utf8")) as {
          workspaceId?: string;
          sources?: unknown[];
          objects?: unknown[];
          links?: { status?: string }[];
        };
        const sources = raw.sources?.length ?? 0;
        const objects = raw.objects?.length ?? 0;
        const links = raw.links?.length ?? 0;
        const stale = (raw.links ?? []).filter((l) => l.status === "stale").length;
        ctx.ui.notify(
          `Ontology (${raw.workspaceId ?? workspaceId}): ${sources} source(s), ${objects} object(s), ${links} link(s), ${stale} stale.`,
          stale > 0 ? "warning" : "info",
        );
      } catch (err) {
        ctx.ui.notify(
          `Could not read ontology state at ${statePath}: ${err instanceof Error ? err.message : String(err)}`,
          "error",
        );
      }
    },
  });
}
