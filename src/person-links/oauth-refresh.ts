import type { Env } from "../env";
import { IdentityTokenKeys } from "./oauth-keys";
import { identify, ProviderFailure } from "./oauth-provider";
import type { PersonLinks } from "./store";
import { decodeChat, linkingEnabled } from "./types";
import { LINK_LIFETIME } from "./flow-types";
import { isOn } from "../connectors/off";

type Row = {
  tenant: string;
  web: string;
  generation: number;
  app: string;
  org: string;
  chat: string;
  status: string;
  due: number;
  expires: number;
  tries: number;
  kid: string;
  sealed: string;
};
const timeout = 60_000;

export class IdentityRenewal {
  private sql: SqlStorage;
  private flights = new Map<number, Promise<boolean>>();
  constructor(
    private storage: DurableObjectStorage,
    private env: Env,
    private links: PersonLinks,
    private wake: (at: number) => Promise<void>,
  ) {
    this.sql = storage.sql;
  }
  private installed() {
    return (
      this.sql
        .exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='person_oauth_credentials'")
        .toArray().length > 0
    );
  }
  private credential(tenant: string, generation: number) {
    return this.sql
      .exec<Row>(
        `SELECT tenant,web,generation,app,org,chat,status,due,expires,tries,kid,sealed FROM person_oauth_credentials
      WHERE tenant=? AND generation=?`,
        tenant,
        generation,
      )
      .toArray()[0];
  }
  private eligible(r: Row) {
    return this.sql
      .exec<{ app_id: string; app_secret: string }>(
        `SELECT f.app_id,f.app_secret FROM person_links l
      JOIN web_accounts a ON a.person=l.web JOIN web_members m ON m.sub=a.sub AND m.tenant=l.tenant
      JOIN feishu_apps f ON f.app_id=? AND f.tenant=l.tenant AND f.identity_org=?
      WHERE l.tenant=? AND l.web=? AND l.generation=? AND l.chat=?`,
        r.app,
        r.org,
        r.tenant,
        r.web,
        r.generation,
        r.chat,
      )
      .toArray()[0];
  }
  private async suspend(r: Pick<Row, "tenant" | "web" | "generation">) {
    if (this.credential(r.tenant, r.generation)?.status === "quarantined") return false;
    this.storage.transactionSync(() => this.links.suspendOAuth(r.tenant, r.web, r.generation));
    await this.wake(Date.now());
    return false;
  }
  private async retry(r: Row) {
    const tries = r.tries + 1,
      due = Date.now() + 30_000 * 2 ** r.tries;
    if (tries > 3 || due >= r.expires) return this.suspend(r);
    this.sql.exec(
      "UPDATE person_oauth_credentials SET status='retry',due=?,tries=? WHERE generation=? AND status='refreshing'",
      due,
      tries,
      r.generation,
    );
    await this.wake(due);
    return false;
  }
  /** Both alarm and read path join this flight. After an eviction a durable in-flight marker prevents a second send. */
  async current(tenant: string, generation: number): Promise<boolean> {
    if (!linkingEnabled(this.env, tenant) || !isOn(this.env, "feishu")) return false;
    const link = this.sql
      .exec<{ web: string; oauth: number }>(
        "SELECT web,oauth FROM person_links WHERE tenant=? AND generation=? AND chat IS NOT NULL",
        tenant,
        generation,
      )
      .toArray()[0];
    if (!link) return false;
    if (!link.oauth) return true;
    if (!this.installed()) return false;
    const flight = this.flights.get(generation);
    if (flight) return flight;
    const r = this.credential(tenant, generation);
    if (!r) return this.suspend({ tenant, web: link.web, generation });
    if (r.status === "quarantined") return false;
    if (r.expires <= Date.now() || r.status === "suspended" || !this.eligible(r))
      return this.suspend(r);
    if (r.due > Date.now()) return r.status === "active";
    if (r.status === "refreshing") return this.suspend(r);
    if (r.status !== "active" && r.status !== "retry") return false;
    const work = this.rotate(r).finally(() => this.flights.delete(generation));
    this.flights.set(generation, work);
    return work;
  }
  private async rotate(r: Row) {
    const deadline = Date.now() + timeout;
    this.sql.exec(
      "UPDATE person_oauth_credentials SET status='refreshing',due=? WHERE generation=?",
      deadline,
      r.generation,
    );
    await this.wake(deadline);
    const binding = {
      tenant: r.tenant,
      web: r.web,
      generation: r.generation,
      purpose: "refresh" as const,
    };
    try {
      const keys = await IdentityTokenKeys.load(this.env);
      const secret = await keys.decrypt({ kid: r.kid, value: r.sealed }, binding);
      const chat = decodeChat(r.chat);
      const app = this.eligible(r);
      if (
        !app ||
        this.credential(r.tenant, r.generation)?.status !== "refreshing" ||
        r.expires <= Date.now()
      )
        return this.suspend(r);
      const fresh = await identify(app, { refresh: secret });
      if (fresh.openId !== chat.subject || fresh.org !== r.org) return this.suspend(r);
      const box = await keys.encrypt(fresh.refresh, binding);
      if (!this.eligible(r)) return this.suspend(r);
      const due = Math.floor((fresh.issued + fresh.expires) / 2);
      const updated =
        this.sql
          .exec(
            `UPDATE person_oauth_credentials SET kid=?,sealed=?,issued=?,expires=?,due=?,status='active',tries=0
        WHERE generation=? AND status='refreshing' RETURNING generation`,
            box.kid,
            box.value,
            fresh.issued,
            fresh.expires,
            due,
            r.generation,
          )
          .toArray().length === 1;
      if (updated) await this.wake(due);
      return updated;
    } catch (e) {
      if (e instanceof ProviderFailure && e.reason === "retry") return this.retry(r);
      return this.suspend(r);
    }
  }

  /** Match only this installation and identity. Older event deliveries cannot revoke a later consent. */
  async withdraw(tenant: string, chat: string, at: number, refresh: boolean) {
    if (!this.installed()) return;
    const now = Date.now(),
      { app, org } = decodeChat(chat);
    if (refresh && at + LINK_LIFETIME >= now)
      this.sql.exec(
        `INSERT INTO person_oauth_withdrawals
      SELECT ?,?,? WHERE EXISTS (SELECT 1 FROM person_oauth_attempts WHERE tenant=? AND app=? AND org=? AND expires>?)
      ON CONFLICT(tenant,chat) DO UPDATE SET at=max(at,excluded.at)`,
        tenant,
        chat,
        at,
        tenant,
        app,
        org,
        now,
      );
    this.storage.transactionSync(() => {
      const rows = this.sql
        .exec<{ web: string; generation: number; status: string; attempt: string }>(
          "SELECT web,generation,status,attempt FROM person_oauth_credentials WHERE tenant=? AND chat=? AND authorized<=?",
          tenant,
          chat,
          at,
        )
        .toArray();
      for (const r of rows) {
        if (r.status === "pending")
          this.sql.exec("DELETE FROM person_oauth_attempts WHERE id=?", r.attempt);
        else if (refresh) this.links.suspendOAuth(tenant, r.web, r.generation);
        else
          this.sql.exec(
            "UPDATE person_oauth_credentials SET due=min(due,?) WHERE generation=? AND status='active'",
            Date.now(),
            r.generation,
          );
      }
    });
    await this.wake(Date.now());
  }
  async due() {
    if (!this.installed()) return null;
    const enabled = JSON.stringify(
      (this.env.PERSON_IDENTITY_LINKING ?? "").split(/[\s,]+/).filter(Boolean),
    );
    this.sql.exec("DELETE FROM person_oauth_withdrawals WHERE at<=?", Date.now() - LINK_LIFETIME);
    const cleanup = this.sql
      .exec<{ at: number | null }>(
        "SELECT min(at)+? AS at FROM person_oauth_withdrawals",
        LINK_LIFETIME,
      )
      .one().at;
    if (!isOn(this.env, "feishu") || enabled === "[]") return cleanup;
    for (const r of this.sql
      .exec<{ tenant: string; generation: number }>(
        `SELECT tenant,generation FROM person_oauth_credentials
      WHERE tenant IN (SELECT value FROM json_each(?)) AND status IN ('active','retry','refreshing','suspended') AND (due<=? OR status='suspended')
      ORDER BY due LIMIT 12`,
        enabled,
        Date.now(),
      )
      .toArray())
      await this.current(r.tenant, r.generation);
    return this.sql
      .exec<{ at: number | null }>(
        `SELECT min(at) AS at FROM (
      SELECT ? AS at UNION ALL
      SELECT min(CASE WHEN status='suspended' THEN 0 ELSE due END) FROM person_oauth_credentials
      WHERE status IN ('active','retry','refreshing','suspended') AND tenant IN (SELECT value FROM json_each(?)))`,
        cleanup,
        enabled,
      )
      .one().at;
  }
}
