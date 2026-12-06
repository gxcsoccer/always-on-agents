import type { Env } from "../env";
import { isOn } from "../connectors/off";
import { IdentityOAuthState } from "./oauth-state";
import { IdentityTokenKeys } from "./oauth-keys";
import { pinnedOrganization } from "./oauth-installation";
import { identify, identityAuthorize } from "./oauth-provider";
import { liveChatName } from "./directory";
import { encodeChat, decodeChat, linkingEnabled } from "./types";
import type { PersonLinks } from "./store";

export const callbackPath = "/v1/identity/feishu/oauth/callback";
export const refusalText = {
  expired: "这次关联请求已过期。",
  session: "请在发起关联的浏览器会话中打开账号设置。",
  organization: "这个聊天账号无法用于当前工作台。",
  conflict: "这个聊天账号暂时无法关联。",
  not_ready: "暂时无法关联，请稍后重试。",
} as const;
type Reason = keyof typeof refusalText;
const refuse = (error: Reason) => ({ ok: false as const, error });
type App = { app_id: string; app_secret: string };
type Proof = {
  generation: number;
  person_key: string;
  tenant: string;
  web: string;
  session: string;
  app: string;
  org: string;
  chat: string;
  name: string;
  attempt: string;
  status: string;
  expires: number;
};
export function redirectUri(env: Pick<Env, "PUBLIC_ORIGIN">) {
  try {
    const u = new URL(env.PUBLIC_ORIGIN ?? "");
    return u.protocol === "https:" && u.origin === env.PUBLIC_ORIGIN?.replace(/\/$/, "")
      ? u.origin + callbackPath
      : null;
  } catch {
    return null;
  }
}

/** Private to the Registry. The RPC façade returns only browser-safe actions or presentation data. */
export class IdentityOAuth {
  private sql: SqlStorage;
  private attempts: IdentityOAuthState;
  constructor(
    private storage: DurableObjectStorage,
    private env: Env,
    private links: PersonLinks,
  ) {
    this.sql = storage.sql;
    this.attempts = new IdentityOAuthState(storage, env);
  }
  private live(tenant: string) {
    return isOn(this.env, "feishu") && linkingEnabled(this.env, tenant);
  }
  private prepare() {
    this.sql.exec(`CREATE TABLE IF NOT EXISTS person_oauth_credentials(
      generation INTEGER PRIMARY KEY,person_key TEXT NOT NULL,tenant TEXT NOT NULL,web TEXT NOT NULL,session TEXT NOT NULL,
      app TEXT NOT NULL,org TEXT NOT NULL,chat TEXT NOT NULL,name TEXT NOT NULL,attempt TEXT UNIQUE NOT NULL,
      kid TEXT NOT NULL,sealed TEXT NOT NULL,issued INTEGER NOT NULL,expires INTEGER NOT NULL,due INTEGER NOT NULL,
      status TEXT NOT NULL, tries INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS person_oauth_due ON person_oauth_credentials(status,due);
      CREATE TRIGGER IF NOT EXISTS person_oauth_superseded AFTER UPDATE OF id ON person_oauth_attempts BEGIN
        DELETE FROM person_oauth_credentials WHERE attempt=OLD.id AND status='pending'; END;
      CREATE TRIGGER IF NOT EXISTS person_oauth_erased AFTER DELETE ON person_oauth_attempts BEGIN
        DELETE FROM person_oauth_credentials WHERE attempt=OLD.id AND status='pending'; END;
      CREATE TRIGGER IF NOT EXISTS person_oauth_unlinked AFTER UPDATE OF generation ON person_links BEGIN
        DELETE FROM person_oauth_credentials WHERE generation=OLD.generation;
        DELETE FROM person_oauth_attempts WHERE tenant=OLD.tenant AND web=OLD.web; END;
      CREATE TRIGGER IF NOT EXISTS person_oauth_erased_link AFTER DELETE ON person_links BEGIN
        DELETE FROM person_oauth_credentials WHERE tenant=OLD.tenant AND web=OLD.web;
        DELETE FROM person_oauth_attempts WHERE tenant=OLD.tenant AND web=OLD.web; END;
      CREATE TRIGGER IF NOT EXISTS person_oauth_new_link AFTER INSERT ON person_links BEGIN
        DELETE FROM person_oauth_attempts WHERE tenant=NEW.tenant AND web=NEW.web; END;
      CREATE TRIGGER IF NOT EXISTS person_oauth_org_changed AFTER UPDATE OF identity_org ON feishu_apps
        WHEN OLD.identity_org IS NOT NULL AND OLD.identity_org IS NOT NEW.identity_org BEGIN
        DELETE FROM person_oauth_attempts WHERE tenant=NEW.tenant AND app=NEW.app_id;
        UPDATE person_oauth_credentials SET status='suspended',sealed='',kid='' WHERE tenant=NEW.tenant AND app=NEW.app_id;
      END;`);
  }
  private app(tenant: string, id: string) {
    return this.sql
      .exec<App>(
        "SELECT app_id,app_secret FROM feishu_apps WHERE tenant=? AND app_id=?",
        tenant,
        id,
      )
      .toArray()[0];
  }
  async start(tenant: string, session: string, installation?: string) {
    const redirect = redirectUri(this.env);
    if (!redirect || !this.live(tenant) || !this.links.webUser(tenant, session))
      return refuse("not_ready");
    const apps = this.sql
      .exec<{ app_id: string }>(
        "SELECT app_id FROM feishu_apps WHERE tenant=? AND (? IS NULL OR app_id=?) LIMIT 2",
        tenant,
        installation ?? null,
        installation ?? null,
      )
      .toArray();
    if (apps.length !== 1) return refuse("not_ready");
    const app = apps[0].app_id;
    const org = pinnedOrganization(this.sql, tenant, app);
    if (!org) return refuse("not_ready");
    try {
      await IdentityTokenKeys.load(this.env);
    } catch {
      return refuse("not_ready");
    }
    const attempt = await this.attempts.start(tenant, session, { app, org });
    if (!attempt || pinnedOrganization(this.sql, tenant, app) !== org) return refuse("not_ready");
    this.prepare();
    const params = new URLSearchParams({
      response_type: "code",
      client_id: app,
      redirect_uri: redirect,
      scope: "offline_access",
      state: attempt.state,
      code_challenge: attempt.challenge,
      code_challenge_method: "S256",
    });
    return {
      ok: true as const,
      authorize_url: identityAuthorize + "?" + params,
      expires_at: attempt.expires,
    };
  }

  private current(a: {
    id: string;
    tenant: string;
    session: string;
    web: string;
    app: string;
    org: string;
  }) {
    return (
      this.live(a.tenant) &&
      this.links.webUser(a.tenant, a.session)?.person === a.web &&
      pinnedOrganization(this.sql, a.tenant, a.app) === a.org &&
      !!this.sql
        .exec(
          "SELECT 1 FROM person_oauth_attempts WHERE id=? AND session=? AND expires>? AND verifier IS NULL",
          a.id,
          a.session,
          Date.now(),
        )
        .toArray().length
    );
  }

  async callback(state: string, code: string, session: string) {
    const claim = await this.attempts.claim(state, session);
    if (!claim.ok) return refuse(claim.reason);
    const a = claim.attempt,
      app = this.app(a.tenant, a.app),
      redirect = redirectUri(this.env);
    if (!code || !app || !redirect || !this.current(a)) return refuse("expired");
    try {
      const keys = await IdentityTokenKeys.load(this.env);
      if (!this.current(a)) return refuse("expired");
      const token = await identify(app, { code, verifier: a.verifier, redirect });
      if (token.org !== a.org) return refuse("organization");
      const chat = encodeChat({ app: a.app, org: a.org, subject: token.openId });
      if (!this.current(a)) return refuse("expired");
      if (this.links.oauthConflict(a.tenant, a.web, chat)) return refuse("conflict");
      const { key, generation } = this.links.reserveOAuth(a.tenant, a.web);
      const box = await keys.encrypt(token.refresh, {
        tenant: a.tenant,
        generation,
        purpose: "refresh",
      });
      if (!this.current(a)) return refuse("expired");
      if (this.links.oauthConflict(a.tenant, a.web, chat)) return refuse("conflict");
      this.sql.exec(
        `INSERT INTO person_oauth_credentials(generation,person_key,tenant,web,session,app,org,chat,name,attempt,kid,sealed,issued,expires,due,status)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'pending')`,
        generation,
        key,
        a.tenant,
        a.web,
        session,
        a.app,
        a.org,
        chat,
        token.name,
        a.id,
        box.kid,
        box.value,
        token.issued,
        token.expires,
        Math.floor((token.issued + token.expires) / 2),
      );
      return { ok: true as const, tenant: a.tenant, attempt: a.id };
    } catch {
      return refuse("not_ready");
    }
  }

  async confirm(tenant: string, id: string, session: string, commit: boolean) {
    if (!this.live(tenant) || !this.links.webUser(tenant, session)) return refuse("session");
    if (
      !this.sql
        .exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='person_oauth_credentials'")
        .toArray().length
    )
      return refuse("expired");
    const read = () =>
      this.sql
        .exec<Proof>(
          `SELECT generation,person_key,tenant,web,session,app,org,chat,name,attempt,status,expires
      FROM person_oauth_credentials WHERE tenant=? AND attempt=? AND session=?`,
          tenant,
          id,
          session,
        )
        .toArray()[0];
    const proof = read();
    if (!proof || proof.expires <= Date.now()) return refuse("expired");
    if (
      proof.status === "active" &&
      commit &&
      this.sql
        .exec(
          "SELECT 1 FROM person_links WHERE tenant=? AND web=? AND generation=?",
          tenant,
          proof.web,
          proof.generation,
        )
        .toArray().length
    )
      return { ok: true as const, state: "linked" as const };
    const valid = (p: Proof | undefined) =>
      p?.status === "pending" && p.expires > Date.now() && this.current({ ...p, id });
    if (!valid(proof)) return refuse("expired");
    if (this.links.oauthConflict(tenant, proof.web, proof.chat)) return refuse("conflict");
    if (!commit)
      return {
        ok: true as const,
        state: "confirmation" as const,
        web_account: this.links.webUser(tenant, session)!.email,
        chat_account: proof.name,
        channel: "feishu",
        scope: ["authorizations", "workflows"] as const,
        private_history: false as const,
      };
    let name: string | null;
    try {
      name = await liveChatName(this.env, decodeChat(proof.chat));
    } catch {
      return refuse("not_ready");
    }
    if (!name) return refuse("not_ready");
    return this.storage.transactionSync(() => {
      if (!valid(read())) return refuse("expired");
      if (this.links.oauthConflict(tenant, proof.web, proof.chat)) return refuse("conflict");
      this.sql.exec(
        "UPDATE person_oauth_credentials SET status='active' WHERE generation=?",
        proof.generation,
      );
      this.links.activateOAuth(
        tenant,
        proof.web,
        proof.person_key,
        proof.chat,
        proof.name,
        proof.generation,
      );
      return { ok: true as const, state: "linked" as const };
    });
  }
}
