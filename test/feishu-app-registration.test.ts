import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const registry = () => (env as any).REGISTRY.getByName("global");
const admin = (method: string, path: string, body?: unknown) =>
  (exports as any).default.fetch(
    new Request(`https://agent.test/v1/admin/${path}`, { method, headers: { authorization: "Bearer test-admin", "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) }),
  ) as Promise<Response>;
const app = (app_id: string) => ({ app_id, app_secret: "secret", encrypt_key: "key" });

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
});
