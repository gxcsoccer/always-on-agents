import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const script = fileURLToPath(new URL("../container/prepare-review.sh", import.meta.url));

for (const format of ["sha1", "sha256"]) test(`review and CI check out the full frozen commit of a ${format} repository`, (t) => {
  const root = mkdtempSync(join(tmpdir(), "aoa-review-checkout-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "remote");
  mkdirSync(repo);
  const git = (...args) => execFileSync("git", ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: repo, encoding: "utf8" }).trim();
  function commit(name, text) {
    writeFileSync(join(repo, name), text);
    git("add", name);
    git("commit", "-qm", "fixture change");
    return git("rev-parse", "HEAD");
  }
  git("init", "-q", "--object-format=" + format, "-b", "base");
  const common = commit("context.mjs", "export const expected = 42;\n");
  git("switch", "-qc", "feature");
  commit("large.txt", "new review line\n".repeat(5000));
  const head = commit("check.mjs", "import assert from 'node:assert/strict'; import { expected } from './context.mjs'; assert.equal(expected, 42);\n");
  git("update-ref", "refs/pull/7/head", head);
  git("switch", "-q", "base");
  const base = commit("base-only", "later change on the base branch");
  function prepare(name, wanted) {
    const cwd = join(root, name);
    mkdirSync(cwd);
    return { result: spawnSync("sh", [script, pathToFileURL(repo).href, base, wanted, "7"], { cwd }), checkout: join(cwd, "repo") };
  }
  assert.equal(head.length, format === "sha1" ? 40 : 64);
  const clone = join(root, "ci-clone");
  git("clone", "--quiet", "--depth", "1", "--no-single-branch", "--branch", "feature", "--", pathToFileURL(repo).href, clone);
  assert.equal(git("-C", clone, "rev-parse", "--show-object-format"), format);
  assert.equal(git("-C", clone, "rev-parse", "HEAD^{commit}"), head);
  const mixed = format === "sha1" ? head.padEnd(64, "f") : head.slice(0, 40);
  assert.notEqual(prepare("mixed", mixed).result.status, 0);
  const { result, checkout } = prepare("valid", head);
  assert.equal(result.status, 0, result.stderr.toString());
  const read = (...args) => execFileSync("git", args, { cwd: checkout, encoding: "utf8" }).trim();
  assert.equal(read("rev-parse", "HEAD"), head);
  assert.equal(read("merge-base", "refs/review/base", "HEAD"), common);
  assert.equal(read("remote", "get-url", "origin"), pathToFileURL(repo).href);
  const patch = read("diff", base + "..." + head);
  assert.ok(Buffer.byteLength(patch) > 48_000);
  assert.ok(!patch.includes("base-only") && !patch.includes("diff --git a/context.mjs"));
  assert.match(readFileSync(join(checkout, "context.mjs"), "utf8"), /expected = 42/);
  execFileSync(process.execPath, ["check.mjs"], { cwd: checkout });
  git("update-ref", "refs/pull/7/head", base);
  assert.notEqual(prepare("stale", head).result.status, 0);
});
