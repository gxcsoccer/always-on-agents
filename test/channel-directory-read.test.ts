import { groupRequesterSubject } from "../src/channel-directory-read";
import { recordedReasonText } from "../src/run-reason-text";
import { projectWorks } from "../src/brain/directory-works";
import { consoleTimer } from "../src/brain/console-timer";
import {cancelTimer, confirmConsoleItem, delivered, noticeIdem, pendings, CONFIRM_FOR_MS} from "../src/brain/reminder-confirm";
import { oauthFixture } from "./person-link-fixture";
import { env, exports } from "cloudflare:workers";
import { createExecutionContext, runInDurableObject, waitOnExecutionContext } from "cloudflare:test";
import worker from "../src/index";
import type { Env } from "../src/env";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { privateSessionKey } from "../src/events";
import { PersonLinks } from "../src/person-links/store";
import { BrainStore } from "../src/brain/store";
import { Registry } from "../src/registry";
import { projectBindings } from "../src/brain/directory-bindings";
import { ChannelDirectoryIndex, entryKey, originKey, type DirectoryOrigin } from "../src/channel-directory-index";
import { DirectoryQuota, PageCallBudget, directoryBudgetClock } from "../src/channel-directory-budget";
import { personInChat, chatFactsFor } from "../src/connectors/feishu-api";
import { directoryFixtures } from "./fixtures/channel-directory";
import { APP, setupGithubWorld, someone } from "./github-world";
import { call, model, say } from "./helpers";
import type { Page, Place, BindingSummary, PlaceSearch, RecentPlaces, MessagesPage } from "../src/channel-directory-types";
import { GroupSenderNames, memberNames } from "../src/group-sender-names";
import { digest } from "../src/web/accounts";
import { TurnRuns } from "../src/brain/turn-runs";
import type { WorkflowItem } from "../src/workflow-types";
import type { WorkSummary, Badge } from "../src/channel-directory-types";

const tenant = "directory-read",
  app = "cli_directory",
  org = "org",
  realm = JSON.stringify([app, org]);
const member = { issuer: "feishu", realm, subject: "ou_one" },
  web = { issuer: "web", realm: tenant, subject: "web/one" };
const reg = env.REGISTRY.getByName("global");
async function exhaustViewerStarts(agent: string, seat: string) {
  await runInDurableObject(reg, (_i, state) => {
    const quota = new DirectoryQuota(state.storage.sql), now = directoryBudgetClock.now();
    state.storage.sql.exec("DELETE FROM directory_quota WHERE tenant=? AND seat=? AND kind='start'", agent, seat);
    for (let i = 0; i < 20; i++) expect(quota.start(agent, seat, now - 20_000 + i * 1000)).toBe(true);
  });
}
let bearer: string;
const token = "a".repeat(64);
function backend(entry = member, viewerRole = "member") {
  return { Authorization: "Bearer " + bearer, "X-Aoa-Viewer": JSON.stringify({ entry, viewerRole }) };
}
function get(route: string, headers: HeadersInit = backend(), webPath = false) {
  return exports.default.fetch(
    new Request("https://agent.test/v1/" + (webPath ? "web/" : "") + "agents/" + tenant + "/" + route, {
      headers,
    }),
  );
}
const group = (id: string) => tenant + ":chat:" + id;
async function seen(id: string, person = member, at = 10) {
  await reg.publishDirectory(
    group(id),
    [
      {
        kind: "presence",
        id: entryKey(person),
        rev: 1,
        origin: { channel: "feishu_group", realm },
        person,
        at,
      },
    ],
    0,
  );
}
async function dm(person = member) {
  const origin: DirectoryOrigin =
    person.issuer === "web" ? { channel: "web", entry: person } : { channel: "feishu_dm", entry: person };
  await reg.publishDirectory(
    tenant + ":user:" + person.subject,
    [{ kind: "presence", id: entryKey(person), rev: 1, origin, person, at: 10 }],
    0,
  );
}
type Reply = (url: URL) => Response | Promise<Response>;
const yes = (data: object) => Response.json({ code: 0, data });
function provider(memberList: Reply, log: string[] = [], other?: Reply, contact?: Reply) {
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    if (url.origin !== "https://open.feishu.cn") throw Error("Unexpected fixture host");
    log.push(url.pathname);
    if (url.pathname.endsWith("/members")) return memberList(url);
    if (url.pathname.includes("/contact/"))
      return contact ? contact(url) : yes({
        user: { open_id: member.subject, name: "测试成员", status: { is_activated: true }, tenant_key: org },
      });
    if (other) return other(url);
    if (url.pathname.includes("tenant_access_token"))
      return Response.json({ code: 0, tenant_access_token: "fresh", expire: 3600 });
    return url.pathname.endsWith("/is_in_chat")
      ? yes({ is_in_chat: true })
      : yes({ external: false, tenant_key: org, name: "试点群" });
  });
}
const members = (size: number) =>
  yes({
    items: Array.from({ length: Math.min(100, size) }, (_, i) => ({
      member_id: i === 0 ? member.subject : "ou_" + i,
    })),
    has_more: size > 100,
    page_token: size > 100 ? "next" : "",
  });
const realBudgetClock = { now: directoryBudgetClock.now, wait: directoryBudgetClock.wait };
let budgetClockOffset = 0;
beforeEach(async () => {
  // Keep every SQL quota check active while advancing the rolling-second wait virtually instead of sleeping 1s per burst.
  budgetClockOffset = 0;
  directoryBudgetClock.now = () => Date.now() + budgetClockOffset;
  directoryBudgetClock.wait = async (ms) => {
    budgetClockOffset += ms;
  };
  await runInDurableObject(reg, (_i, s) => {
    // Workers in this test file share one registry. Clear just this pilot's previous fixtures.
    const db = s.storage.sql;
    for (const table of [
      "console_timer_refs",
      "directory_people",
      "directory_handles",
      "directory_cursors",
      "directory_quota",
      "directory_places",
      "chat_repo_links",
      "github_installations",
      "person_links",
      "person_link_notices",
      "person_oauth_attempts",
      "person_oauth_relink",
      "web_members",
    ]) {
      if (db.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", table).toArray().length)
        db.exec("DELETE FROM " + table + " WHERE tenant IN (?,?)", tenant,"group-history");
    }
    db.exec("DELETE FROM directory_bindings WHERE owner LIKE ?", tenant + ":%");
  });
  bearer = (await reg.createTenant(tenant, "Directory")).api_key;
  await reg.setFeishuApp(tenant, { app_id: app, app_secret: "fixture", transport: "long_connection" });
  await reg.saveFeishuToken(app, "token", Date.now() + 3_600_000);
});
afterEach(() => {
  directoryBudgetClock.now = realBudgetClock.now;
  directoryBudgetClock.wait = realBudgetClock.wait;
  vi.unstubAllGlobals();
});

async function directoryWebSession(linked: boolean, agent = tenant) {
  const hash = await digest(token);
  await runInDurableObject(reg, (_i, s) => {
    s.storage.sql.exec(
      "INSERT OR REPLACE INTO web_accounts VALUES('sub',?,'pilot@example.test')",
      web.subject,
    );
    s.storage.sql.exec("INSERT INTO web_members(tenant,sub,role) VALUES(?,'sub','member')", agent);
    s.storage.sql.exec("INSERT OR REPLACE INTO web_sessions VALUES(?,'sub',?)", hash, Date.now() + 60_000);
    if (!linked) return;
    new PersonLinks(s.storage);
    s.storage.sql.exec(
      "INSERT INTO person_links(tenant,web,chat,generation,person_key,created) VALUES(?,?,?,1,'fixture-person',0)",
      agent,
      web.subject,
      JSON.stringify([app, org, member.subject]),
    );
  });
  return { Cookie: "__Host-aoa-session=" + token };
}


it("reads only addressed group events after the viewer's proven standing, including other members' questions", async () => {
  const agent = "group-history",
    application = "cli_history",
    room = "pilot-room";
  const person = { ...member, realm: JSON.stringify([application, org]) };
  const scope = agent + ":chat:" + room,
    brain = env.BRAIN.getByName(scope);
  const { api_key } = await reg.createTenant(agent, "Pilot");
  await reg.setFeishuApp(agent, {
    app_id: application,
    app_secret: "fixture",
    transport: "long_connection",
  });
  await reg.saveFeishuToken(application, "token", Date.now() + 60_000);
  const groupOrigin = {
    channel: directoryFixtures.severalGroups.places.items[1].channel,
    realm: person.realm,
  } as Extract<DirectoryOrigin, { realm: string }>;
  const asker = { ...person, subject: "another-member" };
  await reg.publishDirectory(
    scope,
    [person, asker, { ...person, subject: "ou_hidden" }].map((entry) => ({
      kind: "presence",
      id: entryKey(entry),
      rev: 1,
      origin: groupOrigin,
      person: entry,
      at: Date.now(),
    })),
    0,
  );
  const request = (path: string) =>
    exports.default.fetch(
      new Request("https://agent.test/v1/agents/" + agent + "/" + path, {
        headers: {
          Authorization: "Bearer " + api_key,
          "X-Aoa-Viewer": JSON.stringify({ entry: person, viewerRole: "member" }),
        },
      }),
    );
  const traffic: string[] = [];
  // Feishu's member list names each member and their organisation; its user lookup does not say the organisation.
  provider(() => yes({ items: [
    { member_id: member.subject, member_id_type: "open_id", name: "测试成员", tenant_key: org },
    { member_id: asker.subject, member_id_type: "open_id", name: "林青", tenant_key: org },
  ], has_more: false }), traffic, undefined, () => yes({user: {open_id: asker.subject, name: "林青"}}));
  const places = await request("places");
  expect(places.status).toBe(200);
  const [place] = (await places.json<Page<Place>>()).items;
  const path = "places/" + place.id + "/messages";
  const when = Date.now();
  await runInDurableObject(brain, (_i, state) => {
    const db = state.storage.sql;
    const dest = (id?: string) =>
      JSON.stringify({
        connector: person.issuer,
        address: { app_id: application, chat_id: room, ...(id && { message_id: id }) },
      });
    const insert = (
      id: string,
      text: string,
      written: number,
      mentioned: boolean,
      extra: Record<string, unknown> = {},
    ) => {
      db.exec(
        "INSERT INTO inbox(source,source_id,kind,session_key,principal,text,data,reply_to,status,received_at) VALUES(?,?,'message','chat',?,?,?,?,'done',?)",
        person.issuer,
        id,
        JSON.stringify({ kind: "human", explicit: true, id: mentioned || id === "followup" ? asker.subject : "ou_hidden" }),
        text,
        JSON.stringify({
          group: true,
          mentioned_agent: mentioned,
          written_at: written,
          chat_id: room,
          origin: { app_id: application, tenant_key: org },
          ...extra,
        }),
        dest(id),
        written,
      );
    };
    insert("old", "before joining", when - 60_000, true);
    insert("ask", "check the build", when, true);
    insert("side", "unrelated group message", when, false, { ambient: true });
    db.exec(
      "INSERT INTO sessions(id,session_key,target,created_at,updated_at) VALUES('session','chat',?,?,?)",
      dest(),
      when,
      when,
    );
    const subject = person.issuer + ":message:";
    const reply = db
      .exec<{ id: number }>(
        "INSERT INTO outbox(idem,run_id,target,text,status,next_at,created_at,sent_at,authored,receipt) VALUES('msg:answer','run',?,'build passed','sent',0,?,?,1,?) RETURNING id",
        dest("ask"),
        when,
        when + 1,
        JSON.stringify({ subject: subject + "answer" }),
      )
      .one().id;
    db.exec(
      "INSERT INTO said(outbox_id,run_id,session_id,text,sent_at,receipt_subject,restricted,target,in_reply_to) VALUES(?,'run','session','build passed',?,?,0,?,?)",
      reply,
      when + 1,
      subject + "answer",
      dest("ask"),
      subject + "ask",
    );
    insert("followup", "and the tests?", when + 2, false, {
      replied_directly: true,
      replies_to: subject + "answer",
    });
  });
  await runInDurableObject(reg, (_i, state) => {
    state.storage.sql.exec("DELETE FROM directory_quota WHERE tenant=? AND kind='call'", agent);
  });
  traffic.length = 0;
  const newest = await request(path + "?limit=2");
  expect(newest.status).toBe(200);
  const page = await newest.json<MessagesPage>();
  expect(page.items.map((row) => row.kind === "message" && row.text)).toEqual([
    "build passed",
    "and the tests?",
  ]);
  expect(page.items[1]).toHaveProperty("senderName", "林青");
  // Names come from the member list the membership check read: one read, no second one.
  expect(traffic.filter(path => path.endsWith("/members"))).toHaveLength(1);
  expect(JSON.stringify(page)).not.toContain(asker.subject);
  expect(page.items[1].replyTo).toBe(page.items[0].id);
  expect(page.nextCursor).toEqual(expect.any(String));
  const previous = await request(path + "?limit=2&cursor=" + page.nextCursor);
  expect(previous.status, await previous.clone().text()).toBe(200);
  const oldest = await previous.json<MessagesPage>();
  expect(oldest.items).toEqual([
    {
      kind: "message",
      author: "person",
      id: page.items[0].replyTo,
      at: when,
      text: "check the build",
      senderName: "林青",
    },
  ]);
  expect(oldest.nextCursor).toBeUndefined();
  expect(traffic.filter(path => path.includes("/contact/"))).toEqual([]);
  const revokedTraffic: string[] = [];
  provider(() => yes({ items: [], has_more: false }), revokedTraffic);
  const revoked = await request(path);
  expect(revokedTraffic.some(path => path.includes("/contact/"))).toBe(false);
  expect(revoked.status).toBe(404);
  expect(await revoked.json()).toEqual({ error: "unavailable" });
  await exhaustViewerStarts(agent, entryKey(person));
  const throttled = await request(path);
  expect(throttled.status).toBe(429);
  expect(throttled.headers.get("Retry-After")).toBe("10");
  expect(await throttled.json()).toEqual({ error: "directory_viewer_quota" });
});

it("caches only positive sender names for five minutes within the installation and organization", async () => {
  const names = new GroupSenderNames(), id = "ou_author";
  let answer = new Response(null, {status: 429});
  const contact = vi.fn(async () => answer.clone());
  vi.stubGlobal("fetch", contact);
  const read = (r = realm, spare = true) => names.forPage(env, tenant, r, [id, id], {tryOptionalRead: () => spare});
  expect((await read(realm, false)).size).toBe(0);
  expect(contact).not.toHaveBeenCalled();
  expect((await read()).size).toBe(0);
  answer = yes({user: {open_id: id, tenant_key: org, name: "成员 (" + id + ")"}});
  expect((await read()).size).toBe(0);
  answer = yes({user: {open_id: "ou_other", tenant_key: org, name: "Wrong"}});
  expect((await read()).size).toBe(0);
  answer = yes({user: {open_id: id, name: "缺少组织证明"}});
  expect((await read()).size).toBe(0);
  answer = yes({user: {open_id: id, tenant_key: org, name: "林青"}});
  const now = Date.now(), clock = vi.spyOn(Date, "now").mockReturnValue(now);
  try {
    expect((await read()).get(id)).toBe("林青");
    expect((await read(JSON.stringify([app, "other-org"]))).size).toBe(0);
    expect((await read(realm, false)).get(id)).toBe("林青");
    expect(contact).toHaveBeenCalledTimes(6);
    clock.mockReturnValue(now + 300_000);
    expect((await read(realm, false)).size).toBe(0);
  } finally { clock.mockRestore(); }
});

const pilotTenant = "group-history",
  pilotApp = "cli_history";
const pilotPerson = { ...member, realm: JSON.stringify([pilotApp, org]) };
const webSeat = { ...web, realm: pilotTenant };
async function pilotRequest() {
  const { api_key } = await reg.createTenant(pilotTenant, "Pilot");
  await reg.setFeishuApp(pilotTenant, {
    app_id: pilotApp,
    app_secret: "fixture",
    transport: "long_connection",
  });
  await reg.saveFeishuToken(pilotApp, "token", Date.now() + 60_000);
  return (path: string, entry = pilotPerson) =>
    exports.default.fetch(
      new Request("https://agent.test/v1/agents/" + pilotTenant + "/" + path, {
        headers: {
          Authorization: "Bearer " + api_key,
          "X-Aoa-Viewer": JSON.stringify({ entry, viewerRole: "member" }),
        },
      }),
    );
}


it.each(["workflows?place=", "works?view=all&place="])(
  "%s returns an empty admitted group and the same neutral miss for foreign, invented and revoked handles",
  async (route) => {
    const request = await pilotRequest(), room = "filter-proof";
    await reg.directoryMembership(pilotTenant + ":chat:" + room, pilotPerson.realm, "joined", [pilotPerson.subject], Date.now());
    const calls: string[] = [];
    provider(() => members(1), calls);
    const [place] = (await (await request("places")).json<Page<Place>>()).items;
    const allowed = await request(route + place.id);
    expect(allowed.status).toBe(200);
    expect(await allowed.json()).toEqual({ items: [] });

    const cookie = await directoryWebSession(false, pilotTenant);
    const webRead = (id: string) => exports.default.fetch(new Request(
      "https://agent.test/v1/web/agents/" + pilotTenant + "/" + route + id, { headers: cookie },
    ));
    async function reply(res: Response) {
      return { status: res.status, headers: [...res.headers], body: await res.text() };
    }
    calls.length = 0;
    const hidden = await reply(await webRead(place.id));
    const invented = await reply(await webRead(crypto.randomUUID()));
    expect(hidden).toEqual(invented);
    expect(hidden.status).toBe(404);
    expect(hidden.body).toBe(JSON.stringify({ error: "unavailable" }));
    expect(calls).toEqual([]);
    provider(() => members(0));
    expect(await reply(await request(route + place.id))).toEqual(hidden);
  },
);

it("names group senders only from the page's member list, within the organization", () => {
  const members = [
    { id: "ou_outside", open: true, name: "外部成员", org: "other-org" },
    { id: "ou_odd", open: false, name: "Odd", org },
    { id: "ou_asker", open: true, name: " 林青 ", org },
    { id: "ou_unasked", open: true, name: "没说话", org },
    { id: "ou_handle", open: true, name: "ou_handle", org },
  ];
  const found = memberNames(members, ["ou_outside", "ou_odd", "ou_asker", "ou_handle", "ou_left"], tenant, realm);
  expect([...found]).toEqual([["ou_asker", "林青"]]);
  // Nothing is kept between pages: a member gone from the list is unnamed on the next one.
  expect(memberNames([], ["ou_asker"], tenant, realm).size).toBe(0);
});

it("opens a linked web member's scoped workflow list and rejects the same handle after unlinking", async () => {
  await seen("oc_linked_filter");
  provider(() => members(1));
  const cookie = await directoryWebSession(true);
  const places = await get("places", cookie, true);
  const group = (await places.json<Page<Place>>()).items.find((p) => p.channel === "feishu_group")!;
  const path = "workflows?place=" + group.id;
  const allowed = await get(path, cookie, true);
  expect(allowed.status).toBe(200);
  expect(await allowed.json()).toEqual({ items: [] });
  await runInDurableObject(reg, (_i, state) =>
    void state.storage.sql.exec("DELETE FROM person_links WHERE tenant=? AND web=?", tenant, web.subject));
  const revoked = await get(path, cookie, true);
  expect(revoked.status).toBe(404);
  expect(await revoked.json()).toEqual({ error: "unavailable" });
});

it("filters native workflow rows and cursors to the member's verified place and origin", async () => {
  const request = await pilotRequest(), room = "filter-workflows", other = "filter-other";
  for (const id of [room, other]) {
    const owner = pilotTenant + ":chat:" + id;
    await reg.directoryMembership(owner, pilotPerson.realm, "joined", [pilotPerson.subject], Date.now());
    await runInDurableObject(env.BRAIN.getByName(owner), (_brain, state) => {
      for (const key of id === room ? ["a", "b", "c"] : ["d"]) {
        const entry = key === "b" ? { ...pilotPerson, realm: JSON.stringify([pilotApp, "different-org"]) } : pilotPerson;
        const spec = {
          setter: { tenant: pilotTenant, entry, place: JSON.stringify([owner, "chat"]) },
          revision: { playbook: "review", limits: { dailyTokens: 25, hops: 2, windowMs: 1000 } },
          grants: [{ kind: "anonymous", basisRevision: "[]", resource: "public" }],
        };
        state.storage.sql.exec("INSERT INTO team_workflows VALUES(?,'definition',?,?)", pilotTenant, key.repeat(64),
          JSON.stringify({ active: { state: "active", generation: 1, spec } }));
      }
    });
  }
  await reg.saveFeishuToken(pilotApp, "token", Date.now() + 3_600_000);
  provider(() => members(1), [], (url) => url.pathname.endsWith("/is_in_chat")
    ? yes({ is_in_chat: true }) : yes({ external: false, tenant_key: org, name: url.pathname.split("/").pop() }));
  const directory = await request("places");
  expect(directory.status, await directory.clone().text()).toBe(200);
  const places = (await directory.json<Page<Place>>()).items;
  const place = places.find((p) => p.name === room)!, otherPlace = places.find((p) => p.name === other)!;
  const path = "workflows?limit=1&place=" + place.id;
  const first = await request(path);
  expect(first.status).toBe(200);
  const page = await first.json<Page<WorkflowItem>>();
  expect(page.items).toHaveLength(1);
  expect(page.items[0]).toMatchObject({ id: "a".repeat(64), status: "active", scope: { id: room, name: room },
    usageToday: { tokens: 0 }, trigger: { kind: "unknown" } });
  expect(page.nextCursor).toEqual(expect.any(String));
  const cursor = "&cursor=" + page.nextCursor;
  expect((await request("workflows?limit=1&place=" + otherPlace.id + cursor)).status).toBe(404);
  const second = await (await request(path + cursor)).json<Page<WorkflowItem>>();
  expect(second.items.map((row) => row.id)).toEqual(["c".repeat(64)]);
  expect(second.nextCursor).toBeUndefined();
}, 15000);

it.each(["visibility", "pagination", "budget", "report reply", "mention and report reply"])("serves delivered bound reports with current source proof: %s", async (scenario) => {
  const request = await pilotRequest(),
    roomId = "reports-" + scenario,
    scope = pilotTenant + ":chat:" + roomId;
  const brain = env.BRAIN.getByName(scope);
  await reg.publishDirectory(
    scope,
    [
      {
        kind: "presence",
        person: pilotPerson,
        id: entryKey(pilotPerson),
        rev: 1,
        at: Date.now(),
        origin: { channel: "feishu_group", realm: pilotPerson.realm },
      },
    ],
    0,
  );
  provider(() => members(1));
  const places = (await (await request("places")).json<Page<Place>>()).items;
  const [place] = places;
  const when = Date.now(),
    address = { app_id: pilotApp, chat_id: roomId },
    dest = JSON.stringify({ connector: pilotPerson.issuer, address });
  await runInDurableObject(brain, (_i, s) => {
    const db = s.storage.sql;
    db.exec(
      "INSERT INTO sessions(id,session_key,target,created_at,updated_at) VALUES('home','chat',?,?,?)",
      dest,
      when,
      when,
    );
    db.exec(
      "INSERT OR IGNORE INTO directory_destinations VALUES(?,?,?)",
      pilotApp,
      roomId,
      pilotPerson.realm,
    );
    db.exec(
      "INSERT INTO timers(id,session_key,note,due_at,status,created_at) VALUES('clock','chat','tick',?,'done',?)",
      when,
      when,
    );
    db.exec("INSERT INTO timer_where VALUES('clock',?,0)", dest);
    db.exec(
      "INSERT INTO inbox(source,source_id,kind,session_key,principal,run_id,status,received_at) VALUES('timer','tick','timer','chat',?,'firing','done',?)",
      JSON.stringify({ kind: "timer", id: "clock" }),
      when,
    );
    db.exec(
      "CREATE TABLE IF NOT EXISTS workflow_output(key TEXT PRIMARY KEY,job TEXT,generation INTEGER)",
    );
    db.exec(
      "CREATE TABLE IF NOT EXISTS workflow_jobs(id TEXT PRIMARY KEY,generation INTEGER,source TEXT,config TEXT,started INTEGER,cursor INTEGER DEFAULT 0,poll INTEGER,tick INTEGER,drain INTEGER)",
    );
    for (const [key, body] of [
      ["tick", "timer report"],
      ["flow", "event report"],
      ["private", "restricted words"],
      ["loose", "unrelated"],
    ]) {
      const subject = pilotPerson.issuer + ":message:" + key,
        run = key === "tick" ? "firing" : null;
      const id = db
        .exec<{ id: number }>(
          "INSERT INTO outbox(idem,run_id,target,text,status,next_at,created_at,sent_at,authored,receipt) VALUES(?,?,?,?,'sent',0,?,?,1,?) RETURNING id",
          key,
          run,
          dest,
          body,
          when,
          when,
          JSON.stringify({ subject }),
        )
        .one().id;
      if (key === "tick")
        db.exec(
          "INSERT INTO said(outbox_id,run_id,session_id,text,sent_at,receipt_subject,restricted,target) VALUES(?,'firing','home',?,?,?,0,?)",
          id,
          body,
          when,
          subject,
          dest,
        );
      if (key !== "flow" && key !== "private") continue;
      const actor = {
        tenant: pilotTenant,
        entry: pilotPerson,
        place: JSON.stringify([scope, "chat"]),
      };
      const source = {
        actor,
        origin: { app_id: pilotApp, tenant_key: org },
        scope: { tenant: pilotTenant, kind: "chat", id: roomId },
        target: dest,
        session: "chat",
      };
      const spec = {
        setter: actor,
        grants: [
          {
            kind: key === "flow" ? "anonymous" : "personalOAuth",
            connector: "github",
            entry: actor.entry,
            resource: "42",
            place: actor.place,
          },
        ],
      };
      db.exec(
        "INSERT INTO team_workflows VALUES(?,'definition',?,?)",
        pilotTenant,
        key,
        JSON.stringify({ active: { generation: 1, state: "active", spec } }),
      );
      db.exec(
        "INSERT INTO workflow_jobs(id,generation,source,config,started) VALUES(?,1,?,'{}',?)",
        key,
        JSON.stringify(source),
        when,
      );
      db.exec("INSERT INTO workflow_output VALUES(?,?,1)", key, key);
    }
  });
  const batch = await brain.directoryPrepare();
  await reg.publishDirectory(scope, batch!.changes, batch!.lag);
  await runInDurableObject(brain, (_i, state) => {
    state.storage.sql.exec("CREATE TABLE IF NOT EXISTS workflow_chat_names(id TEXT PRIMARY KEY,place TEXT NOT NULL,name TEXT NOT NULL, UNIQUE(place,name COLLATE NOCASE))");
    state.storage.sql.exec("INSERT INTO workflow_chat_names VALUES('flow',?,'CI 失败通报')", JSON.stringify([scope, "chat"]));
  });
  const chatTransport = globalThis.fetch;
  let publicSource = true,
    lookups = 0;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const u = new URL(input instanceof Request ? input.url : String(input));
    if (u.pathname !== "/repositories/42") return chatTransport(input, init);
    lookups++;
    return Response.json({ id: 42, private: !publicSource });
  });
  const read = async () => {
    const res = await request("places/" + place.id + "/messages");
    expect(res.status, await res.clone().text()).toBe(200);
    return (await res.json<MessagesPage>()).items;
  };
  if (scenario === "report reply" || scenario === "mention and report reply") {
    // This one report needs more distinct source reads than a whole page permits.
    const mentioned = scenario === "mention and report reply";
    await runInDurableObject(brain, (_i, state) => {
      const sql = state.storage.sql;
      const { value } = sql.exec<{value: string}>("SELECT value FROM team_workflows WHERE id='flow'").one();
      const definition = JSON.parse(value);
      const grant = definition.active.spec.grants[0];
      definition.active.spec.grants = Array.from({length: 9}, (_, n) => ({ ...grant, resource: String(200 + n) }));
      sql.exec("UPDATE team_workflows SET value=? WHERE id='flow'", JSON.stringify(definition));
      const data = { group: true, mentioned_agent: mentioned, written_at: when + 1,
        chat_id: roomId, origin: { app_id: pilotApp, tenant_key: org },
        replied_directly: true, replies_to: "feishu:message:flow" };
      sql.exec("INSERT INTO inbox(source,source_id,kind,session_key,principal,text,data,reply_to,status,received_at) VALUES(?,'followup','message','chat',?,'My question',?,?,'done',?)",
        pilotPerson.issuer, JSON.stringify({ kind: "human", explicit: true, id: pilotPerson.subject }),
        JSON.stringify(data), dest, when + 1);
    });
    const messages = await read();
    expect(messages.map(row => row.kind === "message" && row.text)).toEqual(
      mentioned ? ["timer report", "My question"] : ["timer report"],
    );
    if (mentioned) expect(messages[1]).not.toHaveProperty("replyTo");
    return;
  }
  if (scenario === "pagination" || scenario === "budget") {
    await runInDurableObject(brain, (_i, state) => {
      const sql = state.storage.sql;
      for (let n = 0; n < 6; n++) {
        const key = "report-" + n;
        sql.exec("INSERT INTO team_workflows SELECT tenant,kind,?,json_set(value,'$.active.spec.grants[0].resource',?) FROM team_workflows WHERE id='flow'", key, String(100+n));
        sql.exec("INSERT INTO workflow_jobs(id,generation,source,config,started) SELECT ?,generation,source,config,started FROM workflow_jobs WHERE id='flow'", key);
        sql.exec("INSERT INTO workflow_output VALUES(?,?,1)", key, key);
        sql.exec("INSERT INTO outbox(idem,target,text,status,next_at,created_at,sent_at,authored,receipt) VALUES(?,?,?,'sent',0,?,?,1,?)",
          key,dest,key,when+n+1,when+n+1,JSON.stringify({subject:"feishu:message:"+key}));
      }
    });
    const checked: number[] = [];
    vi.stubGlobal("fetch", async (input:RequestInfo|URL, init?:RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.host !== "api.github.com") return chatTransport(input, init);
      const id = Number(url.pathname.split("/").at(-1));
      checked.push(id);
      return Response.json({id, private:false});
    });
    if (scenario === "budget") {
      const path = "places/" + place.id + "/messages?limit=20";
      const response = await request(path);
      expect(response.status).toBe(200);
      const page = await response.json<MessagesPage>();
      expect(checked.length).toBeGreaterThan(0);
      expect(checked.length).toBeLessThan(6);
      expect(page.items.map(row => row.kind === "message" && row.text))
        .toEqual([...checked].reverse().map(id => "report-" + (id - 100)));
      expect(page.nextCursor).toEqual(expect.any(String));
      const next = await request(path + "&cursor=" + page.nextCursor);
      expect(next.status).toBe(200);
      const earlier = await next.json<MessagesPage>();
      expect(earlier.items.length).toBeGreaterThan(0);
      expect(earlier.items.every(row => !page.items.some(first => first.id === row.id))).toBe(true);
      // An expired or unknown cursor answers exactly like a lost group; the console retries without it.
      const stale = await request(path + "&cursor=expired-" + page.nextCursor);
      expect(stale.status).toBe(404);
      expect(await stale.json()).toEqual({ error: "unavailable" });
      return;
    }
    let cursor: string | undefined;
    const delivered: string[] = [];
    do {
      const response = await request("places/"+place.id+"/messages?limit=2"+(cursor ? "&cursor="+cursor : ""));
      expect(response.status).toBe(200);
      const page = await response.json<MessagesPage>();
      delivered.push(...page.items.flatMap(row => row.kind === "message" && row.text ? [row.text] : []));
      cursor = page.nextCursor;
      expect(delivered.length).toBeLessThanOrEqual(8);
    } while (cursor);
    expect(delivered.sort()).toEqual(["event report", ...Array.from({length:6}, (_,n) => "report-"+n), "timer report"]);
    expect(new Set(checked).size).toBe(7);
    return;
  }
  const roots = await read();
  expect(roots.map((r) => r.kind === "message" && r.text).sort()).toEqual([
    "event report",
    "timer report",
  ]);
  expect(roots.every((r) => r.author === "agent" && !r.replyTo)).toBe(true);
  expect(roots).toContainEqual(expect.objectContaining({text: "timer report", triggerLabel: "定时任务触发"}));
  expect(roots).toContainEqual(expect.objectContaining({text: "event report", triggerLabel: "工作流「CI 失败通报」触发"}));
  expect(JSON.stringify(roots)).not.toContain("tick");
  await runInDurableObject(reg, (_i, state) =>
    void state.storage.sql.exec("UPDATE directory_bindings SET place=NULL WHERE owner=? AND kind='timer' AND id='clock'", scope));
  await runInDurableObject(brain, (_i, state) =>
    void state.storage.sql.exec("DELETE FROM workflow_chat_names WHERE id='flow'"));
  const unnamed = await read();
  expect(unnamed.find(r => r.kind === "message" && r.text === "timer report")).not.toHaveProperty("triggerLabel");
  expect(unnamed).toContainEqual(expect.objectContaining({text: "event report", triggerLabel: "工作流触发"}));
  publicSource = false;
  expect((await read()).map((r) => r.kind === "message" && r.text)).toEqual(["timer report"]);
  expect(lookups).toBe(3);
  provider(() => members(101));
  const oversized = await request("places/" + place.id + "/messages");
  expect(oversized.status).toBe(404);
  expect(await oversized.json()).toEqual({ error: "unavailable" });
}, 20000);

it.runIf(env.RUN_OUTCOMES === "record")(
  "serves a checked technical target and preserves the web work path",
  async () => {
    const request = await pilotRequest(),
      scope = pilotTenant + ":user:" + webSeat.subject,
      brain = env.BRAIN.getByName(scope);
    await runInDurableObject(reg, (_i, s) => {
      s.storage.sql.exec(
        "INSERT OR REPLACE INTO web_accounts VALUES('pilot',?,'pilot')",
        webSeat.subject,
      );
      s.storage.sql.exec(
        "INSERT INTO web_members(tenant,sub,role) VALUES(?,'pilot','member')",
        pilotTenant,
      );
    });
    const id = await runInDurableObject(brain, (_i, s) => {
      const turns = new TurnRuns(s.storage.sql),
        now = Date.now();
      const id = turns.admit(
        "test",
        crypto.randomUUID(),
        { kind: "chat", entry: webSeat },
        now,
        "deciding",
      );
      turns.start(id, "accepted", "inbound", "receive", now);
      turns.end(id, "accepted", now);
      // One model call, with what went into it and what came out.
      turns.link("run", "run-1", id);
      turns.begin("run-1", "model:run-1:0:1", { name: "chat test-model", operation: "chat", kind: "client", started: now, attributes: { "gen_ai.request.model": "test-model" } });
      turns.keep("run-1", "model:run-1:0:1", "input", { input: [{ role: "user", content: "the asker's words" }] });
      turns.keep("run-1", "model:run-1:0:1", "output", [{ type: "function_call", name: "send_message" }]);
      turns.close("run-1", "model:run-1:0:1", now + 5, { attributes: { "gen_ai.usage.input_tokens": 10, "gen_ai.usage.output_tokens": 5, "aoa.disposition": "done", "aoa.next": JSON.stringify(["send_message"]) } });
      turns.clear("run-1");
      return id;
    });
    const path = "runs/" + id + "?scope=" + encodeURIComponent(scope);
    const summary = await request(path, webSeat);
    expect(summary.status, await summary.clone().text()).toBe(200);
    const panel = await summary.clone().json<{ technical_detail: { ref: string }; steps: { title: string; summary: string | null }[] }>();
    // The summary view names what the model chose, and carries none of the content.
    expect(panel.steps.find((step) => step.title === "思考")).toMatchObject({ summary: "接着：发出回复" });
    expect(await summary.text()).not.toContain("the asker's words");
    const ref = panel.technical_detail.ref.split("/agents/" + pilotTenant + "/")[1];
    const detail = await request(ref, webSeat);
    expect(detail.status).toBe(200);
    const technical = await detail.json<{ steps: { title: string; span_id: string; detail?: Record<string, unknown> }[] }>();
    expect(technical).toMatchObject({
      turn_id: id,
      steps: [
        expect.objectContaining({ stage: "inbound" }),
        expect.objectContaining({ title: "思考", detail: {
          model: "test-model", input_tokens: 10, output_tokens: 5,
          input: { chars: expect.any(Number), truncated: false }, output: { chars: expect.any(Number), truncated: false },
        } }),
      ],
    });
    // The step list carries sizes only; each part is read on its own, a piece at a time.
    expect(JSON.stringify(technical)).not.toContain("the asker's words");
    const thought = technical.steps.find((step) => step.title === "思考")!;
    const piece = (part: string, who = webSeat, offset = 0) => request(ref + "&" + new URLSearchParams({ span: thought.span_id, part, offset: String(offset) }), who);
    const input = await (await piece("input")).json<{ text: string; offset: number; next: number | null; total: number }>();
    expect(input).toMatchObject({ offset: 0, next: null, total: (thought.detail!.input as { chars: number }).chars });
    expect(input.text).toContain("the asker's words");
    expect((await (await piece("output")).json<{ text: string }>()).text).toContain("send_message");
    expect((await piece("input", webSeat, 1e9)).status).toBe(200);
    expect((await piece("sideways")).status).toBe(404);
    expect((await piece("input", pilotPerson)).status).toBe(404);
    expect((await request(ref, pilotPerson)).status).toBe(404);
    // Once the answer is kept to one person, what the turn's steps kept is no longer shown from here: the reason is.
    await runInDurableObject(brain, (_i, s) => s.storage.sql.exec("INSERT INTO outbox(idem,run_id,target,text,private,next_at,created_at) VALUES('msg:kept',?,'{}','',1,0,0)", "run-1"));
    expect(await (await piece("input")).json()).toEqual({ withheld: "private" });
    const after = await (await request(ref, webSeat)).json<{ steps: { title: string; detail?: Record<string, unknown> }[] }>();
    expect(after.steps.find((step) => step.title === "思考")!.detail).toEqual({ model: "test-model", input_tokens: 10, output_tokens: 5, withheld: "private" });
    await runInDurableObject(brain, (_i, s) => s.storage.sql.exec("DELETE FROM outbox WHERE idem='msg:kept'"));
    // What the step's input rests on is noted with it: the message its run took up (by the revision it came with), the
    // one that replied to (by the revision its words were had at), one further up the chain, and its conversation.
    // Another conversation's message is not among them, however much is heard there.
    await runInDurableObject(brain, (_i, s) => {
      const db = s.storage.sql;
      db.exec("INSERT INTO runs(id,session_id,status,started_at) VALUES('run-1','s1','done',0),('run-0','s0','done',0)");
      db.exec("INSERT INTO items(session_id,seq,run_id,is_user,item,outside) VALUES('s1',1,'run-1',1,'{}',0)");
      db.exec("INSERT INTO inbox(source,source_id,kind,session_key,principal,received_at,run_id,data) VALUES('feishu','m1','message','k1','{}',0,'run-1',?)",
        JSON.stringify({ subject: "feishu:m1", revision: 1, holder: "h1", replies_to: "feishu:message:p", quoted_mark: { subject: "feishu:message:p", revision: 3, holder: "hp" }, chain: [{ subject: "feishu:message:g", hidden: true }, { cut: true }] }));
      // 150 ordinary messages in another conversation, each with its revision on record.
      for (let n = 0; n < 150; n++) {
        db.exec("INSERT INTO inbox(source,source_id,kind,session_key,principal,received_at,run_id,data) VALUES('feishu',?,'message','k0','{}',0,'run-0',?)", "o" + n, JSON.stringify({ subject: "feishu:o" + n, revision: 1, holder: "h" }));
        db.exec("INSERT INTO revisions(subject,revision,deleted,holder) VALUES(?,1,0,'h')", "feishu:o" + n);
      }
      new TurnRuns(db).heard("run-1", { runs: ["run-1"], inbox: [] }, false);
      expect(db.exec("SELECT kind,key,revision,holder FROM span_content_sources WHERE run_id='run-1' ORDER BY kind,key").toArray()).toEqual([
        { kind: "mark", key: "feishu:m1", revision: 1, holder: "h1" },
        { kind: "mark", key: "feishu:message:g", revision: 0, holder: "as-heard" },
        { kind: "mark", key: "feishu:message:p", revision: 3, holder: "hp" },
        { kind: "place", key: "k1", revision: 0, holder: "" },
      ]);
    });
    expect((await piece("input")).status).toBe(200);
    expect((await request(ref, webSeat)).status).toBe(200);
    // Another conversation's message taken back, or one heard in its background: nothing to do with this step.
    await runInDurableObject(brain, (_i, s) => {
      s.storage.sql.exec("UPDATE revisions SET deleted=1 WHERE subject='feishu:o7'");
      s.storage.sql.exec("INSERT INTO side_chat(source,source_id,session_key,person,text,received_at,recalled,gen) VALUES('feishu','b0','k0','x',NULL,0,1,1)");
    });
    expect((await piece("input")).status).toBe(200);
    // Each thing the step rests on, changed or taken back since, and its content is no longer shown.
    for (const change of [
      "INSERT INTO revisions(subject,revision,deleted,holder) VALUES('feishu:m1',2,0,'h2')",
      "INSERT INTO revisions(subject,revision,deleted,holder) VALUES('feishu:message:p',0,1,'')",
      "INSERT INTO revisions(subject,revision,deleted,holder) VALUES('feishu:message:g',1,0,'hg')",
      "INSERT INTO side_chat(source,source_id,session_key,person,text,received_at,recalled,gen) VALUES('feishu','b1','k1','x',NULL,0,1,1)",
    ]) {
      await runInDurableObject(brain, (_i, s) => s.storage.sql.exec(change));
      expect(await (await piece("input")).json()).toEqual({ withheld: "recalled" });
      const listed = await (await request(ref, webSeat)).json<{ steps: { title: string; detail?: Record<string, unknown> }[] }>();
      expect(listed.steps.find((step) => step.title === "思考")!.detail).toMatchObject({ withheld: "recalled" });
      await runInDurableObject(brain, (_i, s) => {
        s.storage.sql.exec("DELETE FROM revisions WHERE subject NOT LIKE 'feishu:o%'");
        s.storage.sql.exec("DELETE FROM side_chat WHERE source_id='b1'");
      });
      expect((await piece("input")).status).toBe(200);
    }
    // A run that read this place's history rests on all that was heard here.
    await runInDurableObject(brain, (_i, s) => new TurnRuns(s.storage.sql).heard("run-1", { runs: ["run-1"], inbox: [] }, true));
    expect(await (await piece("input")).json()).toEqual({ withheld: "recalled" });
    await runInDurableObject(brain, (_i, s) => {
      s.storage.sql.exec("DELETE FROM span_content_sources WHERE kind='history'");
      s.storage.sql.exec("UPDATE revisions SET deleted=0");
      s.storage.sql.exec("DELETE FROM side_chat");
      s.storage.sql.exec("DELETE FROM inbox WHERE run_id='run-0'");
      s.storage.sql.exec("DELETE FROM revisions");
    });
    expect((await piece("input")).status).toBe(200);
    await runInDurableObject(brain, (_i, s) => {
      const db = s.storage.sql,
        sess = privateSessionKey("web", {}),
        now = Date.now(),
        task = crypto.randomUUID();
      db.exec(
        "INSERT INTO tasks(id,op_id,worker,title,brief,session_key,requested_by,status,created_at,updated_at) VALUES(?,?,'sandbox','work','',?,?,'running',?,?)",
        task,
        task,
        sess,
        webSeat.subject,
        now,
        now,
      );
      db.exec(
        "INSERT INTO task_where VALUES(?,?)",
        task,
        JSON.stringify({ connector: "web", address: { session: sess } }),
      );
      new TurnRuns(db).link("task", task, id);
    });
    expect(await (await request(path, webSeat)).json()).not.toHaveProperty("technical_detail");
    expect((await request(ref, webSeat)).status).toBe(404);
  },
);

it("keeps the requester in the group organisation and maps only known reasons", () => {
  const audience = {channel: "feishu_group" as const, realm: member.realm};
  expect(groupRequesterSubject(audience, member)).toBe(member.subject);
  expect(groupRequesterSubject(audience, { ...member, realm: JSON.stringify([app, "another-org"]) })).toBeNull();
  expect(recordedReasonText("paused", "unmapped fixture")).toBeNull();
  expect(recordedReasonText("paused", "channel_accepted")).toBeNull();
});

it("withholds the reason with the run link on a group timer whose input has no person", async () => {
  const chat = "timer-without-attribution";
  const brain = env.BRAIN.getByName(group(chat));
  await runInDurableObject(brain, (_i, state) => {
    const store = new BrainStore(state, "record");
    const target = JSON.stringify({ connector: "feishu", address: {app_id: app, chat_id: chat} });
    store.sql.exec("INSERT OR IGNORE INTO directory_destinations VALUES(?,?,?)", app, chat, realm);
    store.sql.exec("INSERT INTO timers(id,session_key,note,due_at,status,created_at) VALUES('clock','chat','tick',1,'done',1)");
    store.sql.exec("INSERT INTO timer_where VALUES('clock',?,0)", target);
    const input = store.rows<{id: number}>("INSERT INTO inbox(source,source_id,kind,session_key,principal,status,received_at) VALUES('timer','tick','timer','chat',?,'done',1) RETURNING id", JSON.stringify({kind: "timer", id: "clock"}))[0].id;
    const turn = store.turns!.admit("inbound", String(input), {kind: "timer", entry: null}, 1);
    store.sql.exec("UPDATE turn_runs SET input_ref=? WHERE id=?", input, turn);
    const rows = projectWorks(store, {tenant, role: "member", entry: member}, originKey({channel: "feishu_group", realm}), [{kind: "turn", id: turn}], 0);
    expect(rows.map(row => row.work)).toMatchObject([{source: "timer", run: null, reason: null}]);
  });
});

it("reads two authorized places, pages by logical work and counts only decisions still addressed to me", async () => {
  const request = await pilotRequest(),
    room = "work-room",
    groupScope = pilotTenant + ":chat:" + room,
    dmScope = pilotTenant + ":user:" + pilotPerson.subject;
  const groupOwner = env.BRAIN.getByName(groupScope),
    dmOwner = env.BRAIN.getByName(dmScope),
    other = { ...pilotPerson, subject: "other-member" };
  const direct = privateSessionKey(pilotPerson.issuer, { app_id: pilotApp, tenant_key: org });
  async function publish(owner: string) {
    const brain = env.BRAIN.getByName(owner),
      batch = await brain.directoryPrepare();
    if (batch) {
      await reg.publishDirectory(owner, batch.changes, batch.lag);
      await brain.directoryAck(batch.changes);
    }
  }
  await reg.publishDirectory(
    groupScope,
    [pilotPerson, other].map((person) => ({
      kind: "presence" as const,
      id: entryKey(person),
      person,
      rev: 1,
      at: Date.now(),
      origin: { channel: "feishu_group" as const, realm: person.realm },
    })),
    0,
  );
  const contacts: string[] = [];
  provider(() => members(2), [], undefined, (url) => {
    const id = url.pathname.split("/").pop()!;
    contacts.push(id);
    return yes({ user: { open_id: id, tenant_key: org, name: "林青" } });
  });
  const [groupPlace] = (await (await request("places")).json<Page<Place>>()).items;
  const now = Date.now();
  for (const [owner, group] of [
    [groupOwner, true],
    [dmOwner, false],
  ] as const)
    await runInDurableObject(owner, (_i, state) => {
      const db = state.storage.sql,
        session = group ? "chat" : direct,
        chatId = group ? room : "dm-fixture";
      const target = JSON.stringify({
        connector: pilotPerson.issuer,
        address: { chat_id: chatId, app_id: pilotApp },
      });
      for (const i of group ? [1, 2, 3, 4, 5] : [6]) {
        const task = "work-" + i,
          ask = "ask:" + task + ":1",
          subject = i === 2 ? other.subject : pilotPerson.subject;
        const principal = { kind: "human", id: subject, explicit: true },
          data = {
            group,
            direct: !group,
            mentioned_agent: group,
            origin: { app_id: pilotApp, tenant_key: org },
            written_at: now,
            chat_id: chatId,
          };
        const inbound = db
          .exec<{ id: number }>(
            "INSERT INTO inbox(source,source_id,kind,session_key,principal,text,data,reply_to,status,run_id,received_at) VALUES(?,?,'message',?,?,'work request',?,?,'done',?,?) RETURNING id",
            pilotPerson.issuer,
            task,
            session,
            JSON.stringify(principal),
            JSON.stringify(data),
            target,
            task,
            now,
          )
          .one().id;
        db.exec(
          "INSERT INTO tasks(id,op_id,worker,title,brief,session_key,requested_by,status,pending,created_at,updated_at) VALUES(?,?,'sandbox','private title','',?,?,?,?,?,?)",
          task,
          task,
          session,
          subject,
          i < 3 ? "needs_input" : "running",
          i < 3 ? JSON.stringify({ ask }) : null,
          now,
          now + i,
        );
        db.exec("INSERT INTO task_where VALUES(?,?)", task, target);
        db.exec("INSERT INTO task_run VALUES(?,?)", task, task);
        if (env.RUN_OUTCOMES === "record") {
          const turns = new TurnRuns(db);
          const id = turns.admit(
            "inbound",
            String(inbound),
            { kind: "chat", entry: { ...pilotPerson, subject } },
            now,
          );
          db.exec("UPDATE turn_runs SET input_ref=? WHERE id=?", inbound, id);
          turns.link("task", task, id);
          if (i === 1) db.exec("UPDATE turn_runs SET outcome='paused',reason='budget_exhausted' WHERE id=?", id);
          if (i === 5) db.exec("UPDATE turn_runs SET reason='private-free-text-fixture' WHERE id=?", id);
        }
        if (i < 3)
          db.exec(
            "INSERT INTO outbox(idem,target,text,status,next_at,created_at,sent_at,ask) VALUES(?,?,'approval','sent',0,?,?,?)",
            ask,
            target,
            now,
            now,
            JSON.stringify({ id: ask, can_approve: true }),
          );
      }
    });
  await publish(groupScope);
  await publish(dmScope);
  const first = await request("works?view=all");
  expect(first.status, await first.clone().text()).toBe(200);
  const list = await first.json<Page<WorkSummary>>();
  expect(list.items.map((w) => w.id)).toEqual(["work-1", "work-6", "work-5", "work-4", "work-3"]);
  expect(list.items.filter((w) => w.needsMe).map((w) => w.id)).toEqual(["work-1"]);
  expect(list.items.find((row) => row.id === "work-1")).toMatchObject({
    requesterName: "你", reason: env.RUN_OUTCOMES === "record" ? "可用额度已用完，工作已暂停。" : null,
  });
  expect(list.items.find((row) => row.id === "work-5")?.reason).toBeNull();
  expect(JSON.stringify(list.items)).not.toContain("private-free-text-fixture");
  expect(new Set(list.items.map((w) => w.place.channel)).size).toBe(2);
  expect(list.nextCursor).toEqual(expect.any(String));
  const scoped = await request("works?view=all&place=" + groupPlace.id);
  expect(scoped.status).toBe(200);
  const scopedWorks = await scoped.json<Page<WorkSummary>>();
  expect(scopedWorks.items.map((row) => row.id)).toEqual(["work-1", "work-5", "work-4", "work-3"]);
  expect(scopedWorks.items.every((row) => row.place.id === groupPlace.id)).toBe(true);
  const badge = await request("works/badge");
  expect(await badge.json<Badge>()).toEqual({ count: 1 });
  await runInDurableObject(groupOwner, (_i, s) =>
    s.storage.sql.exec("UPDATE outbox SET closed='{}' WHERE idem='ask:work-1:1'").toArray(),
  );
  await publish(groupScope);
  // Optional labels use spare calls only. Give this fixture a fresh quota window.
  await runInDurableObject(reg, (_i, state) => {
    state.storage.sql.exec("DELETE FROM directory_quota WHERE tenant=? AND kind='call'", pilotTenant);
  });
  const later = await request("works?view=all&cursor=" + list.nextCursor);
  expect(later.status, await later.clone().text()).toBe(200);
  expect(await later.json()).toMatchObject({ items: [{ id: "work-2", needsMe: false, requesterName: "林青" }] });
  expect(await (await request("works/badge")).json()).toEqual({ count: 0 });
  const groupPath = "works?view=all&place=" + groupPlace.id;
  const foreign = await request(groupPath, other);
  expect(foreign.status).toBe(404);
  const lookup = GroupSenderNames.prototype.forPage;
  const audiences = vi.spyOn(ChannelDirectoryIndex.prototype, "audiences");
  const changed = vi.spyOn(GroupSenderNames.prototype, "forPage").mockImplementationOnce(async function (...args) {
    const names = await lookup.apply(this, args);
    audiences.mockReturnValue([]);
    return names;
  });
  try {
    const stale = await request("works?view=all&cursor=" + list.nextCursor);
    expect(changed).toHaveBeenCalledOnce();
    expect(stale.status).toBe(404);
    expect(await stale.json()).toEqual(await foreign.clone().json());
  } finally {
    changed.mockRestore();
    audiences.mockRestore();
  }
  const before = contacts.length;
  provider(() => members(0), [], undefined, (url) => {
    contacts.push(url.pathname);
    return yes({});
  });
  const revoked = await request(groupPath);
  expect(revoked.status).toBe(404);
  expect(await revoked.json()).toEqual(await foreign.json());
  expect(contacts).toHaveLength(before);
});

it.runIf(env.RUN_OUTCOMES === "record")(
  "keeps an uncertain group reply in place, finds the failed run and rechecks its technical link",
  async () => {
    const request = await pilotRequest(),
      room = "delivery-room",
      scope = pilotTenant + ":chat:" + room,
      brain = env.BRAIN.getByName(scope);
    await reg.publishDirectory(
      scope,
      [
        {
          kind: "presence",
          id: entryKey(pilotPerson),
          person: pilotPerson,
          rev: 1,
          at: Date.now(),
          origin: { channel: "feishu_group", realm: pilotPerson.realm },
        },
      ],
      0,
    );
    provider(() => members(1));
    const [place] = (await (await request("places")).json<Page<Place>>()).items;
    const now = Date.now(),
      target = JSON.stringify({
        connector: pilotPerson.issuer,
        address: { app_id: pilotApp, chat_id: room, message_id: "hello" },
      });
    const id = await runInDurableObject(brain, (_i, s) => {
      const db = s.storage.sql,
        turns = new TurnRuns(db);
      const input = db
        .exec<{ id: number }>(
          "INSERT INTO inbox(source,source_id,kind,session_key,principal,text,data,reply_to,status,received_at) VALUES(?,'hello','message','chat',?,'status?',?,?,'done',?) RETURNING id",
          pilotPerson.issuer,
          JSON.stringify({ kind: "human", explicit: true, id: pilotPerson.subject }),
          JSON.stringify({
            origin: { app_id: pilotApp, tenant_key: org },
            group: true,
            mentioned_agent: true,
            written_at: now,
            chat_id: room,
          }),
          target,
          now,
        )
        .one().id;
      const id = turns.admit(
        "inbound",
        String(input),
        { kind: "chat", entry: pilotPerson },
        now,
        "deciding",
      );
      db.exec("UPDATE turn_runs SET input_ref=? WHERE id=?", input, id);
      turns.start(id, "receive", "inbound", "receive", now);
      turns.end(id, "receive", now);
      turns.decide(id, "delivery_unconfirmed", "receipt_missing");
      db.exec(
        "INSERT INTO sessions(id,session_key,target,created_at,updated_at) VALUES('group','chat',?,?,?)",
        target,
        now,
        now,
      );
      db.exec(
        "INSERT INTO outbox(idem,run_id,target,text,status,next_at,created_at,authored) VALUES('msg:maybe','reply',?,'unconfirmed draft','unverified',0,?,1)",
        target,
        now + 1,
      );
      // As the runner keeps it: the reply is found through the run that wrote it.
      turns.link("run", "reply", id);
      return id;
    });
    const batch = await brain.directoryPrepare();
    await reg.publishDirectory(scope, batch!.changes, 0);
    await brain.directoryAck(batch!.changes);
    const path = "places/" + place.id + "/messages";
    const uncertain = await (await request(path)).json<MessagesPage>();
    expect(uncertain.items[1]).toMatchObject({
      author: "agent",
      kind: "delivery",
      state: "unconfirmed",
      run: { turn_id: id },
    });
    expect(uncertain.items[1]).not.toHaveProperty("text");
    const issues = await (await request("works?view=all&status=issues")).json<Page<WorkSummary>>();
    expect(issues.items).toMatchObject([{ outcome: "delivery_unconfirmed", run: { turn_id: id } }]);
    await runInDurableObject(brain, (_i, s) => {
      const subject = pilotPerson.issuer + ":message:recovered";
      const row = s.storage.sql
        .exec<{ id: number }>(
          "UPDATE outbox SET status='sent',text='delivered report',sent_at=?,receipt=? WHERE idem='msg:maybe' RETURNING id",
          now + 2,
          JSON.stringify({ subject }),
        )
        .one();
      s.storage.sql.exec(
        "INSERT INTO said(outbox_id,run_id,session_id,text,sent_at,receipt_subject,restricted,target,in_reply_to) VALUES(?,'reply','group','delivered report',?,?,0,?,?)",
        row.id,
        now + 2,
        subject,
        target,
        pilotPerson.issuer + ":message:hello",
      );
    });
    const confirmed = await (await request(path)).json<MessagesPage>();
    expect(confirmed.items[1]).toMatchObject({
      id: uncertain.items[1].id,
      kind: "message",
      text: "delivered report",
    });
    const panel = await (
      await request("runs/" + id + "?scope=" + encodeURIComponent(scope))
    ).json<{ technical_detail: { ref: string } }>();
    const ref = panel.technical_detail.ref.split("/agents/" + pilotTenant + "/")[1];
    const tech = await request(ref);
    expect(tech.status).toBe(200);
    expect(await tech.json()).toMatchObject({
      turn_id: id,
      steps: [expect.objectContaining({ stage: "inbound" })],
    });
    provider(() => members(0));
    expect((await request(ref)).status).toBe(404);
  },
);

it("replays indexed decisions idempotently and verifies 100 across bounded badge reads", async () => {
  const request = await pilotRequest(),
    scope = pilotTenant + ":user:" + webSeat.subject,
    owner = env.BRAIN.getByName(scope);
  const session = privateSessionKey("web", {}),
    target = JSON.stringify({ connector: "web", address: { session } }),
    now = Date.now();
  await runInDurableObject(owner, (_i, s) => {
    for (let i = 0; i < 101; i++) {
      const id = "batch-" + i,
        ask = "ask:" + id + ":1";
      s.storage.sql.exec(
        "INSERT INTO tasks(id,op_id,worker,title,brief,session_key,requested_by,status,pending,created_at,updated_at) VALUES(?,?,'sandbox','task','',?,?,'needs_input',?,?,?)",
        id,
        id,
        session,
        webSeat.subject,
        JSON.stringify({ ask }),
        now,
        now + i,
      );
      s.storage.sql.exec("INSERT INTO task_where VALUES(?,?)", id, target);
      s.storage.sql.exec(
        "INSERT INTO outbox(idem,target,text,status,next_at,created_at,sent_at,ask) VALUES(?,?,'decide','sent',0,?,?,?)",
        ask,
        target,
        now,
        now,
        JSON.stringify({ id: ask, can_approve: true }),
      );
    }
  });
  const first = await owner.directoryPrepare();
  expect(first?.changes.some((c) => c.kind === "task")).toBe(true);
  for (let i = 0; i < 12; i++) {
    const b = await owner.directoryPrepare();
    if (!b) throw Error("Missing pilot owner");
    await reg.publishDirectory(scope, b.changes, b.lag);
    if (await owner.directoryAck(b.changes)) break;
  }
  await reg.publishDirectory(scope, first!.changes, 0);
  expect(await (await request("works/badge", webSeat)).json()).toEqual({ pending: true });
  expect(await (await request("works/badge", webSeat)).json()).toEqual({ atLeast: 100 });
  await runInDurableObject(owner, (_i, s) => {
    s.storage.sql.exec("UPDATE outbox SET closed='{}' WHERE idem GLOB 'ask:batch-*:1'");
  });
  for (let i = 0; i < 12; i++) {
    const b = await owner.directoryPrepare();
    if (!b) throw Error("Missing pilot owner");
    await reg.publishDirectory(scope, b.changes, 0);
    if (await owner.directoryAck(b.changes)) break;
  }
  await reg.publishDirectory(scope, first!.changes, 0);
  expect(await (await request("works/badge", webSeat)).json()).toEqual({ count: 0 });
});

// #407 1.1. Real signed-in console reads and Worker storage; simulated chat transport and model.
it.runIf(env.RUN_OUTCOMES === "record")("1.1 lists the pilot group and its chat-created timer for the enrolled console admin", async () => {
  await setupGithubWorld();
  const cookie = await directoryWebSession(false);
  await reg.setConnectorAdmins(tenant, [web]);
  try {
    const sender = someone(tenant, { ...APP, tenant, app_id: app }, org);
    const chat = sender.at("oc_pilot_timer");
    model.replies([call("set_timer", { delay_seconds: 3600, repeat_every_seconds: 3600, note: "查看进度" })], [say("")]);
    await chat.saysViaFeishu("每小时查看一次进度");
    provider(() => members(3));
    const places = await get("places", cookie, true);
    expect(places.status).toBe(200);
    const place = (await places.json<Page<Place>>()).items.find(item => item.channel === "feishu_group");
    expect(place).toMatchObject({ name: "试点群" });
    const bindings = await get("bindings?place=" + encodeURIComponent(place!.id), cookie, true);
    expect(bindings.status).toBe(200);
    const items=(await bindings.json<Page<BindingSummary>>()).items;
    expect(items).toEqual([expect.objectContaining({kind:"timer",standing:"active",name:"查看进度",place})]);
    const detail=await get("workflows/"+items[0].detailRef,cookie,true);
    expect(detail.status).toBe(200);
    expect(await detail.json()).toMatchObject({id:items[0].id,name:items[0].name,isSetter:false});
  } finally {
    await reg.setConnectorAdmins(tenant, []);
  }
});

it("returns 503 without a partial directory when the signed-in viewer's identity lookup is unavailable", async () => {
  await dm(web);
  const cookie = await directoryWebSession(true);
  const paths: string[] = [];
  vi.stubGlobal("fetch", async (input: string | URL | Request) => {
    paths.push(new URL(input instanceof Request ? input.url : input).pathname);
    return new Response(null, { status: 503 });
  });
  for (const route of ["places", "bindings"]) {
    const response = await get(route, cookie, true);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "temporarily_unavailable" });
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  }
  expect(paths).toEqual(Array(2).fill("/open-apis/contact/v3/users/" + member.subject));
});

it("returns the native 404 and performs no registry writes after the read switch is turned off", async () => {
  await dm();
  const cookie = await directoryWebSession(true);
  const enabled = await (await get("places")).json<{ items: { id: string }[] }>();
  expect(enabled.items).toHaveLength(1);
  const writes = () =>
    runInDurableObject(
      reg,
      (_i, s) => s.storage.sql.exec<{ n: number }>("SELECT total_changes() AS n").one().n,
    );
  const before = await writes();
  const off = { ...env, CONSOLE_CHANNEL_DIRECTORY: "off" } as Env;
  for (const [prefix, headers] of [
    ["", backend()],
    ["web/", cookie],
  ] as const) {
    for (const route of ["places", "bindings?place=" + enabled.items[0].id]) {
      const ctx = createExecutionContext();
      const response = await worker.fetch(
        new Request("https://agent.test/v1/" + prefix + "agents/" + tenant + "/" + route, { headers }),
        off,
        ctx,
      );
      expect(response.status).toBe(404);
      await waitOnExecutionContext(ctx);
    }
  }
  expect(await writes()).toBe(before);
});

it("serves two verified groups when the cached app token expires, charging all seven physical calls", async () => {
  await seen("oc_first");
  await seen("oc_second");
  await reg.saveFeishuToken(app, "expired", Date.now() - 1);
  const log: string[] = [];
  provider(() => members(2), log);
  const response = await get("places");
  expect(response.status).toBe(200);
  expect((await response.json<{ items: { channel: string }[] }>()).items.map((p) => p.channel)).toEqual([
    "feishu_group",
    "feishu_group",
  ]);
  expect(log.filter((path) => path.includes("tenant_access_token"))).toHaveLength(1);
  expect(log).toHaveLength(7);
  const charged = await runInDurableObject(
    reg,
    (_i, s) =>
      s.storage.sql
        .exec<{
          n: number;
        }>("SELECT count(*) AS n FROM directory_quota WHERE tenant=? AND seat=? AND kind='call'", tenant, entryKey(member))
        .one().n,
  );
  expect(charged).toBe(7);
}, 10000);

it("continues past an empty cursor page and keeps the first visible place on refresh", async () => {
  for (let i = 0; i < 5; i++) await seen("oc_window_" + i);
  const ordered = await runInDurableObject(reg, (_i, s) =>
    s.storage.sql
      .exec<{ owner: string }>("SELECT owner FROM directory_places WHERE tenant=? ORDER BY place", tenant)
      .toArray()
      .map((p) => p.owner.split(":")[2]),
  );
  provider((url) => members([ordered[0], ordered[4]].some((id) => url.pathname.includes(id)) ? 2 : 0));
  type PlacePage = { items: { id: string }[]; nextCursor?: string };
  const page = async (cursor?: string) => {
    const res = await get("places" + (cursor ? "?cursor=" + cursor : ""));
    expect(res.status).toBe(200);
    return res.json<PlacePage>();
  };
  const first = await page();
  expect(first.items).toHaveLength(1);
  expect(first.nextCursor).toBeTruthy();
  const empty = await page(first.nextCursor);
  expect(empty.items).toEqual([]);
  expect(empty.nextCursor).toBeTruthy();
  const last = await page(empty.nextCursor);
  expect(last.items).toHaveLength(1);
  expect(last.items[0].id).not.toBe(first.items[0].id);
  expect(last.nextCursor).toBeUndefined();
  expect((await page()).items).toEqual(first.items);
}, 15000);

it("issues scoped opaque handles, admits 100 and silently omits a group of 101 and its source", async () => {
  const calls: string[] = [];
  await seen("oc_small");
  await seen("oc_large");
  await runInDurableObject(reg, (_i, s) => {
    s.storage.sql.exec("INSERT INTO github_installations VALUES('9',?)", tenant);
    for (const id of ["oc_small", "oc_large"])
      s.storage.sql.exec(
        `INSERT INTO chat_repo_links(tenant,chat,repo,version,linked_at,repo_id,installation,app_id,tenant_key,repo_id_source)
      VALUES(?,?,?, ?,0,1,'9',?,?,'verified')`,
        tenant,
        id,
        id + "/fixture",
        "version-" + id,
        app,
        org,
      );
  });
  provider((url) => members(url.pathname.includes("oc_large") ? 101 : 100), calls);
  const res = await get("places");
  expect(res.status).toBe(200);
  const page = await res.json<any>();
  expect(page.items.map((p: any) => p.channel).sort()).toEqual(["feishu_group", "github"]);
  expect(page.items.every((p: any) => /^[0-9a-f-]{36}$/.test(p.id))).toBe(true);
  expect(page).not.toHaveProperty("incomplete");
  expect(JSON.stringify(page)).not.toContain("oc_large");
  expect(calls).toHaveLength(6);
  expect(calls.filter((x) => x.endsWith("/members"))).toHaveLength(2);
  const github = page.items.find((p: any) => p.channel === "github");
  expect(await (await get("bindings?place=" + github.id)).json()).toEqual({ items: [], place: github });
  expect(
    Object.values(directoryFixtures).every(
      (f) => JSON.stringify(f.places.notices) === JSON.stringify(["large_groups_omitted"]),
    ),
  ).toBe(true);
}, 10000);

it("signals transient uncertainty only on an unfiltered list and treats filtered misses uniformly", async () => {
  await seen("oc_unknown");
  const calls: string[] = [];
  provider(() => Response.json({ code: 123 }, { status: 503 }), calls);
  expect(await (await get("places")).json()).toEqual({
    items: [],
    notices: ["large_groups_omitted"],
    incomplete: true,
  });
  expect(await (await get("bindings?kind=timer")).json()).toEqual({ items: [] });
  const sample = async (id: string) => {
    const start = calls.length;
    const r = await get("bindings?place=" + id);
    return { status: r.status, body: await r.text(), headers: [...r.headers], calls: calls.slice(start) };
  };
  expect(await sample("oc_unknown")).toEqual(await sample(crypto.randomUUID()));
});

it("uses an opaque server cursor, hides counterpart-private IDs and invalidates cursor and handle after unlink", async () => {
  await dm(web);
  await dm();
  await seen("oc_linked");
  const cookie = await directoryWebSession(true);
  provider(() => members(100));
  const first = await (await get("places?limit=1", cookie, true)).json<any>();
  expect(first.items).toHaveLength(1);
  expect(first.nextCursor).toMatch(/^[0-9a-f-]{36}$/);
  const second = await (await get("places?limit=1&cursor=" + first.nextCursor, cookie, true)).json<any>();
  expect([...first.items, ...second.items].map((p) => p.channel).sort()).toEqual(["feishu_group", "web"]);
  expect([...first.items, ...second.items].map((p) => p.id)).not.toContain(member.subject);
  // The Bearer entry uses its native single-entry admission even when the same web person has a link.
  const direct = await (await get("places", backend(web))).json<any>();
  expect(direct.items.map((p: any) => p.channel)).toEqual(["web"]);
  await runInDurableObject(
    reg,
    (_i, s) => void s.storage.sql.exec("DELETE FROM person_links WHERE tenant=?", tenant),
  );
  const stale = await get("places?limit=1&cursor=" + first.nextCursor, cookie, true);
  expect([stale.status, await stale.text()]).toEqual([404, '{"error":"unavailable"}']);
  const old = await get("bindings?place=" + first.items[0].id, cookie, true);
  expect([old.status, await old.text()]).toEqual([404, '{"error":"unavailable"}']);
}, 15000);

it("invalidates borrowed directory handles and cursors when the provider suspends the link",async()=>{
  await dm(web);
  await dm();
  await seen("oc_suspended");
  const cookie=await directoryWebSession(false);
  provider(()=>members(100));
  const revoke=await oauthFixture(tenant,cookie.Cookie,{app,org,subject:member.subject});
  const first=await (await get("places?limit=1",cookie,true)).json<any>();
  expect(first.items).toHaveLength(1);
  expect(first.nextCursor).toBeTruthy();
  // A directory read on an overdue generation must try the provider before serving the borrowed page.
  const original=globalThis.fetch.bind(globalThis);
  let exchanges=0;
  const token=vi.spyOn(globalThis,"fetch").mockImplementation(async(input,init)=>{
    const url=new URL(input instanceof Request ? input.url : String(input));
    if(url.host==="accounts.feishu.cn" && url.pathname==="/oauth/v3/token") {
      exchanges++;
      return new Response(null,{status:503});
    }
    return original(input,init);
  });
  await runInDurableObject(reg,(_,ctx)=>void ctx.storage.sql.exec("UPDATE person_oauth_credentials SET due=0 WHERE tenant=?",tenant));
  expect((await get("bindings?place="+first.items[0].id,cookie,true)).status).toBe(404);
  expect(exchanges).toBe(1);
  token.mockRestore();
  await revoke();
  for(const path of ["places?limit=1&cursor="+first.nextCursor,"bindings?place="+first.items[0].id])
    expect((await get(path,cookie,true)).status).toBe(404);
});
it("drops the group if its signed leave arrives during the final live check; the next request spends no provider calls", async () => {
  await seen("oc_race");
  const log: string[] = [];
  provider(async () => {
    await env.REGISTRY.getByName("global").directoryMembership(
      group("oc_race"),
      realm,
      "left",
      [member.subject],
      20,
    );
    return members(10);
  }, log);
  expect(await (await get("places")).json()).toEqual({ items: [], notices: ["large_groups_omitted"] });
  const n = log.length;
  expect(await (await get("places")).json()).toEqual({ items: [], notices: ["large_groups_omitted"] });
  expect(log.length).toBe(n);
});

it("rejects a third viewer before quota and spends at most six calls on a page of 200 eligible groups", async () => {
  const outsider = { ...member, subject: "third" };
  await runInDurableObject(reg, (instance) => {
    // One batch of trusted observations per owner.
    return Promise.all(
      Array.from({ length: 200 }, (_, i) =>
        instance.publishDirectory(
          group("oc_" + i),
          [
            {
              kind: "presence",
              id: "e",
              rev: 1,
              origin: { channel: "feishu_group", realm },
              person: member,
              at: 1,
            },
          ],
          0,
        ),
      ),
    ).then(() => undefined);
  });
  const log: string[] = [];
  provider(() => members(10), log);
  expect((await get("places", backend(outsider))).status).toBe(404);
  const first = await (await get("places")).json<any>();
  expect(first.items).toHaveLength(2);
  expect(first.nextCursor).toBeTruthy();
  expect(log).toHaveLength(6);
  const outsiderCalls = await runInDurableObject(
    reg,
    (_i, s) =>
      s.storage.sql.exec("SELECT count(*) AS n FROM directory_quota WHERE seat=?", entryKey(outsider)).one()
        .n,
  );
  expect(outsiderCalls).toBe(0);
}, 10000);

it("counts physical token refresh on the last permitted call and keeps the old multi-page behavior outside the pilot", async () => {
  const log: string[] = [];
  provider(
    (url) =>
      url.searchParams.has("page_token")
        ? members(2)
        : yes({ items: [], has_more: true, page_token: "second" }),
    log,
  );
  expect(await personInChat(env, app, "oc_page", member.subject)).toBe(true);
  await runInDurableObject(reg, async (_i, s) => {
    const budget = new PageCallBudget(new DirectoryQuota(s.storage.sql), tenant, "seat");
    const proof = budget.group();
    expect(await personInChat(env, app, "oc_page", member.subject, true, proof)).toBe("unknown");
    expect(proof.cutoff).toBe(true);
    for (let i = 0; i < 3; i++) await proof.reserve("read");
    const n = log.length;
    provider(
      () => members(2),
      log,
      (url) =>
        url.pathname.endsWith("/is_in_chat") ? yes({ is_in_chat: true }) : Response.json({ code: 99991663 }),
    );
    await expect(chatFactsFor(env, app, "oc_page", undefined, budget.group())).rejects.toThrow();
    expect(budget.exhausted).toBe(true);
    expect(log.length - n).toBe(2);
  });
});

it("allows twenty starts per rolling minute and six per second independently for each viewer", async () => {
  await runInDurableObject(reg, (_i, s) => {
    const quota = new DirectoryQuota(s.storage.sql);
    for (let i = 0; i < 6; i++) expect(quota.start(tenant, "a", 0)).toBe(true);
    expect(quota.start(tenant, "a", 999)).toBe(false);
    expect(quota.start(tenant, "b", 999)).toBe(true);
    for (let i = 0; i < 14; i++) expect(quota.start(tenant, "a", 1000 + i * 1000)).toBe(true);
    expect(quota.start(tenant, "a", 59_999)).toBe(false);
    expect(quota.start(tenant, "b", 59_999)).toBe(true);
    expect(quota.start(tenant, "a", 60_000)).toBe(true);
  });
});

it("paces a shared rolling second and reports Retry-After on provider throttling", async () => {
  const waits: number[] = [];
  const previousWait = directoryBudgetClock.wait;
  directoryBudgetClock.wait = async (ms) => {
    waits.push(ms);
    await previousWait(ms);
  };
  await runInDurableObject(reg, async (_i, s) => {
    const q = new DirectoryQuota(s.storage.sql);
    for (let i = 0; i < 5; i++) expect(q.physical("other", i % 2 ? "a" : "b", 1000)).toBe(0);
    expect(q.physical("other", "b", 1000)).toBe(1000);
    for (let i = 0; i < 48; i++) expect(q.physical("minute", "a", Math.floor(i / 5) * 1000)).toBe(0);
    expect(q.physical("minute", "a", 10000)).toBe("deny");
    const budget = new PageCallBudget(q, "paced", "a", {}, 6);
    const proof = budget.group();
    for (let i = 0; i < 6; i++) await proof.reserve("read");
    expect(waits).toHaveLength(1);
    expect(waits[0]).toBeGreaterThan(0);
    expect(waits[0]).toBeLessThanOrEqual(1000);
  });
  await seen("oc_limited");
  provider(() => Response.json({ code: 999 }, { status: 429 }));
  const r = await get("places");
  expect(r.status).toBe(429);
  expect(r.headers.get("Retry-After")).toBe("10");
  expect(await r.json()).toEqual({ error: "directory_proof_limited" });
});

it("distinguishes a throttled linked identity proof from a start refused before that proof", async () => {
  await dm(web);
  const cookie = await directoryWebSession(true);
  const paths: string[] = [];
  vi.stubGlobal("fetch", async (input: string | URL | Request) => {
    paths.push(new URL(input instanceof Request ? input.url : input).pathname);
    return new Response(null, { status: 429 });
  });
  const response = await get("places", cookie, true);
  expect(paths).toEqual(["/open-apis/contact/v3/users/" + member.subject]);
  expect(response.status).toBe(429);
  expect(await response.json()).toEqual({ error: "directory_proof_limited" });
  expect(response.headers.get("Retry-After")).toBe("10");
  await exhaustViewerStarts(tenant, entryKey(member));
  paths.length = 0;
  const refused = await get("places", cookie, true);
  expect([refused.status, await refused.json(), refused.headers.get("Retry-After")]).toEqual([
    429, { error: "directory_viewer_quota" }, "10",
  ]);
  expect(paths).toEqual([]);
});

it("reveals no revoked place when the next request exhausts the page-start quota", async () => {
  await seen("oc_quota");
  provider(() => members(10));
  const admitted = await get("places");
  expect((await admitted.json<Page<Place>>()).items.map((item) => item.name)).toContain("试点群");
  await reg.directoryMembership(group("oc_quota"), realm, "left", [member.subject], Date.now());
  await exhaustViewerStarts(tenant, entryKey(member));
  const calls: string[] = [];
  provider(() => members(10), calls);
  const r = await get("places");
  expect(r.status).toBe(429);
  expect(await r.json()).toEqual({ error: "directory_viewer_quota" });
  expect(r.headers.get("Retry-After")).toBe("10");
  expect(calls).toEqual([]);
});
it("reveals no continuation for two oversized groups and finds the small group on refresh", async () => {
  const none = await (await get("places")).text();
  for (const id of ["oc_a", "oc_b", "oc_c"]) await seen(id);
  const owners = await runInDurableObject(reg, (_i, s) =>
    s.storage.sql
      .exec<{ owner: string }>("SELECT owner FROM directory_places WHERE tenant=? ORDER BY place", tenant)
      .toArray()
      .map((r) => r.owner.split(":")[2]),
  );
  const requests: string[] = [];
  provider((url) => members(url.pathname.includes(owners[2]) ? 99 : 101), requests);
  expect(await (await get("places")).text()).toBe(none);
  expect(requests).toHaveLength(6);
  const second = await (await get("places")).json<any>();
  expect(second.items.map((item: any) => item.name)).toEqual(["试点群"]);
  expect(requests.slice(6)).toHaveLength(3);
  expect(requests.slice(6).every((path) => path.includes(owners[2]))).toBe(true);
  // A verified event may clear a group-wide exclusion. No membership proof is cached.
  await reg.directoryMembership(group(owners[0]), realm, "joined", ["ou_new"], Date.now());
  const exclusions = await runInDurableObject(
    reg,
    (_i, s) =>
      s.storage.sql
        .exec(
          "SELECT count(*) AS n FROM directory_excluded x JOIN directory_places p ON p.place=x.place WHERE p.tenant=?",
          tenant,
        )
        .one().n,
  );
  expect(exclusions).toBe(1);
}, 10000);

it("coalesces simultaneous tab loads only while they are in flight, without retaining the membership verdict", async () => {
  await seen("oc_tabs");
  const log: string[] = [];
  provider(async () => {
    await new Promise((r) => setTimeout(r, 60));
    return members(4);
  }, log);
  const [first, second] = await Promise.all([get("places"), get("places")]);
  expect(await first.text()).toBe(await second.text());
  expect(log).toHaveLength(3);
  expect((await get("places")).status).toBe(200);
  expect(log).toHaveLength(6);
}, 10000);

it("keeps two concurrent pilot seats separate on initial load and refresh", async () => {
  await dm();
  await dm(web);
  await seen("oc_shared");
  await reg.setConnectorAdmins(tenant, [web]);
  const calls: string[] = [];
  provider(() => members(3), calls);
  const readers = [backend(member), backend(web, "agentAdmin")];
  const open = () => Promise.all(readers.map(async (headers) => {
    const response = await get("places", headers);
    expect(response.status).toBe(200);
    return (await response.json<{items: {id: string; channel: string}[]}>()).items;
  }));
  const first = await open();
  expect(first[0].map(p => p.channel).sort()).toEqual(["feishu_dm", "feishu_group"]);
  expect(first[1].map(p => p.channel).sort()).toEqual(["feishu_group", "web"]);
  expect(calls).toHaveLength(5);
  const second = await open();
  expect(second).toEqual(first);
  expect(calls).toHaveLength(10);
  const misses = await Promise.all(readers.map(async (headers, i) => {
    const foreign = first[1-i].find(place => place.channel !== "feishu_group")!.id;
    return Promise.all([foreign, crypto.randomUUID()].map(async (id) => {
      const r = await get("bindings?place=" + id, headers);
      return [r.status, await r.text(), [...r.headers]];
    }));
  }));
  for (const [foreign, invented] of misses) {
    expect(foreign).toEqual(invented);
    expect(foreign[0]).toBe(404);
  }
  expect(calls).toHaveLength(10);
}, 10000);

it("pages native bindings with one name per visible timer, and drops unknown, foreign and expired handles", async () => {
  const chat = "oc_timers",
    owner = group(chat),
    brain = env.BRAIN.getByName(owner);
  const target = { connector: "feishu", address: { app_id: app, chat_id: chat } };
  await runInDurableObject(brain, (_i, state) => {
    const s = new BrainStore(state);
    s.insertEvent({
      source: "feishu",
      source_id: "verified",
      kind: "message",
      session_key: "chat",
      principal: { kind: "human", id: member.subject, explicit: true },
      data: { origin: { app_id: app, tenant_key: org }, group: true, written_at: 1000 },
      reply_to: target,
    });
    for (const [id, status] of [
      ["a", "active"],
      ["b", "paused"],
      ["c", "cancelled"],
    ]) {
      s.sql.exec(
        "INSERT INTO timers(id,due_at,note,created_at,status,session_key) VALUES(?,123,'Private note',1,?,'chat')",
        id,
        status,
      );
      s.sql.exec("INSERT INTO timer_where(timer_id,target) VALUES(?,?)", id, JSON.stringify(target));
    }
  });
  const snapshot = await brain.directoryPrepare();
  await reg.publishDirectory(owner, snapshot!.changes, snapshot!.lag);
  await brain.directoryAck(snapshot!.changes);
  provider(() => members(3));
  const first = await (await get("bindings?kind=timer&limit=2")).json<any>();
  expect(first.items.map((b: any) => [b.id, b.standing, b.name, b.setter])).toEqual([
    ["a", "active", "Private note", null],
    ["b", "paused", "Private note", null],
  ]);
  expect(first.items[0].detailRef).toMatch(/^[a-f0-9]{64}$/);
  const second = await (await get("bindings?kind=timer&limit=2&cursor=" + first.nextCursor)).json<any>();
  expect(second.items.map((b: any) => b.id)).toEqual(["c"]);
  expect(second).not.toHaveProperty("nextCursor");
  const place = first.items[0].place.id;
  expect((await get("bindings?place=" + place, backend(web))).status).toBe(404);
  await runInDurableObject(
    reg,
    (_i, s) =>
      void s.storage.sql.exec("UPDATE directory_cursors SET expires=0 WHERE handle=?", first.nextCursor),
  );
  expect((await get("bindings?kind=timer&limit=2&cursor=" + first.nextCursor)).status).toBe(404);
}, 10000);

it("a verified admin discovers group-owned sources but cannot discover another person's private conversation or use their handle", async () => {
  await dm(web);
  await dm();
  await seen("oc_admin", { ...member, subject: "different" });
  provider(() => members(100));
  const previous = await (await get("places", backend(web))).json<any>();
  await reg.setConnectorAdmins(tenant, [member]);
  const admin = await (await get("places", backend(member, "agentAdmin"))).json<any>();
  expect(admin.items.map((p: any) => p.channel).sort()).toEqual(["feishu_dm", "feishu_group"]);
  const discovered = admin.items.find((p: Place) => p.channel === "feishu_group");
  const scoped = await get("workflows?place=" + discovered.id, backend(member, "agentAdmin"));
  expect(scoped.status).toBe(404);
  expect(await scoped.json()).toEqual({ error: "unavailable" });
  expect((await get("bindings?place=" + previous.items[0].id, backend(member, "agentAdmin"))).status).toBe(
    404,
  );
});

it("keeps an unrelated private audience outside the page order, cursor window and Feishu call budget", async () => {
  await dm();
  await seen("oc_visible");
  provider(() => members(2));
  const first = await (await get("places?limit=1")).json<any>();
  const cursor = first.nextCursor;
  for (let i = 0; i < 25; i++) await dm({ ...member, subject: "unrelated-" + i });
  const second = await (await get("places?limit=1&cursor=" + cursor)).json<any>();
  expect(first.items).toHaveLength(1);
  expect(second.items).toHaveLength(1);
  expect([...first.items, ...second.items].map((x) => x.channel).sort()).toEqual([
    "feishu_dm",
    "feishu_group",
  ]);
  expect(second).not.toHaveProperty("nextCursor");
});
it("projects the native pause reason through the grant owner's policy and includes only an admitted last run", async () => {
  const chat = "oc_workflow",
    owner = group(chat);
  await seen(chat);
  await reg.setConnectorAdmins(tenant, [member]);
  const setter = { ...member, subject: "ou_setter" },
    id = "workflow-grant";
  const brain = env.BRAIN.getByName(owner);
  await runInDurableObject(brain, async (_i, state) => {
    const s = new BrainStore(state, "record"),
      def = {
        active: {
          state: "paused",
          generation: 2,
          spec: {
            setter: { tenant, entry: setter, place: JSON.stringify([owner, "chat"]) },
            revision: { limits: { dailyTokens: 500 } },
          },
        },
        pauseReason: "grant_revoked",
        pauseAuthorization: { id: "grant-private", entry: setter },
      };
    s.sql.exec("INSERT INTO team_workflows VALUES(?,'definition',?,?)", tenant, id, JSON.stringify(def));
    s.setMeta("workflow-missing-notice:" + id, "2");
    const turn = s.turns!.admit(
      "workflow_lifecycle",
      JSON.stringify([id, "notice"]),
      { kind: "workflow", entry: setter },
      100,
      "deciding",
    );
    const view = { tenant, entry: member, role: "member" } as const;
    const binding = (await projectBindings(
      s,
      { ...env, TEAM_WORKFLOWS: "dispatch" },
      view,
      originKey({ channel: "feishu_group", realm }),
      [{ kind: "workflow", id }],
    ))[0];
    expect(binding.pauseReason).toEqual({ code: "grant_revoked" });
    expect(binding.lastRun).toEqual({ at: 100, outcome: "deciding", run: { scope: owner, turn_id: turn } });
    s.sql.exec(
      "UPDATE turn_runs SET authority=? WHERE id=?",
      JSON.stringify({ kind: "workflow", entry: { ...setter, realm: "another" } }),
      turn,
    );
    expect(
      (await projectBindings(
        s,
        { ...env, TEAM_WORKFLOWS: "dispatch" },
        view,
        originKey({ channel: "feishu_group", realm }),
        [{ kind: "workflow", id }],
      ))[0].lastRun,
    ).toBeNull();
  });
  const snap = await brain.directoryPrepare();
  await reg.publishDirectory(owner, snap!.changes, 0);
  provider(() => members(2));
  const ordinary = await (await get("bindings?kind=workflow")).json<any>();
  expect(ordinary.items[0]).toMatchObject({
    standing: "paused",
    pauseReason: { code: "grant_revoked" },
    budget: { dailyTokens: 500, usedToday: 0 },
  });
  expect(JSON.stringify(ordinary)).not.toContain("grant-private");
  const admin = await (await get("bindings?kind=workflow", backend(member, "agentAdmin"))).json<any>();
  expect(admin.items[0].pauseReason).toEqual({
    code: "grant_revoked",
    notice: "original_place_unavailable",
    authorization: { id: "grant-private", member: setter.subject },
  });
});

it("keeps an ordinary private timer's verified firing outcome when it has no native panel link", async () => {
  const who = { ...web, subject: "web/timer-outcome" },
    owner = tenant + ":user:" + who.subject;
  await runInDurableObject(env.BRAIN.getByName(owner), async (_i, state) => {
    const s = new BrainStore(state, "record"),
      session = privateSessionKey("web", {});
    s.sql.exec(
      "INSERT INTO timers(id,due_at,note,created_at,status,session_key) VALUES('once',0,'提醒',1,'done',?)",
      session,
    );
    s.sql.exec(
      "INSERT INTO timer_where(timer_id,target) VALUES('once',?)",
      JSON.stringify({ connector: "web", address: { session } }),
    );
    s.insertEvent({
      source: "timer",
      source_id: "once:1",
      kind: "timer",
      session_key: session,
      principal: { kind: "timer", id: "once", explicit: false },
    });
    const view = { tenant, entry: who, role: "member" } as const;
    const item = (await projectBindings(s, env, view, originKey({ channel: "web", entry: who }), [
      { kind: "timer", id: "once" },
    ]))[0];
    expect(item.lastRun).toEqual({ at: expect.any(Number), outcome: "queued", run: null });
  });
});

async function repositories(chat: string, count: number) {
  await runInDurableObject(reg, (_i, s) => {
    s.storage.sql.exec("INSERT OR IGNORE INTO github_installations VALUES('9',?)", tenant);
    for (let i = 0; i < count; i++) {
      const key = String(i).padStart(2, "0");
      s.storage.sql.exec(
        `INSERT INTO chat_repo_links(tenant,chat,repo,version,linked_at,repo_id,installation,app_id,tenant_key,repo_id_source)
        VALUES(?,?,?,?,?,?,'9',?,?,'verified')`,
        tenant,
        chat,
        "org/repo-" + key,
        "v" + key,
        100 + i,
        10 + i,
        app,
        org,
      );
    }
    new ChannelDirectoryIndex(s.storage).registerLinkedGroup(group(chat));
  });
}
function namedGroups(calls: string[] = []) {
  provider(
    () => members(2),
    calls,
    (url) =>
      url.pathname.endsWith("/is_in_chat")
        ? yes({ is_in_chat: true })
        : yes({ external: false, tenant_key: org, name: "群-" + url.pathname.split("/").at(-1) }),
  );
}

it.each(["recent", "search"])(
  "distinguishes a provider refusal from the viewer's own quota in %s",
  async (view) => {
    await seen("oc_throttled");
    const calls: string[] = [],
      path = "places?view=" + view;
    provider(() => new Response(null, { status: 429 }), calls);
    const proof = await get(path);
    expect(calls.some((p) => p.endsWith("/members"))).toBe(true);
    expect([proof.status, await proof.json(), proof.headers.get("Retry-After")]).toEqual([
      429,
      { error: "directory_proof_limited" },
      "10",
    ]);

    await exhaustViewerStarts(tenant, entryKey(member));
    calls.length = 0;
    const admission = await get(path);
    expect(calls).toEqual([]);
    expect([admission.status, await admission.json(), admission.headers.get("Retry-After")]).toEqual([
      429,
      { error: "directory_viewer_quota" },
      "10",
    ]);
  },
);

it("returns five recent channel buckets in one read and rechecks only the newest eligible groups", async () => {
  await dm();
  await seen("oc_old", member, 50);
  await seen("oc_new", member, 200);
  await seen("oc_middle", member, 100);
  await repositories("oc_new", 3);
  const calls: string[] = [];
  namedGroups(calls);
  const response = await get("places?view=recent");
  expect(response.status).toBe(200);
  const page = await response.json<RecentPlaces>();
  expect(page.notices).toEqual(["large_groups_omitted"]);
  expect(page.channels.map((p) => [p.channel, p.total])).toEqual([
    ["feishu_group", null],
    ["feishu_dm", 1],
    ["github", null],
    ["webhook", 0],
    ["web", 0],
  ]);
  expect(page.channels[0].items.map((p) => p.name)).toEqual(["群-oc_new", "群-oc_middle"]);
  expect(page.channels[2].items.map((p) => p.name)).toEqual(["org/repo-02", "org/repo-01"]);
  expect(calls).toHaveLength(6);
  expect(calls.some((path) => path.includes("oc_old"))).toBe(false);
});

it("names the primary web place and does not count the linked identity's private places", async () => {
  await dm(web);
  await dm();
  const cookie = await directoryWebSession(true);
  provider(() => members(2));
  const response = await get("places?view=recent", cookie, true);
  expect(response.status).toBe(200);
  const page = await response.json<RecentPlaces>();
  expect(page.channels.find((row) => row.channel === "web")).toMatchObject({
    total: 1,
    items: [{ name: "对话", channel: "web" }],
  });
  expect(page.channels.find((row) => row.channel === "feishu_dm")).toMatchObject({ total: 0, items: [] });
});

it("returns identical search bytes for a hidden match and an absent one, including continuation and notices", async () => {
  const route = "places?view=search&channel=feishu_group&q=隐私";
  const absent = await get(route);
  expect(absent.status).toBe(200);
  const empty = await absent.text();
  await seen("oc_hidden");
  provider(
    () => yes({ items: [{ member_id: "not-the-viewer" }], has_more: false }),
    [],
    (url) =>
      url.pathname.endsWith("/is_in_chat")
        ? yes({ is_in_chat: true })
        : yes({ external: false, tenant_key: org, name: "隐私" }),
  );
  const hidden = await get(route);
  expect(hidden.status).toBe(200);
  expect(await hidden.text()).toBe(empty);
  expect(JSON.parse(empty)).toEqual({ items: [], canContinue: true, notices: ["large_groups_omitted"] });
});

function mixedGroups(hidden: string, calls: string[] = []) {
  provider(
    (url) => (url.pathname.includes(hidden + "/") ? yes({ items: [], has_more: false }) : members(2)),
    calls,
    (url) =>
      url.pathname.endsWith("/is_in_chat")
        ? yes({ is_in_chat: true })
        : yes({ external: false, tenant_key: org, name: "群-" + url.pathname.split("/").at(-1) }),
  );
}

it.each(["recent", "search"])(
  "keeps %s bytes identical with a visible neighbor before and after activity in a denied group",
  async (view) => {
    await seen("oc_visible", member, 60);
    const calls: string[] = [];
    mixedGroups("oc_hidden", calls);
    const path = "places?view=" + view;
    const response = await get(path);
    expect(response.status).toBe(200);
    const baseline = await response.text();
    expect(baseline).toContain("群-oc_visible");
    await seen("oc_hidden", member, 10);
    const mixed = await get(path);
    expect(mixed.status).toBe(200);
    expect(await mixed.text()).toBe(baseline);
    expect(calls.some((path) => path.includes("oc_hidden"))).toBe(true);
    calls.length = 0;
    await seen("oc_hidden", { ...member, subject: "ou_other" }, 90);
    expect(await (await get(path)).text()).toBe(baseline);
    expect(calls.some((path) => path.includes("oc_hidden"))).toBe(false);
  },
  15000,
);

it("rechecks a formerly oversized group after its ten-minute exclusion expires", async () => {
  await seen("oc_large", member, 100);
  await seen("oc_visible", member, 50);
  const calls: string[] = [];
  provider((url) => members(url.pathname.includes("oc_large/") ? 101 : 2), calls);
  const path = "places?view=recent";
  const first = await (await get(path)).text();
  expect(calls.some((path) => path.includes("oc_large"))).toBe(true);
  calls.length = 0;
  expect(await (await get(path)).text()).toBe(first);
  expect(calls.some((path) => path.includes("oc_large"))).toBe(false);
  await runInDurableObject(reg, (_i, s) => {
    s.storage.sql.exec(
      "UPDATE directory_view_denials SET expires=? WHERE place IN (SELECT place FROM directory_places WHERE owner=?)",
      Date.now() - 1,
      group("oc_large"),
    );
  });
  calls.length = 0;
  expect(await (await get(path)).text()).toBe(first);
  expect(calls.some((path) => path.includes("oc_large"))).toBe(true);
}, 15000);

it.each(["large", "absent"] as const)(
  "isolates %s exclusions from another reader, a third party's membership event and their first message",
  async (reason) => {
    await reg.setConnectorAdmins(tenant, []);
    await seen("oc_hidden", member, 300);
    const cookie = await directoryWebSession(true);
    const calls: string[] = [];
    provider(
      (url) => members(reason === "large" && url.pathname.includes("oc_hidden/") ? 101 : 2),
      calls,
      (url) =>
        url.pathname.endsWith("/is_in_chat")
          ? yes({ is_in_chat: reason !== "absent" || !url.pathname.includes("oc_hidden/") })
          : yes({ external: false, tenant_key: org, name: "群-" + url.pathname.split("/").at(-1) }),
    );
    // The other primary viewer's legacy read writes its group-wide exclusion.
    const other = await get("places", cookie, true);
    expect(other.status).toBe(200);
    expect((await other.json<Page<Place>>()).items).toEqual([]);
    await seen("oc_a", member, 200);
    await seen("oc_b", member, 100);
    calls.length = 0;
    const path = "places?view=recent";
    const cold = await (await get(path)).json<RecentPlaces>();
    expect(cold.channels[0].items.map((row) => row.name)).toEqual(["群-oc_a"]);
    expect(calls.some((p) => p.includes("oc_hidden"))).toBe(true);
    calls.length = 0;
    const stable = await (await get(path)).text();
    expect((JSON.parse(stable) as RecentPlaces).channels[0].items.map((row) => row.name)).toEqual([
      "群-oc_a",
      "群-oc_b",
    ]);
    await reg.directoryMembership(group("oc_hidden"), realm, "joined", ["ou_joiner"], Date.now());
    expect(await (await get(path)).text()).toBe(stable);
    await seen("oc_hidden", { ...member, subject: "ou_writer" }, Date.now());
    expect(await (await get(path)).text()).toBe(stable);
    expect(calls.some((p) => p.includes("oc_hidden"))).toBe(false);
  },
  15000,
);

it("records the viewer's definitive denial when a third party joins during the group's live proof", async () => {
  await seen("oc_hidden", member, 300);
  await seen("oc_a", member, 200);
  await seen("oc_b", member, 100);
  const calls: string[] = [];
  let joins = 0;
  provider(
    async (url) => {
      if (!url.pathname.includes("/oc_hidden/")) return members(2);
      await env.REGISTRY.getByName("global").directoryMembership(
        group("oc_hidden"),
        realm,
        "joined",
        ["ou_joiner_" + ++joins],
        Date.now(),
      );
      return yes({ items: [], has_more: false });
    },
    calls,
    (url) =>
      url.pathname.endsWith("/is_in_chat")
        ? yes({ is_in_chat: true })
        : yes({ external: false, tenant_key: org, name: "群-" + url.pathname.split("/").at(-1) }),
  );
  const recent = () => get("places?view=recent");
  const first = await (await recent()).json<RecentPlaces>();
  expect(first.channels[0].items.map((row) => row.name)).toEqual(["群-oc_a"]);
  calls.length = 0;
  const stable = await (await recent()).text();
  expect((JSON.parse(stable) as RecentPlaces).channels[0].items.map((row) => row.name)).toEqual([
    "群-oc_a",
    "群-oc_b",
  ]);
  expect(await (await recent()).text()).toBe(stable);
  expect(joins).toBe(1);
  expect(calls.some((path) => path.includes("oc_hidden"))).toBe(false);
}, 15000);

it.each(["recent", "search"])(
  "discards the entire %s view if the link is removed at the final identity check",
  async (view) => {
    await reg.setConnectorAdmins(tenant, []);
    const cookie = await directoryWebSession(true);
    await dm(web);
    await seen("oc_unlinked");
    const events: string[] = [];
    provider(() => {
      events.push("group members");
      return members(2);
    });
    await runInDurableObject(reg, (instance) => {
      const proto: typeof instance = Object.getPrototypeOf(instance);
      const hasWebMember = proto.hasWebMember;
      vi.spyOn(proto, "hasWebMember").mockImplementationOnce(async function (
        this: typeof instance,
        tenantId,
        person,
      ) {
        const stillMember = await hasWebMember.call(this, tenantId, person);
        const unlink = await this.personLinkWeb(tenant, token, { kind: "unlink", generation: 1 });
        events.push("final identity check / unlink " + unlink.status);
        return stillMember;
      });
    });
    try {
      const result = await get("places?view=" + view, cookie, true);
      expect(events).toEqual(["group members", "final identity check / unlink 200"]);
      expect([result.status, await result.text()]).toEqual([404, '{"error":"unavailable"}']);
    } finally {
      await runInDurableObject(reg, () => {
        vi.restoreAllMocks();
      });
    }
  },
);

it("returns verified neighbors while retrying an unknown group twice, then continues beyond it", async () => {
  for (const id of ["oc_one", "oc_two", "oc_three"]) await seen(id);
  const [unknown, middle, last] = await runInDurableObject(reg, (_i, s) =>
    s.storage.sql
      .exec<{ owner: string }>("SELECT owner FROM directory_places WHERE tenant=? ORDER BY place", tenant)
      .toArray()
      .map((row) => row.owner.split(":").at(-1)!),
  );
  const calls: string[] = [];
  provider(
    () => members(2),
    calls,
    (url) =>
      url.pathname.includes(unknown)
        ? new Response(null, { status: 503 })
        : url.pathname.endsWith("/is_in_chat")
          ? yes({ is_in_chat: true })
          : yes({ external: false, tenant_key: org, name: "群-" + url.pathname.split("/").at(-1) }),
  );
  const path = "places?view=search&channel=feishu_group";
  for (const step of ["", "&continue=1"]) {
    calls.length = 0;
    const page = await (await get(path + step)).json<PlaceSearch>();
    expect(page.incomplete).toBe(true);
    expect(page.items.map((row) => row.name)).toEqual(["群-" + middle]);
    expect(calls.some((p) => p.includes(unknown))).toBe(true);
  }
  calls.length = 0;
  const advanced = await (await get(path + "&continue=1")).json<PlaceSearch>();
  expect(advanced.incomplete).toBeUndefined();
  expect(advanced.items.map((row) => row.name)).toEqual(["群-" + last]);
  expect(calls.every((p) => p.includes(last))).toBe(true);
  await seen(unknown, member, Date.now());
  const recent = await (await get("places?view=recent")).json<RecentPlaces>();
  expect(recent.incomplete).toBe(true);
  expect(recent.channels[0].items.every((row) => row.name !== "群-" + unknown)).toBe(true);
}, 15000);

function recentProvider(calls: string[], unavailable: boolean) {
  provider(
    () => members(2),
    calls,
    (url) =>
      unavailable && url.pathname.endsWith("/oc_unconfirmed")
        ? new Response(null, { status: 503 })
        : url.pathname.endsWith("/is_in_chat")
          ? yes({ is_in_chat: true })
          : yes({ external: false, tenant_key: org, name: "群-" + url.pathname.split("/").at(-1) }),
  );
}
it("frees a linked viewer's only recent slot on the third read and isolates the cooldown from other readers and events", async () => {
  await reg.setConnectorAdmins(tenant, []);
  await seen("oc_unconfirmed", member, 200);
  await seen("oc_visible", member, 100);
  const cookie = await directoryWebSession(true),
    calls: string[] = [];
  const recent = () => get("places?view=recent", cookie, true);
  recentProvider(calls, true);
  for (let i = 0; i < 2; i++) {
    calls.length = 0;
    const page = await (await recent()).json<RecentPlaces>();
    expect(page.incomplete).toBe(true);
    expect(page.channels[0].items).toEqual([]);
    expect(calls.some((path) => path.includes("oc_unconfirmed"))).toBe(true);
  }
  calls.length = 0;
  const stable = await (await recent()).text();
  const page = JSON.parse(stable) as RecentPlaces;
  expect(page.incomplete).toBe(true);
  expect(page.channels[0].items.map((row) => row.name)).toEqual(["群-oc_visible"]);
  expect(calls.some((path) => path.includes("oc_unconfirmed"))).toBe(false);
  calls.length = 0;
  // This Bearer reader has a different primary identity, even though it shares a seat.
  recentProvider(calls, false);
  const independent = await (await get("places?view=recent")).json<RecentPlaces>();
  expect(independent.incomplete).toBeUndefined();
  expect(independent.channels[0].items.map((row) => row.name)).toContain("群-oc_unconfirmed");
  expect(calls.some((path) => path.includes("oc_unconfirmed"))).toBe(true);
  calls.length = 0;
  await reg.directoryMembership(group("oc_unconfirmed"), realm, "joined", ["ou_joiner"], Date.now());
  expect(await (await recent()).text()).toBe(stable);
  await seen("oc_unconfirmed", { ...member, subject: "ou_writer" }, Date.now());
  expect(await (await recent()).text()).toBe(stable);
  expect(calls.some((path) => path.includes("oc_unconfirmed"))).toBe(false);
}, 20000);

it.each(["search", "presence", "expiry"])(
  "rechecks a cooled recent place after %s",
  async (recovery) => {
    await seen("oc_unconfirmed", member, 200);
    const calls: string[] = [];
    recentProvider(calls, true);
    for (let i = 0; i < 2; i++)
      expect((await (await get("places?view=recent")).json<RecentPlaces>()).incomplete).toBe(true);
    calls.length = 0;
    recentProvider(calls, false);
    if (recovery === "search") {
      const search = await (await get("places?view=search&channel=feishu_group")).json<PlaceSearch>();
      expect(search.items.map((row) => row.name)).toEqual(["群-oc_unconfirmed"]);
    } else if (recovery === "presence") {
      await seen("oc_unconfirmed", member, Date.now());
    } else {
      await runInDurableObject(reg, (_i, s) => {
        s.storage.sql.exec(
          "UPDATE directory_recent_unknowns SET expires=? WHERE tenant=?",
          Date.now() - 1,
          tenant,
        );
      });
    }
    calls.length = 0;
    const fresh = await (await get("places?view=recent")).json<RecentPlaces>();
    expect(fresh.channels[0].items.map((row) => row.name)).toEqual(["群-oc_unconfirmed"]);
    expect(fresh.incomplete).toBeUndefined();
    expect(calls.some((path) => path.includes("oc_unconfirmed"))).toBe(true);
  },
  15000,
);

it("orders recent groups by this viewer's activity even before a denial exists", async () => {
  await seen("oc_a", member, 100);
  await seen("oc_b", member, 50);
  await seen("oc_hidden", member, 10);
  const calls: string[] = [];
  mixedGroups("oc_hidden", calls);
  const first = await (await get("places?view=recent")).text();
  expect(first).toContain("群-oc_a");
  expect(first).toContain("群-oc_b");
  await seen("oc_hidden", { ...member, subject: "ou_other" }, 75);
  expect(await (await get("places?view=recent")).text()).toBe(first);
  expect(calls.some((path) => path.includes("oc_hidden"))).toBe(false);
}, 15000);

it.each([false, true])(
  "lifts only the affected viewer's denial on a new verified presence (linked=%s)",
  async (linked) => {
    await reg.setConnectorAdmins(tenant, []);
    await seen("oc_rejoined");
    const headers = linked ? await directoryWebSession(true) : backend();
    const path = "places?view=recent",
      calls: string[] = [];
    mixedGroups("oc_rejoined", calls);
    const first = await get(path, headers, linked);
    expect((await first.json<RecentPlaces>()).channels[0].items).toEqual([]);
    expect(calls.some((path) => path.includes("oc_rejoined"))).toBe(true);
    await seen("oc_rejoined", { ...member, subject: "ou_unrelated" }, Date.now());
    calls.length = 0;
    namedGroups(calls);
    expect((await (await get(path, headers, linked)).json<RecentPlaces>()).channels[0].items).toEqual([]);
    expect(calls.some((path) => path.includes("oc_rejoined"))).toBe(false);
    await seen("oc_rejoined", member, Date.now());
    const next = await (await get(path, headers, linked)).json<RecentPlaces>();
    expect(next.channels[0].items.map((row) => row.name)).toEqual(["群-oc_rejoined"]);
  },
  15000,
);

it.each([true, false])("lists verified workspace groups and repositories for an unlinked web viewer only with admin standing (admin=%s)", async admin => {
  const cookie = await directoryWebSession(false);
  await reg.setConnectorAdmins(tenant, admin ? [web] : []);
  try {
    await dm(web);
    await repositories("oc_workspace_directory", 1);
    await seen("oc_second_room", { ...member, subject: "ou_other" });
    const calls: string[] = [];
    namedGroups(calls);
    const expected = admin ? ["群-oc_second_room", "群-oc_workspace_directory"] : [];
    const repos = admin ? ["org/repo-00"] : [];
    const recent = await get("places?view=recent&limit=2", cookie, true);
    expect(recent.status).toBe(200);
    const page = await recent.json<RecentPlaces>();
    expect(page.channels.find(ch => ch.channel === "feishu_group")?.items.map(p => p.name)).toEqual(expected);
    expect(page.channels.find(ch => ch.channel === "github")?.items.map(p => p.name)).toEqual(repos);
    expect(page.channels.find(ch => ch.channel === "web")?.items).toHaveLength(1);
    expect(page.incomplete).toBeUndefined();
    for (const [channel, names] of [["feishu_group", expected], ["github", repos]] as const) {
      const search = await get("places?view=search&channel=" + channel, cookie, true);
      expect(search.status).toBe(200);
      expect((await search.json<PlaceSearch>()).items.map(p => p.name).sort()).toEqual(names);
    }
    const full = await get("places", cookie, true);
    expect(full.status).toBe(200);
    const items = (await full.json<Page<Place>>()).items;
    expect(items.filter(p => p.channel === "feishu_group").map(p => p.name).sort()).toEqual(expected);
    expect(items.filter(p => p.channel === "github").map(p => p.name)).toEqual(repos);
    if (!admin) expect(calls).toEqual([]);
    const groupEdges = await runInDurableObject(reg, (_i, state) => state.storage.sql.exec(
      "SELECT 1 FROM directory_people d JOIN directory_places p ON p.place=d.place WHERE d.tenant=? AND d.person=? AND p.channel='feishu_group'",
      tenant, entryKey(web),
    ).toArray());
    expect(groupEdges).toEqual([]);
    const badge = await get("works/badge", cookie, true);
    expect(badge.status).toBe(404);
    expect(await badge.json()).toEqual({error: "unavailable"});
  } finally {
    await reg.setConnectorAdmins(tenant, []);
  }
}, 15000);

it("serves the enabled work badge to an unlinked web admin with no group participation", async () => {
  await pilotRequest();
  const cookie = await directoryWebSession(false, pilotTenant);
  await reg.setConnectorAdmins(pilotTenant, [webSeat]);
  try {
    const response = await exports.default.fetch(new Request(
      "https://agent.test/v1/web/agents/" + pilotTenant + "/works/badge", {headers: cookie},
    ));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({count: 0});
  } finally {
    await reg.setConnectorAdmins(pilotTenant, []);
  }
});

it("orders admin recent groups by personal activity when present and group activity otherwise", async () => {
  const other = { ...member, subject: "ou_another" };
  await seen("oc_own", member, 50);
  await seen("oc_own", other, 200);
  await seen("oc_new", other, 100);
  await seen("oc_old", other, 10);
  namedGroups();
  await reg.setConnectorAdmins(tenant, [member]);
  try {
    const response = await get("places?view=recent", backend(member, "agentAdmin"));
    expect(response.status).toBe(200);
    const page = await response.json<RecentPlaces>();
    expect(page.channels[0].items.map(p => p.name)).toEqual(["群-oc_new", "群-oc_own"]);
  } finally {
    await reg.setConnectorAdmins(tenant, []);
  }
});

it.each(["recent", "search"])("requires a verified group of at most 100 members for admin %s and its bound repositories", async view => {
  await repositories("oc_size_boundary", 1);
  await reg.setConnectorAdmins(tenant, [web]);
  const cookie = await directoryWebSession(false);
  try {
    for (const size of [100, "unknown", 101] as const) {
      provider(() => size === "unknown" ? yes({ items: [] }) : members(size));
      const response = await get("places?view=" + view, cookie, true);
      expect(response.status).toBe(200);
      const page = await response.json<RecentPlaces | PlaceSearch>();
      const rows = "channels" in page ? page.channels.flatMap(ch => ch.items) : page.items;
      expect(rows.map(p => p.channel).sort()).toEqual(size === 100 ? ["feishu_group", "github"] : []);
      expect(page.incomplete).toBe(size === "unknown" ? true : undefined);
    }
  } finally {
    await reg.setConnectorAdmins(tenant, []);
  }
}, 15000);

it("rechecks web admin standing after proving the group and before returning its repository", async () => {
  await repositories("oc_role_changed", 1);
  const cookie = await directoryWebSession(false);
  await reg.setConnectorAdmins(tenant, [web]);
  const events: string[] = [];
  provider(() => {
    events.push("proved member list");
    return members(2);
  });
  await runInDurableObject(reg, (instance) => {
    const proto: typeof instance = Object.getPrototypeOf(instance);
    const hasWebMember = proto.hasWebMember;
    vi.spyOn(proto, "hasWebMember").mockImplementationOnce(async function (
      this: typeof instance,
      tenantId,
      person,
    ) {
      await this.setConnectorAdmins(tenantId, []);
      events.push("revoked admin");
      return hasWebMember.call(this, tenantId, person);
    });
  });
  try {
    const response = await get("places?view=recent", cookie, true);
    expect(events).toEqual(["proved member list", "revoked admin"]);
    expect([response.status, await response.json()]).toEqual([404, {error: "unavailable"}]);
  } finally {
    await runInDurableObject(reg, () => { vi.restoreAllMocks(); });
    await reg.setConnectorAdmins(tenant, []);
  }
});

it("withholds an admin group and its repositories when the internal-chat proof is temporarily unavailable", async () => {
  await seen("oc_admin_unknown");
  await repositories("oc_admin_unknown", 1);
  await reg.setConnectorAdmins(tenant, [member]);
  try {
    provider(
      () => members(2),
      [],
      () => new Response(null, { status: 503 }),
    );
    const response = await get("places?view=recent", backend(member, "agentAdmin"));
    expect(response.status).toBe(200);
    const page = await response.json<RecentPlaces>();
    expect(
      page.channels.filter((p) => p.channel === "feishu_group" || p.channel === "github").map((p) => p.items),
    ).toEqual([[], []]);
  } finally {
    await reg.setConnectorAdmins(tenant, []);
  }
});

it("retries the same unknown membership on Continue before moving beyond its group", async () => {
  await seen("oc_retry");
  const path = "places?view=search&channel=feishu_group";
  provider(() => new Response(null, { status: 503 }));
  expect((await (await get(path)).json<PlaceSearch>()).items).toEqual([]);
  const calls: string[] = [];
  namedGroups(calls);
  expect((await (await get(path + "&continue=1")).json<PlaceSearch>()).items.map((p) => p.name)).toEqual([
    "群-oc_retry",
  ]);
  expect(calls.some((path) => path.includes("oc_retry"))).toBe(true);
});

it("continues beyond a definitive denial even when that viewer's negative is evicted", async () => {
  for (const name of ["oc_one", "oc_two", "oc_three"]) await seen(name);
  const [first, hidden, last] = await runInDurableObject(reg, (_i, s) =>
    s.storage.sql
      .exec<{ owner: string }>("SELECT owner FROM directory_places WHERE tenant=? ORDER BY place", tenant)
      .toArray()
      .map((row) => row.owner.split(":").at(-1)!),
  );
  const path = "places?view=search&channel=feishu_group",
    calls: string[] = [];
  mixedGroups(hidden, calls);
  const admitted = await (await get(path)).json<PlaceSearch>();
  expect(admitted.items.map((row) => row.name)).toEqual(["群-" + first]);
  expect(calls.some((path) => path.includes(hidden))).toBe(true);
  await runInDurableObject(reg, (_i, s) => {
    s.storage.sql.exec("DELETE FROM directory_view_denials WHERE tenant=?", tenant);
  });
  calls.length = 0;
  const next = await (await get(path + "&continue=1")).json<PlaceSearch>();
  expect(next.items.map((row) => row.name)).toEqual(["群-" + last]);
  expect(calls).toHaveLength(3);
  expect(calls.every((path) => path.includes(last))).toBe(true);
}, 10000);

it("searches past the initial group window on one explicit continuation", async () => {
  for (const name of ["oc_first", "oc_second", "oc_third"]) await seen(name);
  const last = await runInDurableObject(
    reg,
    (_i, state) =>
      state.storage.sql
        .exec<{
          owner: string;
        }>("SELECT owner FROM directory_places WHERE tenant=? ORDER BY place DESC LIMIT 1", tenant)
        .one()
        .owner.split(":")
        .at(-1)!,
  );
  const calls: string[] = [];
  namedGroups(calls);
  const path = "places?view=search&q=" + last.toUpperCase();
  const first = await (await get(path)).json<PlaceSearch>();
  expect(first).toEqual({ items: [], canContinue: true, notices: ["large_groups_omitted"] });
  expect(calls).toHaveLength(6);
  calls.length = 0;
  const next = await (await get(path + "&continue=1")).json<PlaceSearch>();
  expect(next.items.map((row) => row.name)).toEqual(["群-" + last]);
  expect(calls).toHaveLength(3);
});

it("paginates only live verified matches and binds their opaque cursor to the query", async () => {
  await seen("oc_many");
  await repositories("oc_many", 3);
  namedGroups();
  const path = "places?view=search&channel=github&q=REPO&limit=1";
  const first = await (await get(path)).json<PlaceSearch>();
  expect(first.items.map((p) => p.name)).toEqual(["org/repo-00"]);
  expect(first.nextCursor).toBeTruthy();
  const cursor = "&cursor=" + first.nextCursor!;
  const next = await (await get(path + cursor)).json<PlaceSearch>();
  expect(next.items.map((p) => p.name)).toEqual(["org/repo-01"]);
  const wrong = await get(path.replace("REPO", "other") + cursor);
  expect(wrong.status).toBe(404);
  expect(await wrong.json()).toEqual({ error: "unavailable" });
  for (const candidate of [cursor, "&cursor=forged"]) {
    const wrongView = await get("places?view=recent" + candidate);
    expect(wrongView.status).toBe(404);
    expect(await wrongView.json()).toEqual({ error: "unavailable" });
  }
  provider(() => yes({ items: [], has_more: false }));
  const revoked = await get(path + cursor);
  expect(revoked.status).toBe(404);
  expect(await revoked.json()).toEqual({ error: "unavailable" });
});

it("finds a repository beyond one parent's bounded source window and enforces input limits", async () => {
  await seen("oc_many");
  await repositories("oc_many", 17);
  namedGroups();
  const path = "places?view=search&channel=github&q=REPO-16";
  expect((await (await get(path)).json<PlaceSearch>()).items).toEqual([]);
  expect((await (await get(path + "&continue=1")).json<PlaceSearch>()).items.map((p) => p.name)).toEqual([
    "org/repo-16",
  ]);
  expect((await get("places?view=search&channel=web&q=" + "e\u0301".repeat(100))).status).toBe(200);
  for (const query of [
    "view=recent&limit=3",
    "view=search&channel=unknown",
    "view=search&q=" + "a".repeat(101),
    "view=search&q=" + "İ".repeat(51),
    "view=search&continue=1&cursor=x",
    "q=old",
  ]) {
    expect((await get("places?" + query)).status).toBe(400);
  }
});

it("shows only this timer's recent recorded firings, once per native turn, within its original audience", async () => {
  const who = { ...web, subject: "web/timer-history" };
  const owner = tenant + ":user:" + who.subject;
  const brain = env.BRAIN.getByName(owner);
  const session = privateSessionKey("web", {});
  await runInDurableObject(brain, async (_agent, state) => {
    const store = new BrainStore(state, "record");
    store.sql.exec("INSERT INTO timers(id,due_at,note,created_at,status,session_key) VALUES('repeat',0,'提醒',1,'done',?)", session);
    store.sql.exec("INSERT INTO timer_where(timer_id,target) VALUES('repeat',?)", JSON.stringify({ connector: "web", address: { session } }));
    const view = { tenant, entry: who, role: "member" } as const;
    const detail = async () => {
      const result = await consoleTimer(env, store, view, "repeat", true);
      if (!result || result === "unavailable") throw Error("Expected timer detail");
      return result.detail;
    };
    expect((await detail()).recentRuns).toEqual([]);
    const fire = (timer: string, n: number, room = session) => {
      const source = timer + ":" + n;
      store.insertEvent({ source: "timer", source_id: source, kind: "timer", session_key: room,
        principal: { kind: "timer", id: timer, explicit: false } });
      const input = store.rows<{ id: number }>("SELECT id FROM inbox WHERE source_id=?", source)[0];
      const turn = store.turns!.from("inbound", String(input.id))!;
      store.sql.exec("UPDATE turn_runs SET decided=? WHERE id=?", n, turn);
      return turn;
    };
    for (let n = 1; n <= 20; n++) fire("repeat", n);
    const first = fire("repeat", 21);
    store.turns!.merge(fire("repeat", 22), first);
    const mixed = fire("repeat", 23);
    store.turns!.merge(fire("another-timer", 24), mixed);
    fire("repeat", 25, "other-session");
    const history = await detail();
    expect(history.lastRun).toBeNull();
    expect(history.recentRuns.map(row => row.at)).toEqual(Array.from({length:18}, (_, i) => 21-i));
    expect(history.recentRuns.every(row => row.run === null)).toBe(true);
    expect(await consoleTimer(env, store, { ...view, entry: { ...who, subject:"someone-else" } }, "repeat", true)).toBeUndefined();
    expect(await consoleTimer(env, store, { ...view, tenant:"another-tenant" }, "repeat", true)).toBeUndefined();
  });
});

it.each(["setter", "peer", "admin", "suspended", "removed", "not enrolled", "finished", "web membership ends", "linked identity ends", "admin role ends"] as const)(
  "stops a visible timer through the web session under current %s standing", async role => {
    const disabled = role === "not enrolled";
    const agent = disabled ? "timer-stop-off" : tenant;
    const application = disabled ? "cli_stop_off" : app;
    const admin = role === "admin" || role === "admin role ends" || disabled;
    if (disabled) {
      await reg.createTenant(agent, "Unenrolled");
      await reg.setFeishuApp(agent, { app_id: application, app_secret: "fixture", transport: "long_connection" });
      await reg.saveFeishuToken(application, "token", Date.now() + 60_000);
    }
    const chat = "oc_web_stop_" + role, scope = agent + ":chat:" + chat, id = "timer-" + role;
    const url = "https://agent.test/v1/web/agents/" + agent;
    const target = JSON.stringify({connector:"feishu", address:{app_id:application, chat_id:chat}});
    const brain = env.BRAIN.getByName(scope);
    const cookie = await directoryWebSession(!admin, agent);
    const setter = role === "peer" ? "ou_other" : member.subject;
    const d = {connector:"feishu",origin:{app_id:application,tenant_key:org},person:setter,place:target,
      repos:[], grants:[], made_from:[], created_at:1};
    await runInDurableObject(brain,(_i,state)=>{
      const s = new BrainStore(state);
      s.sql.exec("INSERT INTO sessions(id,session_key,target,created_at,updated_at) VALUES('home','chat',?,1,1)",target);
      s.sql.exec("INSERT INTO inbox(source,source_id,kind,session_key,principal,text,status,received_at) VALUES('feishu','greeting','message','chat',?,'你好','done',1)",
        JSON.stringify({kind: "human", id: member.subject}));
      for (const timer of [id, "chat-control"]) {
        s.sql.exec("INSERT INTO timers(id,due_at,every_s,note,status,created_at,session_key,delegation) VALUES(?,9999999999999,3600,'提醒','active',1,'chat',?)",timer,JSON.stringify(d));
        s.sql.exec("INSERT INTO timer_where(timer_id,target) VALUES(?,?)",timer,target);
      }
      if (role === "finished") s.sql.exec("UPDATE timers SET status='done',every_s=NULL WHERE id=?", id);
    });
    await reg.indexConsoleTimers(scope,[id],true);
    const [row] = await reg.consoleTimerCandidates(agent,"");
    provider(()=>members(1));
    await reg.setConnectorAdmins(agent, admin ? [{ ...web, realm: agent }] : []);
    const detail = () => exports.default.fetch(new Request(url + "/workflows/" + row.ref, { headers: cookie }));
    const first = await detail();
    expect(first.status).toBe(200);
    const current = await first.json<{etag:string;can:{stop:boolean}}>();
    expect(current.can.stop).toBe(!disabled && role !== "peer" && role !== "finished");
    const stop = (etag:string,ref=row.ref,csrf=true,key="web-stop") => exports.default.fetch(new Request(url+"/timers/"+ref+"/stop",{
      method:"POST",headers:{...cookie,Origin:"https://agent.test","Content-Type":"application/json","If-Match":'"'+etag+'"',...(key && {"Idempotency-Key":key}),...(csrf && {"X-AOA-Web":"1"})},
      body:"{}",
    }));
    if (disabled) {
      const response = await stop(current.etag);
      const unknown = await stop(current.etag, "0".repeat(64));
      expect([response.status, unknown.status]).toEqual([404, 404]);
      expect(await response.json()).toEqual(await unknown.json());
      expect(await brain.consoleStopTimer({ tenant: agent, entry: { ...web, realm: agent }, role: "agentAdmin" }, id, current.etag, "off")).toBe("missing");
      return;
    }
    expect((await stop(current.etag,row.ref,false)).status).toBe(403);
    if (role === "finished") {
      expect((await stop(current.etag)).status).toBe(403);
      await runInDurableObject(brain, (_i, state) => {
        expect(state.storage.sql.exec("SELECT status FROM timers WHERE id=?", id).one().status).toBe("done");
      });
      return;
    }
    if (role === "web membership ends" || role === "linked identity ends" || role === "admin role ends") {
      // The opening detail and route authentication succeed. The last Registry read observes the new standing.
      const webMember = vi.spyOn(Registry.prototype, "hasWebMember");
      const links = vi.spyOn(Registry.prototype, "viewerLinkResult");
      const admins = vi.spyOn(Registry.prototype, "isConnectorAdmin");
      webMember.mockImplementationOnce(async () => {
        if (role === "linked identity ends") links.mockResolvedValue({ link: null });
        if (role === "admin role ends") admins.mockResolvedValue(false);
        return role !== "web membership ends";
      });
      try {
        expect((await stop(current.etag)).status).toBe(role === "admin role ends" ? 403 : 404);
        expect(webMember).toHaveBeenCalled();
        await runInDurableObject(brain, (_i, state) => {
          expect(state.storage.sql.exec("SELECT status FROM timers WHERE id=?", id).one().status).toBe("active");
          expect(state.storage.sql.exec("SELECT id FROM outbox WHERE idem LIKE 'console-timer-stop:%'").toArray()).toEqual([]);
        });
      } finally {
        webMember.mockRestore();
        links.mockRestore();
        admins.mockRestore();
      }
      return;
    }
    if (role === "suspended") provider(()=>members(1),[],undefined,()=>yes({
      user:{open_id:member.subject, tenant_key:org, name:"测试成员", status:{is_activated:false,is_resigned:true}},
    }));
    if (role === "removed") provider(()=>members(0));
    if (role === "peer" || role === "removed" || role === "suspended") {
      expect((await stop(current.etag)).status).toBe(role === "peer" ? 403 : 404);
      return;
    }
    // An index entry in another tenant cannot be resolved under this session.
    const other = tenant+"-foreign:chat:elsewhere";
    await reg.indexConsoleTimers(other,[id],true);
    const [foreign] = await reg.consoleTimerCandidates(tenant+"-foreign","");
    const hidden = await stop(current.etag,foreign.ref), unknown = await stop(current.etag,"0".repeat(64));
    expect(hidden.status).toBe(404);
    expect(unknown.status).toBe(404);
    expect(await hidden.json()).toEqual(await unknown.json());
    expect((await stop(current.etag, row.ref, true, "")).status).toBe(428);
    // A malformed stop is refused the same way for an unknown or foreign timer, so it reveals nothing.
    expect((await stop(current.etag, "0".repeat(64), true, "")).status).toBe(428);
    expect((await stop(current.etag, foreign.ref, true, "")).status).toBe(428);
    expect((await stop("0".repeat(64))).status).toBe(412);
    const control = await runInDurableObject(brain, (_i,state) => {
      const store = new BrainStore(state);
      return cancelTimer(store, "chat-control");
    });
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await stop(current.etag);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({status:"stopped",receipt:{ok:true,cancelled:control}});
    }
    expect((await stop("0".repeat(64))).status).toBe(409);
    expect((await stop(current.etag, row.ref, true, "fresh-key")).status).toBe(403);
    expect(await (await detail()).json()).toMatchObject({status:"stopped",can:{stop:false}});
    await runInDurableObject(brain, (_i,state)=>{
      const s = new BrainStore(state);
      expect(s.rows<{detail:string}>("SELECT detail FROM audit WHERE action='timer.stopped'").map(r=>JSON.parse(r.detail))).toEqual([
        expect.objectContaining({timer:id,via:"web",role,actor:web})]);
      const label = role === "admin" ? "管理员" : "测试成员";
      expect(s.rows<{detail: string}>("SELECT detail FROM audit WHERE action='timer.stopped'").map(r => JSON.parse(r.detail).actorLabel)).toEqual([label]);
      expect(s.rows("SELECT target,text FROM outbox WHERE idem LIKE 'console-timer-stop:%'")).toEqual([
        {target, text: "这个定时已从工作台停止，操作人：" + label + "。"},
      ]);
    });
  },15000);

it("preserves the granted basis when a different read needs confirmation in its original place", async () => {
  const chat = "oc_fixture_basis", id = "fixture-basis", repo = "fixture/report";
  const target = JSON.stringify({ connector: "feishu", address: { app_id: app, chat_id: chat } });
  const item = { repo, repo_id: 79, setter: member.subject, place: target, actions: ["read"] as ["read"] };
  const saved = { ...item, basis: { kind: "personal", account: 1234, generation: 1, mark: "fixture" } };
  const delegation = { connector: "feishu", origin: { app_id: app, tenant_key: org }, person: member.subject,
    place: target, repos: [repo], grants: [saved], made_from: [], created_at: 10 };
  await runInDurableObject(env.BRAIN.getByName(group(chat)), (_i, state) => {
    const store = new BrainStore(state);
    store.sql.exec("INSERT INTO timers(id,due_at,every_s,note,status,created_at,session_key,delegation) VALUES(?,100,60,'fixture','active',10,'chat',?)",
      id, JSON.stringify(delegation));
    expect(confirmConsoleItem(store, id, { ...item, basis: { kind: "anonymous" } })).toBe(false);
    expect(JSON.parse(store.rows<{delegation:string}>("SELECT delegation FROM timers WHERE id=?", id)[0].delegation).grants).toEqual([saved]);
  });
});

it("lists existing timers, verifies the original place, and resumes just the setter's chosen repository", async () => {
  const chat="oc_fixture_timer_read", owner=group(chat), brain=env.BRAIN.getByName(owner);
  const id="tmr_fixture_read", target=JSON.stringify({connector:"feishu",address:{app_id:app,chat_id:chat}});
  const other={...member,subject:"ou_other"};
  const repo="fixture/public-timer", hidden="fixture/hidden-timer";
  const confirmed = {repo,repo_id:79,basis:{kind:"anonymous"},setter:member.subject,place:target,actions:["read"]};
  const delegation={connector:"feishu",origin:{app_id:app,tenant_key:org},person:member.subject,place:target,
    repos:[repo,hidden],grants:[confirmed],legacy:true,made_from:[],created_at:10,tools:["github_api"],actions:["read","say"]};
  await runInDurableObject(brain,(_i,state)=>{
    const s=new BrainStore(state);
    s.sql.exec("INSERT OR IGNORE INTO sessions(id,session_key,target,created_at,updated_at) VALUES(?,'chat',?,1,1)","session-"+id,target);
    s.sql.exec("INSERT INTO timers(id,due_at,every_s,note,status,created_at,session_key,delegation) VALUES(?, ?,3600,'共同看到的任务','active',10,'chat',?)",id,Date.now()+86400000,JSON.stringify(delegation));
    s.sql.exec("INSERT INTO timer_where(timer_id,target) VALUES(?,?)",id,target);
    s.setMeta("reminder_pause:"+id+":"+repo,JSON.stringify({why:"cannot read it now",source:"repository",at:100}));
  });
  await reg.noteScope(owner);
  await reg.indexConsoleTimers(owner,[id],true);
  let present=true, repoId=79, uncertain=false;
  const calls:string[]=[];
  provider(()=>uncertain ? new Response("",{status:503}) : yes({items:present ? [member,other].map(m=>({member_id:m.subject})) : [],has_more:false}),calls);
  const chatFetch=globalThis.fetch;
  vi.stubGlobal("fetch",async (input:RequestInfo|URL, init?:RequestInit)=>{
    const u=new URL(input instanceof Request ? input.url : input.toString());
    if (u.host==="api.github.com") { calls.push("github"); return u.pathname==="/repos/"+repo ? Response.json({id:repoId,full_name:repo,private:false,visibility:"public"}) : new Response("",{status:404}); }
    return chatFetch(input,init);
  });
  const listing=await (await get("workflows?kind=timer")).json<any>();
  const membership = calls.findIndex(path => path.endsWith("/members"));
  expect(membership).toBeGreaterThanOrEqual(0);
  expect(calls.indexOf("github")).toBeGreaterThan(membership);
  const listed=listing.items.find((r:any)=>r.id===id);
  expect(listed).toMatchObject({kind:"timer",name:"共同看到的任务",isSetter:true,read:{totalCount:1,pausedCount:1,incomplete:true}});
  const path="workflows/"+listed.detailRef;
  const read=async(who=member)=>await (await get(path,backend(who))).json<any>();
  const initial=await read(), peer=await read(other);
  expect(initial.read).toMatchObject({incomplete:true,repositories:[{repo,resume:{basis:"public",repoId:79}}]});
  expect(peer).toMatchObject({name:initial.name,isSetter:false,read:{incomplete:true,repositories:[{repo,resume:null}]}});
  expect(JSON.stringify([initial,peer,listed])).not.toContain(hidden);
  const post=(actor=member, tag=initial.etag,key="recover-1")=>exports.default.fetch(new Request("https://agent.test/v1/agents/"+tenant+"/"+path+
    "/timer-reads/"+initial.read.repositories[0].resume.itemRef+"/resume",{method:"POST",headers:{...backend(actor),"If-Match":'"'+tag+'"',"Idempotency-Key":key},body:"{}"}));
  expect((await post(other)).status).toBe(403);
  const cookie = await directoryWebSession(true);
  const linked = await (await get(path,cookie,true)).json<any>();
  expect(linked).toMatchObject({isSetter:false,read:{repositories:[{repo,resume:null}]}});
  expect(linked).toMatchObject({attention:"viewer",read:{repositories:[{next:"request_prompt"}]}});
  expect(initial).toMatchObject({attention:"viewer",read:{repositories:[{next:"resume_here"}]}});
  expect(peer).toMatchObject({attention:"other",read:{repositories:[{next:"wait_for_other"}]}});
  const linkedList=await (await get("workflows?kind=timer",cookie,true)).json<any>();
  expect(linkedList.items.find((row:any)=>row.id===id)).toMatchObject({attention:"viewer",isSetter:false});
  const linkedPost = await exports.default.fetch(new Request("https://agent.test/v1/web/agents/"+tenant+"/"+path+
    "/timer-reads/"+initial.read.repositories[0].resume.itemRef+"/resume", {method:"POST",headers:{...cookie,Origin:"https://agent.test",
      "X-AOA-Web":"1","Content-Type":"application/json","If-Match":'"'+linked.etag+'"',"Idempotency-Key":"linked"},body:"{}"}));
  expect(linkedPost.status).toBe(403);
  await runInDurableObject(brain,(_i,state)=>new BrainStore(state).setMeta("reminder_pause:"+id+":"+hidden,
    JSON.stringify({why:"name moved",at:20})));
  const afterHiddenChange = await read();
  expect(afterHiddenChange.etag).toBe(initial.etag);
  expect(afterHiddenChange.read).toEqual(initial.read);
  expect(afterHiddenChange.read).not.toHaveProperty("hiddenCount");
  const requestPrompt=(tag=linked.etag,key="linked-prompt") => exports.default.fetch(new Request(
    "https://agent.test/v1/web/agents/"+tenant+"/"+path+"/timer-reads/"+linked.read.repositories[0].itemRef+"/request-prompt",
    {method:"POST",headers:{...cookie,Origin:"https://agent.test","X-AOA-Web":"1","Content-Type":"application/json",
      "If-Match":'"'+tag+'"',"Idempotency-Key":key},body:"{}"}));
  expect((await requestPrompt()).status).toBe(202);
  expect((await requestPrompt()).status).toBe(202);
  const pendingView=await (await get(path,cookie,true)).json<any>();
  const perItem=await requestPrompt(pendingView.etag,"another-key");
  expect(perItem.status).toBe(429);
  expect(Number(perItem.headers.get("Retry-After"))).toBeGreaterThan(55);
  expect(Number(perItem.headers.get("Retry-After"))).toBeLessThanOrEqual(60);
  await runInDurableObject(brain,(_i,state)=>{
    const store=new BrainStore(state), rateKey="timer_prompt_rate:session-"+id;
    const recent=JSON.parse(store.meta(rateKey)!);
    const others=[1,2,3,4].map(i=>({timer:"prior",repo:"private-fixture-"+i,at:Date.now()-120_000}));
    store.setMeta(rateKey,JSON.stringify([...others,...recent]));
  });
  const perConversation=await requestPrompt(pendingView.etag,"hourly-limit");
  expect(perConversation.status).toBe(429);
  expect(Number(perConversation.headers.get("Retry-After"))).toBeGreaterThan(3475);
  expect(Number(perConversation.headers.get("Retry-After"))).toBeLessThanOrEqual(3480);
  const notice=await runInDurableObject(brain,(_i,state)=>{
    const store=new BrainStore(state);
    expect(JSON.parse(store.rows<{delegation:string}>("SELECT delegation FROM timers WHERE id=?",id)[0].delegation).grants).toEqual([confirmed]);
    const queued=pendings(store).filter(p=>p.timer===id && p.state==="asked");
    expect(queued).toHaveLength(1);
    delivered(store,noticeIdem(queued[0].id),"feishu:message:fixture",Date.now());
    return queued[0].id;
  });
  const linkedWithNotice=async ()=>(await (await get(path,cookie,true)).json<any>()).read.repositories[0];
  expect(await linkedWithNotice()).toMatchObject({next:"reply_to_prompt",promptExpiresAt:expect.any(Number),resume:null});
  await runInDurableObject(brain,(_i,state)=>state.storage.sql.exec(
    "UPDATE meta SET value=json_set(value,'$.delivered.at',?) WHERE key=?",Date.now()-CONFIRM_FOR_MS-1,noticeIdem(notice)).toArray());
  expect(await linkedWithNotice()).toMatchObject({next:"request_prompt"});
  await runInDurableObject(brain,(_i,state)=>state.storage.sql.exec("DELETE FROM meta WHERE key=?",noticeIdem(notice)).toArray());
  uncertain=true;
  calls.length = 0;
  const partial=await get("workflows?kind=timer");
  expect(partial.status).toBe(200);
  expect(await partial.json()).toMatchObject({items:[],incomplete:true});
  expect(calls).not.toContain("github");
  expect((await get(path)).status).toBe(503);
  uncertain=false;
  repoId=80;
  expect((await post()).status).toBe(412);
  repoId=79;
  present=false;
  expect((await post()).status).toBe(404);
  expect((await get(path)).status).toBe(404);
  present=true;
  expect((await post(member,"0".repeat(64))).status).toBe(412);
  expect(await (await post()).json()).toEqual({state:"resumed"});
  expect(await (await post()).json()).toEqual({state:"resumed"});
  expect((await post(member,"0".repeat(64))).status).toBe(409);
  expect(await read()).toMatchObject({attention:null,read:{state:"normal",totalCount:1,pausedCount:0,incomplete:true}});
  const grants=await runInDurableObject(brain,(_i,state)=>JSON.parse(state.storage.sql.exec<{delegation:string}>("SELECT delegation FROM timers WHERE id=?",id).one().delegation));
  expect(grants.grants.map((g:any)=>g.repo)).toEqual([repo]);
  expect(grants.legacy).toBe(true);
},20000);

it("bounds legacy timer indexing to two owner pages per alarm and persists a partial owner's cursor", async () => {
  const isolated = tenant+"-old-timers";
  const scopes = ["a","b","c"].map(id => isolated+":user:"+id);
  for (const scope of scopes) {
    await reg.noteScope(scope);
    await runInDurableObject(env.BRAIN.getByName(scope),(_,s)=>{
      for (let i=0;i<65;i++) s.storage.sql.exec(
        "INSERT INTO timers(id,due_at,note,created_at,session_key) VALUES(?,1,'fixture',1,'session')", "old-"+String(i).padStart(2,"0"));
    });
  }
  expect(await reg.scheduleTimerBackfill(isolated)).toBe(true);
  const count = () => runInDurableObject(reg,(_,s)=>s.storage.sql.exec<{n:number}>(
    "SELECT count(*) AS n FROM console_timer_refs WHERE tenant=?",isolated).one().n);
  expect(await count()).toBe(0);
  const tick = () => runInDurableObject(reg,async(instance,s)=>{
    s.storage.sql.exec("UPDATE console_timer_backfill SET due=0 WHERE tenant=?",isolated);
    s.storage.sql.exec("UPDATE console_timer_scan_progress SET retry=0 WHERE scope LIKE ?",isolated+":%");
    await instance.alarm();
  });
  await tick();
  expect(await count()).toBe(128);
  for(let i=0;i<4;i++) await tick();
  expect(await count()).toBe(195);
  expect(await reg.scheduleTimerBackfill(isolated)).toBe(false);
});

it.each([1, 2])("checks two timer candidates and pages past %i groups the viewer has left", async (left) => {
  for (let i=0;i<4;i++) {
    const chat = `oc_page_timer_${left}_${i}`, scope = group(chat), id = "tmr_page_" + i;
    const target=JSON.stringify({connector:"feishu",address:{app_id:app,chat_id:chat}});
    const d={connector:"feishu",person:member.subject,origin:{app_id:app,tenant_key:org},
      place:target,created_at:1,repos:[],grants:[],made_from:[]};
    await runInDurableObject(env.BRAIN.getByName(scope),(_,state)=>{
      const sql=state.storage.sql;
      sql.exec("INSERT INTO timers(id,due_at,note,created_at,session_key,delegation) VALUES(?,100,'fixture',1,'chat',?)",id,JSON.stringify(d));
      sql.exec("INSERT INTO timer_where(timer_id,target) VALUES(?,?)",id,target);
    });
    await reg.indexConsoleTimers(scope,[id],true);
  }
  const candidates = await reg.consoleTimerCandidates(tenant, "");
  const formerGroups = candidates.slice(0, left).map((c) => c.scope.split(":").at(-1)!);
  const calls:string[]=[];
  provider(url => members(formerGroups.some((id) => url.pathname.includes(id)) ? 0 : 2), calls);
  const page=await (await get("workflows?kind=timer")).json<any>();
  expect(page.items).toHaveLength(2 - left);
  expect(page.nextCursor).toBeTruthy();
  expect(calls.filter(path=>path.endsWith("/members"))).toHaveLength(2);
  const next=await (await get("workflows?kind=timer&cursor="+encodeURIComponent(page.nextCursor))).json<any>();
  expect(next.items).toHaveLength(2);
  expect(next.nextCursor).toBeUndefined();
  expect(calls.filter(path=>path.endsWith("/members"))).toHaveLength(4);
});

it.each(["recover","abandon"] as const)("reports the state of a failing legacy timer scan: %s", async (outcome) => {
  const isolated=tenant+"-failed-"+outcome, scope=isolated+":user:old", id="tmr_fixture_failed_scan";
  const key=(await reg.createTenant(isolated,"Scan fixture")).api_key;
  const read=async(kind:string)=> (await exports.default.fetch(new Request("https://agent.test/v1/agents/"+isolated+"/workflows?kind="+kind,
    {headers:{Authorization:"Bearer "+key,"X-Aoa-Viewer":JSON.stringify({entry:{issuer:"web",realm:isolated,subject:"web/test"}})}}))).json<any>();
  expect(await read("timer")).toEqual({items:[]});
  await reg.noteScope(scope);
  await runInDurableObject(env.BRAIN.getByName(scope),(_,state)=>state.storage.sql.exec(
    "INSERT INTO timers(id,due_at,note,created_at,session_key) VALUES(?,1,'test',1,'session')",id).toArray());
  await runInDurableObject(reg,(_,s)=>s.storage.sql.exec(
    "CREATE TRIGGER unavailable_timer_fixture BEFORE INSERT ON console_timer_refs WHEN NEW.timer='tmr_fixture_failed_scan' BEGIN SELECT RAISE(ABORT,'fixture temporarily unavailable'); END;").toArray());
  try {
    expect(await read("timer")).toEqual({items:[],incomplete:true});
    expect(await read("workflow")).toEqual({items:[]});
    const tick=()=>runInDurableObject(reg,async(instance,s)=>{
      s.storage.sql.exec("UPDATE console_timer_backfill SET due=0 WHERE tenant=?",isolated);
      s.storage.sql.exec("UPDATE console_timer_scan_progress SET retry=0 WHERE scope=?",scope);
      await instance.alarm();
    });
    const progress=()=>runInDurableObject(reg,(_,s)=>s.storage.sql.exec<{attempts:number;first_failed_at:number;abandoned_at:number|null;retry:number|null}>(
      "SELECT f.*,p.retry FROM console_timer_scan_failures f LEFT JOIN console_timer_scan_progress p USING(scope) WHERE f.scope=?",scope).toArray()[0]);
    for (let i=0;i<3;i++) {
      const before=Date.now();
      await tick();
      const failure=await progress();
      expect(failure).toMatchObject({attempts:i+1,abandoned_at:null});
      expect(failure.retry).toBeGreaterThanOrEqual(before+60_000*2**i);
    }
    expect(await read("timer")).toEqual({items:[],incomplete:true});
    if (outcome==="recover") {
      await runInDurableObject(reg,(_,s)=>s.storage.sql.exec("DROP TRIGGER unavailable_timer_fixture").toArray());
      await tick();
      expect(await reg.consoleTimerCandidates(isolated,"")).toMatchObject([{scope,timer:id}]);
      expect(await progress()).toBeUndefined();
      expect(await reg.scheduleTimerBackfill(isolated)).toBe(false);
    } else {
      await runInDurableObject(reg,(_,s)=>s.storage.sql.exec(
        "UPDATE console_timer_scan_failures SET first_failed_at=?,attempts=10 WHERE scope=?",Date.now()-23*3_600_000,scope).toArray());
      const before=Date.now();
      await tick();
      expect((await progress()).retry).toBeGreaterThanOrEqual(before+6*3_600_000);
      await runInDurableObject(reg,(_,s)=>s.storage.sql.exec(
        "UPDATE console_timer_scan_failures SET first_failed_at=first_failed_at-3600001 WHERE scope=?",scope).toArray());
      await tick();
      const abandoned=await progress();
      expect(abandoned).toMatchObject({attempts:12,abandoned_at:expect.any(Number),retry:0});
      expect(await read("timer")).toEqual({items:[],incomplete:true});
      expect(await read("workflow")).toEqual({items:[]});
      const queued=()=>runInDurableObject(reg,(_,s)=>s.storage.sql.exec(
        "SELECT 1 FROM console_timer_backfill WHERE tenant=?",isolated).toArray().length);
      expect(await queued()).toBe(0);
      await reg.indexConsoleTimers(scope,["published-separately"]);
      expect(await reg.scheduleTimerBackfill(isolated)).toBe(true);
      expect(await queued()).toBe(0);
      await reg.noteScope(scope);
      expect(await queued()).toBe(1);
      await tick();
      expect(await progress()).toMatchObject({attempts:13,abandoned_at:abandoned.abandoned_at,first_failed_at:abandoned.first_failed_at});
      await reg.noteScope(scope);
      expect(await queued()).toBe(0);
      expect(await reg.scheduleTimerBackfill(isolated)).toBe(true);
      await runInDurableObject(reg,(_,s)=>{
        s.storage.sql.exec("DROP TRIGGER unavailable_timer_fixture");
        s.storage.sql.exec("UPDATE console_timer_scan_failures SET last_recovery_at=last_recovery_at-3600001 WHERE scope=?",scope);
      });
      await runInDurableObject(env.BRAIN.getByName(scope),(_,state)=>{
        for (let n=0;n<64;n++) state.storage.sql.exec("INSERT INTO timers(id,due_at,note,created_at,session_key) VALUES(?,1,'test',1,'session')","a-legacy-"+n);
      });
      await reg.noteScope(scope);
      await tick();
      expect(await progress()).toMatchObject({abandoned_at:abandoned.abandoned_at});
      expect(await reg.scheduleTimerBackfill(isolated)).toBe(true);
      await tick();
      expect(await reg.scheduleTimerBackfill(isolated)).toBe(false);
      expect(await progress()).toBeUndefined();
      expect(await runInDurableObject(reg,(_,s)=>s.storage.sql.exec<{n:number}>(
        "SELECT count(*) AS n FROM console_timer_refs WHERE scope=?",scope).one().n)).toBe(66);
    }
  } finally {
    await runInDurableObject(reg,(_,s)=>s.storage.sql.exec("DROP TRIGGER IF EXISTS unavailable_timer_fixture").toArray());
  }
});

it("keeps issued place handles alive for 24h with sliding renewal after live proof and still refuses expired or revoked handles", async () => {
  await seen("oc_sliding");
  provider(() => members(3));
  const list = await (await get("places")).json<PlacesPage>();
  const place = list.items.find((item) => item.channel === "feishu_group")!;
  const readExpiry = () =>
    runInDurableObject(
      reg,
      (_i, s) =>
        s.storage.sql
          .exec<{ expires: number }>("SELECT expires FROM directory_handles WHERE tenant=? AND handle=?", tenant, place.id)
          .toArray()[0]?.expires,
    );
  const initialExpiry = await readExpiry();
  expect(initialExpiry).toBeGreaterThan(Date.now() + 23 * 60 * 60_000);

  // Backdate to 1 minute remaining; an authorized read slides the handle's expiry forward again.
  const nearlyExpired = Date.now() + 60_000;
  await runInDurableObject(
    reg,
    (_i, s) => void s.storage.sql.exec("UPDATE directory_handles SET expires=? WHERE tenant=? AND handle=?", nearlyExpired, tenant, place.id),
  );
  const renewed = await get("bindings?place=" + place.id);
  expect(renewed.status).toBe(200);
  expect(await readExpiry()).toBeGreaterThan(Date.now() + 23 * 60 * 60_000);

  // Once expired, resolve() refuses with 404 and does not renew the handle.
  await runInDurableObject(
    reg,
    (_i, s) => void s.storage.sql.exec("UPDATE directory_handles SET expires=? WHERE tenant=? AND handle=?", Date.now() - 1, tenant, place.id),
  );
  const stale = await get("bindings?place=" + place.id);
  expect([stale.status, await stale.json()]).toEqual([404, { error: "unavailable" }]);
  expect(await readExpiry()).toBeLessThan(Date.now());

  // Re-issue, then lose membership: refusal deletes the handle immediately.
  const refreshed = await (await get("places")).json<PlacesPage>();
  const freshId = refreshed.items.find((item) => item.channel === "feishu_group")!.id;
  expect(freshId).toBe(place.id);
  provider(() => yes({ items: [{ member_id: "ou_other" }], has_more: false, page_token: "" }));
  const denied = await get("bindings?place=" + freshId);
  expect([denied.status, await denied.json()]).toEqual([404, { error: "unavailable" }]);
  expect(await readExpiry()).toBeUndefined();
});

it("returns 503 for transient Feishu outage on a valid issued handle while forged or unlinked handles stay 404", async () => {
  await reg.setConnectorAdmins(tenant, []);
  await seen("oc_flaky");
  const cookie = await directoryWebSession(true);
  provider(() => members(3));
  const list = await (await get("places", cookie, true)).json<PlacesPage>();
  const place = list.items.find((item) => item.channel === "feishu_group")!;
  const beforeExpiry = await runInDurableObject(
    reg,
    (_i, s) =>
      s.storage.sql
        .exec<{ expires: number }>("SELECT expires FROM directory_handles WHERE tenant=? AND handle=?", tenant, place.id)
        .one().expires,
  );
  const backdated = Date.now() + 60_000;
  await runInDurableObject(
    reg,
    (_i, s) => void s.storage.sql.exec("UPDATE directory_handles SET expires=? WHERE tenant=? AND handle=?", backdated, tenant, place.id),
  );
  expect(beforeExpiry).toBeGreaterThan(backdated);

  const calls: string[] = [];
  provider(() => new Response(null, { status: 503 }), calls);
  const transient = await get("bindings?place=" + place.id, cookie, true);
  expect([transient.status, await transient.json()]).toEqual([503, { error: "temporarily_unavailable" }]);
  // A transient 503 neither deletes nor extends the handle.
  const afterExpiry = await runInDurableObject(
    reg,
    (_i, s) =>
      s.storage.sql
        .exec<{ expires: number }>("SELECT expires FROM directory_handles WHERE tenant=? AND handle=?", tenant, place.id)
        .toArray()[0]?.expires,
  );
  expect(afterExpiry).toBe(backdated);

  // Forged UUID still returns 404 without probing any chat endpoint.
  const beforeCalls = calls.length;
  const forged = await get("bindings?place=" + crypto.randomUUID(), cookie, true);
  expect([forged.status, await forged.json()]).toEqual([404, { error: "unavailable" }]);
  expect(calls.slice(beforeCalls).some((path) => path.includes("/chats/"))).toBe(false);

  // Unlinked viewer loses handle resolution and gets 404 even while Feishu is returning 503.
  await runInDurableObject(
    reg,
    (_i, s) => void s.storage.sql.exec("DELETE FROM person_links WHERE tenant=?", tenant),
  );
  const unlinked = await get("bindings?place=" + place.id, cookie, true);
  expect([unlinked.status, await unlinked.json()]).toEqual([404, { error: "unavailable" }]);
});
