import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [cloudflareTest({ wrangler: { configPath: "./test/wrangler.jsonc" } })],
  test: {
    include: ["test/**/*.test.ts"],
    reporters: process.env.GITHUB_STEP_SUMMARY ? ["default", "./.github/ci/test-summary.mjs"] : ["default"],
  },
});
