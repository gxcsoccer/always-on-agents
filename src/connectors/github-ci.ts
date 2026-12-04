import { readCiObjectId } from "../git-object-id";
import { ciPullHead } from "./github-ci-events";
import type { Get } from "./github-reviewers";

type JsonObject = Record<string, unknown>;
const isRecord = (value: unknown): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);
const failedConclusions = new Set(["failure", "timed_out", "action_required", "startup_failure"]);
const MAX_DETAIL_TARGETS = 8;
const gone = (status: number) => status === 404 || status === 410;

type GithubResponse = Exclude<Awaited<ReturnType<Get>>, "unreachable">;
function rateLimited(response: GithubResponse) {
  return response.status === 429 || (response.status === 403 && isRecord(response.body) && /rate limit/i.test(String(response.body.message)));
}

function temporary(response: GithubResponse) {
  if (rateLimited(response)) return true;
  return response.status !== 200 && response.status !== 403 && !gone(response.status);
}

// A missed Actions detail can coexist with a verified check conclusion. Unexpected responses
// (including a rejected credential) still end the read.
function unavailableDetails(answer: Awaited<ReturnType<Get>>) {
  if (answer === "unreachable" || rateLimited(answer) || answer.status === 408 || answer.status >= 500) {
    return { steps_unavailable: true, steps_retryable: true };
  }
  return temporary(answer) ? "unreachable" as const : { steps_unavailable: true };
}

// Treat the check author's link as data. Only numeric IDs from a GitHub Actions link for this
// exact repository can be used to construct API requests with the reader's credential.
export function actionsIds(details: unknown, repo: string) {
  if (typeof details !== "string") return;
  const match = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/actions\/runs\/([1-9]\d*)(?:\/attempts\/([1-9]\d*))?(?:\/job\/([1-9]\d*))?\/?(?:[?#].*)?$/i.exec(details);
  if (!match || match[1].toLowerCase() !== repo.toLowerCase()) return;
  const [, , run, attempt, job] = match;
  const runPath = "/actions/runs/" + run + (attempt ? "/attempts/" + attempt : "");
  return { run, attempt, job, runPath };
}

const partialPage = (body: JsonObject, count: number, link?: string | null) =>
  !Number.isSafeInteger(body.total_count) || body.total_count !== count || Boolean(link?.includes('rel="next"'));

type StepDetails = {
  failed_jobs?: { name: string; failed_steps: string[] }[];
  steps_unavailable?: boolean;
  steps_retryable?: boolean;
};

async function failedJobs(get: Get, root: string, sha: string, ids: NonNullable<ReturnType<typeof actionsIds>>): Promise<StepDetails | "unreachable"> {
  const unknown = { steps_unavailable: true };
  const run = await get(root + ids.runPath);
  if (run === "unreachable" || run.status !== 200) return unavailableDetails(run);
  if (!isRecord(run.body) || readCiObjectId(run.body.head_sha) !== sha || String(run.body.id) !== ids.run) return unknown;
  if (ids.attempt && String(run.body.run_attempt) !== ids.attempt) return unknown;
  const listQuery = ids.attempt ? "?per_page=100" : "?filter=latest&per_page=100";
  const jobs = await get(root + (ids.job ? "/actions/jobs/" + ids.job : ids.runPath + "/jobs" + listQuery));
  if (jobs === "unreachable" || jobs.status !== 200) return unavailableDetails(jobs);
  if (!isRecord(jobs.body)) return unknown;
  const list: unknown = ids.job ? [jobs.body] : jobs.body.jobs;
  if (!Array.isArray(list)) return unknown;
  const failed: { name: string; failed_steps: string[] }[] = [];
  let partial = !ids.job && partialPage(jobs.body, list.length, jobs.link);
  for (const job of list) {
    if (!isRecord(job) || String(job.run_id) !== ids.run || (ids.job && String(job.id) !== ids.job)
      || (ids.attempt && String(job.run_attempt) !== ids.attempt) || (job.head_sha !== undefined && readCiObjectId(job.head_sha) !== sha)) {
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
  if (gone(pull.status)) return { error: "there is no pull request of that number there" };
  if (temporary(pull)) return "unreachable";
  if (pull.status !== 200 || !isRecord(pull.body) || pull.body.number !== number || !isRecord(pull.body.head)) return { error: "the pull request could not be read" };
  const sha = ciPullHead(pull.body.head.sha, isRecord(pull.body.base) ? pull.body.base.sha : undefined);
  if (!sha) return { error: "the PR head commit is unknown" };
  const page = await get(root + "/commits/" + sha + "/check-runs?filter=latest&per_page=100");
  if (page === "unreachable" || temporary(page)) return "unreachable";
  if (page.status !== 200 || !isRecord(page.body) || !Array.isArray(page.body.check_runs)) return { repo, number, head_sha: sha, error: "the check runs for this commit could not be read" };
  const checks = [];
  // One snapshot per Actions endpoint in this read, including the job list shared by run-only links.
  // The PR head reads deliberately bypass this cache.
  const actionReads = new Map<string, ReturnType<Get>>();
  const cachedActions: Get = (path) => {
    let answer = actionReads.get(path);
    if (!answer) {
      answer = getActions(path);
      actionReads.set(path, answer);
    }
    return answer;
  };
  // Repeated links keep the original check's evidence available even after the read budget is full.
  const repeatedDetails = new Map<string, JsonObject>();
  let skipped = 0;
  const detailsFor = async (url: unknown, checkIndex: number) => {
    const ids = actionsIds(url, repo);
    if (!ids) return { steps_unavailable: true };
    const key = ids.runPath + (ids.job ? "/job/" + ids.job : "");
    const repeated = repeatedDetails.get(key);
    if (repeated) return repeated;
    if (repeatedDetails.size >= MAX_DETAIL_TARGETS) {
      skipped++;
      return { steps_unavailable: true };
    }
    const jobs = await failedJobs(cachedActions, root, sha, ids);
    if (jobs === "unreachable") return jobs;
    const { failed_jobs, ...availability } = jobs;
    repeatedDetails.set(key, failed_jobs ? { ...availability, step_details_ref: "/checks/" + checkIndex } : availability);
    return jobs;
  };
  let partial = partialPage(page.body, page.body.check_runs.length, page.link);
  for (const check of page.body.check_runs) {
    if (!isRecord(check) || readCiObjectId(check.head_sha) !== sha || typeof check.name !== "string" || typeof check.status !== "string" || !(check.conclusion === null || typeof check.conclusion === "string")) {
      partial = true;
      continue;
    }
    const summary = { name: check.name, status: check.status, conclusion: check.conclusion };
    if (failedConclusions.has(String(check.conclusion))) {
      const jobs = await detailsFor(check.details_url, checks.length);
      if (jobs === "unreachable") return jobs;
      checks.push({ ...summary, ...jobs });
    } else checks.push(summary);
  }
  // A push can land while the individual checks and jobs are being read.
  const current = await get(root + "/pulls/" + number);
  if (current === "unreachable" || temporary(current)) return "unreachable";
  if (current.status !== 200 || !isRecord(current.body) || current.body.number !== number || !isRecord(current.body.head) || ciPullHead(current.body.head.sha, isRecord(current.body.base) ? current.body.base.sha : undefined) !== sha) {
    return { error: "the PR head changed or could not be confirmed; read its CI again before reporting" };
  }
  return {
    repo, number, head_sha: sha, checks, complete_check_list: !partial,
    ...(skipped > 0 ? { step_details_note: `Step details are limited to the first ${MAX_DETAIL_TARGETS} distinct Actions targets. Additional checks skipped: ${skipped}.` } : {}),
  };
}
