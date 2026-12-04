/**
 * One acting basis per logical request (RFC #257 §4.2, §2.2, §24.4): what every phase of a request goes by, kept once
 * under the request's own id and referred to by that id, never copied or worked out again.
 *
 * - `marks`: the revisions of the person's own messages the request rests on, frozen the first time they are needed
 *   (revision and holder: an edit or a recall since is seen as such), and never frozen again.
 * - `held`: the request has had to wait (for authorisation, or for work), so its messages are held with the registry:
 *   word of one being taken back reaches here, and until the registry has it that they are held, nothing is done.
 * - `pins`: its repositories by name to GitHub's number, each written the first time a trusted number is had (a read,
 *   a write, what work was lent), and compared every time after.
 *
 * The request's id: the call that first acted (a call that waits keeps that id as its request); what follows work
 * refers to the hand-over call's id (`then_basis:<request>`). Every last boundary asks `basisHolds`.
 */
import { immutableInbox } from "../connectors";
import { AS_HEARD, type Mark, followsLive, heldNow, markNow, markNowOf, requestsInUse, syncing, toSync } from "./delegation";
import { standingOfMark } from "./revisions";
import type { BrainStore, InboxRow } from "./store";

export type PlatformStanding = "yes" | "later" | "no" | "unverifiable";
export const UNVERIFIABLE_REQUEST = "I could not verify the original message. Please ask again.";
const BASELINE_WAIT_MS = 5 * 60_000;

export type Basis = {
  marks?: (Mark & { role?: "request" | "reference" })[];
  gone?: true;
  held?: true;
  missingBaselineSince?: number;
  unverifiable?: true;
  pins: Record<string, number>;
  /** Pins are shared by every call of the run the request began in. */
  pinsRef?: string;
};

const keyOf = (id: string) => `basis:${id}`;

/** The basis of a request, as kept (pins empty and nothing frozen where nothing is kept yet). */
export function basisOf(store: BrainStore, id: string): Basis {
  return (JSON.parse(store.meta(keyOf(id)) ?? "null") as Basis | null) ?? { pins: {} };
}

function write(store: BrainStore, id: string, change: (now: Basis) => Basis): Basis {
  // (Read and written in one synchronous step: two calls at once come to one basis.)
  const next = change(basisOf(store, id));
  store.sql.exec("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", keyOf(id), JSON.stringify(next));
  return next;
}

/** The clock starts with a successful but inconclusive read, even for a request held long before the upgrade. */
export function missingBaseline(store: BrainStore, id: string, now: number): "later" | "unverifiable" {
  const basis = basisOf(store, id);
  if (!basis.held || basis.unverifiable) return "unverifiable";
  if (basis.missingBaselineSince === undefined) {
    write(store, id, (current) => ({ ...current, missingBaselineSince: now }));
  } else if (now - basis.missingBaselineSince >= BASELINE_WAIT_MS) {
    write(store, id, (current) => ({ ...current, unverifiable: true }));
    return "unverifiable";
  }
  return "later";
}

/** Keep the connector's observation with the mark, even if the inbox row later ages out. */
function receivedMark(store: BrainStore, row: InboxRow): Mark | undefined {
  const mark = markNow(store, row);
  if (mark && immutableInbox(row.source)) return { ...mark, inboxRow: row.id };
  const data = JSON.parse(row.data ?? "{}");
  if (!mark || data.message_id !== row.source_id || !data.origin || typeof data.content_digest !== "string") return mark;
  return { ...mark, snapshot: { message_id: row.source_id, origin: data.origin, content_digest: data.content_digest } };
}

/** Freezes the revisions of the request's own messages, the first time only (a second wait keeps the first snapshot). */
export function freeze(store: BrainStore, id: string, own: InboxRow[]): Basis {
  return write(store, resolveBasis(store, id), (now) => {
    if (now.marks !== undefined) return now;
    // (And the message each replies to directly, as it stands now: what was meant may be read off it (a repository
    // named there), so it is part of what the request rests on, its revision held as theirs are.)
    // (Paired with the words it was read by: the revision kept with them as they were had; one on record here, as it
    // reached here; otherwise as it stands now.)
    const parents: (Mark | undefined)[] = [];
    for (const each of own) {
      const data = JSON.parse(each.data ?? "{}") as { replies_to?: unknown; replied_directly?: unknown; quoted_mark?: Mark };
      if (data.replied_directly !== true || typeof data.replies_to !== "string") continue;
      const subject = data.replies_to;
      const kept = data.quoted_mark;
      const prefix = `${each.source}:message:`;
      const arrived = subject.startsWith(prefix) ? store.rows<InboxRow>("SELECT * FROM inbox WHERE source = ? AND source_id = ? LIMIT 1", each.source, subject.slice(prefix.length))[0] : undefined;
      parents.push(kept && kept.subject === subject ? (standingOfMark(store, kept) === "stands" ? kept : undefined) : arrived ? receivedMark(store, arrived) : markNowOf(store, { subject, revision: 0, holder: AS_HEARD }));
    }
    // Only the requester's own turns confer authority. A direct reference constrains the
    // meaning of those turns. Earlier ancestors are conversation context only.
    const marks = [...own.map((each) => {
      const mark = receivedMark(store, each);
      return mark && { ...mark, role: "request" as const };
    }), ...parents.map(mark => mark && { ...mark, role: "reference" as const })];
    // (One already taken back or edited past what it was when this froze: kept as gone; nothing is done for it.)
    const kept = marks.filter(each => each !== undefined);
    return { ...now, marks: kept, ...(kept.length < marks.length || own.length === 0 ? { gone: true as const } : {}) };
  });
}

/** The request waits (or follows work): its frozen messages are held with the registry from now on. */
export function requireHeld(store: BrainStore, id: string): void {
  const now = write(store, resolveBasis(store, id), (basis) => ({ ...basis, held: true }));
  toSync(store, (now.marks ?? []).map((each) => each.subject));
}

/** Says where a request's pins are kept (the run it began in), once: a call that acts later goes by the same. */
export function pinsAt(store: BrainStore, id: string, ref: string): void {
  write(store, resolveBasis(store, id), (now) => (now.pinsRef !== undefined ? now : { ...now, pinsRef: ref }));
}

/** A request's pins, wherever they are kept. */
export function pinsOf(store: BrainStore, id: string): Record<string, number> {
  const basis = basisOf(store, resolveBasis(store, id));
  return basis.pinsRef ? basisOf(store, basis.pinsRef).pins : basis.pins;
}

/** Pins a name to its number for the request: the first trusted number is written; every later one is compared. */
export function pinBasis(store: BrainStore, id: string, repo: string, repoId: number): "ok" | "mismatch" {
  const name = repo.toLowerCase();
  let result: "ok" | "mismatch" = "ok";
  const canonical = resolveBasis(store, id);
  write(store, basisOf(store, canonical).pinsRef ?? canonical, (now) => {
    if (now.pins[name] === undefined) return { ...now, pins: { ...now.pins, [name]: repoId } };
    if (now.pins[name] !== repoId) result = "mismatch";
    return now;
  });
  return result;
}

/**
 * The one id a request's basis is kept under, whatever id it is reached by (RFC #257 §24.4): what follows work, by the
 * hand-over's (`then:<request>`); a request kept under another id than the one it began as, by the one it began as
 * (`basis_of:<id>`). Every phase (wait, carrying on, sending, holding) goes through this: none makes a basis of its own.
 */
export function resolveBasis(store: BrainStore, id: string): string {
  if (id.startsWith("then:")) return thenBasis(store, id.slice("then:".length));
  return store.meta(`basis_of:${id}`) ?? id;
}

/** Says that a request kept under `id` goes by the basis `canonical` (once). */
export function sameBasis(store: BrainStore, id: string, canonical: string): void {
  if (id !== canonical) store.sql.exec("INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)", `basis_of:${id}`, canonical);
}

/** Points what follows work at the hand-over call's basis (its request id is the run's). */
export function referThen(store: BrainStore, request: string, id: string): void {
  store.sql.exec("INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)", `then_basis:${request}`, id);
}

/** The basis id what follows work goes by. */
export function thenBasis(store: BrainStore, request: string): string {
  return store.meta(`then_basis:${request}`) ?? `then:${request}`;
}

/**
 * The one check (§24.4), at every last boundary: "yes" (every frozen message stands exactly as frozen, and, where the
 * request has waited, the registry has it that they are held); "later" (that the hold is recorded is not confirmed
 * yet); "no" (one was taken back or edited, or there was none to rest on); "none" (nothing was ever frozen for it: a
 * request from before this was kept, told apart from one taken back).
 */
export async function basisHolds(store: BrainStore, id: string, settle: () => Promise<void>, recalled?: (subjects: string[]) => Promise<string[] | "unreachable">): Promise<"yes" | "later" | "no" | "none"> {
  const basis = basisOf(store, resolveBasis(store, id));
  if (basis.marks === undefined) return "none";
  if (basis.gone || basis.marks.length === 0) return "no";
  const stands = () => basis.marks!.every((mark) => standingOfMark(store, mark) === "stands");
  if (!stands()) return "no";
  if (!basis.held) {
    // (Not held, so word of a recall need not have reached here: for a write in the person's name, asked of the
    // registry, which keeps every recall, in one look. Not to be had just now: later.)
    if (!recalled) return "yes";
    const gone = await recalled(basis.marks.map((mark) => mark.subject)).catch(() => "unreachable" as const);
    if (gone === "unreachable") return "later";
    if (gone.length > 0) return "no";
    // (After every wait, as it stands here now: a newer revision may have come meanwhile.)
    return standsNow(store, id) ? "yes" : "no";
  }
  const confirmed = () => basis.marks!.every((mark) => !syncing(store, mark.subject) && heldNow(store, mark.subject));
  if (!confirmed()) await settle().catch(() => undefined);
  // (Word of one being taken back may have come by the very settling: as it stands here now, read again.)
  if (!standsNow(store, id)) return "no";
  return confirmed() ? "yes" : "later";
}

/**
 * Work lent a person's own authorisation, by the requests it rests on (RFC #257 §24.4): their ids, kept with the work
 * (`task_requests:<task>`), the request it was handed over in and those of the work it goes on from. Nothing kept:
 * undefined (work lent no person's own, or handed over before this was kept).
 */
export function taskRequests(store: BrainStore, task: string): string[] | undefined {
  const raw = store.meta(`task_requests:${task}`);
  return raw === undefined ? undefined : (JSON.parse(raw) as string[]);
}

/** The one check over every request such work rests on: "yes" only where each holds; "later" where one is not known yet. */
export async function requestsHold(store: BrainStore, ids: string[], settle: () => Promise<void>): Promise<"yes" | "later" | "no"> {
  let later = false;
  for (const id of ids) {
    const now = await basisHolds(store, id, settle);
    if (now === "no" || now === "none") return "no";
    if (now === "later") later = true;
  }
  // (Each as it stands after the last wait above: one taken back while a later one was being waited on is caught.)
  if (ids.some((id) => !standsNow(store, id))) return "no";
  return later ? "later" : "yes";
}

/**
 * basisHolds as it stands here now, with nothing waited on: for the last step after every wait, read in the same step
 * as what is done on it.
 */
export function basisHoldsNow(store: BrainStore, id: string): "yes" | "later" | "no" | "none" {
  const basis = basisOf(store, resolveBasis(store, id));
  if (basis.marks === undefined) return "none";
  if (!standsNow(store, id)) return "no";
  if (basis.held && !basis.marks.every((mark) => !syncing(store, mark.subject) && heldNow(store, mark.subject))) return "later";
  return "yes";
}

/** Whether a basis's frozen messages stand here now, read afresh (after any wait). */
function standsNow(store: BrainStore, id: string): boolean {
  const basis = basisOf(store, resolveBasis(store, id));
  return !basis.gone && (basis.marks ?? []).length > 0 && basis.marks!.every((mark) => standingOfMark(store, mark) === "stands");
}

/**
 * Lets go of the bases of requests that have ended (RFC #257 §24.4): neither a request still kept (waiting, being
 * carried on or answered), nor what follows work still to be done, nor a run still going refers to them any more. Their
 * messages are no longer held (settled with the registry in the same step), and their rows go, with their references.
 */
export function collectBases(store: BrainStore): number {
  const live = new Set<string>();
  for (const row of store.rows<{ id: string }>("SELECT id FROM continuations WHERE status IN ('waiting', 'resuming', 'answering')")) live.add(resolveBasis(store, row.id));
  for (const request of followsLive(store)) live.add(thenBasis(store, request));
  for (const row of store.rows<{ id: string }>("SELECT id FROM runs WHERE status = 'running'")) live.add(`run:${row.id}`);
  for (const id of requestsInUse(store)) live.add(resolveBasis(store, id));
  let gone = 0;
  store.transaction(() => {
    for (const row of store.rows<{ key: string; value: string }>("SELECT key, value FROM meta WHERE key LIKE 'basis:%'")) {
      const id = row.key.slice("basis:".length);
      const basis = JSON.parse(row.value) as Basis;
      // (A run's pins go with the run; a call's basis while anything refers to it, or its run is going.)
      if (live.has(id) || (basis.pinsRef !== undefined && live.has(basis.pinsRef))) continue;
      if ([...live].some((each) => basisOf(store, each).pinsRef === id)) continue;
      if (basis.held) toSync(store, (basis.marks ?? []).map((mark) => mark.subject));
      store.sql.exec("DELETE FROM meta WHERE key = ?", row.key);
      store.sql.exec("DELETE FROM meta WHERE (key LIKE 'basis_of:%' OR key LIKE 'then_basis:%') AND value = ?", id);
      gone++;
    }
  });
  return gone;
}

// ———— A reminder's firing: one acting basis too (RFC #257 §24.5, §24.4) ————
//
// What a timer's firing acts by: the reminder (by when it was set) and the items it has gone by so far, each as it was
// granted (its number, its identity, the message that confirmed it). Kept under the firing's own id (`firing:<run>`),
// and every phase refers to that id: what the run says, the work it hands over (its start, what is lent it, its
// result, what is said of it). One check, firingHolds, at each.

export type FiringItem = { repo: string; repo_id: number; kind: "anonymous" | "chat-bound" | "personal"; under?: string; account?: number; confirmed_by?: Mark; /** Kept only because what the work says may draw on it (read by the firing): no access is given by it. */ disclosure?: true };
export type FiringBasis = { timer: string; made: number; items: FiringItem[] };

// (Kept apart from requests' bases, which are let go when their request ends: work handed over goes by it after.)
const firingKey = (id: string) => `firing_basis:${id}`;

/** A firing's basis by its id, if any. */
export function firingBasisOf(store: BrainStore, id: string): FiringBasis | undefined {
  const kept = store.meta(firingKey(id));
  const parsed = kept ? (JSON.parse(kept) as Partial<FiringBasis>) : undefined;
  return parsed && typeof parsed.timer === "string" ? (parsed as FiringBasis) : undefined;
}

/** Notes an item a firing went by (once; the first as it was granted then is what it is held to). */
export function noteFiringItem(store: BrainStore, id: string, timer: string, made: number, item: FiringItem): void {
  const now = firingBasisOf(store, id) ?? { timer, made, items: [] };
  if (now.items.some((each) => each.repo === item.repo)) return;
  store.sql.exec("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", firingKey(id), JSON.stringify({ ...now, items: [...now.items, item] }));
}

/**
 * Whether a firing's basis holds, as it stands here now: the reminder not called off, the same one, what it was set
 * with standing; and every item it went by still granted, the same, by the same number and identity, its confirmation
 * standing, not paused. `items`: the item state of the one table (see reminder-confirm.ts), asked of the caller.
 */
export function firingHolds(store: BrainStore, id: string, granted: (timer: string, repo: string) => boolean, current: (timer: string) => { created_at: number; grants?: { repo: string; repo_id: number; basis: { kind: string; under?: string; account?: number } }[] } | undefined, stands: (timer: string, made: number) => boolean): boolean {
  const basis = firingBasisOf(store, id);
  if (!basis) return false;
  const d = current(basis.timer);
  if (!d || d.created_at !== basis.made || !stands(basis.timer, basis.made)) return false;
  return basis.items.every((item) => {
    const now = d.grants?.find((each) => each.repo === item.repo);
    if (!now || now.repo_id !== item.repo_id || now.basis.kind !== item.kind) return false;
    if (item.kind === "chat-bound" && now.basis.under !== item.under) return false;
    if (item.kind === "personal" && now.basis.account !== item.account) return false;
    if (item.confirmed_by && standingOfMark(store, item.confirmed_by) !== "stands") return false;
    return granted(basis.timer, item.repo);
  });
}

/** An item as a firing goes by it, from the reminder's grant. */
export function firingItemOf(grant: { repo: string; repo_id: number; basis: { kind: "anonymous" | "chat-bound" | "personal"; under?: string; account?: number }; confirmed_by?: Mark }): FiringItem {
  return { repo: grant.repo, repo_id: grant.repo_id, kind: grant.basis.kind, ...(grant.basis.under !== undefined ? { under: grant.basis.under } : {}), ...(grant.basis.account !== undefined ? { account: grant.basis.account } : {}), ...(grant.confirmed_by ? { confirmed_by: grant.confirmed_by } : {}) };
}
