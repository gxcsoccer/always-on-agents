/**
 * Re-exports deterministic 0-token routing filters, L1 validation, semantic IR digesting,
 * and plain-language rendering from the shared portable package (`packages/workflow-ontology/`).
 */
export {
  computeWorkflowIrDigest,
  evaluateRoutingFilters,
  renderFiltersHuman,
  validateRoutingFilters,
  type FilterEvaluation,
  type FilterValidationResult,
} from "../../packages/workflow-ontology/src/filters";
