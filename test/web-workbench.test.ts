import { env, exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import worker from "../src/index";
import { registry } from "../src/registry";
import { call, installFakeModel, model, modelCalls, say, wake } from "./helpers";

const origin = "https://agent.test";
const audience = "workbench-test.apps.googleusercontent.com";
const reg = () => registry(env as unknown as Env);
const request = (path: string, body?: object, cookie = "", extra: Record<string, string> = {}) =>
  (exports as any).default.fetch(
    new Request(origin + "/v1/" + path, {
      method: body ? "POST" : "GET",
      headers: {
        Origin: origin,
        "Content-Type": "application/json",
        "X-AOA-Web": "1",
        Cookie: cookie,
        ...extra,
      },
      body: body && JSON.stringify(body),
    }),
  ) as Promise<Response>;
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
  return async (nonce: string, sub: string, email: string, aud = audience) =>
    new SignJWT({ nonce, email, email_verified: true })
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
async function member(sub: string, email: string) {
  const token = await reg().openWebSession({
    sub,
    email,
    nonce: crypto.randomUUID(),
    expires: Date.now() + 60000,
  });
  return "__Host-aoa-session=" + token;
}
async function invite(tenant: string, email: string) {
  await reg().createTenant(tenant, tenant);
  const r = await request(`admin/tenants/${tenant}/web-owner-invitation`, { email }, "", {
    Authorization: "Bearer test-admin",
  });
  expect(r.status).toBe(201);
  return new URLSearchParams(
    new URL(((await r.json()) as { invitation: string }).invitation).hash.slice(1),
  ).get("invite")!;
}

it("verifies Google signature, audience and browser nonce before issuing a non-replayable session", async () => {
  const sign = await google();
  const a = await challenge();
  const b = await challenge();
  const assertion = await sign(a.nonce, "owner-123", "trial@example.org");
  expect((await request("web/login", { credential: assertion }, b.cookie)).status).toBe(401);
  expect(
    (
      await request(
        "web/login",
        { credential: await sign(a.nonce, "owner-123", "trial@example.org", "other-client") },
        a.cookie,
      )
    ).status,
  ).toBe(401);
  const r = await request("web/login", { credential: assertion }, a.cookie);
  expect(r.status).toBe(200);
  const session = getCookie(r, "__Host-aoa-session");
  expect((await request("web/login", { credential: assertion }, a.cookie)).status).toBe(401);
  expect(await (await request("web/session", undefined, session)).json()).toMatchObject({
    email: "trial@example.org",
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
  const stranger = await member("sub-other", "other@example.org");
  expect((await request("web/invitations/accept", { invite: token }, stranger)).status).toBe(403);
  expect((await request("web/invitations/accept", { invite: token }, owner)).status).toBe(200);
  expect((await request("web/invitations/accept", { invite: token }, owner)).status).toBe(200);
  const url = `web/agents/${tenant}/messages`;
  const read = async (cookie = owner) =>
    (
      (await (await request(url, undefined, cookie)).json()) as {
        messages: { id: string; text: string; quote: string | null }[];
      }
    ).messages;
  const id = crypto.randomUUID();
  const sent = { id, text: "Here is an issue about a missing receipt." };
  expect((await request(url, sent, stranger)).status).toBe(404);
  expect((await request("web/agents/another/messages", sent, owner)).status).toBe(404);
  expect((await request(url, sent, owner)).status).toBe(202);
  expect((await request(url, sent, owner)).status).toBe(202);
  expect((await request(url, { ...sent, text: "other content" }, owner)).status).toBe(409);
  const person = (await reg().webViewer(owner.split("=")[1]))!.person;
  const brain = (env as unknown as Env).BRAIN.getByName(`${tenant}:user:${person}`);
  model.replies([call("send_message", { text: "Check the delivery receipt." })], [say("")]);
  await wake(brain);
  const rows = await read();
  expect(rows.map((x) => x.text)).toEqual([sent.text, "Check the delivery receipt."]);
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
  expect((await read())[2].quote).toBe(rows[1].text);
  expect(JSON.stringify(modelCalls.at(-1).input)).toContain("Check the delivery receipt.");
  const second = await member("sub-real", email);
  expect(await read(second)).toHaveLength(4);
  await runInDurableObject(reg(), (_instance, state) => {
    state.storage.sql.exec("DELETE FROM web_members WHERE tenant = ?", tenant);
  });
  expect((await request(url, undefined, owner)).status).toBe(404);
  expect((await request(url, sent, second)).status).toBe(404);
  expect((await request("web/invitations/accept", { invite: token }, owner)).status).toBe(403);
});

it("expires and replaces unclaimed invitations and grants exactly one first owner under concurrent claims", async () => {
  const tenant = "web-claim";
  const email = "claim-test@gmail.com";
  const owner = await member("claim-one", email);
  const other = await member("claim-two", email);
  const claim = (invite: string, session: string) =>
    request("web/invitations/accept", { invite }, session);
  const expired = await invite(tenant, email);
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

it("serves the current shell on a bookmarked route even when the browser validates an earlier build", async () => {
  const assets = {
    fetch: async (request: Request) => {
      expect(new URL(request.url).pathname).toBe("/");
      expect(request.headers.has("if-none-match")).toBe(false);
      return new Response(request.method === "HEAD" ? null : "current bundle", {
        headers: { ETag: '"new"', "Cache-Control": "public,max-age=3600" },
      });
    },
  };
  for (const path of ["/", "/a/web-claim", "/account/agents"]) {
    for (const method of ["GET", "HEAD"]) {
      const response = await worker.fetch(
        new Request(origin + path, { method, headers: { "If-None-Match": '"old"' } }),
        { ...env, ASSETS: assets } as unknown as Env,
        {} as ExecutionContext,
      );
      expect(response.status).toBe(200);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(response.headers.has("etag")).toBe(false);
      expect(await response.text()).toBe(method === "HEAD" ? "" : "current bundle");
    }
  }
});
