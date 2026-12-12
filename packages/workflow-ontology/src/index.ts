/**
 * Public pure-TypeScript entry point for `@aoa/workflow-ontology`.
 * Zero Node-only imports: safe for Cloudflare Workers, Node >= 22, Bun, and Deno.
 */

export * from "./types";
export { digest, snapshot, type Json } from "./digest";
export {
  computeWorkflowIrDigest,
  evaluateRoutingFilters,
  renderFiltersHuman,
  validateRoutingFilters,
  type FilterEvaluation,
  type FilterValidationResult,
} from "./filters";
export {
  linkIdFor,
  objectIdFor,
  validateOntologyObject,
  validateProposedLink,
  type LinkValidationResult,
  type ObjectValidationResult,
} from "./guard";
export {
  classifyCapabilityEffect,
  compileWorkflowFromSnapshot,
  planReadOnlyProbes,
  projectAssetSource,
  projectWorkspaceSnapshot,
  type ProjectWorkspaceResult,
} from "./projector";
export {
  PortableOntologyStore,
  type PersistenceAdapter,
  type SerializedOntologyState,
} from "./store";
