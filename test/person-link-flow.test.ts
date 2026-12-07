import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import { viewerLinkLookup, liveLinkGeneration } from "../src/person-links/lookup";
import { privateSessionKey } from "../src/events";
import { linkCodes } from "../src/person-links/flow-types";
import { liveChatName } from "../src/person-links/directory";
import { chatEntry } from "../src/person-links/types";
import { reg, member, request } from "./web-session";

import { browser, identityPath, dbRows, setup } from "./person-link-fixture";
const bindings = env as unknown as Env;
const other = "identity-other";
it("has no link storage, RPC, or mutation when the agent is outside the flag", async () => {
  const web = await browser("identity-off");
  const off = await request(identityPath("identity-off"), undefined, web.cookie);
  expect(await off.json()).toEqual({ linking: "unavailable", link: { state: "none" }, linked_entry_kinds: [] });
  expect((await request(identityPath("identity-off") + "/code", {}, web.cookie)).status).toBe(404);
  expect(await viewerLinkLookup({} as Env)("identity-off", web.entry)).toBeNull();
  expect(await reg().lookupViewerLink("identity-off", web.entry)).toBeNull();
  const offDirectory = vi.fn(() => {
    throw new Error("directory accessed while connector disabled");
  });
  const disabledProvider = {
    CONNECTORS_OFF: "feishu",
    get REGISTRY() {
      return offDirectory();
    },
  } as unknown as Env;
  expect(await liveChatName(disabledProvider, { app: "cli_off", org: "demo", subject: "ou_off" })).toBeNull();
  expect(offDirectory).not.toHaveBeenCalled();
  expect(await dbRows("SELECT name FROM sqlite_master WHERE name LIKE 'person_link%'")).toEqual([]);
});
it("continues to accept the original private identity link when public authorization cards are enabled", async () => {
  const flag = env.PUBLIC_AUTH_CARD;
  Object.assign(env, { PUBLIC_AUTH_CARD: "on" });
  try {
    const { web, dm, base, issue } = await setup("identity-pilot");
    const a = await issue(web.cookie);
    await dm("/link " + a.code);
    await runDurableObjectAlarm(reg());
    await dm("/link confirm " + a.attempt);
    expect((await request(base() + "/confirm", { attempt: a.attempt }, web.cookie)).status).toBe(200);
    expect(await (await request(base(), undefined, web.cookie)).json()).toMatchObject({ link: { state: "linked" } });
  } finally { Object.assign(env, { PUBLIC_AUTH_CARD: flag }); }
});
it("links through the signed DM before browser confirmation, keeps the workflow private and fences a stale unlink", async () => {
  const { web, dm, sends, directory, who, peer, base, issue, tenant } = await setup("identity-pilot"),
    w = web.cookie;
  const a = await issue(w),
    status = () => request(base(), undefined, w);
  const challenge = () => request(base() + "/challenge?attempt=" + a.attempt, undefined, w);
  expect(a.code).toMatch(/^[A-Z2-9]{4}(-[A-Z2-9]{4}){2}$/);
  expect(await (await status()).json()).toMatchObject({
    link: { state: "pending", expires_at: a.expires_at },
    linked_entry_kinds: [],
  });
  const first = crypto.randomUUID();
  await dm("/link " + a.code, who, { id: first });
  await dm("/link " + a.code, who, { id: first });
  expect(await (await challenge()).json()).toEqual({
    state: "waiting",
    attempt: a.attempt,
    expires_at: a.expires_at,
  });
  expect((await request(base() + "/confirm", { attempt: a.attempt }, w)).status).toBe(409);
  await runDurableObjectAlarm(reg());
  await dm("/link confirm " + a.attempt, peer);
  expect(await (await challenge()).json()).not.toHaveProperty("display_name");
  await dm("/link confirm " + a.attempt);
  expect(await (await challenge()).json()).toMatchObject({
    state: "awaiting_browser",
    display_name: directory.name,
  });
  const second = await member(web.sub, web.email);
  expect((await request(base() + "/confirm", { attempt: a.attempt }, second)).status).toBe(404);
  const confirm = () => request(base() + "/confirm", { attempt: a.attempt }, w);
  const results = await Promise.all([confirm(), confirm()]);
  expect(results.map((r) => r.status)).toEqual([200, 200]);
  const s = await status(),
    generation = Number(s.headers.get("etag")!.replaceAll('"', ""));
  expect(await s.json()).toEqual({
    linking: "available",
    link: { state: "linked", display_name: directory.name, linked_at:expect.any(Number) },
    linked_entry_kinds: ["feishu"],
  });
  expect(await viewerLinkLookup(bindings)(tenant, web.entry)).toEqual({ entry: chatEntry(who), generation });
  expect(await viewerLinkLookup(bindings)(tenant, chatEntry(who))).toEqual({ entry: web.entry, generation });
  directory.active = false;
  expect(await liveLinkGeneration(bindings, tenant, web.entry)).toBeNull();
  directory.active = true;
  expect((await request(base() + "/admin", undefined, w)).status).toBe(404);
  await reg().setConnectorAdmins(tenant, [chatEntry(who)]);
  const listing = (await (await request(base() + "/admin", undefined, w)).json()) as { links: { link: string }[] };
  expect(listing).toMatchObject({ links: [{ generation, web_label: web.email, chat_label: directory.name }] });
  await runDurableObjectAlarm(reg());
  expect(sends.some((s) => s.to === who.subject && s.text.includes("/link unlink " + generation))).toBe(true);
  const brain = bindings.BRAIN.getByName(tenant + ":user:" + web.entry.subject);
  await runDurableObjectAlarm(brain);
  const history = (await (await request("web/agents/" + tenant + "/messages", undefined, w)).json()) as {
    messages: { text: string }[];
  };
  expect(history.messages.map((m) => m.text)).toContainEqual(expect.stringContaining("设置 › 账号"));
  expect((await request(base() + "/admin/remove", { generation }, w)).status).toBe(400);
  await request(base() + "/admin/remove", { generation, link: crypto.randomUUID() }, w);
  expect(await liveLinkGeneration(bindings, tenant, web.entry)).toBe(generation);
  const removed = await request(base() + "/admin/remove", { generation, link: listing.links[0].link }, w);
  expect(removed.status).toBe(200);
  expect(await liveLinkGeneration(bindings, tenant, web.entry)).toBeNull();
  expect((await request(base() + "/admin", undefined, w)).status).toBe(404);
  expect(await dbRows("SELECT action FROM person_link_audit ORDER BY seq")).toEqual([
    { action: "linked" },
    { action: "removed" },
  ]);
  const b = await issue(w);
  await dm("/link " + b.code);
  await runDurableObjectAlarm(reg());
  await dm("确认");
  const relink = await request(base() + "/confirm", { attempt: b.attempt }, w);
  expect(relink.status).toBe(200);
  const next = Number(relink.headers.get("etag")!.replaceAll('"', ""));
  expect(next).toBeGreaterThan(generation);
  await dm("/link unlink " + generation);
  expect(await liveLinkGeneration(bindings, tenant, web.entry)).toBe(next);
  await dm("/link unlink " + next);
  expect(await liveLinkGeneration(bindings, tenant, web.entry)).toBeNull();
  const privateRows = await dbRows("SELECT * FROM person_link_audit");
  expect(JSON.stringify(privateRows)).not.toContain(a.code);
  expect(JSON.stringify(privateRows)).not.toContain(who.subject);
});
it("rejects group, foreign, replayed, expired and refused challenges without disclosing the DM sender", async () => {
  const { web, dm, who, peer, base, issue, tenant } = await setup("identity-refusal"),
    a = await issue(web.cookie);
  const read = () => request(base() + "/challenge?attempt=" + a.attempt, undefined, web.cookie);
  await dm("/link " + a.code, who, { org: "unrelated-org" });
  expect(await dbRows("SELECT state FROM person_link_attempts WHERE tenant=?", tenant)).toEqual([
    { state: "issued" },
  ]);
  await dm("/link " + a.code);
  await dm("/link " + a.code, peer);
  await runDurableObjectAlarm(reg());
  await dm("拒绝。");
  expect(await (await read()).json()).toEqual({ state: "refused", attempt: a.attempt, expires_at: a.expires_at });
  expect((await request(base() + "/confirm", { attempt: a.attempt }, web.cookie)).status).toBe(409);
  const b = await issue(web.cookie);
  await dbRows("UPDATE person_link_attempts SET expires=? WHERE id=?", Date.now() - 100, b.attempt);
  await dm("/link " + b.code);
  expect((await request(base() + "/challenge?attempt=" + b.attempt, undefined, web.cookie)).status).toBe(410);
  const outsider = await browser(other);
  expect((await request(base() + "/code", {}, outsider.cookie)).status).toBe(404);
  expect((await request(base() + "/code", {}, web.cookie, { Origin: "https://other.test" })).status).toBe(403);
});
it("locks out guesses including unknown codes and bounds reissues by web member", async () => {
  const { web, dm, base, issue, tenant } = await setup("identity-limits"),
    first = await issue(web.cookie);
  for (let i = 0; i < 5; i++) await dm("/link XXXX-XXXX-XXXX");
  const charged = async () =>
    dbRows("SELECT count FROM person_link_rates WHERE bucket=?", JSON.stringify([tenant, "chat"]));
  const before = await charged();
  await dm("/link " + first.code);
  expect(await charged()).toEqual(before);
  expect(await dbRows("SELECT state FROM person_link_attempts WHERE tenant=?", tenant)).toEqual([
    { state: "issued" },
  ]);
  const b = await issue(web.cookie);
  const c = await issue(web.cookie);
  expect(new Set([first.code, b.code, c.code]).size).toBe(3);
  const limited = await request(base() + "/code", {}, web.cookie);
  expect(limited.status).toBe(429);
  expect(await limited.json()).toMatchObject({ error: "retry_later", retry_at: expect.any(Number) });
  expect(
    await dbRows("SELECT count FROM person_link_rates WHERE bucket=?", JSON.stringify([tenant, "issues"])),
  ).toEqual([{ count: 3 }]);
  await dbRows("UPDATE person_link_rates SET until_at=0");
  await dm("/link " + b.code);
  expect(await dbRows("SELECT state FROM person_link_attempts WHERE tenant=?", tenant)).toEqual([
    { state: "issued" },
  ]);
  await dm("/link " + c.code);
  expect(await dbRows("SELECT state FROM person_link_attempts WHERE tenant=?", tenant)).toEqual([
    { state: "claimed_dm" },
  ]);
});

it("commits only one of two eligible browsers racing for one DM and requires the displayed generation to unlink", async () => {
  const { web, dm, base, issue, tenant } = await setup("identity-race");
  const sub = crypto.randomUUID(),
    email = sub + "@gmail.com";
  expect(
    (await request("web/agents/" + tenant + "/members", { action: "invite", email, role: "member" }, web.cookie))
      .status,
  ).toBe(200);
  const second = await member(sub, email);
  const cookies = [web.cookie, second];
  const attempts = await Promise.all(cookies.map(issue));
  await Promise.all(attempts.map((a) => dm("/link " + a.code)));
  const claims = await dbRows("SELECT state FROM person_link_attempts WHERE tenant=? ORDER BY state", tenant);
  expect(claims.map((row) => row.state)).toEqual(["claimed_dm", "issued"]);
  await runDurableObjectAlarm(reg());
  await dm("确认");
  const results = await Promise.all(
    attempts.map((a, i) => request(base() + "/confirm", { attempt: a.attempt }, cookies[i])),
  );
  expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
  const win = results.findIndex((r) => r.ok),
    loser = 1 - win,
    tag = results[win].headers.get("etag")!;
  expect(await results[loser].json()).toEqual({ error: "not_confirmed" });
  expect(await dbRows("SELECT action FROM person_link_audit WHERE tenant=?", tenant)).toEqual([
    { action: "linked" },
  ]);
  const path = base() + "/unlink";
  expect((await request(path, {}, cookies[win])).status).toBe(400);
  expect((await request(path, {}, cookies[loser], { "If-Match": tag })).status).toBe(200);
  expect((await request(base(), undefined, cookies[win])).headers.get("etag")).toBe(tag);
  expect((await request(path, {}, cookies[win], { "If-Match": tag })).status).toBe(200);
  expect((await request(path, {}, cookies[win], { "If-Match": tag })).status).toBe(200);
  expect(await dbRows("SELECT action FROM person_link_audit WHERE tenant=? ORDER BY seq", tenant)).toEqual([
    { action: "linked" },
    { action: "unlinked" },
  ]);
});

it("resumes or cancels only the issuing session, keeps the code out of logs, private histories, model inboxes and audit", async () => {
  const { web, dm, base, issue, who, tenant, sends } = await setup("identity-privacy");
  const output: string[] = [];
  const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) =>
    vi.spyOn(console, m).mockImplementation((...args: unknown[]) => {
      output.push(JSON.stringify(args));
    }),
  );
  try {
    const a = await issue(web.cookie);
    const claim = "/link " + a.code;
    const confirm = "/link confirm " + a.attempt;
    const misplaced = await request(
      "web/agents/" + tenant + "/messages",
      { id: crypto.randomUUID(), text: claim },
      web.cookie,
    );
    expect(misplaced.status).toBe(400);
    await dm(claim);
    await runDurableObjectAlarm(reg());
    await dm(confirm);
    const resumed = await (await request(base() + "/challenge", undefined, web.cookie)).json();
    expect(resumed).toEqual({
      state: "awaiting_browser",
      attempt: a.attempt,
      display_name: "Test colleague",
      expires_at: a.expires_at,
    });
    const otherSession = await member(web.sub, web.email);
    expect((await request(base() + "/cancel", { attempt: a.attempt }, otherSession)).status).toBe(404);
    const cancelled = await request(base() + "/cancel", { attempt: a.attempt }, web.cookie);
    expect(await cancelled.json()).toEqual({ state: "cancelled" });
    expect(await (await request(base() + "/confirm", { attempt: a.attempt }, web.cookie)).json()).toEqual({
      error: "cancelled",
    });
    expect(await (await request(base() + "/challenge", undefined, web.cookie)).json()).toEqual({
      state: "cancelled",
      attempt: a.attempt,
      expires_at: a.expires_at,
    });
    await runDurableObjectAlarm(reg());
    expect(sends.some((s) => s.text.includes("以前和今后与我的私聊"))).toBe(true);
    const traces: unknown[] = [
      output,
      await dbRows("SELECT * FROM person_link_audit WHERE tenant=?", tenant),
      await (await request("web/agents/" + tenant + "/messages", undefined, web.cookie)).json(),
    ];
    for (const subject of [web.entry.subject, who.subject]) {
      const brain = bindings.BRAIN.getByName(tenant + ":user:" + subject);
      const rows = await runInDurableObject(brain, (_brain, state) =>
        state.storage.sql.exec("SELECT * FROM inbox").toArray(),
      );
      expect(rows).toEqual([]);
      traces.push(rows);
    }
    const captured = JSON.stringify(traces);
    for (const secret of [a.code, a.code.replaceAll("-", ""), web.cookie.split("=")[1], claim, confirm])
      expect(captured).not.toContain(secret);
  } finally {
    spies.forEach((s) => s.mockRestore());
  }
});

it("rechecks both memberships at final consent and only reads the provider directory for an owned challenge", async () => {
  const { web, dm, base, issue, directory, directoryReads, tenant, peer } = await setup("identity-revoked");
  const sub = crypto.randomUUID(),
    email = sub + "@gmail.com";
  const roster = "web/agents/" + tenant + "/members";
  expect((await request(roster, { action: "invite", email, role: "member" }, web.cookie)).status).toBe(200);
  const w = await member(sub, email),
    a = await issue(w);
  const memberRow = await reg().webViewer(w.split("=")[1]);
  await dm("/link confirm " + a.attempt);
  await dm("/link " + a.code);
  await runDurableObjectAlarm(reg());
  await dm("/link confirm " + a.attempt, peer);
  expect(directoryReads).toEqual([]);
  await dm("/link confirm " + a.attempt);
  expect(directoryReads).toHaveLength(1);
  directory.active = false;
  const confirm = () => request(base() + "/confirm", { attempt: a.attempt }, w);
  expect(await (await confirm()).json()).toEqual({ error: "chat_verification_unavailable" });
  directory.active = true;
  const members = (await (await request(roster, undefined, web.cookie)).json()) as {
    entries: { id: string; email: string }[];
  };
  const id = members.entries.find((e) => e.email === email)!.id;
  expect((await request(roster, { action: "remove", id }, web.cookie)).status).toBe(200);
  expect([401, 404]).toContain((await confirm()).status);
  expect(await dbRows("SELECT action FROM person_link_audit WHERE tenant=?", tenant)).toEqual([]);
  expect(
    await liveLinkGeneration(bindings, tenant, { issuer: "web", realm: tenant, subject: memberRow!.person }),
  ).toBeNull();
});

it("spends issued grouped codes in a group, reply or thread, including prose and mentions", async () => {
  const { web, dm, who, base, issue } = await setup("identity-spill");
  for (const [shape, opts] of [
    [(c: string) => "我收到 " + c + " @_user_2", { type: "group" }],
    [(c: string) => c + " @_user_3", { parent: "om_other" }],
    [(c: string) => "口令为" + c + "。", { thread: "omt_other" }],
  ] as const) {
    const a = await issue(web.cookie);
    await dm(shape(a.code), who, opts);
    expect(await (await request(base() + "/challenge", undefined, web.cookie)).json()).toMatchObject({
      state: "cancelled",
      attempt: a.attempt,
    });
    await dm(a.code);
    expect(await (await request(base() + "/confirm", { attempt: a.attempt }, web.cookie)).status).toBe(409);
  }
});

it.each(["GitHub operation", "workflow grant"] as const)("counts an open %s question only in the DM that received it", async (source) => {
  const tenant = "identity-ambiguity";
  const who = { app: "cli_fixture", org: "fixture-org", subject: "ou_fixture" };
  const brain = bindings.BRAIN.getByName(tenant + ":user:" + who.subject);
  const session = privateSessionKey("feishu", { app_id: who.app, tenant_key: who.org });
  const at = Date.now();
  const target = JSON.stringify({ connector: "feishu", address: { app_id: who.app, chat_id: "oc_fixture" } });
  const workflow = source === "workflow grant";
  const id = workflow ? 'workflow-grant:["wf",1,"confirm","fixture"]' : "operation-fixture";
  const pending = (room = "oc_fixture") => brain.hasPendingFeishuQuestion(tenant, who, room, at);
  await runInDurableObject(brain, (_brain, state) => {
    const sql = state.storage.sql;
    sql.exec("INSERT INTO outbox(idem,target,text,status,next_at,created_at) VALUES(?,?,'question','pending',?,?)", id, target, at - 1000, at - 1000);
    if (workflow) {
      sql.exec("INSERT INTO meta(key,value) VALUES('workflow-grant-prompt:obsolete','invalid')");
      sql.exec("CREATE TABLE IF NOT EXISTS team_workflows(tenant TEXT,kind TEXT,id TEXT,value TEXT NOT NULL,PRIMARY KEY(tenant,kind,id))");
      sql.exec("INSERT INTO team_workflows VALUES(?,'definition','wf',?)", tenant, JSON.stringify({ active: { state: "paused", generation: 1 } }));
      sql.exec("INSERT INTO meta(key,value) VALUES('workflow-grant-prompt:wf',?)", JSON.stringify({ id: "wf", idem: id, generation: 1, expires: at + 60_000 }));
    } else {
      sql.exec("INSERT INTO github_operation_chats(id,repo_brain,session,person,app,org,expires) VALUES(?,'fixture',?,?,?,?,?)", id, session, who.subject, who.app, who.org, at + 60_000);
    }
  });
  expect(await pending()).toBe(false);
  await runInDurableObject(brain, (_brain, state) => {
    state.storage.sql.exec("UPDATE outbox SET status='sent',sent_at=? WHERE idem=?", at - 900, id);
  });
  expect(await pending("oc_other")).toBe(false);
  expect(await pending()).toBe(true);
  await runInDurableObject(brain, (_brain, state) => {
    const sql = state.storage.sql;
    if (workflow) sql.exec("UPDATE meta SET value=json_set(value,'$.expires',?) WHERE key='workflow-grant-prompt:wf'", at - 1);
    else sql.exec("UPDATE github_operation_chats SET expires=? WHERE id=?", at - 1, id);
  });
  expect(await pending()).toBe(false);
  await runInDurableObject(brain, (_brain, state) => {
    const sql = state.storage.sql;
    if (workflow) {
      sql.exec("UPDATE meta SET value=json_set(value,'$.expires',?,'$.declined',1) WHERE key='workflow-grant-prompt:wf'", at + 60_000);
    } else {
      sql.exec("UPDATE github_operation_chats SET expires=? WHERE id=?", at + 60_000, id);
      sql.exec("INSERT INTO github_operation_chat_closed(request) VALUES(?)", id);
    }
  });
  expect(await pending()).toBe(false);
});

it("requires an explicit link answer when another private question is open; other conversation continues normally", async () => {
  const { web, dm, who, tenant, issue, base, sends } = await setup("identity-ambiguity");
  const a = await issue(web.cookie);
  await dm(a.code);
  await runDurableObjectAlarm(reg());
  const privateBrain = bindings.BRAIN.getByName(tenant + ":user:" + who.subject);
  const key = privateSessionKey("feishu", { app_id: who.app, tenant_key: who.org });
  await runInDurableObject(privateBrain, (_brain, state) => {
    state.storage.sql.exec(
      "INSERT INTO github_low_questions(id,scope,prompt,person,session,app,org,expires) VALUES('other','other','other',?,?,?,?,?)",
      who.subject,
      key,
      who.app,
      who.org,
      Date.now() + 60000,
    );
  });
  const check = async () => (await request(base() + "/challenge", undefined, web.cookie)).json();
  expect(await dm("确认!", who, { type: "group" })).toEqual({ ignored: true });
  expect(await check()).toMatchObject({ state: "waiting" });
  const clarify = crypto.randomUUID();
  await dm("确认", who, { id: clarify });
  expect(await check()).toMatchObject({ state: "waiting" });
  await runDurableObjectAlarm(reg());
  await dm("确认", who, { id: clarify });
  expect(sends.map((v) => v.text)).toContainEqual(expect.stringContaining("确认关联"));
  const yes = crypto.randomUUID();
  await dm("确认关联", who, { id: yes });
  await dm("确认关联", who, { id: yes });
  expect(await check()).toMatchObject({ state: "awaiting_browser" });
  expect(
    await runInDurableObject(privateBrain, (_brain, state) =>
      state.storage.sql.exec("SELECT text FROM inbox").toArray(),
    ),
  ).toEqual([{ text: "确认" }]);
  await dm("确认");
  expect(
    await runInDurableObject(privateBrain, (_brain, state) =>
      state.storage.sql.exec("SELECT text FROM inbox").toArray(),
    ),
  ).toEqual([{ text: "确认" }, { text: "确认" }]);
});

it("distinguishes missing directory access from transient verification and privately guides its admin", async () => {
  const { web, dm, who, peer, issue, sends, directory } = await setup("identity-permission");
  const a = await issue(web.cookie);
  await reg().setConnectorAdmins("identity-permission", [chatEntry(peer)]);
  await dm(a.code, who);
  await runDurableObjectAlarm(reg());
  directory.response = 99991672;
  await dm("确认");
  await runDurableObjectAlarm(reg());
  expect(sends.some((s) => s.to === who.subject && s.text.includes("联系管理员"))).toBe(true);
  expect(
    sends.some((s) => s.to === peer.subject && s.text.includes("通讯录可见范围") && !s.text.includes(web.email)),
  ).toBe(true);
  directory.response = 40003;
  await dm("确认");
  await runDurableObjectAlarm(reg());
  expect(sends.some((s) => s.to === who.subject && s.text.includes("稍后重试"))).toBe(true);
});

it("keeps words, SHAs, compact strings and unknown product keys in conversation without prompting or charging guesses", async () => {
  const { web, dm, tenant, who, issue, sends } = await setup("identity-normal-text");
  const a = await issue(web.cookie);
  const messages = [
    "headquarters",
    "strengthened",
    "deadbeefcafe",
    "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
    "Send the package to headquarters.",
    "Our part number is WXYZ-QRST-2345 today.",
    "WXXXYYYZZZ23",
  ];
  for (const text of messages) await dm(text);
  const brain = bindings.BRAIN.getByName(tenant + ":user:" + who.subject);
  const stored = await runInDurableObject(brain, (_brain, state) =>
    state.storage.sql.exec("SELECT text FROM inbox ORDER BY id").toArray(),
  );
  expect(stored.map((r) => r.text)).toEqual(messages);
  expect(await dbRows("SELECT state FROM person_link_attempts WHERE tenant=?", tenant)).toEqual([
    { state: "issued" },
  ]);
  expect(
    await dbRows("SELECT count FROM person_link_rates WHERE bucket LIKE ?", "%" + tenant + "%guesses%"),
  ).toEqual([]);
  expect(await dbRows("SELECT id FROM person_link_notices WHERE tenant=?", tenant)).toEqual([]);
  expect(
    linkCodes(
      [
        "ABCD-EFGH-2345",
        "WXYZ-QRST-2345",
        "JJKL-MNPQ-3456",
        "BCDE-FGHJ-4567",
        "CDEF-GHJK-5678",
        "DEFG-HJKL-6789",
      ].join(" "),
    ),
  ).toHaveLength(5);
  await dm(a.code.replaceAll("-", ""));
  expect(
    await runInDurableObject(brain, (_brain, state) =>
      state.storage.sql.exec("SELECT text FROM inbox ORDER BY id").toArray(),
    ),
  ).toEqual(stored);
  expect(await dbRows("SELECT state FROM person_link_attempts WHERE tenant=?", tenant)).toEqual([
    { state: "cancelled" },
  ]);
  expect(sends).toEqual([]);
});

it("keeps bare answers to a later assistant DM in its original conversation until the person explicitly chooses the link", async () => {
  const { web, dm, tenant, who, base, issue, sends } = await setup("identity-later-message");
  const a = await issue(web.cookie);
  await dm(a.code);
  await runDurableObjectAlarm(reg());
  const brain = bindings.BRAIN.getByName(tenant + ":user:" + who.subject);
  await runInDurableObject(brain, (_brain, state) => {
    const now = Date.now(),
      target = JSON.stringify({ connector: "feishu", address: { app_id: who.app, chat_id: "oc_fixture" } });
    state.storage.sql.exec(
      "INSERT INTO outbox(idem,target,text,status,next_at,created_at,sent_at,authored) VALUES('free-form',?,?,'sent',?,?,?,1)",
      target,
      "还要继续这项工作吗？",
      now,
      now,
      now,
    );
  });
  await dm("拒绝");
  const status = async () => (await request(base() + "/challenge", undefined, web.cookie)).json();
  expect(await status()).toMatchObject({ state: "waiting" });
  expect(
    await runInDurableObject(brain, (_brain, state) => state.storage.sql.exec("SELECT text FROM inbox").toArray()),
  ).toEqual([{ text: "拒绝" }]);
  await runDurableObjectAlarm(reg());
  expect(sends.some((s) => s.text.includes("拒绝关联"))).toBe(true);
  await dm("拒绝关联");
  expect(await status()).toMatchObject({ state: "refused" });
});
