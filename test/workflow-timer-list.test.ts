import { env, exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { BrainStore } from "../src/brain/store";
import type { BindingSummary, Page, Place } from "../src/channel-directory-types";
import type { TimerListItem } from "../src/workflow-types";
import { digest } from "../src/web/accounts";

const tenant = "directory-read", app = "cli_directory", org = "org";
const web = { issuer: "web", realm: tenant, subject: "web/one" };
const member = { subject: "ou_one" };
const group = (chat: string) => tenant + ":chat:" + chat;
const reg = env.REGISTRY.getByName("global");
const token = "a".repeat(64);

beforeAll(async () => {
  await reg.createTenant(tenant, "Workflow feed");
  await reg.setFeishuApp(tenant, { app_id: app, app_secret: "fixture", transport: "long_connection" });
  await reg.saveFeishuToken(app, "token", Date.now() + 3_600_000);
  const hash = await digest(token);
  await runInDurableObject(reg, (_, state) => {
    const sql = state.storage.sql;
    sql.exec("INSERT INTO web_accounts VALUES('sub',?,'admin@example.test')", web.subject);
    sql.exec("INSERT INTO web_members(tenant,sub,role) VALUES(?,'sub','owner')", tenant);
    sql.exec("INSERT INTO web_sessions VALUES(?,'sub',?)", hash, Date.now() + 3_600_000);
  });
});
beforeEach(async () => {
  await runInDurableObject(reg, (_, state) => {
    state.storage.sql.exec("DELETE FROM console_timer_refs WHERE tenant=?", tenant);
  });
});
afterEach(() => vi.unstubAllGlobals());

function get(route: string) {
  return exports.default.fetch(new Request("https://agent.test/v1/web/agents/" + tenant + "/" + route, {
    headers: { Cookie: "__Host-aoa-session=" + token },
  }));
}
function namedGroups(calls: string[] = [], present = true) {
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    if (url.origin !== "https://open.feishu.cn") throw Error("Unexpected fixture host");
    calls.push(url.pathname);
    const data = url.pathname.endsWith("/is_in_chat") ? { is_in_chat: present }
      : { external: false, tenant_key: org, name: "test group" };
    return Response.json({ code: 0, data });
  });
}

it.each([5, 22])("fills workflow pages with %i visible timers despite private and historic references", async count => {
  const chat = "oc_workflow_page_" + count, scope = group(chat);
  const ids = Array.from({ length: count }, (_, index) => "timer_" + index);
  const target = { connector: "feishu", address: { app_id: app, chat_id: chat } };
  await runInDurableObject(env.BRAIN.getByName(scope), (_i, state) => {
    const s = new BrainStore(state);
    s.insertEvent({ source: "feishu", source_id: "source", kind: "message", session_key: "chat",
      principal: { kind: "human", id: member.subject, explicit: true },
      data: { origin: { app_id: app, tenant_key: org }, group: true }, reply_to: target });
    for (const id of ids) {
      s.sql.exec("INSERT INTO timers(id,due_at,note,created_at,status,session_key) VALUES(?,100,?,1,?,'chat')", id, "Weekly check " + id, id === ids.at(-1) ? "active" : "cancelled");
      s.sql.exec("INSERT INTO timer_where(timer_id,target) VALUES(?,?)", id, JSON.stringify(target));
    }
  });
  await reg.indexConsoleTimers(scope, [...ids, "no-longer-projectable"], true);
  // Lower keys model the sparse prefix seen by the signed-in admin. They belong to unrelated private owners.
  await runInDurableObject(reg, (_i, state) => {
    for (let n = 0; n < 28; n++) state.storage.sql.exec("INSERT INTO console_timer_refs VALUES(?,?,?,?)",
      tenant, n.toString(16).padStart(64, "0"), tenant + ":user:other-" + n, "private");
  });
  const calls: string[] = [];
  await reg.setConnectorAdmins(tenant, [web]);
  try {
    namedGroups(calls);
    const first = await (await get("workflows")).json<Page<TimerListItem>>();
    expect(calls.filter(path => path.endsWith("/is_in_chat"))).toHaveLength(1);
    if (count === 5) {
      expect(first.nextCursor).toBeUndefined();
      expect(first.items.map(row => row.id).sort()).toEqual(ids.sort());
      expect(first.items.filter(row => row.status === "active")).toHaveLength(1);
      return;
    }
    expect(first.items).toHaveLength(20);
    expect(first.nextCursor).toMatch(/^timer\.[0-9a-f]{64}$/);
    const second = await (await get("workflows?cursor=" + first.nextCursor)).json<Page<TimerListItem>>();
    expect(second.items).toHaveLength(2);
    expect(second.nextCursor).toBeUndefined();
    expect([...first.items, ...second.items].map(row => row.id).sort()).toEqual(ids.sort());
    expect(calls.filter(path => path.endsWith("/is_in_chat"))).toHaveLength(2);
  } finally {
    await reg.setConnectorAdmins(tenant, []);
  }
});

it("uses the same active timer reference in the group, workflow list and detail for an unlinked admin", async () => {
  const chat = "oc_compare_timer", scope = group(chat), id = "timer_compare";
  const target = { connector: "feishu", address: { app_id: app, chat_id: chat } };
  const instruction = "用户 m33（ou_private123）要求跟踪发布进度。用 github_read 搜索 org/sample；群 oc_private456，消息 m62。";
  const owner = env.BRAIN.getByName(scope);
  await runInDurableObject(owner, (_i, state) => {
    const s = new BrainStore(state);
    s.insertEvent({ source: "feishu", source_id: "origin", kind: "message", session_key: "chat",
      principal: { kind: "human", id: member.subject, explicit: true }, reply_to: target,
      data: { origin: { app_id: app, tenant_key: org }, group: true } });
    s.sql.exec("INSERT INTO timers(id,due_at,every_s,note,created_at,status,session_key) VALUES(?,100,3600,?,1,'active','chat')", id, instruction);
    s.sql.exec("INSERT INTO timer_where(timer_id,target) VALUES(?,?)", id, JSON.stringify(target));
  });
  const changes = await owner.directoryPrepare();
  await reg.publishDirectory(scope, changes!.changes, 0);
  await reg.setConnectorAdmins(tenant, [web]);
  try {
    namedGroups();
    const places = await (await get("places")).json<Page<Place>>();
    const place = places.items.find(p => p.channel === "feishu_group")!;
    const bindings = "bindings?place=" + place.id;
    const bound = (await (await get(bindings)).json<Page<BindingSummary>>()).items[0];
    expect(bound).toMatchObject({ kind: "timer", standing: "active", id });
    const listing = await get("workflows");
    expect(listing.status).toBe(200);
    const list = await listing.json<Page<TimerListItem>>();
    const row = list.items.find(item => item.id === id)!;
    expect(row).toMatchObject({ detailRef: bound.detailRef, status: "active", name: bound.name });
    expect(row.name).toBe("跟踪发布进度…");
    expect(JSON.stringify([list, bound])).not.toMatch(/ou_private|oc_private|m33|m62|github_read/);
    const route = "workflows/" + bound.detailRef;
    expect(await (await get(route)).json()).toMatchObject({
      name: row.name, instruction, read: { totalCount: 0, repositories: [] },
    });

    namedGroups([], false);
    const hidden = await get(bindings);
    expect(JSON.stringify(await hidden.json())).not.toContain(id);
    expect((await (await get("workflows")).json<Page<TimerListItem>>()).items).toEqual([]);
    expect((await get(route)).status).toBe(404);

    await reg.setConnectorAdmins(tenant, []);
    const calls: string[] = [];
    namedGroups(calls);
    expect((await (await get("workflows")).json<Page<TimerListItem>>()).items).toEqual([]);
    expect((await get(route)).status).toBe(404);
    expect(calls).toEqual([]);
  } finally {
    await reg.setConnectorAdmins(tenant, []);
  }
});
