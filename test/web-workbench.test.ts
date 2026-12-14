import { env, exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import { webSessionKey, type ChatMessage } from "../src/web/history";
import worker from "../src/index";
import { Registry } from "../src/registry";
import { origin, reg, request, member, invite } from "./web-session";
import { TurnRuns } from "../src/brain/turn-runs";
import { call, installFakeModel, model, modelCalls, say, wake } from "./helpers";

const audience = "workbench-test.apps.googleusercontent.com";
const key = generateKeyPair("RS256", { extractable: true });
async function google() {
  const pair = await key;
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: "one", alg: "RS256" };
  const actual = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) =>
    String(input) === "https://www.googleapis.com/oauth2/v3/certs"
      ? Response.json({ keys: [jwk] })
      : actual(input, init),
  );
  return async (nonce: string, sub: string, email: string, aud = audience, verified = true) =>
    new SignJWT({ nonce, email, email_verified: verified })
      .setProtectedHeader({ alg: "RS256", kid: "one" })
      .setIssuer("https://accounts.google.com")
      .setAudience(aud)
      .setSubject(sub)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(pair.privateKey);
}
const getCookie = (response: Response, name: string) =>
  response.headers
    .getSetCookie()
    .find((s) => s.startsWith(name + "="))!
    .split(";")[0];
async function challenge() {
  const r = await request("web/challenge", {});
  expect(r.status).toBe(200);
  return {
    nonce: ((await r.json()) as { nonce: string }).nonce,
    cookie: getCookie(r, "__Host-aoa-login"),
  };
}
it("verifies Google signature, audience and browser nonce before issuing a non-replayable session", async () => {
  await invite("google-pilot", "trial@gmail.com");
  const sign = await google();
  const a = await challenge();
  const b = await challenge();
  const assertion = await sign(a.nonce, "owner-123", "trial@gmail.com");
  expect((await request("web/login", { credential: assertion }, b.cookie)).status).toBe(401);
  expect(
    (
      await request(
        "web/login",
        { credential: await sign(a.nonce, "owner-123", "trial@gmail.com", "other-client") },
        a.cookie,
      )
    ).status,
  ).toBe(401);
  const r = await request("web/login", { credential: assertion }, a.cookie);
  expect(r.status).toBe(200);
  const session = getCookie(r, "__Host-aoa-session");
  expect((await request("web/login", { credential: assertion }, a.cookie)).status).toBe(401);
  expect(await (await request("web/session", undefined, session)).json()).toMatchObject({
    email: "trial@gmail.com",
    agents: [],
  });
  expect((await request("web/logout", {}, session, { Origin: "https://other.test" })).status).toBe(
    403,
  );
  expect((await request("web/logout", {}, session)).status).toBe(200);
  expect((await request("web/session", undefined, session)).status).toBe(401);
});

it("claims only the invited tenant and keeps both sides of a quoted conversation through reload and revocation", async () => {
  installFakeModel();
  const tenant = "web-pilot";
  const email = "test-workbench@gmail.com";
  const token = await invite(tenant, email);
  const owner = await member("sub-real", email);
  await invite("other-pilot", "other@gmail.com");
  const stranger = await member("sub-other", "other@gmail.com");
  expect((await request("web/invitations/accept", { invite: token }, stranger)).status).toBe(403);
  expect((await request("web/invitations/accept", { invite: token }, owner)).status).toBe(200);
  expect((await request("web/invitations/accept", { invite: token }, owner)).status).toBe(200);
  const url = `web/agents/${tenant}/messages`;
  const read = async (cookie = owner) =>
    (
      (await (await request(url, undefined, cookie)).json()) as {
        messages: { id: string; text: string; quote: string | null; quote_author: string | null; run?: import("../src/web/history").WebRunReference | null }[];
      }
    ).messages;
  const id = crypto.randomUUID();
  const sent = { id, text: "Here is an issue about a missing receipt." };
  expect((await request(url, sent, stranger)).status).toBe(404);
  expect((await request("web/agents/another/messages", sent, owner)).status).toBe(404);
  const firstPost = await request(url, sent, owner);
  expect(firstPost.status).toBe(202);
  const accepted = await firstPost.json() as { accepted: boolean; run?: { turn_id: string; scope: string } };
  const replay = await request(url, sent, owner);
  expect(replay.status).toBe(202);
  expect(await replay.json()).toEqual(accepted);
  const pending = (await read())[0];
  if (env.RUN_OUTCOMES === "record") {
    expect(accepted.run).toMatchObject({ turn_id: expect.any(String), scope: expect.any(String) });
    expect(pending.run).toMatchObject({ ...accepted.run, outcome: "queued" });
  } else {
    expect(accepted).toEqual({ accepted: true });
    expect(pending).not.toHaveProperty("run");
  }
  expect((await request(url, { ...sent, text: "other content" }, owner)).status).toBe(409);
  const person = (await reg().webViewer(owner.split("=")[1]))!.person;
  const brain = (env as unknown as Env).BRAIN.getByName(`${tenant}:user:${person}`);
  model.replies([call("send_message", { text: "Check the delivery receipt." })], [say("")]);
  await wake(brain);
  const rows = await read();
  expect(rows.map((x) => x.text)).toEqual([sent.text, "Check the delivery receipt."]);
  if (env.RUN_OUTCOMES === "record") expect(rows[0].run).toEqual(rows[1].run);
  else expect(rows[0]).not.toHaveProperty("run");
  let readPanel: (() => Promise<Response>) | undefined;
  if (env.RUN_OUTCOMES === "record") {
    const canonical = await runInDurableObject(brain,(_brain,state) => state.storage.sql.exec("SELECT id AS turn_id,outcome,reason AS reason_code,started AS started_at,ended AS ended_at FROM turn_runs").one());
    expect(rows[1].run).toEqual({...canonical,scope:`${tenant}:user:${person}`});
    const ref = rows[1].run!;
    expect(ref).toMatchObject({outcome:"delivered",reason_code:"channel_accepted"});
    const panelPath = `agents/${tenant}/runs/${encodeURIComponent(ref.turn_id)}?` + new URLSearchParams({scope:ref.scope});
    const {api_key} = await reg().createTenant(tenant,tenant);
    const entry = {issuer:"web",realm:tenant,subject:person};
    const open = (identity: typeof entry) => request(panelPath,undefined,"",{
      Authorization:"Bearer "+api_key, "X-Aoa-Viewer":JSON.stringify({entry:identity})
    });
    readPanel = () => open(entry);
    const expected = {turn_id:ref.turn_id,outcome:ref.outcome,reason_code:ref.reason_code,started_at:ref.started_at,ended_at:ref.ended_at};
    const panel = await readPanel();
    expect(panel.status).toBe(200);
    expect(await panel.json()).toMatchObject(expected);
    expect((await open({...entry,subject:"web/other"})).status).toBe(404);
    expect((await open({...entry,realm:"other-pilot"})).status).toBe(404);
    // The earlier recorder kept the inbound reference but omitted its web entry.
    await runInDurableObject(brain,(_brain,state) => {
      state.storage.sql.exec("UPDATE turn_runs SET authority=? WHERE id=?",JSON.stringify({kind:"chat",entry:null}),ref.turn_id);
    });
    expect(await (await readPanel()).json()).toMatchObject(expected);
  } else expect(rows[1]).not.toHaveProperty("run");
  expect(
    (
      await request(
        url,
        { id: crypto.randomUUID(), text: "Which one?", replyTo: rows[1].id },
        owner,
      )
    ).status,
  ).toBe(202);
  model.replies([call("send_message", { text: "The latest receipt." })], [say("")]);
  await wake(brain);
  expect((await read())[2]).toMatchObject({quote: rows[1].text, quote_author: "agent"});
  expect(JSON.stringify(modelCalls.at(-1).input)).toContain("Check the delivery receipt.");
  const second = await member("sub-real", email);
  expect(await read(second)).toHaveLength(4);
  if (env.RUN_OUTCOMES === "record") {
    const last = (await read(second))[3].run!;
    await runInDurableObject(brain,(_brain,state) => {
      // An older delivery can survive without a recorded logical turn.
      state.storage.sql.exec("DELETE FROM turn_runs WHERE id=?", last.turn_id);
    });
    expect((await read(second)).slice(2).map(message => message.run)).toEqual([null, null]);
  }
  const personQuote = await request(url, { id: crypto.randomUUID(), text: "Original request?", replyTo: rows[0].id }, owner);
  expect(personQuote.status).toBe(202);
  expect((await read()).at(-1)).toMatchObject({ quote: rows[0].text, quote_author: "person" });
  await runInDurableObject(reg(), (_instance, state) => {
    state.storage.sql.exec("DELETE FROM web_members WHERE tenant = ?", tenant);
  });
  expect((await request(url, undefined, owner)).status).toBe(404);
  expect((await request(url, sent, second)).status).toBe(404);
  if (readPanel) expect((await readPanel()).status).toBe(404);
  expect((await request("web/invitations/accept", { invite: token }, owner)).status).toBe(403);
});

it("expires and replaces unclaimed invitations and grants exactly one first owner under concurrent claims", async () => {
  const tenant = "web-claim";
  const email = "claim-test@gmail.com";
  const expired = await invite(tenant, email);
  const owner = await member("claim-one", email);
  const other = await member("claim-two", email);
  const claim = (invite: string, session: string) =>
    request("web/invitations/accept", { invite }, session);

  await runInDurableObject(reg(), (_instance, state) => {
    state.storage.sql.exec("UPDATE web_owner_invites SET expires = 0 WHERE tenant = ?", tenant);
  });
  expect((await claim(expired, owner)).status).toBe(403);
  const replaced = await reg().inviteWebOwner(tenant, email);
  const current = await reg().inviteWebOwner(tenant, email);
  expect((await claim(replaced!, owner)).status).toBe(403);
  const claims = await Promise.all([claim(current!, owner), claim(current!, other)]);
  expect(claims.map((r) => r.status).sort()).toEqual([200, 403]);
  const counts = await runInDurableObject(reg(), (_instance, state) => {
    const count = (query: string) => state.storage.sql.exec<{ n: number }>(query, tenant).one().n;
    return [
      count("SELECT COUNT(*) AS n FROM web_members WHERE tenant = ?"),
      count(
        "SELECT COUNT(*) AS n FROM web_membership_audit WHERE tenant = ? AND action = 'owner.claimed'",
      ),
    ];
  });
  expect(counts).toEqual([1, 1]);
  expect(await reg().inviteWebOwner(tenant, email)).toBeNull();
});

it("reconnects and pages backwards across messages sharing the same timestamp without losing a row", async () => {
  const tenant = "web-pages";
  const email = "pages-test@gmail.com";
  const invitation = await invite(tenant, email);
  const session = await member("pages-one", email);
  expect((await request("web/invitations/accept", { invite: invitation }, session)).status).toBe(
    200,
  );
  const url = `web/agents/${tenant}/messages`;
  const first = { id: crypto.randomUUID(), text: "first" };
  const writes = await Promise.all([
    request(url, first, session),
    request(url, { ...first, text: "second" }, session),
  ]);
  expect(writes.map((r) => r.status).sort()).toEqual([202, 409]);
  const person = (await reg().webViewer(session.split("=")[1]))!.person;
  const brain = (env as unknown as Env).BRAIN.getByName(`${tenant}:user:${person}`);
  for (let i = 0; i < 52; ++i) await brain.webPost(crypto.randomUUID(), String(i));
  await runInDurableObject(brain, (_instance, state) => {
    state.storage.sql.exec("UPDATE inbox SET received_at = 1000 WHERE source = 'web'");
  });
  const page = async (suffix = "") =>
    (await (await request(url + suffix, undefined, session)).json()) as {
      messages: { id: string; at: number; seq: number }[];
      more: boolean;
    };
  const cursor = (row: { seq: number }) => String(row.seq);
  const newest = await page();
  expect(newest.more).toBe(true);
  expect(newest.messages).toHaveLength(50);
  const older = await page("?before=" + cursor(newest.messages[0]));
  expect(older.more).toBe(false);
  expect(older.messages).toHaveLength(3);
  expect(new Set([...older.messages, ...newest.messages].map((m) => m.id)).size).toBe(53);
  expect((await page("?after=" + cursor(older.messages.at(-1)!))).messages).toEqual(
    newest.messages,
  );
  const late = crypto.randomUUID();
  await brain.webPost(late, "visible after the poll");
  await runInDurableObject(brain, (_instance, state) => {
    state.storage.sql.exec("UPDATE inbox SET received_at=999 WHERE source_id=?", late);
  });
  expect(
    (await page("?after=" + cursor(newest.messages.at(-1)!))).messages.map((row) => row.id),
  ).toEqual(["p:" + late]);
});

it("lists only configured chat channel kinds for each workspace in the viewer's session", async () => {
  const email = "channel-directory@gmail.com";
  const connected = "session-chat", empty = "session-empty", other = "session-hidden";
  const first = await invite(connected, email);
  const second = await invite(empty, email);
  await reg().createTenant(other, other);
  const cookie = await member("channel-directory", email);
  for (const code of [first, second])
    expect((await request("web/invitations/accept", { invite: code }, cookie)).status).toBe(200);
  for (const [tenant, appId] of [[connected, "cli_one"], [connected, "cli_two"], [other, "cli_hidden"]])
    await reg().setFeishuApp(tenant, { app_id: appId, app_secret: "private-secret", transport: "long_connection" });
  const session = await request("web/session", undefined, cookie);
  expect(session.status).toBe(200);
  expect((await session.json() as { agents: unknown[] }).agents).toEqual([
    { id: connected, name: connected, role: "owner", chat_channels: [{ id: "feishu", display_name: "飞书", linking:"code" }] },
    { id: empty, name: empty, role: "owner", chat_channels: [] },
  ]);
  const off = await runInDurableObject(reg(), async (_instance, state) => {
    const disabled = new Registry(state, { ...env as unknown as Env, CONNECTORS_OFF: "feishu" });
    return (await disabled.refreshWebSession(cookie.slice("__Host-aoa-session=".length)))?.agents;
  });
  expect(off?.map(agent => [agent.id, agent.chat_channels])).toEqual([[connected, []], [empty, []]]);
  expect((await request("web/session")).status).toBe(401);
});

it("serves the current shell on a bookmarked route even when the browser validates an earlier build", async () => {
  const assets = {
    fetch: async (request: Request) => {
      expect(request.url).toBe(origin + "/");
      expect(request.headers.has("if-none-match")).toBe(false);
      return new Response(request.method === "HEAD" ? null : "current bundle", {
        headers: { ETag: '"new"', "Content-Type": "text/html", "Cache-Control": "public,max-age=3600" },
      });
    },
  };
  for (const path of [
    "/",
    "/a/web-claim",
    "/a/web-claim/workflows",
    "/a/web-claim/workflows/" + "a".repeat(64),
    "/a/web-claim/workflows/mcpwf_" + "a".repeat(16),
    "/a/web-claim/settings",
    "/a/web-claim/settings/github",
    "/a/web-claim/settings/tools",
    "/a/web-claim/settings/authorizations",
    "/a/web-claim/settings/authorizations/" + "a".repeat(32),
    "/a/web-claim/settings/account",
    "/a/web-claim/settings/account?section=identity",
    "/a/web-claim/?places",
    "/a/web-claim?place=room-1&turn=turn-1",
    "/a/web-claim?turn=turn-1",
    "/a/web-claim/workflows/",
    "/settings",
    "/a/web-claim/members",
    "/a/web-claim/works",
    "/a/web-claim/works/fca7f579-f439-454d-bf70-9e6b300e1840",
    "/a/web-claim/settings/members",
    "/account/agents",
  ]) {
    for (const method of ["GET", "HEAD"]) {
      const response = await worker.fetch(
        new Request(origin + path, { method, headers: { "If-None-Match": '"old"' } }),
        { ...env, ASSETS: assets } as unknown as Env,
        {} as ExecutionContext,
      );
      expect(response.status, method + " " + path).toBe(200);
      expect(response.headers.get("Content-Type")).toContain("text/html");
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(response.headers.has("etag")).toBe(false);
      expect(await response.text()).toBe(method === "HEAD" ? "" : "current bundle");
    }
  }
});

it("returns an HTML 404 only for browser workspace links", async () => {
  const assets = { fetch: vi.fn((req: Request) => new Response(req.method === "HEAD" ? null : "console", {
    headers: { "Content-Type": "text/html" },
  })) };
  const request = (path: string, accept: string, method = "GET") => worker.fetch(
    new Request(origin + path, { method, headers: { Accept: accept } }),
    { ...env, ASSETS: assets } as unknown as Env, {} as ExecutionContext,
  );
  for (const method of ["GET", "HEAD"]) {
    const html = await request("/a/unknown-workspace/settings/missing", "text/html,*/*;q=0.8", method);
    expect(html.status).toBe(404);
    expect(html.headers.get("Cache-Control")).toBe("no-store");
    expect(html.headers.get("Vary")).toContain("Accept");
    expect(await html.text()).toBe(method === "HEAD" ? "" : "console");
  }
  for (const [path, accept] of [
    ["/a/example/missing.json", "text/html"], ["/a/example/missing", ""], ["/a/example/missing.js", "text/html"], ["/v1/unknown", "text/html"],
    ["/a/example/missing", "text/html;q=0"], ["/a/example/missing", "application/json,text/html;q=0.2"],
  ]) {
    const res = await request(path, accept);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not found" });
  }
  const existing = await request("/a/web-claim/old-link", "text/html");
  const missing = await request("/a/no-such-workspace/old-link", "text/html");
  expect([existing.status, await existing.text()]).toEqual([missing.status, await missing.text()]);
  expect(Object.fromEntries(existing.headers)).toEqual(Object.fromEntries(missing.headers));
  expect(assets.fetch).toHaveBeenCalledTimes(4);
});

it("keeps unknown paths, writes and API requests out of the console shell", async () => {
  const assets = { fetch: vi.fn() };
  const fetch = (path: string, method = "GET") => worker.fetch(
    new Request(origin + path, { method }),
    { ...env, ASSETS: assets } as unknown as Env,
    {} as ExecutionContext,
  );
  for (const path of [
    "/a/web-claim/unknown", "/a/web-claim/settings/other", "/a/web-claim/workflows/short",
    "/a/web-claim/settings/authorizations/short", "/a/web-claim/works/not-a-uuid",
    "/a/-invalid/works", "/a/" + "a".repeat(41), "/a/web-claim//works", "/v1/unknown",
  ]) {
    const response = await fetch(path);
    expect(response.status, path).toBe(404);
    expect(await response.json()).toEqual({ error: "not found" });
  }
  expect((await fetch("/a/web-claim/workflows", "POST")).status).toBe(404);
  const api = await fetch("/v1/web/session");
  expect(api.status).toBe(401);
  expect(api.headers.get("Content-Type")).toContain("application/json");
  expect(assets.fetch).not.toHaveBeenCalled();
});

it("admits only verified invited Gmail accounts, then binds the role to the Google subject and isolates private chats", async () => {
  const tenant = "members-login";
  const ownerEmail = "owner-login@gmail.com";
  const ownerInvite = await invite(tenant, ownerEmail);
  const owner = await member("owner-login", ownerEmail);
  expect((await request("web/invitations/accept", { invite: ownerInvite }, owner)).status).toBe(
    200,
  );
  const url = `web/agents/${tenant}/members`;
  const sign = await google();
  async function loginAs(sub: string, email: string, verified = true) {
    const c = await challenge();
    return request(
      "web/login",
      { credential: await sign(c.nonce, sub, email, audience, verified) },
      c.cookie,
    );
  }
  const email = "member-login@gmail.com";
  const invitation = { action: "invite", email: email.toUpperCase(), role: "member" };
  const invited = await request(url, invitation, owner);
  expect(invited.status).toBe(200);
  const first = await invited.json();
  expect(await (await request(url, invitation, owner)).json()).toEqual(first);
  for (const wrong of [
    "member.login@gmail.com",
    "member-login+tag@gmail.com",
    "unlisted@gmail.com",
  ]) {
    const denied = await loginAs("wrong", wrong);
    expect(denied.status).toBe(403);
    expect(denied.headers.getSetCookie()).toEqual([]);
  }
  expect((await loginAs("unverified", email, false)).status).toBe(401);
  const allowed = await loginAs("guest-1", email);
  expect(allowed.status).toBe(200);
  const guest = getCookie(allowed, "__Host-aoa-session");
  expect(await (await request("web/session", undefined, guest)).json()).toMatchObject({
    agents: [{ id: tenant, role: "member" }],
  });
  expect((await loginAs("new-sub-with-same-email", email)).status).toBe(403);
  const directory = (await (await request(url, undefined, owner)).json()) as {
    entries: { id: string; email: string; role: string; state: string }[];
  };
  expect(directory.entries).toHaveLength(2);
  const joined = directory.entries.find((e) => e.email === email)!;
  expect(joined).toMatchObject({ role: "member", state: "active", joinedAt: expect.any(Number) });
  expect(directory.entries.find((e) => e.email === ownerEmail)).toMatchObject({
    role: "owner",
    joinedAt: expect.any(Number),
  });
  expect((await request(url, undefined, guest)).status).toBe(403);
  expect(
    (await request(url, { action: "invite", email: "new@gmail.com", role: "admin" }, guest)).status,
  ).toBe(403);
  const messages = `web/agents/${tenant}/messages`;
  await request(messages, { id: crypto.randomUUID(), text: "owner only" }, owner);
  expect(await (await request(messages, undefined, guest)).json()).toMatchObject({ messages: [] });
  expect(
    (await request(messages, { id: crypto.randomUUID(), text: "member only" }, guest)).status,
  ).toBe(202);
  expect(JSON.stringify(await (await request(messages, undefined, owner)).json())).not.toContain(
    "member only",
  );
  expect((await request(url, { action: "remove", id: joined.id }, owner)).status).toBe(200);
  expect((await request(messages, undefined, guest)).status).toBe(404);
  expect((await request("web/session", undefined, guest)).status).toBe(401);
  expect((await loginAs("guest-1", email)).status).toBe(403);
  await request(url, invitation, owner);
  const rejoined = await loginAs("guest-1", email);
  expect(rejoined.status).toBe(200);
  expect((await request(url, { action: "remove", id: joined.id }, owner)).status).toBe(409);
});

it("supports operator invitations, cancellation, expiry, tenant isolation and owner-only changes to administrators", async () => {
  const tenant = "members-ops";
  const ownerEmail = "ops-owner@gmail.com";
  const ownerInvite = await invite(tenant, ownerEmail);
  const owner = await member("ops-owner", ownerEmail);
  await request("web/invitations/accept", { invite: ownerInvite }, owner);
  const url = `web/agents/${tenant}/members`,
    ops = `admin/tenants/${tenant}/web-members`;
  const headers = { Authorization: "Bearer test-admin" };
  const adminInvite = { action: "invite", email: "ops-admin@gmail.com", role: "admin" };
  const entry = async (r: Response, email: string) => {
    expect(r.status).toBe(200);
    return (
      (await r.json()) as { entries: { id: string; email: string; state: string; role: string }[] }
    ).entries.find((x) => x.email === email)!;
  };
  expect((await request(ops, adminInvite)).status).toBe(401);
  expect((await request(ops, { ...adminInvite, role: "owner" }, "", headers)).status).toBe(400);
  expect(
    (await request(ops, { ...adminInvite, email: "user@example.org" }, "", headers)).status,
  ).toBe(400);
  const pending = await entry(await request(ops, adminInvite, "", headers), adminInvite.email);
  expect(pending.state).toBe("pending");
  await request(url, { action: "cancel", id: pending.id }, owner);
  const identity = { sub: "adm", email: adminInvite.email, expires: Date.now() + 60000 };
  expect(await reg().openWebSession({ ...identity, nonce: crypto.randomUUID() })).toEqual({
    denied: true,
  });
  await request(url, adminInvite, owner);
  await runInDurableObject(reg(), (_instance, state) => {
    state.storage.sql.exec("UPDATE web_member_invites SET expires=0 WHERE tenant=?", tenant);
  });
  expect(await reg().openWebSession({ ...identity, nonce: crypto.randomUUID() })).toEqual({
    denied: true,
  });
  await request(url, adminInvite, owner);
  const admin = await member("adm", adminInvite.email);
  const otherInvite = await invite("other-members", "other-ops@gmail.com");
  const outsider = await member("other-ops", "other-ops@gmail.com");
  await request("web/invitations/accept", { invite: otherInvite }, outsider);
  expect((await request(url, undefined, outsider)).status).toBe(404);
  expect(
    (await request(url, { action: "invite", email: "x@gmail.com", role: "admin" }, outsider))
      .status,
  ).toBe(404);
  const ownerRow = await entry(await request(url, undefined, admin), ownerEmail);
  expect((await request(url, { action: "remove", id: ownerRow.id }, admin)).status).toBe(403);
  const newUser = { action: "invite", email: "ops-member@gmail.com", role: "member" };
  await request(url, newUser, admin);
  const guest = await member("member", newUser.email);
  const original = await entry(await request(url, undefined, admin), newUser.email);
  const promoted = await entry(
    await request(url, { action: "role", id: original.id, role: "admin" }, admin),
    newUser.email,
  );
  expect(promoted.role).toBe("admin");
  expect((await request(url, undefined, guest)).status).toBe(200);
  expect(
    (await request(url, { action: "role", id: promoted.id, role: "member" }, admin)).status,
  ).toBe(403);
  expect((await request(url, { action: "remove", id: promoted.id }, admin)).status).toBe(403);
  expect(
    (await request(url, { action: "role", id: promoted.id, role: "member" }, owner)).status,
  ).toBe(200);
  expect((await request(url, undefined, guest)).status).toBe(403);
});

it("picks up later invitations on an existing Google session and confines revocation to one agent", async () => {
  const account = "existing-session@gmail.com";
  const first = await invite("member-first", account);
  const session = await member("existing-session", account);
  await request("web/invitations/accept", { invite: first }, session);
  const email = "second-owner@gmail.com";
  const second = await invite("member-second", email);
  const owner = await member("second-owner", email);
  await request("web/invitations/accept", { invite: second }, owner);
  const roster = "web/agents/member-second/members";
  await request(roster, { action: "invite", role: "member", email: account }, owner);
  const sessions = await Promise.all([
    request("web/session", undefined, session),
    request("web/session", undefined, session),
  ]);
  for (const r of sessions)
    expect(await r.json()).toMatchObject({
      agents: [
        { id: "member-first", role: "owner" },
        { id: "member-second", role: "member" },
      ],
    });
  const list = (await (await request(roster, undefined, owner)).json()) as {
    entries: { id: string; email: string; state: string }[];
  };
  const joined = list.entries.filter((m) => m.email === account);
  expect(joined).toHaveLength(1);
  expect(joined[0].state).toBe("active");
  await request(roster, { action: "remove", id: joined[0].id }, owner);
  expect(await (await request("web/session", undefined, session)).json()).toMatchObject({
    agents: [{ id: "member-first", role: "owner" }],
  });
  expect((await request("web/agents/member-second/messages", undefined, session)).status).toBe(404);
  const joins = await runInDurableObject(
    reg(),
    (_instance, state) =>
      state.storage.sql
        .exec<{ n: number }>(
          "SELECT COUNT(*) AS n FROM web_member_audit WHERE tenant='member-second' AND action='joined'",
        )
        .one().n,
  );
  expect(joins).toBe(1);
});

it("reopens the requester's web work, forwards one note, and executes only the current card's decision", async () => {
  installFakeModel();
  const tenant = "web-work-pilot",
    email = "work-pilot@gmail.com";
  const grant = await invite(tenant, email);
  const owner = await member("web-work-owner", email);
  await request("web/invitations/accept", { invite: grant }, owner);
  const root = "web/agents/" + tenant;
  const message = crypto.randomUUID();
  model.replies(
    [
      call("hand_over", {
        worker: "sandbox",
        title: "Check tests",
        brief: "Inspect the public example",
        repository: null,
        continue_from: null,
      }),
    ],
    [call("send_message", { text: "I started the inspection." })],
    [say("")],
  );
  expect(
    (
      await request(
        root + "/messages",
        { id: message, text: "Please check the tests in the sandbox." },
        owner,
      )
    ).status,
  ).toBe(202);
  const person = (await reg().webViewer(owner.split("=")[1]))!.person;
  const brain = (env as unknown as Env).BRAIN.getByName(tenant + ":user:" + person);
  await wake(brain);
  const list = async (cookie = owner) =>
    (await (await request(root + "/works", undefined, cookie)).json()) as {
      works: { id: string; message: string; replies: string[] }[];
    };
  expect((await request(root + "/works?page=-1", undefined, owner)).status).toBe(400);
  const works = (await list()).works;
  expect(works).toHaveLength(1);
  const work = works[0];
  if (env.RUN_OUTCOMES === "record") {
    const { run } = work as typeof work & { run: { turn_id: string; scope: string } };
    expect(run).toMatchObject({ turn_id: expect.any(String), scope: tenant + ":user:" + person });
    const panel = await request(root + "/runs/" + run.turn_id + "?" + new URLSearchParams({ scope: run.scope }), undefined, owner);
    expect(panel.status).toBe(200);
    expect(await panel.json()).toMatchObject({ turn_id: run.turn_id });
  } else expect(work).not.toHaveProperty("run");
  expect(work).toMatchObject({ title: "Check tests", message: "p:" + message, state: "进行中" });
  expect(work.replies).toHaveLength(1);
  expect(work).toMatchObject({ resultMessage: null });
  const url = root + "/works/" + work.id;
  await request(
    root + "/members",
    { action: "invite", email: "work-guest@gmail.com", role: "member" },
    owner,
  );
  const guest = await member("web-work-guest", "work-guest@gmail.com");
  expect((await list(guest)).works).toHaveLength(0);
  expect((await request(url, undefined, guest)).status).toBe(404);
  const note = { id: crypto.randomUUID(), text: "Also inspect the fixture." };
  expect((await request(url + "/notes", note, guest)).status).toBe(404);
  expect((await request(url + "/notes", note, owner)).status).toBe(200);
  expect((await request(url + "/notes", note, owner)).status).toBe(200);
  expect((await request(url + "/notes", { ...note, text: "Different note." }, owner)).status).toBe(
    409,
  );
  const detail = async () =>
    (await (await request(url, undefined, owner)).json()) as {
      decision?: { id: string };
      steps: { text: string; summary?: string }[];
      state: string;
    };
  expect(await detail()).toMatchObject({ title: "Check tests" });
  expect((await detail()).steps.filter((e) => e.text === note.text)).toHaveLength(1);
  for (const [seq, command] of [
    [1, "pwd"],
    [2, "git status"],
  ] as const) {
    await brain.taskEvent(work.id, seq, "needs_input", {
      id: "question-" + seq,
      command,
      source: "gate",
    });
    model.replies([say("")]);
    await wake(brain);
  }
  const question = (await detail()).decision!.id;
  expect(
    (
      await request(
        url + "/decision",
        { question: "ask:" + work.id + ":1", option: "allow" },
        owner,
      )
    ).status,
  ).toBe(409);
  expect((await request(url + "/decision", { question, option: "deny" }, guest)).status).toBe(404);
  // A task that depends on a repository grant can still be identified by the
  // request, but its command and the option to approve must stay inside the grant.
  const guard = "task_anchors:" + work.id;
  await runInDurableObject(brain, (_, state) => {
    state.storage.sql.exec("INSERT INTO meta(key,value) VALUES (?,?)", guard, "[]");
  });
  expect((await list()).works[0]).toMatchObject({
    title: "Please check the tests in the sandbox.",
  });
  expect((await detail()).decision).toBeUndefined();
  expect(await detail()).toMatchObject({ title: "Please check the tests in the sandbox." });
  expect((await request(url + "/decision", { question, option: "allow" }, owner)).status).toBe(409);
  await runInDurableObject(brain, (_, state) => {
    state.storage.sql.exec("DELETE FROM meta WHERE key=?", guard);
  });
  const delivered = (await (await request(url, undefined, owner)).json()) as { askMessage: string };
  const { messages: activeMessages } = await (await request(root + "/messages", undefined, owner)).json() as {messages:ChatMessage[]};
  const prompt = activeMessages.find(message => message.id === delivered.askMessage)?.text;
  expect(prompt).toContain("git status");
  expect(prompt).toContain("Reply to this question to say whether the worker may proceed.");
  expect(prompt).not.toMatch(/(?:approve|deny) [A-Z0-9]{4}/);
  const choice = { question, option: "allow" };
  expect((await request(url + "/decision", choice, owner)).status).toBe(202);
  expect((await request(url + "/decision", choice, owner)).status).toBe(202);
  expect((await request(url + "/decision", { ...choice, option: "deny" }, owner)).status).toBe(409);
  model.replies(
    [
      call("answer_task", {
        task_id: work.id,
        decision: "allow",
        reason: "The requester confirmed the displayed command.",
      }),
    ],
    [say("")],
  );
  await wake(brain);
  expect((await detail()).steps.map((e) => e.text)).toContain("已批准");
  await brain.taskEvent(work.id, 3, "needs_input", {
    id: "question-3",
    command: "pwd",
    source: "gate",
  });
  model.replies([say("")]);
  await wake(brain);
  const nextQuestion = (await detail()).decision!.id;
  expect(
    (await request(url + "/decision", { question: nextQuestion, option: "deny" }, owner)).status,
  ).toBe(202);
  model.replies(
    [
      call("answer_task", {
        task_id: work.id,
        decision: "deny",
        reason: "The requester declined.",
      }),
    ],
    [say("")],
  );
  await wake(brain);
  expect((await detail()).steps.map((e) => e.text)).toContain("已拒绝");
  await brain.taskEvent(work.id, 4, "result", { text: "Checked the public test fixture." });
  const done = await detail();
  expect((await list()).works[0].replies).toContain(delivered.askMessage);
  expect(done.state).toBe("已完成");
  expect(done.steps.at(-1)?.text).toBe("Checked the public test fixture.");
  expect(done).toMatchObject({ resultMessage: null });
  expect(done.steps.at(-1)?.summary).toBeUndefined();
  model.replies([call("send_message", { text: "Here is the final test report." })], [say("")]);
  await wake(brain);
  const conversation = (await (await request(root + "/messages", undefined, owner)).json()) as {
    messages: { id: string; text: string }[];
  };
  const report = conversation.messages.find(
    (item) => item.text === "Here is the final test report.",
  );
  expect(report).toBeDefined();
  expect((await list()).works[0]).toMatchObject({ resultMessage: report!.id });
  // A final delivery can share a run with housekeeping that has its own principal.
  await runInDurableObject(brain, (_, state) => {
    state.storage.sql.exec(
      `INSERT INTO inbox(source,source_id,kind,session_key,principal,status,run_id,received_at)
       SELECT 'timer','coalesced-timer','timer.fired',session_key,'{"id":"timer"}','done',run_id,received_at
       FROM inbox WHERE kind='worker.result' LIMIT 1`,
    );
  });
  expect((await detail()).steps.at(-1)).toMatchObject({
    summary: report!.text,
    text: "Checked the public test fixture.",
  });
  await runInDurableObject(brain, (_, state) => {
    state.storage.sql.exec("INSERT INTO meta(key,value) VALUES (?,?)", guard, "[]");
  });
  expect((await detail()).steps.at(-1)?.summary).toBeUndefined();
  expect((await detail()).steps.at(-1)?.text).toBe("结果");
  await runInDurableObject(brain, (_, state) => {
    state.storage.sql.exec("DELETE FROM meta WHERE key=?", guard);
  });
  // A reply that also answers another worker's callback stays in the conversation.
  await runInDurableObject(brain, (_, state) => {
    state.storage.sql.exec(
      `UPDATE inbox SET source='worker',kind='worker.result',principal='{"id":"other-work"}'
       WHERE source_id='coalesced-timer'`,
    );
  });
  expect((await detail()).steps.at(-1)?.summary).toBeUndefined();
  expect((await list(guest)).works).toHaveLength(0);
  expect(
    (
      await request(
        root + "/messages",
        {
          id: crypto.randomUUID(),
          text: "I have reviewed this decision.",
          replyTo: "p:decision:" + nextQuestion,
        },
        owner,
      )
    ).status,
  ).toBe(202);
});

it("checks the web session, live membership and CSRF on the agent API aliases", async () => {
  const tenant = "connector-session";
  const email = "connector-session@gmail.com";
  const invitation = await invite(tenant, email);
  const cookie = await member("connector-session-sub", email);
  const base = "web/agents/" + tenant + "/connectors/github/";
  const serverHeaders = {
    Authorization: "Bearer test-admin",
    "X-Aoa-Viewer": JSON.stringify({ viewerRole: "agentAdmin" }),
  };
  expect((await request(base + "readiness", undefined, "", serverHeaders)).status).toBe(401);
  expect((await request(base + "readiness", undefined, cookie)).status).toBe(404);
  expect((await request("web/invitations/accept", { invite: invitation }, cookie)).status).toBe(200);
  expect((await request(base + "readiness", undefined, cookie)).status).toBe(200);
  const missing = "a".repeat(32);
  const remove = (extra: Record<string, string>) => exports.default.fetch(new Request(
    origin + "/v1/" + base + "authorizations/" + missing, {
      method: "DELETE",
      headers: { Cookie: cookie, Origin: origin, "Content-Type": "application/json", "X-AOA-Web": "1", ...extra },
    },
  ));
  for (const bad of [{ Origin: "https://other.test" }, { "X-AOA-Web": "" }, { "Content-Type": "text/plain" }])
    expect((await remove(bad)).status).toBe(403);
  expect((await remove({})).status).toBe(404);
  const ownList = await request(base + "authorizations", undefined, cookie, serverHeaders);
  expect(ownList.status).toBe(200);
  expect(ownList.headers.get("vary")).toContain("Cookie");
  expect(await ownList.json()).toMatchObject({ authorizations: [] });
  await runInDurableObject(reg(), (_, state) => {
    state.storage.sql.exec("UPDATE web_sessions SET expires=0 WHERE sub=?", "connector-session-sub");
  });
  for (const path of [base + "readiness", base.replace("web/", "") + "readiness"])
    expect((await request(path, undefined, cookie, serverHeaders)).status).toBe(401);
});

it.runIf(env.RUN_OUTCOMES === "record")("reauthorizes a bookmarked run against the workbench session before a 304", async () => {
  const tenant = "web-run-panel";
  const sub = crypto.randomUUID();
  const email = sub + "@gmail.com";
  const invitation = await invite(tenant, email);
  const cookie = await member(sub, email);
  await request("web/invitations/accept", { invite: invitation }, cookie);
  const account = await reg().webViewer(cookie.split("=")[1]);
  if (!account) throw new Error("expected an active session");
  const scope = tenant + ":user:run-fixture";
  const id = await runInDurableObject(env.BRAIN.getByName(scope), (_, state) => {
    const turns = new TurnRuns(state.storage.sql);
    return turns.admit("fixture", "receipt", { kind: "workflow", entry: null }, Date.now(), "deciding");
  });
  const path = "web/agents/" + tenant + "/runs/" + id + "?scope=" + encodeURIComponent(scope);
  expect((await request(path)).status).toBe(401);
  expect((await request(path, undefined, cookie)).status).toBe(404);
  await reg().setConnectorAdmins(tenant, [{ issuer: "web", realm: tenant, subject: account.person }]);
  const panel = await request(path, undefined, cookie);
  expect(panel.status).toBe(200);
  const stop = "web/agents/" + tenant + "/runs/" + id + "/stop?scope=" + encodeURIComponent(scope);
  expect((await request(stop, { expected_revision: 1 }, cookie, { Origin: "https://other.test" })).status).toBe(403);
  expect((await request(stop, {}, cookie)).status).toBe(400);
  const cached = { "If-None-Match": panel.headers.get("etag")! };
  expect((await request(path, undefined, cookie, cached)).status).toBe(304);
  await reg().setConnectorAdmins(tenant, []);
  expect((await request(path, undefined, cookie, cached)).status).toBe(404);
});

it.runIf(env.RUN_OUTCOMES === "record")("opens a delivered message's run with its owner's cookie and keeps the receipt when stop is requested", async () => {
  installFakeModel();
  const tenant = "web-run-from-history";
  const sub = crypto.randomUUID();
  const email = sub + "@gmail.com";
  const invitation = await invite(tenant, email);
  const cookie = await member(sub, email);
  const root = "web/agents/" + tenant;
  const messages = root + "/messages";
  expect((await request("web/invitations/accept", { invite: invitation }, cookie)).status).toBe(200);
  const receipt = await request(messages, { id: crypto.randomUUID(), text: "Send me the receipt." }, cookie);
  expect(receipt.status).toBe(202);
  const account = await reg().webViewer(cookie.split("=")[1]);
  if (!account) throw new Error("expected an active web session");
  model.replies([call("send_message", { text: "Here is the receipt." })], [say("")]);
  await wake((env as unknown as Env).BRAIN.getByName(tenant + ":user:" + account.person));

  const history = await request(messages, undefined, cookie);
  expect(history.status).toBe(200);
  const { messages: rows } = (await history.json()) as { messages: ChatMessage[] };
  const answer = rows.find(row => row.author === "agent" && row.text === "Here is the receipt.");
  expect(answer?.run).toMatchObject({ turn_id: expect.any(String), scope: expect.any(String), outcome: "delivered" });
  const ref = answer!.run!;
  const run = root + "/runs/" + encodeURIComponent(ref.turn_id);
  const query = "?" + new URLSearchParams({ scope: ref.scope });
  expect((await request(run + query)).status).toBe(401);
  const panel = await request(run + query, undefined, cookie);
  expect(panel.status).toBe(200);
  const detail = await panel.json() as { revision: number };
  expect(detail).toMatchObject({ turn_id: ref.turn_id, outcome: ref.outcome, can: { stop: false } });
  const stop = run + "/stop" + query;
  const revision = { expected_revision: detail.revision };
  expect((await request(stop, revision, cookie, { "X-AOA-Web": "" })).status).toBe(403);
  // Stopping an already delivered run returns its final receipt with the same revision.
  const stopped = await request(stop, revision, cookie);
  expect(stopped.status).toBe(200);
  expect(await stopped.json()).toMatchObject({ turn_id: ref.turn_id, outcome: "delivered", revision: detail.revision });
});

it("preserves the accepted receipt when ingest does not retain a web input", async () => {
  const stub = env.BRAIN.getByName("no-inbox-row:user:member");
  await runInDurableObject(stub, async (brain, state) => {
    const ingest = vi.spyOn(brain, "ingest").mockResolvedValue({ accepted: true, duplicate: false });
    try {
      const receipt = await brain.webPost(crypto.randomUUID(), "Check the receipt.");
      expect(receipt).toEqual(env.RUN_OUTCOMES === "record" ? { accepted: true, run: null } : { accepted: true });
      expect(ingest).toHaveBeenCalledOnce();
      expect(state.storage.sql.exec("SELECT id FROM inbox").toArray()).toEqual([]);
    } finally {
      ingest.mockRestore();
    }
  });
});

it("shows active private cancellation choices only to their addressee and hides them after a choice", async () => {
  const tenant = "web-private-choice";
  const email = "private-choice-fixture@gmail.com";
  const token = await invite(tenant, email);
  const owner = await member("private-choice-owner", email);
  expect((await request("web/invitations/accept", { invite: token }, owner)).status).toBe(200);
  const person = (await reg().webViewer(owner.split("=")[1]))!.person;
  const brain = (env as unknown as Env).BRAIN.getByName(tenant + ":user:" + person);
  const target = JSON.stringify({ connector: "web", address: { session: webSessionKey } });
  const key = "asked_which:session:" + person;
  const choice = { question: "which:call", ids: ["draft", "publish"] };
  await runInDurableObject(brain, (_, state) => {
    const sql = state.storage.sql;
    sql.exec("INSERT INTO sessions(id,session_key,target,created_at,updated_at) VALUES ('session',?,?,1,1)", webSessionKey, target);
    for (const id of choice.ids) {
      const event = sql.exec<{id:number}>("INSERT INTO inbox(source,source_id,kind,session_key,principal,text,received_at) VALUES ('web',?,'message',?,'{}',?,1) RETURNING id", id,webSessionKey,"example " + id).one();
      sql.exec(`INSERT INTO continuations(id,session_id,events,connector,tool,args,target,subject,condition,generation,interaction,until,status,created_at,person)
        VALUES (?,'session',?,'web','example','{}',?,'subject','condition',1,?,?,'waiting',1,?)`,
        id, JSON.stringify({said:[event.id]}),target,id,Date.now()+60000,person);
    }
    sql.exec("INSERT INTO meta(key,value) VALUES (?,?)",key,JSON.stringify(choice));
    sql.exec("INSERT INTO outbox(idem,target,text,private,status,next_at,sent_at,created_at) VALUES (?,?, '',1,'sent',0,2,2)",choice.question,target);
  });
  const read = async () => {
    const response = await request(`web/agents/${tenant}/messages`, undefined, owner);
    expect(response.status).toBe(200);
    return ((await response.json()) as {messages:ChatMessage[]}).messages.find(message => message.author === "agent")?.text;
  };
  expect(await read()).toContain('1. "example draft"\n2. "example publish"');
  const closed = JSON.stringify({ ...choice, chose: 1 });
  await runInDurableObject(brain, (_, state) => state.storage.sql.exec("UPDATE meta SET value=? WHERE key=?",closed,key));
  expect(await read()).toBe("此问题的详情已隐藏。");
  // The same conversation cannot display a current question assigned to a different person.
  await runInDurableObject(brain, (_, state) => state.storage.sql.exec("UPDATE meta SET key=?,value=? WHERE key=?", "asked_which:session:other",JSON.stringify(choice),key));
  expect(await read()).toBe("此问题的详情已隐藏。");
  expect((await brain.inspect()).outbox.find(row => row.kind === "which")?.text).toBe("");
});
