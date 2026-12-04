import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";

import { appJwt, githubTokenFor, lendsTo, pemToPkcs8 } from "../src/connectors/github-app";

const pem = (label: string, der: Uint8Array) => `-----BEGIN ${label}-----\n${btoa(String.fromCharCode(...der)).replace(/(.{64})/g, "$1\n")}\n-----END ${label}-----\n`;
const fromBase64url = (text: string) => Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

async function keyPair() {
  const pair = (await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  return { pair, pkcs8: new Uint8Array((await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer) };
}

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

describe("a token for one repository", () => {
  it("is asked for with what it is for: to write with, or only to read with; and none to read with is the deployment's own", async () => {
    const registry = (env as any).REGISTRY.getByName("global");
    await registry.createTenant("tok", "tok");
    await registry.linkGithubInstallation("4242", "tok");
    const { pkcs8 } = await keyPair();
    const asked: Record<string, unknown>[] = [];
    /** What GitHub says of the repository with the token. */
    let described: Record<string, unknown> = { private: false, visibility: "public" };
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input as RequestInfo, init);
      expect(request.url).toBe("https://api.github.com/app/installations/4242/access_tokens");
      asked.push((await request.json()) as Record<string, unknown>);
      return Response.json({ token: `t${asked.length}`, expires_at: new Date(Date.now() + 3_600_000).toISOString(), repositories: [{ full_name: "acme/demo", ...described }] }, { status: 201 });
    });
    const withApp = { ...(env as any), GITHUB_APP_ID: "1", GITHUB_APP_PRIVATE_KEY: pem("PRIVATE KEY", pkcs8) };
    expect((await githubTokenFor(withApp, "tok", "acme/demo"))?.token).toBe("t1");
    expect((await githubTokenFor(withApp, "tok", "acme/demo", "read"))?.token).toBe("t2");
    // And one that is allowed nothing: for what anyone may read.
    expect((await githubTokenFor(withApp, "tok", "acme/demo", "public"))?.token).toBe("t3");
    expect((await githubTokenFor(withApp, "tok", "acme/demo", "ci"))?.token).toBe("t4");
    expect((await githubTokenFor(withApp, "tok", "acme/demo", "actions"))?.token).toBe("t5");
    expect((await githubTokenFor(withApp, "tok", "acme/demo", "ci-repair-read"))?.token).toBe("t6");
    expect((await githubTokenFor(withApp, "tok", "acme/demo", "ci-push"))?.token).toBe("t7");
    expect(asked).toEqual([
      { repositories: ["demo"], permissions: { contents: "write", pull_requests: "write", issues: "write" } },
      { repositories: ["demo"], permissions: { contents: "read", pull_requests: "read", issues: "read" } },
      { repositories: ["demo"], permissions: { metadata: "read" } },
      { repositories: ["demo"], permissions: { pull_requests: "read", checks: "read" } },
      { repositories: ["demo"], permissions: { actions: "read" } },
      { repositories: ["demo"], permissions: { contents: "read", pull_requests: "read" } },
      { repositories: ["demo"], permissions: { contents: "write" } },
    ]);
    // One for what anyone may read is not given for a repository that is not public, or not said to be: the others are, whatever it is.
    for (const not of [{ private: true, visibility: "private" }, { private: false, visibility: "internal" }, {}, { private: "false" }]) {
      described = not;
      expect(await githubTokenFor(withApp, "tok", "acme/demo", "public"), JSON.stringify(not)).toBeUndefined();
    }
    described = { private: true, visibility: "private" };
    expect((await githubTokenFor(withApp, "tok", "acme/demo", "read"))?.token).toBeDefined();
    described = { private: false };
    expect((await githubTokenFor(withApp, "tok", "acme/demo", "public"))?.token).toBeDefined();
    const before = asked.length;
    // With no App there is the deployment's token to write with (local development), and nothing that only reads.
    const without = { ...(env as any), GITHUB_APP_ID: "", GITHUB_APP_PRIVATE_KEY: "" };
    expect((await githubTokenFor(without, "tok", "acme/demo"))?.token).toBe("test-github-token");
    expect(await githubTokenFor(without, "tok", "acme/demo", "read")).toBeUndefined();
    expect(await githubTokenFor(without, "tok", "acme/demo", "public")).toBeUndefined();
    expect(await githubTokenFor(without, "tok", "acme/demo", "ci")).toBeUndefined();
    expect(await githubTokenFor(without, "tok", "acme/demo", "ci-repair-read")).toBeUndefined();
    expect(await githubTokenFor(without, "tok", "acme/demo", "ci-push")).toBeUndefined();
    expect(asked).toHaveLength(before);
    vi.unstubAllGlobals();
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
