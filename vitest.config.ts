import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

const timingReport = process.env.AOA_TEST_TIMINGS;
const githubDispatchBinding = process.env.CONNECTOR_DECLARATIONS ?? "";

// Pure unit test files with zero runtime cloudflare:* imports or rollout-flag dependencies.
// Running them in a shared Node worker avoids spawning workerd and preloading src/index.ts.
const unitTestFiles = [
  "test/approval.test.ts",
  "test/chat-work-links.test.ts",
  "test/ci-followup.test.ts",
  "test/console-chat-identity.test.ts",
  "test/console-run-status.test.ts",
  "test/console-workflow-display.test.ts",
  "test/eval-judge.test.ts",
  "test/feishu-frame.test.ts",
  "test/github-capabilities.test.ts",
  "test/github-ci.test.ts",
  "test/github-edits.test.ts",
  "test/github-policy.test.ts",
  "test/github-scheduled-authority.test.ts",
  "test/markdown-emphasis.test.ts",
  "test/person-link-token-keys.test.ts",
  "test/repos-in.test.ts",
  "test/sandbox-mcp-bridge.test.ts",
  "test/timer-title.test.ts",
  "test/web-result-lead.test.ts",
  "test/web-sidebar-focus.test.ts",
  "test/web-trace-view.test.ts",
];

// Stateless workerd unit tests: import cloudflare:workers transitively (so they need workerd),
// but never touch Durable Object storage, Worker bindings, alarms, or vi.mock.
// Sharing one workerd instance without preloading src/index.ts avoids 11 extra workerd spawns.
const statelessWorkersTestFiles = [
  "test/connector-authority.test.ts",
  "test/connector-declarations.test.ts",
  "test/draft-pr.test.ts",
  "test/feishu.test.ts",
  "test/github-declarations.test.ts",
  "test/github-review-targets.test.ts",
  "test/github.test.ts",
  "test/person-link-lookup.test.ts",
  "test/prompt.test.ts",
  "test/publish.test.ts",
  "test/reviewers.test.ts",
  "test/undo-reply.test.ts",
];

const workerDefines = {
  // Supplied only by the local Rystic scenario that runs the Feishu-to-GitHub contract.
  __TEST_TIMINGS__: Boolean(timingReport),
  __TEST_GITHUB_DISPATCH__: JSON.stringify(githubDispatchBinding),
  __RYSTIC_REVIEW__: JSON.stringify(
    process.env.RYSTIC_REVIEW_FIXTURE ? JSON.parse(process.env.RYSTIC_REVIEW_FIXTURE) : null,
  ),
};

const workerBindings = {
  CONNECTOR_DECLARATIONS: githubDispatchBinding,
  TEAM_WORKFLOWS: process.env.TEAM_WORKFLOWS ?? "",
  WORKFLOW_ONTOLOGY: process.env.WORKFLOW_ONTOLOGY ?? "",
  RUN_OUTCOMES: process.env.RUN_OUTCOMES ?? "",
};

const nonIsolatedWorkersFiles = [...unitTestFiles, ...statelessWorkersTestFiles];

export default defineConfig({
  test: {
    reporters: [
      "default",
      ...(process.env.GITHUB_STEP_SUMMARY ? ["./.github/ci/test-summary.mjs"] : []),
      ...(timingReport ? ["json" as const] : []),
    ],
    outputFile: timingReport ? { json: timingReport } : undefined,
    projects: [
      {
        test: {
          name: "unit",
          environment: "node",
          isolate: false,
          setupFiles: ["./test/setup-unit.ts"],
          include: unitTestFiles,
        },
      },
      {
        define: workerDefines,
        plugins: [
          cloudflareTest({
            wrangler: { configPath: "./test/wrangler.jsonc" },
            miniflare: { bindings: workerBindings },
          }),
        ],
        test: {
          name: "workers-stateless",
          isolate: false,
          setupFiles: ["./test/setup-unit.ts"],
          include: statelessWorkersTestFiles,
        },
      },
      {
        define: workerDefines,
        plugins: [
          cloudflareTest({
            wrangler: { configPath: "./test/wrangler.jsonc" },
            miniflare: { bindings: workerBindings },
          }),
        ],
        test: {
          name: "workers",
          setupFiles: ["./test/setup.ts"],
          include: ["test/**/*.test.ts"],
          exclude: nonIsolatedWorkersFiles,
        },
      },
    ],
  },
});
