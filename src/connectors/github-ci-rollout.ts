import type { Env } from "../env";

/** Deployment rollout selects a registered tenant/repository by immutable id.
 * Use a fresh epoch for each activation; buffered deliveries cannot cross it. */
export function ciRollout(env: Env, tenant: string, repo: string, repoId: number) {
  if (!env.GITHUB_CI_FOLLOWUP || !Number.isSafeInteger(repoId) || repoId <= 0) return;
  try {
    const rows: unknown = JSON.parse(env.GITHUB_CI_FOLLOWUP);
    if (!Array.isArray(rows)) return;
    const entries = rows.filter((x) => x?.tenant === tenant && x.id === repoId && x.repo?.toLowerCase() === repo.toLowerCase());
    if (entries.length !== 1) return;
    const r = entries[0];
    if (typeof r.epoch !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(r.epoch)) return;
    if (![undefined, "on", "forbid"].includes(r.org) || ![undefined, "on", "off", "forbid"].includes(r.mode)) return;
    const expected: unknown = r.wait_for ?? [];
    if (
      !Array.isArray(expected) ||
      expected.length > 100 ||
      !expected.every((x) => typeof x === "string" && x.length > 0 && x.length <= 256)
    )
      return;
    const allowed = r.org !== "forbid" && r.mode !== "forbid";
    return {
      expected: [...new Set<string>(expected)],
      epoch: r.epoch as string,
      automatic: allowed && (r.mode ?? r.org) === "on",
      handover: allowed,
    };
  } catch {
    return;
  }
}

export function ciSites(env: Env): { tenant: string; repo: string; id: number }[] {
  try {
    const entries: unknown = JSON.parse(env.GITHUB_CI_FOLLOWUP || "[]");
    return Array.isArray(entries)
      ? entries
          .filter(
            (x) =>
              x &&
              typeof x.tenant === "string" &&
              /^[a-z0-9][a-z0-9-]{0,39}$/.test(x.tenant) &&
              typeof x.repo === "string" &&
              /^[\w.-]+\/[\w.-]+$/.test(x.repo) &&
              ciRollout(env, x.tenant, x.repo, x.id),
          )
          .map((x) => ({ tenant: x.tenant, repo: x.repo.toLowerCase(), id: x.id }))
      : [];
  } catch {
    return [];
  }
}
