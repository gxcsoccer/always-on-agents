import type { Env } from "../env";
import { parseScope, scopeName, type Scope } from "../events";
import { registry } from "../registry";
import type { Actor } from "../workers/types";
import { standsInChat } from "./feishu-docs";
import { githubTokenFor, installationAllows } from "./github-app";
import { type GithubGrant, grantName, headersFor, repositoryOf } from "./github-grant";
import { readingIdentity } from "./github-read";
import { publicReader } from "./github-read-identity";
import { githubFetch, type CallMeta } from "./github-call";
import { sameTarget, targetOf, type ReviewTarget } from "./github-pr-review";

type GrantIdentity = { generation: number; account: number; mark: string };
type Visibility = { kind: "public"; installationRead: boolean; personal?: GrantIdentity } | { kind: "linked"; under: string } | { kind: "personal"; generation: number; account: number; mark: string };
export type ReviewBinding = { brain: string; basis: string; who: string; app: string; org: string; visibility: Visibility; target: ReviewTarget };

export function reviewEnabled(env: Env) { return env.GITHUB_FEISHU_PR_REVIEWS === "1"; }

/** These fixed reasons can be delivered to the requester in their original conversation. */
export class ReviewRefusal extends Error {}

/** The tool selects a review. The person's own words bind its destination and can narrow what it may publish. */
function checkReviewRequest(actor: Actor, repo: string, number: number) {
  if (actor.connector !== "feishu" || actor.delegated || !actor.basis || actor.said.length !== 1)
    throw new ReviewRefusal("我无法确认是谁请求发表这次审阅，请直接发来要审阅的 PR 链接。");
  const own = actor.said[0]!;
  const url = /https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/([1-9]\d*)(?=$|[\s.,!。，！？）)])/gi;
  const links = [...own.text.matchAll(url), ...(actor.pointed ?? []).filter(p => p.ref === own.ref).flatMap(p => [...p.text.matchAll(url)])];
  if (!links.length || links.some(m => m[1]!.toLowerCase() !== repo || Number(m[2]) !== number))
    throw new ReviewRefusal("我无法从你的消息确认唯一的目标 PR，请发来一个完整的 GitHub PR 链接。");
  const words = own.text.replace(url, " ").trim();
  if (/只(?:给我看|私聊|回我)|仅(?:私聊|供我)|\b(?:privately|private feedback|for my eyes only)\b/i.test(words))
    throw new ReviewRefusal("你说了只给你看，这次审阅不会发到 GitHub。");
  if (/(?:不(?:要|用)|别|勿|禁止).{0,8}(?:发|贴|评论|公开)|\b(?:do not|don't|never)\s+(?:post|publish|comment)\b/i.test(words))
    throw new ReviewRefusal("你要求不要发布，这次审阅不会发到 GitHub。");
  if (/批准|要求修改|\b(?:approve|request changes)\b/i.test(words))
    throw new ReviewRefusal("我只能在 PR 上发表审阅意见，无法代你批准或要求修改。");
  if (/^(?:查下状态|只查状态|status only)[。.!！?？]?$/i.test(words))
    throw new ReviewRefusal("你问的是 PR 状态，本次不会发表审阅。");
}

async function readPull(env: Env, scope: Scope, actor: Pick<ReviewBinding, "who" | "app" | "org">, repo: string, number: number, frozen?: Visibility) {
  if (scope.kind === "repo" || (scope.kind === "user" && scope.id !== actor.who)) return;
  if ((await registry(env).feishuApp(actor.app))?.tenant !== scope.tenant) return;
  if (scope.kind === "chat" && await standsInChat(env, actor.app, scope.id, actor.who, actor.org) !== "yes") return;
  const meta = await repositoryOf(env, scope.tenant, repo, "cover");
  if (typeof meta !== "object" || !meta.installation) return;
  const path = "/repos/" + repo + "/pulls/" + number;
  let visibility: Visibility | undefined;
  let audit: CallMeta["context"];
  let name: string | undefined;
  if (meta.private) {
    const reader = await readingIdentity(env, scope, repo, meta);
    if (reader.kind === "chat-bound") {
      if (reader.link.repo_id !== meta.id || reader.link.installation !== meta.installation) return;
      visibility = { kind: "linked", under: reader.link.under };
    } else if (reader.kind === "personal") {
      name = await grantName({ tenant: scope.tenant, chat_app_id: actor.app, tenant_key: actor.org, open_id: actor.who });
    } else return;
  } else {
    // A frozen anonymous review never acquires a new personal grant on replay. Older public bindings
    // recorded only installationRead and must remain usable with that identity.
    const reader = await publicReader(env, scope, repo, meta, {
      person: actor.who, origin: { app_id: actor.app, tenant_key: actor.org }, unsteered: async () => true,
    }, !frozen || (frozen.kind === "public" && !!frozen.personal));
    if ("problem" in reader) return;
    audit = reader.audit;
    if (reader.use === "personal") name = reader.name;
    else visibility = { kind: "public", installationRead: reader.use === "installation" };
  }
  let body: unknown;
  if (name) {
    const grant = env.GITHUB_GRANTS.getByName(name);
    const expected = frozen?.kind === "personal" ? frozen : frozen?.kind === "public" ? frozen.personal : undefined;
    const read = await grant.read(repo, meta.id, { what: "api", path }, expected && { account: expected.account, giving: { generation: expected.generation, mark: expected.mark } }, !meta.private, audit) as Awaited<ReturnType<GithubGrant["read"]>>;
    if (typeof read !== "object" || read.answers[0]?.status !== 200) return;
    const personal = { generation: read.generation, mark: read.mark, account: read.account };
    visibility = meta.private ? { kind: "personal", ...personal } : { kind: "public", installationRead: false, personal };
    body = read.answers[0].body;
  } else {
    if (!visibility) return;
    const installationRead = visibility.kind === "linked" || (visibility.kind === "public" && visibility.installationRead);
    const token = installationRead ? await githubTokenFor(env, scope.tenant, repo, meta.private ? "pulls" : "public", meta.installation, meta.id) : undefined;
    if (installationRead && !token) return;
    const got = await githubFetch("https://api.github.com" + path, { headers: token ? headersFor(token.token) : { "user-agent": "always-on-agent" }, redirect: "error", signal: AbortSignal.timeout(10_000) }, { entry: "brain", credential: token ? "installation" : "anonymous", context: audit });
    if (!got.ok) return;
    body = await got.json();
  }
  const target = targetOf(scope.tenant, meta.installation, repo, meta.id, number, body);
  return { target, visibility, id: meta.id, installation: meta.installation };
}

export async function freezeReview(env: Env, scope: Scope, actor: Actor | undefined, repo: string, number: number): Promise<ReviewBinding> {
  if (!reviewEnabled(env)) throw new ReviewRefusal("当前没有启用从飞书发表 GitHub PR 审阅的功能。");
  if (!actor?.basis || !actor.origin.app_id || !actor.origin.tenant_key)
    throw new ReviewRefusal("我无法确认这次请求来自谁，请在原对话中直接发来 PR 链接。");
  checkReviewRequest(actor, repo, number);
  const who = { who: actor.person, app: actor.origin.app_id, org: actor.origin.tenant_key };
  const read = await readPull(env, scope, who, repo, number);
  if (!read) throw new ReviewRefusal("我无法确认你能查看这个 PR，这次没有发表审阅。");
  if (!read.target) throw new ReviewRefusal("我无法确认这个 PR 仍然开放及其当前提交，这次没有发表审阅。");
  const installation = await installationAllows(env, read.installation);
  if (installation && installation.permissions.pull_requests !== "write")
    throw new ReviewRefusal("这个仓库的 GitHub App 安装没有 PR 写权限，无法发表审阅。");
  return { brain: scopeName(scope), basis: actor.basis, ...who, target: read.target, visibility: read.visibility };
}

export async function reviewStanding(env: Env, b: ReviewBinding): Promise<"same" | "moved" | "hidden"> {
  const read = await readPull(env, parseScope(b.brain), b, b.target.repo, b.target.number, b.visibility);
  if (!read || read.id !== b.target.repoId || read.installation !== b.target.installation || JSON.stringify(read.visibility) !== JSON.stringify(b.visibility)) return "hidden";
  return sameTarget(b.target, read.target) ? "same" : "moved";
}
