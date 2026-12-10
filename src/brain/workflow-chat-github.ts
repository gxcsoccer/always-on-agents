import { repositoryOf, grantName } from "../connectors/github-grant";
import { readingIdentity } from "../connectors/github-read";
import { appSetup, installationState } from "../connectors/github-app";
import {
  CAPABILITIES,
  WATCH_EVENTS,
  guidanceEnabled,
  readiness,
  watchRequirements,
  type Capability,
} from "../connectors/github-capabilities";
import { registry, type WatchKind } from "../registry";
import type { GuidedFeature } from "../connectors/github-guidance";
import { workflowOntologyActive, type Env } from "../env";
import type { Scope } from "../events";
import type { Frozen } from "../connectors/declarations";
import type { WorkflowActor, WorkSpec } from "./workflow-definition";
import { scheduledTurns, type ChatDraft } from "./workflow-chat-view";
import { chatIs, standsInChat } from "../connectors/feishu-docs";
import { chatFactsFor } from "../connectors/feishu-api";
import { linkAddress, linkName } from "../connectors/github-link";

export type ChatSource = {
  actor: WorkflowActor;
  origin: { app_id: string; tenant_key: string };
  scope: Scope;
  session: string;
  target: string;
};
export async function memberStatus(env: Env, source: ChatSource): Promise<"yes" | "no" | "unknown"> {
  const { scope, actor, origin } = source;
  const app = await registry(env).feishuApp(origin.app_id);
  if (!app || app.tenant !== scope.tenant) return "no";
  if (scope.kind === "user") return scope.id === actor.entry.subject ? "yes" : "no";
  if (scope.kind !== "chat") return "no";
  const status = await standsInChat(env, origin.app_id, scope.id, actor.entry.subject, origin.tenant_key);
  return status === "yes" ? "yes" : status === "unknown" ? "unknown" : "no";
}
export async function member(env: Env, source: ChatSource) {
  return (await memberStatus(env, source)) === "yes";
}
type Evidence = { grant: Frozen; estimate: WorkSpec["estimate"] };
export type InspectFailureReason =
  | "not_chat_member"
  | "repo_not_connected"
  | "private_repo_not_linked_to_chat"
  | "chat_link_unverified"
  | "personal_grant_missing"
  | "unsupported_event"
  | "upstream_unavailable";
export type InspectResult = Evidence | { guidance: string } | { linkGuidance: string } | { blocked: InspectFailureReason };

async function startChatLinkGuidance(
  env: Env,
  source: ChatSource,
  repo: string,
  repoId: number,
  language: "en" | "zh-CN",
): Promise<string | undefined> {
  const { scope, origin } = source;
  if (scope.kind !== "chat") return undefined;
  const named: { name?: string } = {};
  let internal = false;
  try {
    internal = chatIs(await chatFactsFor(env, origin.app_id, scope.id, named), origin.tenant_key) === "internal";
  } catch {
    internal = false;
  }
  if (!internal || !named.name?.trim()) return undefined;
  const invited = await registry(env)
    .inviteChatLink(linkName(), "link", scope.tenant, scope.id, repo, {
      app_id: origin.app_id,
      tenant_key: origin.tenant_key,
      chat_name: named.name,
      session_key: source.session,
      repo_id: repoId,
    })
    .catch(() => undefined);
  if (!invited || typeof invited !== "object") return undefined;
  const url = linkAddress(env, invited.id);
  if (!url) return undefined;
  return language === "zh-CN"
    ? `目标仓库 ${repo} 是私有仓库，在群聊中创建工作流前需先由仓库管理员确认把本群与该仓库绑定。\n\n请点此确认绑定（24 小时内有效，可转发给仓库管理员）：\n${url}\n\n确认完成后告诉我继续即可。`
    : `Repository ${repo} is private and must be verified-linked to this group chat before creating a workflow here.\n\nA repository administrator can confirm the link (valid for 24 hours):\n${url}\n\nOnce confirmed, tell me to continue.`;
}

export async function inspectGithub(
  env: Env,
  source: ChatSource,
  draft: ChatDraft,
  windowMs: number,
  guide: boolean,
  needEstimate = true,
): Promise<InspectResult | undefined> {
  const { scope, actor, origin } = source;
  const repo = draft.repository;
  const membership = await memberStatus(env, source);
  if (membership === "unknown") return { blocked: "upstream_unavailable" };
  if (membership !== "yes") return { blocked: "not_chat_member" };
  let bound = await repositoryOf(env, scope.tenant, repo, "viewer");
  if (bound === "unknown") bound = await repositoryOf(env, scope.tenant, repo, "viewer");
  if (bound === "unknown") return { blocked: "upstream_unavailable" };
  if (typeof bound !== "object") return { blocked: "repo_not_connected" };
  const [identity, initialInstalled] = await Promise.all([
    readingIdentity(env, scope, repo, bound),
    draft.events.length && bound.installation ? installationState(env, bound.installation) : Promise.resolve(undefined),
  ]);
  if (identity.kind === "undetermined") return { blocked: "upstream_unavailable" };
  // A private title or preview may only leave the repository for a verified linked group
  // or the verified setter's own private conversation.
  if (scope.kind === "chat" && identity.kind !== "public" && identity.kind !== "chat-bound") {
    if (guide && workflowOntologyActive(env)) {
      const linkGuidance = await startChatLinkGuidance(env, source, repo, bound.id, draft.language);
      if (linkGuidance) return { linkGuidance };
    }
    return { blocked: "private_repo_not_linked_to_chat" };
  }
  const needsWrite = draft.tools.some((t) => !["github_read", "github_api"].includes(t));
  const resource = String(bound.id);
  const common = {
    connector: "github",
    entry: actor.entry,
    resource,
    place: actor.place,
    basisRevision: JSON.stringify([repo, bound.installation ?? null]),
  };
  let grant: Frozen;
  if (needsWrite || identity.kind === "personal") {
    const name = await grantName({
      tenant: scope.tenant,
      chat_app_id: origin.app_id,
      tenant_key: origin.tenant_key,
      open_id: actor.entry.subject,
    });
    const sees = await env.GITHUB_GRANTS.getByName(name).sees(repo, bound.id);
    if (sees === "later" || sees === "unreachable") return { blocked: "upstream_unavailable" };
    if (typeof sees !== "object" || (needsWrite && !sees.push)) return { blocked: "personal_grant_missing" };
    grant = {
      ...common,
      kind: "personalOAuth",
      account: String(sees.account),
      grant: name,
      generation: JSON.stringify([sees.generation, sees.mark]),
    };
  } else if (identity.kind === "public") grant = { ...common, kind: "anonymous" };
  else if (identity.kind === "chat-bound" && identity.link.installation && identity.link.repo_id === bound.id)
    grant = {
      ...common,
      kind: "installation",
      account: identity.link.installation,
      grant: identity.link.under,
      generation: identity.link.under,
    };
  else return { blocked: "chat_link_unverified" };

  let installed = initialInstalled;
  if (installed?.state === "unknown" && bound.installation)
    installed = await installationState(env, bound.installation);
  if (!guide && installed?.state === "unknown") return { blocked: "upstream_unavailable" };
  let setup: ReturnType<typeof appSetup> | undefined;
  const gaps: string[] = [],
    features: GuidedFeature[] = [];
  for (const key of draft.events) {
    const kind = key.replace(/^watch\./, "") as WatchKind;
    const isWatch = key.startsWith("watch.") && Object.hasOwn(WATCH_EVENTS, kind);
    const needs = isWatch
      ? watchRequirements(kind, false, bound.private)
      : Object.hasOwn(CAPABILITIES, key)
        ? CAPABILITIES[key as Capability]
        : undefined;
    if (!needs || !("event" in needs) || !needs.event) return { blocked: "unsupported_event" };
    const state =
      installed?.state === "ok"
        ? await readiness(needs, installed, () => (setup ??= appSetup(env)))
        : { state: "unknown" as const };
    if (state.state !== "ready") {
      features.push(isWatch ? `setter:${kind}` : (key as Capability));
      const gap = "gap" in state ? state.gap : needs;
      gaps.push(
        [gap.event, ...Object.entries(gap.permissions).map(([k, v]) => k + "=" + v)].filter(Boolean).join(" · "),
      );
    }
  }
  if (gaps.length) {
    if (guide && bound.installation && guidanceEnabled(env))
      await registry(env).githubSetupFor(
        { tenant: scope.tenant, installation: bound.installation, repo, id: bound.id },
        features,
        {
          scope: scope.tenant + ":" + scope.kind + ":" + scope.id,
          app: origin.app_id,
          org: origin.tenant_key,
          person: actor.entry.subject,
        },
      );
    const needs = gaps.join("; ");
    return {
      guidance:
        draft.language === "zh-CN"
          ? "当前无法核实触发条件。请在应用安装的权限和事件设置中检查 " +
            needs +
            "。也可以明确选择定时检查，然后查看新的预览和成本。"
          : "These triggers are unavailable or unverified. Check the app installation’s permissions and subscribed events for " +
            needs +
            ". You can separately request a scheduled check and review its new preview and cost.",
    };
  }
  if (!needEstimate) {
    return {
      grant,
      estimate: { turnsPerDay: null, basis: "" },
    };
  }
  const scheduled = draft.schedule ? scheduledTurns(draft.schedule)! : 0;
  const kinds = draft.events.filter((k) => k.startsWith("watch.")).map((k) => k.slice(6));
  const counts = kinds.length
    ? await registry(env).workflowWatchVolume(scope.tenant, repo, bound.id, kinds, windowMs)
    : undefined;
  const enough =
    counts?.first != null &&
    counts.samples >= 3 &&
    Date.now() - counts.first >= 86_400_000 &&
    kinds.length === draft.events.length;
  const turnsPerDay =
    draft.events.length && !enough ? null : Math.round((scheduled + (enough ? counts!.batches / 2 : 0)) * 100) / 100;
  const zh = draft.language === "zh-CN";
  const basis = draft.events.length
    ? enough
      ? zh
        ? "按近 48 小时同类事件归并估算"
        : "coalesced matching events over the last 48 hours"
      : zh
        ? "事件历史不足"
        : "insufficient matching event history"
    : zh
      ? "按时区和计划估算"
      : "from the schedule in its time zone";
  return {
    grant,
    estimate: {
      turnsPerDay,
      basis:
        basis +
        (draft.events.length && scheduled
          ? (zh ? "，另有定时轮次 " : "; scheduled turns/day ") + scheduled.toFixed(1)
          : ""),
    },
  };
}
