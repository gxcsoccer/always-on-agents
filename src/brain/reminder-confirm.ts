/**
 * A reminder's item that no longer holds as it was bound, paused until whoever set it confirms it again (RFC #257
 * §24.5.4): one fixed notice for each item, in the place the reminder was set, and a confirmation that is a natural
 * reply of the setter's to that very notice, once it was delivered.
 *
 * What a reply agrees to: the one notice it is a direct reply to; or, a reply quoting none, the one notice there is for
 * that person in that conversation and place, delivered before the reply was written (two or more: which one is asked).
 * Confirmed in one step, with everything read again: the reminder not called off and the same one, the notice not used
 * and not out of date, the confirming message the setter's own and standing; the item granted exactly as it was shown,
 * its basis carrying the confirming message's revision. A reminder that fired once and is over is made up for that one
 * item, once.
 */
import type { ReminderGrant } from "../connectors/types";
import { type Delegation, type Mark, delegationOf, delegationStands } from "./delegation";
import { firingBasisOf, firingHolds } from "./basis";
import { placeOf } from "./reminders";
import { standingOfMark } from "./revisions";
import type { Outbox } from "./outbox";
import type { BrainStore } from "./store";

/** How long a notice may be answered, from when it was delivered. */
export const CONFIRM_FOR_MS = 7 * 24 * 60 * 60_000;
/** How long a notice may wait to be delivered, apart from that: past it, given up, and asked again at the next firing. */
export const UNDELIVERED_FOR_MS = 2 * 24 * 60 * 60_000;
const KEY = "reminder_confirm:";

export type PendingConfirm = {
  id: string;
  timer: string;
  /** The delegation it is of, by when it was made: one set again since is another. */
  made: number;
  setter: string;
  session_id: string;
  /** Where it was set and is said (the place, with its topic). */
  place: string | null;
  /** The item as it is to be granted, exactly as shown. */
  item: ReminderGrant;
  /** The notice reason. Older notices use the reason saved with the paused item. */
  why?: string;
  /** The firing it was paused in (for a reminder that is over: made up for once). */
  firing: string;
  requestedBy?: string[];
  at: number;
  /** As delivered: the message's own name and when it was sent. Until then nothing confirms it. */
  delivered?: { subject: string | null; at: number };
  /**
   * asked: to be confirmed (delivered with its details, or still to be); redacted: only the line without details may go
   * (still to be delivered, safely tried again), and it confirms nothing; undelivered: never got there (given up), to be
   * asked again; used; void.
   */
  state: "asked" | "redacted" | "undelivered" | "used" | "void";
};

export const pendingKey = (id: string) => `${KEY}${id}`;

export function pendings(store: BrainStore): PendingConfirm[] {
  return store.rows<{ value: string }>("SELECT value FROM meta WHERE key >= ? AND key < ?", KEY, `${KEY}￿`).map((row) => JSON.parse(row.value) as PendingConfirm);
}

function put(store: BrainStore, pending: PendingConfirm): void {
  store.sql.exec("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", pendingKey(pending.id), JSON.stringify(pending));
}

/** The one still open for a reminder's item, if any. */
export function openFor(store: BrainStore, timer: string, repo: string, now = Date.now()): PendingConfirm | undefined {
  // (Waiting to be delivered, within its own time for that; or delivered and within its time from then. Said without
  // details: not asked again meanwhile, either.)
  return pendings(store).find(
    (each) =>
      each.timer === timer &&
      each.item.repo === repo &&
      ((each.state === "asked" && (each.delivered ? now < each.delivered.at + CONFIRM_FOR_MS : now < each.at + UNDELIVERED_FOR_MS)) || (each.state === "redacted" && now < each.at + CONFIRM_FOR_MS)),
  );
}

// ———— One table of how a reminder's item stands (RFC #257 §24.5) ————
//
// granted          read with its own identity, as bound
// paused           what it was bound to no longer held (a definite difference, not a moment's): not read again until a
//                  confirmation grants it anew, or the reminder is called off; kept, so that the difference going away
//                  by itself does not take it up again
// pending-confirm  paused, with a notice of it open to be confirmed
// skipped          not to be found out just now: not read this time, nothing kept, nobody asked
// cancelled        the reminder called off: nothing of it is read, asked or made up for

const PAUSE = "reminder_pause:";
const pauseKey = (timer: string, repo: string) => `${PAUSE}${timer}:${repo}`;

/** Keeps an item paused (see the table above). */
export function pause(store: BrainStore, timer: string, repo: string, why: string, source?: string): void {
  store.sql.exec("INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)", pauseKey(timer, repo), JSON.stringify({ why, source, at: Date.now() }));
}

/** A delivery belongs to one uninterrupted pause, even after the reply window closes. */
export function pauseNotice(store:BrainStore,timer:string,repo:string) {
  const mark=store.meta(pauseKey(timer,repo));
  if (!mark) return;
  const {at,notice}=JSON.parse(mark);
  const latest=pendings(store).filter(p=>p.timer===timer && p.item.repo===repo && p.at>=at && p.state!=="used" && p.state!=="void").sort((a,b)=>b.at-a.at)[0];
  const idem=notice ?? (latest && noticeIdem(latest.id));
  if (!idem) return;
  const status=store.rows<{status:string}>("SELECT status FROM outbox WHERE idem=?",idem)[0]?.status;
  return {status:status ?? (latest?.state==="undelivered" ? "dead":null), delivered:!!latest?.delivered, neutral:!!notice};
}

export function queuePausedStatus(store:BrainStore,outbox:Pick<Outbox,"notice"|"notify">,timer:string,repo:string,session:string,place:string) {
  const key=pauseKey(timer,repo), mark=store.meta(key);
  if (!mark) return;
  const old = JSON.parse(mark);
  const prefix = pauseKey(timer,"");
  const previous = store.rows<{notice:string}>(
    `SELECT o.idem AS notice FROM meta m JOIN outbox o ON o.idem=json_extract(m.value,'$.notice')
      WHERE m.key>=? AND m.key<? AND o.status<>'void' ORDER BY m.key LIMIT 1`,prefix,prefix+"￿",
  )[0]?.notice;
  const idem = previous ?? "timer-read-paused:"+crypto.randomUUID();
  store.setMeta(key,JSON.stringify({...old,notice:idem}));
  if (!previous) store.setMeta("timer_status_notice:"+idem,JSON.stringify({timer,session,place}));
  outbox.notify(idem,session,null,outbox.notice("timerReadPaused",session),undefined,{target:place});
}

/** How an item stands, by the one table. */
export function itemState(store: BrainStore, timer: string, repo: string): "granted" | "paused" | "pending-confirm" | "cancelled" {
  if (store.rows<{ status: string }>("SELECT status FROM timers WHERE id = ?", timer)[0]?.status === "cancelled") return "cancelled";
  if (store.meta(pauseKey(timer, repo)) === undefined) return "granted";
  return openFor(store, timer, repo) ? "pending-confirm" : "paused";
}

/** Read-only operator projection of one named timer. Each notice belongs to one creation of that timer. */
export function timerDelegationSummary(store: BrainStore, timer: string, status: string) {
  const d = delegationOf(store, timer);
  if (!d) return null;
  const notices = store.rows<{ repo: string; state: PendingConfirm["state"]; delivered_at: number | null; outbox: string | null }>(
    `SELECT json_extract(m.value,'$.item.repo') AS repo, json_extract(m.value,'$.state') AS state,
            json_extract(m.value,'$.delivered.at') AS delivered_at, o.status AS outbox
     FROM meta m LEFT JOIN outbox o ON o.idem = m.key
     WHERE m.key >= ? AND m.key < ? AND json_extract(m.value,'$.timer') = ? AND json_extract(m.value,'$.made') = ?
     ORDER BY json_extract(m.value,'$.at') DESC, m.rowid DESC`,
    KEY, KEY + "￿", timer, d.created_at,
  );
  const grants = new Map(d.grants?.map(item => [item.repo, item]));
  return {
    grants_recorded: d.grants !== undefined,
    legacy: d.grants === undefined || d.legacy === true,
    repositories: [...new Set([...d.repos, ...grants.keys()])].map(repo => {
      const grant = grants.get(repo);
      const value = store.meta(pauseKey(timer, repo));
      const pause = value ? JSON.parse(value) : null;
      const latest = notices.find(notice => notice.repo === repo);
      const withdrawn = !!grant && (grant.withdrawn || (!!grant.confirmed_by && standingOfMark(store, grant.confirmed_by) !== "stands"));
      let state: string = itemState(store, timer, repo);
      if (state === "granted" && status !== "cancelled") {
        if (withdrawn) state = "withdrawn";
        else if (grant?.paused) state = "paused";
        else if (!grant) state = "unconfirmed";
      }
      return {
        repo, state, basis: grant?.basis.kind ?? null,
        pause: pause ? { why: reasons.has(pause.why) ? pause.why : "other", source: pause.source ?? null, at: pause.at } : null,
        confirmation: latest ? { state: latest.state, delivered_at: latest.delivered_at, outbox_status: latest.outbox } : null,
      };
    }),
  };
}

/** Notes a notice to be asked (its outbox row is written by the caller, under the returned name, in the same step). */
export function ask(store: BrainStore, pending: Omit<PendingConfirm, "id" | "state" | "at">): PendingConfirm {
  // (One shown before for the same item and not answered: no longer answerable; this one is the one.)
  for (const each of pendings(store)) if (each.timer === pending.timer && each.item.repo === pending.item.repo && each.state === "asked") put(store, { ...each, state: "void" });
  const made: PendingConfirm = { ...pending, id: crypto.randomUUID(), state: "asked", at: Date.now() };
  put(store, made);
  return made;
}

/** A pending confirmation by its notice's outbox name. */
export function pendingOf(store: BrainStore, idem: string): PendingConfirm | undefined {
  if (!idem.startsWith(KEY)) return undefined;
  const kept = store.meta(pendingKey(idem.slice(KEY.length)));
  return kept ? (JSON.parse(kept) as PendingConfirm) : undefined;
}

/** Only the line without details is to go for a notice (see the outbox's guard): it confirms nothing, whatever comes of it. */
export function redact(store: BrainStore, idem: string): void {
  const pending = pendingOf(store, idem);
  if (pending && pending.state === "asked") put(store, { ...pending, state: "redacted" });
}

/**
 * A notice that left the queue without being delivered (see the outbox's noticeEnded): it confirms nothing from then
 * (in one step); whether it may have arrived is kept as unknown; the reminder asks again, or ends (see stranded).
 * One delivered keeps its state.
 */
export function undeliverable(store: BrainStore, idem: string, how: "void" | "dead" | "unverified" = "dead"): void {
  const pending = pendingOf(store, idem);
  if (pending && (pending.state === "redacted" || (pending.state === "asked" && !pending.delivered))) put(store, { ...pending, state: "undelivered", ...(how === "unverified" ? { perhaps_arrived: true } : {}) } as PendingConfirm);
}

/** The notice's outbox name. */
export const noticeIdem = (id: string) => `${KEY}${id}`;

/** Called when the outbox sent a notice: from then, and only then, it may be answered. */
export function delivered(store: BrainStore, idem: string, subject: string | undefined, at: number): void {
  if (!idem.startsWith(KEY)) return;
  const kept = store.meta(pendingKey(idem.slice(KEY.length)));
  if (!kept) return;
  const pending = JSON.parse(kept) as PendingConfirm;
  // (Only one still to be confirmed, shown as written: one sent without its details answers nothing.)
  if (!pending.delivered && pending.state === "asked") put(store, { ...pending, delivered: { subject: subject ?? null, at } });
}

/**
 * Which notice a reply of `person`'s answers: the one it replies to directly; or, quoting none, the only one there is
 * for them in this conversation and place, delivered before the reply was written. "none", or "which" where more than
 * one could be meant.
 */
export function answered(store: BrainStore, person: string, session: string, place: string | null, reply: { repliesTo?: string; at?: number; /** The notice the model takes the reply to mean (its reading is trusted; everything else is checked here). */ notice?: string }, now = Date.now()): PendingConfirm | "none" | "which" | "newer_delivered" | "newer_pending" {
  // (Each by the place it was asked in, as the conversation names it: one whose place cannot be told is not guessed at.)
  const here = placeOf(place);
  const addressed = pendings(store).filter((each) => each.setter === person && each.session_id === session && here !== undefined && placeOf(each.place) === here);
  const open = addressed.filter((each) => each.state === "asked" && each.delivered !== undefined && now < each.delivered.at + CONFIRM_FOR_MS);
  // A direct reply answers the notice it replies to, and nothing else: one that replies to anything else answers none.
  // (The model taking it to mean another notice than the one it replies to: the cues disagree, and which is asked.)
  if (reply.repliesTo) {
    const direct = open.find((each) => each.delivered!.subject === reply.repliesTo);
    if (direct && reply.notice !== undefined && reply.notice !== direct.id) return "which";
    if (direct) return direct;
    const old = addressed.find(each => each.state === "void" && each.delivered?.subject === reply.repliesTo);
    if (old) {
      const replacement = addressed.find(each => each.state === "asked" && each.timer === old.timer && each.made === old.made && each.item.repo === old.item.repo && each.at >= old.at);
      if (replacement?.delivered && now < replacement.delivered.at + CONFIRM_FOR_MS) return "newer_delivered";
      if (replacement && !replacement.delivered && now < replacement.at + UNDELIVERED_FOR_MS) return "newer_pending";
    }
    return "none";
  }
  // Quoting none: only by when it was written, as the chat service says (not when it arrived), after the notice was delivered;
  // and, where the model says which notice it means, only that one (still open, theirs, here).
  if (reply.at === undefined) return "none";
  const before = open.filter((each) => reply.at! >= each.delivered!.at && (reply.notice === undefined || each.id === reply.notice));
  if (before.length === 0) return "none";
  return before.length === 1 ? before[0]! : "which";
}

/**
 * Grants the item a notice showed, in one step, with everything read again (see the file's comment). `mark`: the
 * confirming message's revision. Answers why not, where it does not.
 */
export function confirm(store: BrainStore, id: string, mark: Mark, now = Date.now()): { ok: true; redo: boolean } | { ok: false; why: "used" | "over" | "late" | "withdrawn" | "changed" } {
  return store.transaction(() => {
    const kept = store.meta(pendingKey(id));
    const pending = kept ? (JSON.parse(kept) as PendingConfirm) : undefined;
    if (!pending || pending.state !== "asked") return { ok: false as const, why: "used" as const };
    if (!pending.delivered || now >= pending.delivered.at + CONFIRM_FOR_MS) return { ok: false as const, why: "late" as const };
    const timer = store.rows<{ status: string; data: string | null; every_s: number | null }>("SELECT status, data, every_s FROM timers WHERE id = ?", pending.timer)[0];
    const d = delegationOf(store, pending.timer);
    if (!timer || timer.status === "cancelled" || !d || d.created_at !== pending.made) return { ok: false as const, why: "over" as const };
    // (What the reminder was set with, still standing: one whose own messages were taken back is not taken up again by this.)
    if (delegationStands(store, pending.timer, pending.made) !== "live") return { ok: false as const, why: "over" as const };
    if (standingOfMark(store, mark) !== "stands") return { ok: false as const, why: "withdrawn" as const };
    const item: ReminderGrant = { ...pending.item, confirmed_by: mark };
    put(store, { ...pending, state: "used" });
    const redo = installItem(store, pending.timer, d, item, timer, pending.firing);
    return { ok: true as const, redo };
  });
}


/** Commit the exact item approved by either the original chat reply or a verified console action. */
function installItem(store: BrainStore, timerId: string, d: Delegation, item: ReminderGrant,
  timer: {status:string; every_s:number|null}, source?: string) {
    const grants = [...(d.grants ?? []).filter((each) => each.repo !== item.repo), item];
    store.sql.exec("UPDATE timers SET delegation = ? WHERE id = ?", JSON.stringify({ ...d, grants, ...(d.grants === undefined ? { legacy: true } : {}) }), timerId);
    store.sql.exec("DELETE FROM meta WHERE key = ?", pauseKey(timerId, item.repo));
    // A reminder that fired once and is over (never one that repeats and ended): that one item made up for, once (by the firing's own name and the item's).
    const redo = timer.status === "done" && timer.every_s === null;
    if (redo && source) {
      const firing = store.rows<{ session_key: string; text: string | null; data: string | null }>("SELECT session_key, text, data FROM inbox WHERE source = 'timer' AND source_id = ?", source)[0];
      if (firing) {
        const data = JSON.parse(firing.data ?? "{}") as Record<string, unknown>;
        store.insertEvent({
          source: "timer",
          source_id: `${source}:redo:${item.repo}`,
          kind: "timer",
          session_key: firing.session_key,
          principal: { kind: "timer", id: timerId, explicit: false },
          text: `${firing.text ?? ""}\n  (made up for, once, for ${item.repo} alone, which could not be read when this reminder fired: only what concerns ${item.repo}; everything else of it was done then and is not to be done again)`,
          data: { ...data, redo: item.repo },
        });
      }
    }
    return redo;
}

/** Called inside the Brain transaction, after checking the setter, original place, basis and version. */
export function confirmConsoleItem(store: BrainStore, timer: string, item: ReminderGrant) {
  const d = delegationOf(store,timer);
  const row = store.rows<{status:string;every_s:number|null}>("SELECT status,every_s FROM timers WHERE id=?",timer)[0];
  if (!row || !d || !d.repos.includes(item.repo) && !d.grants?.some(g=>g.repo===item.repo) ||
      delegationStands(store,timer,d.created_at)!=="live") return false;
  // Missing or changed consent requires a confirmation delivered in the original conversation.
  const previous = d.grants?.find(grant => grant.repo === item.repo);
  if (!previous || !sameItem(previous, item)) return false;
  const notices = pendings(store).filter(p=>p.timer===timer && p.made===d.created_at && p.item.repo===item.repo);
  const source = row.status==="done" && row.every_s===null ? store.rows<{source_id:string}>(
    "SELECT source_id FROM inbox WHERE source='timer' AND kind='timer' AND json_extract(principal,'$.id')=? AND json_extract(data,'$.redo') IS NULL ORDER BY id LIMIT 1",timer)[0]?.source_id : undefined;
  if (row.status === "done" && (row.every_s !== null || !source)) return false;
  for (const p of notices) if (p.state==="asked" || p.state==="redacted") put(store,{...p,state:"void"});
  installItem(store,timer,d,item,row,source);
  return true;
}

/** The notices open to a person's confirmation here, as the model is shown them to say which one a reply means. */
export function openHere(store: BrainStore, person: string, session: string, place: string | null, at: number | undefined, now = Date.now()): PendingConfirm[] {
  // (The same ones a reply quoting none could mean (see answered): delivered before it was written; in the order they
  // were delivered, the same moment ordered by when they were asked.)
  const here = placeOf(place);
  return pendings(store)
    .filter((each) => each.state === "asked" && each.setter === person && each.session_id === session && here !== undefined && placeOf(each.place) === here && each.delivered !== undefined && now < each.delivered.at + CONFIRM_FOR_MS && at !== undefined && at >= each.delivered.at)
    .sort((a, b) => a.delivered!.at - b.delivered!.at || sent(store, a) - sent(store, b));
}

/** Its place in the outbox's own order (the order things are written to be sent in). */
function sent(store: BrainStore, pending: PendingConfirm): number {
  return store.rows<{ id: number }>("SELECT id FROM outbox WHERE idem = ?", noticeIdem(pending.id))[0]?.id ?? Number.MAX_SAFE_INTEGER;
}

/** Whether an item as it would be granted now is the one a notice showed: the same repository, the same identity. */
export function sameItem(shown: ReminderGrant, now: ReminderGrant): boolean {
  if (shown.repo !== now.repo || shown.repo_id !== now.repo_id || shown.basis.kind !== now.basis.kind) return false;
  if (shown.basis.kind === "personal" && now.basis.kind === "personal") return shown.basis.account === now.basis.account;
  if (shown.basis.kind === "chat-bound" && now.basis.kind === "chat-bound") return shown.basis.under === now.basis.under && shown.basis.installation === now.basis.installation;
  return true;
}

/** How often a reminder that fired once is asked again about an item whose notice never got there, and how far apart. */
const STRANDED_TRIES = 3;
const STRANDED_EVERY_MS = 10 * 60_000;

/**
 * A reminder that fired once and is over, with a paused item whose notice never got there (RFC #257 §24.5): no firing
 * will come to ask again, so it is asked again here, a few times apart; then the reminder is ended, and its place told,
 * without details, that it did not run and is to be set again. Nothing that already ran is run again. `asks`: what to
 * ask again (the last notice's item, shown as it was); `ends`: the reminders to end.
 */
export function stranded(store: BrainStore, now = Date.now()): { asks: PendingConfirm[]; ends: { timer: string; session_id: string; place: string | null; unverified: boolean }[] } {
  const asks: PendingConfirm[] = [];
  const ends: { timer: string; session_id: string; place: string | null; unverified: boolean }[] = [];
  const paused = store.rows<{ key: string }>("SELECT key FROM meta WHERE key >= ? AND key < ?", PAUSE, `${PAUSE}\uffff`).map((row) => row.key.slice(PAUSE.length));
  for (const at of paused) {
    const split = at.indexOf(":");
    const [timer, repo] = [at.slice(0, split), at.slice(split + 1)];
    const row = store.rows<{ status: string; every_s: number | null }>("SELECT status, every_s FROM timers WHERE id = ?", timer)[0];
    if (!row || row.status !== "done" || row.every_s !== null || openFor(store, timer, repo, now)) continue;
    const tried = pendings(store).filter((each) => each.timer === timer && each.item.repo === repo).sort((a, b) => a.at - b.at);
    const last = tried.at(-1);
    if (!last || last.state !== "undelivered") continue;
    // (Every notice asked of it counts, whatever became of it since: as many as that, and it is ended.)
    if (tried.length >= STRANDED_TRIES) {
      // (Where any notice of it, of any item, may have arrived after all, that is what is said: not that none did.)
      if (!ends.some((each) => each.timer === timer)) ends.push({ timer, session_id: last.session_id, place: last.place, unverified: pendings(store).some((each) => each.timer === timer && (each as { perhaps_arrived?: boolean }).perhaps_arrived === true) });
    } else if (now >= last.at + STRANDED_EVERY_MS) asks.push(last);
  }
  return { asks, ends };
}

/** When a stranded one is next to be looked at (see stranded). */
export function strandedWake(store: BrainStore, now = Date.now()): number | null {
  const { asks, ends } = stranded(store, now + STRANDED_EVERY_MS);
  return asks.length + ends.length > 0 ? now + STRANDED_EVERY_MS : null;
}

/** Whether a firing's basis holds now (see basis.ts firingHolds), by the one table of how an item stands. Absent: nothing gone by, so nothing to hold. */
export function firingLive(store: BrainStore, id: string): boolean {
  if (!firingBasisOf(store, id)) return true;
  return firingHolds(store, id, (timer, repo) => itemState(store, timer, repo) === "granted", (timer) => delegationOf(store, timer), (timer, made) => delegationStands(store, timer, made) === "live");
}

export function cancelTimer(store: BrainStore, id: string): boolean {
  return store.transaction(() => {
    const changed = store.rows(`UPDATE timers SET status='cancelled' WHERE id=? AND
      (status IN ('active','paused') OR (status='done' AND ?)) AND json_extract(data,'$.task_id') IS NULL RETURNING id`,
      id, stillOwed(store, id) ? 1 : 0).length > 0;
    if (changed) calledOff(store, id);
    return changed;
  });
}

/** Both chat and the console return the native cancellation receipt. */
export function cancelTimerReceipt(store: BrainStore, id: string) {
  return { ok: true as const, cancelled: cancelTimer(store, id) };
}

/** A reminder called off: what it waited to be confirmed, or to be made up for, is over with it. */
export function calledOff(store: BrainStore, timer: string): void {
  for (const each of pendings(store)) if (each.timer === timer && (each.state === "asked" || each.state === "redacted")) put(store, { ...each, state: "void" });
  store.sql.exec("DELETE FROM meta WHERE key >= ? AND key < ?", `${PAUSE}${timer}:`, `${PAUSE}${timer}:\uffff`);
  store.sql.exec("UPDATE inbox SET status = 'done' WHERE source = 'timer' AND status = 'pending' AND json_extract(principal, '$.id') = ? AND source_id LIKE '%:redo:%'", timer);
}

/** Whether a reminder that is over still has an item waiting to be confirmed, or to be made up for: it may still be called off. */
export function stillOwed(store: BrainStore, timer: string): boolean {
  // (A paused item, asked about or still to be asked again, is something it still owes, as is a making up for.)
  return store.rows("SELECT 1 FROM meta WHERE key >= ? AND key < ?", `${PAUSE}${timer}:`, `${PAUSE}${timer}:\uffff`).length > 0 || pendings(store).some((each) => each.timer === timer && (each.state === "asked" || each.state === "redacted")) || store.rows("SELECT 1 FROM inbox WHERE source = 'timer' AND status = 'pending' AND json_extract(principal, '$.id') = ? AND source_id LIKE '%:redo:%'", timer).length > 0;
}

/** Only the guarded send fills in the text, including for notices queued by an older version. */
export function queueNotice(store: BrainStore, outbox: Pick<Outbox, "notify">, details: Parameters<typeof ask>[1], why: string): void {
  const pending = ask(store, { ...details, why });
  outbox.notify(noticeIdem(pending.id), pending.session_id, null, "", undefined, pending.place ? { target: pending.place } : undefined);
}

const reasons = new Map<string, [string, string]>([
  ["set before its items were kept", ["这个提醒是在新规则上线前设的，需要你确认一次", "This reminder was set before the new rules took effect and needs a one-time confirmation"]],
  ["its confirmation was taken back", ["上次的确认已撤回", "The previous confirmation was withdrawn"]],
  ["waiting to be confirmed", ["这个仓库还在等你确认", "This repository is still waiting for your confirmation"]],
  ["no longer public", ["现在无法公开读取这个仓库", "This repository can no longer be read publicly"]],
  ["name moved", ["这个名字现在指向另一个仓库", "This name now points to a different repository"]],
  ["chat link gone", ["本群与仓库的绑定已失效", "This chat is no longer linked to the repository"]],
  ["chat link changed", ["本群与仓库的绑定已变更", "This chat’s link to the repository has changed"]],
  ["not the organisation's", ["组织原先连接的仓库已不可用", "The repository previously connected to your organisation is no longer available"]],
  ["another account", ["现在连接的 GitHub 账号和设置提醒时不同", "The connected GitHub account has changed since this reminder was set"]],
  ["cannot read it now", ["原来的 GitHub 账号现在无法读取这个仓库", "The previous GitHub account can no longer read this repository"]],
  ["authorisation refused", ["GitHub 已不再接受之前的授权", "GitHub no longer accepts the previous authorisation"]],
  ["would be read another way", ["读取这个仓库的方式已变更", "The way this repository can be read has changed"]],
  ["how it would be read changed since the last notice", ["读取方式与上次通知时不同", "The way this repository can be read has changed since the last notice"]],
  ["it could not be verified that its earlier notice got there", ["无法确认上次的通知是否送达", "Delivery of the previous notice could not be verified"]],
  ["its earlier notice did not get there", ["上次的通知未送达", "The previous notice could not be delivered"]],
]);

function scheduleLabel(zh: boolean, due: number, every: number | null): string {
  // Timers keep an instant and an interval, not a local time zone. Name the displayed zone explicitly.
  const zone = zh ? "Asia/Shanghai" : "UTC";
  const format = (options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(zh ? "zh-CN" : "en-GB", { timeZone: zone, ...options }).format(due);
  const time = format({ hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const at = zh ? `北京时间 ${time}` : `${time} UTC`;
  if (every === 86_400) return zh ? `每日提醒（${at}）` : `daily reminder (${at})`;
  if (every === 604_800) {
    const day = format({ weekday: "long" });
    return zh ? `每周提醒（${day}，${at}）` : `weekly reminder (${day}, ${at})`;
  }
  if (every === null) return zh ? `一次性提醒（${format({ month: "long", day: "numeric" })}，${at}）` : `one-time reminder (${format({ day: "numeric", month: "short" })}, ${at})`;
  if (every % 3600 === 0) return zh ? `每 ${every / 3600} 小时的提醒` : `${every / 3600}-hour reminder`;
  if (every % 60 === 0) return zh ? `每 ${every / 60} 分钟的提醒` : `${every / 60}-minute reminder`;
  return zh ? `每 ${every} 秒的提醒` : `${every}-second reminder`;
}

/** The checked item is the only repository the delivery gate cleared for this audience. */
export function noticeText(store: BrainStore, pending: PendingConfirm, item: ReminderGrant): string {
  const timer = store.rows<{ note: string; due_at: number; every_s: number | null }>("SELECT note, due_at, every_s FROM timers WHERE id = ?", pending.timer)[0];
  const zh = /[\u4e00-\u9fff]/.test(timer?.note ?? "");
  const label = timer ? scheduleLabel(zh, timer.due_at, timer.every_s) : zh ? "提醒" : "reminder";
  const why = pending.why ?? JSON.parse(store.meta(pauseKey(pending.timer, item.repo)) ?? "{}").why;
  const reason = reasons.get(why)?.[zh ? 0 : 1] ?? (zh ? "这个仓库的读取权限需要重新确认" : "Access to this repository needs to be confirmed again");
  const before = delegationOf(store, pending.timer)?.grants?.find((grant) => grant.repo === item.repo);
  const moved = why === "name moved" || (before !== undefined && before.repo_id !== item.repo_id);
  const target = moved ? (zh ? `${item.repo}（当前仓库编号 ${item.repo_id}）` : `${item.repo} (current repository ID ${item.repo_id})`) : item.repo;
  let read: string;
  if (item.basis.kind === "personal") {
    const account = item.basis.login ? `@${item.basis.login}` : "";
    read = zh ? `用你的 GitHub 账号${account ? `（${account}）` : ""}` : `using your GitHub account${account ? ` (${account})` : ""}`;
  } else if (item.basis.kind === "chat-bound") {
    read = zh ? "通过本群与仓库的绑定" : "through this chat’s repository link";
  } else {
    read = zh ? "通过公开访问" : "using public access";
  }
  if (zh) {
    const question = timer?.every_s === null ? `可以${read}补读一次这个仓库吗？` : `以后${read}读取这个仓库吗？`;
    return `你设的${label}这次跳过了 ${target}。${reason}。${question}请在 7 天内直接回复这条消息确认，也可以打开工作流核对并恢复读取。`;
  }
  const when = timer?.every_s === null ? "once to complete this check" : "from now on";
  return `Your ${label} skipped ${target}. ${reason}. Should it read this repository ${read} ${when}? Reply directly to this message within 7 days to confirm, or open Workflows to review and resume the read.`;
}
