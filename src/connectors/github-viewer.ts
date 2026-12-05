import type { Entry } from "./declarations";
import type { Env } from "../env";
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
