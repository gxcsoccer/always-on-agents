import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import {
  CONSOLE_SHARED_RUNTIME_FILES,
  CONSOLE_WORKERS_FILES,
  FULL_MATRIX_EXACT_FILES,
  FULL_MATRIX_LABEL,
  MATRIX_COMBINATIONS,
  classifyChanges,
  isConsoleOnlyFile,
  isDocOnlyFile,
  isFullMatrixFile,
} from "./classify-changes.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const resolveOptions = { moduleResolution: ts.ModuleResolutionKind.Bundler };

function toRepoPath(absPath) {
  return path.relative(root, absPath).replaceAll("\\", "/");
}

function walkSourceFiles(dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "dist") continue;
      files.push(...walkSourceFiles(full));
    } else if (/\.[cm]?[jt]sx?$/.test(entry.name)) {
      files.push(full);
    }
  }
  return files;
}

// Extract relative runtime (non-type-only) module specifiers so AST boundary checks
// track what actually executes in Vitest without forcing pure UI type files into Workers CI.
function runtimeRelativeImports(filename, source) {
  const ast = ts.createSourceFile(
    filename,
    source,
    ts.ScriptTarget.Latest,
    true,
    filename.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const refs = [];

  function add(node) {
    if (node && ts.isStringLiteralLike(node) && node.text.startsWith(".")) {
      refs.push(node.text);
    }
  }

  function visit(node) {
    if (ts.isImportDeclaration(node) && node.moduleSpecifier) {
      const clause = node.importClause;
      if (!clause) {
        add(node.moduleSpecifier);
      } else if (!clause.isTypeOnly) {
        const hasDefault = Boolean(clause.name);
        const bindings = clause.namedBindings;
        const hasValueNamed =
          !bindings ||
          ts.isNamespaceImport(bindings) ||
          bindings.elements.some((el) => !el.isTypeOnly);
        if (hasDefault || hasValueNamed) add(node.moduleSpecifier);
      }
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && !node.isTypeOnly) {
      const clause = node.exportClause;
      const hasValueExport =
        !clause ||
        ts.isNamespaceExport(clause) ||
        clause.elements.some((el) => !el.isTypeOnly);
      if (hasValueExport) add(node.moduleSpecifier);
    } else if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) add(node.arguments[0]);
      if (ts.isIdentifier(node.expression) && node.expression.text === "require") {
        add(node.arguments[0]);
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(ast);
  return refs;
}

function resolveRelativeTs(fromFile, spec) {
  const resolved = ts.resolveModuleName(spec, fromFile, resolveOptions, ts.sys).resolvedModule;
  if (!resolved) return null;
  const full = realpathSync(resolved.resolvedFileName);
  if (full.endsWith(".d.ts")) return null;
  return full;
}

function collectTransitiveImports(entryFiles, targetPrefixes) {
  const found = new Set();
  const queue = [];
  const matchesTarget = (rel) => targetPrefixes.some((prefix) => rel.startsWith(prefix));

  for (const file of entryFiles) {
    for (const spec of runtimeRelativeImports(file, readFileSync(file, "utf8"))) {
      const target = resolveRelativeTs(file, spec);
      if (!target) continue;
      const rel = toRepoPath(target);
      if (matchesTarget(rel) && !found.has(rel)) {
        found.add(rel);
        queue.push(target);
      }
    }
  }

  while (queue.length > 0) {
    const current = queue.pop();
    for (const spec of runtimeRelativeImports(current, readFileSync(current, "utf8"))) {
      const target = resolveRelativeTs(current, spec);
      if (!target) continue;
      const rel = toRepoPath(target);
      if (matchesTarget(rel) && !found.has(rel)) {
        found.add(rel);
        queue.push(target);
      }
    }
  }

  return [...found].sort();
}

test("push, merge_group, and workflow_dispatch always run static-and-console and all 12 matrix combinations", () => {
  for (const event of ["push", "merge_group", "workflow_dispatch"]) {
    const result = classifyChanges({ event, files: ["docs/README.md"] });
    assert.equal(result.runStatic, true);
    assert.equal(result.runWorkers, true);
    assert.equal(result.fullMatrix, true);
    assert.equal(result.matrix.include.length, MATRIX_COMBINATIONS.length);
    assert.equal(result.matrix.include.length, 12);
  }
});

test("docs-only PR skips static-and-console and Workers while keeping a non-empty matrix payload", () => {
  const result = classifyChanges({
    event: "pull_request",
    files: [
      "docs/deploy/connector-workflow-rollout.md",
      "docs/示例.md",
      "README.md",
      "CONTRIBUTING.zh-CN.md",
      "AGENTS.md",
      ".github/ISSUE_TEMPLATE/bug.md",
    ],
  });
  assert.equal(result.runStatic, false);
  assert.equal(result.runWorkers, false);
  assert.equal(result.fullMatrix, false);
  assert.ok(result.matrix.include.length > 0);
});

test("markdown assets inside src/connectors are never treated as docs-only", () => {
  assert.equal(isDocOnlyFile("src/connectors/github/prompt.md"), false);
  const result = classifyChanges({
    event: "pull_request",
    files: ["src/connectors/github/prompt.md"],
  });
  assert.equal(result.runStatic, true);
  assert.equal(result.runWorkers, true);
  assert.equal(result.fullMatrix, true);
});

test("console and design-only PR runs static-and-console and skips Workers", () => {
  const result = classifyChanges({
    event: "pull_request",
    files: [
      "apps/console/src/RunDetails.tsx",
      "apps/console/src/ui/controls.tsx",
      "apps/console/src/style.css",
      "apps/console/test/RunDetails.test.tsx",
      "design/tokens.json",
      "brand/spec/moon.css",
      "DESIGN.md",
      "docs/console-notes.md",
    ],
  });
  assert.equal(result.runStatic, true);
  assert.equal(result.runWorkers, false);
  assert.equal(result.fullMatrix, false);
  assert.ok(result.matrix.include.length > 0);
});

test("console module imported at runtime by root tests triggers Workers core matrix", () => {
  assert.equal(isConsoleOnlyFile("apps/console/src/work.ts"), false);
  const result = classifyChanges({
    event: "pull_request",
    files: ["apps/console/src/work.ts"],
  });
  assert.equal(result.runStatic, true);
  assert.equal(result.runWorkers, true);
  assert.equal(result.fullMatrix, false);
  assert.deepEqual(
    result.matrix.include.map((entry) => entry.job || entry.declarations),
    ["run-outcomes-shadow", "run-outcomes"],
  );
});

test("ordinary Workers PR runs static-and-console plus the 2 core flag combinations (3 total with default)", () => {
  const result = classifyChanges({
    event: "pull_request",
    files: ["src/connectors/feishu-docs.ts", "test/feishu-docs.test.ts"],
  });
  assert.equal(result.runStatic, true);
  assert.equal(result.runWorkers, true);
  assert.equal(result.fullMatrix, false);
  assert.deepEqual(
    result.matrix.include.map((entry) => entry.job || entry.declarations),
    ["run-outcomes-shadow", "run-outcomes"],
  );
});

test("flag, rollout, workflow, and CI changes escalate a PR to the full 12-combination matrix", () => {
  const triggers = [
    ".github/workflows/ci.yml",
    ".github/ci/classify-changes.mjs",
    "package.json",
    "pnpm-lock.yaml",
    "vitest.config.ts",
    "test/setup.ts",
    "src/env.ts",
    "src/run-panel-route.ts",
    "src/connectors/github-dispatch-modes.ts",
    "src/connectors/github-dispatch.ts",
    "src/connectors/github-authority-shadow.ts",
    "src/connectors/github-trigger-dispatch.ts",
    "src/connector-policy.ts",
    "src/connector-shadow.ts",
    "src/connector-triggers.ts",
    "src/connectors/github-write-dispatch.ts",
    "src/connectors/declarations/compile.ts",
    "src/connectors/github/adapter.ts",
    "src/workflow-events.ts",
    "src/brain/team-workflows.ts",
    "src/brain/workflow-dispatch.ts",
    "src/brain/turn-runs.ts",
    "src/brain/turn-stops.ts",
  ];
  for (const file of triggers) {
    assert.equal(isFullMatrixFile(file), true, `expected ${file} to trigger full matrix`);
    const result = classifyChanges({ event: "pull_request", files: [file] });
    assert.equal(result.runStatic, true);
    assert.equal(result.runWorkers, true);
    assert.equal(result.fullMatrix, true, `expected ${file} PR to set fullMatrix=true`);
    assert.equal(result.matrix.include.length, 12);
  }
});

test("PR label full-matrix forces full CI even on docs-only or console-only diffs", () => {
  const result = classifyChanges({
    event: "pull_request",
    labels: [FULL_MATRIX_LABEL],
    files: ["docs/README.md"],
  });
  assert.equal(result.runStatic, true);
  assert.equal(result.runWorkers, true);
  assert.equal(result.fullMatrix, true);
  assert.equal(result.matrix.include.length, 12);
});

test("missing diff or empty file list fails closed to full CI", () => {
  for (const input of [
    { event: "pull_request", files: [] },
    { event: "pull_request", files: null },
    { event: "pull_request", files: ["docs/a.md"], diffError: "bad revision HEAD^1" },
  ]) {
    const result = classifyChanges(input);
    assert.equal(result.runStatic, true);
    assert.equal(result.runWorkers, true);
    assert.equal(result.fullMatrix, true);
    assert.equal(result.matrix.include.length, 12);
  }
});

test("CONSOLE_WORKERS_FILES matches every apps/console file imported at runtime by src/ or test/", () => {
  const rootFiles = [
    ...walkSourceFiles(path.join(root, "src")),
    ...walkSourceFiles(path.join(root, "test")),
  ];
  const actual = collectTransitiveImports(rootFiles, ["apps/console/"]);
  assert.deepEqual([...CONSOLE_WORKERS_FILES].sort(), actual);
  for (const rel of CONSOLE_WORKERS_FILES) {
    assert.ok(existsSync(path.join(root, rel)), `listed file must exist: ${rel}`);
  }
});

test("CONSOLE_SHARED_RUNTIME_FILES matches every root src/ or test/ file imported at runtime by apps/console/", () => {
  const consoleFiles = walkSourceFiles(path.join(root, "apps/console"));
  const actual = collectTransitiveImports(consoleFiles, ["src/", "test/"]);
  assert.deepEqual([...CONSOLE_SHARED_RUNTIME_FILES].sort(), actual);
  for (const rel of CONSOLE_SHARED_RUNTIME_FILES) {
    assert.ok(existsSync(path.join(root, rel)), `listed file must exist: ${rel}`);
  }
});

test("FULL_MATRIX_EXACT_FILES exist on disk and matrix job names are unique", () => {
  for (const rel of FULL_MATRIX_EXACT_FILES) {
    assert.ok(existsSync(path.join(root, rel)), `full-matrix trigger file must exist: ${rel}`);
  }
  const names = MATRIX_COMBINATIONS.map(({ entry }) => entry.job || entry.declarations);
  assert.equal(new Set(names).size, names.length, "duplicate matrix job names");
});
