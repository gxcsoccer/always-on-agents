import { env } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import { connectorViewer } from "../src/connector-viewer";
import type { Env } from "../src/env";
import { actingFor, ownedBy, resolveViewerEntries } from "../src/person-identity";
import { Registry } from "../src/registry";
import { invite, member, origin, reg, request } from "./web-session";

it("keeps the signed-in entry as the only viewer before link storage is enabled", async () => {
  const web = { issuer: "web", realm: "example", subject: "web/member" };
  expect(await resolveViewerEntries("example", web)).toEqual([web]);
});

it("attributes linked actions to both entries and rejects a visible but unowned record", () => {
  const actor = { issuer: "web", realm: "example", subject: "web/member" };
  const owner = { issuer: "feishu", realm: "fixture-org", subject: "member" };
  const viewer = { entry: actor, linked: { entry: owner, generation: 1 } };
  expect(ownedBy(viewer, actor)).toBe(true);
  expect(actingFor(viewer, actor)).toEqual({ actor });
  expect(ownedBy(viewer, { ...owner })).toBe(true);
  expect(actingFor(viewer, { ...owner })).toEqual({ actor, on_behalf_of: owner });
  const other = { ...owner, realm: "another-org" };
  expect(ownedBy(viewer, other)).toBe(false);
  expect(() => actingFor(viewer, other)).toThrow();
  expect(ownedBy({ entry: actor }, owner)).toBe(false);
  expect(ownedBy({ entry: null }, null)).toBe(false);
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
  // This tenant is outside the production lookup allowlist in the test configuration.
  const stored = vi.spyOn(Registry.prototype, "lookupViewerLink").mockResolvedValue(link);
  try {
    const spoofed = new Request(http, {headers: {Cookie: cookie, "X-Aoa-Viewer": JSON.stringify({entry: chat, viewerRole:"agentAdmin"})}});
    expect(await connectorViewer(spoofed, env as unknown as Env, tenant, false)).toEqual({tenant, entry:web, role:"member"});
    expect(stored).not.toHaveBeenCalled();
  } finally {
    stored.mockRestore();
  }
  expect(await viewer()).toEqual({ tenant, entry: web, linked: link, role: "agentAdmin", adminViaLink: true });
  lookup.mockResolvedValue(null);
  expect(await viewer()).toEqual({ tenant, entry: web, role: "member" });
  await reg().setConnectorAdmins(tenant, [web]);
  expect(await viewer()).toEqual({ tenant, entry: web, role: "agentAdmin" });
});
