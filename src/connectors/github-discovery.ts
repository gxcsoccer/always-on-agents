// Repository discovery returns names. Each subsequent content read or write still resolves its own repository.
import { scopeName } from "../events";
import { registry } from "../registry";
import { standsInChat } from "./feishu-docs";
import { githubFetch } from "./github-call";
import { chatReadEntry, discloseGithubRead, permitsGithubRead } from "./github-dispatch";
import { grantHolds, grantName, readAnswer, readCondition, type ReadAnswer } from "./github-grant";
import { publicRepoId } from "./github-public";
import type { ToolContext } from "./types";

type NamedDiscovery = {kind:"search"; name:string; publicOnly:boolean} |
  {kind:"owner"; collection:"users"|"orgs"; owner:string; publicOnly:boolean};
export type RepositoryDiscovery = NamedDiscovery | {kind:"installed"} | {kind:"requester"};
const shortName = /^[A-Za-z0-9_.-]{1,100}$/;
const fullName = /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_.-]{1,100}$/;
export function discoveryAsked(repo: unknown, path: unknown): RepositoryDiscovery | undefined {
  if ((repo != null && repo !== "") || typeof path !== "string") return;
  if (path === "/installation/repositories") return { kind: "installed" };
  if (path === "/user/repos") return {kind:"requester"};
  const owner=/^\/(users|orgs)\/([A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?)\/repos(\?type=public)?$/.exec(path);
  if (owner) return {kind:"owner",collection:owner[1]==="orgs" ? "orgs" : "users",owner:owner[2],publicOnly:!!owner[3]};
  const match = /^\/search\/repositories\?q=([^&#]+)$/.exec(path);
  if (!match) return;
  const query = new URLSearchParams(path.split("?")[1]).get("q")?.trim();
  const parts = query?.split(/\s+/) ?? [];
  const name = parts.shift();
  if (!name || !shortName.test(name) || name === "." || name === ".." || parts.some(word => word !== "in:name" && word !== "is:public")) return;
  return { kind: "search", name, publicOnly: parts.includes("is:public") };
}

type Candidate = { repo: string; id: number; public: boolean };
type Listing = { candidates: Candidate[]; complete: boolean; limited: boolean; pageCap?: true };
// Keep each invocation bounded, including the per-repository checks before results can be disclosed.
const perPage = 8;
export async function repositoryCandidates(ask: RepositoryDiscovery, installations: string[], get: (path: string) => Promise<ReadAnswer>): Promise<Listing> {
  const result: Listing = { candidates: [], complete: true, limited: false };
  let paths: string[];
  switch (ask.kind) {
    case "search":
      paths=["/search/repositories?" + new URLSearchParams({q:ask.name+" in:name"+(ask.publicOnly ? " is:public":"")})];
      break;
    case "installed":
      paths=installations.filter(id=>/^\d+$/.test(id)).map(id=>"/user/installations/"+id+"/repositories?");
      break;
    case "requester":
      paths=["/user/repos?"];
      break;
    case "owner":
      paths=ask.collection==="users" ? [`/users/${ask.owner}/repos?type=owner`] : [`/orgs/${ask.owner}/repos?type=${ask.publicOnly ? "public" : "all"}`];
      // The named-user endpoint only lists public repositories. Private collaborations live in the asker's own list.
      if (ask.collection==="users" && !ask.publicOnly) paths.push("/user/repos?visibility=private");
      break;
  }
  let pages = 0;
  for (const path of paths) {
    let count = 0;
    for (let page = 1; ; page++) {
      if (++pages > 3) return { ...result, complete: false, pageCap: true };
      const query = new URLSearchParams({ per_page: String(perPage), page: String(page) });
      const answer = await get(path + (path.endsWith("?") ? "" : "&") + query).catch(() => undefined);
      if (!answer) return { ...result, complete: false };
      if (answer.status === 404 && ask.kind === "installed") break;
      if (answer.status !== 200 || answer.limited) return { ...result, complete: false, limited: !!answer.limited };
      const body = answer.body as { items?: unknown[]; repositories?: unknown[]; incomplete_results?: boolean; total_count?: number } | null;
      const arrayResponse=ask.kind==="owner" || ask.kind==="requester";
      const rows = arrayResponse ? answer.body : ask.kind === "search" ? body?.items : body?.repositories;
      if (!Array.isArray(rows)) return { ...result, complete: false };
      count += rows.length;
      for (const value of rows.slice(0, perPage)) {
        const row = value as { full_name?: string; id?: number; private?: boolean };
        if (!row || typeof row.full_name !== "string" || !fullName.test(row.full_name) || typeof row.id !== "number" || !Number.isSafeInteger(row.id) || row.id <= 0) {
          result.complete = false;
          continue;
        }
        if (ask.kind === "search" && row.full_name.split("/")[1].toLowerCase() !== ask.name.toLowerCase()) continue;
        if (ask.kind==="owner" && row.full_name.split("/")[0].toLowerCase()!==ask.owner.toLowerCase()) continue;
        const isPublic = publicRepoId(row, row.full_name) === row.id;
        if ("publicOnly" in ask && ask.publicOnly && !isPublic) continue;
        result.candidates.push({ repo: row.full_name, id: row.id, public: isPublic });
      }
      if (rows.length > perPage || body?.incomplete_results) result.complete = false;
      if (!answer.pagination?.more) {
        if (!arrayResponse && (typeof body?.total_count !== "number" || body.total_count > count)) result.complete = false;
        break;
      }
    }
  }
  return result;
}

const stopped = { error: "Repository discovery needs a current request from a person in this conversation; no repositories were returned." };
export async function discoverRepositories(context: ToolContext, ask: RepositoryDiscovery) {
  const { env, scope, origin, person } = context;
  if (context.delegated || context.after || (scope.kind !== "chat" && scope.kind !== "user") || !person ||
      (scope.kind === "user" && scope.id !== person) || await context.unsteered?.() !== true) return stopped;
  const app = origin.app_id ? await registry(env).feishuApp(origin.app_id) : null;
  if (!app || app.tenant !== scope.tenant || !origin.tenant_key) return stopped;
  const membership = scope.kind === "chat" ? await standsInChat(env, app.app_id, scope.id, person, origin.tenant_key) : "yes";
  if (membership === "unknown" || membership === "gone") return stopped;
  const publicSearch = async (query: NamedDiscovery) => {
    const result = await repositoryCandidates({ ...query, publicOnly: true }, [], async path => readAnswer(await githubFetch("https://api.github.com" + path, {
      redirect: "manual", headers: { accept: "application/vnd.github+json", "user-agent": "always-on-agent" }, signal: AbortSignal.timeout(20_000),
    }, { entry: "brain", credential: "anonymous" })));
    if (await context.unsteered?.() !== true) return stopped;
    return { scope: "public", candidates: [...new Set(result.candidates.map(row => row.repo))], complete: result.complete, rate_limited: result.limited };
  };
  if ("publicOnly" in ask && (ask.publicOnly || membership === "outside")) return publicSearch(ask);
  if (membership === "outside" || !context.protectRead) return stopped;
  const name = await grantName({ tenant: scope.tenant, chat_app_id: app.app_id, tenant_key: origin.tenant_key, open_id: person });
  const grant = env.GITHUB_GRANTS.getByName(name);
  const standing = await grant.standing();
  if (standing.authorised === false) {
    if ("publicOnly" in ask) return { ...await publicSearch(ask), complete: false, note: "Only public repositories were searched. Connect GitHub to include your visible installation repositories." };
    return { error: "Connect your GitHub account to list the repositories you can read." };
  }
  if (standing.authorised !== true || await context.unsteered?.() !== true) return stopped;
  const found = await grant.discoverRepositories(ask, scope.tenant, standing.generation);
  if (!found) return { error: "Repository discovery could not finish. Try again.", complete: false };
  const entry = chatReadEntry(context);
  const candidates: string[] = [];
  let complete = found.complete;
  let publicSearchNeeded = false;
  for (const row of found.candidates) {
    const sees = await grant.sees(row.repo, row.id);
    if (sees === "later" || sees === "unreachable") { complete = false; continue; }
    if (typeof sees !== "object" || sees.account !== found.account || sees.generation !== standing.generation) {
      if ("publicOnly" in ask && row.public) publicSearchNeeded = true;
      continue;
    }
    const read = readCondition(name, row.repo, row.id, sees.account, sees.mark);
    const condition = `github|discovery|${encodeURIComponent(scopeName(scope))}|${read}`;
    const holds = await grantHolds(env, scope, condition, sees.generation).catch(() => undefined);
    if (!holds || holds.state === "not_yet") { complete = false; continue; }
    if (holds.state !== "holds" || !await permitsGithubRead(env, "github_api", entry, String(row.id), {
      kind: "personalOAuth", account: String(sees.account), grant: grant.id.toString(), generation: JSON.stringify([sees.generation, sees.mark]),
    }) || !await discloseGithubRead(env, entry, String(row.id), condition, sees.generation, true)) {
      if ("publicOnly" in ask && row.public) publicSearchNeeded = true;
      continue;
    }
    context.protectRead({ condition, generation: sees.generation });
    candidates.push(row.repo);
  }
  if (await context.unsteered?.() !== true) return stopped;
  return { scope: "requester-visible tenant installations", candidates: [...new Set(candidates)], complete: complete && !publicSearchNeeded, rate_limited: found.limited,
    ...(publicSearchNeeded && { note: ask.kind==="owner" ? "Repeat the owner listing with ?type=public to include public repositories outside your visible installations." : "Repeat the name search with is:public to check public matches outside your visible installations." }) };
}
