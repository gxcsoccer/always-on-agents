import type { Entry } from "../connectors/declarations";
import type { ViewerLink } from "../person-identity";
import { chatEntry, decodeChat, encodeChat, type ChatPerson } from "./types";

/** A new tenant or a new deployment can be read before anyone has created a link. This path never installs schema. */
export function lookupRecord(sql: SqlStorage, tenant: string, authenticated: Entry): {counterpart: ViewerLink; chat: ChatPerson} | null {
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
  if (!row) return null;
  const chat=decodeChat(row.chat);
  const entry=authenticated.issuer==="web" ? chatEntry(chat) : {issuer:"web",realm:tenant,subject:row.web};
  return {counterpart:{entry,generation:row.generation},chat};
}
