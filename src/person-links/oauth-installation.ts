/** Empty pins are quarantined until an authenticated re-registration and a new verified event. */
const orgKey = (s: unknown): s is string =>
  typeof s === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(s);

export function pinnedOrganization(sql: SqlStorage, tenant: string, app: string) {
  const row = sql
    .exec<{ identity_org: string | null; identity_org_checked: number }>(
      "SELECT identity_org,identity_org_checked FROM feishu_apps WHERE tenant=? AND app_id=?",
      tenant,
      app,
    )
    .toArray()[0];
  if (!row || row.identity_org_checked) return row?.identity_org ?? null;
  const table = (name: string) =>
    sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", name).toArray().length;
  const origins = new Set<string>();
  // Presence edges with a positive event time came from the channel. A linked-group listing alone is not evidence.
  if (table("directory_places")) {
    for (const r of sql.exec<{ org: string }>(
      `SELECT DISTINCT json_extract(p.realm,'$[1]') AS org FROM directory_places p
      WHERE p.tenant=? AND p.channel IN ('feishu_dm','feishu_group') AND json_valid(p.realm)
      AND json_extract(p.realm,'$[0]')=? AND EXISTS(SELECT 1 FROM directory_people e WHERE e.place=p.place AND e.tenant=p.tenant AND e.active=1 AND e.at>0) LIMIT 2`,
      tenant,
      app,
    ))
      if (orgKey(r.org)) origins.add(r.org);
  }
  if (table("person_links")) {
    for (const r of sql.exec<{ org: string }>(
      `SELECT DISTINCT json_extract(chat,'$[1]') AS org FROM person_links
      WHERE tenant=? AND chat IS NOT NULL AND json_extract(chat,'$[0]')=? LIMIT 2`,
      tenant,
      app,
    ))
      if (orgKey(r.org)) origins.add(r.org);
  }
  const pin = origins.size > 1 ? "" : ([...origins][0] ?? null);
  sql.exec(
    "UPDATE feishu_apps SET identity_org=?,identity_org_checked=1 WHERE tenant=? AND app_id=?",
    pin,
    tenant,
    app,
  );
  return pin;
}

export function recordVerifiedOrganization(
  sql: SqlStorage,
  tenant: string,
  app: string,
  org: string,
) {
  // The pilot supports one organization per installed app. A conflicting verified event quarantines its credentials.
  if (!orgKey(org)) return;
  const previous = pinnedOrganization(sql, tenant, app);
  if (previous === "" || previous === org) return;
  sql.exec(
    "UPDATE feishu_apps SET identity_org=? WHERE tenant=? AND app_id=?",
    previous === null ? org : "",
    tenant,
    app,
  );
  if (previous !== null) {
    if (sql.exec("SELECT 1 FROM sqlite_master WHERE name='person_oauth_attempts'").toArray().length)
      sql.exec("DELETE FROM person_oauth_attempts WHERE tenant=? AND app=?", tenant, app);
    if (
      sql.exec("SELECT 1 FROM sqlite_master WHERE name='person_oauth_credentials'").toArray().length
    )
      sql.exec(
        "UPDATE person_oauth_credentials SET status='quarantined',sealed='',kid='' WHERE tenant=? AND app=? AND status<>'suspended'",
        tenant,
        app,
      );
    return true;
  }
}
