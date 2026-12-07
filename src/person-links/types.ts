import type { Env } from "../env";
import type { Entry } from "../connectors/declarations";

/** An explicit per-agent allowlist. Unset (including in production) means no link storage or lookup. */
export function linkingEnabled(env: Pick<Env, "PERSON_IDENTITY_LINKING">, tenant: string): boolean {
  return !!tenant && (env.PERSON_IDENTITY_LINKING ?? "").split(/[\s,]+/).includes(tenant);
}

export function historyEnabled(env: Env, tenant: string): boolean {
  return linkingEnabled(env, tenant) && (env.PERSON_IDENTITY_HISTORY ?? "").split(/[\s,]+/).includes(tenant);
}

export type ChatPerson = { app: string; org: string; subject: string };
export function chatEntry(who: ChatPerson): Entry {
  return { issuer: "feishu", realm: JSON.stringify([who.app, who.org]), subject: who.subject };
}

export const encodeChat = (p: ChatPerson) => JSON.stringify([p.app,p.org,p.subject]);
export function decodeChat(key: string): ChatPerson {
  const [app,org,subject] = JSON.parse(key);
  return {app,org,subject};
}
