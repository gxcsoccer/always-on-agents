import { env, exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import type { Entry } from "../src/connectors/declarations";
import { registry } from "../src/registry";
import { githubEntry } from "../src/connectors/github-viewer";
import { githubReadiness, githubReadinessRows } from "../src/connectors/github-readiness";
import * as grants from "../src/connectors/github-grant";
import * as app from "../src/connectors/github-app";

const deployment = env as unknown as Env;
const entry: Entry = { issuer: "console", realm: "test-realm", subject: "member" };
const operator = { authorization: "Bearer test-admin" };
const url = "https://agent.test/v1/agents/test-org/connectors/github/readiness";
const admins = "https://agent.test/v1/admin/tenants/test-org/connector-admins";
function fetchWorker(url: string, init?: RequestInit): Promise<Response> {
  return exports.default.fetch(new Request(url, init));
}
const setup = () => registry(deployment).createTenant("test-org", "Test");
function backend(key: string, who = entry, role = "member") {
  return { authorization: "Bearer " + key, "X-Aoa-Viewer": JSON.stringify({ entry: who, viewerRole: role }) };
}
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("readiness at the server boundary", () => {
  it("authenticates the backend, fixes the tenant to the path, and returns static actions without provider evidence", async () => {
    const { api_key } = await setup();
    expect((await fetchWorker(url, { headers: { "X-Aoa-Viewer": JSON.stringify({ entry }) } })).status).toBe(401);
    expect((await fetchWorker(url, { headers: { authorization: api_key } })).status).toBe(401);
    expect((await fetchWorker(url, { headers: { authorization: "Bearer " + api_key } })).status).toBe(400);
    expect((await fetchWorker(url.replace("test-org", "other"), { headers: backend(api_key) })).status).toBe(404);
    expect((await fetchWorker(url.replace("test-org", "missing"), { headers: operator })).status).toBe(404);
    expect((await fetchWorker(url, { headers: backend(api_key, entry, "operator") })).status).toBe(400);
    expect((await fetchWorker(url + "?repository=sample/..", { headers: backend(api_key) })).status).toBe(400);
    expect((await fetchWorker(url + "?installation=1", { headers: backend(api_key) })).status).toBe(400);
    expect((await fetchWorker(url, { headers: backend(api_key), method: "POST" })).status).toBe(405);
    const response = await fetchWorker(url, { headers: backend(api_key) });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    const body = await response.json() as { actions: { action: string; state: string; reason: string }[] };
    expect(body.actions).toContainEqual(expect.objectContaining({ action: "github_api", state: "unknown",
      reason: "select_repository", observedAt: null, fixLink: null, required: expect.any(Object), granted: null }));
    const op = await fetchWorker(url, { headers: operator });
    expect(op.status).toBe(200);
  });

  it("consults the current operator-managed per-tenant allowlist for an exact admin entry", async () => {
    const { api_key } = await setup();
    const write = (headers: Record<string,string>, entries: Entry[]) => fetchWorker(admins, { method: "PUT", headers,
      body: JSON.stringify({ entries }) });
    const status = async (who: Entry) => (await fetchWorker(url, { headers: backend(api_key, who, "agentAdmin") })).status;
    expect((await write(backend(api_key), [entry])).status).toBe(401);
    expect(await status(entry)).toBe(403);
    expect((await write(operator, [entry])).status).toBe(200);
    expect(await status(entry)).toBe(200);
    expect(await status({ ...entry, realm: "elsewhere" })).toBe(403);
    expect(await status({ ...entry, issuer: "elsewhere" })).toBe(403);
    expect(await status({ ...entry, subject: "elsewhere" })).toBe(403);
    await write(operator, []);
    expect(await status(entry)).toBe(403);
  });

  it("hides a private repository and avoids every installation observation until membership is verified", async () => {
    vi.spyOn(grants, "repositoryOf").mockResolvedValue({ id: 4, name: "sample/repo", private: true, installation: "2" });
    const observe = vi.spyOn(app, "installationState");
    const resource = new URL(url + "?repository=sample/repo");
    const viewer = { tenant: "test-org", entry, role: "member" as const };
    const forbidden = await githubReadiness(resource, viewer, deployment);
    vi.mocked(grants.repositoryOf).mockResolvedValue("not_connected");
    const missing = await githubReadiness(resource, viewer, deployment);
    expect(forbidden.status).toBe(404);
    expect(await forbidden.json()).toEqual(await missing.json());
    expect(observe).not.toHaveBeenCalled();
    expect(githubEntry("test-org", { issuer: "feishu", realm: '["app","org"]', subject: "person" })).toMatchObject({chat_app_id:"app",tenant_key:"org",open_id:"person"});
    expect(githubEntry("test-org", { issuer: "feishu", realm: '[ "app", "org" ]', subject: "person" })).toBeUndefined();
  });

  it("requires explicit public visibility before letting members see installation observations", async () => {
    await setup();
    const db = registry(deployment);
    await db.linkGithubInstallation("2", "test-org");
    await db.linkGithubRepo("sample/repo", "test-org");
    const service = { ...deployment, GITHUB_CAPABILITY_GUIDANCE: "1" };
    vi.spyOn(app, "githubTokenFor").mockResolvedValue({ token: "test-token", expires_at: 1000, installation: "2" });
    const observed = vi.spyOn(app, "installationState").mockResolvedValue({ state: "ok", events: [], permissions: {} });
    const page = "https://github.com/settings/apps/example";
    vi.spyOn(app, "appSetup").mockResolvedValue({ settings: page, events: [], permissions: {} });
    let visibility: string | undefined;
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ full_name: "Sample/Repo", id: 7, private: false, visibility })));
    const selected = new URL(url + "?repository=sample/repo");
    const member = { tenant: "test-org", entry, role: "member" as const };
    const as = (viewer: Parameters<typeof githubReadiness>[1]) => githubReadiness(selected, viewer, service);
    expect((await as(member)).status).toBe(404);
    visibility = "internal";
    expect((await as(member)).status).toBe(404);
    expect(observed).not.toHaveBeenCalled();
    visibility = "public";
    const memberView = await as(member);
    expect(memberView.status).toBe(200);
    const body = await memberView.json() as { resource: unknown; actions: { fixLink: string | null }[] };
    expect(body.resource).toEqual({ repository: "Sample/Repo", id: 7 });
    expect(body.actions.every(a => a.fixLink === null)).toBe(true);
    const op = { ...member, role: "operator" as const, entry: null };
    const operatorView = await (await as(op)).json() as typeof body;
    expect(operatorView.actions.some(a => a.fixLink === page)).toBe(true);
    // Ownership can change while the evidence is being collected.
    await db.createTenant("other-org", "Other");
    observed.mockImplementationOnce(async () => {
      await db.linkGithubInstallation("2", "other-org");
      return { state: "ok", events: [], permissions: {} };
    });
    expect((await as(op)).status).toBe(404);
  });

  it("projects only each action's observed permissions and separates operator, owner and propagation gaps", async () => {
    const seen = { installed: { state: "ok" as const, events: [], permissions: { administration: "write" }, html_url: "https://github.com/settings/installations/2" },
      app: { events: ["issues"], permissions: { issues: "read" }, settings: "https://github.com/settings/apps/example" },
      private: false, hook: { linked: false, ping: null }, operator: false, owner: false, at: 123 };
    const row = async (s: Parameters<typeof githubReadinessRows>[0], key = "watch.issue") => (await githubReadinessRows(s)).find(r => r.action === key)!;
    expect(await row(seen)).toMatchObject({state:"installation_owner", required:{events:["issues"],permissions:{issues:"read"}}, granted:{events:[],permissions:{}}, fixLink:null});
    expect((await row({ ...seen, operator:true })).fixLink).toBeNull();
    expect((await row({ ...seen, owner:true })).fixLink).toBe(seen.installed.html_url);
    const undeclared = { ...seen, app: { ...seen.app, permissions:{} } };
    expect(await row({ ...undeclared, owner:true })).toMatchObject({state:"operator",fixLink:null});
    expect((await row({ ...undeclared, operator:true })).fixLink).toBe(seen.app.settings);
    expect(await row({ ...seen, installed: { ...seen.installed, permissions:{issues:"read"} } })).toMatchObject({state:"syncing",fixLink:null});
    expect(await row({ ...seen, hook: {linked:true,ping:null} })).toMatchObject({state:"ready",required:{events:[],permissions:{}}});
    expect(await row({ ...seen, private:true, hook:{linked:true,ping:null} })).toMatchObject({state:"installation_owner",required:{events:[],permissions:{issues:"read"}}});
    expect(await row({ ...seen, installed: {state:"unknown"} })).toMatchObject({state:"unknown",granted:null,observedAt:null,fixLink:null});
    expect(await row(seen, "github_comment")).toMatchObject({state:"unknown",reason:"personal_authorization_not_checked",fixLink:null});
  });
});
