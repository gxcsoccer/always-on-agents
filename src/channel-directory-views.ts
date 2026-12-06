import type { ConnectorViewer } from "./connector-viewer";
import { parseScope } from "./events";
import type { ChannelDirectoryIndex } from "./channel-directory-index";
import type {
  Audience,
  DirectoryPages,
  DirectoryQuery,
  DirectorySnapshot,
  Position,
} from "./channel-directory-pages";
import { placeChannels, type Place, type RecentPlaces, type PlaceSearch } from "./channel-directory-types";

type Proof = { visibility: boolean | "unknown"; name: string };
type Result = { status: 200; body: RecentPlaces | PlaceSearch } | { status: 404; body: { error: string } };
type Row = { audience: Audience; child: string; channel: Place["channel"]; name: string; at: number | null };
type Request = {
  index: ChannelDirectoryIndex;
  pages: DirectoryPages;
  viewer: ConnectorViewer;
  admin: boolean;
  q: DirectoryQuery;
  snapshot: DirectorySnapshot;
  person: string;
  gen: string;
  prove(a: Audience): Promise<Proof>;
  current(): Promise<boolean>;
};
const miss = (): Result => ({ status: 404, body: { error: "unavailable" } });
const external = (channel?: DirectoryQuery["channel"]) =>
  !channel || channel === "github" || channel === "feishu_group";
const notices = () => ["large_groups_omitted"] as ["large_groups_omitted"];
const end: Position = { parent: "", inside: false, key: null, finished: true };

export async function directoryView({
  index,
  pages,
  viewer,
  admin,
  q,
  snapshot,
  person,
  gen,
  prove,
  current,
}: Request): Promise<Result> {
  const { tenant } = viewer,
    p = snapshot.position,
    recent = q.view === "recent";
  const groupLimit = viewer.linked ? 1 : 2;
  const audiences = (
    after: string,
    limit: number,
    view?: "private" | "groups" | "recent_groups",
    only?: string,
  ) =>
    index.audiences(
      tenant,
      viewer.entry!,
      viewer.linked?.entry ?? null,
      admin,
      after,
      limit,
      only,
      snapshot.places,
      view,
      gen,
    );
  const sources = (
    a: Audience,
    options: { recent?: boolean; after?: string; only?: string; limit: number },
  ) => index.sourceWindow(tenant, parseScope(a.owner).id, a.realm, snapshot.at, options);

  // A cursor contains only internal coordinates of additional matches that already passed proof.
  // Its next response rechecks those same audiences and source bindings before naming any row.
  const replay = snapshot.matches;
  let window: Audience[] = [];
  if (replay) {
    for (const parent of new Set(replay.map((row) => row.parent))) {
      const a = audiences("", 1, undefined, parent)[0];
      if (!a) return miss();
      window.push(a);
    }
  } else if (!p.finished) {
    if (!p.parent && (!q.channel || q.channel === "web" || q.channel === "feishu_dm"))
      window = audiences("", 2, "private");
    if (external(q.channel)) {
      const resumed = p.inside ? audiences("", 1, "groups", p.parent) : [];
      window.push(
        ...resumed,
        ...audiences(p.parent, groupLimit - resumed.length, recent ? "recent_groups" : "groups"),
      );
    }
  }

  const proofs = new Map<string, Proof>();
  for (const a of window) proofs.set(a.place, await prove(a));
  if (!(await current())) return miss();
  const rows: Row[] = [];
  const add = (row: Row) => {
    if (
      (!q.channel || row.channel === q.channel) &&
      (!q.term || row.name.normalize("NFC").toLowerCase().includes(q.term))
    )
      rows.push(row);
  };
  let next = end;
  let firstRetry: Position | undefined;
  const unknowns: Record<string, number> = {};
  let incomplete = false;
  for (const a of window) {
    const proof = proofs.get(a.place)!;
    const live = audiences("", 1, undefined, a.place)[0];
    const visible = live?.revision === a.revision && proof.visibility === true;
    if (a.channel === "feishu_group" && live?.revision === a.revision && live.activity === a.activity) {
      if (proof.visibility !== "unknown") index.clearRecentUnknown(tenant, person, gen, a.place);
      else if (recent) index.recordRecentUnknown(tenant, person, viewer.linked?.entry, gen, a.place);
    }
    if (!visible) {
      // Another member can change the revision while this viewer's own participation stays the same.
      if (
        live &&
        a.channel === "feishu_group" &&
        proof.visibility === false &&
        live.activity === a.activity
      )
        index.denyForViewer(tenant, person, viewer.linked?.entry, gen, a.place);
      if (live?.revision !== a.revision || proof.visibility === false) pages.revoke(tenant, person, a.place);
      if (replay) return miss();
      if (a.channel === "feishu_group" && proof.visibility === "unknown") {
        incomplete = true;
        if (recent) continue;
        // Keep the earliest retry position, but still return later groups proven in this window.
        const attempts = (p.unknowns?.[a.place] ?? 0) + 1;
        if (attempts < 2) {
          unknowns[a.place] = attempts;
          firstRetry ??= next.finished ? p : next;
        }
      }
      if (a.channel === "feishu_group") next = { parent: a.place, inside: false, key: null };
      continue;
    }
    const selected = replay?.filter((row) => row.parent === a.place);
    const inside = p.inside && p.parent === a.place;
    if (selected ? selected.some((row) => !row.child) : !inside) {
      add({
        audience: a,
        child: "",
        channel: a.channel as Place["channel"],
        name: a.channel === "web" ? "对话" : proof.name,
        at: a.activity,
      });
    }
    if (a.channel !== "feishu_group") continue;
    next = { parent: a.place, inside: false, key: null };
    if (q.channel && q.channel !== "github") continue;
    const addSource = (s: { version: string; repo: string; at: number }) =>
      add({ audience: a, channel: "github", child: s.version, name: s.repo, at: s.at });
    if (selected) {
      for (const row of selected.filter((row) => row.child)) {
        const source = sources(a, { only: row.child, limit: 1 })[0];
        if (!source) return miss();
        addSource(source);
      }
    } else {
      // Each group can scan thirteen child keys and one lookahead alongside the native places.
      const take = recent ? q.limit : 13;
      const found = sources(a, { after: inside ? (p.key ?? "") : "", recent, limit: take + 1 });
      for (const s of found.slice(0, take)) addSource(s);
      if (!recent && found.length > take) {
        next = { parent: a.place, inside: true, key: found[take - 1].version };
        break;
      }
    }
  }
  const place = (r: Row): Place => ({
    id: pages.issue(tenant, person, gen, r.audience, r.child),
    channel: r.channel,
    name: r.name,
  });
  if (recent) {
    rows.sort(
      (a, b) =>
        (b.at ?? -Infinity) - (a.at ?? -Infinity) ||
        a.audience.place.localeCompare(b.audience.place) ||
        a.child.localeCompare(b.child),
    );
    return {
      status: 200,
      body: {
        channels: placeChannels.map((channel) => {
          const visible = rows.filter((row) => row.channel === channel);
          return {
            channel,
            items: visible.slice(0, q.limit).map(place),
            total: external(channel) ? null : visible.length,
          };
        }),
        notices: notices(),
        ...((incomplete || index.hasRecentCooldown(tenant, person, gen)) && { incomplete: true }),
      },
    };
  }
  if (replay && rows.length !== replay.length) return miss();
  if (!replay) pages.refresh(tenant, person, gen, q, firstRetry ? { ...firstRetry, unknowns } : next);
  const extra = rows.slice(q.limit);
  let nextCursor: string | undefined;
  if (extra.length) {
    const guards = Object.fromEntries(rows.map((r) => [r.audience.place, r.audience.revision]));
    nextCursor = pages.save(tenant, person, gen, q, {
      ...snapshot,
      guards,
      matches: extra.map((r) => ({ parent: r.audience.place, child: r.child })),
    });
  }
  return {
    status: 200,
    body: {
      items: rows.slice(0, q.limit).map(place),
      ...(nextCursor && { nextCursor }),
      canContinue: external(q.channel),
      ...(incomplete && { incomplete: true }),
      notices: notices(),
    },
  };
}
