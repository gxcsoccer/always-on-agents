// Only the optional Vite Task runner reads this config. Vitest uses vitest.config.ts.
import {
  CONSOLE_SHARED_RUNTIME_FILES,
  CONSOLE_WORKERS_FILES,
} from "./.github/ci/classify-changes.mjs";

const sharedConfigInputs = [
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "tsconfig*.json",
  "vite.config.*",
];

const consoleInputs = [
  "apps/console/src/**",
  "apps/console/test/**",
  "apps/console/vitest.config.ts",
  "apps/console/tsconfig.json",
  "apps/console/package.json",
  "brand/**",
  "design/**",
  ...CONSOLE_SHARED_RUNTIME_FILES,
  ...sharedConfigInputs,
];

const workersInputs = [
  "src/**",
  "test/**",
  "container/**",
  "eval/**",
  "e2e/**",
  ...CONSOLE_WORKERS_FILES,
  ".github/ci/**",
  ".github/workflows/ci.yml",
  "Dockerfile",
  "vitest.config.*",
  "wrangler*.json*",
  ...sharedConfigInputs,
];

const workersEnv = [
  "CI",
  "CONNECTOR_DECLARATIONS",
  "TEAM_WORKFLOWS",
  "RUN_OUTCOMES",
  "LANG",
  "TZ",
  "NODE_OPTIONS",
];

export default {
  run: {
    tasks: {
      "console-test": {
        command: "pnpm --filter @aoa/console test",
        cache: {
          input: consoleInputs,
          env: ["CI", "LANG", "TZ", "NODE_OPTIONS"],
          untrackedEnv: ["GITHUB_STEP_SUMMARY"],
          output: [],
        },
      },
      "workers-test": {
        command: "pnpm test:workers",
        cache: {
          input: workersInputs,
          env: workersEnv,
          untrackedEnv: ["GITHUB_STEP_SUMMARY"],
          output: [],
        },
      },
      "ci-test": {
        command: "pnpm test",
        cache: {
          input: [...new Set([...consoleInputs, ...workersInputs])],
          env: workersEnv,
          untrackedEnv: ["GITHUB_STEP_SUMMARY"],
          output: [],
        },
      },
    },
  },
};
