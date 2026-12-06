/**
 * What a timer was given to do in the name of whoever set it (RFC #228, docs/design/timer-acts-as-setter.zh-CN.md):
 * made once, as it is set, from that person's own messages; kept with the timer; and gone by when it fires, in the
 * place it was set, for the repositories they named and nothing but reading them and saying things there. Whether it
 * still stands is asked each time, from what is kept: the timer not called off, and what it was made from not taken back
 * or changed, as the connector said (by the identifiers of each message's revision, kept with it: never the words).
 */
import { HOLDERS_AT_ONCE } from "../registry";
import type { Outbox } from "./outbox";
import type { BrainStore, InboxRow } from "./store";
import { standingOfMark } from "./revisions";
import { NOT_FOR_THE_AGENT } from "../events";
import { reposIn } from "../connectors/repos-in";
import type { MessageSnapshot, ReminderGrant, WriteTuple } from "../connectors/types";

/** One message a delegation was made from, by its revision's identifiers as its connector gave them. */
export type Mark = { subject: string; revision: number; holder: string; snapshot?: MessageSnapshot; inboxRow?: number };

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
  /**
   * The writes it may make (RFC #243): each a whole tuple the setter's own words bound, with the revisions of the messages
   * it rests on. Stands apart from the reading: either may lapse alone.
   */
  writes?: (WriteTuple & { marks: Mark[] })[];
  /** What it may read, item by item, each bound to its own identity (RFC #257 §24.5). None: one set before these were kept. */
  grants?: ReminderGrant[];
  /** Set before items were kept; some confirmed since (the rest of `repos` still to be). */
  legacy?: true;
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
export function delegationStands(store: BrainStore, timer: string, made?: number): "live" | "none" | "paused" | "cancelled" | "withdrawn" {
  const d = delegationOf(store, timer);
  if (!d || (made !== undefined && d.created_at !== made)) return "none";
  const status = store.rows<{ status: string }>("SELECT status FROM timers WHERE id = ?", timer)[0]?.status;
  if (status === undefined) return "none";
  if (status === "cancelled" || status === "paused") return status;
  if (d.made_from.some((mark) => standingOfMark(store, mark) !== "stands")) return "withdrawn";
  return "live";
}

/** Whether a timer was given anything to read at all (RFC #243): one given only writes is not one that reads, whatever stands. */
export function readsGiven(d: Delegation): boolean {
  // (By the repositories given to read alone: a tool to read with, and nothing to read, reads nothing.)
  return d.repos.length > 0 || (d.grants ?? []).length > 0;
}

/** Whether the timer itself stands, apart from what it reads or writes (RFC #243): it is the one set then, and not called off. */
export function firingStands(store: BrainStore, timer: string, made?: number): "live" | "none" | "paused" | "cancelled" {
  const d = delegationOf(store, timer);
  if (!d || (made !== undefined && d.created_at !== made)) return "none";
  const status = store.rows<{ status: string }>("SELECT status FROM timers WHERE id = ?", timer)[0]?.status;
  if (status === undefined) return "none";
  return status === "cancelled" || status === "paused" ? status : "live";
}

/** The writes a timer still stands to make (RFC #243): the timer itself standing, and each one's own messages standing. */
export function writesStand(store: BrainStore, timer: string, made?: number): WriteTuple[] {
  if (firingStands(store, timer, made) !== "live") return [];
  return (delegationOf(store, timer)?.writes ?? []).filter((each) => each.marks.every((mark) => standingOfMark(store, mark) === "stands")).map(({ marks: _marks, ...tuple }) => tuple);
}

/** Every message a delegation rests on: what it reads by, and what each of its writes does (held alike, gone alike). */
export function marksOf(d: Delegation): Mark[] {
  // (And the message each confirmed item rests on: held like the rest, so that word of it taken back reaches the item.)
  return [...d.made_from, ...(d.writes ?? []).flatMap((each) => each.marks), ...(d.grants ?? []).flatMap((each) => (each.confirmed_by ? [each.confirmed_by] : []))];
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

/**
 * A message's revision as it stands here now, to go by (RFC #236): the one known here, where the message was heard as it
 * came; that very one, where the connector gave it; none where it was taken back, or says something else now. One not
 * known yet is noted as heard.
 */
export function markNow(store: BrainStore, event: InboxRow): Mark | undefined {
  const mark = markOf(event);
  return mark ? markNowOf(store, mark) : undefined;
}

/** The same, for a message known only by its revision's identifiers (one replied to, say). */
export function markNowOf(store: BrainStore, mark: Mark): Mark | undefined {
  const known = store.rows<{ revision: number; deleted: number; holder: string }>("SELECT revision, deleted, holder FROM revisions WHERE subject = ?", mark.subject)[0];
  if (known?.deleted) return undefined;
  if (!known) return (noteMarks(store, [mark]), mark);
  // (One known only as not to be gone by, or by no holder, is no basis.)
  if (known.holder === "" || known.holder === NOT_FOR_THE_AGENT) return undefined;
  if (mark.holder === AS_HEARD) return { subject: mark.subject, revision: known.revision, holder: known.holder };
  return known.revision === mark.revision && known.holder === mark.holder ? mark : undefined;
}

/**
 * Of these messages, those a repository may be taken from here still (RFC #236): a person's own message that wrote one
 * out, whose words are still kept (the inbox keeps them as long as such a message counts). Word of them being taken back
 * is to reach this conversation as long as that is so.
 */
export function anchoring(store: BrainStore, subjects: string[]): Set<string> {
  const held = new Set<string>();
  for (const subject of subjects) {
    // (By the message's own name where the subject is that (the inbox's index); by the connector's subject otherwise.)
    const at = subject.indexOf(":message:");
    const rows = at > 0 ? store.rows<InboxRow>("SELECT * FROM inbox WHERE source = ? AND source_id = ? AND kind = 'message' AND text IS NOT NULL", subject.slice(0, at), subject.slice(at + ":message:".length)) : store.rows<InboxRow>("SELECT * FROM inbox WHERE kind = 'message' AND text IS NOT NULL AND source = 'notes' AND json_extract(data, '$.subject') = ? LIMIT 5", subject);
    if (rows.some((row) => markOf(row)?.subject === subject && reposIn(row.text ?? "").length > 0)) held.add(subject);
  }
  return held;
}

/** How long after work succeeded what is to follow it may still be taken up (FOLLOWS_WITHIN_MS), with room for a late wake-up. */
const FOLLOWS_HELD_MS = 2 * 60 * 60_000;

/**
 * The requests that what follows work is still to be done for (RFC #257 §24.4): the one rule both holding and letting
 * go go by. Not called off; the work still under way, or succeeded within the time what follows it may still be taken
 * up and not done yet. (A request still waiting is kept apart, by its continuation.)
 */
export function followsLive(store: BrainStore): string[] {
  return store.rows<{ request: string }>("SELECT n.request FROM task_then n JOIN tasks t ON t.id = n.task_id WHERE n.withdrawn = 0 AND (t.status NOT IN ('succeeded', 'failed', 'lost', 'cancelled') OR (t.status = 'succeeded' AND t.updated_at >= ? AND NOT EXISTS (SELECT 1 FROM request_acts a WHERE a.request = n.request AND a.result IS NOT NULL)))", Date.now() - FOLLOWS_HELD_MS).map((row) => row.request);
}

/**
 * Whether what something goes by, by repositories taken as someone's (RFC #236), still stands: every message each of
 * those rests on, as it was taken. Kept under `key` (`anchors:<run>`, `task_anchors:<task>`); nothing kept: nothing to
 * go by, and so it stands. The one test for every use of an anchor (see docs/design/repo-resolved-by-model.zh-CN.md).
 */
export function anchorsStand(store: BrainStore, key: string, missing: "stands" | "gone" = "stands"): boolean {
  // (Where something says it went by what is kept under the key, and nothing is kept there any more: that is not taken
  // as standing (a guard asks so).)
  const raw = store.meta(key);
  if (raw === undefined) return missing === "stands";
  const kept = JSON.parse(raw) as { marks: Mark[] }[];
  return kept.every((each) => each.marks.every((mark) => standingOfMark(store, mark) === "stands"));
}

/**
 * Lets go of what is kept of what was gone by (RFC #236): a run's (`anchors:<run>`) once the run is no longer running,
 * work's (`task_anchors:<task>`) once the work is cleared out; and either only once nothing still to go out names it
 * (a guard). Also what was left by earlier passes. What a guard names stays, so that it is asked as it was taken.
 */
export function collectAnchors(store: BrainStore): void {
  // The group's receipt can outlive its task. Keep its disclosure basis until the outbox is done with it.
  store.sql.exec(`DELETE FROM meta WHERE (key GLOB 'pr_review:*' OR key GLOB 'pr_review_after:*' OR key GLOB 'pr_review_receipt:*')
    AND NOT EXISTS (SELECT 1 FROM tasks WHERE id = substr(meta.key, instr(meta.key, ':') + 1))
    AND NOT EXISTS (SELECT 1 FROM outbox WHERE idem = 'pr_review_receipt:' || substr(meta.key, instr(meta.key, ':') + 1) AND status IN ('pending','draft'))
    AND NOT EXISTS (SELECT 1 FROM outbox o JOIN meta batch ON batch.key=o.idem, json_each(batch.value) i
      WHERE o.idem GLOB 'pr_review_batch:*' AND o.status IN ('pending','draft')
      AND json_extract(i.value,'$.task')=substr(meta.key, instr(meta.key, ':') + 1))`);
  store.sql.exec(`DELETE FROM meta WHERE key GLOB 'pr_review_batch:*'
    AND NOT EXISTS (SELECT 1 FROM outbox o WHERE o.idem=meta.key AND (o.status IN ('pending','draft') OR o.created_at>?))`, Date.now() - 10 * 60_000);
  store.sql.exec(`DELETE FROM meta WHERE (key GLOB 'pr_review_result:*' OR key GLOB 'pr_review_wire:*')
    AND NOT EXISTS (SELECT 1 FROM outbox WHERE idem='pr_review_batch:' || substr(meta.key,instr(meta.key,':')+1)
      AND status IN ('draft','pending'))`);
  store.sql.exec(`DELETE FROM meta WHERE key GLOB 'pr_review_request:*'
    AND NOT EXISTS (SELECT 1 FROM tasks WHERE id = meta.value)
    AND NOT EXISTS (SELECT 1 FROM inbox WHERE id = CAST(substr(meta.key, instr(meta.key, ':') + 1) AS INTEGER))`);
  const named = new Set(
    store.rows<{ guard: string }>("SELECT guard FROM outbox WHERE status IN ('pending', 'draft') AND guard LIKE '%anchors|%'").flatMap((row) => (JSON.parse(row.guard) as { condition?: string }[]).flatMap((each) => /^anchors\|((?:anchors|task_anchors):.+)$/.exec(each.condition ?? "")?.[1] ?? [])),
  );
  for (const { key } of store.rows<{ key: string }>("SELECT m.key FROM meta m WHERE m.key LIKE 'anchors:%' AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.id = substr(m.key, 9) AND r.status = 'running')")) if (!named.has(key)) store.sql.exec("DELETE FROM meta WHERE key = ?", key);
  for (const { key } of store.rows<{ key: string }>("SELECT m.key FROM meta m WHERE m.key LIKE 'task_anchors:%' AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.id = substr(m.key, 14))")) if (!named.has(key)) store.sql.exec("DELETE FROM meta WHERE key = ?", key);
  // (The requests work lent a person's own authorisation rests on (RFC #257 §24.4): with the work, and while anything
  // still to go out names them.)
  // (And the record that a start was asked for, with the work.)
  for (const { key } of store.rows<{ key: string }>("SELECT m.key FROM meta m WHERE m.key LIKE 'start_sent:%' AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.id = substr(m.key, 12))")) store.sql.exec("DELETE FROM meta WHERE key = ?", key);
  const requests = new Set(requestGuardKeys(store));
  for (const { key } of store.rows<{ key: string }>("SELECT m.key FROM meta m WHERE m.key LIKE 'task_requests:%' AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.id = substr(m.key, 15))")) if (!requests.has(key)) store.sql.exec("DELETE FROM meta WHERE key = ?", key);
}

/** The keys (`task_requests:<task>`) named by a guard of something still to go out. */
function requestGuardKeys(store: BrainStore): string[] {
  return store.rows<{ guard: string }>("SELECT guard FROM outbox WHERE status IN ('pending', 'draft') AND guard LIKE '%request|%'").flatMap((row) => (JSON.parse(row.guard) as { condition?: string }[]).flatMap((each) => /^request\|(task_requests:.+)$/.exec(each.condition ?? "")?.[1] ?? []));
}

export const operationExpiryNoticePrefix = "operation-expired:";

/** Requests still needed by work, active watches, or an outbox notice that revalidates its source. */
export function requestsInUse(store: BrainStore): string[] {
  const keys = [...store.rows<{ key: string }>("SELECT m.key FROM meta m JOIN tasks t ON m.key = 'task_requests:' || t.id WHERE m.key LIKE 'task_requests:%'").map((row) => row.key), ...requestGuardKeys(store)];
  const watches = store.rows<{ basis: string }>("SELECT basis FROM setter_watches WHERE ended = 0").map((row) => row.basis);
  const notices = store.rows<{ idem: string }>(
    "SELECT idem FROM outbox WHERE status = 'pending' AND idem GLOB ?",
    operationExpiryNoticePrefix + "*",
  ).map(row => row.idem.slice(operationExpiryNoticePrefix.length));
  return [...new Set([...keys.flatMap((key) => JSON.parse(store.meta(key) ?? "[]") as string[]), ...watches, ...notices])];
}

/**
 * Whether what a request kept from before went by (its anchors, RFC #236) may still be gone by: every message each
 * rests on stands as taken ("no" otherwise), and the registry has it that this conversation holds them ("later" where
 * that is not confirmed, after settling where it can). The one check of them at every boundary (RFC #257 §24.4).
 */
/** keptAnchorsHold as it stands here now, with nothing waited on (for the last step after every wait). */
export function keptAnchorsNow(store: BrainStore, anchors: { marks?: Mark[] }[]): "yes" | "no" | "later" {
  const marks = anchors.flatMap((each) => each.marks ?? []);
  if (!marks.every((mark) => standingOfMark(store, mark) === "stands")) return "no";
  return marks.every((mark) => !syncing(store, mark.subject) && heldNow(store, mark.subject)) ? "yes" : "later";
}

export async function keptAnchorsHold(store: BrainStore, anchors: { marks?: Mark[] }[], settle: () => Promise<void>): Promise<"yes" | "no" | "later"> {
  const marks = anchors.flatMap((each) => each.marks ?? []);
  if (marks.length === 0) return "yes";
  const stand = () => marks.every((mark) => standingOfMark(store, mark) === "stands");
  if (!stand()) return "no";
  if (marks.some((mark) => syncing(store, mark.subject) || !heldNow(store, mark.subject))) await settle().catch(() => undefined);
  if (!stand()) return "no";
  return marks.every((mark) => !syncing(store, mark.subject) && heldNow(store, mark.subject)) ? "yes" : "later";
}

/** Whether the registry has it, as last written down, that this conversation holds a message (see syncHolders). */
export function heldNow(store: BrainStore, subject: string): boolean {
  return store.meta(`held:${subject}`) === "1";
}

/**
 * The messages that what is still under way here rests on, by repositories taken as someone's (RFC #236): a run's, a
 * request that waits, what is to follow work, and work handed over that has not ended. Held while so; let go after.
 */
export function anchorsInUse(store: BrainStore): string[] {
  const of = (json: string | null) => ((JSON.parse(json ?? "{}") as { anchors?: { marks?: Mark[] }[] }).anchors ?? []).flatMap((each) => (each.marks ?? []).map((mark) => mark.subject));
  const running = store.rows<{ value: string }>("SELECT m.value FROM meta m JOIN runs r ON m.key = 'anchors:' || r.id WHERE m.key LIKE 'anchors:%' AND r.status = 'running'").flatMap((row) => of(JSON.stringify({ anchors: JSON.parse(row.value) })));
  // (A request that waits holds what it went by: its anchors, and what a write it is to make was bound to.)
  // (And the messages of every request's acting basis that has had to wait, while its request lasts: RFC #257 §24.4,
  // see basis.ts. Reached by the one id each is kept under: what follows work by the hand-over's, any other by its own.)
  const canonical = (id: string) => (id.startsWith("then:") ? (store.meta(`then_basis:${id.slice("then:".length)}`) ?? id) : (store.meta(`basis_of:${id}`) ?? id));
  const basisMarks = (id: string) => {
    const kept = JSON.parse(store.meta(`basis:${canonical(id)}`) ?? "null") as { held?: boolean; marks?: Mark[] } | null;
    return kept?.held ? (kept.marks ?? []).map((mark) => mark.subject) : [];
  };
  const waitingOwn = [
    ...store.rows<{ id: string }>("SELECT id FROM continuations WHERE status IN ('waiting', 'resuming', 'answering')").map((row) => row.id),
    ...followsLive(store).map((request) => `then:${request}`),
    ...requestsInUse(store),
  ].flatMap(basisMarks);
  const waiting = store.rows<{ events: string }>("SELECT events FROM continuations WHERE status IN ('waiting', 'resuming', 'answering')").flatMap((row) => [...of(row.events), ...((JSON.parse(row.events) as { writes?: { marks?: Mark[] } }).writes?.marks ?? []).map((mark) => mark.subject)]);
  // (What is to follow work: while the work is under way; and, once it succeeded, until what follows it is done or its
  // time to be taken up is over, whichever is first. Called off: not.)
  const following = store.rows<{ events: string }>("SELECT n.events FROM task_then n JOIN tasks t ON t.id = n.task_id WHERE n.withdrawn = 0 AND (t.status NOT IN ('succeeded', 'failed', 'lost', 'cancelled') OR (t.status = 'succeeded' AND t.updated_at >= ? AND NOT EXISTS (SELECT 1 FROM request_acts a WHERE a.request = n.request AND a.result IS NOT NULL)))", Date.now() - FOLLOWS_HELD_MS).flatMap((row) => of(row.events));
  // (Work handed over: for as long as it is kept, since its results may be read, and work gone on from it, until then.)
  const handed = store.rows<{ value: string }>("SELECT m.value FROM meta m JOIN tasks t ON m.key = 'task_anchors:' || t.id WHERE m.key LIKE 'task_anchors:%'").flatMap((row) => of(JSON.stringify({ anchors: JSON.parse(row.value) })));
  // (And one being tried by a run, before it is gone by: see historyFor.)
  const trying = store.rows<{ value: string }>("SELECT m.value FROM meta m JOIN runs r ON m.key = 'anchor_try:' || r.id WHERE m.key LIKE 'anchor_try:%' AND r.status = 'running'").flatMap((row) => of(JSON.stringify({ anchors: [JSON.parse(row.value)] })));
  // (And what a write a run may make rests on (RFC #243): the person's own messages it was judged from, while it runs;
  // and those a reminder being set is to write by, held as it is judged, before it is set.)
  const writing = store.rows<{ value: string }>("SELECT m.value FROM meta m JOIN runs r ON (m.key = 'writes:' || r.id OR m.key LIKE 'writes:' || r.id || ':%' OR m.key = 'write_try:' || r.id OR m.key LIKE 'write_try:' || r.id || ':%') WHERE (m.key LIKE 'writes:%' OR m.key LIKE 'write_try:%') AND r.status = 'running'").flatMap((row) => ((JSON.parse(row.value) as { marks?: Mark[] }).marks ?? []).map((mark) => mark.subject));
  // (And what is still to go out on what a run or work went by: held until it has gone, or is given up.)
  const going = store.rows<{ guard: string }>("SELECT guard FROM outbox WHERE status IN ('pending', 'draft') AND guard LIKE '%anchors|%'").flatMap((row) =>
    (JSON.parse(row.guard) as { condition?: string }[]).flatMap((each) => {
      const key = /^anchors\|((?:anchors|task_anchors):.+)$/.exec(each.condition ?? "")?.[1];
      return key ? of(JSON.stringify({ anchors: JSON.parse(store.meta(key) ?? "[]") })) : [];
    }),
  );
  return [...new Set([...running, ...waiting, ...waitingOwn, ...following, ...handed, ...trying, ...writing, ...going])];
}

/** Keeps what is known of each mark's message, for one it is not known of yet: as heard. Within the caller's step. */
export function noteMarks(store: BrainStore, marks: Mark[]): void {
  for (const mark of marks) store.sql.exec("INSERT OR IGNORE INTO revisions (subject, revision, deleted, holder) VALUES (?, ?, 0, ?)", mark.subject, mark.revision, mark.holder);
}

/**
 * Whether a reason about a timer's delegation may be said now: once for each timer, kind and reason, kept with the timer
 * (delegation_told, gone with it), within the caller's step with what says it. The name to say it under where it may;
 * nothing where it was said already and nothing was used well on the delegation since (see usedWell).
 */
export function tellOnce(store: BrainStore, timer: string, kind: "start" | "lapse" | "scope" | "write", why: string): string | undefined {
  const fresh = store.rows("INSERT OR IGNORE INTO delegation_told (timer_id, kind, reason, at) VALUES (?, ?, ?, ?) RETURNING timer_id", timer, kind, why, Date.now()).length > 0;
  return fresh ? `delegation:${timer}:${kind}:${why}:${crypto.randomUUID()}` : undefined;
}

/** The delegation was used well (a run started on it; something read on it): a reason of that kind may be said once again. */
export function usedWell(store: BrainStore, timer: string, kind: "start" | "lapse" | "scope" | "write"): void {
  store.sql.exec("DELETE FROM delegation_told WHERE timer_id = ? AND kind = ?", timer, kind);
}

/**
 * Where word of a message being taken back is to reach this conversation (see Registry.holdersOf): one thing to settle
 * for each message, whatever changed it (a delegation made from it, or the last one gone). Each settling is numbered;
 * the registry keeps only the latest it was told, so an older one never undoes a newer.
 */
export function toSync(store: BrainStore, subjects: string[]): void {
  if (subjects.length === 0) return;
  const queue = JSON.parse(store.meta("holders_sync") ?? "{}") as Record<string, number>;
  let gen = Number(store.meta("holders_gen") ?? 0);
  for (const subject of subjects) queue[subject] = ++gen;
  store.setMeta("holders_gen", String(gen));
  store.setMeta("holders_sync", JSON.stringify(queue));
}

/** Whether this conversation is still to tell the registry where it stands on a message. */
export function syncing(store: BrainStore, subject: string): boolean {
  return subject in (JSON.parse(store.meta("holders_sync") ?? "{}") as Record<string, number>);
}

/**
 * Tells the registry, for each message still to settle, whether this conversation holds anything made from it now (a
 * timer of it was made from it), numbered so the registry keeps only the latest. What it wrote down is settled, unless
 * it changed again meanwhile; what was taken back already is taken as taken back here at once (`recalled`).
 */
export async function syncHolders(store: BrainStore, scope: string, registry: { syncHolders(scope: string, entries: { subject: string; present: boolean; seq: number }[]): Promise<{ recorded: string[]; recalled: string[] }> }, recalled: (subject: string) => void): Promise<void> {
  // (From before these were one thing to settle: taken up as such.)
  const legacy = [...(JSON.parse(store.meta("holders_owed") ?? "[]") as string[]), ...(JSON.parse(store.meta("holders_gone") ?? "[]") as string[])];
  if (legacy.length > 0) {
    toSync(store, legacy);
    store.sql.exec("DELETE FROM meta WHERE key IN ('holders_owed', 'holders_gone')");
  }
  const queue = JSON.parse(store.meta("holders_sync") ?? "{}") as Record<string, number>;
  // (At most as many as the registry writes down at once, those owed longest first: the rest at the next wake-up.)
  const subjects = Object.keys(queue).sort((a, b) => queue[a]! - queue[b]!).slice(0, HOLDERS_AT_ONCE);
  if (subjects.length === 0) return;
  // (Held: what a timer was made from; a message a repository may still be taken from here; and what anything still
  // under way goes by that rests on a repository taken as someone's (RFC #236).)
  const held = new Set([...store.rows<{ delegation: string }>("SELECT delegation FROM timers WHERE delegation IS NOT NULL").flatMap((each) => marksOf(JSON.parse(each.delegation) as Delegation).map((mark) => mark.subject)), ...anchoring(store, subjects), ...anchorsInUse(store)]);
  const seq = Number(store.meta("holders_seq") ?? 0) + 1;
  store.setMeta("holders_seq", String(seq));
  const noted = await registry.syncHolders(scope, subjects.map((subject) => ({ subject, present: held.has(subject), seq })));
  store.transaction(() => {
    for (const subject of noted.recalled) recalled(subject);
    const now = JSON.parse(store.meta("holders_sync") ?? "{}") as Record<string, number>;
    for (const subject of noted.recorded) if (now[subject] === queue[subject]) {
      delete now[subject];
      // (What the registry has written down, as it has it: held, or let go. Gone by only where held.)
      if (held.has(subject)) store.setMeta(`held:${subject}`, "1");
      else store.sql.exec("DELETE FROM meta WHERE key = ?", `held:${subject}`);
    }
    if (Object.keys(now).length > 0) store.setMeta("holders_sync", JSON.stringify(now));
    else store.sql.exec("DELETE FROM meta WHERE key = 'holders_sync'");
  });
}

/** Timers taken away (housekeeping): what was made from their messages is settled again, and what was kept of them goes. */
export function timersGone(store: BrainStore, gone: { delegation: string | null }[]): void {
  toSync(store, [...new Set(gone.flatMap((each) => (each.delegation ? marksOf(JSON.parse(each.delegation) as Delegation).map((mark) => mark.subject) : [])))]);
  store.sql.exec("DELETE FROM delegation_told WHERE timer_id NOT IN (SELECT id FROM timers)");
}

/**
 * The authorisation of whoever set a timer lapsed: said where the timer was set, in fixed words, once for that timer
 * until it is used well again (see tellOnce, usedWell). In the same step as it is kept as said.
 */
/**
 * What a reminder could not read when it fired, and why (RFC #236): said where it was set, in fixed words, once for that
 * timer and reason until it is used well again (see tellOnce). In the same step as it is kept as said.
 */
export function sayOnScope(store: BrainStore, outbox: Pick<Outbox, "notify" | "notice">, session: string, timer: string, why: "timerNoScope" | "timerOutOfScope"): void {
  const place = store.rows<{ target: string | null }>("SELECT target FROM timer_where WHERE timer_id = ?", timer)[0]?.target;
  store.transaction(() => {
    const idem = tellOnce(store, timer, "scope", why);
    if (idem) outbox.notify(idem, session, null, outbox.notice(why, session), undefined, place ? { target: place } : undefined);
  });
}

export function sayLapsed(store: BrainStore, outbox: Pick<Outbox, "notify" | "notice">, session: string, timer: string): void {
  const place = store.rows<{ target: string | null }>("SELECT target FROM timer_where WHERE timer_id = ?", timer)[0]?.target;
  if (!place) return; // A lapse belongs only in the original place.
  store.transaction(() => {
    const idem = tellOnce(store, timer, "lapse", "delegationLapsed");
    if (idem) {
      outbox.notify(idem,session,null,outbox.notice("delegationLapsed",session),undefined,{target:place});
      store.setMeta("timer_lapse_notice:"+timer,idem);
    }
  });
}
