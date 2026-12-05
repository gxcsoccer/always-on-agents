// Only the optional Vite Task runner reads this config. Vitest uses vitest.config.ts.
export default {
  run: {
    tasks: {
      "ci-test": {
        command: "pnpm test",
        cache: {
          input: [
            "apps/console/src/**", "apps/console/test/**", "apps/console/vitest.config.ts", "apps/console/tsconfig.json", "apps/console/package.json",
            "src/**", "test/**", "container/**", "design/**", "brand/**", "eval/**", "e2e/**",
            ".github/ci/**", ".github/workflows/ci.yml", "Dockerfile", "package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml",
            "tsconfig*.json", "vite.config.*", "vitest.config.*", "wrangler*.json*",
          ],
          env: ["CI", "CONNECTOR_DECLARATIONS", "TEAM_WORKFLOWS", "LANG", "TZ", "NODE_OPTIONS"],
          untrackedEnv: ["GITHUB_STEP_SUMMARY"],
          output: [],
        },
      },
    },
  },
};
