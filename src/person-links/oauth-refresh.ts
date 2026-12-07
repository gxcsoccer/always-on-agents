import type { Env } from "../env";
import { IdentityTokenKeys } from "./oauth-keys";
import { identify, ProviderFailure, renewalDue } from "./oauth-provider";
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
export const scheduledRenewal = "status IN ('active','retry','refreshing','key_unavailable')";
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
      .exec<{ app_id: string; app_secret: string; oauth_v2: number | null }>(
        `SELECT f.app_id,f.app_secret,f.oauth_v2 FROM person_links l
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
  private async delay(r: Row, keyUnavailable = false) {
    const latest = this.credential(r.tenant, r.generation);
    if (latest?.status !== "refreshing") return false;
    const now = Date.now();
    if (latest.expires <= now) return this.suspend(latest);
    // Three quick retries, then one probe per hour. Nothing extends the provider's expiry.
    const interval = keyUnavailable ? 300_000 : latest.tries >= 3 ? 3_600_000 : 30_000 * 2 ** latest.tries;
    const due = Math.min(latest.expires, now + interval);
    this.sql.exec(
      "UPDATE person_oauth_credentials SET status=?,due=?,tries=? WHERE generation=? AND status='refreshing'",
      keyUnavailable ? "key_unavailable" : "retry", due, keyUnavailable ? latest.tries : Math.min(3, latest.tries + 1), r.generation,
    );
    await this.wake(due);
    return false;
  }
  /** Both alarm and read path join this flight. After an eviction, the persisted watchdog delays the retry. */
  async current(tenant: string, generation: number): Promise<boolean> {
    if (!linkingEnabled(this.env, tenant) || !isOn(this.env, "feishu")) return false;
    const link = this.sql
      .exec<{ web: string; oauth: number }>(
        "SELECT web,oauth FROM person_links WHERE tenant=? AND generation=? AND chat IS NOT NULL",
        tenant,
        generation,
      )
      .toArray()[0];
    if (!link?.oauth) {
      // A superseded generation can survive an older upgrade. It has no renewal work.
      if (this.installed()) this.sql.exec("DELETE FROM person_oauth_credentials WHERE tenant=? AND generation=? AND status<>'pending'",tenant,generation);
      return !!link;
    }
    if (!this.installed()) return false;
    const flight = this.flights.get(generation);
    if (flight) return flight;
    const r = this.credential(tenant, generation);
    if (!r) return this.suspend({ tenant, web: link.web, generation });
    if (r.status === "quarantined") return false;
    if (r.expires <= Date.now() || !this.eligible(r))
      return this.suspend(r);
    if (r.due > Date.now()) return r.status === "active";
    if (r.status === "refreshing") return this.delay(r);
    if (!["active", "retry", "key_unavailable"].includes(r.status)) return false;
    const work = this.rotate(r).finally(() => this.flights.delete(generation));
    this.flights.set(generation, work);
    return work;
  }
  private async rotate(r: Row) {
    const deadline = Math.min(r.expires, Date.now() + timeout);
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
    let keys: IdentityTokenKeys, secret: string;
    try {
      keys = await IdentityTokenKeys.load(this.env);
      if (!keys.has(r.kid)) return this.delay(r, true);
      secret = await keys.decrypt({ kid: r.kid, value: r.sealed }, binding);
    } catch {
      return this.delay(r, true);
    }

    const stillRefreshing = () => this.credential(r.tenant, r.generation)?.status === "refreshing";
    const app = this.eligible(r);
    if (!stillRefreshing() || !app || r.expires <= Date.now()) return this.suspend(r);
    try {
      const fresh = await identify(app, { refresh: secret }, async (rotation) => {
        const box = await keys.encrypt(rotation.refresh, binding);
        if (!this.eligible(r) || !stillRefreshing()) throw new ProviderFailure("invalid");
        // The old token was consumed. Save its replacement even if the subsequent user-info call fails.
        this.sql.exec(
          "UPDATE person_oauth_credentials SET kid=?,sealed=?,issued=?,expires=coalesce(?,expires) WHERE generation=? AND status='refreshing'",
          box.kid, box.value, rotation.issued, rotation.expires, r.generation,
        );
      });
      if (!stillRefreshing() || !this.eligible(r) || fresh.openId !== decodeChat(r.chat).subject ||
          fresh.org !== r.org || fresh.expires <= Date.now()) return this.suspend(r);
      const due = renewalDue(fresh.issued, fresh.expires);
      this.sql.exec("UPDATE person_oauth_credentials SET due=?,status='active',tries=0 WHERE generation=? AND status='refreshing'", due, r.generation);
      await this.wake(due);
      return true;
    } catch (error) {
      if (error instanceof ProviderFailure && error.reason === "invalid") return this.suspend(r);
      return this.delay(r);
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
      WHERE tenant IN (SELECT value FROM json_each(?)) AND ${scheduledRenewal} AND due<=?
      ORDER BY due,generation LIMIT 1`,
        enabled,
        Date.now(),
      )
      .toArray())
      await this.current(r.tenant, r.generation);
    return this.sql
      .exec<{ at: number | null }>(
        `SELECT min(at) AS at FROM (
      SELECT ? AS at UNION ALL
      SELECT min(due) FROM person_oauth_credentials
      WHERE ${scheduledRenewal} AND tenant IN (SELECT value FROM json_each(?)))`,
        cleanup,
        enabled,
      )
      .one().at;
  }
}
