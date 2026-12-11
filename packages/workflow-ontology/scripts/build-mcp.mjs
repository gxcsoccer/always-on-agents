#!/usr/bin/env node
/**
 * Bundles `packages/workflow-ontology/src/mcp-cli.ts` into the zero-dependency executable
 * `packages/workflow-ontology/bin/mcp-server.mjs` using esbuild (shipped via vite/vitest).
 *
 * Pass `--check` to verify the committed binary matches current TypeScript source.
 */

import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(here, "..");
const repoRoot = resolve(pkgRoot, "..", "..");
const entry = resolve(pkgRoot, "src", "mcp-cli.ts");
const outFile = resolve(pkgRoot, "bin", "mcp-server.mjs");
const checkOnly = process.argv.includes("--check");

const require = createRequire(import.meta.url);
const from = (name, base) => dirname(createRequire(resolve(base, "package.json")).resolve(`${name}/package.json`));
let esbuild;
try {
  esbuild = createRequire(resolve(repoRoot, "package.json"))("esbuild");
} catch {
  esbuild = require(from("esbuild", from("vite", from("vitest", repoRoot))));
}

const built = await esbuild.build({
  entryPoints: [entry],
  bundle: true,
  write: false,
  platform: "node",
  format: "esm",
  target: "node22",
  banner: {
    js: "#!/usr/bin/env node\n// Generated from packages/workflow-ontology/src/mcp-cli.ts — run `node packages/workflow-ontology/scripts/build-mcp.mjs` to update.",
  },
  legalComments: "none",
});

const content = built.outputFiles[0].text;

if (checkOnly) {
  let existing = "";
  try {
    existing = readFileSync(outFile, "utf8");
  } catch {
    console.error(`Missing generated MCP server bundle: ${outFile}`);
    process.exit(1);
  }
  if (existing !== content) {
    console.error(
      `Out-of-date MCP server bundle: ${outFile}\nRun: node packages/workflow-ontology/scripts/build-mcp.mjs`,
    );
    process.exit(1);
  }
  console.log("workflow-ontology MCP bundle is up to date.");
  process.exit(0);
}

mkdirSync(dirname(outFile), { recursive: true });
writeFileSync(outFile, content, "utf8");
chmodSync(outFile, 0o755);
console.log(`Built ${outFile} (${content.length} bytes)`);
