import type { Env } from "../env";
import type { Continuation } from "../brain/requests";
import { grantName, redirectUri, setUp } from "./github-grant";
import { openForVisit, sealForVisit } from "./link-token";
import { publicAuthEnabled } from "../public-authorization";

export const githubPublicAuthorization = {
  service: "GitHub",
  accepts(wait: Continuation) {
    const auth = /^github\|auth\|([0-9a-f]{64})\|([\w-]{20,100})$/.exec(wait.condition);
    return !!auth && !JSON.parse(wait.events).githubOperation && wait.subject === auth[1] && wait.interaction === `github.${auth[1]}.${auth[2]}`;
  },
  configured(env: Env) {
    return setUp(env);
  },
  async link(env: Env, brain: string, entry: string) {
    const sealed = await sealForVisit(env, "public-card:" + entry, brain);
    const route = sealed.replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
    return new URL(`public/${route}/${entry}`, redirectUri(env)).href;
  },
  async visit(
    env: Env,
    wait: Continuation,
    entry: string,
    who: { tenant: string; chat_app_id: string; tenant_key: string; open_id: string },
    labels: { person: string; chat: string },
  ) {
    const name = await grantName(who);
    if (name !== wait.subject) return;
    return env.GITHUB_GRANTS.getByName(name).publicVisit(name, wait.interaction.split(".")[2], entry, who, labels.person, labels.chat, wait.until);
  },
  credential(env: Env, subject: string) {
    return env.GITHUB_GRANTS.getByName(subject);
  },
};

/** Authenticated ciphertext identifies a named Brain without exposing the group or a private invitation. */
export async function publicAuthorizationLink(env: Env, route: string, entry: string) {
  if (!publicAuthEnabled(env) || !/^[A-Za-z0-9_-]{38,1024}$/.test(route) || !/^[0-9a-f-]{36}$/.test(entry)) return new Response(null, { status: 404 });
  let name: string;
  try {
    name = await openForVisit(env, "public-card:" + entry, route.replaceAll("-", "+").replaceAll("_", "/"));
  } catch {
    return new Response(null, { status: 404 });
  }
  const location = await env.BRAIN.getByName(name).openPublicAuthorization(entry);
  return location
    ? new Response(null, { status: 302, headers: { location, "cache-control": "no-store", "referrer-policy": "no-referrer" } })
    : new Response("这张授权卡片已失效或无法核实提问人。", {
        status: 410,
        headers: { "cache-control": "no-store", "content-type": "text/plain; charset=utf-8" },
      });
}
