import type { Env } from "../env";
import { isOn } from "../connectors/off";
import { expireOAuthAttempts, IdentityOAuthState } from "./oauth-state";
import { IdentityTokenKeys } from "./oauth-keys";
import { pinnedOrganization } from "./oauth-installation";
import { identify, identityAuthorize, renewalDue } from "./oauth-provider";
import { encodeChat, linkingEnabled } from "./types";
import type { PersonLinks } from "./store";

export const callbackPath = "/v1/identity/feishu/oauth/callback";
export const refusalText = {
  disabled: "找不到这个页面。",
  expired: "这次关联请求已过期。",
  session: "请在发起关联的浏览器会话中打开账号设置。",
  organization: "这个聊天账号无法用于当前工作台。",
  conflict: "这个聊天账号暂时无法关联。",
  exchange: "飞书未能完成这次验证，请重新关联。",
  limited: "关联请求过于频繁，请稍后再试。",
  not_ready: "这个工作台的聊天渠道还没准备好，请稍后再试。",
} as const;
type Reason = keyof typeof refusalText;
const refuse = (error: Reason) => ({ ok: false as const, error });
/** Which readiness check failed, as a fixed word: no ids, names or secrets, so operators can tell the causes apart. */
const notReady = (why: string) => {
  console.log(JSON.stringify({ identity_link_not_ready: why }));
  // Carried back to the Worker, which logs it where request logs are visible; error responses never include it.
  return { ...refuse("not_ready"), why };
};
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
  avatar: string | null;
  second_name: string | null;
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
      kid TEXT NOT NULL,sealed TEXT NOT NULL,authorized INTEGER NOT NULL,issued INTEGER NOT NULL,expires INTEGER NOT NULL,due INTEGER NOT NULL,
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
`);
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
  /** Whether this deployment could start linking at all: only server configuration, nothing about the person. */
  async configured(tenant: string): Promise<boolean> {
    if (!redirectUri(this.env) || !this.live(tenant)) return false;
    const apps = this.sql
      .exec<{ app_id: string }>("SELECT app_id FROM feishu_apps WHERE tenant=? LIMIT 2", tenant)
      .toArray();
    if (apps.length !== 1 || !pinnedOrganization(this.sql, tenant, apps[0].app_id)) return false;
    try {
      await IdentityTokenKeys.load(this.env);
    } catch {
      return false;
    }
    return true;
  }
  async start(tenant: string, session: string, installation?: string) {
    const redirect = redirectUri(this.env);
    if (!redirect) return notReady("no_redirect");
    if (!this.live(tenant)) return notReady("switched_off");
    const owner = this.links.webUser(tenant, session);
    if (!owner) return notReady("no_web_member");
    if (!this.links.oauthRate("start", session, tenant)) return refuse("limited");
    const apps = this.sql
      .exec<{ app_id: string }>(
        "SELECT app_id FROM feishu_apps WHERE tenant=? AND (? IS NULL OR app_id=?) LIMIT 2",
        tenant,
        installation ?? null,
        installation ?? null,
      )
      .toArray();
    if (apps.length !== 1) return notReady(apps.length ? "several_apps" : "no_app");
    const app = apps[0].app_id;
    const org = pinnedOrganization(this.sql, tenant, app);
    if (!org) return notReady(org === "" ? "organization_conflict" : "organization_unknown");
    // Retiring an old generation also invalidates attempts. Do it before issuing the new one.
    this.links.retireUnrenewableOAuth(tenant, owner.person);
    try {
      await IdentityTokenKeys.load(this.env);
    } catch {
      return notReady("keys_unavailable");
    }
    const attempt = await this.attempts.start(tenant, session, { app, org });
    if (!attempt) return notReady("attempt_refused");
    if (pinnedOrganization(this.sql, tenant, app) !== org) return notReady("organization_changed");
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
    if (!this.links.oauthRate("callback", session)) return refuse("limited");
    const claim = await this.attempts.claim(state, session);
    if (!claim.ok) return refuse(claim.reason);
    const a = claim.attempt,
      app = this.app(a.tenant, a.app),
      redirect = redirectUri(this.env);
    const failed = (reason: Reason) => ({
      ...refuse(reason),
      tenant: this.links.webUser(a.tenant, session)?.person === a.web ? a.tenant : undefined,
    });
    if (!code || !app || !redirect || !this.current(a)) return failed("expired");
    try {
      const keys = await IdentityTokenKeys.load(this.env);
      if (!this.current(a)) return failed("expired");
      const token = await identify(app, { code, verifier: a.verifier, redirect });
      if (token.org !== a.org) return failed("organization");
      const chat = encodeChat({ app: a.app, org: a.org, subject: token.openId });
      if (!this.current(a)) return failed("expired");
      if (this.links.oauthConflict(a.tenant, a.web, chat)) return failed("conflict");
      const { key, generation } = this.links.reserveOAuth(a.tenant, a.web);
      const box = await keys.encrypt(token.refresh, {
        tenant: a.tenant,
        web: a.web,
        generation,
        purpose: "refresh",
      });
      if (!this.current(a)) return failed("expired");
      if (this.links.oauthConflict(a.tenant, a.web, chat)) return failed("conflict");
      if (
        this.sql
          .exec(
            "SELECT 1 FROM person_oauth_withdrawals WHERE tenant=? AND chat=? AND at>=?",
            a.tenant,
            chat,
            token.issued,
          )
          .toArray().length
      )
        return failed("expired");
      this.sql.exec(
        `INSERT INTO person_oauth_credentials(generation,person_key,tenant,web,session,app,org,chat,name,attempt,kid,sealed,issued,expires,due,authorized,status)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'pending')`,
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
        renewalDue(token.issued, token.expires),
        token.issued,
      );
      this.sql.exec(
        "UPDATE person_oauth_attempts SET avatar=?,second_name=? WHERE id=?",
        token.avatar,
        token.secondName,
        a.id,
      );
      return { ok: true as const, tenant: a.tenant, attempt: a.id };
    } catch {
      return failed("exchange");
    }
  }

  cancel(tenant: string, id: string, session: string) {
    const user = this.links.webUser(tenant, session);
    if (!this.live(tenant) || !user) return refuse("session");
    this.sql.exec(
      "DELETE FROM person_oauth_attempts WHERE id=? AND tenant=? AND web=? AND session=?",
      id,
      tenant,
      user.person,
      session,
    );
    return { ok: true as const, state: "cancelled" as const };
  }

  async confirm(tenant: string, id: string, session: string, commit: boolean) {
    if (!this.live(tenant) || !this.links.webUser(tenant, session)) return refuse("session");
    if (
      !this.sql
        .exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='person_oauth_credentials'")
        .toArray().length
    )
      return refuse("expired");
    expireOAuthAttempts(this.sql, Date.now());
    const read = () =>
      this.sql
        .exec<Proof>(
          `SELECT c.generation,c.person_key,c.tenant,c.web,c.session,c.app,c.org,c.chat,c.name,c.attempt,c.status,c.expires,a.avatar,a.second_name
      FROM person_oauth_credentials c JOIN person_oauth_attempts a ON a.id=c.attempt WHERE c.tenant=? AND c.attempt=? AND c.session=?`,
          tenant,
          id,
          session,
        )
        .toArray()[0];
    const proof = read();
    if (!proof || proof.expires <= Date.now()) return refuse("expired");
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
        chat_second_name: proof.second_name,
        chat_avatar_url: proof.avatar,
        channel: "feishu",
        scope: ["authorizations", "workflows"] as const,
        private_history: false as const,
      };
    return this.storage.transactionSync(() => {
      if (!valid(read())) return refuse("expired");
      if (this.links.oauthConflict(tenant, proof.web, proof.chat)) return refuse("conflict");
      this.sql.exec(
        "UPDATE person_oauth_credentials SET status='active',session='' WHERE generation=?",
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
