import type { Place } from "./channel-directory-types";
import type { BindingKey } from "./brain/directory-bindings";
import type { ChannelDirectoryIndex } from "./channel-directory-index";

export type Audience = ReturnType<ChannelDirectoryIndex["audiences"]>[number];
export type DirectoryQuery = {
  route: "places" | "bindings" | "messages" | "works" | "workflows" | "badge";
  status?:string|null;
  kind: BindingKey["kind"] | null;
  place: string | null;
  cursor: string | null;
  limit: number;
  view?: "recent" | "search";
  channel?: Place["channel"] | "timer";
  term?: string;
  advance?: boolean;
};
export type Position = {
  parent: string;
  key: string | null;
  inside: boolean;
  finished?: boolean;
  unknowns?: Record<string, number>;
};
export type DirectorySnapshot = {
  places: number;
  bindings: number;
  at: number;
  position: Position;
  guards: Record<string, number>;
  matches?: { parent: string; child: string }[];
  messages?: { before: number; ceiling: number; since: number };
  work?:import("./channel-directory-works").WorkMark;
};
export type PlaceHandle = { parent: string; child: string; rev: number };
// Pagination snapshots expire quickly; place handles identify URLs and sidebar links across a session
// without granting access (every read still checks generation, revision, and live membership).
const lifetime = 15 * 60_000;
const handleLifetime = 24 * 60 * 60_000;

/** Handles contain no client-readable coordinates. Cursors only evict other cursors of this primary viewer. */
export class DirectoryPages {
  constructor(readonly sql: SqlStorage) {
    sql.exec(`CREATE TABLE IF NOT EXISTS directory_handles(
      tenant TEXT,person TEXT,generation TEXT,parent TEXT,child TEXT,rev INTEGER,handle TEXT,expires INTEGER,
      PRIMARY KEY(tenant,person,generation,parent,child,rev),UNIQUE(tenant,person,handle));
      CREATE INDEX IF NOT EXISTS directory_handles_expiry ON directory_handles(expires);
      CREATE TABLE IF NOT EXISTS directory_cursors(tenant TEXT,person TEXT,handle TEXT,generation TEXT,filters TEXT,payload TEXT,expires INTEGER,
        PRIMARY KEY(tenant,person,handle));
      CREATE INDEX IF NOT EXISTS directory_cursors_expiry ON directory_cursors(expires);
      CREATE TABLE IF NOT EXISTS directory_refresh(tenant TEXT,person TEXT,generation TEXT,filters TEXT,position TEXT,expires INTEGER,
        PRIMARY KEY(tenant,person,generation,filters));`);
  }

  first(): DirectorySnapshot {
    const head = this.sql
      .exec<{
        places: number;
        bindings: number;
      }>("SELECT coalesce((SELECT max(rowid) FROM directory_places),0) AS places,coalesce((SELECT max(rowid) FROM directory_bindings),0) AS bindings")
      .one();
    return { ...head, at: Date.now(), position: { parent: "", key: null, inside: false }, guards: {} };
  }

  revoke(tenant: string, person: string, parent: string) {
    this.sql.exec(
      "DELETE FROM directory_handles WHERE tenant=? AND person=? AND parent=?",
      tenant,
      person,
      parent,
    );
    this.sql.exec(
      `DELETE FROM directory_cursors WHERE tenant=? AND person=? AND EXISTS(
      SELECT 1 FROM json_each(directory_cursors.payload,'$.guards') WHERE key=?)`,
      tenant,
      person,
      parent,
    );
  }

  resolve(tenant: string, person: string, gen: string, handle: string) {
    return this.sql
      .exec<PlaceHandle>(
        `SELECT h.parent,h.child,h.rev FROM directory_handles h
      JOIN directory_places p ON p.place=h.parent AND p.active=1 AND p.revision=h.rev
      WHERE h.tenant=? AND h.person=? AND h.generation=? AND h.handle=? AND h.expires>?`,
        tenant,
        person,
        gen,
        handle,
        Date.now(),
      )
      .toArray()[0];
  }

  /** Slide a handle's expiry forward only after live authorization for this request has passed. */
  touch(tenant: string, person: string, gen: string, handle: string) {
    this.sql.exec(
      `UPDATE directory_handles SET expires=?
      WHERE tenant=? AND person=? AND generation=? AND handle=?`,
      Date.now() + handleLifetime,
      tenant,
      person,
      gen,
      handle,
    );
  }

  issue(tenant: string, person: string, gen: string, a: Audience, child = "") {
    return this.sql
      .exec<{ handle: string }>(
        `INSERT INTO directory_handles VALUES(?,?,?,?,?,?,?,?)
      ON CONFLICT(tenant,person,generation,parent,child,rev) DO UPDATE SET expires=excluded.expires RETURNING handle`,
        tenant,
        person,
        gen,
        a.place,
        child,
        a.revision,
        crypto.randomUUID(),
        Date.now() + handleLifetime,
      )
      .one().handle;
  }

  after(tenant: string, person: string, gen: string, q: DirectoryQuery): DirectorySnapshot | null {
    if (q.cursor === null) {
      const fresh = this.first();
      if (!q.place && (!q.view || q.advance)) {
        const row = this.sql
          .exec<{
            position: string;
          }>("SELECT position FROM directory_refresh WHERE tenant=? AND person=? AND generation=? AND filters=? AND expires>?", tenant, person, gen, this.filters(q), Date.now())
          .toArray()[0];
        if (row) fresh.position = JSON.parse(row.position);
      }
      return fresh;
    }
    const row = this.sql
      .exec<{ payload: string }>(
        `SELECT payload FROM directory_cursors
      WHERE tenant=? AND person=? AND handle=? AND generation=? AND filters=? AND expires>?`,
        tenant,
        person,
        q.cursor,
        gen,
        this.filters(q),
        Date.now(),
      )
      .toArray()[0];
    if (!row) return null;
    const snapshot: DirectorySnapshot = JSON.parse(row.payload);
    // Compare only previously admitted audiences. Changes elsewhere cannot shorten this viewer's page.
    const changed = this.sql
      .exec(
        `SELECT 1 FROM json_each(?) g LEFT JOIN directory_places p ON p.place=g.key
      WHERE p.place IS NULL OR p.active=0 OR p.revision<>g.value LIMIT 1`,
        JSON.stringify(snapshot.guards),
      )
      .toArray();
    return changed.length ? null : snapshot;
  }

  refresh(tenant: string, person: string, gen: string, q: DirectoryQuery, position: Position | null) {
    const filters = this.filters(q);
    this.sql.exec(
      "DELETE FROM directory_refresh WHERE expires<=? OR (tenant=? AND person=? AND filters=?)",
      Date.now(),
      tenant,
      person,
      filters,
    );
    if (position)
      this.sql.exec(
        "INSERT INTO directory_refresh VALUES(?,?,?,?,?,?)",
        tenant,
        person,
        gen,
        filters,
        JSON.stringify(position),
        Date.now() + lifetime,
      );
    if (q.view === "search")
      this.sql.exec(
        "DELETE FROM directory_refresh WHERE rowid IN (SELECT rowid FROM directory_refresh WHERE tenant=? AND person=? AND json_extract(filters,'$[1]')='search' ORDER BY rowid DESC LIMIT -1 OFFSET 8)",
        tenant,
        person,
      );
  }

  save(tenant: string, person: string, gen: string, q: DirectoryQuery, snapshot: DirectorySnapshot) {
    const handle = crypto.randomUUID(),
      now = Date.now();
    this.sql.exec("DELETE FROM directory_cursors WHERE expires<=?", now);
    this.sql.exec("DELETE FROM directory_handles WHERE expires<=?", now);
    this.sql.exec(
      "INSERT INTO directory_cursors VALUES(?,?,?,?,?,?,?)",
      tenant,
      person,
      handle,
      gen,
      this.filters(q),
      JSON.stringify(snapshot),
      snapshot.at + lifetime,
    );
    this.sql.exec(
      "DELETE FROM directory_cursors WHERE rowid IN (SELECT rowid FROM directory_cursors WHERE tenant=? AND person=? ORDER BY rowid DESC LIMIT -1 OFFSET 8)",
      tenant,
      person,
    );
    return handle;
  }

  private filters(q: DirectoryQuery) {
    if (q.view) return JSON.stringify([q.route,q.view,q.channel ?? null,q.term ?? "",q.limit]);
    const base = [q.route,q.kind,q.place,q.limit];
    return JSON.stringify(q.route==="works" ? [...base,q.channel??null,q.status??null] : base);
  }

  bindings(a: Audience, kind: BindingKey["kind"] | null, after: string, snapshot: number, limit: number) {
    return this.sql
      .exec<BindingKey & { key: string }>(
        `SELECT kind,id,kind||char(31)||id AS key FROM directory_bindings
      WHERE place=? AND (? IS NULL OR kind=?) AND (kind||char(31)||id)>? AND rowid<=? ORDER BY kind,id LIMIT ?`,
        a.place,
        kind,
        kind,
        after,
        snapshot,
        limit,
      )
      .toArray();
  }
}
