import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

const timingReport = process.env.AOA_TEST_TIMINGS;
const githubDispatchBinding = process.env.CONNECTOR_DECLARATIONS ?? "";

// Pure unit test files with zero runtime cloudflare:* imports or rollout-flag dependencies.
// Running them in Node avoids spawning 19 isolated workerd instances and preloading src/index.ts.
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
  "test/repos-in.test.ts",
  "test/timer-title.test.ts",
  "test/web-result-lead.test.ts",
  "test/web-sidebar-focus.test.ts",
  "test/web-trace-view.test.ts",
];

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
          setupFiles: ["./test/setup-unit.ts"],
          include: unitTestFiles,
        },
      },
      {
        // Supplied only by the local Rystic scenario that runs the Feishu-to-GitHub contract.
        define: {
          __TEST_TIMINGS__: Boolean(timingReport),
          __TEST_GITHUB_DISPATCH__: JSON.stringify(githubDispatchBinding),
          __RYSTIC_REVIEW__: JSON.stringify(
            process.env.RYSTIC_REVIEW_FIXTURE ? JSON.parse(process.env.RYSTIC_REVIEW_FIXTURE) : null,
          ),
        },
        plugins: [
          cloudflareTest({
            wrangler: { configPath: "./test/wrangler.jsonc" },
            miniflare: {
              bindings: {
                CONNECTOR_DECLARATIONS: githubDispatchBinding,
                TEAM_WORKFLOWS: process.env.TEAM_WORKFLOWS ?? "",
                RUN_OUTCOMES: process.env.RUN_OUTCOMES ?? "",
              },
            },
          }),
        ],
        test: {
          name: "workers",
          setupFiles: ["./test/setup.ts"],
          include: ["test/**/*.test.ts"],
          exclude: unitTestFiles,
        },
      },
    ],
  },
});
