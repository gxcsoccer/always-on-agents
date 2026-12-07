import { API } from "./connectors/feishu-api";
import type { PageCallBudget } from "./channel-directory-budget";
import type { Env } from "./env";
import { registry } from "./registry";

/** Only display names survive this request. Every caller must first prove membership for the current page. */
export class GroupSenderNames {
  private names = new Map<string, { value: string; until: number }>();

  /**
   * `chat`, where the senders spoke in one group: names are read from that group's member list, which
   * says each member's organisation. Feishu's user lookup does not, so without a group a name is shown
   * only where the lookup states the organisation.
   */
  async forPage(env: Env, tenant: string, realm: string, senders: string[], budget: Pick<PageCallBudget, "tryOptionalRead">, chat?: string) {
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
      if (!name || name.length > 120 || /[\p{Cc}\p{Cf}@]/u.test(name) || /(?:ou_|on_|oc_|cli_)[a-z0-9_-]+/i.test(name) ||
          [tenant, app, org, id, ...others].includes(name)) return;
      if (this.names.size >= 512) this.names.delete(this.names.keys().next().value!);
      this.names.set(key, {value: name, until: Date.now() + 300_000});
      result.set(id, name);
    };
    if (chat) {
      const wanted = new Map(missing.map(({ id, key }) => [id, key]));
      let page = "";
      try {
        // Each page is an optional read: a large group may leave some senders unnamed.
        for (let pages = 0; pages < 5 && wanted.size && budget.tryOptionalRead(); pages++) {
          const response = await fetch(API + "/im/v1/chats/" + encodeURIComponent(chat) + "/members?" + new URLSearchParams({
            member_id_type: "open_id", page_size: "100", ...(page ? { page_token: page } : {}),
          }), { headers: { authorization: "Bearer " + token }, redirect: "manual", signal: AbortSignal.timeout(2000) });
          if (!response.ok) break;
          const {code, data} = await response.json<{code: number; data?: {
            items?: { member_id?: string; member_id_type?: string; name?: string; tenant_key?: string }[]; has_more?: boolean; page_token?: string;
          }}>();
          if (code !== 0 || !Array.isArray(data?.items)) break;
          for (const member of data.items) {
            const id = member.member_id, key = id && wanted.get(id);
            if (!key || member.member_id_type !== "open_id" || member.tenant_key !== org) continue;
            wanted.delete(id);
            keep(id, key, member.name?.trim() ?? "", []);
          }
          if (data.has_more !== true || !data.page_token) break;
          page = data.page_token;
        }
      } catch { /* Messages remain readable using the generic sender. */ }
      return result;
    }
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
