// Bundles eval/cases.ts with what it imports from src/ and runs it under Node.
// Usage: node eval/run.mjs [times each case is run, default 2]     ONLY=<case id> to run one.
//        node eval/run.mjs calibrate                               to check the judge against a person's readings.
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
// The bundler the test runner already brings (vitest → vite → esbuild); nothing is added for this.
const from = (name, base) => dirname(createRequire(join(base, "package.json")).resolve(`${name}/package.json`));
const esbuild = require(from("esbuild", from("vite", from("vitest", join(here, "..")))));
// (What is run: the cases, or the check of the judge. The word that says which is not for the cases to read.)
const at = process.argv.indexOf("calibrate", 2);
const calibrate = at !== -1;
if (calibrate) process.argv.splice(at, 1);
const isOntology = process.argv[2] === "workflow-ontology";
const offlineOntology = isOntology && (process.argv.includes("--offline") || process.env.OFFLINE === "1");
// (Checking a judge that is turned off, or offline deterministic ontology eval, asks nothing of anyone.)
if (!process.env.OPENAI_API_KEY && !(calibrate && process.env.JUDGE === "off") && !offlineOntology) {
  console.error("OPENAI_API_KEY is not set (it is read from the environment; see eval/README.md)");
  process.exit(2);
}
const entry = calibrate
  ? "calibrate"
  : process.argv[2] === "workflow-replies"
    ? "workflow-replies"
    : isOntology
      ? "workflow-ontology/index"
      : "cases";
const cacheName = entry.replace(/\//g, "-");
const out = join(here, "..", "node_modules", ".cache", "eval", `${cacheName}.mjs`);
mkdirSync(dirname(out), { recursive: true });
await esbuild.build({
  entryPoints: [join(here, `${entry}.ts`)],
  outfile: out,
  bundle: true,
  platform: "node",
  external: ["yaml"],
  format: "esm",
  alias: { "cloudflare:workers": join(here, "stub.js") },
  loader: { ".md": "text" },
  logLevel: "warning",
});
await import(pathToFileURL(out).href);
