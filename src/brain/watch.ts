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
    const idem = `watch:${item.repo_id}:${item.kind}:${item.object_id}`;
    this.#s.transaction(() => {
      this.#s.sql.exec("INSERT OR IGNORE INTO watch_out (idem, kind, item, dest) VALUES (?, 'one', ?, ?)", idem, JSON.stringify(item), JSON.stringify(dest));
      this.#b.enqueue(idem, this.#session(), "…", targetOf(dest));
    });
  }

  /** What the chat watches, to be said there by the system, as it is when it is sent. */
  list(name: string, dest: Dest): void {
    const idem = `watch-list:${name}`;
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

  /** At the end of an hour: what was set aside in it is put together, one summary for each repository; what is old is let go. */
  due(now: number): void {
    this.#s.sql.exec("DELETE FROM watch_counted WHERE hour < ?", Math.floor(now / HOUR) - 1);
    this.#s.sql.exec("DELETE FROM watch_out WHERE idem NOT IN (SELECT idem FROM outbox WHERE status = 'pending')");
    const ripe = this.#s.rows<{ repo_id: number; dest: string; first: number }>("SELECT repo_id, MIN(dest) AS dest, MIN(at) AS first FROM watch_pending GROUP BY repo_id").filter((each) => endOfHour(each.first) <= now);
    for (const each of ripe) {
      this.#s.transaction(() => {
        const items = this.#s.rows<{ kind: string; opened_at: number }>("SELECT kind, opened_at FROM watch_pending WHERE repo_id = ?", each.repo_id);
        const idem = `watch-summary:${each.repo_id}:${Math.floor(each.first / HOUR)}`;
        this.#s.sql.exec("INSERT OR IGNORE INTO watch_out (idem, kind, item, dest) VALUES (?, 'summary', ?, ?)", idem, JSON.stringify({ repo_id: each.repo_id, items }), each.dest);
        this.#s.sql.exec("DELETE FROM watch_pending WHERE repo_id = ?", each.repo_id);
        this.#b.enqueue(idem, this.#session(), "…", targetOf(JSON.parse(each.dest) as Dest));
      });
    }
  }

  /**
   * Just before an attempt to send one of these: looked at afresh, and the words written now, or nothing sent.
   * "hold": not to be found out now; it steps aside, and nothing else waits for it.
   */
  async gate(row: Row): Promise<"send" | "void" | "hold"> {
    const out = this.#s.rows<{ kind: string; item: string; dest: string }>("SELECT kind, item, dest FROM watch_out WHERE idem = ?", row.idem)[0];
    if (!out) return "void";
    const tenant = this.#s.scope().tenant;
    const dest = JSON.parse(out.dest) as Dest;
    let notice: Notice;
    let counted: { hour: number; repo_id: number } | undefined;
    if (out.kind === "one") {
      const item = JSON.parse(out.item) as Opened;
      const now = Date.now();
      const hour = Math.floor(now / HOUR);
      const already = this.#s.rows("SELECT 1 FROM watch_counted WHERE idem = ?", row.idem).length > 0;
      const used = this.#s.rows<{ n: number }>("SELECT COUNT(*) AS n FROM watch_counted WHERE hour = ? AND repo_id = ?", hour, item.repo_id)[0].n;
      // (Not new any more, or the hour's share said already: kept for the summary instead, and nothing said of it now.)
      if (!already && (now - item.opened_at >= HOUR || used >= WATCH_SINGLES)) {
        this.#s.transaction(() => {
          this.#s.sql.exec("INSERT OR IGNORE INTO watch_pending (key, repo_id, kind, opened_at, dest, at) VALUES (?, ?, ?, ?, ?, ?)", row.idem, item.repo_id, item.kind, item.opened_at, out.dest, now);
          this.#s.sql.exec("DELETE FROM watch_out WHERE idem = ?", row.idem);
        });
        return "void";
      }
      notice = await noticeOf(this.#b.env, tenant, dest, item);
      counted = { hour, repo_id: item.repo_id };
    } else if (out.kind === "summary") {
      const kept = JSON.parse(out.item) as { repo_id: number; items: Parameters<typeof summaryOf>[4] };
      notice = await summaryOf(this.#b.env, tenant, dest, kept.repo_id, kept.items);
      if ("end" in notice) await registry(this.#b.env).endRepoWatch(tenant, dest.chat, kept.repo_id, notice.end);
    } else notice = await watchListOf(this.#b.env, tenant, dest);
    if ("hold" in notice) return "hold";
    if ("say" in notice) {
      const words = notice.say;
      this.#s.transaction(() => {
        if (counted) this.#s.sql.exec("INSERT OR IGNORE INTO watch_counted (idem, hour, repo_id) VALUES (?, ?, ?)", row.idem, counted.hour, counted.repo_id);
        this.#s.sql.exec("UPDATE outbox SET text = ? WHERE idem = ? AND status = 'pending'", words, row.idem);
      });
      return "send";
    }
    if ("end" in notice && out.kind === "one") await registry(this.#b.env).endRepoWatch(tenant, dest.chat, (JSON.parse(out.item) as Opened).repo_id, notice.end);
    this.#s.sql.exec("DELETE FROM watch_out WHERE idem = ?", row.idem);
    return "void";
  }
}
