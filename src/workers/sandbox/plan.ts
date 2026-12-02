/**
 * How each repository a piece of sandbox work is given is read: decided once, as the work is handed over (see the
 * sandbox worker's start), kept with the task, and the one thing its credentials are chosen by. Merged, when work goes
 * on from earlier work, only ever towards stricter.
 *
 * person: with the asker's own authorisation, lent for that repository (see github-lend.ts).
 * tenant: with a credential of the tenant's, under one right: the repository's own conversation ("repo"), or one
 *   link of a chat's ("link:<version>"). Only for work on that one repository.
 * anyone: as anyone would read it, with nothing.
 * publish, on a repository, decided for each by itself (see docs/design/draft-prs.zh-CN.md): that it may be published to
 *   (pushed to, each push approved by the asker; and, where read with their own authorisation, a draft pull request
 *   opened and kept up there in their name). On one read with the asker's authorisation, only one they asked to have
 *   changed, pushed with their own token; on the one repository of work under a tenant's right, pushed with the tenant's.
 *   (Kept before this was decided for each: `push` on the plan, for that one repository of the tenant's.)
 */
import { repositoryNamed } from "../../connectors/github-app";
import { lentRepos, readChatLend, readLend } from "../../connectors/github-lend";

export type Source = { by: "person"; publish?: true } | { by: "tenant"; right: string; publish?: true } | { by: "anyone" };
export interface Plan {
  repos: Record<string, Source>;
}

/** As strict as it has to be: a tenant's right (and so publishing under it) only for work on one repository alone. */
export function strict(plan: Plan): Plan {
  const names = Object.keys(plan.repos);
  const alone = names.length === 1;
  return { repos: Object.fromEntries(Object.entries(plan.repos).map(([repo, source]) => [repo, source.by === "tenant" && !alone ? ({ by: "anyone" } as const) : source])) };
}

/**
 * The plan of work handed over anew: its repositories (the first first), those lent the asker's (and of those, the ones
 * they asked to have changed: published to), and the tenant's right for one alone.
 */
export function planFor(repositories: string[], lent: string[], right?: string, publish: string[] = []): Plan {
  // (Each by its address, or already as owner/name.)
  const changed = publish.map((each) => repositoryNamed(each) || (/^[\w.-]+\/[\w.-]+$/.test(each) ? each.toLowerCase() : ""));
  const repos = Object.fromEntries(repositories.map((each) => repositoryNamed(each)).filter(Boolean).map((repo) => [repo, lent.includes(repo) ? { by: "person" as const, ...(changed.includes(repo) ? { publish: true as const } : {}) } : right ? { by: "tenant" as const, right, publish: true as const } : { by: "anyone" as const }]));
  return strict({ repos });
}

/** Whether a repository of the plan may be pushed to: the one of work under a tenant's right, or one read with the asker's they asked to have changed. */
export function publishes(plan: Plan, repo: string): "tenant" | "person" | undefined {
  const source = plan.repos[repo];
  return source && source.by !== "anyone" && source.publish ? source.by : undefined;
}

/**
 * Work going on anew from earlier work (with nothing of what was left: read with the asker's own authorisation), as
 * prepared now, and never published to more than the earlier work could be: of each repository the earlier was on, it
 * may be pushed to only if the earlier's could. Those newly asked for are as prepared.
 */
export function narrow(later: Plan, earlier: Plan): Plan {
  const repos = Object.fromEntries(Object.entries(later.repos).map(([repo, source]) => [repo, source.by !== "anyone" && source.publish && repo in earlier.repos && publishes(earlier, repo) === undefined ? unpublished(source) : source]));
  return strict({ repos });
}

/** The same source, not published to. */
export function unpublished(source: Source): Source {
  if (source.by === "anyone") return source;
  const { publish: _publish, ...rest } = source;
  return rest as Source;
}

/** Work going on from earlier work: every repository it had, as it had it, and those newly asked for, as prepared; never less strict. */
export function merge(earlier: Plan, later: Plan): Plan {
  // (Each the earlier had, published to as the earlier had it: once there is more than one repository, strict takes a tenant's right away.)
  return strict({ repos: { ...later.repos, ...earlier.repos } });
}

/**
 * A plan as it was kept; for what was kept before there were plans, every repository read as anyone would, and nothing
 * pushed. One kept before publishing was decided for each repository: the tenant's one published to where it said `push`.
 */
export function readPlan(value: unknown, repositories: (string | undefined)[]): Plan {
  const plan = value as (Partial<Plan> & { push?: unknown }) | null;
  const valid = (source: unknown) => {
    const each = source as Partial<Source & { right: unknown; publish: unknown }> | null;
    const published = each?.publish === undefined || each.publish === true;
    return (each?.by === "person" && published) || each?.by === "anyone" || (each?.by === "tenant" && published && typeof each.right === "string" && /^(repo|link:[\w-]+)$/.test(each.right));
  };
  if (plan && typeof plan === "object" && plan.repos && typeof plan.repos === "object" && Object.values(plan.repos).every(valid)) {
    const legacy = "push" in plan;
    const repos = Object.fromEntries(Object.entries(plan.repos as Record<string, Source>).map(([repo, source]) => [repo, source.by === "tenant" && legacy ? (plan.push === true ? { ...source, publish: true as const } : unpublished(source)) : source]));
    return strict({ repos });
  }
  return planFor(repositories.filter((each): each is string => typeof each === "string"), []);
}

/**
 * The plan of work handed over anew, by what it was handed over with: the asker's authorisation for what it was lent for;
 * the one link of a chat's it was handed over under; the repository's own conversation for that one repository; and
 * otherwise as anyone would.
 */
export function handedOver(work: { repositories: string[]; lend?: unknown; brain: string; publish?: string[] }): Plan {
  const person = readLend(work.lend);
  const chat = readChatLend(work.lend);
  const [, kind, ...rest] = work.brain.split(":");
  const own = kind === "repo" && work.repositories.length === 1 && repositoryNamed(work.repositories[0]) === rest.join(":").toLowerCase();
  return planFor(work.repositories, person ? lentRepos(person).map((each) => each.repo) : [], chat ? chat.under : own ? "repo" : undefined, work.publish ?? []);
}
