import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const script = fileURLToPath(new URL("../container/prepare-review.sh", import.meta.url));
test("the sandbox prepares only the pinned three-dot diff and refuses a moved pull ref", (t) => {
  const root = mkdtempSync(join(tmpdir(), "aoa-review-checkout-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  mkdirSync(repo);
  function git(...args) {
    const r = spawnSync("git", ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: repo, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  }
  function commit(name, text) {
    writeFileSync(join(repo, name), text);
    git("add", name);
    git("commit", "-qm", "fixture change");
    return git("rev-parse", "HEAD");
  }
  git("init", "-q", "-b", "base");
  commit("confidential-context", "unrelated material that is outside the patch");
  git("switch", "-qc", "feature");
  const head = commit("change", "hello from the head\n");
  git("update-ref", "refs/pull/7/head", head);
  git("switch", "-q", "base");
  const base = commit("base-only", "unrelated changes on the base");
  function run(name, expected) {
    const cwd = join(root, name);
    mkdirSync(join(cwd, "scratch"), { recursive: true });
    const result = spawnSync("sh", [script, pathToFileURL(repo).href, base, expected, "7"], { cwd });
    assert.deepEqual(readdirSync(cwd), ["scratch"]);
    return { result, cwd };
  }
  const { result, cwd } = run("valid", head);
  assert.equal(result.status, 0, result.stderr.toString());
  const patch = readFileSync(join(cwd, "scratch", "review.patch"), "utf8");
  assert.ok(patch.includes("+hello from the head"));
  assert.ok(!patch.includes("confidential-context") && !patch.includes("base-only"));
  git("update-ref", "refs/pull/7/head", base);
  assert.notEqual(run("stale", head).result.status, 0);
});
