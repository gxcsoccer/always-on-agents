/**
 * Deterministic 0-token routing filters, L1 validation, semantic digesting,
 * and plain-language rendering for workflow previews (zero technical jargon).
 */

import { digest } from "./digest";
import type { RoutingFact, RoutingFilter, RoutingFilterField, RoutingFilterOp } from "./types";

const VALID_FIELDS = new Set<RoutingFilterField>(["draft", "baseRef", "action", "conclusion"]);
const VALID_OPS = new Set<RoutingFilterOp>(["eq", "neq", "in"]);
const MAX_FILTERS = 8;

export interface FilterValidationResult {
  ok: boolean;
  errors: string[];
}

export function validateRoutingFilters(filters: unknown): FilterValidationResult {
  if (!Array.isArray(filters)) return { ok: false, errors: ["filters must be an array"] };
  if (filters.length > MAX_FILTERS) return { ok: false, errors: [`at most ${MAX_FILTERS} routing filters are supported`] };
  const errors: string[] = [];
  for (let i = 0; i < filters.length; i++) {
    const raw = filters[i];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      errors.push(`filter[${i}] must be an object`);
      continue;
    }
    const f = raw as Partial<RoutingFilter>;
    if (typeof f.field !== "string" || !VALID_FIELDS.has(f.field as RoutingFilterField)) {
      errors.push(`filter[${i}].field "${String(f.field)}" is not a supported routing field`);
      continue;
    }
    if (typeof f.op !== "string" || !VALID_OPS.has(f.op as RoutingFilterOp)) {
      errors.push(`filter[${i}].op "${String(f.op)}" is not a supported operator`);
      continue;
    }
    if (f.field === "draft") {
      if (f.op === "in" || typeof f.value !== "boolean") {
        errors.push(`filter[${i}] on "draft" requires eq/neq with a boolean value`);
      }
    } else if (f.op === "in") {
      if (
        !Array.isArray(f.value) ||
        !f.value.length ||
        f.value.length > 16 ||
        f.value.some((v) => typeof v !== "string" || !v.trim())
      ) {
        errors.push(`filter[${i}] with op "in" requires a non-empty string array (max 16)`);
      }
    } else if (typeof f.value !== "string" || !f.value.trim() || f.value.length > 120) {
      errors.push(`filter[${i}] on "${f.field}" requires a non-empty string value`);
    }
  }
  return { ok: errors.length === 0, errors };
}

export interface FilterEvaluation {
  passed: boolean;
  failed?: RoutingFilter;
  actual?: unknown;
}

/**
 * Deterministic 0-token evaluation against non-PII structural routing attributes.
 * Missing fields fail closed so unverified events never slip past an explicit filter.
 */
export function evaluateRoutingFilters(filters: RoutingFilter[], routing: RoutingFact | undefined): FilterEvaluation {
  if (!filters.length) return { passed: true };
  if (!routing) return { passed: false, failed: filters[0], actual: undefined };
  for (const f of filters) {
    const actual = routing[f.field];
    let ok = false;
    if (f.op === "eq") {
      ok =
        typeof actual === "string" && typeof f.value === "string"
          ? actual.toLowerCase() === f.value.toLowerCase()
          : actual === f.value;
    } else if (f.op === "neq") {
      ok =
        actual !== undefined &&
        (typeof actual === "string" && typeof f.value === "string"
          ? actual.toLowerCase() !== f.value.toLowerCase()
          : actual !== f.value);
    } else if (f.op === "in") {
      ok =
        typeof actual === "string" &&
        Array.isArray(f.value) &&
        f.value.some((v) => v.toLowerCase() === actual.toLowerCase());
    }
    if (!ok) return { passed: false, failed: f, actual };
  }
  return { passed: true };
}

export async function computeWorkflowIrDigest(ir: {
  playbook: string;
  repository: string;
  events: string[];
  schedule: string | null;
  timeZone: string | null;
  filters: RoutingFilter[];
  tools: string[];
  markdown: string;
  stopWhen: string;
  ontologyLinkIds: string[];
}): Promise<string> {
  return (await digest(ir)).slice(0, 16);
}

/** Plain-language summary of 0-token filters for human previews (zero technical jargon). */
export function renderFiltersHuman(filters: RoutingFilter[], language: "en" | "zh-CN"): string {
  const zh = language === "zh-CN";
  return filters
    .map((f) => {
      if (f.field === "draft") {
        const wantDraft = f.op === "eq" ? f.value === true : f.value === false;
        return wantDraft ? (zh ? "仅草稿 PR" : "draft PRs only") : zh ? "排除草稿 PR" : "non-draft PRs only";
      }
      if (f.field === "baseRef") {
        const val = Array.isArray(f.value) ? f.value.join(" / ") : String(f.value);
        if (f.op === "neq") return zh ? `排除目标分支 ${val}` : `excluding base branch ${val}`;
        return zh ? `目标分支为 ${val}` : `targeting branch ${val}`;
      }
      if (f.field === "conclusion") {
        const val = Array.isArray(f.value) ? f.value.join(" / ") : String(f.value);
        return f.op === "neq"
          ? zh
            ? `检查结果不为 ${val}`
            : `check conclusion != ${val}`
          : zh
            ? `检查结果为 ${val}`
            : `check conclusion is ${val}`;
      }
      const val = Array.isArray(f.value) ? f.value.join(" / ") : String(f.value);
      return f.op === "neq" ? (zh ? `动作不为 ${val}` : `action != ${val}`) : zh ? `动作为 ${val}` : `action is ${val}`;
    })
    .join(" · ");
}
