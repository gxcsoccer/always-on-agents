import { env } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import { connectorViewer } from "../src/connector-viewer";
import type { Env } from "../src/env";
import { resolveViewerEntries } from "../src/person-identity";
import { invite, member, origin, reg, request } from "./web-session";

it("keeps the signed-in entry as the only viewer before link storage is enabled", async () => {
  const web = { issuer: "web", realm: "example", subject: "web/member" };
  expect(await resolveViewerEntries("example", web)).toEqual([web]);
});

it("retains the authenticated web actor and inherits admin only through a live link", async () => {
  const tenant = "viewer-link";
  const email = `${crypto.randomUUID()}@gmail.com`;
  const invitation = await invite(tenant, email);
  const cookie = await member("viewer-link-sub", email);
  expect((await request("web/invitations/accept", { invite: invitation }, cookie)).status).toBe(200);
  const account = await reg().webViewer(cookie.split("=")[1]);
  if (!account) throw new Error("expected an active session");
  const web = { issuer: "web", realm: tenant, subject: account.person };
  const chat = { issuer: "feishu", realm: "fixture-app-org", subject: "fixture-member" };
  const link = { entry: chat, generation: 7 };
  const lookup = vi.fn().mockResolvedValue(link);
  expect(await resolveViewerEntries(tenant, web, lookup)).toEqual([web, link]);
  expect(lookup).toHaveBeenCalledExactlyOnceWith(tenant, web);

  const http = new Request(origin + "/v1/web/agents/" + tenant + "/runs/test", { headers: { Cookie: cookie } });
  const viewer = () => connectorViewer(http, env as unknown as Env, tenant, false, lookup);
  await reg().setConnectorAdmins(tenant, [chat]);
  expect(await viewer()).toEqual({ tenant, entry: web, linked: link, role: "agentAdmin" });
  lookup.mockResolvedValue(null);
  expect(await viewer()).toEqual({ tenant, entry: web, role: "member" });
  await reg().setConnectorAdmins(tenant, [web]);
  expect(await viewer()).toEqual({ tenant, entry: web, role: "agentAdmin" });
});
