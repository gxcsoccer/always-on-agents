/**
 * Changes of an issue's labels or assignees as set membership (RFC #257 §5, the "标签、指派人" row), on the pattern of
 * the request for reviews (#247): what a change asked, frozen under the issue's lock against what was there just before;
 * one write; what GitHub's answer shows done; and, name by name, whose doing it was by GitHub's own events. A name is
 * linked to this change only where exactly one event of its kind by the executing account falls inside the window the
 * request was in flight (from just before it was sent to just after GitHub answered, a second either side, as GitHub
 * stamps events to the second), nobody else touched that name then, no other change of this person's has claimed that
 * event, and GitHub says the event was made through this service's own app (`performed_via_github_app`, by its client
 * id): what tells it from the same person acting by hand or through another client. GitHub's events carry no request
 * id and its writes no condition, so even then it is "linked", not proven: said so in the receipt. Where the account
 * acted in the window but GitHub does not say through what, it is only "the account acted then" (no undo offered from
 * the record). Anything less is only so now.
 */
import { type Get } from "./github-reviewers";

export type EditKind = "labels" | "assignees";
export type EditEvent = { id: number; event: string; by: number; at: number; item: string; /** The client id of the app GitHub says it was made through: null where it says none, undefined where it says nothing. */ via?: string | null };
export type Read = { events: EditEvent[]; complete: boolean };
export type MemberState = { as: "ours"; event: number; at: number } | { as: "account_acted" } | { as: "so_now" } | { as: "not_there" } | { as: "unknown" };

const ok = (status: number) => status >= 200 && status < 300;
const KINDS: Record<EditKind, { add: string; remove: string; field: "label" | "assignee"; name: "name" | "login" }> = {
  labels: { add: "labeled", remove: "unlabeled", field: "label", name: "name" },
  assignees: { add: "assigned", remove: "unassigned", field: "assignee", name: "login" },
};

/** A name as GitHub matches it: a label by its name in any case (an "@" is part of it); an account by its login, with no "@". */
export function normal(kind: EditKind, name: unknown): string {
  const text = String(name ?? "").trim().toLowerCase();
  return kind === "assignees" ? text.replace(/^@/, "") : text;
}

/** How far around the request's own flight an event may be stamped and still be in it: GitHub stamps events to the second. */
export const STAMP_MS = 1_000;

/** The event a change of one kind and direction is recorded by (labeled, unassigned and the like). */
export const eventOf = (kind: EditKind, verb: "add" | "remove") => (verb === "add" ? KINDS[kind].add : KINDS[kind].remove);

/**
 * The events of one kind on an issue from `since` on: complete only where the pages read reach back that far. `at`: the
 * repository as it is reached, `/repositories/<id>` (bound to its number) or `/repos/<owner>/<name>`.
 */
export async function editEventsSince(get: Get, at: string, number: number, since: number, kind: EditKind): Promise<Read | "unreachable"> {
  const first = await get(`${at}/issues/${number}/events?per_page=100`);
  if (first === "unreachable" || !ok(first.status) || !Array.isArray(first.body)) return "unreachable";
  const last = Number(/<[^>]*[?&]page=(\d+)[^>]*>;\s*rel="last"/.exec(first.link ?? "")?.[1] ?? 1);
  const pages: unknown[][] = [];
  let complete = true;
  if (last <= 1) pages.push(first.body as unknown[]);
  else {
    complete = false;
    for (let page = last; page >= 1 && page > last - 5; page--) {
      const got = page === 1 ? first : await get(`${at}/issues/${number}/events?per_page=100&page=${page}`);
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
    const item = normal(kind, each?.[field]?.[name]);
    if (!item) {
      complete = false;
      continue;
    }
    const raw = Number(each.actor?.id);
    const app = each.performed_via_github_app;
    const via = app === null ? null : typeof app?.client_id === "string" ? app.client_id : app === undefined ? undefined : null;
    events.push({ id: each.id, event: each.event, by: Number.isSafeInteger(raw) ? raw : -1, at, item, via });
  }
  return { events: events.sort((a, b) => a.at - b.at || a.id - b.id), complete };
}

/**
 * Whose doing each name a change made is (see the top of this file). `present`: the names GitHub's answer to the write
 * showed (a name the answer shows not done was not done); `claimed`: events other changes of this person's have
 * claimed already.
 */
export function attributeMembers(kind: EditKind, verb: "add" | "remove", targets: string[], present: Set<string> | undefined, read: Read | "unreachable", account: number, window: { from: number; to: number }, claimed: Set<number>, client?: string): Record<string, MemberState> {
  const out: Record<string, MemberState> = {};
  const wanted = verb === "add" ? KINDS[kind].add : KINDS[kind].remove;
  for (const target of targets) {
    const key = normal(kind, target);
    if (!present) {
      out[target] = { as: "unknown" };
      continue;
    }
    if ((verb === "add") !== present.has(key)) {
      out[target] = { as: "not_there" };
      continue;
    }
    if (read === "unreachable" || !read.complete) {
      out[target] = { as: "so_now" };
      continue;
    }
    const about = read.events.filter((each) => each.item === key && each.at >= window.from - STAMP_MS && each.at <= window.to + STAMP_MS);
    const mine = about.filter((each) => each.by === account && each.event === wanted && !claimed.has(each.id));
    if (mine.length !== 1 || about.length !== 1) {
      out[target] = { as: "so_now" };
      continue;
    }
    // (Made through this service's own app, as GitHub says: linked to this change. Otherwise only that the account acted then.)
    out[target] = client !== undefined && mine[0]!.via === client ? { as: "ours", event: mine[0]!.id, at: mine[0]!.at } : { as: "account_acted" };
  }
  return out;
}

/** Whether one of a change's own names may be put back now: its last event is still the change's own, and it is still as the change left it. */
export function revertibleOne(kind: EditKind, verb: "add" | "remove", name: string, own: { event: number; at: number }, read: Read, now: Set<string>): true | "incomplete" | "changed_since" {
  if (!read.complete || !read.events.some((each) => each.id === own.event)) return "incomplete";
  const key = normal(kind, name);
  const about = read.events.filter((each) => each.item === key);
  if (about.at(-1)?.id !== own.event) return "changed_since";
  if ((verb === "add") !== now.has(key)) return "changed_since";
  return true;
}

/** The members of one kind an issue or a write's answer gives, as GitHub matches them; undefined where not given whole. */
export function membersOf(kind: EditKind, it: unknown): Set<string> | undefined {
  const list = kind === "labels" && Array.isArray(it) ? it : (it as Record<string, unknown> | null)?.[kind];
  if (!Array.isArray(list)) return undefined;
  const names = list.map((each) => (kind === "labels" ? (each as { name?: unknown })?.name : (each as { login?: unknown })?.login));
  return names.every((each) => typeof each === "string" && each !== "") ? new Set(names.map((each) => normal(kind, each))) : undefined;
}

/**
 * The one URL of one label of an issue (every send path builds it here): undefined for a name that would not stay one
 * path segment once a URL is made of it ("." or "..", say).
 */
export function labelPath(repo: string, number: number, name: string): string | undefined {
  if (!name || name === "." || name === ".." || /[\u0000-\u001f\u007f]/.test(name)) return undefined;
  const path = `/repos/${repo}/issues/${number}/labels/${encodeURIComponent(name)}`;
  let url: URL;
  try {
    url = new URL(path, "https://api.github.com");
  } catch {
    return undefined;
  }
  return url.pathname === path ? path : undefined;
}
