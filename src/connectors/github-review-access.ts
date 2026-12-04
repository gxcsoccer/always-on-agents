import type { Env } from "../env";
import { parseScope, scopeName, type Scope } from "../events";
import { registry } from "../registry";
import type { Actor } from "../workers/types";
import { standsInChat } from "./feishu-docs";
import { githubTokenFor, linkedNow } from "./github-app";
import { type GithubGrant, grantName, headersFor, repositoryOf } from "./github-grant";
import { sameTarget, targetOf, type ReviewTarget } from "./github-pr-review";

type Visibility = { kind: "public"; installationRead: boolean } | { kind: "linked"; under: string } | { kind: "personal"; generation: number; account: number; mark: string };
export type ReviewBinding = { brain: string; basis: string; who: string; app: string; org: string; visibility: Visibility; target: ReviewTarget };

export function reviewEnabled(env: Env) { return env.GITHUB_FEISHU_PR_REVIEWS === "1"; }

/** Only a direct review instruction and an unambiguous link in it or its direct quote authorize publication. */
export function requestedReview(actor: Actor, repo: string, number: number): boolean {
  if (actor.connector !== "feishu" || actor.delegated || !actor.basis || actor.said.length !== 1) return false;
  const own = actor.said[0]!;
  const url = /https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/([1-9]\d*)(?=$|[\s.,!。，！？）)])/gi;
  const links = [...own.text.matchAll(url), ...(actor.pointed ?? []).filter((p) => p.ref === own.ref).flatMap((p) => [...p.text.matchAll(url)])];
  if (!links.length || links.some((m) => m[1]!.toLowerCase() !== repo || Number(m[2]) !== number)) return false;
  const request = own.text.replace(url, " PR ").trim();
  // A qualifier can narrow what to review. It cannot convert private feedback, a status
  // question, or a request for a vote into permission to publish an App comment.
  if (/只(?:给我看|私聊|回我)|仅(?:私聊|供我)|(?:不(?:要|用)|别|勿|禁止).{0,8}(?:发|贴|评论|公开)|批准|要求修改|\b(?:approve|request changes|privately|private feedback|for my eyes only)\b|\b(?:do not|don't|never)\s+(?:post|publish|comment)\b/i.test(request)) return false;
  const instruction = request.split(/(?:\s*[,，。;；:\n]\s*|\s+)(?:请?重点(?:关注|检查|审查|看)?|尤其(?:关注|检查)?|focus(?:ing)?\s+on\b|especially\b)/i, 1)[0]!.trim().replace(/[。.!！?？]+$/, "").trim();
  return /^(?:(?:请|麻烦)?\s*(?:你)?\s*(?:帮我)?\s*(?:审阅|审查|审一下|审一审|审|review)\s*(?:一下)?\s*(?:这个|这条|这个拉取请求)?\s*(?:PR|pull request)?\s*(?:PR)?|(?:please\s+)?review\s+(?:(?:this|the)\s+)?(?:PR|pull request)(?:\s+PR)?)$/i.test(instruction);
}

async function readPull(env: Env, scope: Scope, actor: Pick<ReviewBinding, "who" | "app" | "org">, repo: string, number: number) {
  if (scope.kind === "repo" || (scope.kind === "user" && scope.id !== actor.who)) return;
  if ((await registry(env).feishuApp(actor.app))?.tenant !== scope.tenant) return;
  if (scope.kind === "chat" && await standsInChat(env, actor.app, scope.id, actor.who, actor.org) !== "yes") return;
  const meta = await repositoryOf(env, scope.tenant, repo, "cover");
  if (typeof meta !== "object" || !meta.installation) return;
  const path = "/repos/" + repo + "/pulls/" + number;
  const link = scope.kind === "chat" ? await linkedNow(env, scopeName(scope), repo) : undefined;
  if (link === "unknown") return;
  const linked = typeof link === "object" && link.repo_id === meta.id && link.installation === meta.installation;
  const grant = env.GITHUB_GRANTS.getByName(await grantName({ tenant: scope.tenant, chat_app_id: actor.app, tenant_key: actor.org, open_id: actor.who }));
  let visibility: Visibility;
  let body: unknown;
  if (meta.private && !linked) {
    const read = await grant.read(repo, meta.id, { what: "api", path }) as Awaited<ReturnType<GithubGrant["read"]>>;
    if (typeof read !== "object" || read.answers[0]?.status !== 200) return;
    visibility = { kind: "personal", generation: read.generation, mark: read.mark, account: read.account };
    body = read.answers[0].body;
  } else {
    const installationRead = linked || scope.kind === "user";
    visibility = meta.private && linked ? { kind: "linked", under: link.under } : { kind: "public", installationRead };
    const token = installationRead ? await githubTokenFor(env, scope.tenant, repo, meta.private ? "pulls" : "public", meta.installation, meta.id) : undefined;
    if (installationRead && !token) return;
    const got = await fetch("https://api.github.com" + path, { headers: token ? headersFor(token.token) : { "user-agent": "always-on-agent" }, redirect: "error", signal: AbortSignal.timeout(10_000) });
    if (got.ok) body = await got.json();
    else if (!installationRead && (got.status === 429 || (got.status === 403 && (got.headers.has("retry-after") || got.headers.get("x-ratelimit-remaining") === "0")))) {
      const read = await grant.read(repo, meta.id, { what: "api", path }, undefined, true) as Awaited<ReturnType<GithubGrant["read"]>>;
      if (typeof read !== "object" || read.answers[0]?.status !== 200) return;
      body = read.answers[0].body;
    } else return;
  }
  const target = targetOf(scope.tenant, meta.installation, repo, meta.id, number, body);
  return { target, visibility, id: meta.id, installation: meta.installation };
}

export async function freezeReview(env: Env, scope: Scope, actor: Actor | undefined, repo: string, number: number): Promise<ReviewBinding | undefined> {
  if (!reviewEnabled(env) || !actor?.basis || !requestedReview(actor, repo, number) || !actor.origin.app_id || !actor.origin.tenant_key) return;
  const who = { who: actor.person, app: actor.origin.app_id, org: actor.origin.tenant_key };
  const read = await readPull(env, scope, who, repo, number);
  if (read?.target) return { brain: scopeName(scope), basis: actor.basis, ...who, target: read.target, visibility: read.visibility };
}

export async function reviewStanding(env: Env, b: ReviewBinding): Promise<"same" | "moved" | "hidden"> {
  const read = await readPull(env, parseScope(b.brain), b, b.target.repo, b.target.number);
  if (!read || read.id !== b.target.repoId || read.installation !== b.target.installation || JSON.stringify(read.visibility) !== JSON.stringify(b.visibility)) return "hidden";
  return sameTarget(b.target, read.target) ? "same" : "moved";
}
