import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { Registry } from "../src/registry";
import type { Env } from "../src/env";
import { PersonLinks } from "../src/person-links/store";
import { afterEach, expect, it, vi } from "vitest";
import { browser, dbRows, identityPath, oauthFixture } from "./person-link-fixture";
import { member, reg, request } from "./web-session";

afterEach(() => vi.restoreAllMocks());

it("removes only the departed member's credentials and pending attempts, including on a later invitation", async () => {
  const tenant = "identity-pilot",
    otherTenant = "identity-other";
  const owner = await browser(tenant),
    otherOwner = await browser(otherTenant);
  const sub = "returning-member",
    email = "returning-member@gmail.com";
  const join = async (t: string) => {
    expect(
      await reg().adminWebMembers(t, { action: "invite", role: "member", email }),
    ).toHaveProperty("directory");
    return member(sub, email);
  };
  await join(tenant);
  const cookie = await join(otherTenant);
  const appFor = async (t: string) => {
    const who = { app: "cli_" + t.replaceAll("-", "_"), org: "fixture", subject: "ou_departing" };
    await reg().setFeishuApp(t, {
      app_id: who.app,
      app_secret: "fixture",
      transport: "long_connection",
    });
    await oauthFixture(t, cookie, who);
  };
  await appFor(tenant);
  await appFor(otherTenant);
  const me = (await reg().webViewer(cookie.split("=")[1]))!.person,
    base = identityPath(tenant);
  const other = () =>
    reg().lookupViewerLink(otherTenant, { issuer: "web", realm: otherTenant, subject: me });
  const prior = await reg().lookupViewerLink(tenant, { issuer: "web", realm: tenant, subject: me });
  expect(prior).not.toBeNull();
  expect((await request(base + "/oauth/feishu/start", {}, cookie)).status).toBe(200);
  const [attempt] = await dbRows<{ id: string }>(
    "SELECT id FROM person_oauth_attempts WHERE tenant=? AND web=?",
    tenant,
    me,
  );
  const directory = await (
    await request("web/agents/" + tenant + "/members", undefined, owner.cookie)
  ).json<any>();
  const current = directory.entries.find((item: any) => item.email === email).id;
  await dbRows("CREATE TABLE IF NOT EXISTS person_oauth_relink(tenant TEXT NOT NULL,web TEXT NOT NULL,PRIMARY KEY(tenant,web))");
  await dbRows("INSERT INTO person_oauth_relink VALUES (?,?)",tenant,me);
  const removed = await request(
    "web/agents/" + tenant + "/members",
    { action: "remove", id: current },
    owner.cookie,
  );
  expect(removed.status).toBe(200);
  for (const table of [
    "person_links",
    "person_link_attempts",
    "person_oauth_attempts",
    "person_oauth_credentials",
    "person_oauth_relink",
  ])
    expect(await dbRows(`SELECT 1 FROM ${table} WHERE tenant=? AND web=?`, tenant, me)).toEqual([]);
  expect(await dbRows("SELECT actor_kind,actor_ref FROM person_link_audit WHERE tenant=? AND action='removed'",tenant))
    .toEqual([{actor_kind:"web",actor_ref:owner.entry.subject}]);
  const notices = await dbRows<{ target: string }>(
    "SELECT target FROM person_link_notices WHERE tenant=? AND text LIKE '%管理员已解除%'",
    tenant,
  );
  expect(notices.map((n) => n.target).sort()).toEqual(
    [me, JSON.stringify(["cli_identity_pilot", "fixture", "ou_departing"])].sort(),
  );
  expect(await other()).not.toBeNull();
  const again = await join(tenant);
  expect(await (await request(base, undefined, again)).json()).toMatchObject({
    link: { state: "none" },
    linked_entry_kinds: [],
  });
  expect(
    (await request(base + "/oauth/feishu/confirm", { attempt: attempt.id }, again)).status,
  ).toBe(410);
  expect(
    await reg().lookupViewerLink(tenant, { issuer: "web", realm: tenant, subject: me }),
  ).toBeNull();

  // A pre-upgrade removal might have left the identity row behind. Re-admission must clear it too.
  await dbRows("DELETE FROM web_members WHERE tenant=? AND sub=?", otherTenant, sub);
  await join(otherTenant);
  expect(await other()).toBeNull();
  expect((await request(identityPath(otherTenant), undefined, otherOwner.cookie)).status).toBe(200);
});

it("cancels a member's pending code and unconfirmed OAuth proof even before their first link", async () => {
  const tenant = "identity-privacy",
    owner = await browser(tenant),
    email = "joining-member@gmail.com",
    sub = "joining-member";
  expect(
    await reg().adminWebMembers(tenant, { action: "invite", role: "member", email }),
  ).toHaveProperty("directory");
  const cookie = await member(sub, email),
    path = identityPath(tenant);
  const code = await request(path + "/code", {}, cookie);
  expect(code.status).toBe(201);
  const who = { app: "cli_membership", org: "fixture", subject: "ou_joining" };
  await reg().setFeishuApp(tenant, {
    app_id: who.app,
    app_secret: "fixture",
    transport: "long_connection",
  });
  await oauthFixture(tenant,cookie,who,false);
  expect(await dbRows("SELECT 1 FROM person_oauth_credentials WHERE tenant=? AND status='pending' AND sealed<>''",tenant)).toHaveLength(1);
  const directory = await (
    await request("web/agents/" + tenant + "/members", undefined, owner.cookie)
  ).json<any>();
  const current = directory.entries.find((x: any) => x.email === email).id;
  expect(await reg().adminWebMembers(tenant, { action: "remove", id: current })).toHaveProperty(
    "directory",
  );
  for (const table of ["person_link_attempts", "person_oauth_attempts", "person_oauth_credentials"])
    expect(await dbRows(`SELECT 1 FROM ${table} WHERE tenant=?`, tenant)).toEqual([]);
});


it("hides historical orphans immediately and erases their credentials and attempts on upgrade with the pilot off",async()=>{
  const tenant="identity-orphans", other="identity-survivor";
  const owner=await browser(tenant), survivor=await browser(other);
  const who={app:"cli_migration",org:"fixture",subject:"ou_member"};
  await reg().setFeishuApp(tenant,{app_id:who.app,app_secret:"fixture",transport:"long_connection"});
  await oauthFixture(tenant,owner.cookie,who);
  const otherWho={...who,app:"cli_survivor"};
  await reg().setFeishuApp(other,{app_id:otherWho.app,app_secret:"fixture",transport:"long_connection"});
  await oauthFixture(other,survivor.cookie,otherWho);
  await request(identityPath(tenant)+"/oauth/feishu/start",{},owner.cookie);
  await dbRows("CREATE TABLE IF NOT EXISTS person_oauth_relink(tenant TEXT NOT NULL,web TEXT NOT NULL,PRIMARY KEY(tenant,web))");
  await dbRows("INSERT INTO person_oauth_relink VALUES (?,?)",tenant,owner.entry.subject);
  // This attempt belongs to an account that never finished linking.
  await dbRows("INSERT INTO person_link_attempts(id,tenant,web,session,state,expires) VALUES ('orphan',?,'never-linked','session','issued',?)",tenant,Date.now()+60000);
  await dbRows("DELETE FROM web_members WHERE tenant=? AND sub=?",tenant,owner.sub);
  await runInDurableObject(reg(),(_,ctx)=>{
    const sql=ctx.storage.sql;
    const links=new PersonLinks(ctx.storage);
    expect(links.list(tenant,0).body).toMatchObject({links:[]});
    expect(links.list(other,0).body).toMatchObject({links:[{chat_label:"Test colleague"}]});
    expect(sql.exec("SELECT 1 FROM person_oauth_credentials WHERE tenant=? AND sealed<>''",tenant).toArray()).toHaveLength(1);
    expect(sql.exec("SELECT 1 FROM person_oauth_attempts WHERE tenant=?",tenant).toArray()).toHaveLength(1);
    sql.exec("DELETE FROM registry_migrations WHERE name='person_link_membership'");
    const off={...env,PERSON_IDENTITY_LINKING:""} as unknown as Env;
    new Registry(ctx,off);
    for(const table of ["person_links","person_link_attempts","person_oauth_attempts","person_oauth_credentials","person_oauth_relink"])
      expect(sql.exec(`SELECT 1 FROM ${table} WHERE tenant=?`,tenant).toArray()).toEqual([]);
    new Registry(ctx,off);
    expect(sql.exec("SELECT 1 FROM person_oauth_credentials WHERE tenant=? AND sealed<>''",other).toArray()).toHaveLength(1);
  });
});
