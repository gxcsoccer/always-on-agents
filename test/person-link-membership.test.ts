import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { migrateMembership } from "../src/person-links/membership";
import { Registry } from "../src/registry";
import type { Env } from "../src/env";
import { manageMembers } from "../src/web/members";
import { PersonLinks } from "../src/person-links/store";
import { afterEach, expect, it, vi } from "vitest";
import { browser, dbRows, identityPath, oauthFixture } from "./person-link-fixture";
import { invite, member, reg, request } from "./web-session";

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
  await reg().setConnectorAdmins(tenant,[
    {issuer:"web",realm:tenant,subject:me},{issuer:"feishu",realm:"fixture",subject:"independent"},
  ]);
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
  expect(await dbRows("SELECT actor_kind,actor_ref FROM person_link_audit WHERE tenant=? AND action='membership_removed'",tenant))
    .toEqual([{actor_kind:"web",actor_ref:owner.entry.subject}]);
  expect(await dbRows("SELECT issuer,subject FROM connector_admins WHERE tenant=?",tenant))
    .toEqual([{issuer:"feishu",subject:"independent"}]);
  const notices = await dbRows<{ target: string }>(
    "SELECT target FROM person_link_notices WHERE tenant=? AND text LIKE '%工作台成员身份已移除%'",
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
  expect(await dbRows("SELECT actor_kind,actor_ref FROM person_link_audit WHERE tenant=? AND action='membership_removed'",otherTenant))
    .toEqual([{actor_kind:"system",actor_ref:"membership"}]);
  expect(await dbRows("SELECT 1 FROM person_link_notices WHERE tenant=? AND (text LIKE '%管理员已解除%' OR text LIKE '%成员身份已移除%')",otherTenant)).toEqual([]);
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
    sql.exec("CREATE TABLE IF NOT EXISTS registry_migrations(name TEXT PRIMARY KEY)");
    sql.exec("DELETE FROM registry_migrations WHERE name='person_link_membership'");
    // Other tenants have members, but this tenant's directory is empty: retain all of its proofs.
    migrateMembership(ctx.storage);
    expect(sql.exec("SELECT 1 FROM person_oauth_credentials WHERE tenant=?",tenant).toArray()).toHaveLength(1);
    expect(sql.exec("SELECT 1 FROM registry_migrations WHERE name='person_link_membership'").toArray()).toEqual([]);
    sql.exec("INSERT INTO web_members(tenant,sub,role) VALUES (?,?,'owner')",tenant,survivor.sub);
    // A missing membership source and a failed audit both leave the cleanup marker unset.
    sql.exec("ALTER TABLE web_members RENAME TO membership_backup");
    try { migrateMembership(ctx.storage); } finally { sql.exec("ALTER TABLE membership_backup RENAME TO web_members"); }
    expect(sql.exec("SELECT 1 FROM person_oauth_credentials WHERE tenant=?",tenant).toArray()).toHaveLength(1);
    sql.exec("CREATE TRIGGER fail_sweep BEFORE INSERT ON person_link_audit WHEN NEW.actor_ref='sweep' BEGIN SELECT RAISE(ABORT,'test audit failure'); END");
    migrateMembership(ctx.storage);
    expect(sql.exec("SELECT 1 FROM person_oauth_credentials WHERE tenant=?",tenant).toArray()).toHaveLength(1);
    expect(sql.exec("SELECT 1 FROM registry_migrations WHERE name='person_link_membership'").toArray()).toEqual([]);
    sql.exec("DROP TRIGGER fail_sweep");
    const off={...env,PERSON_IDENTITY_LINKING:""} as unknown as Env;
    new Registry(ctx,off);
    for(const table of ["person_links","person_link_attempts","person_oauth_attempts","person_oauth_credentials","person_oauth_relink"])
      expect(sql.exec(`SELECT 1 FROM ${table} WHERE tenant=?`,tenant).toArray()).toEqual([]);
    new Registry(ctx,off);
    expect(sql.exec("SELECT actor_kind,actor_ref FROM person_link_audit WHERE tenant=? AND action='orphaned_membership'",tenant).toArray())
      .toEqual([{actor_kind:"system",actor_ref:"sweep"},{actor_kind:"system",actor_ref:"sweep"}]);
    expect(sql.exec("SELECT 1 FROM person_oauth_credentials WHERE tenant=? AND sealed<>''",other).toArray()).toHaveLength(1);
  });
});


it.each(["lookup","conflict","owner"] as const)("erases a historical orphan on %s and leaves an audit record",async path=>{
  const tenant="identity-orphan-"+path, f=await browser(tenant);
  const who={app:"cli_orphan_"+path,org:"fixture",subject:"ou_stale"};
  await reg().setFeishuApp(tenant,{app_id:who.app,app_secret:"fixture",transport:"long_connection"});
  await oauthFixture(tenant,f.cookie,who);
  await dbRows("DELETE FROM web_members WHERE tenant=? AND sub=?",tenant,f.sub);
  if(path==="owner"){
    const invitation=await invite(tenant,f.email);
    expect((await request("web/invitations/accept",{invite:invitation},f.cookie)).status).toBe(200);
  } else {
    await dbRows("INSERT INTO web_members(tenant,sub,role) VALUES (?,'remaining-owner','owner')",tenant);
    if(path==="lookup") expect(await reg().lookupViewerLink(tenant,f.entry)).toBeNull();
    else await runInDurableObject(reg(),(_,ctx)=>{
      const links=new PersonLinks(ctx.storage);
      expect(links.oauthConflict(tenant,"new-web",JSON.stringify([who.app,who.org,who.subject]))).toBe(false);
    });
  }
  expect(await dbRows("SELECT 1 FROM person_oauth_credentials WHERE tenant=?",tenant)).toEqual([]);
  expect(await dbRows("SELECT actor_kind,actor_ref,action FROM person_link_audit WHERE tenant=? AND action IN ('membership_removed','orphaned_membership')",tenant))
    .toEqual([{actor_kind:"system",actor_ref:path==="owner"?"owner_claim":path,action:path==="owner"?"membership_removed":"orphaned_membership"}]);
  expect(await dbRows("SELECT 1 FROM person_link_notices WHERE tenant=? AND text LIKE '%管理员已解除%'",tenant)).toEqual([]);
});


it("returns 404 on admin list and erase after a removed connector admin rejoins as a plain member",async()=>{
  const tenant="identity-spill", owner=await browser(tenant), path=identityPath(tenant);
  const who={app:"cli_admin_rejoin",org:"fixture",subject:"ou_owner"};
  await reg().setFeishuApp(tenant,{app_id:who.app,app_secret:"fixture",transport:"long_connection"});
  await oauthFixture(tenant,owner.cookie,who);
  const email="former-admin@gmail.com",sub="former-admin";
  const join=async()=>{
    await reg().adminWebMembers(tenant,{action:"invite",email,role:"member"});
    return member(sub,email);
  };
  const cookie=await join(),viewer=(await reg().webViewer(cookie.split("=")[1]))!;
  await reg().setConnectorAdmins(tenant,[{issuer:"web",realm:tenant,subject:viewer.person}]);
  const before=await request(path+"/admin",undefined,cookie);
  expect(before.status).toBe(200);
  const {links:[{link,generation}]}=await before.json<{links:{link:string;generation:number}[]}>();
  const [grant]=await dbRows<{id:string}>("SELECT grant_id AS id FROM web_members WHERE tenant=? AND sub=?",tenant,sub);
  await reg().adminWebMembers(tenant,{action:"remove",id:grant.id});
  const returned=await join();
  expect((await request(path+"/admin",undefined,returned)).status).toBe(404);
  expect((await request(path+"/admin/remove",{link,generation},returned)).status).toBe(404);
  expect(await reg().lookupViewerLink(tenant,owner.entry)).not.toBeNull();
});

it("queues no notice of any kind when the system removes a linked member",async()=>{
  const tenant="identity-ambiguity";
  await browser(tenant);
  const sub="system-removal",email=sub+"@gmail.com";
  await reg().adminWebMembers(tenant,{action:"invite",email,role:"member"});
  const cookie=await member(sub,email),who={app:"cli_quiet_removal",org:"fixture",subject:"ou_quiet"};
  await reg().setFeishuApp(tenant,{app_id:who.app,app_secret:"fixture",transport:"long_connection"});
  await oauthFixture(tenant,cookie,who);
  await runInDurableObject(reg(),(_,ctx)=>{
    const sql=ctx.storage.sql;
    const id=sql.exec<{id:string}>("SELECT grant_id AS id FROM web_members WHERE tenant=? AND sub=?",tenant,sub).one().id;
    sql.exec("DELETE FROM person_link_notices WHERE tenant=?",tenant);
    expect(manageMembers(ctx.storage,{kind:"platform"},tenant,{action:"remove",id})).toHaveProperty("directory");
    expect(sql.exec("SELECT id FROM person_link_notices WHERE tenant=?",tenant).toArray()).toEqual([]);
    expect(sql.exec("SELECT actor_kind,actor_ref FROM person_link_audit WHERE tenant=? AND action='membership_removed'",tenant).toArray()).toEqual([{actor_kind:"system",actor_ref:"platform"}]);
  });
});


it("sweeps pending-only legacy storage without creating a link for an absent member",async()=>{
  await runInDurableObject(env.REGISTRY.getByName("attempt-only-upgrade"),(_,ctx)=>{
    const sql=ctx.storage.sql;
    sql.exec("INSERT INTO web_accounts(sub,person,email) VALUES ('present','web/current','current@example.test')");
    sql.exec("INSERT INTO web_members(tenant,sub,role) VALUES ('partial','present','owner')");
    for(const [id,web] of [["orphan","web/former"],["valid","web/current"]]){
      sql.exec("INSERT INTO person_oauth_attempts(id,state_hash,tenant,web,session,app,org,expires) VALUES (?,?,'partial',?,'session','app','org',?)",id,id,web,Date.now()+60_000);
    }
    expect(sql.exec("SELECT 1 FROM sqlite_master WHERE name='person_links'").toArray()).toEqual([]);
    migrateMembership(ctx.storage);
    expect(sql.exec("SELECT id FROM person_oauth_attempts").toArray()).toEqual([{id:"valid"}]);
    expect(sql.exec("SELECT actor_ref,action FROM person_link_audit").toArray()).toEqual([{actor_ref:"sweep",action:"orphaned_membership"}]);
    expect(sql.exec("SELECT 1 FROM sqlite_master WHERE name='person_links'").toArray()).toEqual([]);
  });
});

it("arms notice delivery before committing a web administrator removal",async()=>{
  const tenant="identity-permission",owner=await browser(tenant),sub="notice-commit",email=sub+"@gmail.com";
  await reg().adminWebMembers(tenant,{action:"invite",email,role:"member"});
  await member(sub,email);
  await runInDurableObject(reg(),async(instance,ctx)=>{
    const sql=ctx.storage.sql;
    const {id}=sql.exec<{id:string}>("SELECT grant_id AS id FROM web_members WHERE tenant=? AND sub=?",tenant,sub).one();
    await ctx.storage.setAlarm(Date.now()+600_000);
    const scheduling=vi.spyOn(ctx.storage,"setAlarm").mockRejectedValueOnce(Error("alarm unavailable"));
    try {
      await expect(instance.webMembers(owner.cookie.split("=")[1],tenant,{action:"remove",id})).rejects.toThrow("alarm unavailable");
      expect(sql.exec("SELECT 1 FROM web_members WHERE tenant=? AND sub=?",tenant,sub).toArray()).toHaveLength(1);
    } finally { scheduling.mockRestore(); }
  });
});
