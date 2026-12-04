import type { Env } from "../env";
import { parseScope, scopeName, type Scope } from "../events";
import { registry } from "../registry";
import type { Actor } from "../workers/types";
import { selectReviewTargets, pullMentions, validReviewRepo, withoutPullReferences } from "./github-review-targets";
import { standsInChat } from "./feishu-docs";
import { githubTokenFor, installationAllows, linkedNow } from "./github-app";
import { type GithubGrant, grantName, headersFor, repositoryOf } from "./github-grant";
import { sameTarget, targetOf, type ReviewTarget } from "./github-pr-review";

type Visibility = { kind: "public"; installationRead: boolean } | { kind: "linked"; under: string } | { kind: "personal"; generation: number; account: number; mark: string };
export type ReviewBinding = { brain: string; basis: string; who: string; app: string; org: string; visibility: Visibility; target: ReviewTarget };

export function reviewEnabled(env: Env) { return env.GITHUB_FEISHU_PR_REVIEWS === "1"; }

/** These fixed reasons can be delivered to the requester in their original conversation. */
export class ReviewRefusal extends Error {}

/** The tool selects a review. The person's own words bind its destination and can narrow what it may publish. */
function checkReviewRequest(actor: Actor, repo: string, number: number) {
  if (actor.connector !== "feishu" || actor.delegated || !actor.basis || actor.said.length !== 1)
    throw new ReviewRefusal("我无法确认是谁请求发表这次审阅，请直接发来要审阅的 PR 链接。");
  const own = actor.said[0]!;
  const parent = actor.pointed?.filter(p => p.ref === own.ref);
  const choice = actor.reviewSelection ?? selectReviewTargets(own.text, parent?.length ? parent.flatMap(p => pullMentions(p.text)) : undefined, []);
  if (choice.clarify) throw new ReviewRefusal(choice.clarify);
  const target = choice.targets.find(t => t.number === number && (!t.repo || t.repo === repo));
  if (!target) throw new ReviewRefusal("我无法从你的消息或所指的对话确认这个 PR，请指明编号或发来完整的 PR 链接。");
  const words = withoutPullReferences(own.text);
  if (/只(?:给我看|私聊|回我)|仅(?:私聊|供我)|\b(?:privately|private feedback|for my eyes only)\b/i.test(words))
    throw new ReviewRefusal("你说了只给你看，这次审阅不会发到 GitHub。");
  if (/(?:不(?:要|用)|别|勿|禁止).{0,8}(?:发|贴|评论|公开)|\b(?:do not|don't|never)\s+(?:post|publish|comment)\b/i.test(words))
    throw new ReviewRefusal("你要求不要发布，这次审阅不会发到 GitHub。");
  if (/批准|要求修改|\b(?:approve|request changes)\b/i.test(words))
    throw new ReviewRefusal("我只能在 PR 上发表审阅意见，无法代你批准或要求修改。");
  if (/^(?:查下状态|只查状态|status only)[。.!！?？]?$/i.test(words))
    throw new ReviewRefusal("你问的是 PR 状态，本次不会发表审阅。");
  return target;
}

async function readPull(env: Env, scope: Scope, actor: Pick<ReviewBinding, "who" | "app" | "org">, repo: string, number: number, pinned?: number, needsLinkedRepo = false) {
  if (scope.kind === "repo" || (scope.kind === "user" && scope.id !== actor.who)) return;
  if ((await registry(env).feishuApp(actor.app))?.tenant !== scope.tenant) return;
  if (scope.kind === "chat" && await standsInChat(env, actor.app, scope.id, actor.who, actor.org) !== "yes") return;
  const meta = await repositoryOf(env, scope.tenant, repo, "cover");
  if (typeof meta !== "object" || !meta.installation) return;
  if (pinned !== undefined && meta.id !== pinned) return "replaced" as const;
  const path = "/repos/" + repo + "/pulls/" + number;
  const link = scope.kind === "chat" ? await linkedNow(env, scopeName(scope), repo) : undefined;
  if (link === "unknown") return;
  const linked = typeof link === "object" && link.repo_id === meta.id && link.installation === meta.installation;
  if (needsLinkedRepo && !linked) throw new ReviewRefusal("这次请求还没有确认该编号所属的仓库，请发来完整的 PR 链接。");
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

export async function freezeReview(env: Env, scope: Scope, actor: Actor | undefined, repo: string, number: number): Promise<ReviewBinding> {
  if (!reviewEnabled(env)) throw new ReviewRefusal("当前没有启用从飞书发表 GitHub PR 审阅的功能。");
  if (!actor?.basis || !actor.origin.app_id || !actor.origin.tenant_key)
    throw new ReviewRefusal("我无法确认这次请求来自谁，请在原对话中直接发来 PR 链接。");
  const mentioned = checkReviewRequest(actor, repo, number);
  if (!validReviewRepo(repo))
    throw new ReviewRefusal("我无法确认这个仓库的身份，请发来完整的 PR 链接。");
  const pins = Object.keys(actor.pins ?? {});
  const pinned = actor.pins?.[repo];
  let expected = pinned;
  if (!mentioned.repo) {
    if (pins.length) {
      if (pins.length !== 1 || !pinned) throw new ReviewRefusal("这次请求里的 PR 编号还不能确定仓库，请发来完整的 PR 链接。");
    } else {
      const links = scope.kind === "chat" ? await registry(env).chatRepos(scope.tenant, scope.id) : [];
      if (links.length !== 1 || links[0]!.repo !== repo || !links[0]!.repo_id)
        throw new ReviewRefusal("这次请求还没有确认该编号所属的仓库，请发来完整的 PR 链接。");
      expected = links[0]!.repo_id;
    }
  }
  const who = { who: actor.person, app: actor.origin.app_id, org: actor.origin.tenant_key };
  const read = await readPull(env, scope, who, repo, number, expected, !mentioned.repo && pinned === undefined);
  if (read === "replaced") throw new ReviewRefusal("仓库编号与这次请求确认的记录不一致，请重新确认仓库并发来完整的 PR 链接。");
  if (!read) throw new ReviewRefusal("我无法确认你能查看这个 PR，这次没有发表审阅。");
  if (!read.target) throw new ReviewRefusal("我无法确认这个 PR 仍然开放及其当前提交，这次没有发表审阅。");
  const installation = await installationAllows(env, read.installation);
  if (installation && installation.permissions.pull_requests !== "write")
    throw new ReviewRefusal("这个仓库的 GitHub App 安装没有 PR 写权限，无法发表审阅。");
  return { brain: scopeName(scope), basis: actor.basis, ...who, target: read.target, visibility: read.visibility };
}

export async function reviewStanding(env: Env, b: ReviewBinding): Promise<"same" | "moved" | "hidden"> {
  const read = await readPull(env, parseScope(b.brain), b, b.target.repo, b.target.number, b.target.repoId);
  if (!read || read === "replaced" || read.id !== b.target.repoId || read.installation !== b.target.installation || JSON.stringify(read.visibility) !== JSON.stringify(b.visibility)) return "hidden";
  return sameTarget(b.target, read.target) ? "same" : "moved";
}
