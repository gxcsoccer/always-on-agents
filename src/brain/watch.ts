/**
 * A chat's part in watching repositories (RFC #201): what was opened, as the registry hands it on, kept once for
 * each thing; said one by one while it is new and the hour's share of such words is not used up; the rest said
 * together, once the hour is over. Each is said by the system in fixed words through the outbox, and looked at again
 * just before every attempt to say it (see `gate`): words written earlier are never sent as they were written.
 *
 * The hour is the clock's, as each thing is about to be said: what is under an hour old when it is said, and finds
 * fewer than WATCH_SINGLES said one by one in that hour for its repository, is said by itself; anything else (one
 * more, or one already older than an hour, as after the service was down) waits for the summary, which is said at
 * the end of the hour it was set aside in. So an hour has at most WATCH_SINGLES words of one thing each and one
 * summary for each repository, however much arrives at once and however late.
 */
import { type Dest, type Notice, type Opened, WATCH_SINGLES, noticeOf, summaryOf, watchListOf } from "../connectors/github-watch";
import type { Env } from "../env";
import { registry } from "../registry";
import type { BrainStore, Row, Wakes } from "./store";

const HOUR = 3_600_000;
/** The conversation the system's watching words are kept under: of nobody's, and answering nothing. */
const SESSION = "system:repo-watch";

/** Whether an outbox row is one of these. */
export const isWatchWords = (idem: unknown) => typeof idem === "string" && /^watch(-list|-summary)?:/.test(idem);

export interface WatchHost {
  readonly env: Env;
  /** Keeps words to be sent to this very place, under this name, once. */
  enqueue(idem: string, sessionId: string, text: string, target: string): void;
}

const endOfHour = (at: number) => (Math.floor(at / HOUR) + 1) * HOUR;
const targetOf = (dest: Dest) => JSON.stringify({ connector: dest.connector, address: { app_id: dest.app_id, chat_id: dest.chat } });

export class Watch implements Wakes {
  readonly #s: BrainStore;
  readonly #b: WatchHost;

  constructor(store: BrainStore, host: WatchHost) {
    this.#s = store;
    this.#b = host;
  }

  #session(): string {
    const now = Date.now();
    this.#s.sql.exec("INSERT OR IGNORE INTO sessions (id, session_key, created_at, updated_at) VALUES (?, ?, ?, ?)", `s_${SESSION}`, SESSION, now, now);
    return this.#s.rows<{ id: string }>("SELECT id FROM sessions WHERE session_key = ?", SESSION)[0].id;
  }

  /**
   * One thing that was opened, handed on by the registry: kept to be said here, once however often it is handed on
   * (known again by its numbers, as the outbox row that says it, for as long as that row is kept).
   */
  opened(dest: Dest, item: Opened): void {
    if (this.#s.scope().kind !== "chat" || dest.chat !== this.#s.scope().id) throw new Error("what is opened is said only in the chat it is handed to");
    // (Named for this chat too: the chat service drops a repeat of a name across all of an app's chats.)
    const idem = `watch:${dest.chat}:${item.repo_id}:${item.kind}:${item.object_id}`;
    this.#s.transaction(() => {
      this.#s.sql.exec("INSERT OR IGNORE INTO watch_out (idem, kind, item, dest) VALUES (?, 'one', ?, ?)", idem, JSON.stringify(item), JSON.stringify(dest));
      this.#b.enqueue(idem, this.#session(), "…", targetOf(dest));
    });
  }

  /** What the chat watches, to be said there by the system, as it is when it is sent. */
  list(name: string, dest: Dest): void {
    const idem = `watch-list:${dest.chat}:${name}`;
    this.#s.transaction(() => {
      if (this.#s.rows("SELECT 1 FROM watch_out WHERE idem = ?", idem).length > 0) return;
      this.#s.sql.exec("INSERT INTO watch_out (idem, kind, item, dest) VALUES (?, 'list', '{}', ?)", idem, JSON.stringify(dest));
      this.#b.enqueue(idem, this.#session(), "…", targetOf(dest));
    });
  }

  nextWakeAt(_now: number): number | null {
    const first = this.#s.rows<{ at: number | null }>("SELECT MIN(at) AS at FROM watch_pending")[0]?.at;
    return first == null ? null : endOfHour(first);
  }

  /**
   * At the end of an hour: what was set aside in it is put together for each repository, into the summary that is
   * still to be said if there is one that cannot have reached the chat yet (its words are written as it is sent, so
   * however many hours were missed, one is said), else a new one; what is old is let go.
   */
  due(now: number): void {
    this.#s.sql.exec("DELETE FROM watch_sent WHERE hour < ?", Math.floor(now / HOUR) - 1);
    this.#s.sql.exec("DELETE FROM watch_out WHERE idem NOT IN (SELECT idem FROM outbox WHERE status = 'pending')");
    const ripe = this.#s.rows<{ repo_id: number; dest: string; first: number }>("SELECT repo_id, MIN(dest) AS dest, MIN(at) AS first FROM watch_pending GROUP BY repo_id").filter((each) => endOfHour(each.first) <= now);
    for (const each of ripe) {
      this.#s.transaction(() => {
        const items = this.#s.rows<{ kind: string; opened_at: number; received_at: number }>("SELECT kind, opened_at, received_at FROM watch_pending WHERE repo_id = ?", each.repo_id);
        const waiting = this.#s.rows<{ idem: string; item: string }>("SELECT w.idem, w.item FROM watch_out w JOIN outbox o ON o.idem = w.idem WHERE w.kind = 'summary' AND o.status = 'pending' AND o.uncertain = 0 AND json_extract(w.item, '$.repo_id') = ?", each.repo_id)[0];
        if (waiting) {
          const kept = JSON.parse(waiting.item) as { repo_id: number; items: unknown[] };
          this.#s.sql.exec("UPDATE watch_out SET item = ? WHERE idem = ?", JSON.stringify({ repo_id: each.repo_id, items: [...kept.items, ...items] }), waiting.idem);
        } else {
          const idem = `watch-summary:${this.#s.scope().id}:${each.repo_id}:${now}`;
          this.#s.sql.exec("INSERT INTO watch_out (idem, kind, item, dest) VALUES (?, 'summary', ?, ?)", idem, JSON.stringify({ repo_id: each.repo_id, items }), each.dest);
          this.#b.enqueue(idem, this.#session(), "…", targetOf(JSON.parse(each.dest) as Dest));
        }
        this.#s.sql.exec("DELETE FROM watch_pending WHERE repo_id = ?", each.repo_id);
      });
    }
  }

  /**
   * Just before an attempt to send one of these: looked at afresh, and the words written now, or nothing sent; or
   * not yet, until when (null: a little while). Each is counted in the hour it is sent in, as it is let go, in the
   * same step as it is let go: one by one, at most WATCH_SINGLES a repository; summaries, one. One whose earlier
   * attempt may have reached the chat is never set aside for the summary (it would be said twice), and is said
   * again only within the hour's share, as the outbox lets it be said again at all.
   */
  async gate(row: Row): Promise<"send" | "void" | { hold: number | null }> {
    const out = this.#s.rows<{ kind: string; item: string; dest: string }>("SELECT kind, item, dest FROM watch_out WHERE idem = ?", row.idem)[0];
    if (!out) return "void";
    const tenant = this.#s.scope().tenant;
    const dest = JSON.parse(out.dest) as Dest;
    const now = Date.now();
    const hour = Math.floor(now / HOUR);
    const sent = (kind: "one" | "summary", repoId: number) => this.#s.rows<{ n: number }>("SELECT COUNT(*) AS n FROM watch_sent WHERE hour = ? AND repo_id = ? AND kind = ? AND idem != ?", hour, repoId, kind, row.idem)[0].n;
    const mayHaveArrived = Number(row.uncertain) === 1;
    let notice: Notice;
    let repoId: number;
    if (out.kind === "one") {
      const item = JSON.parse(out.item) as Opened;
      repoId = item.repo_id;
      const share = () => now - item.opened_at < HOUR && sent("one", repoId) < WATCH_SINGLES;
      if (!share()) {
        if (mayHaveArrived) return "void";
        this.#s.transaction(() => {
          this.#s.sql.exec("INSERT OR IGNORE INTO watch_pending (key, repo_id, kind, opened_at, received_at, dest, at) VALUES (?, ?, ?, ?, ?, ?, ?)", row.idem, item.repo_id, item.kind, item.opened_at, item.received_at ?? now, out.dest, now);
          this.#s.sql.exec("DELETE FROM watch_out WHERE idem = ?", row.idem);
        });
        return "void";
      }
      notice = await noticeOf(this.#b.env, tenant, dest, item);
    } else if (out.kind === "summary") {
      const kept = JSON.parse(out.item) as { repo_id: number; items: Parameters<typeof summaryOf>[4] };
      repoId = kept.repo_id;
      // (One summary an hour for a repository: another is said at the end of this one, with whatever has joined it by then.)
      if (sent("summary", repoId) > 0) return { hold: (hour + 1) * HOUR };
      notice = await summaryOf(this.#b.env, tenant, dest, kept.repo_id, kept.items);
    } else {
      repoId = 0;
      notice = await watchListOf(this.#b.env, tenant, dest);
    }
    if ("hold" in notice) return { hold: null };
    if ("say" in notice) {
      const words = notice.say;
      const kind = out.kind;
      // (Counted in the hour it is let go in, in the same step as its words are written. The outbox is flushed by one
      // wake-up at a time, one row at a time: nothing else is counted between the share looked at above and this.)
      this.#s.transaction(() => {
        if (kind !== "list") this.#s.sql.exec("INSERT OR REPLACE INTO watch_sent (idem, hour, repo_id, kind) VALUES (?, ?, ?, ?)", row.idem, hour, repoId, kind);
        this.#s.sql.exec("UPDATE outbox SET text = ? WHERE idem = ? AND status = 'pending'", words, row.idem);
      });
      return "send";
    }
    if ("end" in notice && out.kind !== "list") await registry(this.#b.env).endRepoWatch(tenant, dest.chat, repoId, notice.end);
    this.#s.sql.exec("DELETE FROM watch_out WHERE idem = ?", row.idem);
    return "void";
  }
}
