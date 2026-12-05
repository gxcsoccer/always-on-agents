import { readCiObjectId } from "../git-object-id";
import type { Get } from "./github-reviewers";
import { actionsIds } from "./github-ci";
import { ciFailure, positiveId } from "./github-ci-events";

type Item = Record<string, any>;
type Page = { items: Item[]; whole: boolean };
export const QUIET_MS = 180_000;

/** Construct each page URL ourselves. A Link is only evidence that a further page exists. */
async function pages(get: Get, path: string, field?: string, limit = 10): Promise<Page> {
  const items: Item[] = [];
  let total: number | undefined;
  for (let page = 1; page <= limit; page++) {
    const got = await get(path + (path.includes("?") ? "&" : "?") + "per_page=100&page=" + page);
    if (got === "unreachable" || got.status !== 200) break;
    const body = got.body as Item | null;
    const rows: unknown = field ? body?.[field] : body;
    if (!Array.isArray(rows) || rows.some((x) => x === null || typeof x !== "object" || !positiveId(x.id))) break;
    if (field) {
      const n = body?.total_count;
      if (!Number.isSafeInteger(n) || n < 0 || (total !== undefined && total !== n)) break;
      total = n;
    }
    items.push(...rows);
    if (!got.link?.includes('rel="next"')) {
      const identities = items.map((x) => (field === "workflow_runs" ? JSON.stringify([x.id, x.run_attempt]) : x.id));
      return { items, whole: (total === undefined || total === items.length) && new Set(identities).size === items.length };
    }
  }
  return { items, whole: false };
}

export interface CiCheck {
  key: string;
  name: string;
  state: string;
  instance: string;
}
export interface CiEvidence {
  checks: CiCheck[];
  complete: boolean;
  statuses: Record<string, number>;
  attempts: Record<string, number>;
  failures: Set<string>;
}
const known = new Set(["success", "neutral", "skipped"]);
const checkState = (x: Item) =>
  x.status !== "completed"
    ? "pending"
    : typeof x.conclusion === "string" && (known.has(x.conclusion) || ciFailure(x.conclusion))
      ? x.conclusion
      : "unknown";
const key = (...values: (string | number)[]) => JSON.stringify(values);

export function originalOnNewHead(original: string[]): string[] {
  return [
    ...new Set(
      original.map((identity) => {
        const [source, path] = JSON.parse(identity);
        return source === "workflow" ? key("workflow", path) : identity;
      }),
    ),
  ];
}

export async function readCiEvidence(get: Get, repo: string, repoId: number, head: string): Promise<CiEvidence> {
  const base = "/repos/" + repo;
  const [checks, statuses, runs] = await Promise.all([
    pages(get, base + "/commits/" + head + "/check-runs?filter=all", "check_runs"),
    pages(get, base + "/commits/" + head + "/statuses"),
    pages(get, base + "/actions/runs?head_sha=" + head, "workflow_runs", 1),
  ]);
  const out: CiEvidence = {
    checks: [],
    complete: checks.whole && statuses.whole && runs.whole,
    statuses: Object.create(null),
    attempts: Object.create(null),
    failures: new Set(),
  };
  const latest = new Map<number, Item>();
  for (const r of runs.items) {
    if (
      readCiObjectId(r.head_sha) !== head ||
      r.repository?.id !== repoId ||
      !positiveId(r.run_attempt) ||
      typeof r.path !== "string" ||
      !r.path
    ) {
      out.complete = false;
      continue;
    }
    if ((latest.get(r.id)?.run_attempt ?? 0) < r.run_attempt) latest.set(r.id, r);
  }
  for (const r of latest.values()) {
    out.attempts[r.id] = r.run_attempt;
    if (ciFailure(checkState(r))) out.failures.add("workflow_run:" + r.id);
    out.checks.push({ key: key("workflow", r.path, r.id), name: r.path, state: checkState(r), instance: key(r.id, r.run_attempt) });
  }
  // GitHub orders statuses newest first. Keep the first record for each context, including pending.
  for (const s of statuses.items) {
    if (typeof s.context !== "string" || !s.context || !["pending", "failure", "error", "success"].includes(s.state)) {
      out.complete = false;
      continue;
    }
    if (Object.hasOwn(out.statuses, s.context)) continue;
    out.statuses[s.context] = s.id;
    if (ciFailure(s.state)) out.failures.add("status:" + s.id);
    out.checks.push({ key: key("status", s.context), name: s.context, state: s.state, instance: String(s.id) });
  }

  const jobs = new Map<number, Page>();
  for (const c of checks.items) {
    if (readCiObjectId(c.head_sha) !== head || !positiveId(c.app?.id) || typeof c.name !== "string" || !c.name) {
      out.complete = false;
      continue;
    }
    let identity = key("check", c.app.id, c.name);
    if (c.app.slug === "github-actions") {
      const ids = actionsIds(c.details_url, repo);
      const run = ids && latest.get(Number(ids.run));
      if (!ids || !run || run.check_suite_id !== c.check_suite?.id || !positiveId(run.check_suite_id)) {
        out.complete = false;
        continue;
      }
      if (ids.attempt && Number(ids.attempt) > run.run_attempt) {
        out.complete = false;
        continue;
      }
      if (ids.attempt && Number(ids.attempt) < run.run_attempt) continue;
      if (run.run_attempt > 1 && !ids.attempt) {
        if (!jobs.has(run.id))
          jobs.set(run.id, await pages(get, base + "/actions/runs/" + run.id + "/attempts/" + run.run_attempt + "/jobs", "jobs"));
        const list = jobs.get(run.id)!;
        if (
          !ids.job ||
          !list.whole ||
          list.items.some((j) => j.run_id !== run.id || j.run_attempt !== run.run_attempt || readCiObjectId(j.head_sha) !== head)
        ) {
          out.complete = false;
          continue;
        }
        if (!list.items.some((j) => j.id === Number(ids.job))) continue;
      }
      identity = key("job", run.path, c.name);
    }
    if (ciFailure(checkState(c))) {
      out.failures.add("check_run:" + c.id);
      if (positiveId(c.check_suite?.id)) out.failures.add("check_suite:" + c.check_suite.id);
    }
    out.checks.push({ key: identity, name: c.name, state: checkState(c), instance: String(c.id) });
  }
  return out;
}

export function ciVerdict(evidence: CiEvidence, original: string[], waitFor: string[], ignore: string[], quietSince: number, now: number) {
  const visible = evidence.checks.filter((c) => !ignore.includes(c.name));
  const reds = visible.filter((c) => ciFailure(c.state));
  const failed = [...new Set(reds.map((c) => c.key))].sort();
  const shape = JSON.stringify(visible.map((c) => [c.key, c.instance]).sort());
  const byKey = new Map<string, CiCheck[]>();
  for (const c of visible) byKey.set(c.key, [...(byKey.get(c.key) ?? []), c]);
  const passing = (c: CiCheck) => c.state === "success" || c.state === "neutral";
  const matches = (k: string) => {
    const [source, name, run] = JSON.parse(k);
    return source === "workflow" && run === undefined
      ? visible.filter((c) => JSON.parse(c.key)[0] === "workflow" && c.name === name)
      : (byKey.get(k) ?? []);
  };
  const proven = original.filter((k) => {
    const [source, name, check] = JSON.parse(k);
    return !ignore.includes(source === "check" || source === "job" ? check : name);
  });
  const ambiguous = [...byKey.values()].some(
    (group) => group.length > 1 && (JSON.parse(group[0].key)[0] !== "job" || new Set(group.map((c) => c.state)).size > 1),
  );
  const recovered =
    evidence.complete &&
    !ambiguous &&
    now - quietSince >= QUIET_MS &&
    !failed.length &&
    proven.length > 0 &&
    visible.every((c) => known.has(c.state)) &&
    proven.every((k) => matches(k).length > 0 && matches(k).every(passing)) &&
    waitFor.every((name) => visible.some((c) => c.name === name) && visible.filter((c) => c.name === name).every(passing));
  return { failed, shape, recovered };
}
