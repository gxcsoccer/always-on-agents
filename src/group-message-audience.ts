/** A live membership check admits future events. A signed later membership boundary
 * drops that proof, even when a leave and rejoin were reported out of order. */
export class GroupMessageAudience {
  constructor(private sql: SqlStorage) {
    sql.exec(`CREATE TABLE IF NOT EXISTS directory_history_members(
      place TEXT, person TEXT, since INTEGER NOT NULL, boundary INTEGER NOT NULL,
      PRIMARY KEY(place,person))`);
  }

  start(place: string, person: string, now: number) {
    return this.sql.exec<{ since: number }>(
      `INSERT INTO directory_history_members VALUES(?,?,?,0)
       ON CONFLICT(place,person) DO UPDATE SET since=CASE WHEN since=0 THEN max(?,boundary) ELSE since END
       RETURNING since`, place, person, now, now,
    ).one().since;
  }

  since(place: string, person: string) {
    return this.sql.exec<{ since: number }>(
      "SELECT since FROM directory_history_members WHERE place=? AND person=?", place, person,
    ).toArray()[0]?.since;
  }

  boundary(place: string, person: string | null, at: number) {
    // Nobody becomes eligible merely because a membership event arrived. The next read
    // starts a new interval after the live provider proof.
    this.sql.exec(
      `UPDATE directory_history_members SET since=0,boundary=?
       WHERE place=? AND (? IS NULL OR person=?) AND boundary<?`, at, place, person, person, at,
    );
  }
}
