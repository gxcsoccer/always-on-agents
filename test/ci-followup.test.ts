import { parseCiRules } from "../src/connectors/github-ci-config";
import { describe, expect, it } from "vitest";
import { readCiEvidence, ciVerdict, QUIET_MS, originalOnNewHead } from "../src/connectors/github-ci-evidence";
import type { Get } from "../src/connectors/github-reviewers";

const head = "1".repeat(40);
const repo = "acme/project";
const file = ".github/workflows/build.yml";
const run = (id: number, run_attempt: number, conclusion: string | null) => ({
  id,
  path: file,
  head_sha: head,
  run_attempt,
  status: conclusion ? "completed" : "queued",
  conclusion,
  repository: { id: 17 },
  check_suite_id: 98,
});
const check = (id: number, job: number, result: string) => ({
  id,
  head_sha: head,
  name: "test",
  status: "completed",
  conclusion: result,
  check_suite: { id: 98 },
  app: { id: 1, slug: "github-actions" },
  details_url: "https://github.com/" + repo + "/actions/runs/11/job/" + job,
});

function fixture(runs: ReturnType<typeof run>[], checks: ReturnType<typeof check>[] = [], partial = false): Get {
  return async (path) => {
    if (path.includes("/commits/") && path.includes("check-runs"))
      return { status: 200, body: { check_runs: checks, total_count: checks.length } };
    if (path.includes("/statuses")) return { status: 200, body: [] };
    if (path.includes("/actions/runs?"))
      return { status: 200, body: { workflow_runs: runs, total_count: runs.length }, link: partial ? '<next>; rel="next"' : null };
    if (path.includes("/attempts/2/jobs"))
      return { status: 200, body: { jobs: [{ id: 222, run_id: 11, run_attempt: 2, head_sha: head }], total_count: 1 } };
    throw new Error(path);
  };
}
describe("CI readback", () => {
  it("discards an old job only within a rerun and retains independent runs of one workflow", async () => {
    const old = await readCiEvidence(fixture([run(11, 1, "failure")], [check(14, 111, "failure")]), repo, 17, head);
    const first = ciVerdict(old, [], [], [], 0, QUIET_MS);
    const current = await readCiEvidence(
      fixture([run(11, 2, "success")], [check(14, 111, "failure"), check(16, 222, "success")]),
      repo,
      17,
      head,
    );
    const verdict = (e: typeof current) => ciVerdict(e, first.failed, ["test"], [], 0, QUIET_MS);
    expect(verdict(current).recovered).toBe(true);
    const bothAttempts = await readCiEvidence(
      fixture([run(11, 2, "success"), run(11, 1, "failure")], [check(16, 222, "success")]),
      repo,
      17,
      head,
    );
    expect(verdict(bothAttempts).recovered).toBe(true);
    const conflicting = await readCiEvidence(
      fixture([run(11, 2, "success"), run(11, 2, "failure")], [check(16, 222, "success")]),
      repo,
      17,
      head,
    );
    expect(verdict(conflicting).recovered).toBe(false);
    const other = await readCiEvidence(
      fixture([run(11, 2, "success"), run(13, 1, "failure")], [check(16, 222, "success")]),
      repo,
      17,
      head,
    );
    expect(verdict(other)).toMatchObject({ failed: [JSON.stringify(["workflow", file, 13])], recovered: false });
    const pending = await readCiEvidence(fixture([run(11, 2, "success"), run(13, 1, null)], [check(16, 222, "success")]), repo, 17, head);
    expect(verdict(pending).recovered).toBe(false);
    const next = await readCiEvidence(fixture([run(88, 1, "success")]), repo, 17, head);
    expect(ciVerdict(next, originalOnNewHead([JSON.stringify(["workflow", file, 11])]), [], [], 0, QUIET_MS).recovered).toBe(true);
  });
  it("requires a quiet, complete, unambiguous set with every expected and original check actually passing", async () => {
    const current = await readCiEvidence(fixture([run(11, 1, "success")], [check(14, 111, "success")]), repo, 17, head);
    const key = JSON.stringify(["job", file, "test"]);
    const yes = (e: typeof current, wait: string[] = [], ignore: string[] = [], now = QUIET_MS) =>
      ciVerdict(e, [key], wait, ignore, 0, now).recovered;
    expect(yes(current)).toBe(true);
    expect(yes(current, ["absent"])).toBe(false);
    expect(yes(current, [], ["test"])).toBe(false);
    expect(yes(current, [], [], QUIET_MS - 1)).toBe(false);
    expect(yes({ ...current, complete: false })).toBe(false);
    expect(yes({ ...current, checks: current.checks.map((c) => ({ ...c, state: "skipped" })) })).toBe(false);
    expect(yes({ ...current, checks: [] })).toBe(false);
    expect((await readCiEvidence(fixture([run(11, 1, "success")], [], true), repo, 17, head)).complete).toBe(false);
  });
  it("reads only known YAML fields, rejects conflicts and caps the configured number of rounds", () => {
    expect(parseCiRules("---\nauto: false\nwait_for: [unit]\nignore: [flaky]\nmax_rounds: 50\n---\nRun make verify.", "a")).toMatchObject({
      auto: false,
      wait_for: ["unit"],
      ignore: ["flaky"],
      max_rounds: 5,
      instructions: "Run make verify.",
    });
    for (const yaml of ["wait_for: lint", "wait_for: [lint]\nignore: [lint]", "grant: all", "auto: false\nauto: true"])
      expect(parseCiRules("---\n" + yaml + "\n---\n", "b").invalid).toBe("b");
  });
});
