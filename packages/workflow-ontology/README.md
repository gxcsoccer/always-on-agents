# `@aoa/workflow-ontology` — Portable Cross-Harness Workflow Ontology Extension

A zero-dependency, runtime-agnostic Workflow Ontology package shared by `always-on-agents`
(Cloudflare Workers) and mainstream agent harnesses (**Pi**, **Claude Code**, **Codex**,
**Antigravity / AGY**, and **Doubao Work**).

## What It Provides

1. **Shared pure-TypeScript core** (`src/`):
   - **Generalized Asset Projector** (`projector.ts`): introspects arbitrary MCP `tools/list` / `resources/list`, Agent Skill manifests, CLIs, and Connector Declarations into fail-closed risk tiers (`read` / `lowWrite` / `proposeHighWrite`) and safe read-only discovery probe plans—zero hardcoded vendor parsers.
   - **Deterministic L1 Safety Guards** (`guard.ts`): hard-rejects inferred `same_person` identity links (strictly reserved for verified OAuth `person_links`), requires `>= 1` `trusted_internal` evidence item, and verifies verbatim quote substrings against `rawSourceByCallId`.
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
- **Skill**: `.agents/skills/workflow-ontology/SKILL.md` is auto-discovered by AGY, Codex, Pi, and Doubao Work.
- **MCP**: Add `node ./packages/workflow-ontology/bin/mcp-server.mjs --state .aoa/workflow-ontology.json` to your harness `mcp_config.json` / `config.toml`.

### `always-on-agents` (Cloudflare Workers)
`src/ontology/{types,filters,links-store}.ts` directly re-exports from `packages/workflow-ontology/src/`, guaranteeing zero drift between the Workers runtime and external agent harnesses.

## Rebuilding the Standalone MCP Bundle
```bash
node packages/workflow-ontology/scripts/build-mcp.mjs
node packages/workflow-ontology/scripts/build-mcp.mjs --check
```
