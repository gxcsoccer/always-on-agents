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
import { type Dest, type Opened, WATCH_SINGLES, noticeOf, stateNoticeOf, stillDue, summaryOf, watchListOf } from "../connectors/github-watch";
import type { Env } from "../env";
import { type WatchNotice, registry } from "../registry";
import type { BrainStore, Row, Wakes } from "./store";

const HOUR = 3_600_000;
/** The conversation the system's watching words are kept under: of nobody's, and answering nothing. */
const SESSION = "system:repo-watch";

/** Whether an outbox row is one of these. */
export const isWatchWords = (idem: unknown) => typeof idem === "string" && /^watch(-list|-summary|-state)?:/.test(idem);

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

  /**
   * What is to be said of the chat's watches' state (#223), handed on by the registry: kept to be said here once, by
   * its own id, and looked at as it is sent (see gate): of the very watches it names, and where the chat may see the repository.
   */
  state(dest: Dest, notice: WatchNotice): void {
    if (this.#s.scope().kind !== "chat" || dest.chat !== this.#s.scope().id) throw new Error("a watch's state is said only in the chat it is of");
    const idem = `watch-state:${dest.chat}:${notice.id}`;
    this.#s.transaction(() => {
      if (this.#s.rows("SELECT 1 FROM watch_out WHERE idem = ?", idem).length > 0 || this.#s.rows("SELECT 1 FROM outbox WHERE idem = ?", idem).length > 0) return;
      this.#s.sql.exec("INSERT INTO watch_out (idem, kind, item, dest) VALUES (?, 'state', ?, ?)", idem, JSON.stringify(notice), JSON.stringify(dest));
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
   * not yet, until when (null: a little while). What turns on the time (a day from being taken in, an hour from being
   * opened, the hour's share, whether the chat service would still drop a repeat) is judged with the clock read after
   * everything was asked of GitHub and the chat service, in the same step as it is counted and its words written: an
   * answer that took long is not let through on the clock from before it. What is past its day is let go before
   * anything is asked, and for good. `window`: how long the channel drops a repeat of these words.
   */
  async gate(row: Row, window: number | undefined): Promise<"send" | "void" | { hold: number | null }> {
    const out = this.#s.rows<{ kind: string; item: string; dest: string }>("SELECT kind, item, dest FROM watch_out WHERE idem = ?", row.idem)[0];
    if (!out) return "void";
    const tenant = this.#s.scope().tenant;
    const dest = JSON.parse(out.dest) as Dest;
    const mayHaveArrived = Number(row.uncertain) === 1;
    const sent = (kind: "one" | "summary", repoId: number, hour: number) => this.#s.rows<{ n: number }>("SELECT COUNT(*) AS n FROM watch_sent WHERE hour = ? AND repo_id = ? AND kind = ? AND idem != ?", hour, repoId, kind, row.idem)[0].n;
    const drop = () => (this.#s.sql.exec("DELETE FROM watch_out WHERE idem = ?", row.idem), "void" as const);
    // (One that may have reached the chat, once the chat service would no longer drop a repeat of it: not sent again.)
    const late = (now: number) => mayHaveArrived && window !== undefined && row.first_attempt_at != null && now - Number(row.first_attempt_at) >= window;
    if (out.kind === "one") {
      const item = JSON.parse(out.item) as Opened;
      // Said by itself only while under an hour old, within its day, and within the hour's share; otherwise it waits for
      // the summary (one that may have reached the chat already is never counted again there: it is let go).
      const verdict = (now: number): "go" | "aside" | "void" => {
        // (Judged by this clock, not by how old GitHub's clock says it is: the two need not agree.)
        if (!stillDue(item, now) || late(now)) return "void";
        const share = now - item.opened_at < HOUR && sent("one", item.repo_id, Math.floor(now / HOUR)) < WATCH_SINGLES;
        return share ? "go" : mayHaveArrived ? "void" : "aside";
      };
      // (Within the caller's step.)
      const aside = (now: number) => {
        this.#s.sql.exec("INSERT OR IGNORE INTO watch_pending (key, repo_id, kind, opened_at, received_at, dest, at) VALUES (?, ?, ?, ?, ?, ?, ?)", row.idem, item.repo_id, item.kind, item.opened_at, item.received_at ?? now, out.dest, now);
        this.#s.sql.exec("DELETE FROM watch_out WHERE idem = ?", row.idem);
        return "void" as const;
      };
      const before = verdict(Date.now());
      if (before === "void") return drop();
      if (before === "aside") return this.#s.transaction(() => aside(Date.now()));
      const notice = await noticeOf(this.#b.env, tenant, dest, item);
      if ("hold" in notice) return { hold: null };
      if ("end" in notice) await registry(this.#b.env).endRepoWatch(tenant, dest.chat, item.repo_id, notice.end);
      if (!("say" in notice)) return drop();
      const words = notice.say;
      const now = Date.now();
      return this.#s.transaction(() => {
        const after = verdict(now);
        if (after === "void") return drop();
        if (after === "aside") return aside(now);
        this.#letGo(row, words, { hour: Math.floor(now / HOUR), repo_id: item.repo_id, kind: "one" });
        return "send" as const;
      });
    }
    if (out.kind === "summary") {
      const kept = JSON.parse(out.item) as { repo_id: number; items: Parameters<typeof summaryOf>[4] };
      // (What is past its day is let go before anything is asked: a summary of nothing but that ends here.)
      const due = kept.items.filter((each) => stillDue(each));
      if (due.length === 0 || late(Date.now())) return drop();
      if (due.length < kept.items.length) this.#s.sql.exec("UPDATE watch_out SET item = ? WHERE idem = ?", JSON.stringify({ repo_id: kept.repo_id, items: due }), row.idem);
      // (One summary an hour for a repository: another is said at the end of this one, with whatever has joined it by then.)
      if (sent("summary", kept.repo_id, Math.floor(Date.now() / HOUR)) > 0) return { hold: (Math.floor(Date.now() / HOUR) + 1) * HOUR };
      const notice = await summaryOf(this.#b.env, tenant, dest, kept.repo_id, due);
      if ("hold" in notice) return { hold: null };
      if ("end" in notice) await registry(this.#b.env).endRepoWatch(tenant, dest.chat, kept.repo_id, notice.end);
      if (!("say" in notice)) return drop();
      const words = notice.say;
      const now = Date.now();
      return this.#s.transaction(() => {
        if (late(now)) return drop();
        const hour = Math.floor(now / HOUR);
        if (sent("summary", kept.repo_id, hour) > 0) return { hold: (hour + 1) * HOUR };
        this.#letGo(row, words, { hour, repo_id: kept.repo_id, kind: "summary" });
        return "send" as const;
      });
    }
    if (out.kind === "state") {
      const said = await stateNoticeOf(this.#b.env, tenant, dest, JSON.parse(out.item) as WatchNotice);
      if ("hold" in said) return { hold: null };
      if ("end" in said) await registry(this.#b.env).endRepoWatch(tenant, dest.chat, (JSON.parse(out.item) as WatchNotice).repo_id, said.end);
      if (!("say" in said)) return drop();
      const words = said.say;
      return this.#s.transaction(() => {
        if (late(Date.now())) return drop();
        this.#letGo(row, words);
        return "send" as const;
      });
    }
    const notice = await watchListOf(this.#b.env, tenant, dest);
    if ("hold" in notice) return { hold: null };
    if (!("say" in notice)) return drop();
    const words = notice.say;
    return this.#s.transaction(() => {
      if (late(Date.now())) return drop();
      this.#letGo(row, words);
      return "send" as const;
    });
  }

  /** Counted in the hour it is let go in (a list is not), with the words it is let go with: one step, within the caller's. */
  #letGo(row: Row, words: string, counted?: { hour: number; repo_id: number; kind: "one" | "summary" }): void {
    if (counted) this.#s.sql.exec("INSERT OR REPLACE INTO watch_sent (idem, hour, repo_id, kind) VALUES (?, ?, ?, ?)", row.idem, counted.hour, counted.repo_id, counted.kind);
    this.#s.sql.exec("UPDATE outbox SET text = ? WHERE idem = ? AND status = 'pending'", words, row.idem);
  }
}
