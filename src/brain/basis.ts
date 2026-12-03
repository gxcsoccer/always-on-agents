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
import { type Mark, heldNow, markNow, syncing, toSync } from "./delegation";
import { standingOfMark } from "./revisions";
import type { BrainStore, InboxRow } from "./store";

export type Basis = { marks?: Mark[]; gone?: true; held?: true; pins: Record<string, number>; /** Where its pins are kept: the run it began in, shared by every call of that run (one request's names mean one repository each). */ pinsRef?: string };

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

/** Freezes the revisions of the request's own messages, the first time only (a second wait keeps the first snapshot). */
export function freeze(store: BrainStore, id: string, own: InboxRow[]): Basis {
  return write(store, id, (now) => {
    if (now.marks !== undefined) return now;
    const marks = own.map((each) => markNow(store, each));
    // (One already taken back or edited past what it was when this froze: kept as gone; nothing is done for it.)
    const kept = marks.filter((each): each is Mark => each !== undefined);
    return { ...now, marks: kept, ...(kept.length < own.length || own.length === 0 ? { gone: true as const } : {}) };
  });
}

/** The request waits (or follows work): its frozen messages are held with the registry from now on. */
export function requireHeld(store: BrainStore, id: string): void {
  const now = write(store, id, (basis) => ({ ...basis, held: true }));
  toSync(store, (now.marks ?? []).map((each) => each.subject));
}

/** Says where a request's pins are kept (the run it began in), once: a call that acts later goes by the same. */
export function pinsAt(store: BrainStore, id: string, ref: string): void {
  write(store, id, (now) => (now.pinsRef !== undefined ? now : { ...now, pinsRef: ref }));
}

/** A request's pins, wherever they are kept. */
export function pinsOf(store: BrainStore, id: string): Record<string, number> {
  const basis = basisOf(store, id);
  return basis.pinsRef ? basisOf(store, basis.pinsRef).pins : basis.pins;
}

/** Pins a name to its number for the request: the first trusted number is written; every later one is compared. */
export function pinBasis(store: BrainStore, id: string, repo: string, repoId: number): "ok" | "mismatch" {
  const name = repo.toLowerCase();
  let result: "ok" | "mismatch" = "ok";
  write(store, basisOf(store, id).pinsRef ?? id, (now) => {
    if (now.pins[name] === undefined) return { ...now, pins: { ...now.pins, [name]: repoId } };
    if (now.pins[name] !== repoId) result = "mismatch";
    return now;
  });
  return result;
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
export async function basisHolds(store: BrainStore, id: string, settle: () => Promise<void>): Promise<"yes" | "later" | "no" | "none"> {
  const basis = basisOf(store, id);
  if (basis.marks === undefined) return "none";
  if (basis.gone || basis.marks.length === 0) return "no";
  const stands = () => basis.marks!.every((mark) => standingOfMark(store, mark) === "stands");
  if (!stands()) return "no";
  if (!basis.held) return "yes";
  const confirmed = () => basis.marks!.every((mark) => !syncing(store, mark.subject) && heldNow(store, mark.subject));
  if (!confirmed()) await settle().catch(() => undefined);
  // (Word of one being taken back may have come by the very settling.)
  if (!stands()) return "no";
  return confirmed() ? "yes" : "later";
}
