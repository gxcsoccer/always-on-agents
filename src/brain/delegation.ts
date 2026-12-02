/**
 * What a timer was given to do in the name of whoever set it (RFC #228, docs/design/timer-acts-as-setter.zh-CN.md):
 * made once, as it is set, from that person's own messages; kept with the timer; and gone by when it fires, in the
 * place it was set, for the repositories they named and nothing but reading them and saying things there. Whether it
 * still stands is asked each time, from what is kept: the timer not called off, and what it was made from not taken back
 * or changed, as the connector said (by the identifiers of each message's revision, kept with it: never the words).
 */
import type { BrainStore, InboxRow } from "./store";
import { standingOfMark } from "./revisions";

/** One message a delegation was made from, by its revision's identifiers as its connector gave them. */
export type Mark = { subject: string; revision: number; holder: string };

export interface Delegation {
  connector: string;
  person: string;
  origin: Record<string, string>;
  /** Where it was set, and where what is done of it is said: the timer's own place. */
  place: string | null;
  /** The repositories the person named, in setting it, in their own words (or in a message they replied to). */
  repos: string[];
  /** The tools a run of it may use: those of the person's then that read, and nothing that writes. */
  tools: string[];
  actions: ["read", "say"];
  made_from: Mark[];
  created_at: number;
}

/** The timer a run was started by the firing of, where that is all it was started by. */
export function firingOf(basis: InboxRow[]): string | undefined {
  if (basis.length !== 1 || basis[0].source !== "timer" || basis[0].kind !== "timer") return undefined;
  const id = (JSON.parse(basis[0].principal) as { id?: unknown }).id;
  return typeof id === "string" ? id : undefined;
}

/** What a timer was given to do, as it was set; none for one set by a run that acted for nobody, or set before these were kept. */
export function delegationOf(store: BrainStore, timer: string): Delegation | undefined {
  const row = store.rows<{ delegation: string | null }>("SELECT delegation FROM timers WHERE id = ?", timer)[0];
  if (!row?.delegation) return undefined;
  try {
    return JSON.parse(row.delegation) as Delegation;
  } catch {
    return undefined;
  }
}

/**
 * Whether a timer's delegation stands now: there is one (and, where it is named by when it was made, that very one), the
 * timer was not called off (one that ended by itself is not called off), and nothing it was made from was taken back or
 * changed. A repeated or older word of a message is not a change (see Revisions).
 */
export function delegationStands(store: BrainStore, timer: string, made?: number): "live" | "none" | "cancelled" | "withdrawn" {
  const d = delegationOf(store, timer);
  if (!d || (made !== undefined && d.created_at !== made)) return "none";
  const status = store.rows<{ status: string }>("SELECT status FROM timers WHERE id = ?", timer)[0]?.status;
  if (status === undefined) return "none";
  if (status === "cancelled") return "cancelled";
  if (d.made_from.some((mark) => standingOfMark(store, mark) !== "stands")) return "withdrawn";
  return "live";
}

/** What a message's revision is taken as where its connector gives none with it: as it was heard, until it says otherwise. */
export const AS_HEARD = "as-heard";

/**
 * Each message's revision, as its connector gave it with the message; or, for one it gave none with, the message by its
 * own name (`<source>:message:<id>`) as it was heard, which word of it being taken back (see Revisions) ends.
 */
export function markOf(event: InboxRow): Mark | undefined {
  const data = event.data ? (JSON.parse(event.data) as { subject?: unknown; revision?: unknown; holder?: unknown }) : {};
  if (typeof data.subject === "string") return { subject: data.subject, revision: Number(data.revision ?? 0), holder: String(data.holder ?? "") };
  return event.source_id ? { subject: `${event.source}:message:${event.source_id}`, revision: 0, holder: AS_HEARD } : undefined;
}

/** Keeps what is known of each mark's message, for one it is not known of yet: as heard. Within the caller's step. */
export function noteMarks(store: BrainStore, marks: Mark[]): void {
  for (const mark of marks) store.sql.exec("INSERT OR IGNORE INTO revisions (subject, revision, deleted, holder) VALUES (?, ?, 0, ?)", mark.subject, mark.revision, mark.holder);
}

/**
 * The name a reason given about a timer's delegation is said under, once (see Outbox.notify): kept, and said once again
 * only after the delegation was used well since it was last said (see usedWell). `kind`: reasons found as a run starts,
 * or the setter's authorisation lapsing as it is used.
 */
export function tellOnce(store: BrainStore, timer: string, kind: "start" | "lapse", why: string): string {
  const epoch = Number(store.meta(`delegation_epoch:${timer}:${kind}`) ?? 0);
  store.setMeta(`delegation_told:${timer}:${kind}`, "1");
  return `delegation:${timer}:${why}:${kind}:${epoch}`;
}

/** The delegation was used well (a run started on it; something read on it): a reason said before may be said once again. */
export function usedWell(store: BrainStore, timer: string, kind: "start" | "lapse"): void {
  if (store.meta(`delegation_told:${timer}:${kind}`) === undefined) return;
  store.setMeta(`delegation_epoch:${timer}:${kind}`, String(Number(store.meta(`delegation_epoch:${timer}:${kind}`) ?? 0) + 1));
  store.sql.exec("DELETE FROM meta WHERE key = ?", `delegation_told:${timer}:${kind}`);
}
