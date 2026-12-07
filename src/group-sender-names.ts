import { API } from "./connectors/feishu-api";
import type { GroupMember, PageCallBudget } from "./channel-directory-budget";
import type { Env } from "./env";
import { registry } from "./registry";

/** Only display names survive this request. Every caller must first prove membership for the current page. */
export class GroupSenderNames {
  private names = new Map<string, { value: string; until: number }>();

  /** Feishu's user lookup does not state the organisation, so a name is shown only where it does. */
  async forPage(env: Env, tenant: string, realm: string, senders: string[], budget: Pick<PageCallBudget, "tryOptionalRead">) {
    const result = new Map<string, string>();
    const [app, org] = JSON.parse(realm) as [string, string];
    const missing: { id: string; key: string }[] = [];
    for (const id of new Set(senders)) {
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) continue;
      const key = JSON.stringify([tenant, app, org, id]), cached = this.names.get(key);
      if (cached && cached.until > Date.now()) result.set(id, cached.value);
      else missing.push({ id, key });
    }
    if (!missing.length) return result;
    const installation = await registry(env).feishuApp(app).catch(() => null);
    if (installation?.tenant !== tenant || !installation.token || (installation.token_expires_at ?? 0) <= Date.now()) return result;
    const token = installation.token;
    const keep = (id: string, key: string, name: string, others: (string | undefined)[]) => {
      if (!shownName(name, [tenant, app, org, id, ...others])) return;
      if (this.names.size >= 512) this.names.delete(this.names.keys().next().value!);
      this.names.set(key, {value: name, until: Date.now() + 300_000});
      result.set(id, name);
    };
    await Promise.all(missing.map(async ({ id, key }) => {
      try {
        // An optional name can only consume a spare physical call. It cannot make the page retry.
        if (!budget.tryOptionalRead()) return;
        const response = await fetch(API + "/contact/v3/users/" + encodeURIComponent(id) + "?user_id_type=open_id", {
          headers: { authorization: "Bearer " + token }, redirect: "manual", signal: AbortSignal.timeout(2000),
        });
        if (!response.ok) return;
        const {code, data} = await response.json<{code: number; data?: {user?: {
          open_id?: string; tenant_key?: string; user_id?: string; union_id?: string; name?: string;
        }}}>();
        const user = data?.user;
        if (code !== 0 || !user || user.open_id !== id || user.tenant_key !== org) return;
        keep(id, key, user.name?.trim() ?? "", [user.user_id, user.union_id]);
      } catch { /* The message remains readable using the generic sender. */ }
    }));
    return result;
  }
}

/**
 * Names for a group page's senders, from the member list the page's membership check just read:
 * only members of the group now, of the installation's organisation, by open_id. A sender who left,
 * or is of another organisation, stays unnamed. Nothing is kept past the page.
 */
export function memberNames(members: GroupMember[], senders: string[], tenant: string, realm: string) {
  const [app, org] = JSON.parse(realm) as [string, string];
  const wanted = new Set(senders), result = new Map<string, string>();
  for (const member of members) {
    const name = member.name.trim();
    if (!member.open || member.org !== org || !wanted.has(member.id) || !shownName(name, [tenant, app, org, member.id])) continue;
    result.set(member.id, name);
  }
  return result;
}

function shownName(name: string, ids: (string | undefined)[]) {
  return !!name && name.length <= 120 && !/[\p{Cc}\p{Cf}@]/u.test(name) && !/(?:ou_|on_|oc_|cli_)[a-z0-9_-]+/i.test(name) && !ids.includes(name);
}
