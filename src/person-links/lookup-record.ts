import { cleanOrphanLink } from "./membership";
import type { Entry } from "../connectors/declarations";
import type { ViewerLink } from "../person-identity";
import { chatEntry, decodeChat, encodeChat, type ChatPerson } from "./types";

/** A new tenant or a new deployment can be read before anyone has created a link. This path never installs schema. */
export function lookupRecord(storage: DurableObjectStorage, tenant: string, authenticated: Entry): {counterpart: ViewerLink; chat: ChatPerson} | null {
  const sql = storage.sql;
  if (!sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='person_links'").toArray().length) return null;
  let match: string;
  let key: string;
  if (authenticated.issuer === "web" && authenticated.realm === tenant) {
    match = "l.web=?";
    key = authenticated.subject;
  } else if (authenticated.issuer === "feishu") {
    let realm: unknown;
    try { realm = JSON.parse(authenticated.realm); } catch { return null; }
    if (!Array.isArray(realm) || realm.length !== 2 || !realm.every(v=>typeof v==="string") || JSON.stringify(realm)!==authenticated.realm) return null;
    match = "l.chat=?";
    key = encodeChat({app:realm[0],org:realm[1],subject:authenticated.subject});
  } else return null;
  const row = sql.exec<{web:string;chat:string;generation:number}>(`SELECT l.web,l.chat,l.generation FROM person_links l
    JOIN web_accounts a ON a.person=l.web JOIN web_members m ON m.sub=a.sub AND m.tenant=l.tenant
    JOIN feishu_apps f ON f.app_id=json_extract(l.chat,'$[0]') AND f.tenant=l.tenant
    WHERE l.tenant=? AND l.chat IS NOT NULL AND ${match}`,tenant,key).toArray()[0];
  if (!row) {
    cleanOrphanLink(storage, tenant, authenticated.issuer === "web" ? "web" : "chat", key, "lookup");
    return null;
  }
  const chat=decodeChat(row.chat);
  const entry=authenticated.issuer==="web" ? chatEntry(chat) : {issuer:"web",realm:tenant,subject:row.web};
  return {counterpart:{entry,generation:row.generation},chat};
}

/** Shared last check before a caller returns data obtained through the linked entry. */
export function credentialCurrent(sql: SqlStorage, tenant: string, generation: number) {
  const installed = sql.exec("SELECT 1 FROM sqlite_master WHERE name='person_oauth_credentials'").toArray().length;
  if (installed) {
    const row = sql.exec<{status:string; expires:number; due:number; org:string; pin:string|null}>(
      `SELECT c.status,c.expires,c.due,c.org,f.identity_org AS pin
       FROM person_oauth_credentials c LEFT JOIN feishu_apps f ON f.app_id=c.app AND f.tenant=c.tenant
       WHERE c.tenant=? AND c.generation=?`, tenant, generation,
    ).toArray()[0];
    const now = Date.now();
    if (row) return row.status === "active" && row.org === row.pin && row.due > now && row.expires > now;
  }
  // Code links created before the OAuth migration have no marker. Marked OAuth links always need a proof.
  const marked = sql.exec("SELECT 1 FROM pragma_table_info('person_links') WHERE name='oauth'").toArray().length;
  const code = sql.exec("SELECT 1 FROM person_links WHERE tenant=? AND generation=?" + (marked ? " AND oauth=0" : ""), tenant, generation);
  return code.toArray().length ? "code" : false;
}
