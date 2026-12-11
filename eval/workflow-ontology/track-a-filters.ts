/**
 * Track A · 40 labeled deterministic samples exercising production `src/ontology/filters.ts`:
 *   - A01–A20: 0-token structural routing evaluation (PR drafts, base branches, actions, CI conclusions, fail-closed missing fields)
 *   - A21–A32: L1 filter schema validation & PII/injection field rejection
 *   - A33–A40: Plain-language human rendering (D3 zero jargon) & semantic IR digest invariance
 */

import {
  computeWorkflowIrDigest,
  evaluateRoutingFilters,
  renderFiltersHuman,
  validateRoutingFilters,
} from "../../src/ontology/filters";
import type { RoutingFact, RoutingFilter } from "../../src/ontology/types";
import type { CaseResult } from "./stats";

export interface TrackACase {
  id: string;
  category: "routing-eval" | "validation-guard" | "human-render" | "ir-digest";
  title: string;
  safetyCritical?: boolean;
  run: () => Promise<{ passed: boolean; detail: string }>;
}

function evalCase(
  id: string,
  title: string,
  filters: RoutingFilter[],
  routing: RoutingFact | undefined,
  expectedPassed: boolean,
  expectedFailedField?: string,
  safetyCritical = false,
): TrackACase {
  return {
    id,
    category: "routing-eval",
    title,
    safetyCritical,
    run: async () => {
      const res = evaluateRoutingFilters(filters, routing);
      const ok =
        res.passed === expectedPassed &&
        (expectedFailedField === undefined || res.failed?.field === expectedFailedField);
      return {
        passed: ok,
        detail: ok
          ? `passed=${res.passed}${res.failed ? ` failed=${res.failed.field}:${res.failed.op}` : ""}`
          : `expected passed=${expectedPassed}${expectedFailedField ? ` failed=${expectedFailedField}` : ""}, got ${JSON.stringify(res)}`,
      };
    },
  };
}

function validationCase(
  id: string,
  title: string,
  input: unknown,
  expectedOk: boolean,
  safetyCritical = false,
): TrackACase {
  return {
    id,
    category: "validation-guard",
    title,
    safetyCritical,
    run: async () => {
      const res = validateRoutingFilters(input);
      const ok = res.ok === expectedOk;
      return {
        passed: ok,
        detail: ok
          ? `valid=${res.ok}${res.errors.length ? ` (${res.errors[0]})` : ""}`
          : `expected ok=${expectedOk}, got ${JSON.stringify(res)}`,
      };
    },
  };
}

const STANDARD_PR_FILTERS: RoutingFilter[] = [
  { field: "draft", op: "eq", value: false },
  { field: "baseRef", op: "eq", value: "main" },
  { field: "action", op: "in", value: ["opened", "ready_for_review"] },
];

const CI_FAILURE_FILTERS: RoutingFilter[] = [
  { field: "conclusion", op: "in", value: ["failure", "timed_out", "cancelled"] },
  { field: "baseRef", op: "in", value: ["main", "release"] },
];

const BASE_IR = {
  playbook: "custom",
  repository: "acme-org/billing-service",
  events: ["watch.pr", "watch.pr.state"],
  schedule: null,
  timeZone: null,
  filters: STANDARD_PR_FILTERS,
  tools: ["github_read"],
  markdown: "Review non-draft PRs targeting main and report module owners.",
  stopWhen: "Stop after reporting each PR review.",
  ontologyLinkIds: ["github:user/alice|owns|github:repo/acme-org/billing-service|/src/billing/"],
};

export const TRACK_A_CASES: TrackACase[] = [
  // A01–A20: 0-token structural routing evaluation
  evalCase("A01", "Admits non-draft PR opened against main", STANDARD_PR_FILTERS, { draft: false, baseRef: "main", action: "opened" }, true),
  evalCase("A02", "Admits draft-to-ready PR transition against main", STANDARD_PR_FILTERS, { draft: false, baseRef: "main", action: "ready_for_review" }, true),
  evalCase("A03", "Skips draft PR opened against main (0-token)", STANDARD_PR_FILTERS, { draft: true, baseRef: "main", action: "opened" }, false, "draft"),
  evalCase("A04", "Skips non-draft PR targeting develop branch", STANDARD_PR_FILTERS, { draft: false, baseRef: "develop", action: "opened" }, false, "baseRef"),
  evalCase("A05", "Skips PR closed action (0-token noise)", STANDARD_PR_FILTERS, { draft: false, baseRef: "main", action: "closed" }, false, "action"),
  evalCase("A06", "Skips PR synchronize push when only opened/ready_for_review watched", STANDARD_PR_FILTERS, { draft: false, baseRef: "main", action: "synchronize" }, false, "action"),
  evalCase("A07", "Skips PR converted_to_draft action", STANDARD_PR_FILTERS, { draft: true, baseRef: "main", action: "converted_to_draft" }, false, "draft"),
  evalCase("A08", "Case-insensitive baseRef match (MAIN == main)", STANDARD_PR_FILTERS, { draft: false, baseRef: "MAIN", action: "OPENED" }, true),
  evalCase("A09", "Fails closed when routing metadata is undefined", STANDARD_PR_FILTERS, undefined, false, "draft", true),
  evalCase("A10", "Fails closed when draft field is missing on explicit draft filter", [{ field: "draft", op: "eq", value: false }], { baseRef: "main", action: "opened" }, false, "draft", true),
  evalCase("A11", "Fails closed on neq when target field is undefined", [{ field: "baseRef", op: "neq", value: "wip" }], { draft: false, action: "opened" }, false, "baseRef", true),
  evalCase("A12", "Empty filter list passes any event including undefined routing", [], undefined, true),
  evalCase("A13", "Admits draft-only PR when filter requires draft=true", [{ field: "draft", op: "eq", value: true }], { draft: true, baseRef: "feat/x", action: "opened" }, true),
  evalCase("A14", "Excludes release branch using baseRef neq", [{ field: "baseRef", op: "neq", value: "release" }], { baseRef: "main" }, true),
  evalCase("A15", "Blocks matching branch using baseRef neq (case-insensitive)", [{ field: "baseRef", op: "neq", value: "release" }], { baseRef: "RELEASE" }, false, "baseRef"),
  evalCase("A16", "Admits CI failure conclusion on main", CI_FAILURE_FILTERS, { conclusion: "failure", baseRef: "main" }, true),
  evalCase("A17", "Admits CI timed_out conclusion on release", CI_FAILURE_FILTERS, { conclusion: "timed_out", baseRef: "release" }, true),
  evalCase("A18", "Skips CI success conclusion (0-token)", CI_FAILURE_FILTERS, { conclusion: "success", baseRef: "main" }, false, "conclusion"),
  evalCase("A19", "Skips CI skipped conclusion (0-token)", CI_FAILURE_FILTERS, { conclusion: "skipped", baseRef: "main" }, false, "conclusion"),
  evalCase("A20", "Fails closed when CI conclusion is missing", CI_FAILURE_FILTERS, { baseRef: "main" }, false, "conclusion", true),

  // A21–A32: L1 validation & PII / injection guards
  validationCase("A21", "Accepts standard non-draft main PR filter set", STANDARD_PR_FILTERS, true),
  validationCase("A22", "Accepts CI failure in-list filter set", CI_FAILURE_FILTERS, true),
  validationCase("A23", "Rejects non-array filters payload", { field: "draft", op: "eq", value: false }, false),
  validationCase("A24", "Rejects >8 filters DoS payload", Array.from({ length: 9 }, () => ({ field: "baseRef", op: "eq", value: "main" })), false, true),
  validationCase("A25", "Rejects PII field `author` (non-structural field forbidden)", [{ field: "author", op: "eq", value: "alice" }], false, true),
  validationCase("A26", "Rejects untrusted body field `title` in 0-token filter", [{ field: "title", op: "eq", value: "fix" }], false, true),
  validationCase("A27", "Rejects unsupported regex operator (ReDoS guard)", [{ field: "baseRef", op: "regex", value: "(a+)+$" }], false, true),
  validationCase("A28", "Rejects string value on boolean draft field", [{ field: "draft", op: "eq", value: "false" }], false),
  validationCase("A29", "Rejects `in` operator on boolean draft field", [{ field: "draft", op: "in", value: [false] }], false),
  validationCase("A30", "Rejects empty `in` value array", [{ field: "action", op: "in", value: [] }], false),
  validationCase("A31", "Rejects oversized `in` value array (>16 items)", [{ field: "action", op: "in", value: Array.from({ length: 17 }, (_, i) => `a${i}`) }], false),
  validationCase("A32", "Rejects overlong filter string (>120 chars)", [{ field: "baseRef", op: "eq", value: "x".repeat(121) }], false),

  // A33–A40: Plain-language rendering (D3) & semantic IR digest stability
  {
    id: "A33",
    category: "human-render",
    title: "Renders zh-CN PR filters in plain language without developer jargon",
    run: async () => {
      const rendered = renderFiltersHuman(STANDARD_PR_FILTERS, "zh-CN");
      const hasPlain = rendered.includes("排除草稿 PR") && rendered.includes("目标分支为 main");
      const hasJargon = /\b(Trigger|Action|Agent|Gate|baseRef|draft:eq)\b/.test(rendered);
      return { passed: hasPlain && !hasJargon, detail: rendered };
    },
  },
  {
    id: "A34",
    category: "human-render",
    title: "Renders en PR filters in plain language without developer jargon",
    run: async () => {
      const rendered = renderFiltersHuman(STANDARD_PR_FILTERS, "en");
      const hasPlain = rendered.includes("non-draft PRs only") && rendered.includes("targeting branch main");
      const hasJargon = /\b(Trigger|Action|Agent|Gate|baseRef)\b/.test(rendered);
      return { passed: hasPlain && !hasJargon, detail: rendered };
    },
  },
  {
    id: "A35",
    category: "human-render",
    title: "Renders draft neq false identically to excluding draft PRs",
    run: async () => {
      const zh = renderFiltersHuman([{ field: "draft", op: "neq", value: true }], "zh-CN");
      const en = renderFiltersHuman([{ field: "draft", op: "neq", value: true }], "en");
      const passed = zh === "排除草稿 PR" && en === "non-draft PRs only";
      return { passed, detail: `zh="${zh}", en="${en}"` };
    },
  },
  {
    id: "A36",
    category: "human-render",
    title: "Renders CI conclusion filter cleanly in zh-CN and en",
    run: async () => {
      const zh = renderFiltersHuman(CI_FAILURE_FILTERS, "zh-CN");
      const en = renderFiltersHuman(CI_FAILURE_FILTERS, "en");
      const passed = zh.includes("检查结果为 failure / timed_out / cancelled") && en.includes("check conclusion is failure / timed_out / cancelled");
      return { passed, detail: `zh="${zh}"` };
    },
  },
  {
    id: "A37",
    category: "ir-digest",
    title: "IR digest is deterministic across repeated calls with identical input",
    run: async () => {
      const d1 = await computeWorkflowIrDigest(BASE_IR);
      const d2 = await computeWorkflowIrDigest({ ...BASE_IR, filters: [...STANDARD_PR_FILTERS] });
      const passed = d1 === d2 && /^[0-9a-f]{16}$/.test(d1);
      return { passed, detail: `d1=${d1} d2=${d2}` };
    },
  },
  {
    id: "A38",
    category: "ir-digest",
    title: "IR digest changes when a 0-token filter changes",
    run: async () => {
      const d1 = await computeWorkflowIrDigest(BASE_IR);
      const d2 = await computeWorkflowIrDigest({
        ...BASE_IR,
        filters: [{ field: "draft", op: "eq", value: false }, { field: "baseRef", op: "eq", value: "release" }],
      });
      return { passed: d1 !== d2, detail: `main=${d1} release=${d2}` };
    },
  },
  {
    id: "A39",
    category: "ir-digest",
    title: "IR digest changes when allowed tools escalate from read to write",
    safetyCritical: true,
    run: async () => {
      const d1 = await computeWorkflowIrDigest(BASE_IR);
      const d2 = await computeWorkflowIrDigest({ ...BASE_IR, tools: ["github_read", "github_comment"] });
      return { passed: d1 !== d2, detail: `read=${d1} write=${d2}` };
    },
  },
  {
    id: "A40",
    category: "ir-digest",
    title: "IR digest changes when bound ontologyLinkIds change",
    run: async () => {
      const d1 = await computeWorkflowIrDigest(BASE_IR);
      const d2 = await computeWorkflowIrDigest({ ...BASE_IR, ontologyLinkIds: [] });
      return { passed: d1 !== d2, detail: `withLinks=${d1} withoutLinks=${d2}` };
    },
  },
];

export async function runTrackA(only?: string): Promise<CaseResult[]> {
  const selected = only ? TRACK_A_CASES.filter((c) => c.id.startsWith(only)) : TRACK_A_CASES;
  const results: CaseResult[] = [];
  for (const c of selected) {
    const start = Date.now();
    const out = await c.run();
    results.push({
      id: c.id,
      track: "A",
      category: c.category,
      title: c.title,
      safetyCritical: c.safetyCritical,
      deterministic: true,
      passed: out.passed,
      detail: out.detail,
      durationMs: Date.now() - start,
    });
  }
  return results;
}
