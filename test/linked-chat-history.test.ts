import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import type { Env } from "../src/env";
import { chatEntry } from "../src/person-links/types";
import { call, installFakeModel, model, modelCalls, say, wake } from "./helpers";
import { dbRows } from "./person-link-fixture";
import type { SharedMessage } from "../src/person-links/history-source";

import { afterEach, expect, it, vi } from "vitest";
import { oauthFixture, setup } from "./person-link-fixture";
import { request } from "./web-session";

afterEach(() => vi.unstubAllGlobals());

const dmAccess = "/channels/feishu/private";
const dmPath = dmAccess + "/messages";

it("shows earlier private messages only after consent and invalidates polling after withdrawal", async () => {
  const f = await setup("identity-history-consent");
  const base = "web/agents/" + f.tenant;
  const api = (path: string, body?: object) => request(base + path, body, f.web.cookie);
  await f.dm("Earlier private message");
  await f.dm("Different member's message", f.peer);
  await api("/messages", { id: crypto.randomUUID(), text: "A web message" });
  await oauthFixture(f.tenant, f.web.cookie, f.who);
  const status = await api("/identity");
  const generation = Number(status.headers.get("etag")?.replaceAll('"', ""));
  const page = async (suffix = "") => (await api(dmPath + suffix)).json<Page>();
  expect((await api(dmAccess)).status).toBe(404);
  expect((await api(dmPath)).status).toBe(404);
  expect((await api("/identity/history", { generation, enabled: true })).status).toBe(200);
  expect(await (await api(dmAccess)).json()).toEqual({available:true});
  const first = await page();
  expect(first.messages.map((m) => [m.source, m.text])).toEqual([
    ["feishu", "Earlier private message"],

  ]);
  const native = await (await api("/messages")).json<Page>();
  expect(native.messages.map(m => m.text)).toEqual(["A web message"]);
  expect((await (await api("/messages?view=linked")).json<Page>()).messages).toEqual(native.messages);
  expect((await api(dmPath, {id:crypto.randomUUID(),text:"Reply from the web"})).status).toBe(404);
  expect(first.after).toEqual(expect.any(String));
  await f.dm("New private message");
  const next = await page("?after=" + encodeURIComponent(first.after));
  expect(next.messages.map((m) => m.text)).toEqual(["New private message"]);
  expect((await api("/identity/history", { generation, enabled: false })).status).toBe(200);
  expect((await api(dmPath + "?after=" + encodeURIComponent(next.after))).status).toBe(
    404,
  );
  expect((await api(dmAccess)).status).toBe(404);
  expect((await api(dmPath)).status).toBe(404);
  expect((await api("/identity/history", { generation, enabled: true })).status).toBe(200);
  expect((await api(dmPath + "?after=" + encodeURIComponent(first.after))).status).toBe(
    409,
  );
  await dbRows(
    "UPDATE person_oauth_credentials SET status='retry',due=? WHERE tenant=? AND generation=?",
    Date.now() + 60_000,
    f.tenant,
    generation,
  );
  expect((await api(dmPath)).status).toBe(503);
  expect((await api("/identity/history", { generation, enabled: false })).status).toBe(200);
  await api("/identity/unlink", { generation });
  expect((await api(dmAccess)).status).toBe(404);
  expect((await api(dmPath)).status).toBe(404);
});

interface Page {
  messages: SharedMessage[];
  after: string;
  before: string | null;
  more: boolean;
}

const bindings = env as unknown as Env;
async function linked(tenant: string) {
  const f = await setup(tenant);
  const api = (path: string, body?: object) =>
    request("web/agents/" + f.tenant + path, body, f.web.cookie);
  await oauthFixture(f.tenant, f.web.cookie, f.who, { private_history: true });
  const page = (query = "") => api(dmPath + query).then((r) => r.json<Page>());
  const brain = (person: string) => bindings.BRAIN.getByName(f.tenant + ":user:" + person);
  return { ...f, api, page, webBrain: brain(f.web.entry.subject), dmBrain: brain(f.who.subject) };
}

it("uses a single bounded model window and delivers the web answer only on the web", async () => {
  const f = await linked("identity-history-window");
  const provider = globalThis.fetch;
  installFakeModel();
  const fakeModel = globalThis.fetch;
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
    String(input).startsWith("https://model.test/")
      ? fakeModel(input, init)
      : provider(input, init),
  );
  // Use a real connector event as the template for a full native DM window.
  await f.dm("Earlier line");
  await runInDurableObject(f.dmBrain, (_brain, state) => {
    const sql = state.storage.sql;
    for (let n = 0; n < 100; n++)
      sql.exec(
        `INSERT INTO inbox(source,source_id,kind,session_key,principal,text,data,reply_to,received_at)
      SELECT source,?,kind,session_key,principal,?,data,reply_to,received_at+? FROM inbox WHERE text='Earlier line' LIMIT 1`,
        "sample-" + n,
        "History line " + n,
        n - 101,
      );
  });
  const text = "Continue here on the web";
  await f.api("/messages", { id: crypto.randomUUID(), text });
  model.replies([call("send_message", { text: "Answer in the web conversation" })], [say("")]);
  await wake(f.webBrain);
  const input = modelCalls[0]?.input as Array<{ content?: string }>;
  expect(input).toBeDefined();
  expect(input.length).toBeLessThanOrEqual(80);
  expect(
    await runInDurableObject(f.webBrain, (_brain, state) =>
      state.storage.sql
        .exec("SELECT 1 FROM items WHERE item LIKE '%History line%' LIMIT 1")
        .toArray(),
    ),
  ).toEqual([]);
  expect(JSON.stringify(input.at(-1))).toContain(text);
  expect(JSON.stringify(input)).toContain("History line 99");
  expect(JSON.stringify(input)).not.toContain("History line 0");
  const native = await (await f.api("/messages")).json<Page>();
  expect(native.messages.map((m) => m.text)).toContain("Answer in the web conversation");
  expect(f.sends.filter((m) => m.text === "Answer in the web conversation")).toEqual([]);
  const dm = await f.dmBrain.privateHistorySource(chatEntry(f.who), { before: null });
  expect(dm.messages.map((m) => m.text)).not.toContain("Answer in the web conversation");
});

it("keeps source keys at equal times, admits a late arrival once, and rejects expired browser sessions", async () => {
  const f = await linked("identity-history-paging");
  await f.dm("seed");
  const at = Date.now() - 5000;
  await runInDurableObject(f.dmBrain, (_brain, state) => {
    const sql = state.storage.sql;
    for (let n = 0; n < 55; n++)
      sql.exec(
        `INSERT INTO inbox(source,source_id,kind,session_key,principal,text,data,reply_to,received_at)
      SELECT source,?,kind,session_key,principal,?,data,reply_to,? FROM inbox WHERE text='seed'`,
        "sample-" + n,
        "Line " + n,
        at,
      );
  });
  await f.api("/messages", { id: crypto.randomUUID(), text: "Web line" });
  await runInDurableObject(f.webBrain, (_brain, state) => {
    state.storage.sql.exec("UPDATE inbox SET received_at=? WHERE text='Web line'", at);
  });
  const p1 = await f.page();
  const p2 = await f.page("?before=" + encodeURIComponent(p1.before!));
  expect(p1.more).toBe(true);
  const all = [...p2.messages, ...p1.messages];
  expect(all.length).toBe(56);
  expect(new Set(all.map((m) => m.id)).size).toBe(all.length);
  expect(all.map(m => m.text)).not.toContain("Web line");
  await runInDurableObject(f.dmBrain, (_brain, state) => {
    state.storage.sql.exec(
      `INSERT INTO inbox(source,source_id,kind,session_key,principal,text,data,reply_to,received_at)
      SELECT source,'late',kind,session_key,principal,'Late line',data,reply_to,? FROM inbox WHERE text='seed'`,
      at - 1000,
    );
  });
  const next = await f.page("?after=" + encodeURIComponent(p1.after));
  expect(next.messages.map((m) => m.text)).toEqual(["Late line"]);
  expect((await f.page("?after=" + encodeURIComponent(next.after))).messages).toEqual([]);
  await dbRows("UPDATE web_sessions SET expires=0 WHERE sub=?", f.web.sub);
  expect(
    (await f.api(dmPath + "?before=" + encodeURIComponent(p1.before!))).status,
  ).toBe(401);
});

it("withholds quoted and group content and projects a delivered question without its payload or controls", async () => {
  const f = await linked("identity-history-questions");
  await f.dm("Plain message");
  await f.dm("Quoted material", f.who, { parent: "other-message" });
  await f.dm("Group material", f.who, { type: "group" });
  const before = await f.page();
  expect(before.messages.map((m) => m.text)).toEqual(["Plain message"]);
  await runInDurableObject(f.dmBrain, (_brain, state) => {
    const sql = state.storage.sql;
    sql.exec(
      `INSERT INTO outbox(idem,target,text,ask,created_at,next_at)
      SELECT 'check',reply_to,'private question','{}',?,0 FROM inbox WHERE text='Plain message'`,
      Date.now(),
    );
    sql.exec("UPDATE outbox SET status='sent',sent_at=? WHERE idem='check'", Date.now());
  });
  const next = await f.page("?after=" + encodeURIComponent(before.after));
  expect(next.messages.map((m) => [m.author, m.source, m.text, m.quote])).toEqual([
    ["agent", "feishu", "有一项确认等待在原对话中处理。", null],
  ]);
  expect(
    (
      await f.api("/messages", {
        id: crypto.randomUUID(),
        text: "Confirm",
        replyTo: next.messages[0].id,
      })
    ).status,
  ).toBe(400);
  expect(JSON.stringify(next)).not.toContain("private question");
  await runInDurableObject(f.dmBrain, (_brain, state) => {
    state.storage.sql.exec("UPDATE outbox SET closed='{}' WHERE idem='check'");
  });
  expect(
    (await f.api(dmPath + "?after=" + encodeURIComponent(next.after))).status,
  ).toBe(409);
  expect((await f.page()).messages.map((m) => m.text)).toContain("原对话中的确认已结束。");
});

it("shows a delivered DM answer once with its original run and no controls on the other side", async () => {
  const f = await linked("identity-history-delivery");
  await f.api("/messages", { id: crypto.randomUUID(), text: "Discuss the first draft here" });
  const provider = globalThis.fetch;
  installFakeModel();
  const fakeModel = globalThis.fetch;
  const receipts: string[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith("https://model.test/")) return fakeModel(input, init);
    if (new URL(url).pathname === "/open-apis/im/v1/messages") {
      const delivery = JSON.parse(String(init?.body));
      receipts.push(delivery.content);
      return Response.json({ code: 0, data: { message_id: "receipt-" + receipts.length } });
    }
    return provider(input, init);
  });
  await f.dm("Check the draft");
  model.replies([call("send_message", { text: "Reviewed the draft" })], [say("")]);
  await wake(f.dmBrain);
  expect(JSON.stringify(modelCalls[0]?.input)).toContain("Discuss the first draft here");
  // An unrelated background turn and an ordinary tool in this turn do not change its audience.
  await runInDurableObject(f.dmBrain, (_brain,state) => {
    const sql = state.storage.sql;
    sql.exec("INSERT INTO runs(id,session_id,status,started_at) SELECT 'earlier-background',session_id,'done',0 FROM said LIMIT 1");
    sql.exec(`INSERT INTO items(session_id,seq,run_id,item)
      SELECT session_id,(SELECT max(seq)+1 FROM items),run_id,'{"type":"function_call","name":"clock"}' FROM said LIMIT 1`);
  });
  const messages = (await f.page()).messages;
  const delivered = messages.filter((m) => m.text === "Reviewed the draft");
  expect(delivered).toHaveLength(1);
  expect(delivered[0].source).toBe("feishu");
  expect(receipts.filter((text) => text.includes("Reviewed the draft"))).toHaveLength(1);
  expect((await (await f.api("/messages")).json<Page>()).messages.map((m) => m.text)).not.toContain(
    "Reviewed the draft",
  );
  if (delivered[0].run !== undefined) {
    expect(delivered[0].run).toBeTruthy();
    const ref = delivered[0].run!;
    const details = await f.api("/runs/" + ref.turn_id + "?scope=" + encodeURIComponent(ref.scope));
    expect(details.status).toBe(200);
    const panel = await details.json<{
      turn_id: string;
      steps: unknown[];
      deliveries: unknown[];
    }>();
    expect(panel).toMatchObject({ turn_id: ref.turn_id, steps: [], deliveries: [] });
  }
  const after = (await f.page()).after;
  const restrictReply = (value: number) => runInDurableObject(f.dmBrain, (_brain,state) => {
    state.storage.sql.exec("UPDATE said SET restricted=? WHERE text='Reviewed the draft'",value);
  });
  await restrictReply(1);
  expect((await f.api(dmPath + "?after=" + encodeURIComponent(after))).status).toBe(409);
  expect((await f.page()).messages.map(m => m.text)).not.toContain("Reviewed the draft");
  await restrictReply(0);
  expect((await f.page()).messages.map(m => m.text)).toContain("Reviewed the draft");
  // Redacting the source also withdraws a reply generated with that source in its model window.
  await runInDurableObject(f.webBrain, (_brain, state) => {
    state.storage.sql.exec(
      "UPDATE inbox SET text='Revised draft' WHERE text='Discuss the first draft here'",
    );
  });
  expect((await f.page()).messages.map((m) => m.text)).not.toContain("Reviewed the draft");
});
