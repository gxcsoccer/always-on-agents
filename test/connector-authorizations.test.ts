import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import type { Entry } from "../src/connectors/declarations";
import { grantName } from "../src/connectors/github-grant";
import { Registry, registry } from "../src/registry";
import { authorised, someone, setupGithubWorld, TENANT, APP, PUBLIC, world } from "./github-world";

const deployment = env as unknown as Env;
const db = () => registry(deployment);
let tenant: string;
const endpoint = () => `https://console.test/v1/agents/${tenant}/connectors/github/authorizations`;
const operator = { authorization: "Bearer test-admin" };
type Row = { id: string; authorization: { kind: string; state: string; entryType: string; linkedAt: number | null; lastUsedAt: number | null; version?: string; providerLogin?: string | null; member?: Entry } };
function get(headers: Record<string,string>, path = "") {
  return exports.default.fetch(new Request(endpoint() + path, { headers }));
}
async function list(headers: Record<string,string>, path = "") {
  const res = await get(headers, path);
  expect(res.status).toBe(200);
  expect(res.headers.get("cache-control")).toContain("no-store");
  return await res.json() as { authorizations: Row[]; nextPage: number | null };
}
function revoke(headers: Record<string,string>, id: string, version: string, key = "test-revoke") {
  return exports.default.fetch(new Request(endpoint() + "/" + id, { method: "DELETE",
    headers: { ...headers, "If-Match": '"' + version + '"', "Idempotency-Key": key } }));
}
type Person = ReturnType<typeof someone>;
let fixtureApp: Parameters<typeof someone>[1];
const newPerson = () => someone(tenant, fixtureApp);
function entry(person: Person): Entry {
  return { issuer: "feishu", realm: JSON.stringify([person.who.chat_app_id, person.who.tenant_key]), subject: person.openId };
}
let bearer: string;
function backend(who: Entry, role = "member") {
  return { authorization: "Bearer " + bearer, "X-Aoa-Viewer": JSON.stringify({ entry: who, viewerRole: role }) };
}
async function seed(person: Person, gen = 1) {
  const name = await grantName(person.who);
  const account = String(person.account);
  const binding = "bound-" + gen;
  await db().claimGithubPerson(person.who.tenant, account, name, binding, gen);
  const grant = deployment.GITHUB_GRANTS.getByName(name);
  await runInDurableObject(grant, (_instance, state) => state.storage.put("grant", { who: person.who, generation: gen,
    pending: [], bound: person.account, binding, grant: { since: 1200, expires_at: Date.now() + 3600_000, account: person.account,
      version: "synthetic-version", login: "holder-" + account, mark: "synthetic-grant-" + gen } }));
  return grant;
}

beforeEach(async () => {
  tenant = "test-" + crypto.randomUUID().slice(0, 8);
  bearer = (await db().createTenant(tenant, "Fixture tenant")).api_key;
  fixtureApp = { ...APP, app_id: "app_" + tenant.slice(5).replaceAll("-", "") };
  await db().setFeishuApp(tenant, { app_id: fixtureApp.app_id, app_secret: "fixture-secret", transport: "long_connection" });
});

describe("workbench personal authorizations", () => {
  it("shows the member and login only in the tenant admin view and keeps revoke versions owner-only", async () => {
    const first = newPerson(), other = newPerson();
    await seed(first); await seed(other);
    const member = backend(entry(first));
    const admin = backend(entry(first), "agentAdmin");
    expect((await get(admin)).status).toBe(403);
    await db().setConnectorAdmins(tenant, [entry(first)]);
    const memberRows = (await list(member)).authorizations;
    expect(memberRows).toHaveLength(1);
    const [mine] = memberRows;
    expect(mine.id).toMatch(/^[0-9a-f]{32}$/);
    expect(mine.id).not.toBe(await grantName(first.who));
    expect(mine.authorization).toMatchObject({ providerLogin: "holder-" + first.account, version: expect.stringMatching(/^[0-9a-f]{64}$/), linkedAt: 1200, lastUsedAt: null });
    expect(mine.authorization).not.toHaveProperty("member");
    const summary = { kind: "personalOAuth", entryType: "feishu", state: "active", linkedAt: 1200, lastUsedAt: null };
    const adminRows = (await list(admin)).authorizations;
    expect(adminRows).toHaveLength(2);
    expect(adminRows.find(r => r.id === mine.id)?.authorization).toEqual({ ...mine.authorization, member: entry(first) });
    const peer = adminRows.find(r => r.id !== mine.id)!;
    expect(peer.authorization).toEqual({ ...summary, member: entry(other), providerLogin: "holder-" + other.account });
    expect(await (await get(admin, "/" + peer.id)).json()).toEqual(peer);
    const operatorAssertingAdmin = { ...admin, ...operator };
    expect((await list(operatorAssertingAdmin)).authorizations).toEqual(adminRows.map(r => ({ id: r.id, authorization: summary })));
    expect(await (await get(operator, "/" + peer.id)).json()).toEqual({ id: peer.id, authorization: summary });
    expect((await get(member, "/" + peer.id)).status).toBe(404);
    expect((await get(member, "/" + await grantName(first.who))).status).toBe(404);
    const [peerAsOwner] = (await list(backend(entry(other)))).authorizations;
    expect((await revoke(admin, peer.id, peerAsOwner.authorization.version!)).status).toBe(404);
    expect((await list(backend(entry(other)))).authorizations).toEqual([peerAsOwner]);
    expect((await revoke(operator, mine.id, mine.authorization.version!)).status).toBe(404);
    const wrongRealm = { ...entry(first), realm: '["another","realm"]' };
    expect((await list(backend(wrongRealm))).authorizations).toEqual([]);
    const outsiderKey = (await db().createTenant("outside", "Outside")).api_key;
    expect((await get({ ...member, authorization: "Bearer " + outsiderKey }, "/" + mine.id)).status).toBe(404);
    await db().setConnectorAdmins(tenant, []);
    expect((await get(admin, "/" + peer.id)).status).toBe(403);
  });

  it("keeps another tenant's member and login out of admin lists and direct references", async () => {
    const admin = newPerson();
    await seed(admin);
    await db().setConnectorAdmins(tenant, [entry(admin)]);
    const foreign = tenant + "-other";
    await db().createTenant(foreign, "Other fixture tenant");
    const foreignApp = { ...fixtureApp, app_id: fixtureApp.app_id + "_other" };
    await db().setFeishuApp(foreign, { app_id: foreignApp.app_id, app_secret: "fixture-secret", transport: "long_connection" });
    const peer = someone(foreign, foreignApp);
    await seed(peer);
    const [foreignLink] = await db().githubAuthorizationBindings(foreign, { owner: await grantName(peer.who) });
    const headers = backend(entry(admin), "agentAdmin");
    const rows = (await list(headers)).authorizations;
    expect(rows.map(row => row.authorization.member)).toEqual([entry(admin)]);
    expect((await get(headers, "/" + foreignLink.id)).status).toBe(404);
  });

  it("checks the version, commits only once under concurrent replay, and leaves a replacement grant untouched", async () => {
    const first = newPerson(), other = newPerson();
    const stub = await seed(first);
    await seed(other);
    const member = backend(entry(first));
    const [mine] = (await list(member)).authorizations;
    const version = mine.authorization.version!;
    expect((await exports.default.fetch(new Request(endpoint() + "/" + mine.id, { headers: member, method: "DELETE" }))).status).toBe(428);
    expect((await revoke(member, mine.id, "*")).status).toBe(400);
    expect((await revoke(member, mine.id, "0".repeat(64))).status).toBe(412);
    const oldAuthority = { generation: 1, mark: "synthetic-grant-1", account: first.account };
    expect(await stub.holds(oldAuthority)).toBe(true);
    await runInDurableObject(stub, (_instance, state) => state.storage.put("lent:test-work", Date.now()));
    const results = await Promise.all([revoke(member, mine.id, version), revoke(member, mine.id, version)]);
    for (const res of results) {
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ id: mine.id, state: "revoked" });
    }
    expect((await first.stored()).generation).toBe(2);
    expect((await stub.standing()).authorised).toBe(false);
    expect(await runInDurableObject(stub, async (_instance, state) => (await state.storage.list({prefix:"lent:"})).size)).toBe(0);
    expect((await list(member)).authorizations).toEqual([]);
    expect((await get(member, "/" + mine.id)).status).toBe(404);
    expect((await list(backend(entry(other)))).authorizations).toHaveLength(1);
    await seed(first, 2);
    const [replacement] = (await list(member)).authorizations;
    expect(replacement.id).not.toBe(mine.id);
    expect(await stub.holds(oldAuthority)).toBe(false);
    expect((await revoke(member, mine.id, version)).status).toBe(200);
    expect((await revoke(member, replacement.id, replacement.authorization.version!)).status).toBe(409);
    expect((await revoke(member, replacement.id, version, "new-key")).status).toBe(412);
    expect((await list(member)).authorizations).toEqual([replacement]);
  });

  it("refuses an obsolete version when a new OAuth grant reuses the account and the same registry binding", async () => {
    const first = newPerson();
    const stub = await seed(first);
    const member = backend(entry(first));
    const [previous] = (await list(member)).authorizations;
    await runInDurableObject(stub, async (_instance, state) => {
      const held = (await state.storage.get<any>("grant"))!;
      await state.storage.put("grant", { ...held, grant: { ...held.grant, mark: "renewed-by-consent" } });
    });
    const [current] = (await list(member)).authorizations;
    expect(current.id).toBe(previous.id);
    expect(current.authorization.version).not.toBe(previous.authorization.version);
    expect((await revoke(member, current.id, previous.authorization.version!)).status).toBe(412);
    expect((await list(member)).authorizations).toEqual([current]);
  });

  it("backfills an old binding with a stable random reference and leaves unavailable historical times null", async () => {
    const first = newPerson();
    const stub = await seed(first);
    await runInDurableObject(stub, async (_grant, state) => {
      const held = (await state.storage.get<any>("grant"))!;
      delete held.grant;
      await state.storage.put("grant", held);
    });
    await runInDurableObject(db(), async (_registry, state) => {
      state.storage.sql.exec("UPDATE github_people SET console_ref=NULL WHERE tenant=?", tenant);
      // Boot the production migration twice over the legacy rows.
      new Registry(state, deployment);
      const once = state.storage.sql.exec("SELECT console_ref FROM github_people WHERE tenant=?", tenant).one().console_ref;
      new Registry(state, deployment);
      expect(state.storage.sql.exec("SELECT console_ref FROM github_people WHERE tenant=?", tenant).one().console_ref).toBe(once);
    });
    const [row] = (await list(backend(entry(first)))).authorizations;
    expect(row.id).toMatch(/^[0-9a-f]{32}$/);
    expect(row.authorization).toMatchObject({ state: "reauthorization_required", linkedAt: null, lastUsedAt: null, providerLogin: null });
    const admin = newPerson();
    await db().setConnectorAdmins(tenant, [entry(admin)]);
    const [readOnly] = (await list(backend(entry(admin), "agentAdmin"))).authorizations;
    expect(readOnly.authorization).toMatchObject({ member: entry(first), providerLogin: null });
    expect(readOnly.authorization).not.toHaveProperty("version");
    expect((await revoke(backend(entry(first)), row.id, row.authorization.version!)).status).toBe(200);
  });

  it("records successful credential handoff, while reading the projection and checking standing preserve the timestamp", async () => {
    await setupGithubWorld();
    tenant = TENANT;
    bearer = (await db().createTenant(tenant, "Fixture tenant")).api_key;
    const first = someone();
    await authorised(first);
    const member = backend(entry(first));
    const [before] = (await list(member)).authorizations;
    expect(before.authorization.linkedAt).toEqual(expect.any(Number));
    expect(before.authorization.lastUsedAt).toEqual(expect.any(Number));
    await (await first.grant()).standing();
    expect(await (await get(member, "/" + before.id)).json()).toEqual(before);
    expect((await revoke(member, before.id, before.authorization.version!)).status).toBe(200);
    expect((await (await first.grant()).status()).authorised).toBe(false);
  });

  it("coalesces repeated uses, recording a first use, a different grant, or a stale observation immediately", async () => {
    await setupGithubWorld();
    const first = someone();
    await authorised(first);
    const stub = deployment.GITHUB_GRANTS.getByName(await grantName(first.who));
    const repoId = world.repos.get(PUBLIC)!.id;
    type Use = { generation: number; stamp: string | number; at: number };
    const read = () => runInDurableObject(stub, (_instance, state) => state.storage.get<Use>("console-use"));
    const set = (value: Use) => runInDurableObject(stub, (_instance, state) => state.storage.put("console-use", value));
    const call = () => stub.sees(PUBLIC, repoId);
    await runInDurableObject(stub, (_instance, state) => state.storage.delete("console-use"));
    expect(await call()).toMatchObject({ account: first.account });
    const initial = (await read())!;
    const recent = { ...initial, at: Date.now() - 60_000 };
    await set(recent);
    await Promise.all([call(), call()]);
    expect(await read()).toEqual(recent);
    for (const prior of [{ ...recent, generation: recent.generation + 1 }, { ...recent, stamp: "earlier-grant" },
      { ...recent, at: Date.now() - 6 * 60_000 }]) {
      await set(prior);
      await call();
      const next = (await read())!;
      expect(next).toMatchObject({ generation: initial.generation, stamp: initial.stamp });
      expect(next.at).toBeGreaterThan(prior.at);
    }
  });

  it.each(["replaced", "dropped"] as const)("never uses a token %s between decryption and checking the stamp", async change => {
    await setupGithubWorld();
    const first = someone();
    await authorised(first);
    const stub = deployment.GITHUB_GRANTS.getByName(await grantName(first.who));
    const result = await runInDurableObject(stub, async (grant, state) => {
      const original = crypto.subtle.decrypt.bind(crypto.subtle);
      const hook = vi.spyOn(crypto.subtle, "decrypt").mockImplementationOnce(async (...args) => {
        const plaintext = await original(...args);
        const stored = (await state.storage.get<any>("grant"))!;
        if (change === "replaced") stored.grant.version = "replacement";
        else delete stored.grant;
        await state.storage.put("grant", stored);
        return plaintext;
      });
      try {
        const answer = await grant.sees(PUBLIC, world.repos.get(PUBLIC)!.id);
        expect(hook).toHaveBeenCalledOnce();
        return answer;
      } finally { hook.mockRestore(); }
    });
    expect(result).toBe(change === "replaced" ? "later" : "unauthorised");
  });

  it("pages only the tenant's rows and keeps query, missing and method errors stable", async () => {
    for (let i = 0; i < 21; ++i) await seed(newPerson());
    const first = await list(operator);
    const second = await list(operator, "?page=2");
    expect(first.authorizations).toHaveLength(20);
    expect(first.nextPage).toBe(2);
    expect(second.authorizations).toHaveLength(1);
    expect(second.nextPage).toBeNull();
    expect(first.authorizations.map(row => row.id)).not.toContain(second.authorizations[0].id);
    expect((await get(operator, "?owner=another")).status).toBe(400);
    expect((await get(operator, "?page=0")).status).toBe(400);
    expect((await get(operator, "/" + first.authorizations[0].id + "?page=1")).status).toBe(400);
    expect((await get({}, "")).status).toBe(401);
    expect((await exports.default.fetch(new Request(endpoint(), { headers: operator, method: "DELETE" }))).status).toBe(405);
  });
});
