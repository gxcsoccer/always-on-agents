import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

const githubDispatchBinding = process.env.CONNECTOR_DECLARATIONS ?? "";

export default defineConfig({
  // Supplied only by the local Rystic scenario that runs the Feishu-to-GitHub contract.
  define: { __TEST_GITHUB_DISPATCH__: JSON.stringify(githubDispatchBinding), __RYSTIC_REVIEW__: JSON.stringify(process.env.RYSTIC_REVIEW_FIXTURE ? JSON.parse(process.env.RYSTIC_REVIEW_FIXTURE) : null) },
  plugins: [cloudflareTest({
    wrangler: { configPath: "./test/wrangler.jsonc" },
    miniflare: { bindings: { CONNECTOR_DECLARATIONS: githubDispatchBinding, TEAM_WORKFLOWS: process.env.TEAM_WORKFLOWS ?? "" } },
  })],
  test: {
    setupFiles: ["./test/setup.ts"],
    include: ["test/**/*.test.ts"],
    reporters: process.env.GITHUB_STEP_SUMMARY ? ["default", "./.github/ci/test-summary.mjs"] : ["default"],
  },
});
