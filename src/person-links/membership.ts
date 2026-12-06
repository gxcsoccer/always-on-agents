export const identityAuditSchema = `CREATE TABLE IF NOT EXISTS person_link_audit (seq INTEGER PRIMARY KEY AUTOINCREMENT, tenant TEXT NOT NULL,
        person_key TEXT NOT NULL, previous_generation INTEGER, chat_ref TEXT, actor_kind TEXT NOT NULL, actor_ref TEXT NOT NULL, action TEXT NOT NULL, at INTEGER NOT NULL)`;
const artifacts = ["person_links","person_link_attempts","person_oauth_attempts","person_oauth_credentials","person_oauth_relink"];
const present = (sql:SqlStorage, name:string) =>
  sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",name).toArray().length > 0;

export function eraseIdentityRows(sql:SqlStorage, tenant:string, web:string) {
  for (const table of artifacts) {
    if (present(sql,table)) sql.exec(`DELETE FROM ${table} WHERE tenant=? AND web=?`,tenant,web);
  }
  sql.exec("DELETE FROM connector_admins WHERE tenant=? AND issuer='web' AND realm=? AND subject=?",tenant,tenant,web);
}

function clearOrphan(sql:SqlStorage, tenant:string, web:string, source:"sweep"|"lookup"|"conflict") {
  // An empty membership directory is insufficient evidence of departure.
  if (!sql.exec("SELECT 1 FROM web_members WHERE tenant=? LIMIT 1",tenant).toArray().length ||
      sql.exec("SELECT 1 FROM web_accounts a JOIN web_members m ON m.sub=a.sub WHERE m.tenant=? AND a.person=?",tenant,web).toArray().length)
    return false;
  const row=present(sql,"person_links") ? sql.exec<{person_key:string;generation:number}>(
    "SELECT person_key,generation FROM person_links WHERE tenant=? AND web=?",tenant,web).toArray()[0] : undefined;
  if (!present(sql,"person_link_audit")) sql.exec(identityAuditSchema);
  sql.exec(`INSERT INTO person_link_audit(tenant,person_key,actor_kind,actor_ref,action,at,previous_generation)
    VALUES(?,?,'system',?,'orphaned_membership',?,?)`,tenant,row?.person_key ?? crypto.randomUUID(),source,Date.now(),row?.generation ?? null);
  eraseIdentityRows(sql,tenant,web);
  return true;
}

/** Call only for the exact web or chat entry being read or claimed. */
export function cleanOrphanLink(storage:DurableObjectStorage, tenant:string, field:"web"|"chat", key:string, source:"lookup"|"conflict") {
  const sql=storage.sql;
  const sources = ["person_links"];
  if (source === "conflict" && present(sql, "person_link_attempts")) sources.push("person_link_attempts");
  const candidates = sources.map(table => `SELECT web FROM ${table} WHERE tenant=?1 AND ${field}=?2`);
  const rows = sql.exec<{web:string}>(`SELECT i.web FROM (${candidates.join(" UNION ")}) i WHERE NOT EXISTS
    (SELECT 1 FROM web_accounts a JOIN web_members m ON m.sub=a.sub WHERE a.person=i.web AND m.tenant=?1)`, tenant, key).toArray();
  if (rows.length) storage.transactionSync(() => {
    for (const row of rows) clearOrphan(sql, tenant, row.web, source);
  });
}

export function migrateMembership(storage:DurableObjectStorage) {
  const sql=storage.sql;
  try {
    const installed=artifacts.filter(table=>present(sql,table));
    if (!installed.length || !present(sql,"web_accounts") ||
        !present(sql,"web_members") || !sql.exec("SELECT 1 FROM web_members LIMIT 1").toArray().length) return;
    sql.exec("CREATE TABLE IF NOT EXISTS registry_migrations (name TEXT PRIMARY KEY)");
    if (sql.exec("SELECT 1 FROM registry_migrations WHERE name='person_link_membership'").toArray().length) return;
    storage.transactionSync(()=>{
      const sources=installed.map(table=>`SELECT tenant,web FROM ${table}`);
      const rows=sql.exec<{tenant:string;web:string}>(`SELECT tenant,web FROM (${sources.join(" UNION ")}) i WHERE NOT EXISTS
        (SELECT 1 FROM web_accounts a JOIN web_members m ON m.sub=a.sub WHERE m.tenant=i.tenant AND a.person=i.web)`).toArray();
      let complete=true;
      for(const row of rows) if(!clearOrphan(sql,row.tenant,row.web,"sweep")) complete=false;
      if(complete) sql.exec("INSERT INTO registry_migrations VALUES ('person_link_membership')");
    });
  } catch {
    // SQLite rolls back the whole sweep, including the marker. A later Registry start can retry.
    console.warn("Identity membership cleanup deferred");
  }
}
