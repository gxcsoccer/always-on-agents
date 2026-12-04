import { describe, expect, it } from "vitest";
import { ciFacts } from "../src/connectors/github-ci";
import type { Get } from "../src/connectors/github-reviewers";

const repo = "acme/tool";
const root = "/repos/" + repo;
const sha = "a".repeat(40);
const other = "b".repeat(40);
const run = "https://github.com/acme/tool/actions/runs/7";
const job = { name: "integration", id: 8, run_id: 7, conclusion: "failure", steps: [{ name: "checkout", conclusion: "success" }, { name: "contract", conclusion: "failure" }] };

function fixture({ url = run, head = sha, base = head, checkHead = head, runHead = head, nextHead = head, total = 1, denied = false } = {}) {
  const calls: string[] = [];
  let pullReads = 0;
  const get: Get = async (path) => {
    calls.push(path);
    if (path === root + "/pulls/3") return { status: 200, body: { number: 3, head: { sha: pullReads++ ? nextHead : head }, base: { sha: base } } };
    if (path === root + "/commits/" + head + "/check-runs?filter=latest&per_page=100") return {
      status: 200, body: { total_count: total, check_runs: [{ name: "verify", status: "completed", conclusion: "failure", head_sha: checkHead, details_url: url }] },
    };
    if (path === root + "/actions/runs/7") return { status: 200, body: { id: 7, head_sha: runHead } };
    if (denied) return { status: 403, body: {} };
    if (path === root + "/actions/jobs/8") return { status: 200, body: job };
    if (path === root + "/actions/runs/7/jobs?filter=latest&per_page=100") return { status: 200, body: { total_count: 1, jobs: [job] } };
    throw new Error("unexpected request: " + path);
  };
  return { get, calls };
}

describe("CI for the current pull request head", () => {
  it("reads checks for a full SHA-256 head and rejects a mixed-format base or a truncated reread", async () => {
    const head = "a".repeat(64);
    expect(await ciFacts(fixture({ head }).get, repo, 3)).toMatchObject({ head_sha: head, checks: [{ failed_jobs: [{ failed_steps: ["contract"] }] }] });
    const mixed = fixture({ head, base: sha });
    expect(await ciFacts(mixed.get, repo, 3)).toHaveProperty("error");
    expect(mixed.calls).toEqual([root + "/pulls/3"]);
    expect(await ciFacts(fixture({ head, nextHead: sha }).get, repo, 3)).toHaveProperty("error");
  });

  it.each([run, run + "/job/8"])("reads failed steps using the Actions link %s", async (url) => {
    const { get, calls } = fixture({ url });
    expect(await ciFacts(get, repo, 3)).toMatchObject({
      head_sha: sha, complete_check_list: true,
      checks: [{ name: "verify", failed_jobs: [{ name: "integration", failed_steps: ["contract"] }] }],
    });
    expect(calls.filter((p) => p.includes("/jobs"))).toHaveLength(1);
  });

  it.each(["", "/job/8"])("reads only the requested run attempt and its jobs (%s)", async (suffix) => {
    const { get } = fixture({ url: run + "/attempts/2" + suffix });
    const attemptPath = root + "/actions/runs/7/attempts/2";
    const jobsPath = suffix ? root + "/actions/jobs/8" : attemptPath + "/jobs?per_page=100";
    const read: Get = async (path) => {
      if (path === attemptPath) return { status: 200, body: { id: 7, head_sha: sha, run_attempt: 2 } };
      if (path === jobsPath) {
        const current = { ...job, run_attempt: 2 };
        return { status: 200, body: suffix ? current : { total_count: 1, jobs: [current] } };
      }
      throw new Error("unexpected Actions read: " + path);
    };
    const details = { failed_jobs: [{ failed_steps: ["contract"] }] };
    expect(await ciFacts(get, repo, 3, read)).toMatchObject({ checks: [details] });
  });

  it.each(["run", "job"])("drops details that belong to a different attempt (%s)", async (mismatch) => {
    const { get } = fixture({ url: run + "/attempts/2/job/8" });
    const read: Get = async (path) => {
      if (path.endsWith("/attempts/2")) return { status: 200, body: { id: 7, head_sha: sha, run_attempt: mismatch === "run" ? 1 : 2 } };
      if (mismatch === "job" && path.endsWith("/jobs/8")) return { status: 200, body: { ...job, run_attempt: 1 } };
      throw new Error("unexpected Actions read: " + path);
    };
    const result = await ciFacts(get, repo, 3, read);
    expect(result).toMatchObject({ checks: [{ conclusion: "failure", steps_unavailable: true }] });
    expect(JSON.stringify(result)).not.toContain("contract");
  });

  it.each(["https://other.test/acme/tool/actions/runs/7", "https://github.com/acme/other/actions/runs/7", run + "/../../other", run + "/attempts/0", run + "/attempts/two/job/8"])("does not follow check-provided URLs outside the supported route", async (url) => {
    const { get, calls } = fixture({ url });
    expect(await ciFacts(get, repo, 3)).toMatchObject({ checks: [{ name: "verify", steps_unavailable: true }] });
    expect(calls.some((path) => path.includes("/actions/"))).toBe(false);
  });

  it("excludes another commit's check and marks the list partial", async () => {
    const { get, calls } = fixture({ checkHead: other });
    expect(await ciFacts(get, repo, 3)).toMatchObject({ checks: [], complete_check_list: false });
    expect(calls.some((path) => path.includes("/actions/"))).toBe(false);
  });

  it("keeps the failed check when its run belongs to another commit or the job is unreadable", async () => {
    const stale = fixture({ runHead: other });
    expect(await ciFacts(stale.get, repo, 3)).toMatchObject({ checks: [{ name: "verify", steps_unavailable: true }] });
    expect(stale.calls.some((path) => path.includes("/jobs"))).toBe(false);
    const denied = fixture({ denied: true, total: 150 });
    expect(await ciFacts(denied.get, repo, 3)).toMatchObject({ complete_check_list: false, checks: [{ name: "verify", steps_unavailable: true }] });
  });

  it("uses the separate Actions reader only for job evidence and preserves the check when permission is missing", async () => {
    const { get, calls } = fixture();
    const actions: string[] = [];
    const readActions: Get = async (path) => {
      actions.push(path);
      return { status: 403, body: {} };
    };
    expect(await ciFacts(get, repo, 3, readActions)).toMatchObject({ checks: [{ name: "verify", steps_unavailable: true }] });
    expect(actions).toEqual([root + "/actions/runs/7"]);
    expect(calls.some((path) => path.includes("/actions/"))).toBe(false);
  });

  it("shares run and jobs requests across matrix checks, re-reading the current head outside the cache", async () => {
    const { get, calls } = fixture();
    const matrix: Get = async (path) => {
      if (path.endsWith("/jobs/9")) return { status: 200, body: { ...job, id: 9, head_sha: sha.toUpperCase() } };
      if (!path.includes("/check-runs")) return get(path);
      const checks = [run, run, run + "/job/8", run + "/job/9"].map((details_url, i) => ({
        head_sha: sha.toUpperCase(), status: "completed", name: "matrix-" + i, conclusion: "failure", details_url,
      }));
      return { status: 200, body: { total_count: checks.length, check_runs: checks } };
    };
    const requested: string[] = [];
    const actions: Get = (path) => { requested.push(path); return matrix(path); };
    const result = await ciFacts(matrix, repo, 3, actions);
    const details = { failed_jobs: [{ failed_steps: ["contract"] }] };
    expect(result).toMatchObject({ head_sha: sha, checks: [details, { step_details_ref: "/checks/0" }, details, details] });
    if (result === "unreachable") throw new Error("expected check summaries");
    expect((result.checks as object[])[1]).not.toHaveProperty("failed_jobs");
    expect(requested).toEqual([root + "/actions/runs/7", root + "/actions/runs/7/jobs?filter=latest&per_page=100", root + "/actions/jobs/8", root + "/actions/jobs/9"]);
    expect(calls.filter((path) => path === root + "/pulls/3")).toHaveLength(2);
  });

  it("reuses shared run details past the budget and reserves slots for distinct jobs", async () => {
    const { get } = fixture();
    const uniqueJobs = Array.from({ length: 7 }, (_, i) => run + "/job/" + (10 + i));
    const links = [run, run, ...uniqueJobs, run + "/job/99", run + "?view=summary", uniqueJobs[0]];
    const matrix: Get = async (path) => {
      if (!path.includes("/check-runs")) return get(path);
      const checks = links.map((details_url, i) => ({ head_sha: sha, name: "job-" + i, status: "completed", conclusion: "failure", details_url }));
      return { status: 200, body: { total_count: checks.length, check_runs: checks } };
    };
    const read: Get = async (path) => {
      if (path.endsWith("/jobs/99")) throw new Error("read beyond the detail budget");
      if (path.includes("/actions/jobs/")) return { status: 200, body: { ...job, id: Number(path.split("/").at(-1)) } };
      return get(path);
    };
    const result = await ciFacts(matrix, repo, 3, read);
    if (result === "unreachable") throw new Error("expected check summaries");
    const checks = result.checks as object[];
    expect(checks.filter((check) => "failed_jobs" in check)).toHaveLength(8);
    expect(checks[9]).toMatchObject({ steps_unavailable: true });
    for (const i of [1, 10, 11]) {
      expect(checks[i]).toMatchObject({ step_details_ref: i === 11 ? "/checks/2" : "/checks/0" });
      expect(checks[i]).not.toHaveProperty("steps_unavailable");
      expect(checks[i]).not.toHaveProperty("failed_jobs");
    }
    expect(result.step_details_note).toContain("Additional checks skipped: 1");
  });

  it("compares check, run and revalidated head SHAs case-insensitively", async () => {
    const { get } = fixture({ checkHead: sha.toUpperCase(), runHead: sha.toUpperCase(), nextHead: sha.toUpperCase() });
    expect(await ciFacts(get, repo, 3)).toMatchObject({ head_sha: sha, checks: [{ failed_jobs: [{ failed_steps: ["contract"] }] }] });
  });

  it.each([404, 410])("reports a missing PR for %i", async (status) => {
    expect(await ciFacts(async () => ({ status, body: {} }), repo, 3)).toEqual({ error: "there is no pull request of that number there" });
  });

  it.each([429, 503, 403])("preserves check conclusions only for transient detail failures (%i)", async (status) => {
    for (const stage of ["pull", "checks", "run", "jobs", "recheck"]) {
      const { get } = fixture();
      let first = true;
      const sometimesDown: Get = async (path) => {
        const part = path.includes("/check-runs") ? "checks" : path.includes("/jobs") ? "jobs" : path.includes("/actions/") ? "run" : first ? "pull" : "recheck";
        first = false;
        return part === stage ? { status, body: { message: "API rate limit exceeded" } } : get(path);
      };
      const result = await ciFacts(sometimesDown, repo, 3);
      if (stage === "run" || stage === "jobs") {
        expect(result, stage).toMatchObject({ head_sha: sha, complete_check_list: true, checks: [{ name: "verify", conclusion: "failure", steps_unavailable: true, steps_retryable: true }] });
      } else expect(result, stage).toBe("unreachable");
    }
  });

  it("returns the other job's evidence even if one job endpoint is unreachable", async () => {
    const { get } = fixture();
    const mixed: Get = async (path) => {
      if (path.includes("/check-runs")) {
        const checks = [9, 8].map((id) => ({ head_sha: sha, name: "check-" + id, status: "completed", conclusion: "failure", details_url: run + "/job/" + id }));
        return { status: 200, body: { total_count: 2, check_runs: checks } };
      }
      return path.endsWith("/jobs/9") ? "unreachable" : get(path);
    };
    expect(await ciFacts(mixed, repo, 3)).toMatchObject({ checks: [
      { name: "check-9", conclusion: "failure", steps_retryable: true },
      { name: "check-8", failed_jobs: [{ failed_steps: ["contract"] }] },
    ] });
  });

  it.each([8, 10])("explains the detail cap only when it skips a check (%i eligible checks)", async (count) => {
    const { get } = fixture();
    const jobsRead: number[] = [];
    const matrix: Get = async (path) => {
      if (path.includes("/check-runs")) {
        const checks = Array.from({ length: count }, (_, i) => ({ head_sha: sha, name: "ci-" + i, status: "completed", conclusion: "failure", details_url: run + "/job/" + (10 + i) }));
        return { status: 200, body: { total_count: count, check_runs: checks } };
      }
      if (path.includes("/actions/jobs/")) {
        const id = Number(path.split("/").at(-1));
        jobsRead.push(id);
        return { status: 200, body: { ...job, id } };
      }
      return get(path);
    };
    const result = await ciFacts(matrix, repo, 3);
    expect(jobsRead).toEqual([10, 11, 12, 13, 14, 15, 16, 17]);
    expect(result).toMatchObject({ complete_check_list: true });
    if (result === "unreachable") throw new Error("expected check summaries");
    expect(result.checks).toHaveLength(count);
    if (count === 8) expect(result).not.toHaveProperty("step_details_note");
    else {
      expect(result.step_details_note).toContain("Additional checks skipped: 2");
      expect((result.checks as object[]).slice(8)).toEqual([8, 9].map((i) => ({ name: "ci-" + i, status: "completed", conclusion: "failure", steps_unavailable: true })));
    }
  });

  it("discards partial evidence when the PR changes", async () => {
    const { get } = fixture({ nextHead: other });
    expect(await ciFacts(get, repo, 3, async () => "unreachable")).toMatchObject({ error: expect.stringContaining("head changed") });
  });

  it("refuses an unexpected 401 from Actions", async () => {
    const { get } = fixture();
    expect(await ciFacts(get, repo, 3, async () => ({ status: 401, body: null }))).toBe("unreachable");
  });

  it("respects a next-page Link even when the reported count fits on this page", async () => {
    const { get } = fixture();
    const paged: Get = async (path) => {
      const result = await get(path);
      if (result === "unreachable" || !(path.includes("/check-runs") || path.includes("/jobs?"))) return result;
      return { ...result, link: '<https://api.github.com/page/2>; rel="next"' };
    };
    expect(await ciFacts(paged, repo, 3)).toMatchObject({ complete_check_list: false, checks: [{ steps_unavailable: true, failed_jobs: [{ failed_steps: ["contract"] }] }] });
  });

  it("discards evidence when the PR moves during the read", async () => {
    const { get } = fixture({ nextHead: other });
    expect(await ciFacts(get, repo, 3)).toEqual({ error: expect.stringContaining("head changed") });
  });
});
