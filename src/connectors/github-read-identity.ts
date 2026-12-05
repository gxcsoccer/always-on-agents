import { shadow } from "../connector-shadow";
import { observeOrdinary } from "./github-authority-shadow";
import { type Scope, scopeName } from "../events";
import type { Env } from "../env";
import { registry } from "../registry";
import { standsInChat } from "./feishu-docs";
import { linkedNow } from "./github-app";
import { grantName, type repositoryOf, setUp } from "./github-grant";
import { credentialFor, type CallRecord, type Place } from "./github-policy";
import type { ToolContext } from "./types";

type Audience = Pick<ToolContext, "person" | "origin" | "unsteered"> & Partial<Pick<ToolContext,"callId">>;
type Audit = NonNullable<CallRecord["context"]>;
type Reader =
  | { use: "anonymous" | "installation"; audit: Audit }
  | { use: "personal"; name: string; id: number; audit: Audit }
  | { problem: "repository" | "not_public" | "moved" | "identity" | "withdrawn" }
  | { problem: "limited"; retryAt?: number };

/** Public content may use a verified reader. A stale group link or a mixed audience cannot lend an identity. */
export async function publicReader(env: Env, scope: Scope, repo: string, repository: Awaited<ReturnType<typeof repositoryOf>>, actor: Audience, allowPersonal: boolean, tool: "github_read" | "github_api" = "github_read"): Promise<Reader> {
  const installed = typeof repository === "object" && Boolean(repository.installation);
  const link = scope.kind === "chat" ? await linkedNow(env, scopeName(scope), repo).catch(() => "unknown" as const) : undefined;
  const bound = installed && typeof link === "object" && link.repo_id === repository.id && link.installation === repository.installation;
  const dm = scope.kind === "user" && scope.id === actor.person;
  let place: Place = dm ? { kind: "dm" } : bound ? { kind: "internal_group", linked: [repo] } : { kind: "public_only" };
  let person: { name: string; id: number } | undefined;
  if (allowPersonal && (link === "none" || (dm && !installed)) && setUp(env) && actor.origin.tenant_key && await actor.unsteered?.() === true) {
    const app = await registry(env).feishuApp(actor.origin.app_id ?? "");
    if (app?.tenant === scope.tenant && (dm || (scope.kind === "chat" && await standsInChat(env, app.app_id, scope.id, actor.person, actor.origin.tenant_key) === "yes"))) {
      if (!dm) place = { kind: "internal_group", linked: [] };
      const name = await grantName({ tenant: scope.tenant, chat_app_id: app.app_id, tenant_key: actor.origin.tenant_key, open_id: actor.person });
      const found = await env.GITHUB_GRANTS.getByName(name).publicRepository(repo).catch(() => "later" as const);
      if (found === "later") return { problem: "repository" };
      if (found === "not_public") return { problem: "not_public" };
      if (typeof found === "object") {
        if ("limited" in found) return { problem: "limited", retryAt: found.retryAt };
        if (typeof repository === "object" && found.id !== repository.id) return { problem: "moved" };
        const own = await actor.unsteered!();
        if (own !== true) return { problem: own === "later" ? "identity" : "withdrawn" };
        person = { name, id: found.id };
      }
    }
  }
  const facts = { visibility: "public" as const, covered: installed, publicContent: true, personal: !!person, unsteered: !!person, member: place.kind === "internal_group" };
  const audit = { repo, place, facts };
  const choice = credentialFor({ kind: "repo.read", tier: "read", repo, route: "/repos/{repo}/…" }, place, facts);
  void shadow(() => {
    const call = actor.callId;
    if (!call) return;
    const identity = "use" in choice ? choice.use === "personal" ? (person ? "personalOAuth" : undefined) : choice.use : undefined;
    observeOrdinary(tool, call, identity, true, "use" in choice && (choice.use !== "personal" || !!person) ? "allow" : "refuse");
  });
  if (!("use" in choice)) return { problem: "identity" };
  if (choice.use === "personal") return person ? { use: "personal", ...person, audit } : { problem: "identity" };
  return { use: choice.use, audit };
}
