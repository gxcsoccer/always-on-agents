import { timerDetailRef } from "../src/timer-console-index";
import { teamWorkflowsEnabled } from "../src/env";
import { BrainStore } from "../src/brain/store";
import { TurnRuns } from "../src/brain/turn-runs";
import { Timers } from "../src/brain/timers";
import { WorkflowQueue } from "../src/brain/workflow-queue";
import { snapshot } from "../src/connectors/declarations/content";
import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import type { Entry } from "../src/connectors/declarations";
import { GithubGrant, grantName } from "../src/connectors/github-grant";
import { Registry, registry } from "../src/registry";
import { call, model, say } from "./helpers";
import { authorised, reported, someone, setupGithubWorld, TENANT, APP, PUBLIC, PRIVATE, useGithubInstallation, world } from "./github-world";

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
  it("projects member-list access on an empty list from verified connector administration", async () => {
    const principal = entry(newPerson());
    await db().setConnectorAdmins(tenant,[principal]);
    expect(await (await get(backend(principal))).json()).toMatchObject({authorizations:[],can:{viewMembers:false}});
    expect(await (await get(backend(principal,"agentAdmin"))).json()).toMatchObject({authorizations:[],can:{viewMembers:true}});
    expect(await (await get(operator)).json()).toMatchObject({authorizations:[],can:{viewMembers:false}});
  });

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
    expect(await (await get(admin, "/" + peer.id)).json()).toEqual({...peer, recentUses:[], affects:{timers:[],workflows:[]}});
    const operatorAssertingAdmin = { ...admin, ...operator };
    expect((await list(operatorAssertingAdmin)).authorizations).toEqual(adminRows.map(r => ({ id: r.id, authorization: summary })));
    expect(await (await get(operator, "/" + peer.id)).json()).toEqual({ id: peer.id, authorization: summary, recentUses:[], affects:{timers:[],workflows:[]} });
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
      expect(await res.json()).toEqual({ id: mine.id, state: "revoked", affects:{timers:[],workflows:[]} });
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

  it("lets the owner bind a different GitHub account after revoking a grant that needs reauthorization", async () => {
    await setupGithubWorld();
    tenant = TENANT;
    bearer = (await db().createTenant(tenant, "Fixture tenant")).api_key;
    const first = someone(), replacement = someone().account;
    await authorised(first);
    const grant = await first.grant();
    await runInDurableObject(grant, async (_instance, state) => {
      const held = (await state.storage.get<any>("grant"))!;
      delete held.grant;
      await state.storage.put("grant", held);
    });
    const owner = backend(entry(first));
    const [old] = (await list(owner)).authorizations;
    expect(old.authorization.state).toBe("reauthorization_required");
    expect((await revoke(owner, old.id, old.authorization.version!)).status).toBe(200);
    await authorised({ ...first, account: replacement });
    expect((await first.stored()).bound).toBe(replacement);
    expect((await revoke(owner, old.id, old.authorization.version!)).status).toBe(200);
    expect(await db().githubGrantsOf(String(replacement))).toContain(await grantName(first.who));
  });

  it.each(["off", "shadow", "dispatch"])("clears a lapsed binding and preserves a newer generation on replay with workflows %s", async (mode) => {
    const owner = newPerson();
    const stub = await seed(owner);
    const name = await grantName(owner.who);
    const [link] = await db().githubAuthorizationBindings(tenant, { owner: name });
    await runInDurableObject(stub, async (_instance, state) => {
      const held = (await state.storage.get<Record<string, unknown>>("grant"))!;
      delete held.grant;
      await state.storage.put("grant", held);
    });
    const [row] = (await list(backend(entry(owner)))).authorizations;
    expect(row.authorization.state).toBe("reauthorization_required");
    const request = { id: link.id, key: "lapsed", version: row.authorization.version!, who: owner.who,
      link, attribution: { actor: entry(owner) }, admin: false };
    // Exercise the durable object's workflow modes even in CI jobs whose deployment has them off.
    const revokeInMode = () => runInDurableObject(stub, (_instance, state) =>
      new GithubGrant(state, { ...deployment, TEAM_WORKFLOWS: mode === "off" ? undefined : mode }).revokeAuthorization(request));
    expect(await revokeInMode()).toMatchObject({ affects: { timers: [], workflows: [] } });
    expect(await db().githubPersonGrant(tenant, link.account)).toBeNull();

    // All registry keys match the receipt; only the newer generation protects this claim.
    expect(await db().claimGithubPerson(tenant, link.account, name, link.binding, 2)).toMatchObject({ how: "new" });
    expect(await revokeInMode()).toMatchObject({ affects: { timers: [], workflows: [] } });
    expect(await db().githubPersonGrant(tenant, link.account)).toEqual({ grant: name, binding: link.binding });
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
    expect(await (await get(member, "/" + before.id)).json()).toEqual({...before,recentUses:[],affects:{timers:[],workflows:[]}});
    expect((await revoke(member, before.id, before.authorization.version!)).status).toBe(200);
    expect((await (await first.grant()).status()).authorised).toBe(false);
  });

  it.runIf(deployment.RUN_OUTCOMES === "record")("links a real private chat read to its recorded turn and excludes a rejected or timed-out request", async () => {
    await setupGithubWorld();
    tenant = TENANT;
    bearer = (await db().createTenant(tenant, "Fixture tenant")).api_key;
    const owner = someone(), headers = backend(entry(owner));
    world.repos.get(PRIVATE)!.members = [owner.account];
    reported(PRIVATE, 7, "Fixture issue");
    const alone = await authorised(owner);
    const scope = tenant + ":user:" + owner.openId;
    model.replies([call("github_read", {repo:PRIVATE, what:"issue", number:7})], [say("")]);
    await alone.says(`请读一下 ${PRIVATE} 的第七个 issue`);
    const [mine] = (await list(headers)).authorizations;
    const detail = async () => (await get(headers, "/" + mine.id)).json<any>();
    const { recentUses } = await detail();
    expect(recentUses).toHaveLength(1);
    expect(recentUses[0].run.scope).toBe(scope);
    const panel = await exports.default.fetch(new Request("https://console.test/v1/agents/" + tenant + "/runs/" +
      recentUses[0].run.turn_id + "?scope=" + encodeURIComponent(scope), {headers}));
    expect(panel.status).toBe(200);
    const grant = await owner.grant(), path = "/repos/" + PRIVATE + "/issues/7", upstream = globalThis.fetch;
    let timeout = false;
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
      if (new URL(input instanceof Request ? input.url : input.toString()).pathname !== path) return upstream(input,init);
      if (timeout) return Promise.reject(Error("timed out"));
      return Promise.resolve(new Response(null,{status:403}));
    });
    const denied = () => grant.read(PRIVATE,world.repos.get(PRIVATE)!.id,{what:"api",path},undefined,false,undefined,undefined,
      {scope,turn_id:"another-turn"});
    expect(await denied()).toMatchObject({answers:[{status:403}]});
    timeout = true;
    expect(await denied()).toBe("unreachable");
    const history = await runInDurableObject(grant, (_i,state) => state.storage.get<any>("console-run-uses"));
    expect(history.items).toEqual(recentUses);
  });

  it.runIf(deployment.RUN_OUTCOMES === "record")("records personal business reads forward, proves their native panels, and forgets purged or replaced turns", async () => {
    await setupGithubWorld();
    tenant = TENANT;
    bearer = (await db().createTenant(tenant, "Fixture tenant")).api_key;
    const owner = someone();
    await authorised(owner);
    const grant = await owner.grant(), scope = tenant + ":user:" + owner.openId;
    const repoId = world.repos.get(PUBLIC)!.id;
    const headers = backend(entry(owner));
    const [mine] = (await list(headers)).authorizations;
    const detail = async () => (await get(headers, "/" + mine.id)).json<any>();
    expect((await detail()).recentUses).toEqual([]);
    await grant.sees(PUBLIC, repoId);
    const raw = () => runInDurableObject(grant, (_i, state) => state.storage.get<{items:{at:number;run:{scope:string;turn_id:string}}[]}>("console-run-uses"));
    expect(await raw()).toBeUndefined();
    const turns = await runInDurableObject(deployment.BRAIN.getByName(scope), (_i,state) => {
      const ledger = new TurnRuns(state.storage.sql);
      return Array.from({length:22}, (_,i) => ledger.admit("fixture",String(i),{kind:"chat",entry:entry(owner)},Date.now()));
    });
    const read = (id?:string) => grant.read(PUBLIC,repoId,{what:"api", path:"/repos/" + PUBLIC},undefined,false,undefined,undefined,
      id ? {scope,turn_id:id} : undefined);
    await read();
    expect(await raw()).toBeUndefined();
    for (const id of turns) expect(await read(id)).toMatchObject({answers:[{status:200}]});
    await read(turns[21]);
    const observed = (await raw())!;
    expect(observed.items.map(item => item.run.turn_id)).toEqual(turns.slice(-20).reverse());
    expect(observed.items.every(item => Object.keys(item).sort().join() === "at,run" &&
      Object.keys(item.run).sort().join() === "scope,turn_id")).toBe(true);
    const visible = await detail();
    expect(visible.recentUses).toEqual(observed.items);
    expect((await list(headers)).authorizations[0]).not.toHaveProperty("recentUses");
    expect((await (await get(operator, "/" + mine.id)).json<any>()).recentUses).toEqual([]);
    await runInDurableObject(deployment.BRAIN.getByName(scope), (_i,state) => {
      state.storage.sql.exec("DELETE FROM turn_runs WHERE id=?",turns[21]);
    });
    await runInDurableObject(grant, async (_i,state) => {
      const history = await state.storage.get<any>("console-run-uses");
      history.items[1].at = Date.now() - 31*86400000;
      await state.storage.put("console-run-uses",history);
    });
    expect((await detail()).recentUses.map((item:any) => item.run.turn_id)).toEqual(turns.slice(2,20).reverse());
    expect((await raw())!.items).toHaveLength(19);
    await runInDurableObject(grant, async (_i,state) => {
      const record = await state.storage.get<any>("grant");
      await state.storage.put("grant",{...record,generation:record.generation+1});
    });
    expect((await detail()).recentUses).toEqual([]);
    await read(turns[4]);
    expect((await raw())!.items.map(item=>item.run.turn_id)).toEqual([turns[4]]);
  }, 20_000);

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

// Reopen the same persisted records as a previously confirmed chat workflow. This
// exercises the HTTP projection and the real binding owner across a Worker restart.
async function confirmed(person: Person, scope: string, name: string, count = 1, mark = "synthetic-grant-1", kind = "personalOAuth", repository?:string) {
  await db().noteScope(scope);
  const brain = deployment.BRAIN.getByName(scope);
  const grant = await grantName(person.who);
  const ids = Array.from({length:count},(_,n) => n.toString(16).padStart(4,"0") + crypto.randomUUID().replaceAll("-","") + "0".repeat(28));
  await runInDurableObject(brain, (_brain,state) => {
    const sql = state.storage.sql;
    sql.exec("CREATE TABLE IF NOT EXISTS team_workflows(tenant TEXT,kind TEXT,id TEXT,value TEXT NOT NULL,PRIMARY KEY(tenant,kind,id))");
    sql.exec("CREATE TABLE IF NOT EXISTS workflow_chat_names(id TEXT PRIMARY KEY,place TEXT,name TEXT)");
    sql.exec("CREATE TABLE IF NOT EXISTS synthetic_work(key TEXT PRIMARY KEY,value TEXT NOT NULL)");
    for (const id of ids) {
      const place = JSON.stringify([scope,"session"]);
      const author = entry(person), setter = {tenant,place,entry:author};
      const revision = {pin:{id,revision:1,digest:id},scope:{kind:"group",ref:place},author,playbook:"prReview",limits:{dailyTokens:500,hops:3,windowMs:1000}};
      const grants = [{kind,connector:"github",entry:author,account:String(person.account),resource:String(repository ? world.repos.get(repository)!.id : 1),place,grant,generation:JSON.stringify([1,mark]),basisRevision:JSON.stringify(repository ? [repository,null] : [])}];
      const spec = {revision,grants,setter,bindings:[{source:"event",event:"pull_request",definition:{key:"watch.pr"}}]};
      sql.exec("INSERT INTO team_workflows VALUES(?,?,?,?)",tenant,"definition",id,JSON.stringify({scope:revision.scope,active:{state:"active",generation:1,confirmation:id,spec}}));
      sql.exec("INSERT INTO workflow_chat_names VALUES(?,?,?)",id,place,name);
      sql.exec("INSERT INTO synthetic_work VALUES(?,?)",JSON.stringify([JSON.stringify(["team-workflow",tenant,id]),"live"]),
        JSON.stringify({generation:1,state:"active",spec:{workflowDigest:id,authority:{setter:JSON.stringify(snapshot(author)),place,grant:JSON.stringify(snapshot(grants))}}}));
    }
  });
  return ids;
}

function flows(person: Person, path = "", options: {admin?:boolean;stop?:boolean;version?:string;key?:string} = {}) {
  const headers: Record<string,string> = backend(entry(person),options.admin ? "agentAdmin" : "member");
  if (options.version) headers["If-Match"] = '"' + options.version + '"';
  if (options.key) headers["Idempotency-Key"] = options.key;
  return exports.default.fetch(new Request(`https://console.test/v1/agents/${tenant}/workflows` + path,{headers,method:options.stop ? "POST" : "GET"}));
}
describe("workflow console", () => {
  it("filters places and realms before cursor pagination, including workflows confirmed before any console read", async () => {
    await setupGithubWorld();
    const owner = newPerson(), member = newPerson(), outsider = newPerson();
    const group = crypto.randomUUID();
    world.gone.add(group + ":" + outsider.openId);
    const groupIds = await confirmed(owner,tenant + ":chat:" + group,"Team reviews",21);
    const [privateId] = await confirmed(owner,tenant + ":user:" + owner.openId,"Personal reviews");
    const first = await (await flows(member)).json<any>();
    expect(first.items[0]).toMatchObject({trigger:{kind:"event",events:["watch.pr"],repositoryHidden:true},runsAs:{kind:"personal"},can:{stop:false}});
    expect(first.items[0].createdBy).not.toHaveProperty("name");
    expect(first.items[0].runsAs).not.toHaveProperty("memberId");
    expect(first.items.map((r:any) => r.id)).toEqual(groupIds.slice(0,20));
    expect(await (await flows(member,"?cursor=" + first.nextCursor)).json()).toMatchObject({items:[{id:groupIds[20]}]});
    expect(await (await flows(outsider)).json()).toMatchObject({items:[]});
    expect(await (await flows(outsider,"?kind=workflow")).json()).toEqual({items:[]});
    expect((await flows(member,"/"+privateId)).status).toBe(404);
    expect((await flows(owner,"/"+privateId)).status).toBe(200);
    expect((await flows(outsider,"/"+privateId,{admin:true})).status).toBe(403);
    await db().setConnectorAdmins(tenant,[entry(outsider)]);
    expect((await flows(outsider,"/"+privateId,{admin:true})).status).toBe(200);
    expect((await flows(owner,"?cursor=broken")).status).toBe(400);
  });

  it("stops the confirmed generation once, enforces the setter or admin, and binds replay keys across places", async () => {
    await setupGithubWorld();
    const owner = newPerson(), peer = newPerson();
    const scope = tenant + ":chat:" + crypto.randomUUID();
    const [id] = await confirmed(owner,scope,"Reviews");
    const [other] = await confirmed(owner,tenant + ":user:" + owner.openId,"Private");
    const read = await flows(owner,"/"+id);
    const detail = await read.json<any>();
    expect(read.headers.get("ETag")).toBe('"'+detail.etag+'"');
    expect(detail).toMatchObject({can:{stop:true},runsAs:{kind:"personal",memberId:owner.openId}});
    expect(detail).toMatchObject({id,name:"Reviews",generation:1,status:"active",recentTurns:[],usageToday:{tokens:0,turns:0}});
    const path = "/" + id + "/stop";
    const stop = {stop:true,key:"stop-me",version:detail.etag};
    expect((await flows(peer,path,{...stop,admin:true})).status).toBe(403);
    expect(await (await flows(owner,"/"+id)).json()).toMatchObject({status:"active",generation:1});
    expect((await flows(peer,path,stop)).status).toBe(403);
    expect((await flows(owner,path,{stop:true})).status).toBe(428);
    expect((await flows(owner,path,{...stop,version:"0".repeat(64)})).status).toBe(412);
    const stopped = await Promise.all([flows(owner,path,stop),flows(owner,path,stop)]);
    for (const r of stopped) expect(await r.json()).toEqual({id,status:"stopped",generation:2});
    const after = await (await flows(owner,"/"+id)).json<any>();
    expect(after).toMatchObject({status:"stopped",can:{stop:false},stoppedAt:expect.any(Number),stoppedBy:{memberId:owner.openId}});
    expect(await (await flows(peer,"/"+id)).json()).not.toHaveProperty("stoppedBy");
    expect(after.etag).not.toBe(detail.etag);
    expect((await flows(owner,path,{...stop,version:after.etag})).status).toBe(409);
    const elsewhere = await (await flows(owner,"/"+other)).json<any>();
    expect((await flows(owner,"/"+other+"/stop",{...stop,version:elsewhere.etag})).status).toBe(409);
    await db().setConnectorAdmins(tenant,[entry(peer)]);
    expect((await flows(peer,"/"+other+"/stop",{...stop,version:elsewhere.etag,admin:true})).status).toBe(200);
    const live = await runInDurableObject(deployment.BRAIN.getByName(scope),(_,s) => s.storage.sql.exec<{value:string}>("SELECT value FROM synthetic_work WHERE json_extract(key,'$[1]')='live'").one());
    expect(JSON.parse(live.value)).toMatchObject({generation:2,state:"stopped"});
  });

  it.skipIf(teamWorkflowsEnabled(deployment))("revokes with the feature off without reading or writing the workflow directory",async () => {
    const owner = newPerson(), grant = await seed(owner);
    const scope = tenant + ":user:" + owner.openId;
    await confirmed(owner,scope,"Dormant");
    const headers = backend(entry(owner));
    const [mine] = (await list(headers)).authorizations;
    expect((await db().unindexedWorkflowPlaces(tenant)).map(r=>r.name)).toContain(scope);
    expect(await (await get(headers,"/"+mine.id)).json()).toMatchObject({affects:{timers:[],workflows:[]}});
    expect(await (await revoke(headers,mine.id,mine.authorization.version!)).json()).toEqual({id:mine.id,state:"revoked",affects:{timers:[],workflows:[]}});
    expect((await db().unindexedWorkflowPlaces(tenant)).map(r=>r.name)).toContain(scope);
    expect(await db().workflowPlaces(tenant,{})).toEqual([]);
    await runInDurableObject(grant,async (instance,state) => {
      expect((await state.storage.list({prefix:"console-pause:"})).size).toBe(0);
      await instance.alarm();
      expect((await state.storage.list({prefix:"console-impact:"})).size).toBe(0);
    });
  });

  it.runIf(teamWorkflowsEnabled(deployment))("bounds legacy work per authorization detail and resumes from the stored index", async () => {
    const person = newPerson();
    await seed(person);
    for (let i = 0; i < 14; i++) await db().noteScope(tenant + ":user:legacy-" + i);
    const headers = backend(entry(person));
    const [mine] = (await list(headers)).authorizations;
    const detail = async () => (await get(headers, "/" + mine.id)).json<any>();
    expect((await detail()).affects).toEqual({timers:[],workflows:[],incomplete:true});
    expect((await db().unindexedWorkflowPlaces(tenant)).length).toBe(2);
    expect((await detail()).affects).toEqual({timers:[],workflows:[]});
  });

  it.runIf(teamWorkflowsEnabled(deployment))("resumes a paused reminder only on same-account authorization and fires the preserved schedule",async () => {
    await setupGithubWorld();
    tenant=TENANT;
    bearer=(await db().createTenant(tenant,"Fixture tenant")).api_key;
    const person = someone();
    await authorised(person);
    const scope = tenant+":user:"+person.openId;
    await db().noteScope(scope);
    const brain = deployment.BRAIN.getByName(scope);
    const grant = await person.grant();
    const timer=crypto.randomUUID(), now=Date.now(), due=now+3600000;
    const authority=await grant.sees(PUBLIC,world.repos.get(PUBLIC)!.id);
    await runInDurableObject(brain,(_,s) => {
      const session = s.storage.sql.exec<{session_key:string;target:string}>("SELECT session_key,target FROM sessions WHERE target IS NOT NULL LIMIT 1").one();
      const d = {connector:"feishu",person:person.openId,origin:{app_id:person.who.chat_app_id,tenant_key:person.who.tenant_key},
        made_from:[],created_at:now,tools:["github_read"],place:session.target,repos:[PUBLIC],
        grants:[{repo:PUBLIC,setter:person.openId,basis:{kind:"personal",account:authority.account,generation:authority.generation,mark:authority.mark}}]};
      s.storage.sql.exec("INSERT INTO timers(id,due_at,session_key,note,delegation,created_at) VALUES(?,?,?,?,?,?)",timer,due,session.session_key,"Reminder",JSON.stringify(d),now);
      s.storage.sql.exec("INSERT INTO timer_where(timer_id,target) VALUES(?,?)",timer,session.target);
    });
    await db().indexWorkflowPlace(scope,[],[await grantName(person.who)]);
    const headers=backend(entry(person)), [mine]=(await list(headers)).authorizations;
    const path = "/" + mine.id;
    const ref = await timerDetailRef(scope, timer);
    const preview = await (await get(headers, path)).json<any>();
    expect(preview.affects).toEqual({timers:[{ id:timer, name:"Reminder", detailRef:ref }], workflows:[]});
    const detail = await exports.default.fetch(new Request("https://api.test/v1/agents/" + tenant + "/workflows/" + ref, {headers}));
    expect(detail.status).toBe(200);
    expect(await detail.json()).toMatchObject({id:timer, detailRef:ref, recentRuns:[]});
    expect((await (await get(operator,path)).json<any>()).affects).toEqual({timers:[],workflows:[],hasHiddenDependents:true});
    expect(await (await revoke(headers,mine.id,mine.authorization.version!)).json()).toMatchObject({affects:{timers:[{id:timer,name:"Reminder"}]}});
    const episode=()=>runInDurableObject(brain,(_,s)=>s.storage.sql.exec("SELECT 1 FROM delegation_told WHERE timer_id=? AND kind='lapse'",timer).toArray().length);
    const status=()=>runInDurableObject(brain,(_,s)=>s.storage.sql.exec<{status:string}>("SELECT status FROM timers WHERE id=?",timer).one().status);
    await brain.resumeAuthorizationTimers(tenant,await grantName(person.who),String(person.account+1),authority.generation+1);
    expect(await status()).toBe("paused");
    expect(await episode()).toBe(1);
    await authorised(person);
    await runInDurableObject(grant,(instance:any)=>instance.alarm());
    expect(await status()).toBe("active");
    expect(await episode()).toBe(0);
    await runInDurableObject(brain,(_,s)=>{
      const timers = new Timers(new BrainStore(s));
      timers.fire(due);
      expect(s.storage.sql.exec("SELECT id FROM inbox WHERE source='timer' AND json_extract(principal,'$.id')=?",timer).toArray()).toHaveLength(1);
    });
  });

  it.runIf(teamWorkflowsEnabled(deployment))("reports matching live personal dependencies and returns the original impact on replay", async () => {
    const owner = newPerson();
    await seed(owner);
    const scope = tenant + ":user:" + owner.openId;
    const [id] = await confirmed(owner,scope,"My reviews");
    await confirmed(owner,scope,"Replaced credential",1,"earlier");
    const [paused] = await confirmed(owner,scope,"Manually paused");
    await runInDurableObject(deployment.BRAIN.getByName(scope),(_,state) => {
      state.storage.sql.exec("UPDATE team_workflows SET value=json_set(value,'$.active.state','paused','$.pauseReason','manual') WHERE id=?",paused);
    });
    const [installation] = await confirmed(owner,scope,"Installed",1,"synthetic-grant-1","installation");
    const [open] = await confirmed(owner,scope,"Public",1,"synthetic-grant-1","anonymous");
    const timer = crypto.randomUUID();
    await runInDurableObject(deployment.BRAIN.getByName(scope),(_,s) => {
      const d = {connector:"feishu",person:owner.openId,origin:{app_id:owner.who.chat_app_id,tenant_key:owner.who.tenant_key},made_from:[],
        grants:[{repo:PUBLIC,setter:owner.openId,basis:{kind:"personal",account:owner.account,generation:0,mark:"previous"}}]};
      s.storage.sql.exec("INSERT INTO timers(id,due_at,session_key,note,delegation,created_at) VALUES(?,?,?,?,?,?)",timer,Date.now()+86400000,"session","Review reminder",JSON.stringify(d),Date.now());
    });
    const headers = backend(entry(owner));
    const [mine] = (await list(headers)).authorizations;
    const affects = {timers:[{id:timer,name:"Review reminder"}],workflows:[{id,name:"My reviews"},{id:paused,name:"Manually paused"}].sort((a,b)=>a.id.localeCompare(b.id))};
    // This legacy reminder has no recorded timer_where or original session. Its destination cannot be verified.
    expect((await (await get(headers,"/"+mine.id)).json<any>()).affects)
      .toEqual({timers:[], workflows:affects.workflows, hasHiddenDependents:true});
    const first = await revoke(headers,mine.id,mine.authorization.version!);
    expect(await first.json()).toEqual({id:mine.id,state:"revoked",affects});
    const pauseReason = {code:"grant_revoked",authorization:{id:mine.id,member:owner.openId}};
    const pausedWorkflow = await (await flows(owner,"/"+id)).json<{pausedAt:number}>();
    expect(pausedWorkflow).toMatchObject({status:"paused",generation:2,pausedAt:expect.any(Number),pauseReason});
    expect(await (await flows(owner,"/"+paused)).json()).toMatchObject({status:"paused",pauseReason});
    for (const [independent,identity] of [[installation,"installation"],[open,"public"]])
      expect(await (await flows(owner,"/"+independent)).json()).toMatchObject({status:"active",generation:1,runsAs:{kind:identity}});
    const ended = await runInDurableObject(deployment.BRAIN.getByName(scope),(_,state) =>
      state.storage.sql.exec<{status:string;data:string}>("SELECT status,data FROM timers WHERE id=?",timer).one());
    expect(ended.status).toBe("paused");
    expect(JSON.parse(ended.data).pauseReason).toEqual({...pauseReason,at:pausedWorkflow.pausedAt});
    expect(await (await revoke(headers,mine.id,mine.authorization.version!)).json()).toEqual({id:mine.id,state:"revoked",affects});
  });
  it("shows the last twenty actual turns, UTC charges, real work references and unknown legacy usage", async () => {
    const owner = newPerson();
    const scope = tenant + ":user:" + owner.openId;
    const [id] = await confirmed(owner,scope,"History");
    const now = Date.now(), midnight = Math.floor(now/86400000)*86400000;
    const brain = deployment.BRAIN.getByName(scope);
    const work = await runInDurableObject(brain,(_,s) => {
      const queue = new WorkflowQueue(s.storage,tenant,id);
      for (let i=0; i<23; i++) {
        const at = i === 0 ? midnight-1 : midnight+i;
        const batch = "batch-" + i;
        queue.db.exec("INSERT INTO workflow_batches(id,tenant,binding,generation,due,state) VALUES(?,?,?,?,?,'done')",batch,tenant,id,1,at+30000);
        queue.db.exec("INSERT INTO workflow_envelopes(tenant,binding,source_key,batch,value) VALUES(?,?,?,?,?)",tenant,id,batch,batch,JSON.stringify({source:"event"}));
      }
      const latest = "batch-22";
      queue.save("turn",latest,{at:midnight+22});
      queue.save("turnTokens",latest,31);
      queue.save("usage",new Date(now).toISOString().slice(0,10),31);
      queue.save("usage",new Date(midnight-1).toISOString().slice(0,10),999);
      queue.save("delivery",latest,{state:"delivered",receipt:"ack"});
      const workId = crypto.randomUUID();
      queue.db.exec("INSERT INTO work(id,worker,session_key,state,created_at,updated_at) VALUES(?,?,?,'done',?,?)",workId,"github","session",now,now);
      queue.db.exec("INSERT INTO github_operation_origins VALUES(?,?,?)",workId,JSON.stringify({origin:{call:JSON.stringify([latest,"call"])}}),now);
      return workId;
    });
    const detail = await (await flows(owner,"/"+id)).json<any>();
    expect(detail.usageToday).toEqual({tokens:31,turns:22});
    expect(detail.recentTurns).toHaveLength(20);
    // These historical batches predate the run recorder.
    expect(detail.lastTurn).toEqual({at:midnight+22,outcome:"delivered",workId:work,...(deployment.RUN_OUTCOMES === "record" && {run:null})});
    expect(detail.recentTurns[0]).toEqual({...detail.lastTurn,trigger:"event",tokens:31});
    expect(detail.recentTurns[1]).toMatchObject({tokens:null,workId:null,outcome:"unknown"});
    if (deployment.RUN_OUTCOMES === "record") {
      const turn_id = await runInDurableObject(brain, (_, state) => {
        const turns = new TurnRuns(state.storage.sql);
        const authority = {kind:"workflow" as const,entry:entry(owner)};
        const member = turns.admit("workflow","batch-22",authority,now);
        const target = turns.admit("fixture","canonical",authority,now,"deciding");
        turns.merge(member,target);
        turns.decide(target,"nothing_to_report","explicit_quiet");
        return target;
      });
      const linked = await (await flows(owner,"/"+id)).json<any>();
      const outcome = teamWorkflowsEnabled(deployment) ? "nothing_to_report" : "delivered";
      expect(linked.lastTurn).toMatchObject({outcome,run:{turn_id,scope}});
      expect(linked.recentTurns[0]).toMatchObject(linked.lastTurn);
    }
  });

  it.runIf(teamWorkflowsEnabled(deployment))("retries a failed pause after committing the revoke, without a trigger or duplicate generation advance", async () => {
    const owner = newPerson();
    const grant = await seed(owner);
    const scope = tenant + ":user:" + owner.openId;
    const [firstId] = await confirmed(owner,tenant+":chat:"+crypto.randomUUID(),"First acknowledgement");
    const [id] = await confirmed(owner,scope,"Retry me");
    const brain = deployment.BRAIN.getByName(scope);
    const lost = await runInDurableObject(brain,(_,s) => {
      const row = s.storage.sql.exec<{key:string;value:string}>("SELECT * FROM synthetic_work LIMIT 1").one();
      s.storage.sql.exec("DELETE FROM synthetic_work WHERE key=?",row.key);
      return row;
    });
    const headers = backend(entry(owner));
    const [mine] = (await list(headers)).authorizations;
    const send = () => revoke(headers,mine.id,mine.authorization.version!);
    const interrupted = await send();
    expect(interrupted.status).toBe(200);
    expect(await interrupted.json()).toEqual({id:mine.id,state:"revoked",pending:true,affects:{timers:[],workflows:[{id:firstId,name:"First acknowledgement"}]}});
    expect((await grant.standing()).authorised).toBe(false);
    expect((await list(headers)).authorizations).toEqual([]);
    await runInDurableObject(brain,(_,s) => {s.storage.sql.exec("INSERT INTO synthetic_work VALUES(?,?)",lost.key,lost.value);});
    await runInDurableObject(grant,instance => instance.alarm());
    expect(await (await flows(owner,"/"+id)).json()).toMatchObject({generation:2,status:"paused"});
    const response = await send();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({affects:{workflows:[{id:firstId,name:"First acknowledgement"},{id,name:"Retry me"}],timers:[]}});
    expect(await (await flows(owner,"/"+id)).json()).toMatchObject({generation:2});
  });

});

describe("workflow trigger repository", () => {
  beforeEach(async () => {
    await setupGithubWorld();
    tenant = TENANT;
    bearer = (await db().createTenant(tenant,"Suite tenant")).api_key;
  });
  useGithubInstallation("2205");
  it("discloses a pinned private repository only to a viewer entitled to see it", async () => {
    const setter = someone(), member = someone();
    const scope = tenant + ":chat:" + crypto.randomUUID();
    const [id] = await confirmed(setter,scope,"Group checks",1,"stamp","installation",PRIVATE);
    const read = async (admin=false) => (await flows(member,"/"+id,{admin})).json<any>();
    expect((await read()).trigger).toEqual({kind:"event",events:["watch.pr"],repositoryHidden:true});
    await db().setConnectorAdmins(tenant,[entry(member)]);
    expect((await read(true)).trigger).toEqual({kind:"event",events:["watch.pr"],repository:{fullName:PRIVATE}});
    world.repos.get(PUBLIC)!.visibility = "public";
    const [open] = await confirmed(setter,scope,"Open checks",1,"stamp","anonymous",PUBLIC);
    await db().indexWorkflowPlace(scope,[open],[]);
    expect((await (await flows(member,"/"+open)).json<any>()).trigger.repository.fullName.toLowerCase()).toBe(PUBLIC);
  });
});
