import type { Env } from "../env";
import { challengeOf, random } from "../oauth-crypto";
import { digest } from "../web/accounts";
import { LINK_LIFETIME } from "./flow-types";
import { linkingEnabled } from "./types";

export type Installation = { app: string; org: string };
type Attempt = {
  id: string;
  tenant: string;
  web: string;
  session: string;
  app: string;
  org: string;
  verifier: string | null;
  expires: number;
};
type Claim =
  | { ok: true; attempt: Attempt & { verifier: string } }
  | { ok: false; reason: "expired" | "session" | "disabled" };
const expired = { ok: false, reason: "expired" } as const;

/** Also used by the Registry alarm when the pilot has since been disabled. */
export function expireOAuthAttempts(sql: SqlStorage, now: number): number | null {
  if (!sql.exec("SELECT 1 FROM sqlite_master WHERE name='person_oauth_attempts'").toArray().length)
    return null;
  sql.exec("DELETE FROM person_oauth_attempts WHERE expires<=?", now);
  return sql
    .exec<{ at: number | null }>("SELECT MIN(expires) AS at FROM person_oauth_attempts")
    .one().at;
}

/** Registry-only. Session is a verified cookie digest and installation is chosen server-side. */
export class IdentityOAuthState {
  constructor(
    private storage: DurableObjectStorage,
    private env: Pick<Env, "PERSON_IDENTITY_LINKING">,
  ) {}

  private member(tenant: string, session: string, app: string, now: number) {
    return this.storage.sql
      .exec<{ person: string }>(
        `SELECT a.person FROM web_sessions s
      JOIN web_accounts a ON a.sub=s.sub JOIN web_members m ON m.sub=a.sub AND m.tenant=?
      JOIN feishu_apps f ON f.tenant=m.tenant AND f.app_id=? WHERE s.hash=? AND s.expires>?`,
        tenant,
        app,
        session,
        now,
      )
      .toArray()[0]?.person;
  }

  async start(tenant: string, session: string, installation: Installation) {
    if (!linkingEnabled(this.env, tenant) || !installation.org || !installation.app) return null;
    const state = random(32),
      verifier = random(48);
    const [hash, challenge] = await Promise.all([digest(state), challengeOf(verifier)]);
    return this.storage.transactionSync(() => {
      const now = Date.now();
      const web = this.member(tenant, session, installation.app, now);
      if (!web) return null;
      this.storage.sql.exec("DELETE FROM person_oauth_attempts WHERE expires<=?", now);
      const expires = now + LINK_LIFETIME;
      this.storage.sql.exec(
        `INSERT INTO person_oauth_attempts(id,state_hash,tenant,web,session,app,org,verifier,expires)
        VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(tenant,web) DO UPDATE SET id=excluded.id,state_hash=excluded.state_hash,
        session=excluded.session,app=excluded.app,org=excluded.org,verifier=excluded.verifier,expires=excluded.expires`,
        crypto.randomUUID(),
        hash,
        tenant,
        web,
        session,
        installation.app,
        installation.org,
        verifier,
        expires,
      );
      return { state, challenge, expires };
    });
  }

  async claim(state: string, session: string): Promise<Claim> {
    if (!/^[A-Za-z0-9_-]{43}$/.test(state)) return expired;
    const hash = await digest(state);
    const sql = this.storage.sql;
    return this.storage.transactionSync(() => {
      if (
        !sql
          .exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='person_oauth_attempts'")
          .toArray().length
      )
        return expired;
      const now = Date.now();
      expireOAuthAttempts(sql, now);
      const a = sql
        .exec<Attempt>(
          "SELECT id,tenant,web,session,app,org,verifier,expires FROM person_oauth_attempts WHERE state_hash=?",
          hash,
        )
        .toArray()[0];
      if (a && !linkingEnabled(this.env, a.tenant)) return { ok: false, reason: "disabled" };
      if (!a?.verifier || a.expires <= now) return expired;
      if (a.session !== session || this.member(a.tenant, session, a.app, now) !== a.web)
        return { ok: false, reason: "session" };
      // Keep the attempt id until confirmation. Removing the verifier makes the provider exchange one-shot.
      sql.exec("UPDATE person_oauth_attempts SET verifier=NULL WHERE id=?", a.id);
      return { ok: true, attempt: { ...a, verifier: a.verifier } };
    });
  }
}
