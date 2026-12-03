/** Browser identity tables live alongside tenants so consuming the first owner's invitation is atomic. */
export const WEB_SCHEMA = `
  CREATE TABLE IF NOT EXISTS web_accounts (sub TEXT PRIMARY KEY, person TEXT NOT NULL UNIQUE, email TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS web_members (tenant TEXT NOT NULL, sub TEXT NOT NULL, role TEXT NOT NULL, PRIMARY KEY (tenant, sub));
  CREATE TABLE IF NOT EXISTS web_owner_invites (hash TEXT PRIMARY KEY, tenant TEXT NOT NULL, email TEXT NOT NULL, expires INTEGER NOT NULL, claimed_by TEXT);
  CREATE INDEX IF NOT EXISTS web_invites_tenant ON web_owner_invites (tenant);
  CREATE TABLE IF NOT EXISTS web_logins (nonce TEXT PRIMARY KEY, expires INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS web_sessions (hash TEXT PRIMARY KEY, sub TEXT NOT NULL, expires INTEGER NOT NULL);
  CREATE INDEX IF NOT EXISTS web_session_expiry ON web_sessions (expires);
  CREATE TABLE IF NOT EXISTS web_membership_audit (at INTEGER NOT NULL, tenant TEXT NOT NULL, sub TEXT NOT NULL, action TEXT NOT NULL);
`;

export const SESSION_SECONDS = 7 * 24 * 60 * 60;
export const randomToken = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
export async function digest(text: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
}

export interface WebViewer {
  sub: string;
  person: string;
  email: string;
  agents: { id: string; name: string; role: string }[];
}

export function webViewer(sql: SqlStorage, sessionHash: string): WebViewer | null {
  const account = sql
    .exec<{ sub: string; person: string; email: string }>(
      `SELECT a.sub, a.person, a.email FROM web_sessions s
    JOIN web_accounts a ON a.sub = s.sub WHERE s.hash = ? AND s.expires > ?`,
      sessionHash,
      Date.now(),
    )
    .toArray()[0];
  if (!account) return null;
  const agents = sql
    .exec<{ id: string; name: string; role: string }>(
      `SELECT t.id, t.name, m.role FROM web_members m
    JOIN tenants t ON t.id = m.tenant WHERE m.sub = ? ORDER BY t.name, t.id`,
      account.sub,
    )
    .toArray();
  return { ...account, agents };
}

export function claimOwner(
  storage: DurableObjectStorage,
  sessionHash: string,
  invitationHash: string,
): string | null {
  return storage.transactionSync(() => {
    const sql = storage.sql;
    const who = webViewer(sql, sessionHash);
    const invite = sql
      .exec<{ tenant: string; email: string; claimed_by: string | null }>(
        "SELECT tenant, email, claimed_by FROM web_owner_invites WHERE hash = ? AND expires > ?",
        invitationHash,
        Date.now(),
      )
      .toArray()[0];
    if (!who || !invite || invite.email !== who.email.toLowerCase()) return null;
    if (invite.claimed_by)
      return invite.claimed_by === who.sub &&
        who.agents.some((a) => a.id === invite.tenant && a.role === "owner")
        ? invite.tenant
        : null;
    if (
      sql
        .exec("SELECT 1 FROM web_members WHERE tenant = ? AND role = 'owner'", invite.tenant)
        .toArray().length
    )
      return null;
    sql.exec(
      "INSERT INTO web_members (tenant,sub,role) VALUES (?,?,'owner')",
      invite.tenant,
      who.sub,
    );
    sql.exec("UPDATE web_owner_invites SET claimed_by = ? WHERE hash = ?", who.sub, invitationHash);
    sql.exec(
      "INSERT INTO web_membership_audit VALUES (?, ?, ?, 'owner.claimed')",
      Date.now(),
      invite.tenant,
      who.sub,
    );
    return invite.tenant;
  });
}
