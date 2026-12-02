import { describe, expect, it } from "vitest";
import { ciFacts } from "../src/connectors/github-ci";
import type { Get } from "../src/connectors/github-reviewers";

const repo = "acme/tool";
const root = "/repos/" + repo;
const sha = "a".repeat(40);
const other = "b".repeat(40);
const run = "https://github.com/acme/tool/actions/runs/7";
const job = { name: "integration", id: 8, run_id: 7, conclusion: "failure", steps: [{ name: "checkout", conclusion: "success" }, { name: "contract", conclusion: "failure" }] };

function fixture({ url = run, checkHead = sha, runHead = sha, nextHead = sha, total = 1, denied = false } = {}) {
  const calls: string[] = [];
  let pullReads = 0;
  const get: Get = async (path) => {
    calls.push(path);
    if (path === root + "/pulls/3") return { status: 200, body: { number: 3, head: { sha: pullReads++ ? nextHead : sha } } };
    if (path === root + "/commits/" + sha + "/check-runs?filter=latest&per_page=100") return {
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
  it.each([run, run + "/job/8"])("reads failed steps using the Actions link %s", async (url) => {
    const { get, calls } = fixture({ url });
    expect(await ciFacts(get, repo, 3)).toMatchObject({
      head_sha: sha, complete_check_list: true,
      checks: [{ name: "verify", failed_jobs: [{ name: "integration", failed_steps: ["contract"] }] }],
    });
    expect(calls.filter((p) => p.includes("/jobs"))).toHaveLength(1);
  });

  it.each(["https://other.test/acme/tool/actions/runs/7", "https://github.com/acme/other/actions/runs/7", run + "/../../other"])("does not follow check-provided URLs outside the supported route", async (url) => {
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

  it("discards evidence when the PR moves during the read", async () => {
    const { get } = fixture({ nextHead: other });
    expect(await ciFacts(get, repo, 3)).toEqual({ error: expect.stringContaining("head changed") });
  });
});
