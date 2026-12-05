import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import { appJwt, lendsTo, pemToPkcs8 } from "../src/connectors/github-app";
import { pem, keyPair, fromBase64url } from "./github-app-keys";

describe("GitHub App identity", () => {
  it("signs a short-lived JWT that verifies against the App's public key", async () => {
    const { pair, pkcs8 } = await keyPair();
    const now = 1_800_000_000_000;
    const jwt = await appJwt("12345", pem("PRIVATE KEY", pkcs8), now);
    const [header, payload, signature] = jwt.split(".");
    expect(JSON.parse(new TextDecoder().decode(fromBase64url(header)))).toEqual({ alg: "RS256", typ: "JWT" });
    const claims = JSON.parse(new TextDecoder().decode(fromBase64url(payload)));
    expect(claims.iss).toBe("12345");
    expect(claims.iat).toBe(now / 1_000 - 60);
    // GitHub rejects a JWT valid for more than ten minutes.
    expect(claims.exp - claims.iat).toBeLessThanOrEqual(600);
    expect(await crypto.subtle.verify("RSASSA-PKCS1-v1_5", pair.publicKey, fromBase64url(signature), new TextEncoder().encode(`${header}.${payload}`))).toBe(true);
  });

  it("accepts the PKCS#1 key file that GitHub hands out", async () => {
    const { pair, pkcs8 } = await keyPair();
    // A PKCS#8 RSA key is a fixed 26-byte header followed by the PKCS#1 key (for a 2048-bit key).
    const pkcs1 = pkcs8.slice(26);
    expect([...pemToPkcs8(pem("RSA PRIVATE KEY", pkcs1))]).toEqual([...pkcs8]);
    const jwt = await appJwt("1", pem("RSA PRIVATE KEY", pkcs1));
    const [header, payload, signature] = jwt.split(".");
    expect(await crypto.subtle.verify("RSASSA-PKCS1-v1_5", pair.publicKey, fromBase64url(signature), new TextEncoder().encode(`${header}.${payload}`))).toBe(true);
  });
});

describe("whether a task is lent a credential of the tenant's", () => {
  const registry = () => (env as any).REGISTRY.getByName("global");

  it("is decided by where the task was started and for which repository; who asked for it changes nothing yet", async () => {
    await registry().createTenant("lends", "lends");
    for (const by of [undefined, "ou_ann"]) {
      const lends = (scope: string, repo: string, to: "write" | "read" | "public" = "write") => lendsTo(env as any, { scope, ...(by ? { by } : {}) }, repo, to);
      // The repository's own conversation, for that repository.
      expect(await lends("lends:repo:acme/demo", "acme/demo")).toBe(true);
      expect(await lends("lends:repo:Acme/Demo", "acme/demo", "read")).toBe(true);
      expect(await lends("lends:repo:acme/demo", "acme/other")).toBe(false);
      // However the repository's name is written; and none for no name at all.
      expect(await lends("lends:repo:acme/demo", "Acme/Demo")).toBe(true);
      expect(await lends("lends:repo:acme/demo", "")).toBe(false);
      expect(await lends("lends:user:ou_ann", "", "public")).toBe(false);
      // A person's own conversation: none, whoever they are.
      expect(await lends("lends:user:ou_ann", "acme/demo")).toBe(false);
      // One that is allowed nothing: any task of the tenant's.
      expect(await lends("lends:user:ou_ann", "acme/demo", "public")).toBe(true);
      // A chat: only once an operator has linked it to that very repository.
      await registry().linkChatRepo("lends", "oc_room", null);
      expect(await lends("lends:chat:oc_room", "acme/demo")).toBe(false);
      await registry().linkChatRepo("lends", "oc_room", "Acme/Demo");
      expect(await lends("lends:chat:oc_room", "acme/demo")).toBe(true);
      expect(await lends("lends:chat:oc_room", "acme/other")).toBe(false);
      expect(await lends("lends:chat:oc_elsewhere", "acme/demo")).toBe(false);
    }
  });
});
