import { env, exports } from "cloudflare:workers";
import { expect } from "vitest";
import type { Env } from "../src/env";
import { registry } from "../src/registry";

export const origin = "https://agent.test";
export const reg = () => registry(env as unknown as Env);
export const request = (path: string, body?: object, cookie = "", extra: Record<string, string> = {}) =>
  (exports as any).default.fetch(
    new Request(origin + "/v1/" + path, {
      method: body ? "POST" : "GET",
      headers: {
        Origin: origin,
        "Content-Type": "application/json",
        "X-AOA-Web": "1",
        Cookie: cookie,
        ...extra,
      },
      body: body && JSON.stringify(body),
    }),
  ) as Promise<Response>;

export async function member(sub: string, email: string) {
  const token = await reg().openWebSession({
    sub,
    email,
    nonce: crypto.randomUUID(),
    expires: Date.now() + 60000,
  });
  if (!token || !("token" in token)) throw new Error("expected an invited test identity");
  return "__Host-aoa-session=" + token.token;
}
export async function invite(tenant: string, email: string) {
  await reg().createTenant(tenant, tenant);
  const r = await request(`admin/tenants/${tenant}/web-owner-invitation`, { email }, "", {
    Authorization: "Bearer test-admin",
  });
  expect(r.status).toBe(201);
  return new URLSearchParams(
    new URL(((await r.json()) as { invitation: string }).invitation).hash.slice(1),
  ).get("invite")!;
}
