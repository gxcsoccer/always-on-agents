import type { Entry } from "./connectors/declarations";
import { parseScope } from "./events";
import { GroupMessageAudience } from "./group-message-audience";
import type { WorkIndexFields } from "./brain/directory-works";
import { DirectoryWorkIndex } from "./channel-directory-works";

export type DirectoryOrigin =
  | { channel: "web" | "feishu_dm"; entry: Entry }
  | { channel: "feishu_group"; realm: string };

export type DirectoryChange =
  | {kind:"turn"|"task"; id:string; rev:number; origin:DirectoryOrigin|null; fields:WorkIndexFields|null}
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
  private historyAudience?: GroupMessageAudience;

  private workIndex?: DirectoryWorkIndex;
  works() { return this.workIndex ??= new DirectoryWorkIndex(this.sql); }

  groupHistory() {
    return this.historyAudience ??= new GroupMessageAudience(this.sql);
  }

  private historyBoundary(place: string, person: string | null, at: number) {
    if (this.historyAudience || this.sql.exec("SELECT 1 FROM sqlite_master WHERE name='directory_history_members'").toArray().length)
      this.groupHistory().boundary(place, person, at);
  }
  constructor(readonly storage: DurableObjectStorage) {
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
      CREATE TABLE IF NOT EXISTS directory_view_denials(
        tenant TEXT NOT NULL,person TEXT NOT NULL,generation TEXT NOT NULL,place TEXT NOT NULL,
        linked TEXT,checked INTEGER NOT NULL,expires INTEGER NOT NULL,
        PRIMARY KEY(tenant,person,generation,place));
      CREATE INDEX IF NOT EXISTS directory_view_denial_expiry ON directory_view_denials(expires);
      CREATE INDEX IF NOT EXISTS directory_view_denial_place ON directory_view_denials(tenant,place);
      CREATE TABLE IF NOT EXISTS directory_recent_unknowns(
        tenant TEXT NOT NULL,person TEXT NOT NULL,generation TEXT NOT NULL,place TEXT NOT NULL,
        linked TEXT,checked INTEGER NOT NULL,attempts INTEGER NOT NULL,expires INTEGER NOT NULL,
        PRIMARY KEY(tenant,person,generation,place));
      CREATE INDEX IF NOT EXISTS directory_unknown_expiry ON directory_recent_unknowns(expires);
      CREATE INDEX IF NOT EXISTS directory_unknown_place ON directory_recent_unknowns(tenant,place);
      CREATE TABLE IF NOT EXISTS directory_witnesses(place TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS directory_link_state(place TEXT PRIMARY KEY,versions TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS directory_scanned(owner TEXT PRIMARY KEY,checked INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS directory_excluded(place TEXT PRIMARY KEY,revision INTEGER NOT NULL,reason TEXT NOT NULL,expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS directory_progress(tenant TEXT PRIMARY KEY,last_ack_at INTEGER NOT NULL,replay_lag_ms INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS directory_backfill(owner TEXT PRIMARY KEY,retry INTEGER NOT NULL);
      CREATE VIEW IF NOT EXISTS directory_owners AS SELECT tenant,name,first_at FROM scopes WHERE kind IN ('user','chat')
        UNION ALL SELECT l.tenant,l.tenant||':chat:'||l.chat,min(l.linked_at) FROM chat_repo_links l
        JOIN github_installations i ON i.tenant=l.tenant AND i.installation_id=l.installation
        WHERE l.repo_id_source='verified' AND l.app_id IS NOT NULL AND l.tenant_key IS NOT NULL
        AND NOT EXISTS(SELECT 1 FROM scopes WHERE name=l.tenant||':chat:'||l.chat) GROUP BY l.tenant,l.chat;
    `);
  }

  private place(owner: string, origin: DirectoryOrigin, witnessed = true) {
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
    const place = this.sql
      .exec<{
        place: string;
      }>(
        "SELECT place FROM directory_places WHERE owner=? AND origin=?",
        owner,
        key,
      )
      .one().place;
    if (origin.channel === "feishu_group" && witnessed) {
      this.sql.exec(
        "INSERT OR IGNORE INTO directory_witnesses VALUES(?)",
        place,
      );
      this.sql.exec(
        "UPDATE directory_places SET active=1,revision=revision+1 WHERE place=? AND active=0 AND changed=0",
        place,
      );
    }
    return place;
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
      }>(
        "SELECT active FROM directory_people WHERE tenant=? AND person=? AND place=?",
        tenant,
        entryKey(person),
        place,
      )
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
    if (!updated.toArray().length) return;
    if (active) {
      const identity = entryKey(person);
      // Only this identity's newer participation resets its denial or uncertainty.
      for (const table of ["directory_view_denials", "directory_recent_unknowns"]) {
        this.sql.exec(
          `DELETE FROM ${table} WHERE tenant=? AND place=? AND (person=? OR linked=?) AND checked<=?`,
          tenant, place, identity, identity, at,
        );
      }
    }
    if (prior?.active !== Number(active))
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
        if (change.kind==="task" || change.kind==="turn") {
          const place=origin && this.place(owner,origin);
          if(place && origin && origin.channel!=="feishu_group") this.edge(tenant,place,origin.entry,true,0);
          this.works().publish(owner,place,change);
          continue;
        }
        const previous = this.sql
          .exec<{
            rev: number;
          }>(
            "SELECT rev FROM directory_bindings WHERE owner=? AND kind=? AND id=?",
            owner,
            change.kind,
            change.id,
          )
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
      this.sql.exec("DELETE FROM directory_excluded WHERE place=?",place);
      if (op === "installed" || op === "removed") {
        this.historyBoundary(place, null, at);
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
        for (const subject of people) {
          const person = { issuer: "feishu", realm, subject };
          this.historyBoundary(place, entryKey(person), at);
          this.edge(tenant, place, person, op === "joined", at);
        }
      }
    });
  }

  /** A verified directory admin can also discover group places. Private places still require the primary entry. */
  audiences(
    tenant: string,
    primary: Entry,
    linked: Entry | null,
    admin: boolean,
    after: string,
    limit: number,
    only?: string,
    snapshot = Number.MAX_SAFE_INTEGER,
    view?: "private" | "groups" | "recent_groups",
    generation?: string,
  ) {
    return this.sql
      .exec<{
        place: string;
        owner: string;
        origin: string;
        channel: string;
        realm: string;
        revision: number;
        activity: number | null;
      }>(
        `WITH eligible(place) AS (
      SELECT place FROM directory_people WHERE tenant=?1 AND person=?2 AND active=1 AND place>?5 AND (?7 IS NULL OR place=?7)
      UNION SELECT e.place FROM directory_people e JOIN directory_places p ON p.place=e.place
        WHERE e.tenant=?1 AND e.person=?3 AND e.active=1 AND p.channel='feishu_group' AND e.place>?5 AND (?7 IS NULL OR e.place=?7)
      UNION SELECT place FROM directory_places WHERE ?4 AND tenant=?1 AND channel='feishu_group' AND active=1 AND place>?5 AND (?7 IS NULL OR place=?7))
      SELECT p.place,p.owner,p.origin,p.channel,p.realm,p.revision,
      CASE WHEN ?10 IS NOT NULL THEN coalesce(
        (SELECT max(h.at) FROM directory_people h WHERE h.tenant=?1 AND h.person IN (?2,?3) AND h.place=p.place AND h.active=1),
        CASE WHEN ?4 AND p.channel='feishu_group' THEN
          max(p.changed,coalesce((SELECT max(h.at) FROM directory_people h WHERE h.place=p.place),0))
        END
      ) END AS activity FROM eligible e JOIN directory_places p ON p.place=e.place
      WHERE p.tenant=?1 AND p.active=1 AND p.rowid<=?8 AND (p.channel<>'feishu_group' OR p.changed>0
      OR EXISTS(SELECT 1 FROM directory_witnesses w WHERE w.place=p.place)
      OR EXISTS(SELECT 1 FROM directory_people e WHERE e.place=p.place)
      OR EXISTS(SELECT 1 FROM directory_bindings b WHERE b.place=p.place)
      OR EXISTS(SELECT 1 FROM chat_repo_links l JOIN github_installations i ON i.tenant=l.tenant AND i.installation_id=l.installation
        WHERE l.tenant=p.tenant AND l.chat=substr(p.owner,length(p.tenant)+7) AND l.repo_id_source='verified'
        AND l.repo_id IS NOT NULL AND l.app_id=json_extract(p.realm,'$[0]') AND l.tenant_key=json_extract(p.realm,'$[1]')))
      AND (?10 IS NOT NULL OR NOT EXISTS(SELECT 1 FROM directory_excluded x WHERE x.place=p.place AND x.revision=p.revision AND x.expires>?9 AND (x.reason='absent' OR NOT ?4)))
      AND (?10 IS NULL OR NOT EXISTS(SELECT 1 FROM directory_view_denials d
        WHERE d.tenant=?1 AND d.person=?2 AND d.generation=?10 AND d.place=p.place AND d.expires>?9))
      ${view === "recent_groups" ? `AND NOT EXISTS(SELECT 1 FROM directory_recent_unknowns u WHERE
        u.tenant=?1 AND u.person=?2 AND u.generation=?10 AND u.place=p.place AND u.attempts>=2 AND u.expires>?9)` : ""}
      ${view === "private" ? "AND p.channel IN ('web','feishu_dm') AND p.owner=?11 AND p.origin=json_array(p.channel,?2)" : view ? "AND p.channel='feishu_group'" : ""}
      ORDER BY ${view === "recent_groups" ? "activity DESC," : ""} e.place LIMIT ?6`,
        tenant,
        entryKey(primary),
        linked ? entryKey(linked) : null,
        Number(admin),
        after,
        limit,
        only ?? null,
        snapshot,
        Date.now(),
        generation ?? null,
        ...(view === "private" ? [tenant + ":user:" + primary.subject] : []),
      )
      .toArray();
  }

  denyForViewer(
    tenant: string,
    person: string,
    linked: Entry | undefined,
    generation: string,
    place: string,
  ) {
    const now = Date.now();
    this.sql.exec("DELETE FROM directory_view_denials WHERE expires<=?", now);
    this.sql.exec(
      "INSERT OR REPLACE INTO directory_view_denials VALUES(?,?,?,?,?,?,?)",
      tenant, person, generation, place, linked ? entryKey(linked) : null, now, now + 600_000,
    );
    this.sql.exec(
      `DELETE FROM directory_view_denials WHERE rowid IN (
        SELECT rowid FROM directory_view_denials WHERE tenant=? AND person=? ORDER BY rowid DESC LIMIT -1 OFFSET 128)`,
      tenant, person,
    );
  }

  recordRecentUnknown(tenant: string, person: string, linked: Entry | undefined, generation: string, place: string) {
    const now = Date.now();
    this.sql.exec("DELETE FROM directory_recent_unknowns WHERE expires<=?", now);
    this.sql.exec(
      `INSERT INTO directory_recent_unknowns VALUES(?,?,?,?,?,?,1,?)
        ON CONFLICT(tenant,person,generation,place) DO UPDATE SET
        checked=excluded.checked, attempts=min(2,directory_recent_unknowns.attempts+1), expires=excluded.expires`,
      tenant, person, generation, place, linked ? entryKey(linked) : null, now, now + 600_000,
    );
    this.sql.exec(
      `DELETE FROM directory_recent_unknowns WHERE rowid IN (
        SELECT rowid FROM directory_recent_unknowns WHERE tenant=? AND person=? ORDER BY checked DESC,rowid DESC LIMIT -1 OFFSET 128)`,
      tenant, person,
    );
  }

  clearRecentUnknown(tenant: string, person: string, generation: string, place: string) {
    this.sql.exec("DELETE FROM directory_recent_unknowns WHERE tenant=? AND person=? AND generation=? AND place=?",
      tenant, person, generation, place);
  }

  hasRecentCooldown(tenant: string, person: string, generation: string) {
    return this.sql.exec(
      "SELECT 1 FROM directory_recent_unknowns WHERE tenant=? AND person=? AND generation=? AND attempts>=2 AND expires>? LIMIT 1",
      tenant, person, generation, Date.now(),
    ).toArray().length > 0;
  }

  exclude(place: string, revision: number, reason: "large" | "absent") {
    this.sql.exec(
      "INSERT OR REPLACE INTO directory_excluded VALUES(?,?,?,?)",
      place,
      revision,
      reason,
      Date.now() + 600_000,
    );
  }

  installationChanged(tenant: string, installation: string) {
    // One native write invalidates old handles. The alarm visits affected owners twelve at a time.
    const owners =
      "SELECT l.tenant||':chat:'||l.chat FROM chat_repo_links l WHERE l.tenant=? AND l.installation=?";
    this.sql.exec(
      "UPDATE directory_places SET revision=revision+1 WHERE owner IN (" +
        owners +
        ")",
      tenant,
      installation,
    );
    this.sql.exec(
      "DELETE FROM directory_scanned WHERE owner IN (" + owners + ")",
      tenant,
      installation,
    );
  }

  registerLinkedGroup(owner: string) {
    const { tenant, kind, id } = parseScope(owner);
    if (kind !== "chat") return;
    const realms = new Map<string, string[]>();
    for (const row of this.sql.exec<{
      app_id: string;
      tenant_key: string;
      version: string;
    }>(
      `SELECT l.app_id,l.tenant_key,l.version
      FROM chat_repo_links l JOIN github_installations i ON i.tenant=l.tenant AND i.installation_id=l.installation
      WHERE l.tenant=? AND l.chat=? AND l.repo_id_source='verified' AND l.repo_id IS NOT NULL
      AND l.app_id IS NOT NULL AND l.tenant_key IS NOT NULL ORDER BY l.version`,
      tenant,
      id,
    )) {
      const realm = JSON.stringify([row.app_id, row.tenant_key]);
      if (!realms.has(realm)) realms.set(realm, []);
      realms.get(realm)!.push(row.version);
    }
    for (const realm of realms.keys())
      this.place(owner, { channel: "feishu_group", realm }, false);
    for (const { place, realm } of this.sql
      .exec<{
        place: string;
        realm: string;
      }>(
        "SELECT place,realm FROM directory_places WHERE owner=? AND channel='feishu_group'",
        owner,
      )
      .toArray()) {
      const versions = JSON.stringify(realms.get(realm) ?? []);
      const previous = this.sql
        .exec<{
          versions: string;
        }>("SELECT versions FROM directory_link_state WHERE place=?", place)
        .toArray()[0];
      if (previous?.versions === versions || (!previous && versions === "[]"))
        continue;
      this.sql.exec(
        "INSERT OR REPLACE INTO directory_link_state VALUES(?,?)",
        place,
        versions,
      );
      // A group discovered solely through its installation disappears with its last verified placement.
      this.sql.exec(
        `UPDATE directory_places SET revision=revision+1,active=CASE
        WHEN changed<>0 OR EXISTS(SELECT 1 FROM directory_witnesses WHERE place=?1)
          OR EXISTS(SELECT 1 FROM directory_people WHERE place=?1)
          OR EXISTS(SELECT 1 FROM directory_bindings WHERE place=?1) THEN active ELSE ?2 END WHERE place=?1`,
        place,
        Number(versions !== "[]"),
      );
    }
  }

  // A GitHub installation belongs to this tenant today and the verified link belongs to this realm.
  // The native link version distinguishes two placements of one repository and disappears on unlink.
  sources(tenant: string, chat: string, realm: string, snapshot = Number.MAX_SAFE_INTEGER) {
    return this.sourceWindow(tenant, chat, realm, snapshot).map(({ version, repo }) => ({ version, repo }));
  }

  sourceWindow(
    tenant: string,
    chat: string,
    realm: string,
    snapshot: number,
    options?: { recent?: boolean; after?: string; only?: string; limit: number },
  ) {
    const [app, org] = JSON.parse(realm) as [string, string];
    return this.sql
      .exec<{ version: string; repo: string; repository: string; at: number }>(
        `SELECT l.version,l.repo,l.linked_at AS at,cast(l.repo_id AS TEXT) AS repository FROM chat_repo_links l
      JOIN github_installations i ON i.installation_id=l.installation AND i.tenant=l.tenant
      WHERE l.tenant=? AND l.chat=? AND l.app_id=? AND l.tenant_key=? AND l.repo_id_source='verified'
      AND l.repo_id IS NOT NULL AND l.linked_at<=?
      AND (? IS NULL OR l.version>?) AND (? IS NULL OR l.version=?)
      ORDER BY ${options?.recent ? "l.linked_at DESC," : ""} l.version LIMIT ?`,
        tenant,
        chat,
        app,
        org,
        snapshot,
        options?.after ?? null,
        options?.after ?? null,
        options?.only ?? null,
        options?.only ?? null,
        options?.limit ?? -1,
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
        now - 7 * 86400_000,
        now,
        limit,
      )
      .toArray();
  }
}
