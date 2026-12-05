import { dueGithubTick, prepareGithubTriggers, triggerMode, type GithubTriggers } from "../connectors/github-trigger-dispatch";
import type { Env } from "../env";
/**
 * Timers: a due timer becomes an event in the inbox; it never runs the agent directly. One part
 * of the Brain, on the shared store.
 */
import { compareTrigger, tickDue } from "../connector-triggers";
import { settled } from "../connectors";
import type { Target } from "../events";
import { TIMER_FROM_BEFORE, TIMER_TO_BE_SET_ANEW } from "./schema";
import { type BrainStore, type Row, TERMINAL_TASK, type Wakes } from "./store";

/** How many times a repeating timer comes round before it ends by itself. */
export const REPEATS = 50;

/**
 * The place a timer speaks at, as it is kept: its target, or null where it has none. One set before
 * places were kept has its place made out here, once, and kept from then on (it does not follow its
 * conversation about): from where that conversation was last answered, where the connector of that
 * address shows it to be that very conversation's (see Channel.settled). Where that cannot be shown
 * it has none, and is marked as to be set anew: it is kept, with when it is next due, fires
 * nothing, and is shown so where timers are listed.
 */
export function placeOfTimer(store: BrainStore, id: string, sessionKey: string): string | null {
  const kept = store.rows<{ target: string | null; before: number }>("SELECT target, before FROM timer_where WHERE timer_id = ?", id)[0];
  if (kept?.before !== TIMER_FROM_BEFORE) return kept?.target ?? null;
  const last = store.rows<{ target: string | null }>("SELECT target FROM sessions WHERE session_key = ?", sessionKey)[0]?.target;
  let made: string | null = null;
  try {
    const own = last ? settled(store.scope(), sessionKey, JSON.parse(last) as Target) : undefined;
    made = own ? JSON.stringify(own) : null;
  } catch {
    made = null;
  }
  store.sql.exec("UPDATE timer_where SET target = ?, before = ? WHERE timer_id = ?", made, made === null ? TIMER_TO_BE_SET_ANEW : 0, id);
  if (made === null) store.log("timer_to_be_set_anew", { timer: id });
  return made;
}

export class Timers implements Wakes {
  readonly #s: BrainStore;

  constructor(store: BrainStore) {
    this.#s = store;
  }

  /**
   * Turns every timer due by `now` into an event, and moves it on or ends it, in one step.
   *
   * A repeating timer has one event waiting at a time: while the last one has not been dealt
   * with, a new firing adds nothing, so a scope that cannot run for a while (its day's usage
   * spent, say) is not met by hundreds of the same reminder when it can again. And it does not
   * repeat for ever: after so many rounds, counted from its first, it ends by itself, and its last
   * event says so, so that one nobody cancelled stops costing a run every time it fires. That
   * is hours for one that fires every few minutes and about a year for a weekly one. Set
   * again, it runs as long again.
   */
  async fireDue(now: number, env: Env) {
    // A plain reminder or task watchdog has no connector delegation. Re-read due rows inside fire().
    const due = triggerMode(env) !== "off" && this.#s.rows(
      "SELECT 1 FROM timers WHERE status='active' AND due_at<=? AND delegation IS NOT NULL LIMIT 1", now).length > 0;
    this.fire(now, due ? await prepareGithubTriggers(env) : undefined);
  }

  fire(now: number, triggers?: GithubTriggers): void {
    this.#s.transaction(() => {
      // Firings of one timer that piled up before only one was kept waiting: the latest stands for them all.
      this.#s.sql.exec(
        "UPDATE inbox SET status = 'done' WHERE source = 'timer' AND kind = 'timer' AND status = 'pending' AND source_id NOT LIKE '%:redo:%' AND id NOT IN (SELECT MAX(id) FROM inbox WHERE source = 'timer' AND kind = 'timer' AND status = 'pending' AND source_id NOT LIKE '%:redo:%' GROUP BY json_extract(principal, '$.id'))",
      );
      for (const timer of this.#s.rows<Row>("SELECT * FROM timers WHERE status = 'active' AND due_at <= ?", now)) {
        const data = timer.data ? JSON.parse(timer.data) : {};
        // One of the agent's own (not a watch over work, which speaks where the work was asked for) that was set
        // before places were kept and whose place cannot be made out: it is not fired, moved on or ended. It stays
        // as it is, to be seen, cancelled and set again by whoever it is for.
        if (!data.task_id) {
          const where = this.#s.rows<{ before: number }>("SELECT before FROM timer_where WHERE timer_id = ?", timer.id)[0]?.before;
          if (where === TIMER_TO_BE_SET_ANEW || (where === TIMER_FROM_BEFORE && placeOfTimer(this.#s, String(timer.id), String(timer.session_key)) === null)) continue;
        }
        // A watchdog for a task that already ended has nothing to say.
        const stale = data.task_id && TERMINAL_TASK.has(this.#s.rows<Row>("SELECT status FROM tasks WHERE id = ?", data.task_id)[0]?.status);
        // Until when it repeats: fixed the first time it is found due, as its first round and the
        // rounds after it. The wait before the first round is not counted, and rounds slept
        // through are. (One set before this was kept has it fixed here too, from now on.)
        if (timer.every_s && typeof data.until !== "number") {
          data.until = timer.due_at + (REPEATS - 1) * timer.every_s * 1_000;
          this.#s.sql.exec("UPDATE timers SET data = ? WHERE id = ?", JSON.stringify(data), timer.id);
        }
        const last = Boolean(timer.every_s) && now >= data.until;
        const waiting = Boolean(timer.every_s) && this.#s.rows("SELECT 1 FROM inbox WHERE source = 'timer' AND status = 'pending' AND json_extract(principal, '$.id') = ? LIMIT 1", timer.id).length > 0;
        // The last one says that it ended, and stands in place of one still waiting: one reminder, not two.
        if (last && waiting) this.#s.sql.exec("UPDATE inbox SET status = 'done' WHERE source = 'timer' AND status = 'pending' AND json_extract(principal, '$.id') = ?", timer.id);
        let fire = !stale && (!waiting || last);
        if (triggers && timer.delegation) {
          fire = dueGithubTick(triggers, fire, timer.every_s ? "recurring" : "once", Boolean(stale), Boolean(waiting), last,
            (event, fields) => this.#s.log(event, fields));
        } else compareTrigger("timer", fire, () => tickDue(timer.every_s ? "recurring" : "once", Boolean(stale), Boolean(waiting), last),
          (event, fields) => this.#s.log(event, fields));
        if (fire) {
          this.#s.insertEvent({
            source: "timer",
            source_id: `${timer.id}:${timer.due_at}`,
            kind: data.task_id ? "task.overdue" : "timer",
            session_key: timer.session_key,
            principal: { kind: "timer", id: timer.id, explicit: false },
            text: timer.every_s ? `${timer.note}\n  (${last ? `this repeating timer has run its ${REPEATS} rounds and has now ended: set it again only if it is still needed` : `a repeating timer, id ${timer.id}: cancel it once what it is for is done or no longer wanted`})` : timer.note,
            data,
          });
        }
        if (timer.every_s && !stale && !last) {
          // Skip occurrences that were missed while asleep rather than firing them all at once.
          const next = Math.max(timer.due_at + timer.every_s * 1_000, now + timer.every_s * 1_000);
          this.#s.sql.exec("UPDATE timers SET due_at = ? WHERE id = ?", next, timer.id);
        } else {
          this.#s.sql.exec("UPDATE timers SET status = 'done' WHERE id = ?", timer.id);
        }
      }
    });
  }

  nextWakeAt(_now: number): number | null {
    return this.#s.rows<{ due_at: number | null }>("SELECT MIN(due_at) AS due_at FROM timers WHERE status = 'active' AND id NOT IN (SELECT timer_id FROM timer_where WHERE before = ?)", TIMER_TO_BE_SET_ANEW)[0]?.due_at ?? null;
  }
}
