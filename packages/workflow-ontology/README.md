# `@aoa/workflow-ontology` — Portable Cross-Harness Workflow Ontology Extension

A zero-dependency, runtime-agnostic Workflow Ontology package shared by `always-on-agents`
(Cloudflare Workers) and mainstream agent harnesses (**Pi**, **Claude Code**, **Codex**,
**Antigravity / AGY**, and **Doubao Work**).

## What It Provides

1. **Shared pure-TypeScript core** (`src/`):
   - **Generalized Asset Projector** (`projector.ts`): introspects arbitrary MCP `tools/list` / `resources/list`, Agent Skill manifests, CLIs, and Connector Declarations into fail-closed risk tiers (`read` / `lowWrite` / `proposeHighWrite`) and safe read-only discovery probe plans—zero hardcoded vendor parsers.
   - **Deterministic L1 Validation** (`guard.ts`): rejects inferred `same_person` identity links (strictly reserved for verified OAuth `person_links`), requires `>= 1` `trusted_internal` evidence item, and checks verbatim quote substrings against `rawSourceByCallId`.
     - **Security boundary note**: When invoked inside a trusted host runtime (such as `always-on-agents` Workers or a host-mediated MCP gateway) that stamps `trustLevel` and captures raw tool outputs out-of-band, these checks act as an enforced L1 security boundary. Over standalone stdio MCP where the calling model itself supplies `trustLevel` and `rawSourceByCallId`, the evidence checks are **advisory** (catching honest mistakes, schema errors, hallucinations, and `same_person` proposals, but not a boundary against a prompt-injected model).
   - **0-Token Routing Filters & Semantic IR Digest** (`filters.ts`, `digest.ts`): validates non-PII structural filters (`draft`, `baseRef`, `action`, `conclusion`), computes canonical SHA-256 digests, and renders plain-language previews.
   - **Drift Self-Healing Store** (`store.ts`): tracks online feedback and auto-marks links `stale` after 2 human overrides or a delivery/assign failure.
2. **Standard Stdio MCP Server** (`bin/mcp-server.mjs`): zero external runtime dependencies, Node `>= 22.12`, speaks MCP `2024-11-05` / `2025-03-26` / `2025-06-18` and stateless `2026-07-28` (`server/discover`).
3. **Standard Agent Skill** (`skills/workflow-ontology/SKILL.md`): follows [agentskills.io](https://agentskills.io/specification).
4. **Official Pi Package Adapter** (`extensions/pi-workflow-ontology.ts` + `package.json` `"pi"` manifest).

## Install & Usage by Harness

### Pi (`@earendil-works/pi-coding-agent`)
```bash
# Install permanently (loads both SKILL.md and the stdio MCP server automatically)
pi install ./packages/workflow-ontology

# Or test in a single session without saving settings
pi -e ./packages/workflow-ontology
```

### Claude Code (`.mcp.json` + Agent Skill)
```json
{
  "mcpServers": {
    "workflow-ontology": {
      "command": "node",
      "args": ["./packages/workflow-ontology/bin/mcp-server.mjs", "--state", ".aoa/workflow-ontology.json"]
    }
  }
}
```
Copy or link `packages/workflow-ontology/skills/workflow-ontology/` into `.claude/skills/` or `.agents/skills/`.

### Codex / Antigravity (AGY) / Doubao Work
- **Skill**: Copy or symlink `packages/workflow-ontology/skills/workflow-ontology/` into your project's `.agents/skills/` (or your harness's global skills directory). The skill lives strictly under `packages/workflow-ontology/skills/` rather than the `always-on-agents` repo root so coding agents developing this repository are not auto-triggered by it.
- **MCP**: Add `node ./packages/workflow-ontology/bin/mcp-server.mjs --state .aoa/workflow-ontology.json` to your harness `mcp_config.json` / `config.toml`.

### `always-on-agents` (Cloudflare Workers)
`src/ontology/{types,filters,links-store}.ts` and `src/connectors/declarations/content.ts` directly re-export from `packages/workflow-ontology/src/`, guaranteeing a single source of truth for types, filters, L1 validation, and SHA-256 `snapshot`/`digest` across Workers and external harnesses.

## Rebuilding the Standalone MCP Bundle
```bash
node packages/workflow-ontology/scripts/build-mcp.mjs
node packages/workflow-ontology/scripts/build-mcp.mjs --check
```
