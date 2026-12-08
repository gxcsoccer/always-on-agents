import { IdentityRenewal } from "../src/person-links/oauth-refresh";
import { PersonLinks } from "../src/person-links/store";
import { Registry } from "../src/registry";
import { afterEach, expect, it, vi } from "vitest";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { handleWeb } from "../src/web/http";
import { IdentityOAuthState } from "../src/person-links/oauth-state";
import { IdentityOAuth } from "../src/person-links/oauth";
import { oauthCallback } from "../src/person-links/oauth-http";
import { env, exports } from "cloudflare:workers";
import type { Env } from "../src/env";
import { browser, dbRows } from "./person-link-fixture";
import { member, origin, reg, request } from "./web-session";
import { receiveFeishu } from "../src/connectors/feishu";

const callback = (path: string, cookie: string): Promise<Response> =>
  (exports as any).default.fetch(
    new Request(origin + "/v1/" + path, { headers: { Cookie: cookie }, redirect: "manual" }),
  );
afterEach(() => vi.unstubAllGlobals());
async function flow(tenant: string, initialLifetime = 3600) {
  const me = await browser(tenant),
    app = "cli_" + tenant.replaceAll("-", "_"),
    org = "test-organization";
  await reg().setFeishuApp(tenant, {
    app_id: app,
    app_secret: "fixture",
    transport: "long_connection",
  });
  await reg().saveFeishuToken(app, "app-fixture", Date.now() + 3600000);
  const provider = { requests: 0, refreshes: 0, attempts: 0, unavailable: false, uncertain: false, refusal: false, consumed: false, incomplete: "",
    infoFailure: false, malformed: false, serverError: false, envelopeError: false, wrongSubject: false, lifetime: 840 };
  let providerOrg = org,
    exchangeCount = 0,
    failed = false,
    avatar = "https://image.feishucdn.com/member";
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    provider.requests++;
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin === "https://accounts.feishu.cn" && url.pathname === "/oauth/v3/token") {
      const payload = JSON.parse(String(init?.body));
      expect(payload.scope).toBe("offline_access");
      if (payload.grant_type === "refresh_token") {
        provider.attempts++;
        if (provider.unavailable) return Response.json({ code: 99991400 }, { status: 429 });
        if (provider.consumed) return Response.json({code:20073},{status:400});
        if (provider.refusal) return Response.json({ code: 20064 }, {status: 400});
        if (provider.envelopeError) return Response.json({code:20073});
        if (provider.serverError) return Response.json({ code: 20064 }, {status: 503});
        if (provider.malformed) return new Response("{", {status: 200});
        if (provider.uncertain) throw Error("unavailable after send");
        provider.refreshes++;
        expect(payload.refresh_token).toBe(
          provider.refreshes === 1 ? "refresh-fixture" : "rotation-" + (provider.refreshes - 1),
        );
        return Response.json({
          code: 0,
          access_token: "renewed",
          refresh_token: "rotation-" + provider.refreshes,
          expires_in: 120,
          refresh_token_expires_in: provider.incomplete==="expiry" ? undefined : provider.lifetime,
          scope: provider.incomplete==="scope" ? undefined : "offline_access",
        });
      }
      expect(payload.redirect_uri).toBe(origin + "/v1/identity/feishu/oauth/callback");
      expect(payload.code_verifier).toBeTruthy();
      exchangeCount++;
      if (failed) return Response.json({ code: 1 }, { status: 400 });
      return Response.json({
        code: 0,
        access_token: "access-fixture",
        refresh_token: "refresh-fixture",
        expires_in: 7200,
        refresh_token_expires_in: initialLifetime,
        scope: "offline_access docs:read",
      });
    }
    if (url.pathname === "/open-apis/authen/v1/user_info") {
      if (provider.infoFailure) return new Response(null, {status: 503});
      return Response.json({
        code: 0,
        data: {
          open_id: provider.wrongSubject ? "ou_other" : "ou_test",
          tenant_key: providerOrg,
          name: "Member @ Home",
          en_name: "Member Two",
          avatar_url: avatar,
        },
      });
    }
    if (provider.unavailable && url.pathname.startsWith("/open-apis/contact/"))
      return new Response(null, { status: 503 });
    if (url.pathname === "/open-apis/contact/v3/users/ou_test")
      return Response.json({
        code: 0,
        data: {
          user: {
            open_id: "ou_test",
            tenant_key: org,
            name: "Member",
            status: { is_activated: true },
          },
        },
      });
    throw Error("unexpected provider route");
  });
  const base = "web/agents/" + tenant + "/identity/oauth/feishu";
  const start = (cookie = me.cookie) => request(base + "/start", {}, cookie);
  const verify = async (key: string) =>
    receiveFeishu(env as unknown as Env, (await reg().feishuApp(app))!, {
      header: { app_id: app, tenant_key: key, event_type: "fixture.ignored" },
    });
  const url = async (cookie = me.cookie) => {
    const res = await start(cookie);
    expect(res.status).toBe(200);
    const target = new URL(((await res.json()) as { authorize_url: string }).authorize_url);
    expect(target.searchParams.get("scope")).toBe("offline_access");
    expect(target.searchParams.get("code_challenge_method")).toBe("S256");
    return "identity/feishu/oauth/callback?code=fixture&state=" + target.searchParams.get("state");
  };
  return {
    tenant,
    app,
    org,
    me,
    base,
    start,
    verify,
    url,
    provider,
    exchangeCount: () => exchangeCount,
    avatar: (url: string) => {
      avatar = url;
    },
    fail: () => {
      failed = true;
    },
    mismatch: () => {
      providerOrg = "foreign";
    },
  };
}

it("links only after the original session confirms, and erases the identity credential on unlink", async () => {
  const f = await flow("identity-pilot");
  expect((await f.start()).status).toBe(503);
  await f.verify(f.org);
  const config = () => request(f.base + "/config", undefined, f.me.cookie);
  const details = await (await config()).json();
  expect(details).toEqual({
    redirect_uri: origin + "/v1/identity/feishu/oauth/callback",
    installed: true,
    delivery: { connected: false, observed_at: null },
  });
  await dbRows("UPDATE web_members SET role='member' WHERE sub=? AND tenant=?", f.me.sub, f.tenant);
  expect((await config()).status).toBe(404);
  await dbRows("UPDATE web_members SET role='admin' WHERE sub=? AND tenant=?", f.me.sub, f.tenant);
  expect((await config()).status).toBe(200);
  const session = (await (await request("web/session", undefined, f.me.cookie)).json()) as {
    agents: { id: string; chat_channels: unknown[] }[];
  };
  expect(session.agents.find((a) => a.id === f.tenant)?.chat_channels).toEqual([
    { id: "feishu", display_name: "飞书", linking: "oauth" },
  ]);
  expect(
    (await request(f.base.replace("/oauth/feishu", "/oauth") + "/start", {}, f.me.cookie)).status,
  ).toBe(200);
  const cb = await f.url(),
    other = await member(f.me.sub, f.me.email);
  const refused = await request(cb, undefined, other);
  expect(refused.status).toBe(403);
  expect(await refused.text()).toContain("发起关联的浏览器会话");
  expect(f.exchangeCount()).toBe(0);
  const redirected = await callback(cb, f.me.cookie);
  expect(redirected.status).toBe(303);
  const location = new URL(redirected.headers.get("location")!);
  expect(location.origin).toBe(origin);
  expect(location.searchParams.has("code")).toBe(false);
  const attempt = location.searchParams.get("identity_attempt")!;
  expect((await callback(cb, f.me.cookie)).status).toBe(410);
  expect(
    (await request(f.base + "/confirmation?attempt=" + attempt, undefined, f.me.cookie)).status,
  ).toBe(200);
  const page = await (
    await request(f.base + "/confirmation?attempt=" + attempt, undefined, f.me.cookie)
  ).json();
  expect(page).toMatchObject({
    chat_account: "Member @ Home",
    chat_second_name: "Member Two",
    chat_avatar_url: "https://image.feishucdn.com/member",
  });
  expect(await reg().lookupViewerLink(f.tenant, f.me.entry)).toBeNull();
  expect(
    (
      await request(f.base + "/confirm", { attempt }, f.me.cookie, {
        Origin: "https://foreign.test",
      })
    ).status,
  ).toBe(403);
  await dbRows("UPDATE web_accounts SET email='ab@example.test' WHERE sub=?", f.me.sub);
  expect((await request(f.base + "/confirm", { attempt }, f.me.cookie)).status).toBe(200);
  const notices = await dbRows<{ text: string }>(
    "SELECT text FROM person_link_notices WHERE tenant=? AND target<>?",
    f.tenant,
    f.me.entry.subject,
  );
  expect(notices.map((n) => n.text)).toContainEqual(expect.stringContaining("a…@example.test"));
  const link = await reg().lookupViewerLink(f.tenant, f.me.entry);
  expect(link?.entry.subject).toBe("ou_test");
  expect((await request(f.base + "/confirm", { attempt }, f.me.cookie)).status).toBe(410);
  const stored = await dbRows(
    "SELECT kid,sealed FROM person_oauth_credentials WHERE generation=?",
    link!.generation,
  );
  expect(stored).toHaveLength(1);
  expect(stored[0].kid).toBe("fixture");
  expect(JSON.stringify(stored)).not.toContain("refresh-fixture");
  expect(
    (
      await request(
        "web/agents/" + f.tenant + "/identity/unlink",
        { generation: link!.generation },
        f.me.cookie,
      )
    ).status,
  ).toBe(200);
  expect(
    await dbRows("SELECT 1 FROM person_oauth_credentials WHERE generation=?", link!.generation),
  ).toEqual([]);
});

it("refuses a foreign organization and quarantines conflicting verified events until re-registration", async () => {
  const f = await flow("identity-other");
  await f.verify(f.org);
  f.mismatch();
  const denied = await request(await f.url(), undefined, f.me.cookie);
  expect(denied.status).toBe(403);
  expect(await denied.text()).toContain("无法用于当前工作台");
  const pending = await f.url();
  await f.verify("another");
  expect((await request(pending, undefined, f.me.cookie)).status).toBe(410);
  expect(f.exchangeCount()).toBe(1);
  await f.verify(f.org);
  expect((await f.start()).status).toBe(503);
  await reg().setFeishuApp(f.tenant, {
    app_id: f.app,
    app_secret: "fixture",
    transport: "long_connection",
  });
  expect((await f.start()).status).toBe(503);
  await f.verify(f.org);
  expect((await f.start()).status).toBe(200);
});

it("preserves a conflicting link and upgrades only the same proven pair", async () => {
  const f = await flow("identity-race");
  await f.verify(f.org);
  // A current member holds this chat identity. Historical nonmembers are cleaned separately.
  await dbRows("INSERT INTO web_accounts(sub,person,email) VALUES ('conflicting-sub','another-member','member@example.test')");
  await dbRows("INSERT INTO web_members(tenant,sub,role) VALUES (?,'conflicting-sub','member')",f.tenant);
  // Persist the pre-OAuth schema shape of a confirmed code link; only its generation is replaced.
  await request("web/agents/" + f.tenant + "/identity", undefined, f.me.cookie);
  const chat = JSON.stringify([f.app, f.org, "ou_test"]);
  await dbRows(
    "INSERT INTO person_links(tenant,web,person_key,chat,name,generation,created) VALUES(?,?,?,?,?,400,1)",
    f.tenant,
    "another-member",
    "old-key",
    chat,
    "Member",
  );
  const conflict = await callback(await f.url(), f.me.cookie);
  expect(conflict.status).toBe(409);
  const text = await conflict.text();
  expect(text).toContain("这个聊天账号暂时无法关联");
  expect(text).not.toContain("another-member");
  expect(await dbRows("SELECT generation FROM person_links WHERE web='another-member'")).toEqual([
    { generation: 400 },
  ]);
  await dbRows(
    "UPDATE person_links SET web=? WHERE tenant=? AND web='another-member'",
    f.me.entry.subject,
    f.tenant,
  );
  await dbRows(
    "UPDATE person_links SET chat=? WHERE tenant=? AND web=?",
    JSON.stringify([f.app, f.org, "ou_else"]),
    f.tenant,
    f.me.entry.subject,
  );
  expect((await callback(await f.url(), f.me.cookie)).status).toBe(409);
  await dbRows(
    "UPDATE person_links SET chat=? WHERE tenant=? AND web=?",
    chat,
    f.tenant,
    f.me.entry.subject,
  );
  const accepted = await callback(await f.url(), f.me.cookie);
  const attempt = new URL(accepted.headers.get("location")!).searchParams.get("identity_attempt");
  expect((await request(f.base + "/confirm", { attempt }, f.me.cookie)).status).toBe(200);
  const rows = await dbRows(
    "SELECT generation,person_key FROM person_links WHERE tenant=? AND web=?",
    f.tenant,
    f.me.entry.subject,
  );
  expect(rows).toHaveLength(1);
  expect(rows[0].person_key).toBe("old-key");
  expect(rows[0].generation).not.toBe(400);
});

async function active(tenant: string, initialLifetime?:number) {
  const f = await flow(tenant, initialLifetime);
  await f.verify(f.org);
  const response = await callback(await f.url(), f.me.cookie);
  const attempt = new URL(response.headers.get("location")!).searchParams.get("identity_attempt");
  expect((await request(f.base + "/confirm", { attempt }, f.me.cookie)).status).toBe(200);
  return f;
}
it("rotates once across concurrent reads, renews idle links at half-life, and recovers from a transport outage before definitive refusal", async () => {
  const f = await active("identity-refusal");
  const due = () => dbRows("UPDATE person_oauth_credentials SET due=0 WHERE tenant=?", f.tenant);
  const read = () => reg().lookupViewerLink(f.tenant, f.me.entry);
  const inspect = async () =>
    (
      await dbRows<{ due: number; expires: number; issued: number; status: string }>(
        "SELECT due,expires,issued,status FROM person_oauth_credentials WHERE tenant=?",
        f.tenant,
      )
    )[0];
  let r = await inspect();
  expect(r.due - r.issued).toBe(1800000);
  await due();
  expect((await Promise.all([read(), read()])).every((x) => x !== null)).toBe(true);
  expect(f.provider.refreshes).toBe(1);
  r = await inspect();
  expect(r.due - r.issued).toBe(420000);
  await due();
  await runInDurableObject(reg(), (registry) => registry.alarm());
  expect(f.provider.refreshes).toBe(2);
  f.provider.uncertain = true;
  await due();
  expect(await read()).toBeNull();
  expect(await read()).toBeNull();
  expect(f.provider.attempts).toBe(3);
  expect((await inspect()).status).toBe("retry");
  expect(await (await request("web/agents/" + f.tenant + "/identity",undefined,f.me.cookie)).json()).toMatchObject({link:{state:"temporarily_unconfirmed"},linked_entry_kinds:[]});
  f.provider.uncertain = false;
  await due();
  expect(await read()).not.toBeNull();
  f.provider.refusal = true;
  await due();
  expect(await read()).toBeNull();
  expect(await inspect()).toBeUndefined();
  const status = await request("web/agents/" + f.tenant + "/identity", undefined, f.me.cookie);
  expect(await status.json()).toMatchObject({
    link: { state: "suspended", reason: "reconnect_required" },
    linked_entry_kinds: [],
  });
});
it("withholds linked reads during three quick retries, then recovers on the hourly probe before expiry", async () => {
  const f = await active("identity-limits",7*86400);
  f.provider.unavailable = true;
  for (let n = 0; n < 4; n++) {
    await dbRows("UPDATE person_oauth_credentials SET due=0 WHERE tenant=?", f.tenant);
    expect(await reg().lookupViewerLink(f.tenant, f.me.entry)).toBeNull();
    if (n < 3) {
      expect(
        await dbRows("SELECT status,tries FROM person_oauth_credentials WHERE tenant=?", f.tenant),
      ).toEqual([{ status: "retry", tries: n + 1 }]);
      expect(await reg().lookupViewerLink(f.tenant, f.me.entry)).toBeNull();
    }
  }
  expect(f.provider.attempts).toBe(4);
  const [backoff]=await dbRows<{due:number;expires:number;tries:number}>("SELECT due,expires,tries FROM person_oauth_credentials WHERE tenant=?",f.tenant);
  expect(backoff.tries).toBe(3);
  expect(backoff.due-Date.now()).toBeGreaterThan(3_590_000);
  expect(backoff.due).toBeLessThan(backoff.expires);
  expect(await reg().lookupViewerLink(f.tenant, f.me.entry)).toBeNull();
  f.provider.unavailable=false;
  await dbRows("UPDATE person_oauth_credentials SET due=0 WHERE tenant=?", f.tenant);
  expect(await reg().lookupViewerLink(f.tenant, f.me.entry)).not.toBeNull();
  await dbRows("UPDATE person_oauth_credentials SET expires=0 WHERE tenant=?", f.tenant);
  expect(await reg().lookupViewerLink(f.tenant, f.me.entry)).toBeNull();
  expect(f.provider.attempts).toBe(5);
  expect(await dbRows("SELECT 1 FROM person_oauth_credentials WHERE tenant=?", f.tenant)).toEqual([]);
});

it("caps both long renewal intervals at a day and retains the rotated token when user info is down",async()=>{
  const f=await active("identity-long",7*86400);
  const proof=async()=> (await dbRows<{interval:number;sealed:string;generation:number;status:string}>(
    "SELECT due-issued AS interval,sealed,generation,status FROM person_oauth_credentials WHERE tenant=?",f.tenant))[0];
  const first=await proof();
  expect(first.interval).toBe(86400000);
  const due=()=>dbRows("UPDATE person_oauth_credentials SET due=0 WHERE tenant=?", f.tenant);
  const read=()=>reg().lookupViewerLink(f.tenant,f.me.entry);
  f.provider.lifetime=7*86400;
  f.provider.infoFailure=true;
  await due();
  expect(await read()).toBeNull();
  expect(await proof()).toMatchObject({status:"retry",generation:first.generation});
  expect((await proof()).sealed).not.toBe(first.sealed);
  expect(await read()).toBeNull();
  f.provider.infoFailure=false;
  await due();
  expect(await read()).not.toBeNull();
  expect(f.provider.refreshes).toBe(2);
  expect(await proof()).toMatchObject({interval:86400000,status:"active",generation:first.generation});
});

it.each(["malformed","serverError","envelopeError"] as const)("withholds access and recovers after a %s token response",async failure=>{
  const f=await active("identity-"+failure.toLowerCase());
  const due=()=>dbRows("UPDATE person_oauth_credentials SET due=0 WHERE tenant=?",f.tenant);
  f.provider[failure]=true;
  await due();
  expect(await reg().lookupViewerLink(f.tenant,f.me.entry)).toBeNull();
  f.provider[failure]=false;
  await due();
  expect(await reg().lookupViewerLink(f.tenant,f.me.entry)).not.toBeNull();
});

it.each(["subject","org","missing proof"] as const)("rejects the same OAuth generation from both entries after %s changes",async mode=>{
  const f=await active("identity-"+mode.replace(" ","-"));
  if(mode==="missing proof") await dbRows("DELETE FROM person_oauth_credentials WHERE tenant=?",f.tenant);
  else if(mode==="subject") f.provider.wrongSubject=true;
  else f.mismatch();
  await dbRows("UPDATE person_oauth_credentials SET due=0 WHERE tenant=?",f.tenant);
  expect(await reg().lookupViewerLink(f.tenant,f.me.entry)).toBeNull();
  expect(await reg().lookupViewerLink(f.tenant,{issuer:"feishu",realm:JSON.stringify([f.app,f.org]),subject:"ou_test"})).toBeNull();
  expect(await dbRows("SELECT action FROM person_link_audit WHERE tenant=? AND action='suspended'",f.tenant)).toEqual([{action:"suspended"}]);
});

it.each(["absent","malformed","wrong material","retired"] as const)("handles %s encryption keys without detaching unrelated links",async mode=>{
  const f=await active("identity-keys-"+mode.replace(" ","-"));
  const [initial]=await dbRows<{sealed:string;generation:number}>("SELECT sealed,generation FROM person_oauth_credentials WHERE tenant=?",f.tenant);
  const material=btoa("x".repeat(32));
  const keys=mode==="absent" ? undefined : mode==="malformed" ? "{" : mode==="retired" ?
    JSON.stringify({active:"new",keys:{new:material}}) : JSON.stringify({active:"fixture",keys:{fixture:material}});
  await dbRows("UPDATE person_oauth_credentials SET due=0 WHERE tenant=?",f.tenant);
  await runInDurableObject(reg(),async(_,ctx)=>{
    const changed=new Registry(ctx,{...env,PERSON_LINK_TOKEN_KEYS:keys} as unknown as Env);
    expect(await changed.lookupViewerLink(f.tenant,f.me.entry)).toBeNull();
    const status=await changed.status();
    expect(status.identity_token_keys).toBe(mode==="retired" || mode==="wrong material" ? "needs_recheck":"unavailable");
  });
  const remaining=await dbRows("SELECT sealed,generation,status,tries FROM person_oauth_credentials WHERE tenant=?",f.tenant);
  expect(remaining).toEqual([{...initial,status:"key_unavailable",tries:0}]);
  await dbRows("UPDATE person_oauth_credentials SET due=0 WHERE tenant=?",f.tenant);
  expect(await reg().lookupViewerLink(f.tenant,f.me.entry)).not.toBeNull();
});

it.each(["scope","expiry"])("preserves a replacement token when its %s metadata is missing",async field=>{
  const f=await active("identity-partial-"+field);
  const due=()=>dbRows("UPDATE person_oauth_credentials SET due=0 WHERE tenant=?",f.tenant);
  const read=()=>reg().lookupViewerLink(f.tenant,f.me.entry);
  f.provider.incomplete=field;
  await due();
  expect(await read()).toBeNull();
  f.provider.incomplete="";
  await due();
  expect(await read()).not.toBeNull(); // The provider accepts only the previously returned replacement.
});

it("requires reconnect when the replay of an uncertain refresh returns HTTP 400 code 20073",async()=>{
  const f=await active("identity-consumed");
  const due=()=>dbRows("UPDATE person_oauth_credentials SET due=0 WHERE tenant=?",f.tenant);
  const status=async()=>(await request("web/agents/"+f.tenant+"/identity",undefined,f.me.cookie)).json();
  f.provider.uncertain=true;
  await due();
  expect(await reg().lookupViewerLink(f.tenant,f.me.entry)).toBeNull();
  expect(await status()).toMatchObject({link:{state:"temporarily_unconfirmed"}});
  f.provider.uncertain=false;
  f.provider.consumed=true;
  await due();
  expect(await reg().lookupViewerLink(f.tenant,f.me.entry)).toBeNull();
  expect(f.provider.attempts).toBe(2);
  expect(await status()).toMatchObject({link:{state:"suspended",reason:"reconnect_required"},linked_entry_kinds:[]});
});

it("forgets unconfirmed credentials on restart, cancel, alarm and late confirmation", async () => {
  const f = await flow("identity-privacy");
  await f.verify(f.org);
  const issued = async () =>
    new URL((await callback(await f.url(), f.me.cookie)).headers.get("location")!).searchParams.get(
      "identity_attempt",
    )!;
  const sealed = (attempt: string) =>
    dbRows("SELECT 1 FROM person_oauth_credentials WHERE attempt=?", attempt);
  const first = await issued(),
    next = await issued();
  expect(await sealed(first)).toEqual([]);
  const other = await member(f.me.sub, f.me.email);
  for (const [route, body] of [
    ["confirmation?attempt=" + next, undefined],
    ["confirm", { attempt: next }],
  ] as const)
    expect((await request(f.base + "/" + route, body, other)).status).toBe(410);
  expect((await request(f.base + "/cancel", { attempt: next }, other)).status).toBe(200);
  expect(await sealed(next)).toHaveLength(1);
  for (let i = 0; i < 2; i++)
    expect(
      await (await request(f.base + "/cancel", { attempt: next }, f.me.cookie)).json(),
    ).toEqual({ ok: true, state: "cancelled" });
  expect(await sealed(next)).toEqual([]);
  for (const path of ["alarm", "confirm", "claim"]) {
    const attempt = await issued();
    await dbRows("UPDATE person_oauth_attempts SET expires=0 WHERE id=?", attempt);
    if (path === "alarm") await runDurableObjectAlarm(reg());
    if (path === "confirm")
      expect((await request(f.base + "/confirm", { attempt }, f.me.cookie)).status).toBe(410);
    if (path === "claim")
      expect(
        (
          await callback(
            "identity/feishu/oauth/callback?code=fake&state=" + "a".repeat(43),
            f.me.cookie,
          )
        ).status,
      ).toBe(410);
    expect(await sealed(attempt)).toEqual([]);
  }
});
it("confirms a chat identity only once across members and refuses another workspace's attempt", async () => {
  const f = await flow("identity-ambiguity"),
    otherTenant = "identity-acceptance",
    other = await browser(otherTenant);
  await dbRows(
    "INSERT INTO web_members(tenant,sub,role) VALUES(?,?,'member')",
    f.tenant,
    other.sub,
  );
  await f.verify(f.org);
  const begin = async (cookie: string) =>
    new URL(
      (await callback(await f.url(cookie), cookie)).headers.get("location")!,
    ).searchParams.get("identity_attempt")!;
  const a = await begin(f.me.cookie),
    b = await begin(other.cookie);
  expect(
    (
      await request(
        f.base.replace(f.tenant, otherTenant) + "/confirm",
        { attempt: b },
        other.cookie,
      )
    ).status,
  ).toBe(410);
  expect((await request(f.base + "/confirm", { attempt: a }, other.cookie)).status).toBe(410);
  expect(
    (await request(f.base + "/confirmation?attempt=" + a, undefined, other.cookie)).status,
  ).toBe(410);
  const results = await Promise.all([
    request(f.base + "/confirm", { attempt: a }, f.me.cookie),
    request(f.base + "/confirm", { attempt: b }, other.cookie),
  ]);
  expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
  expect(
    await dbRows("SELECT 1 FROM person_links WHERE tenant=? AND chat IS NOT NULL", f.tenant),
  ).toHaveLength(1);
  await f.verify("foreign");
  expect(
    await dbRows(
      "SELECT status,length(sealed)>0 AS kept FROM person_oauth_credentials WHERE tenant=?",
      f.tenant,
    ),
  ).toEqual([]);
  expect(await reg().lookupViewerLink(f.tenant, f.me.entry)).toBeNull();
  await dbRows("UPDATE person_oauth_credentials SET expires=0 WHERE tenant=?", f.tenant);
  await runDurableObjectAlarm(reg());
  expect(
    await dbRows(
      "SELECT length(sealed) AS kept FROM person_oauth_credentials WHERE tenant=?",
      f.tenant,
    ),
  ).toEqual([]);
});
it("stops an expired exchange, a removed member, and a failed provider exchange", async () => {
  const f = await flow("identity-permission");
  await f.verify(f.org);
  const cb = await f.url();
  await dbRows("UPDATE person_oauth_attempts SET expires=0 WHERE tenant=?", f.tenant);
  expect((await callback(cb, f.me.cookie)).status).toBe(410);
  expect(f.exchangeCount()).toBe(0);
  const attempt = new URL(
    (await callback(await f.url(), f.me.cookie)).headers.get("location")!,
  ).searchParams.get("identity_attempt");
  f.fail();
  expect((await callback(await f.url(), f.me.cookie)).status).toBe(502);
  const active = await f.url();
  await dbRows("DELETE FROM web_members WHERE tenant=? AND sub=?", f.tenant, f.me.sub);
  expect((await callback(active, f.me.cookie)).status).toBe(403);
  expect((await request(f.base + "/confirm", { attempt }, f.me.cookie)).status).toBe(404);
});
it("returns the same neutral callback response with the pilot off", async () => {
  const disabled = { ...env, PERSON_IDENTITY_LINKING: "" } as unknown as Env;
  for (const cookie of ["", "fixture"]) {
    const r = await oauthCallback(
      new Request(origin + "/v1/identity/feishu/oauth/callback", { headers: { cookie } }),
      disabled,
    );
    expect(r.status).toBe(404);
    expect(await r.json()).toEqual({ error: "not_found" });
  }
  const f = await flow("identity-disabled");
  for (const [route, body] of [
    ["start", {}],
    ["confirm", { attempt: "test" }],
    ["cancel", { attempt: "test" }],
    ["confirmation?attempt=test", undefined],
    ["config", undefined],
  ] as const)
    expect((await request(f.base + "/" + route, body, f.me.cookie)).status).toBe(404);
});

it("bounds repeated starts and callbacks before the provider is contacted", async () => {
  const f = await flow("identity-spill");
  await f.verify(f.org);
  let start: Response | undefined, claim: Response | undefined;
  for (let i = 0; i < 21; i++) {
    start = await f.start();
    claim = await callback(
      "identity/feishu/oauth/callback?code=fixture&state=" + "a".repeat(43),
      f.me.cookie,
    );
  }
  expect(start?.status).toBe(429);
  expect(claim?.status).toBe(429);
  expect(f.exchangeCount()).toBe(0);
});

it("honors only current provider withdrawals and emits one private suspension notice", async () => {
  const f = await active("identity-revoked");
  const app = (await reg().feishuApp(f.app))!;
  const sent = (at: number, types: string) =>
    receiveFeishu(env as unknown as Env, app, {
      header: {
        app_id: f.app,
        tenant_key: f.org,
        event_type: "auth.user_access_token.revoked_v4",
        create_time: String(at),
      },
      event: { open_id: "ou_test", revoke_token_type: types },
    });
  const [proof] = await dbRows<{ authorized: number }>(
    "SELECT authorized FROM person_oauth_credentials WHERE tenant=?",
    f.tenant,
  );
  await sent(proof.authorized - 1, "refresh_token");
  expect(await reg().lookupViewerLink(f.tenant, f.me.entry)).not.toBeNull();
  await sent(Date.now(), "user_access_token");
  expect(await reg().lookupViewerLink(f.tenant, f.me.entry)).not.toBeNull();
  expect(f.provider.refreshes).toBe(1);
  const now = Date.now();
  await sent(now, "refresh_token");
  await sent(now, "refresh_token");
  expect(await reg().lookupViewerLink(f.tenant, f.me.entry)).toBeNull();
  const events = await dbRows(
    "SELECT action FROM person_link_audit WHERE tenant=? AND action='suspended'",
    f.tenant,
  );
  expect(events).toHaveLength(1);
  const notices = await dbRows(
    "SELECT target FROM person_link_notices WHERE tenant=? AND text LIKE '%身份关联已暂停%'",
    f.tenant,
  );
  expect(notices).toEqual([{ target: f.me.entry.subject }]);
});
it("backs off before recovering a lost in-flight refresh", async () => {
  const f = await active("identity-normal-text");
  await dbRows(
    "UPDATE person_oauth_credentials SET status='refreshing',due=0 WHERE tenant=?",
    f.tenant,
  );
  await runDurableObjectAlarm(reg());
  expect(await reg().lookupViewerLink(f.tenant, f.me.entry)).toBeNull();
  expect(f.provider.refreshes).toBe(0);
  expect(await dbRows("SELECT status,tries FROM person_oauth_credentials WHERE tenant=?",f.tenant)).toEqual([{status:"retry",tries:1}]);
  await dbRows("UPDATE person_oauth_credentials SET due=0 WHERE tenant=?",f.tenant);
  expect(await reg().lookupViewerLink(f.tenant,f.me.entry)).not.toBeNull();
});

it("applies the same expiry and quarantine to link resolution and account status", async () => {
  const f = await flow("identity-later-message");
  await f.verify(f.org);
  f.avatar("https://image.feishucdn.com.example.test/a");
  const cb = await f.url();
  const alarm = () => runInDurableObject(reg(), (_, state) => state.storage.getAlarm());
  const [a] = await dbRows<{ expires: number }>(
    "SELECT expires FROM person_oauth_attempts WHERE tenant=?",
    f.tenant,
  );
  const scheduled = await alarm();
  expect(scheduled).not.toBeNull();
  expect(scheduled!).toBeLessThanOrEqual(a.expires);
  const state = new URL(origin + "/v1/" + cb).searchParams.get("state")!;
  const disabled = await runInDurableObject(reg(), (_, ctx) =>
    new IdentityOAuthState(ctx.storage, { PERSON_IDENTITY_LINKING: "other" }).claim(
      state,
      "invalid",
    ),
  );
  expect(disabled).toEqual({ ok: false, reason: "disabled" });
  const attempt = new URL(
    (await callback(cb, f.me.cookie)).headers.get("location")!,
  ).searchParams.get("identity_attempt");
  const preview = await request(
    f.base + "/confirmation?attempt=" + attempt,
    undefined,
    f.me.cookie,
  );
  expect(await preview.json()).toMatchObject({ chat_avatar_url: null });
  await request(f.base + "/confirm", { attempt }, f.me.cookie);
  const path = "web/agents/" + f.tenant + "/identity",
    status = async () =>
      (await (await request(path, undefined, f.me.cookie)).json<any>()).link.state;
  await dbRows("UPDATE person_oauth_credentials SET due=0 WHERE tenant=?", f.tenant);
  expect(await reg().lookupViewerLink(f.tenant, f.me.entry)).not.toBeNull();
  expect(await status()).toBe("linked");
  await dbRows("UPDATE person_oauth_credentials SET expires=0 WHERE tenant=?", f.tenant);
  expect(await reg().lookupViewerLink(f.tenant, f.me.entry)).toBeNull();
  expect(await status()).toBe("suspended");
  await dbRows(
    "UPDATE person_oauth_credentials SET expires=? WHERE tenant=?",
    Date.now() + 60000,
    f.tenant,
  );
  await runInDurableObject(reg(), (_, ctx) => ctx.storage.setAlarm(Date.now() + 600_000));
  await f.verify("different");
  expect((await alarm())!).toBeLessThanOrEqual(Date.now());
  expect(await status()).toBe("suspended");
  expect(await reg().lookupViewerLink(f.tenant, f.me.entry)).toBeNull();
  const off = { ...env, CONNECTORS_OFF: "feishu" } as unknown as Env;
  const denied = await handleWeb(
    new Request(origin + "/v1/" + f.base + "/config", { headers: { Cookie: f.me.cookie } }),
    off,
    ["agents", f.tenant, "identity", "oauth", "feishu", "config"],
  );
  expect(denied.status).toBe(404);
});

it("can service the alarm after upgrading an existing pilot with the switch now off",async()=>{
  const f=await active("identity-upgrade");
  await runInDurableObject(reg(),async(_,ctx)=>{
    ctx.storage.sql.exec("DROP TABLE person_oauth_withdrawals");
    const upgraded=new Registry(ctx,{...env,PERSON_IDENTITY_LINKING:""} as unknown as Env);
    await upgraded.alarm();
    expect(ctx.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE name='person_oauth_withdrawals'").toArray()).toHaveLength(1);
  });
  expect(f.provider.refreshes).toBe(0);
});


it.each(["stale","code"])("finishes one renewal pass for a %s stored generation",async kind=>{
  const f=await active("identity-alarm-"+kind);
  const draft=await callback(await f.url(),f.me.cookie);
  expect(draft.status).toBe(303);
  const next=await runInDurableObject(reg(),async(_,ctx)=>{
    const sql=ctx.storage.sql;
    sql.exec("UPDATE person_oauth_credentials SET due=1 WHERE tenant=? AND status='active'",f.tenant);
    if(kind==="stale") sql.exec("UPDATE person_oauth_credentials SET generation=generation+100000000 WHERE tenant=? AND status='active'",f.tenant);
    else sql.exec("UPDATE person_links SET oauth=0 WHERE tenant=?",f.tenant);
    return new IdentityRenewal(ctx.storage,{...env,PERSON_IDENTITY_LINKING:f.tenant} as unknown as Env,
      new PersonLinks(ctx.storage),async()=>{}).due();
  });
  expect(await dbRows("SELECT status FROM person_oauth_credentials WHERE tenant=?",f.tenant)).toEqual([{status:"pending"}]);
  expect(next===null || next>Date.now()).toBe(true);
  expect(f.provider.attempts).toBe(0);
});

it("releases a quarantined pairing and permits fresh consent to the newly verified organization",async()=>{
  const f=await active("identity-quarantine-relink");
  const before=await reg().lookupViewerLink(f.tenant,f.me.entry);
  await f.verify("foreign");
  await reg().setFeishuApp(f.tenant,{app_id:f.app,app_secret:"fixture",transport:"long_connection"});
  await f.verify("foreign");
  f.mismatch();
  const response=await callback(await f.url(),f.me.cookie);
  expect(response.status).toBe(303);
  const attempt=new URL(response.headers.get("location")!).searchParams.get("identity_attempt");
  expect((await request(f.base+"/confirm",{attempt},f.me.cookie)).status).toBe(200);
  const after=await reg().lookupViewerLink(f.tenant,f.me.entry);
  expect(after?.entry.realm).toBe(JSON.stringify([f.app,"foreign"]));
  expect(after!.generation).toBeGreaterThan(before!.generation);
});

it("releases quarantined credentials only for the installation reporting the conflict", async () => {
  const f = await active("identity-conflict-scope");
  const unaffected = [
    { tenant: f.tenant, app: "cli_previous_install" },
    { tenant: "identity-other-tenant", app: f.app },
  ];
  for (const { tenant, app } of unaffected) {
    // Older installations can still have quarantined rows after their link is gone.
    await dbRows(
      `INSERT INTO person_oauth_credentials
         (person_key,tenant,web,session,app,org,chat,name,attempt,kid,sealed,authorized,issued,expires,due,status)
       SELECT person_key,?,web,session,?,org,chat,name,?,'','',authorized,issued,expires,due,'quarantined'
       FROM person_oauth_credentials WHERE tenant=? AND app=? AND status='active'`,
      tenant, app, tenant + "/" + app, f.tenant, f.app,
    );
  }

  await f.verify("different-organization");

  expect(await dbRows("SELECT status FROM person_oauth_credentials WHERE tenant=? AND app=?", f.tenant, f.app)).toEqual([]);
  for (const { tenant, app } of unaffected) {
    expect(await dbRows("SELECT status FROM person_oauth_credentials WHERE tenant=? AND app=?", tenant, app))
      .toEqual([{ status: "quarantined" }]);
  }
});

it("shows saved temporary metadata only to its signed-in member without contacting the provider",async()=>{
  const f=await active("identity-private-status"), path="web/agents/"+f.tenant+"/identity";
  const other=await browser("identity-status-other");
  await dbRows("INSERT INTO web_members(tenant,sub,role) VALUES (?,?,'member')",f.tenant,other.sub);
  await reg().setConnectorAdmins(f.tenant,[{...other.entry,realm:f.tenant}]);
  const [saved]=await dbRows<{name:string;created:number}>("SELECT name,created FROM person_links WHERE tenant=?",f.tenant);
  await dbRows("UPDATE person_oauth_credentials SET status='retry',due=? WHERE tenant=?",Date.now()+60_000,f.tenant);
  const before=f.provider.requests;
  const mine=await (await request(path,undefined,f.me.cookie)).json();
  expect(mine).toMatchObject({link:{state:"temporarily_unconfirmed",display_name:saved.name,linked_at:saved.created},linked_entry_kinds:[]});
  expect(await (await request(path,undefined,other.cookie)).json()).toEqual({linking:"available",link:{state:"none"},linked_entry_kinds:[]});
  const page=await request(path+"/admin",undefined,other.cookie);
  expect(page.status).toBe(200);
  const raw=await page.text();
  expect(raw).not.toContain("temporarily_unconfirmed");
  expect(raw).not.toContain('"display_name"');
  // linked_at and chat_label were already part of the authorized admin-list contract.
  expect(Object.keys(JSON.parse(raw).links[0]).sort()).toEqual(["chat_label","entry_kinds","generation","link","linked_at","web_label"]);
  await dbRows("UPDATE person_links SET name=NULL,created=0 WHERE tenant=?",f.tenant);
  expect(await (await request(path,undefined,f.me.cookie)).json()).toMatchObject({link:{display_name:null,linked_at:null}});
  expect(f.provider.requests).toBe(before);
});

it("retires a quarantine retained by an older Registry when upgrading a disabled pilot",async()=>{
  const f=await active("identity-stored-quarantine");
  await dbRows("UPDATE person_oauth_credentials SET status='quarantined',sealed='',kid='' WHERE tenant=?",f.tenant);
  await runInDurableObject(reg(),(_,ctx)=>{ new Registry(ctx,{...env,PERSON_IDENTITY_LINKING:""} as unknown as Env); });
  expect(await dbRows("SELECT 1 FROM person_links WHERE tenant=? AND chat IS NOT NULL",f.tenant)).toEqual([]);
  expect(await dbRows("SELECT 1 FROM person_oauth_credentials WHERE tenant=?",f.tenant)).toEqual([]);
  expect(await dbRows("SELECT 1 FROM person_oauth_relink WHERE tenant=? AND web=?",f.tenant,f.me.entry.subject)).toHaveLength(1);
});

it("marks existing OAuth generations during Registry startup before any identity read",async()=>{
  const f=await active("identity-eager-upgrade");
  await runInDurableObject(reg(),(_,ctx)=>{
    const sql=ctx.storage.sql;
    sql.exec("ALTER TABLE person_links DROP COLUMN oauth");
    new Registry(ctx,env as unknown as Env);
    expect(sql.exec("SELECT oauth FROM person_links WHERE tenant=?",f.tenant).toArray()).toEqual([{oauth:1}]);
  });
});

it("re-arms each outstanding renewal state when the Registry starts", async () => {
  const f = await active("identity-startup-alarm");
  await f.url(); // The pending browser attempt expires later than the refresh watchdog.
  await runInDurableObject(reg(), async (_, ctx) => {
    for (const status of ["retry", "refreshing", "key_unavailable"]) {
      const due = Date.now() + 30_000;
      ctx.storage.sql.exec("UPDATE person_oauth_credentials SET status=?,due=? WHERE tenant=?", status, due, f.tenant);
      await ctx.storage.deleteAlarm();
      const startup = vi.spyOn(ctx, "waitUntil");
      try {
        new Registry(ctx, { ...env, PERSON_IDENTITY_LINKING: f.tenant } as unknown as Env);
        await Promise.all(startup.mock.calls.map(([work]) => work));
      } finally {
        startup.mockRestore();
      }
      expect(await ctx.storage.getAlarm(), status).toBe(due);
    }
  });
});

it.each(["expiry", "organization", "retry"])("reconnects only a definitively suspended link before the alarm (%s)", async reason => {
  const f = await active("identity-relink-" + reason);
  if (reason === "expiry") await dbRows("UPDATE person_oauth_credentials SET expires=0 WHERE tenant=?", f.tenant);
  if (reason === "organization") {
    await dbRows("UPDATE feishu_apps SET identity_org='foreign' WHERE tenant=? AND app_id=?", f.tenant, f.app);
    f.mismatch();
  }
  if (reason === "retry") await dbRows("UPDATE person_oauth_credentials SET status='retry',due=? WHERE tenant=?", Date.now()+60_000, f.tenant);
  const status = await request("web/agents/" + f.tenant + "/identity", undefined, f.me.cookie);
  expect(await status.json()).toMatchObject({ link: { state: reason === "retry" ? "temporarily_unconfirmed" : "suspended" } });
  f.provider.wrongSubject = true;
  const result = await callback(await f.url(), f.me.cookie);
  if (reason === "retry") {
    expect(result.status).toBe(409);
    expect(await dbRows("SELECT status FROM person_oauth_credentials WHERE tenant=?", f.tenant)).toEqual([{status:"retry"}]);
    return;
  }
  expect(result.status).toBe(303);
  const attempt = new URL(result.headers.get("location")!).searchParams.get("identity_attempt");
  expect((await request(f.base + "/confirm", { attempt }, f.me.cookie)).status).toBe(200);
  expect((await reg().lookupViewerLink(f.tenant, f.me.entry))?.entry.subject).toBe("ou_other");
});

it("returns a failed authorization to the workspace proven by the browser session", async () => {
  const f = await flow("identity-error-return");
  const account = "/a/" + f.tenant + "/settings/account";
  const notReady = await f.start();
  expect(await notReady.json()).toMatchObject({restart_url: account});
  await f.verify(f.org);
  f.fail();
  const url = await f.url();
  const otherSession = await member(f.me.sub, f.me.email);
  const wrongSession = await callback(url + "&tenant=" + f.tenant, otherSession);
  expect(wrongSession.status).toBe(403);
  const neutral = await wrongSession.text();
  expect(neutral).toContain('href="/"');
  expect(neutral).not.toContain(f.tenant);
  const failed = await callback(url + "&tenant=ignored", f.me.cookie);
  expect(failed.status).toBe(502);
  expect(await failed.text()).toContain('href="' + account + '"');
});

it("tells someone who would have to start linking, up front, while this deployment cannot complete a sign-in", async () => {
  const f = await flow("identity-start-ready");
  const status = async () => {
    const response = await request("web/agents/" + f.tenant + "/identity", undefined, f.me.cookie);
    expect(response.status).toBe(200);
    return response.json();
  };
  // The app is registered but its organization is not known yet: a sign-in could not finish here.
  expect(await status()).toEqual({ linking: "available", oauth: "not_configured", link: { state: "none" }, linked_entry_kinds: [] });
  expect((await (await f.start()).json() as { error: string }).error).toBe("not_ready");
  await f.verify(f.org);
  expect(await status()).toEqual({ linking: "available", link: { state: "none" }, linked_entry_kinds: [] });
  // Without the credential keys it cannot either, and the report does not say which part is missing.
  await runInDurableObject(reg(), async (_, ctx) => {
    const links = new PersonLinks(ctx.storage);
    expect(await new IdentityOAuth(ctx.storage, env as unknown as Env, links).configured(f.tenant)).toBe(true);
    for (const keys of [undefined, "{"]) {
      const without = new IdentityOAuth(ctx.storage, { ...env, PERSON_LINK_TOKEN_KEYS: keys } as unknown as Env, links);
      expect(await without.configured(f.tenant)).toBe(false);
    }
    expect(await new IdentityOAuth(ctx.storage, { ...env, PUBLIC_ORIGIN: "" } as unknown as Env, links).configured(f.tenant)).toBe(false);
  });
});
