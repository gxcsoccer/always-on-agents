// Runs in the Vitest coordinator, outside the Workers that execute the tests.
import { appendFileSync, writeSync } from "node:fs";

const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
const firstLine = (value) => String(value ?? "").split(/\r?\n/, 1)[0].slice(0, 400);

const mode = process.env.CONNECTOR_DECLARATIONS;
const declarations = mode ? "CONNECTOR_DECLARATIONS=" + quote(mode) + " " : "";
const workflows = process.env.TEAM_WORKFLOWS ? "TEAM_WORKFLOWS=" + quote(process.env.TEAM_WORKFLOWS) + " " : "";
const outcomes = process.env.RUN_OUTCOMES ? "RUN_OUTCOMES=" + quote(process.env.RUN_OUTCOMES) + " " : "";
const prefix = declarations + workflows + outcomes;
const reproduceFile = file => prefix + "pnpm exec vitest run " + quote(file.relativeModuleId);

export default class TestSummary {
  // An alarm RPC has wedged workerd together with its test timeout. Keep this clock in Node.
  onTestModuleStart(file) {
    if (file.relativeModuleId !== "test/github-frozen-review.test.ts") return;
    this.reviewDeadline = setTimeout(() => {
      writeSync(2, `Workers did not finish ${file.relativeModuleId} within 90s. Re-run: ${reproduceFile(file)}\n`);
      process.exit(1);
    }, 90_000).unref();
  }

  onTestModuleEnd(file) {
    if (file.relativeModuleId === "test/github-frozen-review.test.ts") clearTimeout(this.reviewDeadline);
  }

  onTestRunEnd(modules, unhandledErrors) {
    const summary = process.env.GITHUB_STEP_SUMMARY;
    if (!summary) return;

    const entries = [];
    let failures = 0;
    const add = (name, error, command) => {
      failures++;
      if (entries.length < 10) entries.push([firstLine(name), firstLine(error?.message), command].filter(Boolean).join("\n"));
    };

    for (const file of modules) {
      const command = reproduceFile(file);
      for (const test of file.children.allTests("failed")) {
        const pattern = test.fullName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        add(test.fullName, test.result().errors?.[0], command + " -t " + quote("^" + pattern + "$"));
      }
      for (const suite of [file, ...file.children.allSuites()]) {
        for (const error of suite.errors()) add(suite.fullName || file.relativeModuleId, error, command);
      }
    }
    for (const error of unhandledErrors) add("Unhandled error", error, prefix + "pnpm test:workers");

    if (!failures) return;
    const blocks = entries.map((entry) => entry.split("\n").map((line) => "    " + line).join("\n"));
    appendFileSync(summary, [
      "", "### Reproduce test failures", "", ...blocks.flatMap((block) => [block, ""]),
      ...(failures > entries.length ? ["See the job log for the remaining failures.", ""] : []),
    ].join("\n"));
  }
}
