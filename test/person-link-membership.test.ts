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
  ])
    expect(await dbRows(`SELECT 1 FROM ${table} WHERE tenant=? AND web=?`, tenant, me)).toEqual([]);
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
