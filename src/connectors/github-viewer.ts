import type { ViewerIdentity } from "../person-identity";
import type { Entry } from "./declarations";
import type { Env } from "../env";
import type { Scope } from "../events";
import { standsInChat } from "./feishu-docs";
import { registry } from "../registry";

// The Feishu realm is the JSON tuple [chat app, organization]. Both participate in
// the legacy grant key. An open id has meaning only inside that exact entry realm.
export function githubEntry(tenant: string, entry: Entry | null) {
  if (entry?.issuer !== "feishu") return;
  try {
    const realm = JSON.parse(entry.realm) as unknown;
    if (Array.isArray(realm) && entry.realm === JSON.stringify(realm) && realm.length === 2 && realm.every(x => typeof x === "string" && x.trim().length > 0))
      return { tenant, chat_app_id: realm[0] as string, tenant_key: realm[1] as string, open_id: entry.subject };
  } catch { /* Other realm codecs have no current GitHub grant. */ }
}
export async function verifiedGithubEntry(env: Env, tenant: string, entry: Entry | null) {
  const who = githubEntry(tenant, entry);
  return who && (await registry(env).feishuApp(who.chat_app_id))?.tenant === tenant ? who : undefined;
}

/** Stage A uses only group places where the linked chat member still has access. */
export async function linkedGroupVisible(env: Env, scope: Scope, who: ReturnType<typeof githubEntry>) {
  if (!who || scope.tenant !== who.tenant || scope.kind !== "chat") return false;
  const standing = await standsInChat(env, who.chat_app_id, scope.id, who.open_id, who.tenant_key);
  if (standing === "unknown") throw new Error("Group membership is temporarily unavailable");
  return standing === "yes";
}

/** Workflow and dependency lists expose a place's id, name and recent turns.
 * Knowing a specific run id confers no right to discover the containing private place. */
export function workflowPlaceVisible(
  env: Env, scope: Scope, viewer: ViewerIdentity, who: ReturnType<typeof githubEntry>, admin: boolean,
): boolean | Promise<boolean> {
  if (!viewer.entry) return false;
  if (scope.kind === "user") {
    const actual = viewer.entry;
    if (actual?.issuer === "web") return actual.realm === scope.tenant && actual.subject === scope.id;
    return actual?.issuer === "feishu" && !!who && who.tenant === scope.tenant && who.open_id === scope.id;
  }
  return !viewer.linked || admin || linkedGroupVisible(env, scope, who);
}
