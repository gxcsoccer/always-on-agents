import type { Get } from "./github-reviewers";

type JsonObject = Record<string, unknown>;
const isRecord = (value: unknown): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);
const failedConclusions = new Set(["failure", "timed_out", "action_required", "startup_failure"]);
const MAX_DETAILED_CHECKS = 8;

// Treat the check author's link as data. Only numeric IDs from a GitHub Actions link for this
// exact repository can be used to construct API requests with the reader's credential.
function actionsIds(details: unknown, repo: string) {
  if (typeof details !== "string") return;
  const match = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/actions\/runs\/([1-9]\d*)(?:\/job\/([1-9]\d*))?\/?(?:[?#].*)?$/i.exec(details);
  if (match && match[1].toLowerCase() === repo.toLowerCase()) return { run: match[2], job: match[3] };
}

const partialPage = (body: JsonObject, count: number, link?: string | null) =>
  !Number.isSafeInteger(body.total_count) || body.total_count !== count || Boolean(link?.includes('rel="next"'));

async function failedJobs(get: Get, root: string, sha: string, ids: { run: string; job?: string }) {
  const unknown = { steps_unavailable: true };
  const run = await get(root + "/actions/runs/" + ids.run);
  if (run === "unreachable" || run.status !== 200 || !isRecord(run.body) || run.body.head_sha !== sha || String(run.body.id) !== ids.run) return unknown;
  const jobs = await get(ids.job ? root + "/actions/jobs/" + ids.job : root + "/actions/runs/" + ids.run + "/jobs?filter=latest&per_page=100");
  if (jobs === "unreachable" || jobs.status !== 200 || !isRecord(jobs.body)) return unknown;
  const list: unknown = ids.job ? [jobs.body] : jobs.body.jobs;
  if (!Array.isArray(list)) return unknown;
  const failed: { name: string; failed_steps: string[] }[] = [];
  let partial = !ids.job && partialPage(jobs.body, list.length, jobs.link);
  for (const job of list) {
    if (!isRecord(job) || String(job.run_id) !== ids.run || (ids.job && String(job.id) !== ids.job) || (job.head_sha !== undefined && job.head_sha !== sha)) {
      partial = true;
      continue;
    }
    if (!failedConclusions.has(String(job.conclusion))) continue;
    if (typeof job.name !== "string" || !Array.isArray(job.steps)) {
      partial = true;
      continue;
    }
    const failedSteps: string[] = [];
    for (const step of job.steps) {
      if (!isRecord(step) || typeof step.name !== "string") partial = true;
      else if (failedConclusions.has(String(step.conclusion))) failedSteps.push(step.name);
    }
    if (failedSteps.length === 0) partial = true;
    failed.push({ name: job.name, failed_steps: failedSteps });
  }
  return { failed_jobs: failed, ...(partial || !failed.length ? unknown : {}) };
}

/** Latest check runs attached to the PR head. Never follow a URL supplied by a check or read raw logs. */
export async function ciFacts(get: Get, repo: string, number: number, getActions: Get = get): Promise<Record<string, unknown> | "unreachable"> {
  if (!Number.isSafeInteger(number) || number < 1 || !/^[\w.-]+\/[\w.-]+$/.test(repo) || repo.split("/").some((part) => part === "." || part === "..")) return { error: "invalid repository or PR" };
  const root = "/repos/" + repo;
  const pull = await get(root + "/pulls/" + number);
  if (pull === "unreachable") return pull;
  if (pull.status !== 200 || !isRecord(pull.body) || pull.body.number !== number || !isRecord(pull.body.head)) return { error: "the pull request could not be read" };
  const sha = pull.body.head.sha;
  if (typeof sha !== "string" || !/^[0-9a-f]{40}$/i.test(sha)) return { error: "the PR head commit is unknown" };
  const page = await get(root + "/commits/" + sha + "/check-runs?filter=latest&per_page=100");
  if (page === "unreachable") return page;
  if (page.status !== 200 || !isRecord(page.body) || !Array.isArray(page.body.check_runs)) return { repo, number, head_sha: sha, error: "the check runs for this commit could not be read" };
  const checks = [];
  let details = 0;
  let partial = partialPage(page.body, page.body.check_runs.length, page.link);
  for (const check of page.body.check_runs) {
    if (!isRecord(check) || check.head_sha !== sha || typeof check.name !== "string" || typeof check.status !== "string" || !(check.conclusion === null || typeof check.conclusion === "string")) {
      partial = true;
      continue;
    }
    const summary = { name: check.name, status: check.status, conclusion: check.conclusion };
    if (failedConclusions.has(String(check.conclusion))) {
      const ids = actionsIds(check.details_url, repo);
      const jobs = ids && details++ < MAX_DETAILED_CHECKS ? await failedJobs(getActions, root, sha, ids) : { steps_unavailable: true };
      checks.push({ ...summary, ...jobs });
    } else checks.push(summary);
  }
  // A push can land while the individual checks and jobs are being read.
  const current = await get(root + "/pulls/" + number);
  if (current === "unreachable") return current;
  if (current.status !== 200 || !isRecord(current.body) || current.body.number !== number || !isRecord(current.body.head) || current.body.head.sha !== sha) {
    return { error: "the PR head changed or could not be confirmed; read its CI again before reporting" };
  }
  return { repo, number, head_sha: sha, checks, complete_check_list: !partial };
}
