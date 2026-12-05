import type { Entry } from "./connectors/declarations";
import { parseScope } from "./events";

export type DirectoryOrigin =
  | { channel: "web" | "feishu_dm"; entry: Entry }
  | { channel: "feishu_group"; realm: string };

export type DirectoryChange =
  | {
      kind: "presence";
      id: string;
      rev: number;
      origin: DirectoryOrigin;
      person: Entry;
      at: number;
    }
  | {
      kind: "timer" | "workflow";
      id: string;
      rev: number;
      origin: DirectoryOrigin | null;
    };

export function entryKey(entry: Entry) {
  return JSON.stringify([entry.issuer, entry.realm, entry.subject]);
}

export function originKey(origin: DirectoryOrigin) {
  return origin.channel === "feishu_group"
    ? JSON.stringify([origin.channel, origin.realm])
    : JSON.stringify([origin.channel, entryKey(origin.entry)]);
}

/** The Registry has one row per independently authorized placement. Display data stays in the Brain. */
export class ChannelDirectoryIndex {
  readonly sql: SqlStorage;
  constructor(private storage: DurableObjectStorage) {
    this.sql = storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS directory_places(
        place TEXT PRIMARY KEY,tenant TEXT NOT NULL,owner TEXT NOT NULL,origin TEXT NOT NULL,
        channel TEXT NOT NULL,realm TEXT NOT NULL,active INTEGER NOT NULL DEFAULT 1,
        changed INTEGER NOT NULL DEFAULT 0,revision INTEGER NOT NULL DEFAULT 1,UNIQUE(owner,origin));
      CREATE INDEX IF NOT EXISTS directory_groups ON directory_places(tenant,channel,active,place);
      CREATE TABLE IF NOT EXISTS directory_people(
        tenant TEXT NOT NULL,person TEXT NOT NULL,place TEXT NOT NULL,active INTEGER NOT NULL,at INTEGER NOT NULL,
        PRIMARY KEY(tenant,person,place));
      CREATE TABLE IF NOT EXISTS directory_bindings(
        owner TEXT NOT NULL,kind TEXT NOT NULL,id TEXT NOT NULL,place TEXT,rev INTEGER NOT NULL,
        PRIMARY KEY(owner,kind,id));
      CREATE INDEX IF NOT EXISTS directory_binding_places ON directory_bindings(place,kind,id);
      CREATE INDEX IF NOT EXISTS directory_place_members ON directory_people(place,at);
      CREATE TABLE IF NOT EXISTS directory_scanned(owner TEXT PRIMARY KEY,checked INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS directory_progress(tenant TEXT PRIMARY KEY,last_ack_at INTEGER NOT NULL,replay_lag_ms INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS directory_backfill(owner TEXT PRIMARY KEY,retry INTEGER NOT NULL);
      CREATE VIEW IF NOT EXISTS directory_owners AS SELECT tenant,name,first_at FROM scopes WHERE kind IN ('user','chat')
        UNION ALL SELECT l.tenant,l.tenant||':chat:'||l.chat,min(l.linked_at) FROM chat_repo_links l
        JOIN github_installations i ON i.tenant=l.tenant AND i.installation_id=l.installation
        WHERE l.repo_id_source='verified' AND l.app_id IS NOT NULL AND l.tenant_key IS NOT NULL
        AND NOT EXISTS(SELECT 1 FROM scopes WHERE name=l.tenant||':chat:'||l.chat) GROUP BY l.tenant,l.chat;
    `);
  }

  private place(owner: string, origin: DirectoryOrigin) {
    const key = originKey(origin),
      { tenant } = parseScope(owner);
    this.sql.exec(
      "INSERT OR IGNORE INTO directory_places(place,tenant,owner,origin,channel,realm) VALUES(?,?,?,?,?,?)",
      crypto.randomUUID(),
      tenant,
      owner,
      key,
      origin.channel,
      origin.channel === "feishu_group" ? origin.realm : origin.entry.realm,
    );
    return this.sql
      .exec<{
        place: string;
      }>("SELECT place FROM directory_places WHERE owner=? AND origin=?", owner, key)
      .one().place;
  }

  private edge(
    tenant: string,
    place: string,
    person: Entry,
    active: boolean,
    at: number,
  ) {
    if (
      this.sql
        .exec(
          "SELECT 1 FROM directory_places WHERE place=? AND channel='feishu_group' AND (active=0 OR changed>?)",
          place,
          at,
        )
        .toArray().length
    )
      return;
    // Replayed history cannot recreate membership erased by a later signed leave.
    const prior = this.sql
      .exec<{
        active: number;
      }>("SELECT active FROM directory_people WHERE tenant=? AND person=? AND place=?", tenant, entryKey(person), place)
      .toArray()[0];
    const updated = this.sql.exec(
      `INSERT INTO directory_people VALUES(?,?,?,?,?) ON CONFLICT(tenant,person,place)
      DO UPDATE SET active=excluded.active,at=excluded.at WHERE excluded.at>directory_people.at
      OR (excluded.at=directory_people.at AND excluded.active<directory_people.active)
      RETURNING active`,
      tenant,
      entryKey(person),
      place,
      Number(active),
      at,
    );
    if (updated.toArray().length && prior?.active !== Number(active))
      this.sql.exec(
        "UPDATE directory_places SET revision=revision+1 WHERE place=?",
        place,
      );
  }

  publish(owner: string, changes: DirectoryChange[]) {
    const { tenant, kind, id } = parseScope(owner);
    this.storage.transactionSync(() => {
      for (const change of changes) {
        const origin = change.origin;
        if (
          origin &&
          (origin.channel === "feishu_group"
            ? kind !== "chat"
            : kind !== "user" ||
              origin.entry.subject !== id ||
              (origin.channel === "web" && origin.entry.realm !== tenant))
        )
          continue;
        if (change.kind === "presence") {
          const place = this.place(owner, change.origin);
          this.edge(tenant, place, change.person, true, change.at);
          continue;
        }
        const previous = this.sql
          .exec<{
            rev: number;
          }>("SELECT rev FROM directory_bindings WHERE owner=? AND kind=? AND id=?", owner, change.kind, change.id)
          .toArray()[0];
        if (previous && previous.rev >= change.rev) continue;
        const place = origin ? this.place(owner, origin) : null;
        if (place && origin && origin.channel !== "feishu_group")
          this.edge(tenant, place, origin.entry, true, 0);
        this.sql.exec(
          "INSERT INTO directory_bindings VALUES(?,?,?,?,?) ON CONFLICT(owner,kind,id) DO UPDATE SET place=excluded.place,rev=excluded.rev",
          owner,
          change.kind,
          change.id,
          place,
          change.rev,
        );
      }
    });
  }

  membership(
    owner: string,
    realm: string,
    op: "joined" | "left" | "installed" | "removed",
    people: string[],
    at: number,
  ) {
    const { tenant, kind } = parseScope(owner);
    if (kind !== "chat" || !Number.isSafeInteger(at) || at <= 0) return;
    this.storage.transactionSync(() => {
      const place = this.place(owner, { channel: "feishu_group", realm });
      if (op === "installed" || op === "removed") {
        this.sql.exec(
          "UPDATE directory_places SET active=?,changed=?,revision=revision+1 WHERE place=? AND (changed<? OR (changed=? AND active>?))",
          Number(op === "installed"),
          at,
          place,
          at,
          at,
          Number(op === "installed"),
        );
        if (op === "removed")
          this.sql.exec(
            "UPDATE directory_people SET active=0,at=? WHERE place=? AND at<=?",
            at,
            place,
            at,
          );
      } else {
        for (const subject of people)
          this.edge(
            tenant,
            place,
            { issuer: "feishu", realm, subject },
            op === "joined",
            at,
          );
      }
    });
  }

  /** Start only with this authenticated person's reverse entries. A linked account contributes groups alone. */
  audiences(
    tenant: string,
    primary: Entry,
    linked: Entry | null,
    admin: boolean,
    after: string,
    limit: number,
  ) {
    return this.sql
      .exec<{
        place: string;
        owner: string;
        origin: string;
        channel: string;
        realm: string;
        revision: number;
      }>(
        `WITH eligible(place) AS (
      SELECT place FROM directory_people WHERE tenant=?1 AND person=?2 AND active=1 AND place>?5
      UNION SELECT e.place FROM directory_people e JOIN directory_places p ON p.place=e.place
        WHERE e.tenant=?1 AND e.person=?3 AND e.active=1 AND p.channel='feishu_group' AND e.place>?5
      UNION SELECT place FROM directory_places WHERE ?4 AND tenant=?1 AND channel='feishu_group' AND active=1 AND place>?5)
      SELECT p.place,p.owner,p.origin,p.channel,p.realm,p.revision FROM eligible e JOIN directory_places p ON p.place=e.place
      WHERE p.tenant=?1 AND p.active=1 ORDER BY e.place LIMIT ?6`,
        tenant,
        entryKey(primary),
        linked ? entryKey(linked) : null,
        Number(admin),
        after,
        limit,
      )
      .toArray();
  }

  registerLinkedGroup(owner: string) {
    const { tenant, kind, id } = parseScope(owner);
    if (kind !== "chat") return;
    for (const { app_id, tenant_key } of this.sql.exec<{
      app_id: string;
      tenant_key: string;
    }>(
      `SELECT DISTINCT l.app_id,l.tenant_key
      FROM chat_repo_links l JOIN github_installations i ON i.tenant=l.tenant AND i.installation_id=l.installation
      WHERE l.tenant=? AND l.chat=? AND l.repo_id_source='verified' AND l.repo_id IS NOT NULL
      AND l.app_id IS NOT NULL AND l.tenant_key IS NOT NULL`,
      tenant,
      id,
    ))
      this.place(owner, {
        channel: "feishu_group",
        realm: JSON.stringify([app_id, tenant_key]),
      });
  }

  // A GitHub installation belongs to this tenant today and the verified link belongs to this realm.
  // The native link version distinguishes two placements of one repository and disappears on unlink.
  sources(tenant: string, chat: string, realm: string) {
    const [app, org] = JSON.parse(realm) as [string, string];
    return this.sql
      .exec<{ version: string; repo: string }>(
        `SELECT l.version,l.repo FROM chat_repo_links l
      JOIN github_installations i ON i.installation_id=l.installation AND i.tenant=l.tenant
      WHERE l.tenant=? AND l.chat=? AND l.app_id=? AND l.tenant_key=? AND l.repo_id_source='verified'
      AND l.repo_id IS NOT NULL ORDER BY l.version`,
        tenant,
        chat,
        app,
        org,
      )
      .toArray();
  }

  pending(tenant: string, limit: number, now = Date.now()) {
    return this.sql
      .exec<{ name: string }>(
        `SELECT name FROM directory_owners WHERE tenant=?
      AND NOT EXISTS(SELECT 1 FROM directory_scanned WHERE owner=name AND checked>?)
      AND NOT EXISTS(SELECT 1 FROM directory_backfill WHERE owner=name AND retry>?)
      ORDER BY name LIMIT ?`,
        tenant,
        now - 3_600_000,
        now,
        limit,
      )
      .toArray();
  }
}
