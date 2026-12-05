import type { Env } from "../env";
import { parseScope, scopeName, type Scope } from "../events";
import { registry } from "../registry";
import { guidanceEnabled } from "./github-capabilities";
import type { Actor } from "../workers/types";
import { selectReviewTargets, pullMentions, validReviewRepo, withoutPullReferences } from "./github-review-targets";
import { standsInChat } from "./feishu-docs";
import { githubTokenFor, installationAllows } from "./github-app";
import { type GithubGrant, grantName, headersFor, repositoryOf } from "./github-grant";
import { readingIdentity } from "./github-read";
import { publicReader } from "./github-read-identity";
import { githubFetch, type CallMeta } from "./github-call";
import { sameTarget, targetOf, type ReviewTarget } from "./github-pr-review";

type GrantIdentity = { generation: number; account: number; mark: string };
type Visibility = { kind: "public"; installationRead: boolean; personal?: GrantIdentity } | { kind: "linked"; under: string } | { kind: "personal"; generation: number; account: number; mark: string };
export type ReviewBinding = { requestRun?: string; brain: string; basis: string; who: string; app: string; org: string; visibility: Visibility; target: ReviewTarget; afterSetup?: "notify" | "post" };

/** The worker needs the frozen resource and its read path. Publication authority stays here. */
export type ReviewInput = { target: ReviewTarget; publicCheckout: boolean };
export function reviewInput(binding: ReviewBinding): ReviewInput {
  return { target: binding.target, publicCheckout: binding.visibility.kind === "public" && binding.visibility.installationRead };
}

export function reviewEnabled(env: Env) { return env.GITHUB_FEISHU_PR_REVIEWS === "1"; }

/** These fixed reasons can be delivered to the requester in their original conversation. */
export class ReviewRefusal extends Error {}

/** The tool selects a review. The person's own words bind its destination and can narrow what it may publish. */
function checkReviewRequest(actor: Actor, repo: string, number: number) {
  if (actor.connector !== "feishu" || actor.delegated || !actor.basis || (actor.said.length !== 1 && !(actor.said.length === 2 && actor.reviewSelection?.answered === actor.said[0]?.ref)))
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

async function readPull(env: Env, scope: Scope, actor: Pick<ReviewBinding, "who" | "app" | "org">, repo: string, number: number, { frozen, pinned, needsLinkedRepo }: { frozen?: Visibility; pinned?: number; needsLinkedRepo?: boolean } = {}) {
  if (scope.kind === "repo" || (scope.kind === "user" && scope.id !== actor.who)) return;
  if ((await registry(env).feishuApp(actor.app))?.tenant !== scope.tenant) return;
  if (scope.kind === "chat") {
    const membership = await standsInChat(env, actor.app, scope.id, actor.who, actor.org);
    if (membership !== "yes") return membership === "unknown" ? "unavailable" as const : undefined;
  }
  const meta = await repositoryOf(env, scope.tenant, repo, "cover");
  if (meta === "unknown") return "unavailable" as const;
  if (typeof meta !== "object" || !meta.installation) return;
  if (pinned !== undefined && meta.id !== pinned) return "replaced" as const;
  const path = "/repos/" + repo + "/pulls/" + number;
  let visibility: Visibility | undefined;
  let audit: CallMeta["context"];
  let name: string | undefined;
  if (meta.private) {
    const reader = await readingIdentity(env, scope, repo, meta);
    if (reader.kind === "undetermined") return "unavailable" as const;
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
    if ("problem" in reader) {
      if (reader.problem === "moved") return "replaced" as const;
      return ["limited", "repository", "identity"].includes(reader.problem) ? "unavailable" as const : undefined;
    }
    audit = reader.audit;
    if (reader.use === "personal") name = reader.name;
    else visibility = { kind: "public", installationRead: reader.use === "installation" };
  }
  if (needsLinkedRepo && !(visibility?.kind === "linked" || (visibility?.kind === "public" && visibility.installationRead)))
    throw new ReviewRefusal("这次请求还没有确认该编号所属的仓库，请发来完整的 PR 链接。");
  let body: unknown;
  if (name) {
    const grant = env.GITHUB_GRANTS.getByName(name);
    const expected = frozen?.kind === "personal" ? frozen : frozen?.kind === "public" ? frozen.personal : undefined;
    const read = await grant.read(repo, meta.id, { what: "api", path }, expected && { account: expected.account, giving: { generation: expected.generation, mark: expected.mark } }, !meta.private, audit) as Awaited<ReturnType<GithubGrant["read"]>>;
    if (typeof read !== "object") return read === "unreachable" || read === "later" ? "unavailable" as const : undefined;
    const answer = read.answers[0];
    if (answer?.status !== 200) return !answer?.limited && [401, 403, 404, 410].includes(answer?.status ?? 0) ? undefined : "unavailable" as const;
    const personal = { generation: read.generation, mark: read.mark, account: read.account };
    visibility = meta.private ? { kind: "personal", ...personal } : { kind: "public", installationRead: false, personal };
    body = read.answers[0].body;
  } else {
    if (!visibility) return;
    const installationRead = visibility.kind === "linked" || (visibility.kind === "public" && visibility.installationRead);
    const token = installationRead ? await githubTokenFor(env, scope.tenant, repo, meta.private ? "pulls" : "public", meta.installation, meta.id) : undefined;
    if (installationRead && !token) return "unavailable" as const;
    const got = await githubFetch("https://api.github.com" + path, { headers: token ? headersFor(token.token) : { "user-agent": "always-on-agent" }, redirect: "manual", signal: AbortSignal.timeout(10_000) }, { entry: "brain", credential: token ? "installation" : "anonymous", context: audit });
    if (!got.ok) {
      const limited = got.headers.get("x-ratelimit-remaining") === "0" || got.headers.has("retry-after");
      return !limited && [401, 403, 404, 410].includes(got.status) ? undefined : "unavailable" as const;
    }
    body = await got.json();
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
  const linked = actor.reviewSelection?.linkedId;
  if (linked && pinned && linked !== pinned) throw new ReviewRefusal(repo + "#" + number + " 的仓库编号已变化，请重新确认仓库。");
  let expected = pinned ?? linked;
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
  const label = repo + "#" + number;
  const read = await readPull(env, scope, who, repo, number, { pinned: expected, needsLinkedRepo: !!linked || (!mentioned.repo && pinned === undefined) }).catch(error => {
    if (error instanceof ReviewRefusal) throw error;
    return "unavailable" as const;
  });
  if (read === "replaced") throw new ReviewRefusal(label + " 的仓库编号已变化，请重新确认仓库并发来完整的 PR 链接。");
  if (!read) throw new ReviewRefusal(label + " 不存在，或当前身份没有查看权限，本次未发表。");
  if (read === "unavailable" || !read.target) throw new ReviewRefusal("读取 " + label + " 失败，暂时无法确认 PR 状态和提交，请稍后重试。");
  const installation = guidanceEnabled(env) ? undefined : await installationAllows(env, read.installation);
  if (installation && installation.permissions.pull_requests !== "write")
    throw new ReviewRefusal("这个仓库的 GitHub App 安装没有 PR 写权限，无法发表审阅。");
  const words = actor.said[0]!.text.replace(/https?:\/\/\S+/g, " ");
  // A delayed write requires a publication instruction tied to this review or its destination.
  const publish = !/[?？]|(?:是否|能否|不要|不必|暂缓|先别)|\b(?:if|whether|unless|not|never)\b/i.test(words) &&
    /(?:发表|发布)(?:这次|该|本次)?(?:审阅|评审)(?:意见|结果)?|(?:发表|发布|贴|发)(?:到|在)\s*(?:这个|该)?\s*(?:PR|GitHub)|\b(?:post|publish)\s+(?:(?:this|the|your)\s+)?(?:PR\s+)?(?:review|findings)\b/i.test(words);
  return { brain: scopeName(scope), basis: actor.basis, ...who, target: read.target, visibility: read.visibility,
    ...(guidanceEnabled(env) ? {afterSetup: publish ? "post" as const : "notify" as const} : {}) };
}

/** A sibling's repository access alone cannot make a refused PR visible in a mixed batch. */
export async function reviewNumberVisible(env: Env, b: ReviewBinding, number: number) {
  const read = await readPull(env, parseScope(b.brain), b, b.target.repo, number, { pinned: b.target.repoId, frozen: b.visibility });
  return !!read && typeof read === "object" && !!read.target && read.installation === b.target.installation &&
    JSON.stringify(read.visibility) === JSON.stringify(b.visibility);
}

export async function reviewStanding(env: Env, b: ReviewBinding): Promise<"same" | "moved" | "hidden"> {
  const read = await readPull(env, parseScope(b.brain), b, b.target.repo, b.target.number, { pinned: b.target.repoId, frozen: b.visibility });
  if (!read || typeof read === "string" || !read.target || read.target.pullId !== b.target.pullId || read.id !== b.target.repoId || read.installation !== b.target.installation || JSON.stringify(read.visibility) !== JSON.stringify(b.visibility)) return "hidden";
  return sameTarget(b.target, read.target) ? "same" : "moved";
}
