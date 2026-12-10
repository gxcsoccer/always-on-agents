import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const registry = () => (env as any).REGISTRY.getByName("global");
const admin = (method: string, path: string, body?: unknown) =>
  (exports as any).default.fetch(
    new Request(`https://agent.test/v1/admin/${path}`, { method, headers: { authorization: "Bearer test-admin", "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) }),
  ) as Promise<Response>;
const app = (app_id: string) => ({ app_id, app_secret: "secret", encrypt_key: "key" });

const sql = (query: string, ...args: unknown[]) => runInDurableObject(registry(), (_i: unknown, state: DurableObjectState) => state.storage.sql.exec(query, ...args).toArray());

let counter = 0;
async function tenant() {
  const id = `reg${++counter}`;
  await registry().createTenant(id, id);
  return id;
}

describe("a tenant's chat app registration", () => {
  it("keeps one app per tenant: a second is refused until the first is removed", async () => {
    const org = await tenant();
    expect((await admin("POST", `tenants/${org}/feishu-apps`, app("cli_reg_first"))).status).toBe(200);
    // Writing the same app again updates it.
    expect((await admin("POST", `tenants/${org}/feishu-apps`, app("cli_reg_first"))).status).toBe(200);

    const second = await admin("POST", `tenants/${org}/feishu-apps`, app("cli_reg_second"));
    expect(second.status).toBe(409);
    expect((await second.json()).error).toContain("remove it first");
    expect(await registry().feishuAppsOf(org)).toEqual(["cli_reg_first"]);

    expect((await admin("DELETE", `tenants/${org}/feishu-apps/cli_reg_first`)).status).toBe(200);
    expect(await registry().feishuApp("cli_reg_first")).toBeNull();
    expect((await admin("POST", `tenants/${org}/feishu-apps`, app("cli_reg_second"))).status).toBe(200);
    expect(await registry().feishuAppsOf(org)).toEqual(["cli_reg_second"]);
  });

  it("removes only the tenant's own app", async () => {
    const owner = await tenant();
    const other = await tenant();
    await admin("POST", `tenants/${owner}/feishu-apps`, app("cli_reg_owned"));
    expect((await admin("DELETE", `tenants/${other}/feishu-apps/cli_reg_owned`)).status).toBe(404);
    expect((await admin("DELETE", `tenants/${owner}/feishu-apps/cli_reg_missing`)).status).toBe(404);
    expect(await registry().feishuAppsOf(owner)).toEqual(["cli_reg_owned"]);
  });

  it("refuses a removal without the operator key", async () => {
    const org = await tenant();
    await admin("POST", `tenants/${org}/feishu-apps`, app("cli_reg_guarded"));
    const anonymous = await (exports as any).default.fetch(new Request(`https://agent.test/v1/admin/tenants/${org}/feishu-apps/cli_reg_guarded`, { method: "DELETE" }));
    expect(anonymous.status).toBe(401);
    expect(await registry().feishuAppsOf(org)).toEqual(["cli_reg_guarded"]);
  });

  it("lets only one of two registrations at once through", async () => {
    const org = await tenant();
    const answers = await Promise.all([
      admin("POST", `tenants/${org}/feishu-apps`, app("cli_reg_race_a")),
      admin("POST", `tenants/${org}/feishu-apps`, app("cli_reg_race_b")),
    ]);
    expect(answers.map((each) => each.status).sort()).toEqual([200, 409]);
    expect(await registry().feishuAppsOf(org)).toHaveLength(1);
  });

  it("keeps a removed app's id with its tenant: another cannot take it, the same one can register it again", async () => {
    const owner = await tenant();
    const other = await tenant();
    await admin("POST", `tenants/${owner}/feishu-apps`, app("cli_reg_kept"));
    expect((await admin("DELETE", `tenants/${owner}/feishu-apps/cli_reg_kept`)).status).toBe(200);
    expect((await admin("POST", `tenants/${other}/feishu-apps`, app("cli_reg_kept"))).status).toBe(500);
    expect(await registry().feishuAppsOf(other)).toEqual([]);
    expect((await admin("POST", `tenants/${owner}/feishu-apps`, app("cli_reg_kept"))).status).toBe(200);
    expect(await registry().feishuAppsOf(owner)).toEqual(["cli_reg_kept"]);
  });

  it("refuses to remove an app over a long connection", async () => {
    const org = await tenant();
    await registry().setFeishuApp(org, { app_id: "cli_reg_long", app_secret: "secret", transport: "long_connection" });
    const answer = await admin("DELETE", `tenants/${org}/feishu-apps/cli_reg_long`);
    expect(answer.status).toBe(409);
    expect((await answer.json()).reason).toBe("long_connection");
    expect(await registry().feishuAppsOf(org)).toEqual(["cli_reg_long"]);
  });

  it("refuses to remove an app with listening on, or ended but not yet cleared, and removes it once cleared", async () => {
    const org = await tenant();
    await admin("POST", `tenants/${org}/feishu-apps`, app("cli_reg_heard"));
    await sql("INSERT INTO chat_ambient (app_id, chat, tenant, on_, gen, retention_ms, cleared_gen) VALUES ('cli_reg_heard', 'oc_heard', ?, 1, 1, 1000, 0)", org);
    let answer = await admin("DELETE", `tenants/${org}/feishu-apps/cli_reg_heard`);
    expect(answer.status).toBe(409);
    expect((await answer.json()).reason).toBe("listening");
    await sql("UPDATE chat_ambient SET on_ = 0, gen = 2 WHERE app_id = 'cli_reg_heard'");
    expect((await admin("DELETE", `tenants/${org}/feishu-apps/cli_reg_heard`)).status).toBe(409);
    await sql("UPDATE chat_ambient SET cleared_gen = 2 WHERE app_id = 'cli_reg_heard'");
    expect((await admin("DELETE", `tenants/${org}/feishu-apps/cli_reg_heard`)).status).toBe(200);
  });

  it("refuses to remove an app a person is linked through, including an older code link", async () => {
    const org = await tenant();
    await admin("POST", `tenants/${org}/feishu-apps`, app("cli_reg_linked"));
    // An older code link, made before OAuth links existed (its table as the person-link store makes it).
    const tables = await sql("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'person_links'");
    if (!tables.length) await sql("CREATE TABLE person_links (tenant TEXT NOT NULL, web TEXT NOT NULL, person_key TEXT NOT NULL, handle TEXT UNIQUE, chat TEXT, name TEXT, generation INTEGER NOT NULL UNIQUE, created INTEGER NOT NULL, PRIMARY KEY(tenant,web), UNIQUE(tenant,chat))");
    await sql("INSERT INTO person_links (tenant, web, person_key, chat, name, generation, created) VALUES (?, 'web-member', 'pk', ?, 'someone', 990001, 0)", org, JSON.stringify(["cli_reg_linked", "org", "ou_someone"]));
    const answer = await admin("DELETE", `tenants/${org}/feishu-apps/cli_reg_linked`);
    expect(answer.status).toBe(409);
    expect((await answer.json()).reason).toBe("linked");
    expect(await registry().feishuAppsOf(org)).toEqual(["cli_reg_linked"]);
  });

  it("still updates an app a workspace already has when it has two from before the limit", async () => {
    const org = await tenant();
    await registry().setFeishuApp(org, { app_id: "cli_reg_old_long", app_secret: "secret", transport: "long_connection" });
    await registry().setFeishuApp(org, { app_id: "cli_reg_old_kept", app_secret: "secret", encrypt_key: "key" });
    // The long-connection one cannot be removed as it is; turned into a webhook app, it can.
    expect((await admin("DELETE", `tenants/${org}/feishu-apps/cli_reg_old_long`)).status).toBe(409);
    expect((await admin("POST", `tenants/${org}/feishu-apps`, app("cli_reg_old_long"))).status).toBe(200);
    expect((await admin("DELETE", `tenants/${org}/feishu-apps/cli_reg_old_long`)).status).toBe(200);
    expect(await registry().feishuAppsOf(org)).toEqual(["cli_reg_old_kept"]);
  });
});
