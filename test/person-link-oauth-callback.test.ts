import { afterEach, expect, it, vi } from "vitest";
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
async function flow(tenant: string) {
  const me = await browser(tenant),
    app = "cli_" + tenant.replaceAll("-", "_"),
    org = "test-organization";
  await reg().setFeishuApp(tenant, {
    app_id: app,
    app_secret: "fixture",
    transport: "long_connection",
  });
  await reg().saveFeishuToken(app, "app-fixture", Date.now() + 3600000);
  let providerOrg = org,
    exchangeCount = 0;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin === "https://accounts.feishu.cn" && url.pathname === "/oauth/v3/token") {
      const payload = JSON.parse(String(init?.body));
      expect(payload.scope).toBe("offline_access");
      expect(payload.redirect_uri).toBe(origin + "/v1/identity/feishu/oauth/callback");
      expect(payload.code_verifier).toBeTruthy();
      exchangeCount++;
      return Response.json({
        code: 0,
        access_token: "access-fixture",
        refresh_token: "refresh-fixture",
        expires_in: 7200,
        refresh_token_expires_in: 3600,
        scope: "offline_access docs:read",
      });
    }
    if (url.pathname === "/open-apis/authen/v1/user_info")
      return Response.json({
        code: 0,
        data: { open_id: "ou_test", tenant_key: providerOrg, name: "Member" },
      });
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
  const start = () => request(base + "/start", {}, me.cookie);
  const verify = async (key: string) =>
    receiveFeishu(env as unknown as Env, (await reg().feishuApp(app))!, {
      header: { app_id: app, tenant_key: key, event_type: "fixture.ignored" },
    });
  const url = async () => {
    const res = await start();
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
    exchangeCount: () => exchangeCount,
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
  expect(await reg().lookupViewerLink(f.tenant, f.me.entry)).toBeNull();
  expect(
    (
      await request(f.base + "/confirm", { attempt }, f.me.cookie, {
        Origin: "https://foreign.test",
      })
    ).status,
  ).toBe(403);
  expect((await request(f.base + "/confirm", { attempt }, f.me.cookie)).status).toBe(200);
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
