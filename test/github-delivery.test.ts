import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { flushCiPrNotice } from "../src/brain/ci-notices";
import { BrainStore } from "../src/brain/store";
import { deliverGithub, fingerprint } from "../src/connectors/github";
import type { Env } from "../src/env";

const repo = "acme/demo";
const head = "1".repeat(40);
const base = "https://api.github.com/repos/" + repo;
const bot = "agent[bot]";
let pem: string;
beforeAll(async () => {
  const pair = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
  const bytes = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
  pem = "-----BEGIN PRIVATE KEY-----\n" + btoa(String.fromCharCode(...bytes)) + "\n-----END PRIVATE KEY-----";
});
afterEach(() => vi.unstubAllGlobals());

function fixture(tenant: string, api: (path: string, init?: RequestInit) => Response, credential: () => boolean | "redirect" = () => true) {
  const settings = {
    ...env, GITHUB_APP_ID: "123", GITHUB_APP_PRIVATE_KEY: pem, GITHUB_BOT_HANDLE: "agent",
    GITHUB_CI_FOLLOWUP: JSON.stringify([{ tenant, repo, id: 55, epoch: "one", mode: "on" }]),
    REGISTRY: { getByName: () => ({ githubInstallations: async () => ["17"] }) },
  } as unknown as Env;
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname === "/app/installations/17/access_tokens") {
      // The App's key is never sent on to wherever a redirect points.
      expect(init?.redirect).toBe("manual");
      const given = credential();
      if (given === "redirect") return new Response(null, { status: 302, headers: { location: "https://api.github.com/elsewhere" } });
      return given
      ? Response.json({ token: "fixture", expires_at: new Date(Date.now() + 3600_000).toISOString(), repositories: [{ id: 55, full_name: repo }] }, { status: 201 })
      : Response.json({}, { status: 404 });
    }
    if (url.origin !== "https://api.github.com" || !url.pathname.startsWith("/repos/" + repo + "/")) throw new Error("unexpected fixture route");
    return api(url.pathname.slice(("/repos/" + repo).length), init);
  });
  return settings;
}

describe("GitHub channel and CI notice claims", () => {
  it.each(["ordinary", "inline", "revoked credential", "lost writer", "thread removed", "receipt"])("checks the reply after looking for its marker: %s", async mode => {
    const inline = mode === "inline" || mode === "thread removed";
    const updated = "2026-01-01T00:00:00Z";
    let listed = false, claims = 0;
    const writes: string[] = [];
    const marker = "<!-- always-on-agent:reply -->";
    const settings = fixture("reply", (path, init) => {
      if (init?.method === "POST") { writes.push(path); return Response.json({ id: 101 }, { status: 201 }); }
      if (path.endsWith("/7/comments")) {
        listed = true;
        return Response.json(mode === "receipt" ? [{ id: 100, body: "done\n\n" + marker, user: { login: bot } }] : []);
      }
      if (path.endsWith("/comments/41")) return Response.json({
        id: 41, user: { id: 9, login: "writer" }, body: "ask", updated_at: updated,
        issue_url: base + "/issues/7", pull_request_url: base + "/pulls/7", pull_request_review_id: 8,
      });
      if (path === "/pulls/7/reviews/8") return Response.json({ id: 8, state: mode === "thread removed" ? "PENDING" : "COMMENTED" });
      if (path === "/collaborators/writer/permission") return Response.json({ user: { id: 9 }, permission: mode === "lost writer" ? "read" : "write" });
      throw new Error(path);
    }, () => !(mode === "revoked credential" && listed));
    const sending = deliverGithub(settings, { kind: "repo", id: repo, tenant: "reply" }, { connector: "github", address: {
      repo, number: "7", repo_id: "55", installation: "17", subject: "github:" + (inline ? "inline" : "comment") + ":41",
      ...(inline ? { thread: "41" } : {}), revision: String(Date.parse(updated)), holder: fingerprint("ask"), account: "9",
    } }, { id: 1, idem: "reply", text: "done", claimGithubDelivery: async () => { claims++; } });
    if (mode === "receipt") expect((await sending).subject).toBe("github:comment:100");
    else if (mode === "ordinary" || mode === "inline") {
      expect((await sending).subject).toBe("github:" + (inline ? "inline" : "comment") + ":101");
      expect(writes).toEqual([inline ? "/pulls/7/comments/41/replies" : "/issues/7/comments"]);
    } else await expect(sending).rejects.toThrow();
    expect(claims).toBe(writes.length);
    expect(writes).toHaveLength(["ordinary", "inline"].includes(mode) ? 1 : 0);
  });

  it.each(["send", "stop", "head moved", "round changed", "control pending", "reservation changed", "credential lost", "receipt lost", "credential redirected", "earlier comments redirected"])("settles the same CI notice version: %s", async mode => {
    const tenant = "notice-" + mode.replaceAll(" ", "-");
    await runInDurableObject(env.BRAIN.getByName(tenant + ":repo:" + repo), async (_brain, ctx) => {
      const db = new BrainStore(ctx);
      db.sql.exec("INSERT INTO ci_rounds VALUES(55,'one',7,?,'failed','[]','[]',0,0,0,1)", head);
      db.sql.exec("INSERT INTO ci_pr_notices VALUES(55,'one',7,?,1,'failed',0,0)", head);
      const now = Date.now(), nextOwner = now + 600_000;
      let listed = false, writes = 0;
      const comments: { id: number; body: string; user: { login: string } }[] = [];
      const settings = fixture(tenant, (path, init) => {
        if (path === "/issues/7/comments" && init?.method === "POST") {
          writes++;
          comments.push({ id: 99, body: JSON.parse(String(init.body)).body, user: { login: bot } });
          return new Response(null, { status: mode === "receipt lost" ? 502 : 201 });
        }
        if (path === "/issues/7/comments") {
          expect(init?.redirect).toBe("manual");
          listed = true;
          if (mode === "earlier comments redirected") return new Response(null, { status: 302, headers: { location: "https://api.github.com/elsewhere" } });
          return Response.json(comments);
        }
        if (path === "/pulls/7") {
          if (mode === "stop") db.sql.exec("INSERT INTO ci_stops VALUES(55,7,1,8)");
          if (mode === "control pending") db.sql.exec("INSERT INTO ci_control_words(key,repo_id,number,action,word,due) VALUES('control',55,7,'created','stop',1)");
          if (mode === "round changed") db.sql.exec("UPDATE ci_rounds SET version=2");
          if (mode === "reservation changed") db.sql.exec("UPDATE ci_pr_notices SET due=?", nextOwner);
          return Response.json({ number: 7, state: "open", base: { repo: { id: 55 } }, head: { repo: { id: 55 }, sha: mode === "head moved" ? "2".repeat(40) : head } });
        }
        throw new Error(path);
      }, () => mode === "credential redirected" ? "redirect" : !(mode === "credential lost" && listed));
      const flush = () => flushCiPrNotice(db, settings, Date.now());
      await Promise.all([flush(), flush()]);
      if (mode === "receipt lost") { db.sql.exec("UPDATE ci_pr_notices SET due=0"); await flush(); }
      expect(writes).toBe(mode === "send" || mode === "receipt lost" ? 1 : 0);
      const due = db.rows("SELECT due FROM ci_pr_notices")[0].due;
      if (mode === "reservation changed") expect(due).toBe(nextOwner);
      // Nothing posted, and the notice is still owed.
      else if (["credential lost", "control pending", "credential redirected", "earlier comments redirected"].includes(mode)) expect(due).toBeGreaterThan(now);
      else expect(due).toBeNull();
    });
  });
});
