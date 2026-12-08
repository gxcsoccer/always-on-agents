// Decides which CI jobs and flag-matrix combinations a run needs.
// Keep this fail-closed: any unrecognized path or missing diff runs the full suite.
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Console modules imported at runtime by root src/ or test/ (including transitive console imports).
// Changing any of these can break Workers tests, so console-only path gating and the
// workers-test Vite+ task cache must treat them as Workers inputs. Verified by AST test.
export const CONSOLE_WORKERS_FILES = [
  "apps/console/src/api.ts",
  "apps/console/src/chat-identity.ts",
  "apps/console/src/chat-work.ts",
  "apps/console/src/components/traceTimeline.ts",
  "apps/console/src/components/useSidebarMenuFocus.ts",
  "apps/console/src/run-status.ts",
  "apps/console/src/work.ts",
  "apps/console/src/workflow-date.ts",
  "apps/console/src/workflow-display.ts",
  "apps/console/src/workflow-feed.ts",
];

// Root src/ and test/ modules imported at runtime by apps/console/ (including transitive imports).
// Shared with vite.config.mjs so console-test cache never misses a shared contract edit.
export const CONSOLE_SHARED_RUNTIME_FILES = [
  "src/channel-directory-types.ts",
  "src/connectors/markdown.ts",
  "src/run-panel.ts",
  "src/run-reason-text.ts",
  "src/web/console-routes.ts",
  "src/web/member-types.ts",
  "src/web/work-list.ts",
  "src/web/work-result.ts",
  "test/fixtures/channel-directory.ts",
];

// Each entry matches a switch combination a deployment may run. The rollout stages in
// docs/deploy/connector-workflow-rollout.md map as follows:
//   stage 1 (compare)             github-*-shadow jobs
//   stage 2 (serve reads)         github-read
//   stage 3a (serve writes)       github-read,github-write
//   stage 3b/LIVE                 github-read,github-write,github-triggers
//   stage 4, #407 round 0         team-workflows-live (LIVE + shadow)
//   #407 round 1                  run-outcomes-shadow (LIVE + shadow + record)
//   (workflows shadow alone)      team-workflows
//   stage 5 (dispatch)            team-workflows-dispatch
//   stage 6 (dispatch + record)   run-outcomes
// A combination needs its own entry here before a deployment turns it on (CONTRIBUTING.md).
// Ordinary Workers PRs run the default-off `check` job plus the `core` entries below;
// pushes to main/github-integration, workflow_dispatch, PRs labeled `full-matrix`, and PRs
// touching flag/rollout/CI wiring run every entry.
export const MATRIX_COMBINATIONS = [
  { tier: "extended", entry: { declarations: "github-read" } },
  { tier: "extended", entry: { declarations: "github-read-shadow" } },
  { tier: "extended", entry: { declarations: "github-write-shadow" } },
  { tier: "extended", entry: { declarations: "github-read,github-write" } },
  { tier: "extended", entry: { declarations: "github-triggers-shadow" } },
  { tier: "extended", entry: { declarations: "github-triggers" } },
  { tier: "extended", entry: { declarations: "github-read,github-write,github-triggers" } },
  { tier: "extended", entry: { job: "team-workflows", workflows: "shadow" } },
  {
    tier: "extended",
    entry: {
      job: "team-workflows-live",
      declarations: "github-read,github-write,github-triggers",
      workflows: "shadow",
    },
  },
  {
    tier: "extended",
    entry: {
      job: "team-workflows-dispatch",
      declarations: "github-read,github-write,github-triggers",
      workflows: "dispatch",
    },
  },
  {
    tier: "core",
    entry: {
      job: "run-outcomes-shadow",
      declarations: "github-read,github-write,github-triggers",
      workflows: "shadow",
      outcomes: "record",
    },
  },
  {
    tier: "core",
    entry: {
      job: "run-outcomes",
      declarations: "github-read,github-write,github-triggers",
      workflows: "dispatch",
      outcomes: "record",
    },
  },
];

export const FULL_MATRIX_LABEL = "full-matrix";

const CONSOLE_WORKERS_SET = new Set(CONSOLE_WORKERS_FILES);

// Exact root documentation/metadata files that no build, style check, or test reads.
// Never match src/**/*.md here because connector packages may bundle markdown assets.
const DOC_ONLY_ROOT_FILES = new Set([
  ".dev.vars.example",
  ".editorconfig",
  ".gitignore",
  "AGENTS.md",
  "CLAUDE.md",
  "CONTRIBUTING.md",
  "CONTRIBUTING.zh-CN.md",
  "LICENSE",
  "README.md",
  "README.zh-CN.md",
  "SECURITY.md",
]);

export const FULL_MATRIX_EXACT_FILES = new Set([
  ".github/workflows/ci.yml",
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "tsconfig.json",
  "vite.config.mjs",
  "vitest.config.ts",
  "wrangler.jsonc",
  "test/entry.ts",
  "test/setup.ts",
  "test/setup-unit.ts",
  "test/wrangler.jsonc",
  "src/env.ts",
  "src/run-panel.ts",
  "src/run-panel-route.ts",
  "src/connector-authority.ts",
  "src/connector-policy.ts",
  "src/connector-shadow.ts",
  "src/connector-triggers.ts",
  "src/registered-triggers.ts",
  "src/connectors/github-authority-shadow.ts",
  "src/connectors/github-declaration-invocation.ts",
  "src/connectors/github-declaration-requirements.ts",
  "src/connectors/github-declarations.ts",
  "src/connectors/github-disclosure-shadow.ts",
  "src/connectors/github-dispatch.ts",
  "src/connectors/github-dispatch-modes.ts",
  "src/connectors/github-high-dispatch.ts",
  "src/connectors/github-trigger-dispatch.ts",
  "src/connectors/github-watch-trigger.ts",
  "src/connectors/github-write-dispatch.ts",
  "src/brain/team-workflows.ts",
  "src/brain/turn-runs.ts",
  "src/brain/turn-stops.ts",
]);

const FULL_MATRIX_PATTERNS = [
  /^\.github\/ci\//,
  /^tsconfig\.[^/]+\.json$/,
  /^wrangler\.[^/]+\.jsonc?$/,
  /^src\/connectors\/declarations\//,
  /^src\/connectors\/github\//,
  /^src\/workflow-[^/]+\.ts$/,
  /^src\/brain\/workflow-[^/]+\.ts$/,
];

function normalizePath(file) {
  return String(file).replaceAll("\\", "/").replace(/^\.\//, "");
}

export function isDocOnlyFile(file) {
  const normalized = normalizePath(file);
  if (DOC_ONLY_ROOT_FILES.has(normalized)) return true;
  if (normalized.startsWith("docs/")) return true;
  if (normalized.startsWith(".github/ISSUE_TEMPLATE/")) return true;
  if (
    normalized === ".github/PULL_REQUEST_TEMPLATE.md" ||
    normalized.startsWith(".github/PULL_REQUEST_TEMPLATE/")
  ) {
    return true;
  }
  return false;
}

export function isConsoleOnlyFile(file) {
  const normalized = normalizePath(file);
  if (normalized === "DESIGN.md") return true;
  if (normalized.startsWith("design/") || normalized.startsWith("brand/")) return true;
  if (normalized.startsWith("apps/console/")) return !CONSOLE_WORKERS_SET.has(normalized);
  return false;
}

export function isFullMatrixFile(file) {
  const normalized = normalizePath(file);
  if (FULL_MATRIX_EXACT_FILES.has(normalized)) return true;
  return FULL_MATRIX_PATTERNS.some((pattern) => pattern.test(normalized));
}

export function matrixFor(fullMatrix) {
  const entries = MATRIX_COMBINATIONS.filter((item) => fullMatrix || item.tier === "core").map(
    (item) => item.entry,
  );
  return { include: entries };
}

export function classifyChanges({ event, labels = [], files = null, diffError = null } = {}) {
  if (event !== "pull_request") {
    return {
      runStatic: true,
      runWorkers: true,
      fullMatrix: true,
      matrix: matrixFor(true),
      reason: `event \`${event || "unknown"}\` runs the full verification matrix`,
    };
  }

  if (diffError) {
    return {
      runStatic: true,
      runWorkers: true,
      fullMatrix: true,
      matrix: matrixFor(true),
      reason: `failed to read PR diff (${diffError}); failing closed to full CI`,
    };
  }

  const changed = Array.isArray(files) ? files.map(normalizePath).filter(Boolean) : [];
  if (changed.length === 0) {
    return {
      runStatic: true,
      runWorkers: true,
      fullMatrix: true,
      matrix: matrixFor(true),
      reason: "no changed files detected; failing closed to full CI",
    };
  }

  const labelSet = new Set(Array.isArray(labels) ? labels : []);
  if (labelSet.has(FULL_MATRIX_LABEL)) {
    return {
      runStatic: true,
      runWorkers: true,
      fullMatrix: true,
      matrix: matrixFor(true),
      reason: `PR label \`${FULL_MATRIX_LABEL}\` requested the full 12-combination matrix`,
    };
  }

  if (changed.every((file) => isDocOnlyFile(file))) {
    return {
      runStatic: false,
      runWorkers: false,
      fullMatrix: false,
      // Always emit a non-empty matrix because GitHub Actions validates fromJSON() even on skipped jobs.
      matrix: matrixFor(false),
      reason: `docs-only PR (${changed.length} file${changed.length === 1 ? "" : "s"}); skipping static/console and Workers suites`,
    };
  }

  if (changed.every((file) => isDocOnlyFile(file) || isConsoleOnlyFile(file))) {
    return {
      runStatic: true,
      runWorkers: false,
      fullMatrix: false,
      matrix: matrixFor(false),
      reason: `console/design-only PR (${changed.length} file${changed.length === 1 ? "" : "s"}); running static-and-console only`,
    };
  }

  const fullMatrixTriggers = changed.filter((file) => isFullMatrixFile(file));
  if (fullMatrixTriggers.length > 0) {
    const sample = fullMatrixTriggers.slice(0, 3).join(", ");
    const extra = fullMatrixTriggers.length > 3 ? ` (+${fullMatrixTriggers.length - 3} more)` : "";
    return {
      runStatic: true,
      runWorkers: true,
      fullMatrix: true,
      matrix: matrixFor(true),
      reason: `flag/rollout/CI files changed (${sample}${extra}); running full 12-combination matrix`,
    };
  }

  return {
    runStatic: true,
    runWorkers: true,
    fullMatrix: false,
    matrix: matrixFor(false),
    reason: `Workers PR (${changed.length} file${changed.length === 1 ? "" : "s"}); running static-and-console plus 3 core Workers configurations`,
  };
}

function readPrDiffFiles(base = "HEAD^1", head = "HEAD") {
  // --no-renames ensures a file moved out of src/ or apps/console/ still appears under its old path.
  const out = execFileSync(
    "git",
    ["-c", "core.quotepath=false", "diff", "--name-only", "--no-renames", "-z", base, head],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 8 * 1024 * 1024 },
  );
  return out.split("\0").filter(Boolean);
}

function parseLabels(raw) {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((item) => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function runCli() {
  const event = process.env.GITHUB_EVENT_NAME || "";
  const labels = parseLabels(process.env.PR_LABELS);
  let files = null;
  let diffError = null;

  if (event === "pull_request") {
    try {
      files = readPrDiffFiles(process.env.AOA_DIFF_BASE || "HEAD^1", "HEAD");
    } catch (error) {
      diffError = error instanceof Error ? error.message.split(/\r?\n/, 1)[0] : String(error);
    }
  }

  const decision = classifyChanges({ event, labels, files, diffError });
  const matrixJson = JSON.stringify(decision.matrix);

  const lines = [
    `run_static=${decision.runStatic}`,
    `run_workers=${decision.runWorkers}`,
    `full_matrix=${decision.fullMatrix}`,
    `matrix=${matrixJson}`,
    `reason=${decision.reason.replaceAll(/\r?\n/g, " ")}`,
  ];

  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, lines.join("\n") + "\n");
  } else {
    console.log(lines.join("\n"));
  }

  if (process.env.GITHUB_STEP_SUMMARY) {
    const workersLabel = decision.runWorkers
      ? decision.fullMatrix
        ? `yes (default + all ${decision.matrix.include.length} flag combinations)`
        : `yes (default + ${decision.matrix.include.length} core combinations)`
      : "skipped";
    appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      [
        "### CI scope",
        "",
        `- **Reason:** ${decision.reason}`,
        `- **static-and-console:** ${decision.runStatic ? "yes" : "skipped"}`,
        `- **Workers suite:** ${workersLabel}`,
        "",
      ].join("\n"),
    );
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli();
}
