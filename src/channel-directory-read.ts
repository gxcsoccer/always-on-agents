import type { Entry } from "./connectors/declarations";
import { liveViewerAdmin, viewerChatEntry, webEntryViewer, workflowViewer, type ConnectorViewer } from "./connector-viewer";
import { githubEntry, type PlaceVisibility } from "./connectors/github-viewer";
import { chatFactsFor, groupFitsDirectoryPage } from "./connectors/feishu-api";
import { chatIs, standsInChat } from "./connectors/feishu-docs";
import { isOn } from "./connectors/off";
import { parseScope } from "./events";
import type { Env } from "./env";
import { ownedBy } from "./person-identity";
import { credentialCurrent, lookupRecord } from "./person-links/lookup-record";
import { linkingEnabled } from "./person-links/types";
import { liveChatName } from "./person-links/directory";
import { entryKey, type ChannelDirectoryIndex } from "./channel-directory-index";
import {
  DirectoryPages,
  type Audience,
  type DirectoryQuery,
  type DirectorySnapshot,
  type Position,
} from "./channel-directory-pages";
import { directoryView } from "./channel-directory-views";
import { DirectoryQuota, PageCallBudget, type GroupMember } from "./channel-directory-budget";
import { GroupSenderNames, memberNames } from "./group-sender-names";
import { GroupReportAccess } from "./group-report-access";
import type { Place, BindingSummary, Page, PlacesPage, BindingsPage, RecentPlaces, PlaceSearch, MessagesPage } from "./channel-directory-types";
import type { OwnerSummary } from "./brain/directory-bindings";
import type { DirectoryPilot } from "./channel-directory-config";
import { registry } from "./registry";
import { worksMode } from "./channel-directory-config";
import type { Badge, WorkSummary } from "./channel-directory-types";
import type { SortKey } from "./channel-directory-works";
import type { WorkflowItem } from "./workflow-types";

export function groupRequesterSubject(audience: Pick<Audience, "channel" | "realm">, requester: Entry | null) {
  return audience.channel === "feishu_group" && requester?.issuer === "feishu" && requester.realm === audience.realm
    ? requester.subject : null;
}

type PageReply =
  | { status: 200; body: Page<Place | BindingSummary> | PlacesPage | BindingsPage | RecentPlaces | PlaceSearch | MessagesPage | Page<WorkflowItem> | Page<WorkSummary> | Badge }
  | { status: 404 | 429 | 503; body: { error: string } };
const miss = (): PageReply => ({ status: 404, body: { error: "unavailable" } });
const limited = (error: "directory_viewer_quota" | "directory_proof_limited"): PageReply => ({ status: 429, body: { error } });
const unavailable = (): PageReply => ({ status: 503, body: { error: "temporarily_unavailable" } });
type Candidate = { key: string; source?: { version: string; repo: string }; binding?: OwnerSummary };
type Segment = { a: Audience; candidates: Candidate[]; more: boolean };
type Proof = { timerVisible?:boolean; visibility: PlaceVisibility; name: string; unverified?: true; exclude?: "large" | "absent"; members?: GroupMember[] };
const ok = (
  items: (Place | BindingSummary)[],
  nextCursor: string | null,
  incomplete: boolean,
  route: DirectoryQuery["route"],
  place?: Place,
): PageReply => ({
  status: 200,
  body: {
    items,
    ...(place && { place }),
    ...(nextCursor && { nextCursor }),
    ...(incomplete && { incomplete: true }),
    ...(route === "places" && { notices: ["large_groups_omitted"] as ["large_groups_omitted"] }),
  },
});

export class DirectoryReads {
  private senderNames = new GroupSenderNames();
  private pages: DirectoryPages;
  private quota: DirectoryQuota;
  private running = new Map<string, Promise<PageReply>>();

  constructor(
    private env: Env,
    private index: ChannelDirectoryIndex,
    private refresh?: (tenant:string,generation:number)=>Promise<boolean>,
  ) {
    this.pages = new DirectoryPages(index.sql);
    this.quota = new DirectoryQuota(index.sql);
  }

  /** The owning Brain has just verified this native timer's audience. A place handle alone grants no access. */
  timerPlace(viewer:ConnectorViewer,owner:string,origin:string,name:string,pilot:DirectoryPilot): Place | undefined {
    if (!viewer.entry || !pilot.viewers.some(seat=>ownedBy(viewer,seat))) return;
    const {tenant}=viewer, admin=viewer.role==="agentAdmin";
    const record=this.index.sql.exec<{place:string}>("SELECT place FROM directory_places WHERE tenant=? AND owner=? AND origin=? AND active=1",tenant,owner,origin).toArray()[0];
    if (!record) return;
    const a=this.index.audiences(tenant,viewer.entry,viewer.linked?.entry ?? null,admin,"",1,record.place)[0];
    if (!a) return;
    const person=entryKey(viewer.entry), gen=JSON.stringify([person,viewer.linked?.generation ?? null,admin]);
    return {id:this.pages.issue(tenant,person,gen,a),channel:a.channel as Place["channel"],name};
  }

  async read(
    primary: ConnectorViewer,
    web: boolean,
    q: DirectoryQuery,
    pilot: DirectoryPilot,
  ): Promise<PageReply> {
    if (!primary.entry || pilot.mode !== "read" || (q.route === "messages" && !pilot.groupMessages)) return miss();
    const workRead = q.route==="works" || q.route==="badge";
    if (workRead && worksMode(this.env,primary.tenant)!=="read") return miss();
    const tenant = primary.tenant,
      person = entryKey(primary.entry);
    // A stored counterpart can nominate a pilot seat. It acquires no read privileges until the provider confirms it.
    const stored = () =>
      web && linkingEnabled(this.env, tenant) ? lookupRecord(this.index.storage, tenant, primary.entry!) : null;
    const before = stored(),
      tentative = { entry: primary.entry, linked: before?.counterpart };
    const seat = pilot.viewers.find((v) => ownedBy(tentative, v));
    if (!seat) return miss();
    const key = JSON.stringify([
      tenant,
      person,
      web,
      primary.role,
      before?.counterpart.generation ?? null,
      q,
    ]);
    const inflight = this.running.get(key);
    if (inflight) return inflight;
    // Routing two enrolled entry forms to one rate bucket grants no counterpart access to Bearer.
    const recorded =
      before ??
      (linkingEnabled(this.env, tenant) ? lookupRecord(this.index.storage, tenant, primary.entry) : null);
    const sharedSeat =
      pilot.viewers.find((v) => ownedBy({ entry: primary.entry, linked: recorded?.counterpart }, v)) ?? seat;
    const seatId = entryKey(sharedSeat);
    if (!this.quota.start(tenant, seatId)) return limited("directory_viewer_quota");
    const budget = new PageCallBudget(this.quota, tenant, seatId, pilot,q.route==="works"?12:6,workRead);
    const work = (async ():Promise<PageReply> => {
      try {
        const viewer = web
          ? await webEntryViewer(registry(this.env), tenant, primary.entry!, async () => {
              if (!before || (this.refresh && !await this.refresh(tenant,before.counterpart.generation))) return null;
              const proof=credentialCurrent(this.index.sql,tenant,before.counterpart.generation);
              if(!proof || (proof==="code" && !(await liveChatName(this.env,before.chat,budget.group())))) return null;
              const current = stored();
              return current?.counterpart.generation === before.counterpart.generation
                ? current.counterpart
                : null;
            })
          : primary;
        if (!ownedBy(viewer, seat)) return miss();
        const currentLink = () =>
          !viewer.linked || (stored()?.counterpart.generation === viewer.linked.generation && !!credentialCurrent(this.index.sql,tenant,viewer.linked.generation));
        const admin = await liveViewerAdmin(this.env, viewer, async () => currentLink());
        if (viewer.role === "agentAdmin" && !admin) return miss();
        const gen = JSON.stringify([person, viewer.linked?.generation ?? null, admin]);
        const snapshot = this.pages.after(tenant, person, gen, q);
        if (!snapshot) return miss();
        const handle = q.place === null ? undefined : this.pages.resolve(tenant, person, gen, q.place);
        if (q.place !== null && !handle) return miss();
        const stillCurrent = async () => {
          if (web && !(await registry(this.env).hasWebMember(tenant, primary.entry!.subject))) return false;
          return (
            (!admin || (await liveViewerAdmin(this.env, viewer, async () => currentLink()))) &&
            currentLink() &&
            before?.counterpart.generation === stored()?.counterpart.generation
          );
        };
        const directoryAdmin = admin && !pilot.groupMessages;
        const answer = q.view
          ? await directoryView({
              index: this.index,
              pages: this.pages,
              viewer,
              admin: directoryAdmin,
              q,
              snapshot,
              person,
              gen,
              prove: (a) => this.proof(a, viewer, directoryAdmin, budget, true),
              current: async () => !budget.exhausted && (await stillCurrent()),
            })
          : await this.collect(viewer, directoryAdmin && q.route !== "workflows", q, snapshot, handle, budget, stillCurrent, person, gen, pilot.groupMessages === true, pilot.groupMessages === true || (!admin && worksMode(this.env,tenant)==="read"));
        return budget.exhausted ? q.route === "badge" ? {status:200,body:{pending:true}} : limited("directory_proof_limited") : answer;
      } catch {
        return budget.exhausted ? limited("directory_proof_limited") : unavailable();
      }
    })();
    this.running.set(key, work);
    try {
      return await work;
    } finally {
      this.running.delete(key);
    }
  }

  private async proof(
    a: Audience,
    viewer: ConnectorViewer,
    admin: boolean,
    budget: PageCallBudget,
    directoryView = false,
  ): Promise<Proof> {
    if (a.channel !== "feishu_group") {
      const actual = viewer.entry!,
        channel = actual.issuer === "web" ? "web" : actual.issuer === "feishu" ? "feishu_dm" : "";
      const visible =
        channel === a.channel &&
        a.origin === JSON.stringify([channel, entryKey(actual)]) &&
        (channel === "web" ? actual.realm === viewer.tenant : this.currentApp(viewer.tenant, a.realm));
      return { visibility: visible, name: channel === "web" ? "我的网页会话" : "我的飞书私聊" };
    }
    const { id } = parseScope(a.owner),
      [app, org] = JSON.parse(a.realm) as [string, string];
    if (!this.currentApp(viewer.tenant, a.realm)) return { visibility: false, name: "" };
    const named: { name?: string } = {},
      calls = budget.group();
    if (admin) {
      const facts = await chatFactsFor(this.env, app, id, named, calls).catch(() => null);
      const state = facts && chatIs(facts, org);
      const absent =
        facts?.member.status === 200 && facts.member.code === 0 && facts.member.is_in_chat === false;
      const unknown = !state || state === "unknown";
      if (directoryView) {
        if (absent || state === "external") return { visibility: false, name: "" };
        if (state !== "internal") return { visibility: "unknown", name: "" };
        const fits = await groupFitsDirectoryPage(this.env, app, id, calls);
        return { visibility: calls.cutoff ? false : fits, name: named.name || "飞书群" };
      }
      return {
        visibility: state !== "external" && !absent,
        ...(unknown && !absent && { unverified: true as const }),
        timerVisible: state === "internal" && !absent,
        ...(absent && { exclude: "absent" as const }),
        name: state === "internal" ? named.name || "飞书群" : "飞书群",
      };
    }
    const chat = viewerChatEntry(viewer),
      who = githubEntry(viewer.tenant, chat);
    if (!who || chat?.realm !== a.realm) return { visibility: false, name: "" };
    const result = await standsInChat(this.env, app, id, who.open_id, org, named, calls);
    return {
      visibility: calls.cutoff || calls.absent ? false : result === "unknown" ? "unknown" : result === "yes",
      ...(calls.cutoff ? { exclude: "large" as const } : calls.absent ? { exclude: "absent" as const } : {}),
      name: named.name || "飞书群",
      // The whole member list this check read: senders on the page are named from it, with no further call.
      ...(result === "yes" && calls.members && { members: calls.members }),
    };
  }

  private async works(
    viewer: ConnectorViewer,
    q: DirectoryQuery,
    snapshot: DirectorySnapshot,
    handle: { parent: string; child: string; rev: number } | undefined,
    budget: PageCallBudget,
    stillCurrent: () => Promise<boolean>,
    person: string,
    gen: string,
  ): Promise<PageReply> {
    const badge = q.route === "badge",
      owners = badge ? 4 : 8,
      groupCap = badge ? 2 : 4;
    const pending = (): PageReply => (badge ? { status: 200, body: { pending: true } } : limited("directory_proof_limited"));
    const tenant = viewer.tenant,
      chat = viewerChatEntry(viewer),
      index = this.index.works();
    let marks = snapshot.work ?? { head: index.head(), after: {} };
    const audience = this.index.audiences(
      tenant,
      viewer.entry!,
      viewer.linked?.entry ?? null,
      false,
      "",
      owners + 1,
      handle?.parent,
      snapshot.places,
    );
    if (handle && (!audience.length || handle.rev !== audience[0].revision)) return miss();
    if (
      audience.length > owners ||
      audience.filter((a) => a.channel === "feishu_group").length > groupCap
    )
      return pending();
    const linkedSource = () =>
      handle?.child
        ? this.index
            .sourceWindow(
              tenant,
              parseScope(audience[0].owner).id,
              audience[0].realm,
              snapshot.at,
            )
            .find((s) => s.version === handle.child)
        : undefined;
    const source = linkedSource();
    if (handle?.child && !source) return miss();
    const admitted: { a: Audience; name: string; since: number }[] = [];
    let unknown = false;
    for (const a of audience) {
      const proof = await this.proof(a, viewer, false, budget);
      if (budget.exhausted) return pending();
      if (proof.visibility !== true) {
        if (handle) {
          if (proof.visibility === "unknown") {
            const live = this.index.sql
              .exec<{ revision: number }>("SELECT revision FROM directory_places WHERE place=? AND active=1", a.place)
              .toArray()[0];
            return (await stillCurrent()) &&
              live?.revision === a.revision &&
              Boolean(this.pages.resolve(tenant, person, gen, q.place!)) &&
              (!handle.child || Boolean(linkedSource()))
              ? unavailable()
              : miss();
          }
          if (proof.visibility === false && chat?.realm === a.realm) {
            this.pages.revoke(tenant, person, a.place);
            this.index.groupHistory().boundary(a.place, entryKey(chat), Date.now());
          }
          return miss();
        }
        if (proof.visibility === "unknown") unknown = true;
        if (proof.visibility === false && chat?.realm === a.realm) {
          this.pages.revoke(tenant, person, a.place);
          this.index.groupHistory().boundary(a.place, entryKey(chat), Date.now());
        }
        continue;
      }
      const since =
        a.channel === "feishu_group" && chat
          ? this.index.groupHistory().start(a.place, entryKey(chat), Date.now())
          : 0;
      admitted.push({ a, name: proof.name, since });
    }
    if (badge && unknown) return pending();
    // A linked source handle has its own lifecycle. Never substitute every item in its parent group.
    if (handle?.child && !linkedSource()) return miss();
    const people = [person, ...(viewer.linked ? [entryKey(viewer.linked.entry)] : [])];
    const badgeKey = JSON.stringify([tenant, gen]);
    const fingerprint = () =>
      JSON.stringify(
        admitted.map(({ a, since }) => [a.place, a.revision, since, index.version(a.place)]),
      );
    const progress = badge ? index.badge(badgeKey, fingerprint()) : null;
    if (progress) marks = progress.mark;
    const visible: { a: Audience; name: string; key: SortKey; requester: string | null; work: Omit<WorkSummary, "place"> }[] =
      [];
    let remaining = 64,
      overflow = false;
    for (const { a, name, since } of admitted) {
      const limit = badge ? remaining : Math.min(remaining, Math.min(4, q.limit) + 1);
      const keys = index.keys(a.place, since, marks, q, people, limit + 1, source?.repository);
      if (!keys) return miss();
      if (keys.length > limit) overflow = true;
      const batch = keys.slice(0, limit);
      remaining -= batch.length;
      if (!batch.length && !badge) continue;
      const projection = await this.env.BRAIN.getByName(a.owner).directoryWorks(
        viewer,
        a.origin,
        batch.map(({ kind, id }) => ({ kind, id })),
        since,
      );
      if (progress) {
        if (
          projection.pending ||
          (progress.checked[a.place] !== undefined &&
            progress.checked[a.place] !== projection.version)
        ) {
          index.saveBadge(badgeKey, null);
          return pending();
        }
        progress.checked[a.place] = projection.version;
        if (batch.length) marks.after[a.place] = batch[batch.length - 1];
      }
      for (const { key, work, requester, issue, repository, validUntil } of projection.rows) {
        if (progress && validUntil) progress.expires = Math.min(progress.expires, validUntil);
        if (source && repository !== source.repository) continue;
        if (
          (badge && !work.needsMe) ||
          (q.channel && work.source !== q.channel) ||
          (!q.cursor && q.status && !(q.status === work.status || (q.status === "issues" && issue)))
        )
          continue;
        const order = batch.find((k) => k.kind === key.kind && k.id === key.id)!;
        const subject = work.requesterName ? null : groupRequesterSubject(a, requester);
        visible.push({ a, name, key: order, work, requester: subject });
      }
    }
    const audiencesCurrent = () =>
      (!source || linkedSource()?.repository === source.repository) &&
      admitted.every(({ a, since }) =>
        this.index
          .audiences(tenant, viewer.entry!, viewer.linked?.entry ?? null, false, "", 1, a.place, snapshot.places)
          .some((live) => live.revision === a.revision) &&
        (!since || this.index.groupHistory().since(a.place, entryKey(chat!)) === since)
      );
    if (!(await stillCurrent()) || !audiencesCurrent()) return miss();
    for (const { a } of admitted) snapshot.guards[a.place] = a.revision;
    if (progress) {
      if (progress.expires <= Date.now() || progress.fingerprint !== fingerprint()) {
        index.saveBadge(badgeKey, null);
        return pending();
      }
      progress.count += visible.length;
      const more = overflow && progress.count < 100;
      index.saveBadge(badgeKey, more ? progress : null);
      if (progress.count >= 100) return { status: 200, body: { atLeast: 100 } };
      return more ? pending() : { status: 200, body: { count: progress.count } };
    }
    const counts = new Map<string, number>(),
      items: WorkSummary[] = [];
    const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
    visible.sort(
      (x, y) =>
        y.key.attention - x.key.attention ||
        y.key.updated - x.key.updated ||
        cmp(x.a.place, y.a.place) ||
        cmp(x.key.id, y.key.id) ||
        cmp(x.key.kind, y.key.kind),
    );
    const names = new Map<string, { item: WorkSummary; subject: string }[]>();
    for (const row of visible) {
      const n = counts.get(row.a.place) ?? 0;
      if (n === 4 || items.length === q.limit) continue;
      counts.set(row.a.place, n + 1);
      marks.after[row.a.place] = row.key;
      const item = {
        ...row.work,
        place: {
          id: this.pages.issue(tenant, person, gen, row.a),
          name: row.name,
          channel: row.a.channel as Place["channel"],
        },
      };
      items.push(item);
      if (row.requester) {
        const group = names.get(row.a.realm) ?? [];
        group.push({ item, subject: row.requester });
        names.set(row.a.realm, group);
      }
    }
    const hasMore = visible.length > items.length;
    if (!hasMore && overflow) return pending();
    for (const [realm, group] of names) {
      const labels = await this.senderNames.forPage(this.env, tenant, realm, group.map((row) => row.subject), budget);
      for (const { item, subject } of group) item.requesterName = labels.get(subject) ?? null;
    }
    if (names.size && (!(await stillCurrent()) || !audiencesCurrent())) return miss();
    if (q.place !== null) this.pages.touch(tenant, person, gen, q.place);
    const nextCursor = hasMore
      ? this.pages.save(tenant, person, gen, q, { ...snapshot, work: marks })
      : undefined;
    return {
      status: 200,
      body: { items, ...(nextCursor && { nextCursor }), ...(unknown && { incomplete: true }) },
    };
  }

  private currentApp(tenant: string, realm: string) {
    const [app] = JSON.parse(realm) as [string, string];
    return (
      isOn(this.env, "feishu") &&
      !!this.index.sql.exec("SELECT 1 FROM feishu_apps WHERE tenant=? AND app_id=?", tenant, app).toArray()
        .length
    );
  }

  private async collect(
    viewer: ConnectorViewer,
    admin: boolean,
    q: DirectoryQuery,
    snapshot: DirectorySnapshot,
    handle: { parent: string; child: string; rev: number } | undefined,
    budget: PageCallBudget,
    stillCurrent: () => Promise<boolean>,
    person: string,
    gen: string,
    groupMessages: boolean,
    trackGroupHistory: boolean,
  ): Promise<PageReply> {
    const { tenant } = viewer,
      p = snapshot.position;
    const brains = q.route === "bindings" ? 6 : 4,
      keyLimit = q.route === "bindings" ? 48 : 32;
    const eligible = (after: string, limit: number, only?: string) =>
      this.index.audiences(
        tenant,
        viewer.entry!,
        viewer.linked?.entry ?? null,
        admin,
        after,
        limit,
        only,
        snapshot.places,
      );
    if(q.route==="works" || q.route==="badge")
      return this.works(viewer,q,snapshot,handle,budget,stillCurrent,person,gen);
    const current = handle?.parent || (p.inside ? p.parent : null);
    const window = current ? eligible("", 1, current) : [];
    if (current && !window.length) return miss();
    if (q.route === "workflows") {
      const a = window[0];
      if (!handle || !a || !q.place) return miss();
      // Source handles have their own lifecycle. A parent group's definitions do not belong to a repository.
      const currentSource = () =>
        !handle.child || this.index.sources(tenant, parseScope(a.owner).id, a.realm, snapshot.at)
          .some((source) => source.version === handle.child);
      if (!currentSource()) return miss();
      const proof = await this.proof(a, viewer, false, budget);
      if (budget.exhausted) return limited("directory_proof_limited");
      if (proof.visibility === "unknown") {
        return (await stillCurrent()) &&
          this.pages.resolve(tenant, person, gen, q.place) &&
          eligible("", 1, a.place)[0]?.revision === a.revision &&
          currentSource()
          ? unavailable()
          : miss();
      }
      if (proof.visibility !== true) return miss();
      const page = handle.child
        ? { rows: [], incomplete: false }
        : await this.env.BRAIN.getByName(a.owner).consoleWorkflows(
            await workflowViewer(this.env, viewer), undefined, p.key ?? "", q.limit + 1,
            { origin: a.origin, name: proof.name },
          );
      if (!(await stillCurrent()) || !this.pages.resolve(tenant, person, gen, q.place) ||
          eligible("", 1, a.place)[0]?.revision !== a.revision || !currentSource()) return miss();
      this.pages.touch(tenant, person, gen, q.place);
      const rows = page.rows.filter((row) => "scope" in row);
      const items = rows.slice(0, q.limit);
      snapshot.guards[a.place] = a.revision;
      const nextCursor = rows.length > q.limit
        ? this.pages.save(tenant, person, gen, q, {
            ...snapshot, position: { parent: a.place, key: items[items.length - 1].id, inside: true },
          })
        : undefined;
      return { status: 200, body: { items, ...(nextCursor && { nextCursor }), ...(page.incomplete && { incomplete: true }) } };
    }
    if (q.route === "messages") {
      const a = window[0], chat = viewerChatEntry(viewer);
      if (!handle || handle.child || !a || !chat || a.channel !== "feishu_group" || a.realm !== chat.realm) return miss();
      const history = this.index.groupHistory(), key = entryKey(chat);
      const since = history.since(a.place, key);
      if (snapshot.messages && snapshot.messages.since !== since) return miss();
      let liveProof: Promise<Proof> | undefined;
      const membership = () => liveProof ??= this.proof(a, viewer, false, budget);
      const sourceAccess = new GroupReportAccess(budget, async () =>
        (await membership()).visibility === true && history.since(a.place, key) === since,
      );
      const data = since
        ? await this.env.BRAIN.getByName(a.owner).groupConversation(viewer, a.realm, since, snapshot.messages, q.limit, sourceAccess)
        : { items: [], before: null, ceiling: 0 };
      const proof = await membership();
      if (budget.exhausted) return limited("directory_proof_limited");
      const currentPage = async () => (await stillCurrent()) && history.since(a.place, key) === since &&
        this.pages.resolve(tenant, person, gen, q.place!) && eligible("", 1, a.place)[0]?.revision === a.revision;
      if (proof.visibility !== true) {
        if (proof.visibility === "unknown") return (await currentPage()) ? unavailable() : miss();
        if (proof.visibility === false) {
          history.boundary(a.place, key, Date.now());
          this.pages.revoke(tenant, person, a.place);
        }
        return miss();
      }
      if (!(await currentPage())) return miss();
      this.pages.touch(tenant, person, gen, q.place!);
      const senders = data.items.flatMap(row => row.sender ? [row.sender] : []);
      const names = memberNames(proof.members ?? [], senders, tenant, a.realm);
      const admitted = history.start(a.place, key, Date.now());
      snapshot.guards[a.place] = a.revision;
      let nextCursor: string | undefined;
      if (data.before !== null) {
        snapshot.messages = { since: admitted, before: data.before, ceiling: data.ceiling };
        nextCursor = this.pages.save(tenant, person, gen, q, snapshot);
      }
      const items = data.items.map(({ message, timerId, sender }) => {
        if (message.author === "person") return { ...message, senderName: names.get(sender ?? "") ?? "群成员" };
        if (message.kind === "message" && timerId && this.index.sql.exec(
          "SELECT 1 FROM directory_bindings WHERE owner=? AND kind='timer' AND id=? AND place=?",
          a.owner, timerId, a.place,
        ).toArray().length) return { ...message, triggerLabel: "定时任务触发" };
        return message;
      });
      return { status: 200, body: { items, ...(nextCursor && {nextCursor}) } };
    }
    if (!handle) window.push(...eligible(p.parent, brains + 1 - window.length));
    const groupsAllowed = viewer.linked ? 1 : 2;
    let groups = 0,
      used = window.length,
      moreWindow = false;
    const segments: Segment[] = [];
    for (const a of window) {
      if (
        segments.length === brains ||
        (a.channel === "feishu_group" && groups === groupsAllowed) ||
        used >= keyLimit - 1
      ) {
        moreWindow = true;
        break;
      }
      if (a.channel === "feishu_group") groups++;
      const after = p.inside && a.place === p.parent ? p.key : null;
      const sources = () =>
        a.channel === "feishu_group"
          ? this.index.sources(tenant, parseScope(a.owner).id, a.realm, snapshot.at)
          : [];
      if (
        handle &&
        (a.revision !== handle.rev || (handle.child && !sources().some((s) => s.version === handle.child)))
      )
        return miss();
      const n = Math.min(q.limit + 1, keyLimit - used);
      if (q.route === "places") {
        const choices: Candidate[] = [
          { key: "0" },
          ...sources().map((source) => ({ key: "1" + source.version, source })),
        ].filter((x) => after === null || x.key > after);
        const candidates = choices.slice(0, n);
        segments.push({ a, candidates, more: choices.length > n });
        used += candidates.length;
      } else {
        const keys = handle?.child ? [] : this.pages.bindings(a, q.kind, after ?? "", snapshot.bindings, n);
        const pageKeys = keys.length === n ? keys.slice(0, -1) : keys;
        const rows = pageKeys.length
          ? await this.env.BRAIN.getByName(a.owner).directoryBindings(
              viewer,
              a.origin,
              pageKeys.map(({ kind, id }) => ({ kind, id })),
            )
          : [];
        const candidates = pageKeys.map(({ key, kind, id }) => ({
          key,
          binding: rows.find((v) => v.kind === kind && v.id === id),
        }));
        segments.push({ a, candidates, more: keys.length === n });
        used += keys.length;
      }
    }
    // All Brain projections are collected before the last live group checks. Only one verdict is used per audience.
    const proofs: Proof[] = [];
    for (const {a} of segments) proofs.push(await this.proof(a,viewer,admin,budget));
    if (budget.exhausted) return limited("directory_proof_limited");
    if (!(await stillCurrent())) return miss();
    const output: (Place | BindingSummary)[] = [];
    let scopedPlace: Place | undefined;
    let incomplete = false,
      next: Position | null = null;
    for (const [i, { a, candidates, more }] of segments.entries()) {
      const proof = proofs[i];
      const live = this.index.sql
        .exec<{
          revision: number;
        }>("SELECT revision FROM directory_places WHERE place=? AND active=1", a.place)
        .toArray()[0];
      if (live?.revision === a.revision && a.channel === "feishu_group" && proof.visibility !== "unknown" && !proof.unverified)
        this.index.clearRecentUnknown(tenant, person, gen, a.place);
      if (live?.revision === a.revision && proof.exclude)
        this.index.exclude(a.place,a.revision,proof.exclude);
      const allowed = live?.revision === a.revision && proof.visibility === true;
      if (live?.revision !== a.revision || proof.visibility === false) {
        this.pages.revoke(tenant, person, a.place);
        const chat = viewerChatEntry(viewer);
        if (trackGroupHistory && proof.visibility === false && chat?.realm === a.realm)
          this.index.groupHistory().boundary(a.place, entryKey(chat), Date.now());
      }
      if (!allowed && handle) {
        const currentSource =
          !handle.child ||
          (a.channel === "feishu_group" &&
            this.index
              .sources(tenant, parseScope(a.owner).id, a.realm, snapshot.at)
              .some((s) => s.version === handle.child));
        return live?.revision === a.revision &&
          proof.visibility === "unknown" &&
          Boolean(this.pages.resolve(tenant, person, gen, q.place!)) &&
          currentSource
          ? unavailable()
          : miss();
      }
      if (
        live?.revision === a.revision &&
        q.place === null &&
        q.kind === null &&
        proof.visibility === "unknown"
      )
        incomplete = true;
      if (allowed) {
        const chat = viewerChatEntry(viewer);
        if (trackGroupHistory && a.channel === "feishu_group" && chat?.realm === a.realm)
          this.index.groupHistory().start(a.place, entryKey(chat), Date.now());
        snapshot.guards[a.place] = a.revision;
        const sources =
          a.channel === "feishu_group"
            ? this.index.sources(tenant, parseScope(a.owner).id, a.realm, snapshot.at)
            : [];
        const source = handle?.child ? sources.find((s) => s.version === handle.child) : undefined;
        if (handle?.child && !source) return miss();
        const placeFor = (id: string, repo?: string): Place => ({
          id,
          channel: repo === undefined ? (a.channel as Place["channel"]) : "github",
          name: repo ?? proof.name,
        });
        if (q.place !== null) {
          this.pages.touch(tenant, person, gen, q.place);
          scopedPlace = placeFor(q.place, source?.repo);
          if (groupMessages && q.route === "bindings" && scopedPlace.channel === "feishu_group" && chat?.realm === a.realm)
            scopedPlace.groupMessages = true;
        }
        for (const c of candidates) {
          if (q.route === "bindings" && (!c.binding || c.binding.kind==="timer" && proof.timerVisible===false)) continue;
          if (c.source && !sources.some((s) => s.version === c.source!.version)) continue;
          if (output.length === q.limit) break;
          const place = placeFor(this.pages.issue(tenant, person, gen, a, c.source?.version), c.source?.repo);
          output.push(c.binding ? { ...c.binding, place } : place);
          next = { parent: a.place, key: c.key, inside: true };
        }
        if (output.length === q.limit && (more || candidates.at(-1)?.key !== next?.key)) break;
      }
      if (allowed && more) {
        next = { parent: a.place, key: candidates.at(-1)?.key ?? null, inside: true };
        break;
      }
      next = { parent: a.place, key: null, inside: false };
      if (output.length === q.limit && i < segments.length - 1) break;
      if (i === segments.length - 1 && !moreWindow) next = null;
    }
    if (!segments.length || (!output.length && !moreWindow && !segments.some((s) => s.more))) next = null;
    if (Object.keys(snapshot.guards).length > 4096) return miss();
    if (q.place === null && q.cursor === null) {
      this.pages.refresh(tenant, person, gen, q, output.length ? null : next);
      if (!output.length) next = null;
    }
    const cursor = next ? this.pages.save(tenant, person, gen, q, { ...snapshot, position: next }) : null;
    return ok(output, cursor, incomplete, q.route, scopedPlace);
  }
}
