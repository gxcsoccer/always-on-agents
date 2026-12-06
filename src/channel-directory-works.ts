import type { DirectoryChange } from "./channel-directory-index";
import type { DirectoryQuery } from "./channel-directory-pages";
export type SortKey = { attention: number; updated: number; id: string; kind: "task" | "turn" };
export type WorkMark = { head: number; after: Record<string, SortKey> };
type BadgeProgress = {
  fingerprint: string;
  mark: WorkMark;
  checked: Record<string, number>;
  count: number;
  expires: number;
};

/** Only ordering and audience keys cross the owner boundary. Each place has its own history floor. */
export class DirectoryWorkIndex {
  constructor(private sql: SqlStorage) {
    sql.exec(`CREATE TABLE IF NOT EXISTS directory_work_versions(
      seq INTEGER PRIMARY KEY AUTOINCREMENT,owner TEXT NOT NULL,kind TEXT NOT NULL,id TEXT NOT NULL,rev INTEGER NOT NULL,
      place TEXT,source TEXT,status TEXT,updated INTEGER,started INTEGER,recipient TEXT,issue INTEGER,repository TEXT,
      until_seq INTEGER,closed_at INTEGER,UNIQUE(owner,kind,id,rev));
      CREATE UNIQUE INDEX IF NOT EXISTS directory_work_live ON directory_work_versions(owner,kind,id) WHERE until_seq IS NULL;
      CREATE INDEX IF NOT EXISTS directory_work_place ON directory_work_versions(place,until_seq,updated,id);
      CREATE TABLE IF NOT EXISTS directory_work_floor(place TEXT PRIMARY KEY,seq INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS directory_badge_progress(viewer TEXT PRIMARY KEY,value TEXT NOT NULL, expires INTEGER NOT NULL);`);
  }
  publish(owner: string, place: string | null, c: Extract<DirectoryChange, { fields: unknown }>) {
    const prev = this.sql
      .exec<{ seq: number; rev: number; place: string | null }>(
        "SELECT seq,rev,place FROM directory_work_versions WHERE owner=? AND kind=? AND id=? AND until_seq IS NULL",
        owner,
        c.kind,
        c.id,
      )
      .toArray()[0];
    if (prev && prev.rev >= c.rev) return;
    const f = c.fields;
    if (prev)
      this.sql.exec("UPDATE directory_work_versions SET until_seq=-1 WHERE seq=?", prev.seq);
    const next = this.sql
      .exec<{ seq: number }>(
        `INSERT INTO directory_work_versions
      (owner,kind,id,rev,place,source,status,updated,started,recipient,issue,repository) VALUES(?,?,?,?,?,?,?,?,?,?,?,?) RETURNING seq`,
        owner,
        c.kind,
        c.id,
        c.rev,
        place,
        f?.source ?? null,
        f?.status ?? null,
        f?.updatedAt ?? null,
        f?.startedAt ?? null,
        f?.recipient
          ? JSON.stringify([f.recipient.issuer, f.recipient.realm, f.recipient.subject])
          : null,
        Number(f?.issue ?? false),
        f?.repository ?? null,
      )
      .one().seq;
    if (!prev) return;
    this.sql.exec(
      "UPDATE directory_work_versions SET until_seq=?,closed_at=? WHERE seq=?",
      next,
      Date.now(),
      prev.seq,
    );
    if (prev.place) {
      const cutoff = this.sql
        .exec<{ n: number | null }>(
          `SELECT max(until_seq) AS n FROM (
        SELECT until_seq FROM directory_work_versions WHERE place=? AND until_seq IS NOT NULL ORDER BY until_seq DESC LIMIT -1 OFFSET 4096
        )`,
          prev.place,
        )
        .one().n;
      if (cutoff)
        this.sql.exec(
          "INSERT INTO directory_work_floor VALUES(?,?) ON CONFLICT(place) DO UPDATE SET seq=max(seq,excluded.seq)",
          prev.place,
          cutoff,
        );
      this.sql.exec(
        "DELETE FROM directory_work_versions WHERE place=? AND until_seq IS NOT NULL AND (closed_at<? OR until_seq<=?)",
        prev.place,
        Date.now() - 900_000,
        cutoff ?? 0,
      );
    } else this.sql.exec("DELETE FROM directory_work_versions WHERE seq=?", prev.seq);
  }
  version(place: string) {
    return this.sql
      .exec<{ n: number }>(
        "SELECT max(coalesce(max(seq),0),coalesce(max(until_seq),0)) AS n FROM directory_work_versions WHERE place=?",
        place,
      )
      .one().n;
  }
  badge(key: string, fingerprint: string): BadgeProgress {
    const now = Date.now();
    this.sql.exec("DELETE FROM directory_badge_progress WHERE expires<=?", now);
    const saved = this.sql
      .exec<{ value: string }>("SELECT value FROM directory_badge_progress WHERE viewer=?", key)
      .toArray()[0];
    if (saved) {
      const prior: BadgeProgress = JSON.parse(saved.value);
      if (prior.fingerprint === fingerprint) return prior;
    }
    return {
      fingerprint,
      mark: { head: this.head(), after: {} },
      checked: {},
      count: 0,
      expires: now + 60_000,
    };
  }
  saveBadge(key: string, state: BadgeProgress | null) {
    if (state)
      this.sql.exec(
        "INSERT OR REPLACE INTO directory_badge_progress VALUES(?,?,?)",
        key,
        JSON.stringify(state),
        state.expires,
      );
    else this.sql.exec("DELETE FROM directory_badge_progress WHERE viewer=?", key);
  }
  head() {
    return this.sql
      .exec<{ n: number }>("SELECT coalesce(max(seq),0) AS n FROM directory_work_versions")
      .one().n;
  }
  keys(
    place: string,
    since: number,
    mark: WorkMark,
    q: DirectoryQuery,
    people: string[],
    limit: number,
    repository?: string,
  ) {
    const floor = this.sql
      .exec<{ seq: number }>("SELECT seq FROM directory_work_floor WHERE place=?", place)
      .toArray()[0];
    if (floor && floor.seq > mark.head) return null;
    const after = mark.after[place];
    return this.sql
      .exec<SortKey>(
        `SELECT kind,id,updated,attention FROM (
      SELECT kind,id,updated,coalesce(recipient IN (SELECT value FROM json_each(?1)),0) AS attention
      FROM directory_work_versions WHERE place=?2 AND started>=?3 AND seq<=?4 AND (until_seq IS NULL OR until_seq>?4)
      AND (?13 IS NULL OR repository=?13) AND (?5 IS NULL OR source=?5) AND (?6 IS NULL OR status=?6 OR (?6='issues' AND issue=1)))
      WHERE (?7=0 OR attention=1) AND (?8 IS NULL OR (-attention,-updated,id,kind)>(?8,?9,?10,?11))
      ORDER BY attention DESC,updated DESC,id,kind LIMIT ?12`,
        JSON.stringify(people),
        place,
        since,
        mark.head,
        q.channel ?? null,
        q.status ?? null,
        Number(q.route === "badge"),
        after ? -after.attention : null,
        after ? -after.updated : null,
        after?.id ?? null,
        after?.kind ?? null,
        limit,
        repository ?? null,
      )
      .toArray();
  }
}
