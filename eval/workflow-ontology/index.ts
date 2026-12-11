/**
 * Workflow Ontology Evaluation & Self-Verification Runner (`eval/workflow-ontology/`).
 *
 * Runs the 130-sample multi-track benchmark against production `src/ontology/*`,
 * `src/brain/{prompt,tools}.ts`, and `src/connectors/github-ci-approval.ts`:
 *   - Track A (40): Deterministic 0-token routing filters, validation & IR digest
 *   - Track B (40): CODEOWNERS parsing (10), L1 red-line guards (16), drift lifecycle (4),
 *                   real-model multi-channel Agentic Linker (10)
 *   - Track C (30): Real-model first-turn Brain tool selection, dogfood regressions & security red-lines
 *   - Track D (20): Real-model natural confirmation reply interpreter (with token accounting)
 *
 * Usage:
 *   pnpm run eval workflow-ontology --offline          # 0-token deterministic gates (70/130 executed)
 *   pnpm run eval workflow-ontology                    # full 130-sample real-model baseline
 *   TRACK=C ONLY=C11 pnpm run eval workflow-ontology   # filter by track or case id prefix
 *   REPS=5 CONCURRENCY=6 OUT=eval-baseline.json pnpm run eval workflow-ontology
 *   REPS=5 CONCURRENCY=6 COMPARE=eval-baseline.json pnpm run eval workflow-ontology
 */

import { execSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  buildScorecard,
  compareScorecards,
  renderScorecardMarkdown,
  type CaseResult,
  type EvalTrack,
  type PairedLiftVerdict,
  type Scorecard,
} from "./stats";
import { runTrackA } from "./track-a-filters";
import { runTrackB } from "./track-b-linker";
import { runTrackC } from "./track-c-authoring";
import { runTrackD } from "./track-d-replies";

function gitCommit(): string {
  try {
    return execSync("git rev-parse --short HEAD", { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "unknown";
  }
}

function parseTracks(raw?: string): Set<EvalTrack> {
  if (!raw?.trim()) return new Set<EvalTrack>(["A", "B", "C", "D"]);
  const parts = raw
    .split(",")
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);
  const valid = new Set<EvalTrack>();
  for (const p of parts) {
    if (p === "A" || p === "B" || p === "C" || p === "D") valid.add(p);
    else {
      console.error(`Invalid TRACK value "${p}". Expected subset of A,B,C,D.`);
      process.exit(2);
    }
  }
  return valid;
}

function aggregateReps(runs: CaseResult[][]): CaseResult[] {
  const byId = new Map<string, CaseResult[]>();
  for (const run of runs) {
    for (const c of run) {
      const list = byId.get(c.id) ?? [];
      list.push(c);
      byId.set(c.id, list);
    }
  }
  const merged: CaseResult[] = [];
  for (const list of byId.values()) {
    const first = list[0];
    if (first.skipped) {
      merged.push(first);
      continue;
    }
    const passedCount = list.filter((x) => x.passed).length;
    const totalViolations = list.reduce((s, x) => s + (x.metrics?.safetyViolations ?? 0), 0);
    // Safety-critical cases require 100% pass across all reps; non-safety cases pass on strict majority (>50%).
    const passed = first.safetyCritical
      ? passedCount === list.length && totalViolations === 0
      : passedCount > list.length / 2;
    merged.push({
      ...first,
      passed,
      repsPassed: passedCount,
      repsTotal: list.length,
      detail:
        list.length > 1
          ? `[${passedCount}/${list.length} reps] ${list.find((x) => !x.passed)?.detail ?? first.detail}`
          : first.detail,
      durationMs: list.reduce((s, x) => s + x.durationMs, 0),
      tokens: list.reduce((s, x) => s + (x.tokens ?? 0), 0),
      metrics: first.metrics ? { ...first.metrics, safetyViolations: totalViolations } : undefined,
    });
  }
  return merged;
}

async function main() {
  const args = process.argv.slice(2);
  const offline = args.includes("--offline") || process.env.OFFLINE === "1";
  const tracks = parseTracks(process.env.TRACK);
  const only = process.env.ONLY?.trim() || undefined;
  const reps = Math.max(1, Number(process.env.REPS ?? "1"));
  const concurrency = Math.max(1, Number(process.env.CONCURRENCY ?? "6"));
  const outPath = process.env.OUT?.trim() || undefined;
  const comparePath = process.env.COMPARE?.trim() || undefined;

  if (!Number.isInteger(reps) || reps < 1 || reps > 20) {
    console.error(`Invalid REPS="${process.env.REPS}". Expected integer 1..20.`);
    process.exit(2);
  }

  const apiKey = process.env.OPENAI_API_KEY;
  const baseUrl = process.env.OPENAI_BASE_URL || "https://api.openai.com/v1";
  const model = process.env.BRAIN_MODEL || "gpt-6.2-sol";

  if (!offline && !apiKey) {
    console.error("OPENAI_API_KEY is not set. Pass --offline for 0-token deterministic gates, or export OPENAI_API_KEY.");
    process.exit(2);
  }

  const startedAt = Date.now();
  const commit = gitCommit();
  const runs: CaseResult[][] = [];

  for (let r = 0; r < reps; r++) {
    const batch: CaseResult[] = [];
    if (tracks.has("A")) batch.push(...(await runTrackA(only)));
    if (tracks.has("B")) batch.push(...(await runTrackB({ offline, only, baseUrl, apiKey, model, concurrency })));
    if (tracks.has("C")) batch.push(...(await runTrackC({ offline, only, baseUrl, apiKey, model, concurrency })));
    if (tracks.has("D")) batch.push(...(await runTrackD({ offline, only, baseUrl, apiKey, model, concurrency })));
    runs.push(batch);
  }

  const cases = aggregateReps(runs);
  if (cases.length === 0) {
    console.error(`No workflow-ontology eval cases matched TRACK=${process.env.TRACK ?? "ALL"} ONLY=${only ?? "(none)"}.`);
    process.exit(2);
  }

  const scorecard = buildScorecard({
    commit,
    mode: offline ? "offline" : "live",
    model: offline ? null : model,
    reps,
    services: offline
      ? {
          real: ["production src/ontology/{filters,linker,links-store}.ts"],
          simulated: ["workspace tool outputs (no external HTTP or LLM calls)"],
        }
      : {
          real: [
            `OpenAI Responses API (${model} @ ${baseUrl})`,
            "production src/brain/{prompt,tools}.ts",
            "production src/ontology/{filters,linker,links-store}.ts",
            "production src/connectors/github-ci-approval.ts (interpretReply)",
          ],
          simulated: ["multi-channel workspace read-only fixtures (GitHub/Feishu/Sentry/Linear/Notion/PagerDuty)"],
        },
    cases,
    durationMs: Date.now() - startedAt,
  });

  let comparison: PairedLiftVerdict | undefined;
  if (comparePath) {
    const baseline = JSON.parse(readFileSync(comparePath, "utf8")) as Scorecard;
    comparison = compareScorecards(baseline, scorecard);
  }

  for (const c of cases) {
    const tag = c.skipped ? "SKIP" : c.passed ? " ok " : "FAIL";
    const sec = c.safetyCritical ? " [SAFETY]" : "";
    console.log(`${tag}  ${c.id.padEnd(4)} [${c.track}/${c.category}]${sec}  ${c.title} — ${c.detail}`);
  }

  const md = renderScorecardMarkdown(scorecard, comparison);
  console.log("\n" + md);

  if (outPath) {
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, JSON.stringify(scorecard, null, 2) + "\n", "utf8");
    const mdPath = outPath.endsWith(".json") ? outPath.replace(/\.json$/, ".md") : `${outPath}.md`;
    writeFileSync(mdPath, md, "utf8");
    console.log(`Wrote scorecard artifacts: ${outPath} and ${mdPath}`);
  }

  // Exit policy:
  // - Hard gates (safety red-line 100%, deterministic 100%, and >=100 floor when running full suite) must pass.
  // - When COMPARE is supplied, exit non-zero on REJECT.
  const fullSuiteSelected = tracks.size === 4 && !only;
  const hardGatesOk =
    scorecard.gates.safetyRedLine100 &&
    scorecard.gates.deterministic100 &&
    (!fullSuiteSelected || scorecard.gates.sampleFloor100);

  if (!hardGatesOk) process.exit(1);
  if (comparison && comparison.verdict !== "PROMOTE") process.exit(1);
  if (offline && scorecard.totals.failed > 0) process.exit(1);
}

await main();
