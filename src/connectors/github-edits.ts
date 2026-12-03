/**
 * Who changed an issue's labels or assignees, by GitHub's own events (RFC #257 §5, the "标签、指派人" row): a change is
 * this request's own only where GitHub's events show the executing account making exactly it, in the window it was
 * sent in, and nobody else touching the same name then. Anything less (an event with no actor, a reading that does not
 * reach back far enough, someone else at the same time) is not claimed.
 */
import { type Get, SKEW_MS, lower } from "./github-reviewers";

export type EditKind = "labels" | "assignees";
export type EditEvent = { id: number; event: string; by: number; at: number; item: string };
export type Read = { events: EditEvent[]; complete: boolean };

const ok = (status: number) => status >= 200 && status < 300;
const KINDS: Record<EditKind, { add: string; remove: string; field: "label" | "assignee"; name: "name" | "login" }> = {
  labels: { add: "labeled", remove: "unlabeled", field: "label", name: "name" },
  assignees: { add: "assigned", remove: "unassigned", field: "assignee", name: "login" },
};

/** The events of one kind on an issue from `since` on: complete only where the pages read reach back that far. */
export async function editEventsSince(get: Get, repo: string, number: number, since: number, kind: EditKind): Promise<Read | "unreachable"> {
  const first = await get(`/repos/${repo}/issues/${number}/events?per_page=100`);
  if (first === "unreachable" || !ok(first.status) || !Array.isArray(first.body)) return "unreachable";
  const last = Number(/<[^>]*[?&]page=(\d+)[^>]*>;\s*rel="last"/.exec(first.link ?? "")?.[1] ?? 1);
  const pages: unknown[][] = [];
  let complete = true;
  if (last <= 1) pages.push(first.body as unknown[]);
  else {
    complete = false;
    for (let page = last; page >= 1 && page > last - 5; page--) {
      const got = page === 1 ? first : await get(`/repos/${repo}/issues/${number}/events?per_page=100&page=${page}`);
      if (got === "unreachable" || !ok(got.status) || !Array.isArray(got.body)) return "unreachable";
      pages.unshift(got.body as unknown[]);
      const oldest = Date.parse(String((got.body as any[])[0]?.created_at ?? ""));
      if (page === 1 || (Number.isFinite(oldest) && oldest < since)) {
        complete = true;
        break;
      }
    }
  }
  const { add, remove, field, name } = KINDS[kind];
  const events: EditEvent[] = [];
  for (const each of pages.flat() as any[]) {
    if (each?.event !== add && each?.event !== remove) continue;
    const at = Date.parse(String(each.created_at ?? ""));
    // (One that cannot be placed in time, or against a name, leaves the reading not whole. One with no actor is no one's.)
    if (!Number.isFinite(at) || !Number.isSafeInteger(each.id)) {
      complete = false;
      continue;
    }
    if (at < since) continue;
    const item = lower(each?.[field]?.[name]);
    if (!item) {
      complete = false;
      continue;
    }
    const raw = Number(each.actor?.id);
    events.push({ id: each.id, event: each.event, by: Number.isSafeInteger(raw) ? raw : -1, at, item });
  }
  return { events: events.sort((a, b) => a.at - b.at || a.id - b.id), complete };
}

/**
 * Which of the names a change made are its own: exactly one event of the change's own kind by `account` in the window,
 * and no event about that name by anyone else (or by no one said) in it. Each other name is only so now.
 */
export function attributeEdit(kind: EditKind, verb: "add" | "remove", names: string[], read: Read, account: number, window: { from: number; to: number }): Record<string, { event: number; at: number }> {
  const ours: Record<string, { event: number; at: number }> = {};
  if (!read.complete) return ours;
  const wanted = verb === "add" ? KINDS[kind].add : KINDS[kind].remove;
  for (const name of names) {
    const about = read.events.filter((each) => each.item === name.toLowerCase() && each.at >= window.from - SKEW_MS && each.at <= window.to + SKEW_MS);
    const mine = about.filter((each) => each.by === account && each.event === wanted);
    const others = about.filter((each) => each.by !== account);
    if (mine.length === 1 && others.length === 0 && about.length === 1) ours[name] = { event: mine[0]!.id, at: mine[0]!.at };
  }
  return ours;
}

/**
 * Which of a change's own names may be put back now: the last event about each is still the change's own (nothing has
 * happened to it since, by anyone), and it is still as the change left it. Each other one with why not.
 */
export function revertible(verb: "add" | "remove", ours: Record<string, { event: number; at: number }>, read: Read, now: Set<string>): { revert: string[]; kept: { target: string; why: string }[] } {
  const revert: string[] = [];
  const kept: { target: string; why: string }[] = [];
  for (const [name, own] of Object.entries(ours)) {
    const key = name.toLowerCase();
    if (!read.complete) {
      kept.push({ target: name, why: "incomplete" });
      continue;
    }
    const later = read.events.filter((each) => each.item === key && (each.at > own.at || (each.at === own.at && each.id !== own.event)) && each.id !== own.event);
    if (later.length > 0 || !read.events.some((each) => each.id === own.event)) {
      kept.push({ target: name, why: "changed_since" });
      continue;
    }
    if ((verb === "add") !== now.has(key)) {
      kept.push({ target: name, why: "changed_since" });
      continue;
    }
    revert.push(name);
  }
  return { revert, kept };
}
