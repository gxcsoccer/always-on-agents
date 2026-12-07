import { cleanOrphanLink, eraseIdentityRows, identityAuditSchema } from "./membership";
import { credentialCurrent } from "./lookup-record";
import type { Entry } from "../connectors/declarations";
import type { WebIdentityResponse } from "../person-identity";
import { digest } from "../web/accounts";
import { encodeChat, decodeChat, chatEntry, type ChatPerson } from "./types";
import {
  LINK_LIFETIME,
  LIMIT_WINDOW,
  MAX_CODE_CANDIDATES,
  newCode,
  normalizeCode,
  problem,
  type ChatAction,
  type LinkPhase,
  type LinkResponse,
  type WebPerson,
} from "./flow-types";

type Attempt = {
  id: string;
  tenant: string;
  web: string;
  session: string;
  chat_ref: string | null;
  state: LinkPhase;
  room: string | null;
  prompt_at: number | null;
  expires: number;
  chat: string | null;
  name: string | null;
  generation: number | null;
};
type Link = {
  tenant: string;
  web: string;
  person_key: string;
  chat: string | null;
  name: string | null;
  generation: number;
  created: number;
  oauth: number;
};
export type Notice = { id: string; tenant: string; target: string; text: string; tries: number; next_at: number };
function mask(email: string) {
  const [local, domain] = email.split("@");
  return (
    (local.length > 2 ? local.slice(0, 2) : "") + "***" + (local.length > 4 ? local.slice(-1) : "") + "@" + domain
  );
}
const missing = () => problem(404, "not_found");

export class PersonLinks {
  private sql: SqlStorage;
  constructor(private storage: DurableObjectStorage) {
    this.sql = storage.sql;
    this.sql
      .exec(`CREATE TABLE IF NOT EXISTS person_link_key (id INTEGER PRIMARY KEY CHECK(id=1), key TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS person_link_attempts (id TEXT PRIMARY KEY, tenant TEXT NOT NULL, web TEXT NOT NULL,
        session TEXT NOT NULL, code TEXT UNIQUE, fingerprint TEXT, state TEXT NOT NULL, expires INTEGER NOT NULL, chat TEXT, room TEXT, prompt_at INTEGER, chat_ref TEXT, name TEXT,
        generation INTEGER, UNIQUE(tenant,web));
      CREATE INDEX IF NOT EXISTS person_link_attempt_chat ON person_link_attempts(tenant,chat,state,expires);
      CREATE INDEX IF NOT EXISTS person_link_attempt_expiry ON person_link_attempts(expires);
      CREATE TABLE IF NOT EXISTS person_links (tenant TEXT NOT NULL, web TEXT NOT NULL, person_key TEXT NOT NULL,
        handle TEXT UNIQUE, chat TEXT, name TEXT, generation INTEGER NOT NULL UNIQUE, created INTEGER NOT NULL, PRIMARY KEY(tenant,web), UNIQUE(tenant,chat));
      ${identityAuditSchema};
      CREATE TABLE IF NOT EXISTS person_link_rates (bucket TEXT PRIMARY KEY, count INTEGER NOT NULL, until_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS person_link_rates_expiry ON person_link_rates(until_at);
      CREATE TABLE IF NOT EXISTS person_link_events (id TEXT PRIMARY KEY, expires INTEGER NOT NULL, pass INTEGER NOT NULL DEFAULT 0, message_ref TEXT);
      CREATE INDEX IF NOT EXISTS person_link_message_ref ON person_link_events(message_ref);
      CREATE INDEX IF NOT EXISTS person_link_event_expiry ON person_link_events(expires);
      CREATE TABLE IF NOT EXISTS person_link_notices (id TEXT PRIMARY KEY, tenant TEXT NOT NULL, target TEXT NOT NULL,
        text TEXT NOT NULL, attempt TEXT, tries INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS person_link_notice_due ON person_link_notices(next_at);`);
    PersonLinks.migrateOAuth(this.sql);
  }
  static migrateOAuth(sql:SqlStorage) {
    if (!sql.exec("SELECT 1 FROM pragma_table_info('person_links') WHERE name='history_key'").toArray().length)
      sql.exec("ALTER TABLE person_links ADD COLUMN history_key TEXT");
    if (!sql.exec("SELECT 1 FROM pragma_table_info('person_links') WHERE name='oauth'").toArray().length) {
      sql.exec("ALTER TABLE person_links ADD COLUMN oauth INTEGER NOT NULL DEFAULT 0");
      if (sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='person_oauth_credentials'").toArray().length)
        sql.exec("UPDATE person_links SET oauth=1 WHERE generation IN (SELECT generation FROM person_oauth_credentials WHERE status!='pending')");
    }
  }
  private first<T extends Record<string, SqlStorageValue>>(q: string, ...args: SqlStorageValue[]): T | undefined {
    return this.sql.exec<T>(q, ...args).toArray()[0];
  }
  webUser(tenant: string, session: string): WebPerson | undefined {
    const user = this.first<{ person: string; email: string }>(
      `SELECT a.person,a.email FROM web_sessions s
      JOIN web_accounts a ON a.sub=s.sub JOIN web_members m ON m.sub=s.sub
      WHERE s.hash=? AND s.expires>? AND m.tenant=?`,
      session,
      Date.now(),
      tenant,
    );
    return user && { ...user, session };
  }
  private chatMember(tenant: string, chat: ChatPerson) {
    return this.first("SELECT 1 FROM feishu_apps WHERE tenant=? AND app_id=?", tenant, chat.app);
  }
  private byWeb(tenant: string, web: string) {
    return this.first<Link>(
      "SELECT * FROM person_links WHERE tenant=? AND web=? AND chat IS NOT NULL",
      tenant,
      web,
    );
  }
  private attempt(tenant: string, web: WebPerson, id?: string) {
    const row = this.first<Attempt>(
      "SELECT * FROM person_link_attempts WHERE tenant=? AND web=? AND session=?",
      tenant,
      web.person,
      web.session,
    );
    return row && (id === undefined || row.id === id) ? row : undefined;
  }
  private codeKey?: Promise<CryptoKey>;
  private signingKey() {
    if (!this.codeKey) {
      this.sql.exec("INSERT OR IGNORE INTO person_link_key VALUES(1,hex(randomblob(32)))");
      const secret = this.first<{ key: string }>("SELECT key FROM person_link_key WHERE id=1")!.key;
      this.codeKey = crypto.subtle
        .importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
        .catch((failure) => {
          this.codeKey = undefined;
          throw failure;
        });
    }
    return this.codeKey;
  }
  private async digestCode(tenant: string, code: string) {
    const key = await this.signingKey();
    const bytes = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(JSON.stringify([tenant, code])));
    return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
  }
  private rate(bucket: string, limit: number, now: number, charge: boolean) {
    const row = this.first<{ count: number; until_at: number }>(
      "SELECT count,until_at FROM person_link_rates WHERE bucket=?",
      bucket,
    );
    const live = row && row.until_at > now ? row : undefined;
    if (live && live.count >= limit) return live.until_at;
    if (charge) {
      const count = (live?.count ?? 0) + 1;
      const until = count === limit ? now + LIMIT_WINDOW : (live?.until_at ?? now + LIMIT_WINDOW);
      this.sql.exec("INSERT OR REPLACE INTO person_link_rates VALUES(?,?,?)", bucket, count, until);
    }
    return null;
  }
  oauthRate(action: "start" | "callback", session:string, tenant?:string) {
    const row=this.first<{person:string}>("SELECT a.person FROM web_sessions s JOIN web_accounts a ON a.sub=s.sub WHERE s.hash=? AND s.expires>?",session,Date.now());
    if (!row) return true; // Unauthenticated callbacks cannot claim an attempt or contact the provider.
    const now=Date.now();
    this.sql.exec("DELETE FROM person_link_rates WHERE until_at<=?",now);
    return !this.rate(JSON.stringify(["oauth",action,tenant ?? "",row.person]),30,now,true) &&
      !this.rate(JSON.stringify(["oauth",action,session]),20,now,true);
  }
  private clean(now: number) {
    this.sql.exec(
      "DELETE FROM person_link_audit WHERE seq IN (SELECT seq FROM person_link_audit WHERE at<=? LIMIT 100)",
      now - 365 * 86400000,
    );
    this.sql.exec(
      "DELETE FROM person_link_rates WHERE bucket IN (SELECT bucket FROM person_link_rates WHERE until_at<=? LIMIT 100)",
      now,
    );
    this.sql.exec(
      "DELETE FROM person_link_events WHERE id IN (SELECT id FROM person_link_events WHERE expires<=? LIMIT 100)",
      now,
    );
    this.sql.exec(
      "DELETE FROM person_link_attempts WHERE id IN (SELECT id FROM person_link_attempts WHERE expires<=? LIMIT 100)",
      now - 86400000,
    );
  }
  async issue(tenant: string, who: WebPerson, ingress: string): Promise<LinkResponse> {
    const code = newCode();
    const hash = await this.digestCode(tenant, code);
    return this.storage.transactionSync(() => {
      const now = Date.now();
      if (!this.webUser(tenant, who.session)) return missing();
      if (this.byWeb(tenant, who.person)) return problem(409, "already_linked");
      this.clean(now);
      const retryAt =
        this.rate(JSON.stringify([tenant, "web", who.person]), 3, now, true) ??
        this.rate(JSON.stringify([tenant, "origin", ingress]), 30, now, true) ??
        this.rate(JSON.stringify([tenant, "issues"]), 100, now, true);
      if (retryAt) return { status: 429, body: { error: "retry_later", retry_at: retryAt } };
      const id = crypto.randomUUID(),
        expires = now + LINK_LIFETIME;
      this.sql.exec("DELETE FROM person_link_attempts WHERE tenant=? AND web=?", tenant, who.person);
      this.sql.exec(
        "INSERT INTO person_link_attempts(id,tenant,web,session,code,fingerprint,state,expires) VALUES(?,?,?,?,?,?,'issued',?)",
        id,
        tenant,
        who.person,
        who.session,
        hash,
        hash,
        expires,
      );
      return { status: 201, body: { attempt: id, code: code.match(/.{4}/g)!.join("-"), expires_at: expires } };
    });
  }
  canRenew(tenant: string, generation: number) {
    return this.first("SELECT 1 FROM sqlite_master WHERE name='person_oauth_credentials'") &&
      this.first(`SELECT 1 FROM person_oauth_credentials c JOIN feishu_apps f
        ON f.app_id=c.app AND f.tenant=c.tenant AND f.identity_org=c.org
        WHERE c.tenant=? AND c.generation=? AND c.expires>? AND c.status IN ('active','refreshing','retry','key_unavailable')`,
        tenant, generation, Date.now());
  }

  retireUnrenewableOAuth(tenant: string, web: string) {
    this.storage.transactionSync(() => {
      const link = this.byWeb(tenant, web);
      if (link?.oauth && !this.canRenew(tenant, link.generation))
        this.suspendOAuth(tenant, web, link.generation);
    });
  }

  historyKey(tenant: string, generation: number): string | null {
    return this.first<{history_key:string|null}>(
      "SELECT history_key FROM person_links WHERE tenant=? AND generation=? AND chat IS NOT NULL", tenant, generation,
    )?.history_key ?? null;
  }
  setHistory(tenant: string, web: string, generation: number, enabled: boolean) {
    // A fresh opt-in gets a fresh cursor key, including after a withdrawal on the same link.
    return this.sql.exec(`UPDATE person_links SET history_key=CASE WHEN ? THEN coalesce(history_key,?) ELSE NULL END
      WHERE tenant=? AND web=? AND generation=? AND chat IS NOT NULL RETURNING generation`,
      Number(enabled),crypto.randomUUID(),tenant,web,generation).toArray().length === 1;
  }
  status(tenant: string, who: WebPerson, offersHistory = false): LinkResponse {
    const link = this.byWeb(tenant, who.person);
    if (link && !credentialCurrent(this.sql,tenant,link.generation)) {
      if (this.canRenew(tenant, link.generation))
        return {status:200, generation:link.generation, body:{linking:"available",link:{state:"temporarily_unconfirmed",display_name:link.name ?? null,linked_at:link.created || null,...(offersHistory && {private_history:!!this.historyKey(tenant,link.generation)})},linked_entry_kinds:[]}};
      return {status:200,generation:link.generation,body:{linking:"available",link:{state:"suspended",reason:"reconnect_required"},linked_entry_kinds:[]}};
    }
    if (link)
      return {
        status: 200,
        generation: link.generation,
        body: {
          linking: "available",
          link: { state: "linked", display_name: link.name!, linked_at: link.created, ...(offersHistory && {private_history: !!this.historyKey(tenant,link.generation)}) },
          linked_entry_kinds: ["feishu"],
        } satisfies WebIdentityResponse,
      };
    if (this.sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='person_oauth_relink'").toArray().length &&
        this.first("SELECT 1 FROM person_oauth_relink WHERE tenant=? AND web=?",tenant,who.person))
      return {status:200,body:{linking:"available",link:{state:"suspended",reason:"reconnect_required"},linked_entry_kinds:[]}};
    const attempt = this.attempt(tenant, who);
    const pending =
      attempt && attempt.expires > Date.now() && ["issued", "claimed_dm", "confirmed_dm"].includes(attempt.state);
    return {
      status: 200,
      body: pending
        ? ({
            linking: "available",
            link: { state: "pending", expires_at: attempt.expires },
            linked_entry_kinds: [],
          } satisfies WebIdentityResponse)
        : ({
            linking: "available",
            link: { state: "none" },
            linked_entry_kinds: [],
          } satisfies WebIdentityResponse),
    };
  }
  challenge(tenant: string, who: WebPerson, id?: string): LinkResponse {
    const a = this.attempt(tenant, who, id);
    if (!a) return missing();
    if (a.state === "linked") return { status: 200, body: { state: "linked" } };
    if (a.expires <= Date.now()) return { status: 410, body: { state: "expired" } };
    if (a.state === "confirmed_dm")
      return {
        status: 200,
        body: { state: "awaiting_browser", display_name: a.name!, attempt: a.id, expires_at: a.expires },
      };
    return {
      status: 200,
      body: {
        state: a.state === "refused" || a.state === "cancelled" ? a.state : "waiting",
        attempt: a.id,
        expires_at: a.expires,
      },
    };
  }
  /** A refusal from the issuing browser consumes both proofs without revealing a peer. */
  cancel(tenant: string, who: WebPerson, id: string): LinkResponse {
    return this.storage.transactionSync(() => {
      const a = this.attempt(tenant, who, id);
      if (!a) return missing();
      if (a.state === "linked") return problem(409, "already_linked");
      if (a.expires <= Date.now()) return problem(410, "expired");
      this.sql.exec(
        "UPDATE person_link_attempts SET state='cancelled',code=NULL,chat=NULL,name=NULL WHERE id=?",
        id,
      );
      return { status: 200, body: { state: "cancelled" } };
    });
  }
  claimedBy(tenant: string, who: ChatPerson, id: string) {
    const a = this.first<Attempt>(
      "SELECT * FROM person_link_attempts WHERE id=? AND tenant=? AND chat=? AND state='claimed_dm' AND prompt_at IS NOT NULL AND expires>?",
      id,
      tenant,
      encodeChat(who),
      Date.now(),
    );
    return !!a && !!this.webUser(tenant, a.session);
  }
  /** Only the originating browser may use the DM proof to ask the provider about the same subject. */
  confirmedChat(tenant: string, who: WebPerson, id: string): ChatPerson | undefined {
    const a = this.attempt(tenant, who, id);
    if (a?.state === "confirmed_dm" && a.chat && a.expires > Date.now()) return decodeChat(a.chat);
  }
  private notice(id: string, tenant: string, target: string, text: string, attempt: string | null = null) {
    this.sql.exec(
      "INSERT OR IGNORE INTO person_link_notices(id,tenant,target,text,next_at,attempt) VALUES(?,?,?,?,?,?)",
      id,
      tenant,
      target,
      text,
      Date.now(),
      attempt,
    );
  }
  private audit(
    tenant: string,
    key: string,
    actorKind: string,
    actor: string,
    action: string,
    previous: number | null = null,
    chatRef: string | null = null,
  ) {
    return this.sql
      .exec<{
        seq: number;
      }>(
        "INSERT INTO person_link_audit(tenant,person_key,actor_kind,actor_ref,action,at,previous_generation,chat_ref) VALUES(?,?,?,?,?,?,?,?) RETURNING seq",
        tenant,
        key,
        actorKind,
        actor,
        action,
        Date.now(),
        previous,
        chatRef,
      )
      .one().seq;
  }
  directoryGuide(tenant: string, chat: ChatPerson) {
    const day = Math.floor(Date.now() / 86400000);
    const text = "飞书身份关联需要管理员为应用开通读取成员信息的权限，并核对试用成员是否在通讯录可见范围内。";
    const admins = this.sql.exec<{ issuer: string; realm: string; subject: string }>(
      "SELECT issuer,realm,subject FROM connector_admins WHERE tenant=?",
      tenant,
    );
    for (const a of admins) {
      let target: string;
      if (a.issuer === "web" && a.realm === tenant) target = a.subject;
      else if (a.issuer === "feishu" && a.realm === chatEntry(chat).realm)
        target = encodeChat({ ...chat, subject: a.subject });
      else continue;
      if (this.rate(JSON.stringify([tenant, "directory-guide", day, target]), 1, Date.now(), true) === null)
        this.notice(crypto.randomUUID(), tenant, target, text);
    }
  }
  private notifyBoth(link: Link, seq: number, action: "linked" | "unlinked" | "removed" | "membership_removed" | "suspended", oauth = false) {
    if(action==="suspended") {
      this.notice("identity:"+seq+":web",link.tenant,link.web,"身份关联已暂停。请在账号设置中点「重新关联」。");
      return;
    }
    if (action === "membership_removed") return;
    const what =
      action === "linked"
        ? "网页与飞书身份已关联。"
        : action === "removed"
          ? "管理员已解除网页与飞书的关联。"
          : "网页与飞书身份已解除关联。";
    const ended = "如需再次关联，请在网页重新申请。";
    this.notice(
      "identity:" + seq + ":web",
      link.tenant,
      link.web,
      what + " " + (action === "linked" ? "在设置 › 账号中可以解除关联。" : ended),
    );
    const email = oauth ? this.first<{ email: string }>("SELECT email FROM web_accounts WHERE person=?",link.web)?.email : undefined;
    // A different provider account can be selected in a shared browser. Only hint at the web account in its DM.
    const webAccount = email?.replace(/^(.)[^@]*@/u, "$1…@");
    this.notice(
      "identity:" + seq + ":chat",
      link.tenant,
      link.chat!,
      what + (webAccount ? " 网页账号：" + webAccount + "。" : "") + " " + (action === "linked" ? "解除本次关联：/link unlink " + link.generation : ended),
    );
  }
  confirmBrowser(
    tenant: string,
    who: WebPerson,
    id: string,
    verified: ChatPerson | null,
    name: string | null,
    history = false,
  ): LinkResponse {
    return this.storage.transactionSync(() => {
      const live = this.webUser(tenant, who.session);
      if (!live || live.person !== who.person) return missing();
      const a = this.attempt(tenant, who, id);
      if (!a) return missing();
      const current = this.byWeb(tenant, who.person);
      if (a.state === "linked" && current && a.generation === current.generation)
        return { status: 200, body: { state: "linked" }, generation: current.generation };
      if (a.expires <= Date.now()) return problem(410, "expired");
      if (a.state === "refused" || a.state === "cancelled") return problem(409, a.state);
      if (
        !verified ||
        !name ||
        a.name !== name ||
        a.state !== "confirmed_dm" ||
        a.chat !== encodeChat(verified) ||
        !this.chatMember(tenant, verified)
      )
        return problem(409, "not_confirmed");
      cleanOrphanLink(this.storage,tenant,"chat",a.chat,"conflict");
      if (current || this.first("SELECT 1 FROM person_links WHERE tenant=? AND chat=?", tenant, a.chat))
        return problem(409, "already_linked");
      const key = this.personKey(tenant, who.person);
      const seq = this.audit(tenant, key, "web", who.person, "linked", null, a.chat_ref);
      this.writeLink(tenant, who.person, key, a.chat, name, seq, seq);
      if (history) this.setHistory(tenant,who.person,seq,true);
      this.sql.exec("UPDATE person_link_attempts SET state='linked',generation=? WHERE id=?", seq, id);
      return { status: 200, body: { state: "linked" }, generation: seq };
    });
  }
  private personKey(tenant: string, web: string) {
    return this.first<{person_key:string}>("SELECT person_key FROM person_links WHERE tenant=? AND web=?",tenant,web)?.person_key ?? crypto.randomUUID();
  }

  private writeLink(tenant:string, web:string, key:string, chat:string, name:string, generation:number, audit:number, oauth=false) {
    if(this.sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='person_oauth_relink'").toArray().length)
      this.sql.exec("DELETE FROM person_oauth_relink WHERE tenant=? AND web=?",tenant,web);
    const now=Date.now();
    this.sql.exec(`INSERT INTO person_links(tenant,web,person_key,chat,name,generation,created,handle,oauth) VALUES(?,?,?,?,?,?,?,?,?)
      ON CONFLICT(tenant,web) DO UPDATE SET handle=excluded.handle,chat=excluded.chat,name=excluded.name,generation=excluded.generation,created=excluded.created,oauth=excluded.oauth,history_key=NULL`,
      tenant,web,key,chat,name,generation,now,crypto.randomUUID(),Number(oauth));
    this.notifyBoth({tenant,web,person_key:key,chat,name,generation,created:now,oauth:Number(oauth)},audit,"linked",oauth);
  }

  oauthConflict(tenant:string, web:string, chat:string) {
    cleanOrphanLink(this.storage,tenant,"chat",chat,"conflict");
    return !!this.first("SELECT 1 FROM person_links WHERE tenant=? AND chat IS NOT NULL AND ((web=? AND chat<>?) OR (chat=? AND web<>?))",
      tenant,web,chat,chat,web);
  }

  /** Reserve the generation before WebCrypto seals the provider refresh token. This creates no link. */
  reserveOAuth(tenant:string, web:string) {
    const key=this.personKey(tenant,web);
    return {key,generation:this.audit(tenant,key,"web",web,"oauth_verified")};
  }

  activateOAuth(tenant:string, web:string, key:string, chat:string, name:string, generation:number) {
    const previous=this.byWeb(tenant,web)?.generation ?? null;
    const seq=this.audit(tenant,key,"web",web,"linked",previous);
    this.writeLink(tenant,web,key,chat,name,generation,seq,true);
  }

  releaseQuarantined(installation?: {tenant:string; app:string}) {
    const rows=this.sql.exec<{tenant:string;web:string;generation:number}>(
      "SELECT tenant,web,generation FROM person_oauth_credentials WHERE status='quarantined'" +
        (installation ? " AND tenant=? AND app=?" : ""),
      ...(installation ? [installation.tenant,installation.app] : []),
    ).toArray();
    for (const row of rows) this.suspendOAuth(row.tenant,row.web,row.generation);
  }
  suspendOAuth(tenant:string,web:string,generation:number) {
    const link=this.byWeb(tenant,web);
    if(!link?.oauth || link.generation!==generation) {
      this.sql.exec("DELETE FROM person_oauth_credentials WHERE tenant=? AND generation=?",tenant,generation);
      return;
    }
    this.sql.exec("CREATE TABLE IF NOT EXISTS person_oauth_relink(tenant TEXT NOT NULL,web TEXT NOT NULL,PRIMARY KEY(tenant,web))");
    this.sql.exec("INSERT OR IGNORE INTO person_oauth_relink(tenant,web) VALUES(?,?)",tenant,web);
    this.unlink(link,"system","identity","suspended");
  }

  /** The caller holds the Registry membership transaction. Check existing schema even when the pilot is disabled. */
  static forgetMembership(storage: DurableObjectStorage, tenant: string, sub: string, actor: {kind:"web"|"system"; id:string}) {
    const sql=storage.sql;
    const web=sql.exec<{person:string}>("SELECT person FROM web_accounts WHERE sub=?",sub).toArray()[0]?.person;
    if (!web) return false;
    const links=sql.exec("SELECT 1 FROM sqlite_master WHERE name='person_links'").toArray().length ? new PersonLinks(storage) : null;
    const link=links?.byWeb(tenant,web);
    if (link) links!.unlink(link,actor.kind,actor.id,"membership_removed");
    eraseIdentityRows(sql,tenant,web);
    return !!link;
  }

  private unlink(link: Link, actorKind: "web" | "feishu" | "system", actor: string, action: "unlinked" | "removed" | "membership_removed" | "suspended") {
    const next = this.audit(link.tenant, link.person_key, actorKind, actor, action, link.generation);
    this.sql.exec(
      "UPDATE person_links SET handle=NULL,chat=NULL,name=NULL,history_key=NULL,generation=? WHERE tenant=? AND generation=?",
      next,
      link.tenant,
      link.generation,
    );
    this.sql.exec(
      "DELETE FROM person_link_attempts WHERE tenant=? AND (web=? OR chat=?)",
      link.tenant,
      link.web,
      link.chat,
    );
    if (action === "membership_removed" && actorKind === "web") {
      const text="工作台成员身份已移除，网页与飞书的关联已解除。";
      this.notice("identity:"+next+":web",link.tenant,link.web,text);
      this.notice("identity:"+next+":chat",link.tenant,link.chat!,text);
    } else this.notifyBoth(link, next, action);
  }
  canManage(tenant: string, who: WebPerson, checkedGeneration?: number) {
    const registered = (entry: Entry) =>
      !!this.first(
        "SELECT 1 FROM connector_admins WHERE tenant=? AND issuer=? AND realm=? AND subject=?",
        tenant,
        entry.issuer,
        entry.realm,
        entry.subject,
      );
    if (registered({ issuer: "web", realm: tenant, subject: who.person })) return true;
    const link = checkedGeneration !== undefined && this.byWeb(tenant, who.person);
    return (
      !!link &&
      link.generation === checkedGeneration &&
      !!link.chat &&
      registered(chatEntry(decodeChat(link.chat)))
    );
  }
  remove(
    tenant: string,
    who: WebPerson,
    generation: number,
    adminHandle?: string,
    checkedGeneration?: number,
  ): LinkResponse {
    return this.storage.transactionSync(() => {
      if (!this.webUser(tenant, who.session) || (adminHandle && !this.canManage(tenant, who, checkedGeneration)))
        return missing();
      const link = this.first<Link>(
        "SELECT * FROM person_links WHERE tenant=? AND generation=? AND chat IS NOT NULL AND ((? IS NULL AND web=?) OR handle=?)",
        tenant,
        generation,
        adminHandle ?? null,
        who.person,
        adminHandle ?? null,
      );
      if (link) this.unlink(link, "web", who.person, adminHandle ? "removed" : "unlinked");
      return { status: 200, body: { state: "unlinked" } };
    });
  }
  list(tenant: string, after: number): LinkResponse {
    const rows = this.sql
      .exec<{ handle: string; generation: number; created: number; email: string; name: string }>(
        `SELECT l.handle,l.generation,l.created,a.email,l.name FROM person_links l
      JOIN web_accounts a ON a.person=l.web JOIN web_members m ON m.sub=a.sub AND m.tenant=l.tenant
      WHERE l.tenant=? AND l.chat IS NOT NULL AND l.generation>? ORDER BY l.generation LIMIT 51`,
        tenant,
        after,
      )
      .toArray();
    return {
      status: 200,
      body: {
        links: rows.slice(0, 50).map((r) => ({
          link: r.handle,
          generation: r.generation,
          linked_at: r.created,
          web_label: r.email,
          chat_label: r.name,
          entry_kinds: ["web", "feishu"],
        })),
        next: rows.length > 50 ? rows[49].generation : null,
      },
    };
  }
  async knownCodes(tenant: string, codes: string[], message?: { app: string; org: string; id: string }) {
    if (message) {
      const ref = await digest(JSON.stringify([tenant, message.app, message.org, message.id]));
      if (this.first("SELECT 1 FROM person_link_events WHERE message_ref=? AND pass=0", ref)) return true;
    }
    for (const code of codes.slice(0, MAX_CODE_CANDIDATES)) {
      const hash = await this.digestCode(tenant, code);
      if (
        this.first(
          "SELECT 1 FROM person_link_attempts WHERE tenant=? AND fingerprint=? AND expires>?",
          tenant,
          hash,
          Date.now(),
        )
      )
        return true;
    }
    return false;
  }
  async plainAttempt(tenant: string, who: ChatPerson, event: string, room: string, at: number) {
    const target = encodeChat(who);
    const seen = await digest(JSON.stringify([tenant, target, event]));
    const handled = this.first<{ pass: number }>(
      "SELECT pass FROM person_link_events WHERE id=? AND expires>?",
      seen,
      Date.now(),
    );
    if (handled) return { seen: true as const, consume: !handled.pass };
    if (!Number.isSafeInteger(at) || at <= 0 || at > Date.now() + 5000) return null;
    const a = this.first<Attempt>(
      `SELECT * FROM person_link_attempts WHERE tenant=? AND chat=? AND room=? AND state='claimed_dm'
      AND expires>? AND prompt_at IS NOT NULL AND prompt_at<=?`,
      tenant,
      target,
      room,
      Date.now(),
      at,
    );
    return a && this.webUser(tenant, a.session) ? { attempt: a.id, promptAt: a.prompt_at! } : null;
  }
  async chat(
    tenant: string,
    who: ChatPerson,
    event: string,
    command: ChatAction,
    label?: string,
    room?: string,
    directoryPermission = false,
  ): Promise<boolean> {
    const target = encodeChat(who);
    const dedupe = await digest(JSON.stringify([tenant, target, event]));
    const code = command.kind === "claim" && normalizeCode(command.code);
    const hash = code ? await this.digestCode(tenant, code) : null;
    const exposed =
      command.kind === "exposed"
        ? await Promise.all(
            command.codes.slice(0, MAX_CODE_CANDIDATES).map((code) => this.digestCode(tenant, code)),
          )
        : [];
    const actor = await digest(target);
    const ref = await digest(JSON.stringify([tenant, who.app, who.org, event]));
    const result = this.storage.transactionSync(() => {
      const now = Date.now();
      if (!this.chatMember(tenant, who)) return false;
      const seen = this.first<{ pass: number }>("SELECT pass FROM person_link_events WHERE id=?", dedupe);
      if (seen) return !seen.pass;
      this.clean(now);
      const bucket = JSON.stringify([tenant, "guesses", actor]);
      const say = (text: string, attempt?: string) =>
        this.notice("identity:dm:" + dedupe, tenant, target, text, attempt);
      const bad = () => say("口令或操作已失效。请回网页重新申请。");
      // A lookalike inside ordinary prose is not a challenge. Mark a real disclosure before budget checks so a
      // retried delivery remains private even after cancellation or reissue.
      if (command.kind === "exposed") {
        let spent = false;
        for (const hash of exposed) {
          const changed = this.sql
            .exec(
              "UPDATE person_link_attempts SET state='cancelled',code=NULL WHERE tenant=? AND code=? AND state='issued' AND expires>? RETURNING id",
              tenant,
              hash,
              now,
            )
            .toArray();
          if (changed.length) spent = true;
        }
        if (!spent) return false;
        this.sql.exec(
          "INSERT INTO person_link_events(id,expires,pass,message_ref) VALUES(?,?,0,?)",
          dedupe,
          now + 86400000,
          ref,
        );
      }
      if (command.kind === "claim" || command.kind === "invalid" || command.kind === "exposed") {
        const retryAt = this.rate(bucket, 5, now, false);
        if (retryAt) {
          if (this.rate(JSON.stringify([tenant, "lock-notice", actor]), 1, now, true) === null)
            say("尝试次数已达上限，请约 " + Math.max(1, Math.ceil((retryAt - now) / 60000)) + " 分钟后再试。");
          return;
        }
      }
      if (this.rate(JSON.stringify([tenant, "chat"]), 600, now, true)) return;
      if (command.kind !== "exposed")
        this.sql.exec(
          "INSERT INTO person_link_events(id,expires,pass,message_ref) VALUES(?,?,?,?)",
          dedupe,
          now + 86400000,
          command.kind === "clarify" ? 1 : 0,
          ref,
        );
      if (command.kind === "exposed") {
        say("这段口令已作废。请回网页重新申请，把带连字符的完整口令单独发到和我的一对一聊天里。");
        return;
      }
      if (command.kind === "clarify") {
        say("这里还有其他待确认的问题。要处理账号关联，请回复「确认关联」或「拒绝关联」。");
        return;
      }
      if (command.kind === "unlink") {
        cleanOrphanLink(this.storage,tenant,"chat",target,"lookup");
        const link = this.first<Link>(
          "SELECT * FROM person_links WHERE tenant=? AND chat=? AND generation=?",
          tenant,
          target,
          command.generation,
        );
        if (link) this.unlink(link, "feishu", actor, "unlinked");
        else say("这次关联已解除或已失效。");
        return;
      }
      if (command.kind === "claim" || command.kind === "invalid") {
        if (command.kind === "claim") cleanOrphanLink(this.storage,tenant,"chat",target,"conflict");
        if (
          this.first(
            "SELECT 1 FROM person_link_attempts WHERE tenant=? AND chat=? AND state IN ('claimed_dm','confirmed_dm') AND expires>?",
            tenant,
            target,
            now,
          )
        ) {
          say("已有一项关联在等待处理。请先回复上一个确认或拒绝，或回到原网页完成或取消关联。");
          return;
        }
        const a =
          hash &&
          this.first<Attempt>(
            "SELECT * FROM person_link_attempts WHERE tenant=? AND code=? AND state='issued' AND expires>?",
            tenant,
            hash,
            now,
          );
        if (
          !a ||
          !this.webUser(tenant, a.session) ||
          this.first("SELECT 1 FROM person_links WHERE tenant=? AND chat=?", tenant, target)
        ) {
          this.rate(bucket, 5, now, true);
          bad();
          return;
        }
        this.sql.exec(
          "UPDATE person_link_attempts SET state='claimed_dm',code=NULL,chat=?,room=?,chat_ref=? WHERE id=?",
          target,
          room ?? null,
          actor,
          a.id,
        );
        const web = this.webUser(tenant, a.session)!;
        say(
          "要关联的网页账号是 " +
            mask(web.email) +
            "。只关联你自己独占的账号。\n" +
            "关联后，网页账号能看到你的聊天授权和工作流，撤销你的授权，停止你的工作流和你发起的运行。写入和批准仍需在原入口完成。\n" +
            "私聊记录现在不共享。以后若要共享以前和今后与我的私聊，会再征求你的同意。回复“确认”完成这一步，回复“拒绝”取消。",
          a.id,
        );
        return;
      }
      const a = this.first<Attempt>(
        "SELECT * FROM person_link_attempts WHERE id=? AND tenant=? AND chat=?",
        command.attempt,
        tenant,
        target,
      );
      if (
        !a ||
        a.expires <= now ||
        a.state !== "claimed_dm" ||
        !a.prompt_at ||
        a.room !== room ||
        !this.webUser(tenant, a.session)
      ) {
        bad();
        return;
      }
      if (command.kind === "refuse") {
        this.sql.exec("UPDATE person_link_attempts SET state='refused',chat=NULL WHERE id=?", a.id);
        say("已拒绝关联。网页端只会看到拒绝结果。");
      } else if (label) {
        this.sql.exec("UPDATE person_link_attempts SET state='confirmed_dm',name=? WHERE id=?", label, a.id);
        say("飞书侧已确认，请在发起关联的网页完成最后确认。");
      } else
        say(
          directoryPermission
            ? "请联系管理员，为飞书应用开通读取成员信息的权限，并将你加入通讯录可见范围。修复后请再次确认。"
            : "暂时无法验证飞书成员，请稍后重试。",
        );
    });
    return result ?? command.kind !== "clarify";
  }
  due(now: number, tenants: string[]) {
    // A retried consent prompt is only meaningful while the original claim is still waiting for this DM.
    this.sql.exec(
      `DELETE FROM person_link_notices WHERE attempt IS NOT NULL AND tenant IN (SELECT value FROM json_each(?))
      AND NOT EXISTS (SELECT 1 FROM person_link_attempts a WHERE a.id=person_link_notices.attempt AND a.state='claimed_dm' AND a.expires>?)`,
      JSON.stringify(tenants),
      now,
    );
    return this.sql
      .exec<Notice>(
        "SELECT * FROM person_link_notices WHERE next_at<=? AND tenant IN (SELECT value FROM json_each(?)) ORDER BY next_at,rowid LIMIT 12",
        now,
        JSON.stringify(tenants),
      )
      .toArray();
  }
  delivered(id: string, sent = false) {
    if (sent)
      this.sql.exec(
        "UPDATE person_link_attempts SET prompt_at=COALESCE(prompt_at,?) WHERE id=(SELECT attempt FROM person_link_notices WHERE id=?) AND state='claimed_dm'",
        Date.now(),
        id,
      );
    this.sql.exec("DELETE FROM person_link_notices WHERE id=?", id);
  }
  retry(id: string, tries: number) {
    this.sql.exec(
      "UPDATE person_link_notices SET tries=tries+1,next_at=? WHERE id=?",
      Date.now() + Math.min(3600000, 5000 * 2 ** Math.min(tries, 9)),
      id,
    );
  }
  nextNotice(tenants: string[]) {
    return (
      this.first<{ at: number | null }>(
        "SELECT MIN(next_at) AS at FROM person_link_notices WHERE tenant IN (SELECT value FROM json_each(?))",
        JSON.stringify(tenants),
      )?.at ?? null
    );
  }
}
