/**
 * Re-exports runtime-agnostic ontology types from the shared portable package
 * (`packages/workflow-ontology/src/types.ts`) so `always-on-agents` Workers and
 * external agent harnesses (Pi, Claude Code, Codex, AGY, Doubao Work) stay in lockstep.
 */
export * from "../../packages/workflow-ontology/src/types";
