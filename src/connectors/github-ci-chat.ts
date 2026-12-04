import type { Env } from "../env";
import { parseScope, scopeName, type Target } from "../events";
import { registry, type CiDestination } from "../registry";
import { ticketUrl } from "./github-ci-visit";
import { random } from "./feishu-grant";
import { setUp } from "./github-grant";
import { ciRollout } from "./github-ci-rollout";
import { guidanceEnabled } from "./github-capabilities";
import { CI_SOURCES, guidanceSummary } from "./github-guidance";
import { ciRepairRollout } from "./github-ci-config";
import { ciPull, positiveId } from "./github-ci-events";
import { repositoryOf } from "./github-grant";
import { githubTokenFor } from "./github-app";
import { getWith } from "./github-reviewers";
import { standing } from "./github-watch";
import { standsInChat } from "./feishu-docs";
import type { ConnectorTool } from "./types";

export async function ciChatStanding(env: Env, tenant: string, repo: string, id: number, d: CiDestination, handover: boolean) {
  const scope = parseScope(d.scope);
  if (scope.tenant !== tenant || (await registry(env).feishuApp(d.app))?.tenant !== tenant) return "gone" as const;
  if (scope.kind === "user") {
    if (!handover || scope.id !== d.person) return "gone" as const;
    const got = await getWith(undefined)("/repos/" + repo);
    if (got === "unreachable") return "later" as const;
    const r = got.body as { id?: unknown; private?: unknown; full_name?: string } | null;
    if (got.status === 200 && r?.id === id && r.private === false && r.full_name?.toLowerCase() === repo) return "visible" as const;
    return got.status === 404 || got.status === 403 ? ("private" as const) : ("later" as const);
  }
  if (scope.kind !== "chat") return "gone" as const;
  const dest = { connector: "feishu", app_id: d.app, chat: scope.id };
  const sees = await standing(env, tenant, dest, id, repo, d.org);
  if (sees.state !== "open") return sees.state === "held" ? ("later" as const) : ("gone" as const);
  if (sees.repo.full_name.toLowerCase() !== repo) return "gone" as const;
  if (handover && (await standsInChat(env, d.app, scope.id, d.person, d.org)) !== "yes") return "gone" as const;
  return "visible" as const;
}

export async function ciHandoverStands(
  env: Env,
  tenant: string,
  repo: string,
  repoId: number,
  number: number,
  epoch: string,
  d: CiDestination,
) {
  const current = await ciChatStanding(env, tenant, repo, repoId, d, true);
  if (current === "gone" || current === "later") return current;
  if (!d.ticket) return current === "visible" ? ("visible" as const) : ("gone" as const);
  if (ciRepairRollout(env, tenant, repo, repoId)?.epoch !== epoch) return "gone" as const;
  const ticket = await registry(env).ciTicket(d.ticket),
    spec = ticket?.spec;
  return ticket?.confirmed &&
    spec?.epoch === epoch &&
    spec.tenant === tenant &&
    spec.repo === repo &&
    spec.repoId === repoId &&
    spec.number === number &&
    spec.dest.scope === d.scope &&
    spec.dest.person === d.person &&
    spec.dest.app === d.app
    ? ("visible" as const)
    : ("gone" as const);
}

export function ciChatTarget(d: CiDestination): Target {
  const scope = parseScope(d.scope);
  return {
    connector: "feishu",
    address:
      scope.kind === "user"
        ? { app_id: d.app, open_id: d.person }
        : {
            app_id: d.app,
            chat_id: scope.id,
            ...(d.parent ? { message_id: d.parent } : {}),
            ...(d.thread ? { thread: "1", thread_id: d.thread } : {}),
          },
  };
}

export const githubCiFollow: ConnectorTool = {
  name: "github_ci_follow",
  description:
    "When the person explicitly asks to be notified about CI or to follow a particular PR's CI, subscribe this group to CI notifications, or follow that PR and send updates here. A subscription only notifies. This tool never approves a push.",
  optional: true,
  effect: "act",
  shared: true,
  parameters: {
    action: { type: "string", enum: ["subscribe", "unsubscribe", "follow", "unfollow"] },
    repository: { type: "string", description: "owner/name" },
    number: { type: ["integer", "null"], description: "PR number for follow/unfollow, otherwise null" },
  },
  run: async (ctx, args) => {
    const { scope, env, origin, person } = ctx;
    const repo = typeof args.repository === "string" ? args.repository.toLowerCase() : "";
    if (
      !/^[\w.-]+\/[\w.-]+$/.test(repo) ||
      scope.kind === "repo" ||
      !origin.app_id ||
      !origin.tenant_key ||
      !person ||
      ctx.delegated ||
      !ctx.said.length
    )
      return { error: "An explicit request from the original Feishu conversation is required." };
    const action = args.action;
    const handover = action === "follow" || action === "unfollow";
    if (!handover && action !== "subscribe" && action !== "unsubscribe") return { error: "Unknown CI action." };
    if (!handover && scope.kind !== "chat") return { error: "CI subscriptions belong to group chats." };
    const number = handover ? args.number : 0;
    if (typeof number !== "number" || (handover && !positiveId(number))) return { error: "Give the PR number." };
    if (!ctx.said.at(-1)?.text.trim()) return { error: "An explicit request from the original conversation is required." };
    const own = ctx.said.at(-1)!.data;
    const parent = typeof own.message_id === "string" && /^[\w-]{1,100}$/.test(own.message_id) ? own.message_id : undefined;
    const topic = own.thread_origin as { subject?: string } | undefined;
    const thread = topic?.subject?.match(/^feishu:message:([\w-]{1,100})$/)?.[1];
    const d: CiDestination = {
      scope: scopeName(scope),
      app: origin.app_id,
      org: origin.tenant_key,
      person,
      ...(handover && scope.kind === "chat" && parent ? { parent, thread } : {}),
    };
    const r = await repositoryOf(env, scope.tenant, repo, "cover");
    if (typeof r !== "object") return { error: "CI follow-up is unavailable for this conversation." };
    if (ctx.pin?.(repo, r.id) === "mismatch") return { error: "The repository identity changed." };
    const roll = ciRollout(env, scope.tenant, repo, r.id);
    const can = await ciChatStanding(env, scope.tenant, repo, r.id, d, handover);
    if (
      roll?.handover &&
      ciRepairRollout(env, scope.tenant, repo, r.id) &&
      can === "private" &&
      scope.kind === "user" &&
      r.private &&
      handover &&
      setUp(env)
    ) {
      if (action === "unfollow") {
        if (ctx.writesStand && !ctx.writesStand()) return { error: "The request changed." };
        await registry(env).setCiDestination(scope.tenant, r.id, number, d, true);
        return { ok: true, action };
      }
      const id = random(32),
        url = ticketUrl(env, id);
      if (!url || (ctx.writesStand && !ctx.writesStand())) return { error: "无法核验交办。" };
      await registry(env).ciTicket(id, { tenant: scope.tenant, repo, repoId: r.id, number, epoch: roll.epoch, dest: d });
      return { note: "请在核验页面用 GitHub 登录并确认 CI 交办。", url };
    }
    if (!roll || can !== "visible" || (handover && !roll.handover)) return { error: "CI follow-up is unavailable for this conversation." };
    const remove = action === "unfollow" || action === "unsubscribe";
    let head: string | undefined;
    if (handover && !remove) {
      if (await env.BRAIN.getByName(scopeName({ tenant: scope.tenant, kind: "repo", id: repo })).ciStopped(r.id, number))
        return { error: "此 PR 已被叫停，需要有写权限的人在 PR 上确认恢复跟进。" };
      const token = await githubTokenFor(env, scope.tenant, repo, "pulls", r.installation, r.id);
      if (!token) return { error: "Cannot verify the pull request." };
      const got = await getWith(token.token)("/repos/" + repo + "/pulls/" + number);
      const p = got !== "unreachable" && got.status === 200 ? ciPull(got.body, r.id) : undefined;
      if (!p || p.number !== number) return { error: "An open PR from this repository is required." };
      head = p.head;
    }
    const setup = !remove && r.installation && guidanceEnabled(env)
      ? await registry(env).githubSetupFor({tenant:scope.tenant,repo,id:r.id,installation:r.installation}, [...CI_SOURCES], d) : undefined;
    if (ctx.writesStand && !ctx.writesStand()) return { error: "The request changed." };
    await registry(env).setCiDestination(scope.tenant, r.id, number, d, remove, setup && r.installation ? {repo,installation:r.installation,results:setup} : undefined);
    if (head)
      await env.BRAIN.getByName(scopeName({ tenant: scope.tenant, kind: "repo", id: repo })).ciPullChanged(r.id, number, head, true);
    return { ok: true, action, ...(setup ? { note: guidanceSummary(setup, scope.kind === "user") } : {}) };
  },
};
