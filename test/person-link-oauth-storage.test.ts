import { runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import { IdentityTokenKeys, type TokenBinding } from "../src/person-links/oauth-keys";
import { IdentityOAuthState } from "../src/person-links/oauth-state";
import { challengeOf } from "../src/oauth-crypto";
import { digest } from "../src/web/accounts";
import { browser } from "./person-link-fixture";
import { reg } from "./web-session";

it("binds encrypted tokens to the workspace, generation, purpose and key version across rotation", async () => {
  const secret = () => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
  const keys = { a: secret(), b: secret() };
  const ring = (active: string, values = keys) =>
    IdentityTokenKeys.load({ PERSON_LINK_TOKEN_KEYS: JSON.stringify({ active, keys: values }) });
  const old = await ring("a"),
    fresh = await ring("b");
  const binding: TokenBinding = {
    tenant: "workspace",
    web: "member-a",
    generation: 1,
    purpose: "refresh",
  };
  const sealed = await old.encrypt("credential", binding);
  expect(sealed.value).not.toContain("credential");
  expect(await fresh.decrypt(sealed, binding)).toBe("credential");
  const rotated = await fresh.encrypt("next", binding);
  expect(rotated.kid).toBe("b");
  for (const other of [
    { ...binding, web: "member-b" },
    { ...binding, tenant: "two" },
    { ...binding, generation: 2 },
    { ...binding, purpose: "access" as const },
  ])
    await expect(fresh.decrypt(sealed, other)).rejects.toThrow(
      "identity credential key unavailable",
    );
  await expect(fresh.decrypt({ ...sealed, kid: "b" }, binding)).rejects.toThrow();
  await expect(ring("missing")).rejects.toThrow();
  await expect(IdentityTokenKeys.load({})).rejects.toThrow();
});

it("consumes state once for the original member and session and supersedes old browser attempts", async () => {
  const tenant = "identity-pilot",
    app = "cli_state_fixture";
  const me = await browser(tenant);
  await reg().setFeishuApp(tenant, {
    app_id: app,
    app_secret: "fixture",
    transport: "long_connection",
  });
  const session = await digest(me.cookie.split("=")[1]);
  await runInDurableObject(reg(), async (_registry, ctx) => {
    const store = new IdentityOAuthState(ctx.storage, { PERSON_IDENTITY_LINKING: tenant });
    const installation = { app, org: "fixture-org" };
    expect(await store.start("disabled", session, installation)).toBeNull();
    expect(await store.start(tenant, "unknown", installation)).toBeNull();
    const first = (await store.start(tenant, session, installation))!;
    const next = (await store.start(tenant, session, installation))!;
    expect(
      JSON.stringify(ctx.storage.sql.exec("SELECT * FROM person_oauth_attempts").toArray()),
    ).not.toContain(next.state);
    expect(await store.claim(first.state, session)).toEqual({ ok: false, reason: "expired" });
    expect(await store.claim(next.state, "other")).toEqual({ ok: false, reason: "session" });
    const results = await Promise.all([
      store.claim(next.state, session),
      store.claim(next.state, session),
    ]);
    const won = results.find((r) => r.ok);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    if (!won?.ok) throw Error("missing claim");
    expect(await challengeOf(won.attempt.verifier)).toBe(next.challenge);
    expect(won.attempt.org).toBe(installation.org);
    const late = (await store.start(tenant, session, installation))!;
    ctx.storage.sql.exec("UPDATE person_oauth_attempts SET expires=0");
    expect(await store.claim(late.state, session)).toEqual({ ok: false, reason: "expired" });
    const revoked = (await store.start(tenant, session, installation))!;
    ctx.storage.sql.exec("DELETE FROM web_sessions WHERE hash=?", session);
    expect(await store.claim(revoked.state, session)).toEqual({ ok: false, reason: "session" });
  });
});
