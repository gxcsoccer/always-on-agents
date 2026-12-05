/**
 * A group chat watching a repository for new issues and pull requests (RFC #201): set by a member there, taken in from
 * GitHub's webhook, handed to each watching chat page by page, and said there by the system in fixed words, each time
 * only once it has been looked at afresh that it may still be said there. With the real Registry and Brain, and
 * stand-ins for GitHub and the chat service. (Each watch here asks for no updates: those are tested in repo-watch-updates.)
 */
import { reset, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { githubCiFollow } from "../src/connectors/github-ci-chat";
import { normalize } from "../src/connectors/feishu";
import { grantName } from "../src/connectors/github-grant";
import { call, installFakeModel, model, modelCalls, say } from "./helpers";
import { githubUnlinkChat } from "../src/connectors/github-lend";
import { judged } from "../src/connectors/github-link";
import { githubConnector } from "../src/connectors/github";
import { githubWatchRepo, openedOf, WATCH_PAGE, WATCH_SINGLES } from "../src/connectors/github-watch";
import { forgetAppSetup } from "../src/connectors/github-app";
import { scopeName } from "../src/events";
import type { ToolContext } from "../src/connectors";

const TENANT = "watch";
const APP = "cli_watch";
const ORG = "org_watch";
const INSTALLATION = "88";
const HOUR = 3_600_000;

type Repo = { id: number; full_name: string; private: boolean; owner: number; created_at: string; installation?: string };
type Item = { kind: "issue" | "pr"; id: number; number: number; title: string; login: string; draft?: boolean; created_at: string };

/** GitHub and the chat service, as far as these tests need them. */
const world = {
  repos: new Map<string, Repo>(),
  /** Issues and pull requests, by "repo_id#number". */
  items: new Map<string, Item>(),
  sent: [] as { to: string; text: string }[],
  /** Chats the bot is not in, chats with people from outside in them, and whether the chat service answers. */
  left: new Set<string>(),
  external: new Set<string>(),
  /** Chats the chat service says are another organisation's. */
  foreign: new Set<string>(),
  chatsDown: false,
  githubDown: false,
  people: new Set<string>(),
  privateTokens: new Set<string>(),
  deniedItems: new Set<string>(),
  personalReads: [] as string[],
  sourceMessages: new Map<string, Record<string, unknown>>(),
  /** GitHub holds every read off with its rate limit. */
  rateLimited: false,
  /** The chat service says, of each message, not now (429); or takes it and the answer is lost. */
  busy: false,
  loseAnswers: false,
  /** What the App's installation is sent of GitHub's events, and allowed. */
  appEvents: ["issues", "pull_request", "issue_comment"],
  installPermissions: { issues: "write", pull_requests: "write", metadata: "read", contents: "write" } as Record<string, string>,
  /** The installation is suspended, or certainly not there. */
  suspended: false,
  installationGone: false,
  /** What the App itself asks for (its registration), apart from what its installation accepted. */
  appLevel: { events: ["issues", "pull_request", "issue_comment"], permissions: { issues: "write", pull_requests: "write", metadata: "read", contents: "write" } as Record<string, string> },
  /** Cards written over, by message id, with what they say now; and whether writing one over fails. */
  patched: new Map<string, string>(),
  patchDown: false,
  /** GitHub does not answer for the App itself; or does not issue tokens of one kind just now. */
  appDown: false,
  mintDown: "" as "" | "issues" | "pulls" | "cover",
  /** Every request made of GitHub, as method and path. */
  asked: [] as string[],
  /** How often the chat service was asked about a chat. */
  chatAsks: 0,
  /** What the chat service took, by the uuid it was sent with, and when: a repeat within an hour is dropped, as Feishu does. */
  uuids: new Map<string, number>(),
};

const registry = () => (env as any).REGISTRY.getByName("global");
const brainOf = (chat: string) => (env as any).BRAIN.getByName(`${TENANT}:chat:${chat}`);
const repoBrain = (repo: string) => (env as any).BRAIN.getByName(`${TENANT}:repo:${repo}`);
const iso = (at: number) => new Date(at).toISOString().replace(/\.\d{3}Z$/, "Z");
const textsTo = (chat: string) => world.sent.filter((each) => each.to === chat).map((each) => each.text);

function covering(name: string): Repo | undefined {
  return [...world.repos.values()].find((each) => each.full_name.toLowerCase() === name.toLowerCase());
}

function installWorld() {
  world.sent.length = 0;
  world.asked.length = 0;
  world.uuids.clear();
  world.chatAsks = 0;
  world.left.clear();
  world.external.clear();
  world.foreign.clear();
  world.chatsDown = false;
  world.githubDown = false;
  world.rateLimited = false;
  world.busy = false;
  world.loseAnswers = false;
  world.appEvents = ["issues", "pull_request", "issue_comment"];
  world.installPermissions = { issues: "write", pull_requests: "write", metadata: "read", contents: "write" };
  world.suspended = false;
  world.installationGone = false;
  world.appLevel = { events: ["issues", "pull_request", "issue_comment"], permissions: { issues: "write", pull_requests: "write", metadata: "read", contents: "write" } };
  world.patched.clear();
  world.patchDown = false;
  world.appDown = false;
  world.mintDown = "";
  forgetAppSetup();
  world.items.clear();
  world.people.clear();
  world.privateTokens.clear();
  world.deniedItems.clear();
  world.personalReads.length = 0;
  world.sourceMessages.clear();
  world.repos.clear();
  const old = iso(Date.now() - 400 * 24 * HOUR);
  world.repos.set("acme/site", { id: 501, full_name: "Acme/site", private: false, owner: 7, created_at: old, installation: INSTALLATION });
  world.repos.set("acme/core", { id: 502, full_name: "acme/core", private: true, owner: 7, created_at: old, installation: INSTALLATION });
  world.repos.set("acme/vault", { id: 503, full_name: "acme/vault", private: true, owner: 7, created_at: old, installation: INSTALLATION });
  // (Reached only through the App: no test gives it a webhook of its own.)
  world.repos.set("acme/site2", { id: 506, full_name: "acme/site2", private: false, owner: 7, created_at: old, installation: INSTALLATION });
  world.repos.set("acme/board", { id: 505, full_name: "acme/board", private: false, owner: 7, created_at: old, installation: INSTALLATION });
  world.repos.set("solo/hooked", { id: 601, full_name: "solo/hooked", private: false, owner: 9, created_at: old });
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = init?.method ?? "GET";
    const bearer = String((init?.headers as Record<string, string> | undefined)?.authorization ?? "").replace(/^Bearer /, "");
    if (url.host === "open.feishu.cn") {
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (url.pathname.endsWith("/auth/v3/tenant_access_token/internal")) return Response.json({ code: 0, tenant_access_token: "t-app", expire: 7200 });
      const chat = /\/im\/v1\/chats\/([^/]+)(\/members\/is_in_chat)?$/.exec(url.pathname);
      if (chat && world.chatsDown) throw new Error("the chat service is down");
      if (chat) world.chatAsks++;
      // (As Feishu does: of a chat the bot is not in, only whether it is in it is answered; its information is refused.)
      if (chat && method === "GET" && !chat[2] && world.left.has(chat[1])) return Response.json({ code: 232025, msg: "bot is not in the chat" }, { status: 400 });
      if (chat && method === "GET") return Response.json({ code: 0, data: chat[2] ? { is_in_chat: !world.left.has(chat[1]) } : { external: world.external.has(chat[1]), tenant_key: world.foreign.has(chat[1]) ? "elsewhere" : ORG, chat_mode: "group", chat_status: "normal", name: "team" } });
      if (url.pathname.endsWith("/members")) return Response.json({ code: 0, data: { items: [...world.people].map((member_id) => ({ member_id })), has_more: false } });
      const source = world.sourceMessages.get(url.pathname.split("/").at(-1)!);
      if (method === "GET" && source) return Response.json({ code: 0, data: { items: [source] } });
      const patch = /\/im\/v1\/messages\/([^/]+)$/.exec(url.pathname);
      if (patch && method === "PATCH" && world.patchDown) return Response.json({ code: 99991400, msg: "busy" }, { status: 500 });
      if (patch && method === "PATCH") {
        world.patched.set(patch[1], String(body.content ?? ""));
        return Response.json({ code: 0, data: {} });
      }
      if (url.pathname.endsWith("/im/v1/messages")) {
        if (world.busy) return Response.json({ code: 99991400, msg: "busy" }, { status: 429 });
        const content = JSON.parse(body.content);
        const took = world.uuids.get(body.uuid);
        if (took !== undefined && Date.now() - took < HOUR) return Response.json({ code: 0, data: { message_id: `om_again` } });
        world.uuids.set(body.uuid, Date.now());
        if (world.loseAnswers) {
          world.sent.push({ to: body.receive_id, text: String(content.text ?? "") });
          throw new Error("the connection dropped before the answer came");
        }
        world.sent.push({ to: body.receive_id, text: body.msg_type === "post" ? content.zh_cn.content.flat().map((each: any) => each.text).join("") : String(content.text ?? JSON.stringify(content)) });
        return Response.json({ code: 0, data: { message_id: `om_${world.sent.length}` } });
      }
      return Response.json({ code: 0, data: {} });
    }
    if (url.host === "github.com") {
      // Asked as a stranger, with git: only what anyone may read is there.
      const repo = /^\/([^/]+\/[^/]+)\.git\/info\/refs$/.exec(url.pathname)?.[1];
      return new Response(null, { status: repo && covering(repo)?.private === false ? 200 : 404 });
    }
    if (url.host !== "api.github.com") throw new Error(`unexpected fetch to ${url.href}`);
    world.asked.push(`${method} ${url.pathname}`);
    if (world.githubDown) return Response.json({ message: "unavailable" }, { status: 503 });
    if (world.rateLimited && url.pathname.startsWith("/repositories/")) return new Response(JSON.stringify({ message: "API rate limit exceeded" }), { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 600) } });
    const asApp = bearer.split(".").length === 3;
    const minted = /^\/app\/installations\/([^/]+)\/access_tokens$/.exec(url.pathname);
    if (minted && asApp) {
      const wanted = JSON.parse(String(init?.body));
      const name = String(wanted.repositories?.[0] ?? "").toLowerCase();
      const covered = [...world.repos.values()].filter((each) => each.installation === minted[1] && each.full_name.split("/")[1].toLowerCase() === name);
      if (covered.length !== 1) return Response.json({ message: "not there" }, { status: 422 });
      if (world.mintDown === "pulls" && wanted.permissions?.pull_requests && !wanted.permissions?.issues) return Response.json({ message: "unavailable" }, { status: 503 });
      if (world.mintDown === "cover" && Object.keys(wanted.permissions ?? {}).join() === "metadata") return Response.json({ message: "unavailable" }, { status: 503 });
      // (A permission the installation was not given is refused as GitHub refuses it: 422.)
      const granted = minted[1] === INSTALLATION ? world.installPermissions : { issues: "write", pull_requests: "write", metadata: "read", contents: "write" };
      if (Object.keys(wanted.permissions ?? {}).some((each) => !granted[each])) return Response.json({ message: "permissions not granted" }, { status: 422 });
      const to = wanted.permissions?.issues && wanted.permissions?.pull_requests ? "read" : wanted.permissions?.issues ? "issues" : wanted.permissions?.pull_requests ? "pulls" : "public";
      return Response.json({ token: `ghs_${minted[1]}_${to}_${covered[0].id}`, expires_at: new Date(Date.now() + HOUR).toISOString(), repositories: covered.map((each) => ({ id: each.id, full_name: each.full_name, private: each.private, visibility: each.private ? "private" : "public" })) }, { status: 201 });
    }
    if (asApp && url.pathname === "/app" && world.appDown) return Response.json({ message: "unavailable" }, { status: 503 });
    if (asApp && url.pathname === "/app") return Response.json({ slug: "watch-app", owner: { login: "acme-ops", type: "Organization" }, events: world.appLevel.events, permissions: world.appLevel.permissions });
    if (asApp && url.pathname === `/app/installations/${INSTALLATION}`) {
      if (world.installationGone) return Response.json({ message: "Not Found" }, { status: 404 });
      return Response.json({ id: Number(INSTALLATION), events: world.appEvents, permissions: world.installPermissions, suspended_at: world.suspended ? iso(Date.now()) : null, html_url: `https://github.com/organizations/acme/settings/installations/${INSTALLATION}`, account: { login: "acme", type: "Organization" } });
    }
    const over = asApp ? /^\/repos\/([^/]+\/[^/]+)\/installation$/.exec(url.pathname) : null;
    if (over) {
      const repo = covering(over[1]);
      return repo?.installation ? Response.json({ id: Number(repo.installation), account: { id: repo.owner, login: repo.full_name.split("/")[0], type: "Organization" } }) : Response.json({ message: "Not Found" }, { status: 404 });
    }
    // What a token may read: a repository's own token reads it; anyone (no token) reads only what is public.
    const personal = /^\/repos\/([^/]+\/[^/]+)(?:\/(issues|pulls)\/(\d+))?$/.exec(url.pathname);
    if (personal && world.privateTokens.has(bearer)) {
      const repo = covering(personal[1]);
      if (!repo) return Response.json({}, { status: 404 });
      if (!personal[2]) return Response.json({ id: repo.id, full_name: repo.full_name, private: true });
      world.personalReads.push(bearer);
      const item = world.items.get(`${repo.id}#${personal[3]}`);
      if (!item || world.deniedItems.has(bearer)) return Response.json({}, { status: 404 });
      return Response.json({ id: item.id, number: item.number, title: item.title });
    }
    const byId = /^\/repositories\/(\d+)(?:\/(issues|pulls)\/(\d+))?$/.exec(url.pathname);
    const byName = /^\/repos\/([^/]+\/[^/]+)$/.exec(url.pathname);
    if (byId || byName) {
      const repo = byName ? covering(byName[1]) : [...world.repos.values()].find((each) => each.id === Number(byId![1]));
      const token = /^ghs_[^_]+_(read|public|issues|pulls)_(\d+)$/.exec(bearer);
      const admin = bearer === "ghu_admin";
      // (A private repository's own token of any kind sees that it is there; only one allowed a kind reads things of it.)
      const own = token && Number(token[2]) === repo?.id;
      const reads = !byId?.[2] ? own : own && (token![1] === "read" || token![1] === (byId![2] === "pulls" ? "pulls" : "issues"));
      const may = repo && (!repo.private || admin || reads);
      if (!repo || !may) return Response.json({ message: "Not Found" }, { status: 404 });
      if (!byId?.[2]) return Response.json({ ...(admin ? { permissions: { admin: true } } : {}), id: repo.id, full_name: repo.full_name, private: repo.private, visibility: repo.private ? "private" : "public", owner: { id: repo.owner }, created_at: repo.created_at });
      const item = world.items.get(`${repo.id}#${byId![3]}`);
      if (!item || (byId![2] === "pulls") !== (item.kind === "pr")) return Response.json({ message: "Not Found" }, { status: 404 });
      return Response.json({ id: item.id, number: item.number, title: item.title, user: { login: item.login }, created_at: item.created_at, ...(item.kind === "pr" ? { draft: item.draft === true, base: { repo: { id: repo.id } } } : {}) });
    }
    return Response.json({ message: "Not Found" }, { status: 404 });
  });
}

async function signed(event: string, payload: unknown, secret = "test-webhook-secret", delivery = crypto.randomUUID()): Promise<Response> {
  const raw = JSON.stringify(payload);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = [...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(raw)))].map((b) => b.toString(16).padStart(2, "0")).join("");
  return (exports as any).default.fetch(new Request("https://agent.test/v1/github/webhook", { method: "POST", headers: { "x-github-event": event, "x-github-delivery": delivery, "x-hub-signature-256": `sha256=${mac}`, "content-type": "application/json" }, body: raw }));
}

let numbers = 0;
/** Something new in a repository, as GitHub would say it was opened: kept in the stand-in, and the event for it. */
function opened(name: string, kind: "issue" | "pr", over: Partial<Item> = {}, at = Date.now()) {
  const repo = world.repos.get(name)!;
  const number = ++numbers;
  const item: Item = { kind, id: 900_000 + number, number, title: `Thing ${number}`, login: "alice", created_at: iso(at), ...over };
  world.items.set(`${repo.id}#${number}`, item);
  const object = { id: item.id, number, title: item.title, user: { login: item.login }, created_at: item.created_at, html_url: `https://github.com/${repo.full_name}/${kind === "pr" ? "pull" : "issues"}/${number}` };
  const payload = {
    action: "opened",
    repository: { id: repo.id, full_name: repo.full_name, private: repo.private },
    sender: { id: 1, login: item.login, type: "User" },
    ...(repo.installation ? { installation: { id: Number(repo.installation) } } : {}),
    ...(kind === "pr" ? { pull_request: { ...object, draft: item.draft === true, head: { ref: "x", sha: "abc" }, base: { ref: "main", repo: { id: repo.id } }, updated_at: item.created_at } } : { issue: object }),
  };
  return { item, event: kind === "pr" ? "pull_request" : "issues", payload };
}

/** Lets everything that was taken in be handed on and said: the registry's dispatch, then each chat's Brain. */
async function settle(...chats: string[]) {
  for (let i = 0; i < 5; i++) {
    for (let j = 0; j < 40; j++) {
      await runDurableObjectAlarm(registry());
      const left = await runInDurableObject(registry(), async (_o, state) => state.storage.sql.exec("SELECT (SELECT COUNT(*) FROM watch_intake WHERE done = 0) + (SELECT COUNT(*) FROM watch_handoffs WHERE next_at <= ?) AS n", Date.now()).one().n);
      if (left === 0) break;
    }
    for (const chat of chats) await runDurableObjectAlarm(brainOf(chat));
  }
}

function context(chat: string, words: string, over: Partial<ToolContext> = {}): ToolContext {
  return { env: env as any, scope: { tenant: TENANT, kind: "chat", id: chat }, person: "ou_amy", origin: { app_id: APP, tenant_key: ORG }, said: [{ text: words, data: { group: true } }], recent: [], callId: `call_${++numbers}`, sessionKey: `feishu:${chat}`, ...over } as ToolContext;
}

const watch = (chat: string, repo: string, kinds: ("issue" | "pr")[] | null = null) => githubWatchRepo.run(context(chat, `@bot 关注一下 ${repo} 的新 issue 和 PR`), { action: "watch", repository: repo, kinds, updates: [] }) as Promise<any>;

let key: string;
beforeAll(async () => {
  const pair = (await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const der = new Uint8Array((await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer);
  key = `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...der)).replace(/(.{64})/g, "$1\n")}\n-----END PRIVATE KEY-----\n`;
});

let chats = 0;
const newChat = () => `oc_w${++chats}`;

beforeEach(async () => {
  // A webhook fans out to every matching watch in registry storage.
  await reset();
  installWorld();
  Object.assign(env as any, { GITHUB_APP_ID: "4242", GITHUB_APP_PRIVATE_KEY: key });
  await registry().createTenant(TENANT, TENANT);
  await registry().setFeishuApp(TENANT, { app_id: APP, app_secret: "s", bot_open_id: "ou_bot", transport: "long_connection" });
  await registry().linkGithubInstallation(INSTALLATION, TENANT);
});
afterEach(() => {
  delete (env as any).GITHUB_APP_ID;
  delete (env as any).GITHUB_APP_PRIVATE_KEY;
  vi.unstubAllGlobals();
});

describe("CI setup notices", () => {
  it("leaves lookup, polling and requester handoff dormant when guidance is disabled", async () => {
    const target = {tenant:TENANT,installation:INSTALLATION,repo:"acme/site",id:501};
    const caller = {scope:scopeName({tenant:TENANT,kind:"user",id:"ou_private"}),app:APP,org:ORG,person:"ou_private"};
    const reads = world.asked.length;
    await registry().firstGithubUse(target);
    await registry().scheduleGithubSetup();
    expect(await registry().githubSetupSeen(target)).toBe(false);
    expect(await registry().githubSetupVersion(TENANT,INSTALLATION)).toBeUndefined();
    expect(await registry().githubSetupFor(target,["review"],caller)).toEqual({});
    expect(world.asked.length).toBe(reads);
    expect(textsTo(caller.person)).toEqual([]);
  });

  it.each(["activate","cancel","member left","replace"])("retains the original CI subscription through a capability change: %s",async variant=>{
    const repo="acme/ci-guidance", id=659, chat=newChat();
    world.repos.set(repo, { ...world.repos.get("acme/site")!, id, full_name: repo });
    const ctx=context(chat,"请在这里通知 CI 进展");
    Object.assign(env,{GITHUB_CAPABILITY_GUIDANCE:"1",GITHUB_CI_FOLLOWUP:JSON.stringify([{tenant:TENANT,repo,id,epoch:"ci-guidance",mode:"on"}])});
    try {
      world.people.add(ctx.person!);
      world.appEvents=["check_run"];
      world.installPermissions.checks="read";
      world.appLevel.events=["check_run","workflow_run","status"];
      Object.assign(world.appLevel.permissions,{checks:"read",actions:"read",statuses:"read"});
      const set=(action:string)=>githubCiFollow.run(ctx,{action,repository:repo,number:null}) as Promise<{ok?:boolean;note?:string}>;
      const receipt=await set("subscribe");
      expect(receipt).toMatchObject({ok:true});
      expect(receipt.note).toContain("已可用：check_run");
      expect(receipt.note).toContain("workflow_run");
      expect(receipt.note).not.toMatch(/App|管理|所有者|安装|https?:|cli_|ou_/i);
      if (variant==="cancel" || variant==="replace") await set("unsubscribe");
      if (variant==="member left") world.people.delete(ctx.person!);
      world.appEvents.push("workflow_run","status");
      Object.assign(world.installPermissions,{actions:"read",statuses:"read"});
      if (variant==="replace") await set("subscribe");
      for(let i=0;i<2;i++) await runInDurableObject(registry(),async(o,state)=>{
        state.storage.sql.exec("UPDATE capability_installations SET next_at=0");
        await o.alarm();
      });
      const notices=textsTo(chat).filter(m=>m.includes("CI 跟进已开始接收"));
      expect(notices).toHaveLength(variant==="activate"?1:0);
      if (variant==="activate") {
        expect(notices[0]).toContain("workflow_run");
        expect(notices[0]).toContain("status");
        expect(notices[0]).not.toMatch(/check_suite|settings|installation/);
      }
    } finally {
      await runInDurableObject(registry(), (_, state) => state.storage.sql.exec("DELETE FROM ci_destinations WHERE tenant=? AND repo_id=?", TENANT, id).toArray());
      delete (env as any).GITHUB_CAPABILITY_GUIDANCE;
      delete (env as any).GITHUB_CI_FOLLOWUP;
    }
  });
});

describe("private CI handovers", () => {
  it("confirms once in the original browser, checks fresh access on every visit, and revokes even pending confirmations", async () => {
    const repo = "acme/core",
      id = 502,
      number = 18,
      person = "ou_private",
      head = "c".repeat(40);
    (env as any).GITHUB_CI_FOLLOWUP = JSON.stringify([{ tenant: TENANT, repo, id, epoch: "private", mode: "off" }]);
    (env as any).GITHUB_CI_REPAIR = JSON.stringify([{ tenant: TENANT, repo, id, epoch: "private", stage: "prepare" }]);
    const http = (url: string, init?: RequestInit) =>
      (exports as any).default.fetch(new Request(url, { redirect: "manual", ...init })) as Promise<Response>;
    const ctx = context(person, "跟进 " + repo + " #18 的 CI", { scope: { kind: "user", tenant: TENANT, id: person }, person });
    const cmd = (action: string) =>
      githubCiFollow.run(ctx, { action, repository: repo, number }) as Promise<{ url?: string; ok?: boolean }>;
    let visible = true;
    const use = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.href === "https://github.com/login/oauth/access_token") {
        expect((init?.body as URLSearchParams).get("code_verifier")).toBeTruthy();
        return Response.json({ access_token: "test-browser-proof" });
      }
      if (new Headers(init?.headers).get("authorization") === "Bearer test-browser-proof") {
        if (!visible) return Response.json({}, { status: 404 });
        if (url.pathname === "/repos/" + repo) return Response.json({ id });
        if (url.pathname.endsWith("/pulls/" + number))
          return Response.json({
            number,
            state: "open",
            draft: true,
            user: { type: "User" },
            head: { sha: head, ref: "work", repo: { id } },
            base: { repo: { id } },
          });
      }
      return use(input, init);
    });
    async function open(url: string) {
      const login = await http(url + "/login", { method: "POST" });
      expect(login.status, await login.clone().text()).toBe(303);
      const redirect = new URL(login.headers.get("location")!);
      expect(redirect.searchParams.get("code_challenge_method")).toBe("S256");
      const cookie = login.headers.get("set-cookie")!.split(";")[0];
      const back = "https://agent.test/v1/github/oauth/callback?code=fixture&state=" + redirect.searchParams.get("state");
      expect((await http(back)).status).toBe(403);
      const response = await http(back, { headers: { cookie } });
      return { cookie, status: response.status, html: await response.text() };
    }
    const confirm = (opened: { cookie: string; html: string }, cookie = opened.cookie) =>
      http("https://agent.test/v1/github/ci/confirm", {
        method: "POST",
        headers: { cookie },
        body: new URLSearchParams({
          visit: /name="visit" value="([^"]+)"/.exec(opened.html)![1],
          confirm: /name="confirm" value="([^"]+)"/.exec(opened.html)![1],
        }),
      });
    try {
      const ticket = (await cmd("follow")).url!;
      expect(ticket).toMatch(/\/v1\/github\/ci\//);
      const repair = (env as any).GITHUB_CI_REPAIR;
      delete (env as any).GITHUB_CI_REPAIR;
      expect((await http(ticket)).status).toBe(403);
      expect((await http(ticket + "/login", { method: "POST" })).status).toBe(403);
      (env as any).GITHUB_CI_REPAIR = repair;
      const landingResponse = await http(ticket);
      expect(landingResponse.status, await landingResponse.clone().text()).toBe(200);
      const landing = await landingResponse.text();
      expect(landing).not.toContain(repo);
      const first = await open(ticket);
      expect(first.status).toBe(200);
      expect(first.html).toContain("确认交办");
      expect((await confirm(first, "unrelated=browser")).status).toBe(403);
      visible = false;
      expect((await confirm(first)).status).toBe(403);
      expect(await registry().ciDestinations(TENANT, id, number)).toEqual([]);
      visible = true;
      const second = await open(ticket);
      expect((await confirm(second)).status).toBe(200);
      expect((await confirm(second)).status).toBe(403);
      expect(await registry().ciDestinations(TENANT, id, number)).toHaveLength(1);
      visible = false;
      const revoked = await open(ticket);
      expect(revoked.status).toBe(403);
      expect(revoked.html).not.toContain(repo);
      visible = true;
      expect((await open(ticket)).html).toContain(repo);
      const pending = await open((await cmd("follow")).url!);
      await cmd("unfollow");
      expect((await confirm(pending)).status).toBe(403);
      expect((await http(ticket)).status).toBe(403);
      expect(await registry().ciDestinations(TENANT, id, number)).toEqual([]);
    } finally {
      delete (env as any).GITHUB_CI_FOLLOWUP;
      delete (env as any).GITHUB_CI_REPAIR;
    }
  });
});

describe("CI round cards", () => {
  it("binds a public draft handover to the requester and original DM, and withholds a private repository without browser proof",async()=>{
    const person="ou_handover",number=12;
    const cmd=(who:string,repo:string,action:string)=>githubCiFollow.run(context(who,action+" CI "+repo+" #12",{person:who,scope:{tenant:TENANT,kind:"user",id:who}}),{action,repository:repo,number});
    (env as any).GITHUB_CI_FOLLOWUP=JSON.stringify([["acme/site",501],["acme/core",502]].map(([repo,id])=>({tenant:TENANT,repo,id,epoch:"demo",mode:"off"})));
    const otherwise=globalThis.fetch;
    vi.stubGlobal("fetch",async(input:RequestInfo|URL,init?:RequestInit)=>{
      const u=new URL(input instanceof Request ? input.url:String(input));
      if(u.hostname==="api.github.com" && u.pathname==="/repos/acme/site/pulls/12")return Response.json({number,state:"open",draft:true,
        head:{sha:"a".repeat(40),ref:"topic",repo:{id:501}},base:{repo:{id:501}},user:{type:"User"}});
      return otherwise(input,init);
    });
    try {
      expect(await cmd(person,"acme/site","follow")).toMatchObject({ok:true});
      expect(await registry().ciDestinations(TENANT,501,number)).toMatchObject([{number,dest:{scope:TENANT+":user:"+person,person}}]);
      expect(await cmd("ou_other","acme/site","unfollow")).toMatchObject({ok:true});
      expect(await registry().ciDestinations(TENANT,501,number)).toHaveLength(1);
      expect(await cmd(person,"acme/core","follow")).toHaveProperty("error");
      expect(await registry().ciDestinations(TENANT,502,number)).toEqual([]);
      expect(await cmd(person,"acme/site","unfollow")).toMatchObject({ok:true});
      expect(await registry().ciDestinations(TENANT,501,number)).toEqual([]);
    } finally {delete (env as any).GITHUB_CI_FOLLOWUP;}
  });
  it("subscribes only to notices, updates one card after recovery, and withholds the next update after the audience changes", async () => {
    const repo = "acme/site",
      id = 501,
      chat = newChat(),
      head = "a".repeat(40),
      brain = repoBrain(repo);
    const config = JSON.stringify([{ tenant: TENANT, repo, id, epoch: "card", mode: "off" }]);
    (env as any).GITHUB_CI_FOLLOWUP = config;
    await registry().setWatchHours(TENANT, { zone: "UTC", from: 0, to: 24, days: [1, 2, 3, 4, 5, 6, 7] });
    let state = "failure",
      currentId = 75;
    const pulling = {
      number: 12,
      state: "open",
      head: { sha: head, ref: "fix", repo: { id } },
      base: { repo: { id } },
      draft: false,
      user: { type: "User" },
    };
    const use = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const p = url.pathname;
      if (url.hostname === "api.github.com") {
        if (p === "/repos/" + repo + "/pulls") return Response.json([pulling]);
        if (p === "/repos/" + repo + "/pulls/12") return Response.json(pulling);
        if (p.endsWith("/statuses")) return Response.json([{ id: currentId, context: "vendor", state }]);
        if (p.endsWith("/check-runs")) return Response.json({ total_count: 0, check_runs: [] });
        if (p.endsWith("/actions/runs")) return Response.json({ total_count: 0, workflow_runs: [] });
        if (p === "/repos/" + repo) {
          const r = await use(input, init);
          const body = (await r.json()) as object;
          return Response.json({ ...body, default_branch: "main" }, { status: r.status });
        }
      }
      return use(input, init);
    });
    const sql = (query: string) => runInDurableObject(brain, (_i: unknown, s: DurableObjectState) => s.storage.sql.exec(query).toArray());
    try {
      expect(
        await githubCiFollow.run(context(chat, "关注 " + repo + " 的 CI 通知"), { action: "subscribe", repository: repo, number: null }),
      ).toMatchObject({ ok: true });
      const send = (id: number) => {
        currentId = id;
        return signed("status", {
          repository: { id: 501, full_name: repo },
          installation: { id: Number(INSTALLATION) },
          sha: head,
          context: "vendor",
          state,
          id,
        });
      };
      await send(75);
      await runDurableObjectAlarm(brain);
      await runDurableObjectAlarm(brain);
      expect(textsTo(chat)).toHaveLength(1);
      expect(textsTo(chat)[0]).toContain("检查失败");
      expect(await sql("SELECT 1 FROM inbox WHERE kind='github.ci_failed'")).toHaveLength(0);
      state = "success";
      await send(76);
      await runDurableObjectAlarm(brain);
      await sql("UPDATE ci_rounds SET quiet_since=0");
      await sql("UPDATE ci_reads SET due=0");
      await runDurableObjectAlarm(brain);
      await runDurableObjectAlarm(brain);
      expect(textsTo(chat)).toHaveLength(1);
      expect([...world.patched.values()].join("")).toContain("已核实");
      world.external.add(chat);
      const last = [...world.patched.values()];
      state = "failure";
      await send(77);
      await runDurableObjectAlarm(brain);
      await runDurableObjectAlarm(brain);
      expect((await sql("SELECT state FROM ci_rounds"))[0]).toMatchObject({ state: "failed" });
      expect([...world.patched.values()]).toEqual(last);
    } finally {
      delete (env as any).GITHUB_CI_FOLLOWUP;
    }
  });
});

describe("private watches authorised by their setter", () => {
  const repo = "acme/vault";
  const audience = "此仓库的更新摘要将对本群所有成员可见";
  let personNumber = 0;
  function person() {
    const account = ++personNumber + 60000;
    const id = "ou_setter_" + account;
    return { account, id, token: "fixture-" + account };
  }

  async function authorise(who: ReturnType<typeof person>) {
    const identity = { tenant: TENANT, chat_app_id: APP, tenant_key: ORG, open_id: who.id };
    const grant = (env as any).GITHUB_GRANTS.getByName(await grantName(identity));
    const generation = (await grant.standing()).generation;
    const invite = await grant.invite(identity, "https://example.test/oauth", generation, { brain: "test", call: "test", text: "test", where: "private" });
    await grant.redeem(invite.nonce);
    const confirm = await grant.hold(invite.nonce, generation, { access_token: who.token }, { id: who.account, login: "fixture" + who.account });
    expect(await grant.install(invite.nonce, confirm)).toBe("done");
    world.people.add(who.id);
    world.privateTokens.add(who.token);
    return grant;
  }

  it("capability guidance sends installation approval only to an actively verified owner and handles contact replacement", async () => {
    (env as any).GITHUB_CAPABILITY_GUIDANCE = "1";
    try {
      const former = person(), next = person(), ordinary = person();
      for (const member of [former,next,ordinary]) await authorise(member);
      const original = globalThis.fetch;
      let administrator: typeof former | undefined = former;
      vi.stubGlobal("fetch", async (input:RequestInfo|URL,init?:RequestInit) => {
        const u = new URL(input instanceof Request ? input.url : String(input));
        if (u.pathname === "/app/installations/"+INSTALLATION) return Response.json({
          events:["issues","pull_request","issue_comment","pull_request_review_comment"], permissions:{issues:"write",pull_requests:"read"},
          account:{id:7,type:"Organization",login:"acme"},html_url:"https://github.com/organizations/acme/settings/installations/88"
        });
        if (u.pathname === "/user/memberships/orgs/acme") {
          const who = [former,next,ordinary].find(p=>new Headers(init?.headers).get("authorization") === "Bearer "+p.token);
          return Response.json({organization:{id:7},user:{id:who?.account},state:"active",role:who && who === administrator ? "admin" : "member"});
        }
        return original(input,init);
      });
      world.appLevel.events = ["issues","pull_request","issue_comment","pull_request_review_comment"];
      const target = {tenant:TENANT,installation:INSTALLATION,repo:"acme/board",id:505};
      await registry().scheduleGithubSetup();
      const run = async () => runInDurableObject(registry(),async(o,state)=>{
        state.storage.sql.exec("UPDATE capability_installations SET next_at=0");
        await o.alarm();
      });
      expect((await registry().githubSetupFor(target,["review"])).review.state).toBe("installation_owner");
      await run(); await run();
      expect(textsTo(former.id)).toHaveLength(1);
      expect(textsTo(former.id)[0]).toContain("Pull requests → Read and write");
      expect(textsTo(ordinary.id)).toEqual([]);
      administrator = next;
      // A cached negative expires; the former owner's positive still requires a live check before another card.
      await runInDurableObject(registry(), (_, state) => {
        state.storage.sql.exec("UPDATE capability_owner_checks SET checked=0");
      });
      await run();
      expect(textsTo(next.id)).toHaveLength(1);
      expect(textsTo(former.id)).toHaveLength(1);
      expect(textsTo(ordinary.id)).toEqual([]);
      // Losing the last verified owner gives only the requester a neutral, link-free private handoff.
      administrator = undefined;
      const chat = newChat();
      const requester = {scope:scopeName({tenant:TENANT,kind:"chat",id:chat}), app:APP, org:ORG, person:ordinary.id};
      await registry().githubSetupFor(target,["review"],requester);
      await run();
      await registry().githubSetupFor(target,["review"],requester);
      await run();
      expect(textsTo(ordinary.id)).toHaveLength(1);
      expect(textsTo(ordinary.id)[0]).toContain("请将这条说明转给");
      expect(textsTo(ordinary.id)[0]).not.toMatch(/https?:|acme|Pull requests|Read and write/);
      expect(textsTo(chat)).toEqual([]);
      expect(textsTo(next.id)).toHaveLength(1);
      const departed = person();
      await registry().githubSetupFor(target,["review"],{...requester,person:departed.id});
      await run();
      expect(textsTo(departed.id)).toEqual([]);

    } finally { delete (env as any).GITHUB_CAPABILITY_GUIDANCE; }
  });

  const rows = (chat: string, sql: string, ...args: (number|string)[]): Promise<any[]> =>
    runInDurableObject(brainOf(chat), async (_obj, state) => state.storage.sql.exec(sql,...args).toArray());

  async function request(chat: string, setter: string, action = "watch", kinds = ["pr"], updates: string[] = []) {
    const chatFetch = globalThis.fetch;
    installFakeModel();
    const modelFetch = globalThis.fetch;
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => String(input).startsWith("https://model.test/") ? modelFetch(input,init) : chatFetch(input,init));
    const message_id = 'om_setter_' + ++numbers;
    const create_time = String(Date.now());
    const text = `@_user_1 ${action} ${repo}`;
    const mentions = [{ key: "@_user_1", id: { open_id: "ou_bot" }, name: "Bot", mentioned_type: "bot" }];
    world.sourceMessages.set(message_id, { message_id, create_time, update_time: create_time, updated: false, msg_type: "text", body: { content: JSON.stringify({ text }) } });
    const normalized = normalize(await registry().feishuApp(APP), {
      schema: "2.0", header: { event_type: "im.message.receive_v1", tenant_key: ORG, app_id: APP },
      event: { sender: { sender_type: "user", tenant_key: ORG, sender_id: { open_id: setter } }, message: {
        message_id, create_time, chat_id: chat, chat_type: "group", message_type: "text", content: JSON.stringify({ text }), mentions,
      } },
    })!;
    model.replies([call("github_watch_repo", { action, repository: repo, kinds, updates })],[say("")]);
    await brainOf(chat).ingest(normalized.event);
    for (let i = 0; i < 5; i++) await runDurableObjectAlarm(brainOf(chat));
    return message_id;
  }

  function newest() {
    const delivery = opened(repo, "pr");
    delivery.payload.pull_request!.created_at = new Date(Date.now()).toISOString();
    return delivery;
  }

  async function queue(chat: string) {
    const delivery = newest();
    await signed(delivery.event, delivery.payload);
    await runDurableObjectAlarm(registry());
    const waiting = await rows(chat,"SELECT text FROM outbox WHERE idem LIKE 'watch:%' AND status = 'pending'");
    expect(waiting).toEqual([{ text: "…" }]);
    return delivery;
  }

  it.each(["ready","departed","cancelled"])("guided setter enables a newly requested category only on its disclosure receipt: %s",async variant=>{
    (env as any).GITHUB_CAPABILITY_GUIDANCE="1";
    try {
      const chat=newChat(), setter=person();
      await authorise(setter);
      world.appEvents=["pull_request"];
      world.appLevel.events=["pull_request"];
      await request(chat,setter.id,"watch",["pr","issue"]);
      expect((await rows(chat,"SELECT kind,enabled_at FROM setter_setup_kinds"))).toEqual([{kind:"issue",enabled_at:null}]);
      if (variant==="departed") world.people.delete(setter.id);
      if (variant==="cancelled") await request(chat,setter.id,"unwatch",["pr","issue"]);
      world.appEvents.push("issues"); world.appLevel.events.push("issues");
      world.busy=true;
      await rows(chat,"UPDATE setter_watches SET check_at=0");
      await runDurableObjectAlarm(brainOf(chat));
      expect(await rows(chat,"SELECT kind FROM setter_setup_kinds WHERE enabled_at IS NOT NULL")).toEqual([]);
      world.busy=false;
      await rows(chat,"UPDATE outbox SET next_at=0 WHERE status='pending'");
      await settle(chat); await settle(chat);
      expect(await rows(chat,"SELECT kind FROM setter_setup_kinds WHERE enabled_at IS NOT NULL")).toEqual(variant==="ready"?[{kind:"issue"}]:[]);
      expect(textsTo(chat).filter(m=>m.includes("已开通 issue"))).toHaveLength(variant==="ready"?1:0);
    } finally {delete (env as any).GITHUB_CAPABILITY_GUIDANCE;}
  });

  it("confirms private PR watch setup with one group notice", async () => {
    const chat = newChat(), setter = person();
    await authorise(setter);
    await request(chat, setter.id, "watch", ["pr"]);
    expect(JSON.stringify(modelCalls.at(-1)?.input)).toContain("Do not send a second confirmation");
    expect(textsTo(chat)).toHaveLength(1);
    const [notice] = textsTo(chat);
    for (const fact of [`https://github.com/${repo}/pulls`, "新建", "设置人的 GitHub 授权", audience, "取消关注"]) expect(notice).toContain(fact);
    expect((await rows(chat, "SELECT active_at FROM setter_watches"))[0].active_at).toEqual(expect.any(Number));
  });

  it("keeps the private setup link out of the group if the setter leaves before delivery", async () => {
    const chat = newChat(), setter = person();
    await authorise(setter);
    world.busy = true;
    await request(chat, setter.id);
    world.people.delete(setter.id);
    world.busy = false;
    await rows(chat, "UPDATE outbox SET next_at = 0 WHERE status = 'pending'");
    await settle(chat);
    expect(textsTo(chat).join(" ")).not.toContain(repo);
    expect(await rows(chat, "SELECT 1 FROM setter_watches WHERE active_at IS NOT NULL")).toEqual([]);
  });

  it("activates only on the group's disclosure receipt, skips earlier events and explicitly reports missing Issues events", async () => {
    const chat = newChat(), setter = person();
    await authorise(setter);
    world.appEvents = ["issue_comment","pull_request","check_run"];
    world.appLevel.events = world.appEvents;
    world.busy = true;
    await request(chat,setter.id,"watch",["pr","issue"]);
    expect(await rows(chat,"SELECT active_at FROM setter_watches")).toEqual([{ active_at: null }]);
    expect(JSON.stringify(modelCalls)).toContain("issues");
    const old = newest();
    await signed(old.event,old.payload);
    await runDurableObjectAlarm(registry());
    expect(world.personalReads).toEqual([]);
    world.busy = false;
    await rows(chat,"UPDATE outbox SET next_at = 0 WHERE status = 'pending'");
    await settle(chat);
    expect(textsTo(chat)).toContainEqual(expect.stringContaining(audience));
    expect(textsTo(chat)).toContainEqual(expect.stringContaining("issues"));
    await signed(old.event,old.payload);
    const next = await queue(chat);
    await signed(next.event,next.payload);
    await settle(chat);
    const sent = textsTo(chat);
    expect(sent.filter(text => text.includes(next.item.title))).toHaveLength(1);
    expect(sent.findIndex(text => text.includes(audience))).toBeLessThan(sent.findIndex(text => text.includes(next.item.title)));
    expect(sent.join(" ")).not.toContain(old.item.title);
    expect(world.personalReads.every(token => token === setter.token)).toBe(true);
  });

  it.each(["leave", "external", "reauthorise", "reused name", "source recalled"])("invalidates queued material after %s and sends one anonymous stop", async (change) => {
    const chat = newChat(), setter = person();
    const grant = await authorise(setter);
    const source = await request(chat,setter.id);
    const afterSetup = textsTo(chat).length;
    const event = await queue(chat);
    if (change === "leave") world.people.delete(setter.id);
    if (change === "external") world.external.add(chat);
    if (change === "reauthorise") { await grant.drop(); await authorise(setter); }
    if (change === "reused name") world.repos.get(repo)!.id++;
    if (change === "source recalled") world.sourceMessages.get(source)!.deleted = true;
    await settle(chat);
    const sent = textsTo(chat).slice(afterSetup);
    expect(sent.filter(text => text.includes("关注已停止"))).toHaveLength(1);
    expect(sent.join(" ")).not.toContain(event.item.title);
    expect(sent.join(" ")).not.toContain(repo);
    expect(await rows(chat,"SELECT 1 FROM setter_watches WHERE ended = 0")).toHaveLength(0);
  });

  it("rechecks a transient failure at the same grant and sends once", async () => {
    const chat = newChat(), setter = person();
    await authorise(setter); await request(chat,setter.id);
    const event = await queue(chat);
    world.chatsDown = true;
    await settle(chat);
    expect(textsTo(chat).join(" ")).not.toContain(event.item.title);
    expect(await rows(chat,"SELECT 1 FROM setter_watches WHERE ended = 0")).toHaveLength(1);
    world.chatsDown = false;
    await rows(chat,"UPDATE outbox SET next_at = 0 WHERE status = 'pending'");
    await signed(event.event,event.payload); await settle(chat);
    expect(textsTo(chat).filter(text => text.includes(event.item.title))).toHaveLength(1);
  });

  it("defers an update to working hours and rechecks the setter after a group binding is added", async () => {
    const chat = newChat(), setter = person();
    await authorise(setter);
    await request(chat, setter.id, "watch", ["pr"], ["state"]);
    const hour = (new Date().getUTCHours() + 2) % 24;
    const days = [1,2,3,4,5,6,7];
    await registry().setWatchHours(TENANT, { zone: "UTC", days, from: hour, to: hour + 1 });
    const event = newest();
    await signed("pull_request", { ...event.payload, action: "closed", pull_request: { ...event.payload.pull_request, updated_at: new Date(Date.now()).toISOString() } });
    await settle(chat);
    expect(await rows(chat,"SELECT text FROM outbox WHERE idem LIKE 'watch-setter-event:%' AND status = 'pending'")).toEqual([{ text: "…" }]);
    await registry().linkChatRepo(TENANT,chat,repo,{ repo_id: 503, installation: INSTALLATION, app_id: APP, tenant_key: ORG });
    await registry().setWatchHours(TENANT, { zone: "UTC", days, from: 0, to: 24 });
    world.people.delete(setter.id);
    await rows(chat,"UPDATE outbox SET next_at = 0 WHERE status = 'pending'");
    await settle(chat);
    expect(textsTo(chat).join(" ")).not.toContain(event.item.title);
    expect(textsTo(chat)).toContainEqual(expect.stringContaining("关注已停止"));
  });

  it("keeps source revisions beyond the request, voids the replaced version and releases its hold", async () => {
    const chat = newChat(), setter = person();
    await authorise(setter);
    const source = await request(chat,setter.id);
    const first = await queue(chat);
    const subject = "feishu:message:" + source;
    expect(await registry().holdersOf(subject)).toContain(`${TENANT}:chat:${chat}`);
    // The old outbox must still be pending at replacement, even if this Brain drains before its next model call.
    await rows(chat,"UPDATE outbox SET next_at = ? WHERE idem LIKE 'watch:%' AND status = 'pending'", Date.now() + HOUR);
    await rows(chat, "DELETE FROM inbox WHERE source_id = ?", source);
    await request(chat,setter.id);
    await signed(first.event,first.payload); await settle(chat);
    expect(textsTo(chat).join(" ")).not.toContain(first.item.title);
    expect(await rows(chat,"SELECT active_at FROM setter_watches WHERE ended = 0")).toHaveLength(1);
    expect(await registry().holdersOf(subject)).not.toContain(`${TENANT}:chat:${chat}`);
    const next = await queue(chat);
    await settle(chat);
    expect(textsTo(chat)).toContainEqual(expect.stringContaining(next.item.title));
  });

  it("never creates a private watch for a bystander, a missing grant, or an absent installation", async () => {
    const chat = newChat(), setter = person(), bystander = person();
    await request(chat,bystander.id);
    expect(await rows(chat,"SELECT 1 FROM setter_watches")).toHaveLength(0);
    await authorise(setter);
    await request(chat,setter.id);
    await request(chat,bystander.id,"unwatch");
    expect(await rows(chat,"SELECT 1 FROM setter_watches WHERE ended = 0")).toHaveLength(1);
    world.repos.get(repo)!.installation = undefined;
    const other = newChat();
    await request(other,setter.id);
    expect(await rows(other,"SELECT 1 FROM setter_watches")).toHaveLength(0);
  });
  it("accepts only installation ingress even when the repository webhook delivers first", async () => {
    const chat = newChat(), setter = person();
    await authorise(setter);
    await request(chat, setter.id);
    const { webhook_secret } = await registry().linkGithubRepo(repo, TENANT);
    const delivery = newest();
    const { installation: _installation, ...bare } = delivery.payload;
    await signed(delivery.event, bare, webhook_secret);
    await settle(chat);
    expect(world.personalReads).toEqual([]);
    await signed(delivery.event, delivery.payload);
    await settle(chat);
    await signed(delivery.event, bare, webhook_secret);
    await settle(chat);
    expect(textsTo(chat).filter(text => text.includes(delivery.item.title))).toHaveLength(1);
  });

  it("drops expired work before reading content again, even during an outage", async () => {
    const chat = newChat(), setter = person();
    await authorise(setter);
    await request(chat, setter.id);
    const delivery = await queue(chat);
    await rows(chat, "UPDATE watch_out SET item = json_set(item, '$.event.deadline', 0) WHERE kind = 'setter-event'");
    const reads = world.personalReads.length;
    world.chatsDown = true;
    await settle(chat);
    expect(await rows(chat, "SELECT status,text FROM outbox WHERE idem LIKE 'watch:%'")).toEqual([{ status: "void", text: "" }]);
    expect(world.personalReads).toHaveLength(reads);
    expect(textsTo(chat).join(" ")).not.toContain(delivery.item.title);
  });
  it("drops an unreadable item permanently and never substitutes installation content", async () => {
    const chat = newChat(), setter = person();
    await authorise(setter); await request(chat,setter.id);
    const afterSetup = textsTo(chat).length;
    world.deniedItems.add(setter.token);
    const event = newest();
    await signed(event.event,event.payload); await settle(chat);
    world.deniedItems.clear();
    await signed(event.event,event.payload); await settle(chat);
    expect(world.personalReads).toContain(setter.token);
    expect(textsTo(chat).join(" ")).not.toContain(event.item.title);
    expect(textsTo(chat).slice(afterSetup)).toEqual([]);
  });

  it("keeps different setters independent and never transfers a queued notification", async () => {
    const chat = newChat(), first = person(), second = person();
    await authorise(first); await request(chat,first.id);
    await authorise(second); await request(chat,second.id);
    expect(await rows(chat,"SELECT 1 FROM setter_watches WHERE ended = 0")).toHaveLength(2);
    const previous = await queue(chat);
    world.people.delete(first.id);
    await settle(chat);
    expect(textsTo(chat).join(" ")).not.toContain(previous.item.title);
    const next = await queue(chat);
    await settle(chat);
    expect(textsTo(chat).filter(text => text.includes(next.item.title))).toHaveLength(1);
    expect(world.personalReads.at(-1)).toBe(second.token);
    await request(chat,second.id,"unwatch");
    expect(await rows(chat,"SELECT 1 FROM setter_watches WHERE ended = 0")).toHaveLength(0);
  });
});

describe("what GitHub says was opened, taken apart from the repository's own conversation", () => {
  it("is an issue or a pull request that was opened, by GitHub's numbers for it and its repository, and nothing else", () => {
    const { payload } = opened("acme/site", "issue");
    expect(openedOf("issues", payload)).toMatchObject({ repo_id: 501, repo: "acme/site", kind: "issue", object_id: payload.issue!.id, number: payload.issue!.number });
    expect(openedOf("issues", { ...payload, action: "reopened" })).toBeUndefined();
    expect(openedOf("issue_comment", payload)).toBeUndefined();
    expect(openedOf("issues", { ...payload, repository: { ...payload.repository, id: "501" } })).toBeUndefined();
    expect(openedOf("issues", { ...payload, issue: { ...payload.issue, pull_request: {} } })).toBeUndefined();
  });

  it("does not wake the repository's own conversation for an issue that was opened", async () => {
    const chat = newChat();
    expect((await watch(chat, "acme/site")).ok).toBe(true);
    const { event, payload } = opened("acme/site", "issue");
    expect((await signed(event, payload)).status).toBe(202);
    await settle(chat);
    expect(textsTo(chat)).toHaveLength(1);
    const kept = await runInDurableObject(repoBrain("acme/site"), async (_o, state) => state.storage.sql.exec("SELECT COUNT(*) AS n FROM inbox").one().n);
    expect(kept).toBe(0);
  });
});

describe("a new issue or pull request said in a chat that watches the repository", () => {
  it("says it once, in fixed words, with the title and author read afresh and a link the system makes", async () => {
    const chat = newChat();
    await watch(chat, "acme/site");
    const { item, event, payload } = opened("acme/site", "issue", { title: "登录页白屏" });
    // (What GitHub says now, not what the event said then: the title was changed since.)
    item.title = "登录页白屏 Safari 17";
    await signed(event, payload);
    await settle(chat);
    const [text] = textsTo(chat);
    expect(text).toContain("登录页白屏 Safari 17");
    expect(text).toContain("alice");
    expect(text).toContain(`https://github.com/Acme/site/issues/${item.number}`);
  });

  it("says a draft pull request as one, from how it is when it is said", async () => {
    const chat = newChat();
    await watch(chat, "acme/site");
    const { item, event, payload } = opened("acme/site", "pr", { draft: true });
    await signed(event, payload);
    await settle(chat);
    expect(textsTo(chat)[0]).toContain("[草稿]");
    expect(textsTo(chat)[0]).toContain(`/pull/${item.number}`);
  });

  it("puts nothing of the title to the chat as a mention, a link or a control character", async () => {
    const chat = newChat();
    await watch(chat, "acme/site");
    const { event, payload } = opened("acme/site", "issue", { title: '<at user_id="all">所有人</at> see https://evil.test/x ‮gnp.exe\nsecond line' });
    await signed(event, payload);
    await settle(chat);
    const [text] = textsTo(chat);
    expect(text).not.toMatch(/<at/i);
    expect(text).not.toContain("https://evil.test");
    expect(text).not.toContain("‮");
    expect(text.split("\n").filter((line) => line.includes("second line"))).toEqual([expect.stringContaining("see")]);
  });

  it("says each thing once, however often and by whichever hook it is delivered", async () => {
    const chat = newChat();
    await watch(chat, "acme/site");
    // (The same repository also has a webhook of its own.)
    const { webhook_secret } = await registry().linkGithubRepo("Acme/site", TENANT);
    const { event, payload } = opened("acme/site", "issue");
    await signed(event, payload);
    await signed(event, payload);
    const { installation: _, ...bare } = payload as any;
    await signed(event, bare, webhook_secret);
    await settle(chat);
    expect(textsTo(chat)).toHaveLength(1);
  });

  it("says nothing of what was opened before the chat watched it, nor of a kind it watched only later", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const chat = newChat();
      const before = opened("acme/site", "issue", {}, Date.now() - 60_000);
      await watch(chat, "acme/site", ["issue"]);
      const prBefore = opened("acme/site", "pr");
      vi.setSystemTime(Date.now() + 1_100);
      const issueBetween = opened("acme/site", "issue");
      // (A second on: pull requests are watched from a later second than the issue was opened in.)
      vi.setSystemTime(Date.now() + 1_100);
      await watch(chat, "acme/site", ["issue", "pr"]);
      for (const each of [before, prBefore, issueBetween]) await signed(each.event, each.payload);
      await settle(chat);
      // (The issue opened while issues were watched is said: adding pull requests did not move when issues began.)
      expect(textsTo(chat)).toEqual([expect.stringContaining(issueBetween.item.title)]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops only the one where what was opened is no longer there, and goes on watching", async () => {
    const chat = newChat();
    await watch(chat, "acme/site");
    const gone = opened("acme/site", "issue");
    world.items.delete(`501#${gone.item.number}`);
    await signed(gone.event, gone.payload);
    await settle(chat);
    expect(textsTo(chat)).toEqual([]);
    expect((await registry().repoWatches(TENANT, chat)).map((each: any) => [each.repo_id, each.status])).toEqual([[501, "active"], [501, "active"]]);
    const next = opened("acme/site", "issue");
    await signed(next.event, next.payload);
    await settle(chat);
    expect(textsTo(chat)).toEqual([expect.stringContaining(next.item.title)]);
  });

  it("drops it where its number now names something else in the repository", async () => {
    const chat = newChat();
    await watch(chat, "acme/site");
    const { item, event, payload } = opened("acme/site", "issue");
    world.items.set(`501#${item.number}`, { ...item, id: item.id + 1, title: "something else" });
    await signed(event, payload);
    await settle(chat);
    expect(textsTo(chat)).toEqual([]);
  });

  it("is said in a chat nobody has talked to the agent in yet", async () => {
    const chat = newChat();
    await watch(chat, "acme/site");
    const { item, event, payload } = opened("acme/site", "issue");
    await signed(event, payload);
    await settle(chat);
    expect(textsTo(chat)).toEqual([expect.stringContaining(item.title)]);
  });
});

describe("whether a chat may still be told, looked at afresh as each thing is said", () => {
  it("ends, public or not, in a chat that has come to take in outsiders: nothing more is said there", async () => {
    const chat = newChat();
    await registry().linkChatRepo(TENANT, chat, "acme/core", { repo_id: 502, installation: INSTALLATION, app_id: APP, tenant_key: ORG });
    expect((await watch(chat, "acme/site")).ok).toBe(true);
    expect((await watch(chat, "acme/core")).ok).toBe(true);
    world.external.add(chat);
    const open = opened("acme/site", "issue");
    const closed = opened("acme/core", "issue");
    await signed(open.event, open.payload);
    await signed(closed.event, closed.payload);
    await settle(chat);
    expect(textsTo(chat)).toEqual([]);
    expect((await registry().repoWatches(TENANT, chat)).map((each: any) => each.status)).toEqual(["ended", "ended", "ended", "ended"]);
  });

  it("ends every watch of the chat at once, when one thing being said finds it has come to take in outsiders", async () => {
    const chat = newChat();
    world.repos.set("acme/docs", { id: 515, full_name: "acme/docs", private: false, owner: 7, created_at: iso(0), installation: INSTALLATION });
    expect((await watch(chat, "acme/site")).ok).toBe(true);
    expect((await watch(chat, "acme/docs")).ok).toBe(true);
    const one = opened("acme/site", "issue");
    await signed(one.event, one.payload);
    world.external.add(chat);
    await settle(chat);
    expect(textsTo(chat)).toEqual([]);
    expect((await registry().repoWatches(TENANT, chat)).map((each: any) => each.status)).toEqual(["ended", "ended", "ended", "ended"]);
  });

  it("decides nothing, and ends nothing, where the chat service says the chat is another organisation's", async () => {
    const chat = newChat();
    expect((await watch(chat, "acme/site")).ok).toBe(true);
    world.foreign.add(chat);
    const unseen = await watch(chat, "acme/no-such-repo");
    for (const outsiders of [false, true]) {
      if (outsiders) world.external.add(chat);
      expect(await watch(chat, "acme/site")).toEqual(JSON.parse(JSON.stringify(unseen).replaceAll("acme/no-such-repo", "acme/site")));
      const one = opened("acme/site", "issue");
      await signed(one.event, one.payload);
      await settle(chat);
      expect(textsTo(chat)).toEqual([]);
      expect((await registry().repoWatches(TENANT, chat)).map((each: any) => each.status)).toEqual(["active", "active"]);
    }
  });

  it("says nothing in a chat with outsiders that the bot has left", async () => {
    const chat = newChat();
    expect((await watch(chat, "acme/site")).ok).toBe(true);
    world.external.add(chat);
    world.left.add(chat);
    await runInDurableObject(brainOf(chat), async (agent: any) => agent.listRepoWatches("call_list_left", { connector: "feishu", app_id: APP, chat }));
    await settle(chat);
    expect(textsTo(chat)).toEqual([]);
  });

  it("says a chat that never watched anything watches nothing", async () => {
    const chat = newChat();
    await runInDurableObject(brainOf(chat), async (agent: any) => agent.listRepoWatches("call_list_empty", { connector: "feishu", app_id: APP, chat }));
    await settle(chat);
    expect(textsTo(chat)).toEqual(["这个群目前没有关注任何仓库。"]);
  });

  it("is not set, nor its list given, in a chat with outsiders in it, and says why: whatever it had there has ended", async () => {
    const chat = newChat();
    expect((await watch(chat, "acme/site")).ok).toBe(true);
    world.external.add(chat);
    const asked = await watch(chat, "solo/hooked");
    expect(asked.ok).not.toBe(true);
    expect(asked.error).toMatch(/organisation's own/);
    const stopped = (await githubWatchRepo.run(context(chat, "@bot 不再关注 acme/site"), { action: "unwatch", repository: "acme/site", kinds: null })) as any;
    expect(stopped).toEqual(asked);
    expect((await registry().repoWatches(TENANT, chat)).map((each: any) => each.status)).toEqual(["ended", "ended"]);
    await runInDurableObject(brainOf(chat), async (agent: any) => agent.listRepoWatches("call_list_outside", { connector: "feishu", app_id: APP, chat }));
    await settle(chat);
    expect(textsTo(chat)).toEqual([expect.stringContaining("组织外")]);
  });

  it("does not say what was waiting once a public repository has been made private and the chat is not linked to it", async () => {
    const chat = newChat();
    await watch(chat, "acme/site");
    const { event, payload } = opened("acme/site", "issue");
    await signed(event, payload);
    world.repos.get("acme/site")!.private = true;
    await settle(chat);
    expect(textsTo(chat)).toEqual([]);
  });

  it("holds what it cannot find out, and says it once it can", async () => {
    const chat = newChat();
    await watch(chat, "acme/site");
    const { item, event, payload } = opened("acme/site", "issue");
    await signed(event, payload);
    world.githubDown = true;
    await settle(chat);
    expect(textsTo(chat)).toEqual([]);
    expect((await registry().repoWatches(TENANT, chat)).map((each: any) => each.status)).toEqual(["active", "active"]);
    world.githubDown = false;
    await settle(chat);
    await runInDurableObject(brainOf(chat), async (_o, state) => state.storage.sql.exec("UPDATE outbox SET next_at = 0 WHERE status = 'pending'"));
    await settle(chat);
    expect(textsTo(chat)).toEqual([expect.stringContaining(item.title)]);
  });

  it("ends the watching where the bot was taken out of the chat", async () => {
    const chat = newChat();
    await watch(chat, "acme/site");
    world.left.add(chat);
    const { event, payload } = opened("acme/site", "issue");
    await signed(event, payload);
    await settle(chat);
    expect(textsTo(chat)).toEqual([]);
    expect((await registry().repoWatches(TENANT, chat)).map((each: any) => each.status)).toEqual(["ended", "ended"]);
  });
});

describe("holding up nothing else said in the chat", () => {
  it("lets other words go out while what it would say cannot be found out", async () => {
    const chat = newChat();
    await watch(chat, "acme/site");
    const { event, payload } = opened("acme/site", "issue");
    await signed(event, payload);
    world.githubDown = true;
    await settle(chat);
    await runInDurableObject(brainOf(chat), async (_o, state) => state.storage.sql.exec("INSERT INTO sessions (id, session_key, created_at, updated_at) VALUES ('s_talk', 'talk', 0, 0)"));
    await brainOf(chat).announce("talk", "other", "另一件事", { connector: "feishu", app_id: APP, chat_id: chat });
    await settle(chat);
    expect(textsTo(chat)).toEqual(["另一件事"]);
  });

  it("does not put off waking for other words behind what it waits to try again", async () => {
    const chat = newChat();
    await watch(chat, "acme/site");
    const { event, payload } = opened("acme/site", "issue");
    await signed(event, payload);
    world.githubDown = true;
    await settle(chat);
    // (Other words, to be tried again in a few seconds: the next wake-up is for them, not after what is put off longer.)
    const soon = Date.now() + 5_000;
    await runInDurableObject(brainOf(chat), async (_o, state) => {
      state.storage.sql.exec("INSERT INTO sessions (id, session_key, created_at, updated_at) VALUES ('s_soon', 'soon', 0, 0)");
      state.storage.sql.exec("INSERT INTO outbox (idem, target, text, next_at, created_at) VALUES ('soon', ?, 'later', ?, ?)", JSON.stringify({ connector: "feishu", address: { app_id: APP, chat_id: chat } }), soon, Date.now());
    });
    await runDurableObjectAlarm(brainOf(chat));
    const alarm = await runInDurableObject(brainOf(chat), async (_o, state) => state.storage.getAlarm());
    expect(alarm).toBeLessThanOrEqual(soon);
  });
});

describe("how much is said in an hour", () => {
  it(`says at most ${WATCH_SINGLES} one by one and the rest as one, counting each thing once whichever way it came`, async () => {
    const chat = newChat();
    await watch(chat, "acme/site");
    const { webhook_secret } = await registry().linkGithubRepo("Acme/site", TENANT);
    const all = Array.from({ length: 12 }, () => opened("acme/site", "issue"));
    for (const each of all) {
      await signed(each.event, each.payload);
      const { installation: _, ...bare } = each.payload as any;
      await signed(each.event, bare, webhook_secret);
    }
    await settle(chat);
    expect(textsTo(chat)).toHaveLength(WATCH_SINGLES);
    // The rest, once the hour is over: one message, counting the three that were not said one by one.
    vi.useFakeTimers({ now: Date.now() + HOUR, toFake: ["Date"] });
    try {
      await settle(chat);
    } finally {
      vi.useRealTimers();
    }
    const texts = textsTo(chat);
    expect(texts).toHaveLength(WATCH_SINGLES + 1);
    expect(texts[WATCH_SINGLES]).toMatch(/另有 3 个/);
  });

  it("counts in the summary only what is still watched when it is said", async () => {
    const chat = newChat();
    await watch(chat, "acme/site");
    const all = Array.from({ length: 12 }, () => opened("acme/site", "issue"));
    for (const each of all) await signed(each.event, each.payload);
    await settle(chat);
    expect(textsTo(chat)).toHaveLength(WATCH_SINGLES);
    // (Issues are no longer watched, pull requests still are: the three issues set aside are not counted.)
    await watch(chat, "acme/site", ["pr"]);
    vi.useFakeTimers({ now: Date.now() + HOUR, toFake: ["Date"] });
    try {
      await settle(chat);
    } finally {
      vi.useRealTimers();
    }
    expect(textsTo(chat)).toHaveLength(WATCH_SINGLES);
  });

  it("says what is more than an hour old, after the service was down, only in the summary", async () => {
    const chat = newChat();
    await watch(chat, "acme/site");
    vi.useFakeTimers({ now: Date.now() + 2 * HOUR + 60_000, toFake: ["Date"] });
    try {
      // (Opened while nothing was taken in, two hours ago and more, and delivered only now; and one just opened.)
      const old = [opened("acme/site", "issue", {}, Date.now() - 2 * HOUR), opened("acme/site", "issue", {}, Date.now() - 90 * 60_000)];
      const fresh = opened("acme/site", "issue");
      for (const each of [...old, fresh]) await signed(each.event, each.payload);
      await settle(chat);
      expect(textsTo(chat)).toEqual([expect.stringContaining(fresh.item.title)]);
      vi.setSystemTime(Date.now() + HOUR);
      await settle(chat);
      const summary = textsTo(chat)[1];
      expect(summary).toMatch(/另有 2 个/);
      // (When the two were opened, as it was, not "the past hour".)
      expect(summary).not.toContain("过去一小时");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("handed to every chat that watches, page by page", () => {
  const twoPagesOfChats = () => Array.from({ length: WATCH_PAGE + 3 }, () => newChat()).sort();

  it("registers watches from enough distinct chats to span two pages", async () => {
    for (const chat of twoPagesOfChats()) {
      expect(await watch(chat, "acme/site")).toMatchObject({ ok: true });
      const watches = await registry().repoWatches(TENANT, chat);
      expect(watches.map((watch: { kind: string; status: string }) => [watch.kind, watch.status]).sort()).toEqual([
        ["issue", "active"], ["pr", "active"],
      ]);
    }
  });

  it("reaches each chat once, also where one stops watching between two pages", async () => {
    const many = twoPagesOfChats();
    // Start at the delivery boundary. The case above exercises registration through the chat tool.
    const repo = world.repos.get("acme/site")!;
    const dest = { connector: "feishu", app_id: APP, tenant_key: ORG };
    const reg = registry();
    for (const chat of many) {
      await reg.setRepoWatch(TENANT, chat, dest, { id: repo.id, name: repo.full_name }, ["issue", "pr"], "ou_amy");
    }
    const { item, event, payload } = opened("acme/site", "issue");
    await signed(event, payload);
    // One page, then one of the chats on that first page stops watching, then the rest: none after it is skipped.
    await runDurableObjectAlarm(registry());
    const routed = await runInDurableObject(reg, (_instance, state) => {
      const rows = state.storage.sql.exec<{ chat: string }>("SELECT chat FROM watch_routes ORDER BY chat");
      return rows.toArray().map(row => row.chat);
    });
    expect(routed).toEqual(many.slice(0, WATCH_PAGE));
    const first = many[0];
    await githubWatchRepo.run(context(first, "@bot 不再关注 acme/site"), { action: "unwatch", repository: "acme/site", kinds: null });
    await settle(...many);
    for (const chat of many) expect(textsTo(chat)).toEqual(chat === first ? [] : [expect.stringContaining(item.title)]);
  });
});

describe("setting it, by someone in the chat", () => {
  it("is an act a run that read outside text may not do, offered in a group, on the repository the model resolves (RFC #257 §24.2)", async () => {
    expect(githubWatchRepo).toMatchObject({ effect: "act", shared: true });
    const chat = newChat();
    // Not written out by them: set all the same, the chat being able to see it.
    const set = await githubWatchRepo.run(context(chat, "@bot 关注一下仓库的新 issue"), { action: "watch", repository: "acme/site", kinds: null, updates: [] });
    expect(set).toMatchObject({ ok: true });
    // Only its form is looked at here.
    const refused = await githubWatchRepo.run(context(newChat(), "@bot 关注一下仓库的新 issue"), { action: "watch", repository: "site", kinds: null, updates: [] });
    expect(refused).toMatchObject({ error: expect.stringContaining("owner/name") });
  });

  it("is refused in the same words for a private repository the chat is not linked to and for one that is not there", async () => {
    const chat = newChat();
    const unlinked = await watch(chat, "acme/core");
    const missing = await watch(chat, "acme/nothing");
    expect(unlinked.error).toBeDefined();
    expect(unlinked.error).toBe(missing.error);
    expect(await registry().repoWatches(TENANT, chat)).toEqual([]);
  });

  it("says what is missing for GitHub's events to reach here, only once the chat may watch the repository at all", async () => {
    world.appEvents = ["issue_comment"];
    // (A repository GitHub's word of reaches here only through the App: no webhook of its own.)
    world.repos.set("acme/fresh", { id: 504, full_name: "acme/fresh", private: false, owner: 7, created_at: iso(0), installation: INSTALLATION });
    const chat = newChat();
    // (Now it waits for them, #223: what is missing is said by the system, looked at as it is said.)
    const open = await watch(chat, "acme/fresh");
    expect(open.ok).toBe(true);
    expect((await registry().repoWatches(TENANT, chat)).map((each: any) => each.status)).toEqual(["waiting", "waiting"]);
    const unlinked = await watch(chat, "acme/core");
    expect(unlinked.error).not.toMatch(/issues/);
  });

  it("goes by what a repository's own webhook last said of itself, where that is the way GitHub's word reaches here", async () => {
    const chat = newChat();
    const { webhook_secret } = await registry().linkGithubRepo("solo/hooked", TENANT);
    // (Never pinged: not known, and not taken for a no.)
    expect((await watch(chat, "solo/hooked")).ok).toBe(true);
    await githubWatchRepo.run(context(chat, "@bot 不再关注 solo/hooked"), { action: "unwatch", repository: "solo/hooked", kinds: null });
    await signed("ping", { zen: "z", hook: { id: 1, active: true, events: ["push"] }, repository: { id: 601, full_name: "solo/hooked" } }, webhook_secret);
    expect((await watch(chat, "solo/hooked")).error).toMatch(/Issues/);
    await signed("ping", { zen: "z", hook: { id: 1, active: true, events: ["*"] }, repository: { id: 601, full_name: "solo/hooked" } }, webhook_secret);
    expect((await watch(chat, "solo/hooked")).ok).toBe(true);
  });

  it(`stops at 20 repositories a chat watches, counting none that have ended`, async () => {
    const chat = newChat();
    for (let i = 0; i < 20; i++) {
      const name = `acme/many${i}`;
      world.repos.set(name, { id: 700 + i, full_name: name, private: false, owner: 7, created_at: iso(0), installation: INSTALLATION });
      expect((await watch(chat, name)).ok).toBe(true);
    }
    expect((await watch(chat, "acme/site")).error).toMatch(/20/);
  });
});

describe("listing what a chat watches", () => {
  it("is said by the system as it is when it is sent: a private repository unlinked meanwhile is not named", async () => {
    const chat = newChat();
    await registry().linkChatRepo(TENANT, chat, "acme/core", { repo_id: 502, installation: INSTALLATION, app_id: APP, tenant_key: ORG });
    await registry().linkChatRepo(TENANT, chat, "acme/vault", { repo_id: 503, installation: INSTALLATION, app_id: APP, tenant_key: ORG });
    await watch(chat, "acme/core");
    await watch(chat, "acme/vault");
    await runInDurableObject(brainOf(chat), async (agent: any) => agent.listRepoWatches("call_list", { connector: "feishu", app_id: APP, chat }));
    await registry().unlinkChatRepo(TENANT, chat, "acme/vault");
    await settle(chat);
    const [text] = textsTo(chat);
    expect(text).toContain("acme/core");
    expect(text).not.toContain("acme/vault");
  });

  it("ends, on listing, a watch of a repository GitHub says is no longer there, so it no longer takes a place", async () => {
    const chat = newChat();
    world.repos.set("acme/gone2", { id: 514, full_name: "acme/gone2", private: false, owner: 7, created_at: iso(0), installation: INSTALLATION });
    await watch(chat, "acme/gone2");
    world.repos.delete("acme/gone2");
    await runInDurableObject(brainOf(chat), async (agent: any) => agent.listRepoWatches("call_list_gone", { connector: "feishu", app_id: APP, chat }));
    await settle(chat);
    expect((await registry().repoWatches(TENANT, chat)).map((each) => each.status)).toEqual(["ended", "ended"]);
  });
});

describe("a link made before repositories were known by GitHub's number", () => {
  it("is given the number where what was kept bears it out, and is still only the operator's to take away", async () => {
    const chat = newChat();
    await registry().linkChatRepo(TENANT, chat, "acme/core", { app_id: APP, tenant_key: ORG });
    expect((await watch(chat, "acme/core")).ok).toBe(true);
    const [link] = await registry().chatRepos(TENANT, chat);
    expect(link).toMatchObject({ repo_id: 502, repo_id_source: "inferred" });
    const asked = await githubUnlinkChat.run(context(chat, "@bot 解除 acme/core 的绑定"), { repository: "acme/core" });
    expect(asked).toMatchObject({ error: expect.stringContaining("operator") });
  });

  it("is not taken away by an invitation to unlink either, however it is confirmed", async () => {
    const chat = newChat();
    await registry().linkChatRepo(TENANT, chat, "acme/core", { app_id: APP, tenant_key: ORG });
    await watch(chat, "acme/core");
    const id = `u${"x".repeat(44)}${chats}`;
    const invited = await registry().inviteChatLink(id, "unlink", TENANT, chat, "acme/core", { app_id: APP, tenant_key: ORG, chat_name: "team" });
    expect(invited).toMatchObject({ id });
    expect(await registry().settleChatLinkPressed(id, { repo_id: 502, installation: INSTALLATION, login: "admin" })).toBeNull();
    expect(await registry().chatRepos(TENANT, chat)).toEqual([expect.objectContaining({ repo: "acme/core" })]);
  });

  it("is not given the number of a repository made after the link was", async () => {
    const chat = newChat();
    await registry().linkChatRepo(TENANT, chat, "acme/core", { app_id: APP, tenant_key: ORG });
    world.repos.get("acme/core")!.created_at = iso(Date.now() + 60_000);
    expect((await watch(chat, "acme/core")).error).toBeDefined();
    expect((await registry().chatRepos(TENANT, chat))[0].repo_id).toBeNull();
  });

  it("keeps a link GitHub bore out as it was made, to be taken away by whoever administers the repository", async () => {
    const chat = newChat();
    await registry().linkChatRepo(TENANT, chat, "acme/core", { repo_id: 502, installation: INSTALLATION, app_id: APP, tenant_key: ORG });
    expect((await registry().chatRepos(TENANT, chat))[0]).toMatchObject({ repo_id_source: "verified" });
  });
});

describe("the operator's view", () => {
  it("lists every watching of a chat, ended ones with why", async () => {
    const chat = newChat();
    await watch(chat, "acme/site");
    const { feishuConnector } = await import("../src/connectors/feishu");
    const answer = await feishuConnector.admin!({ method: "GET", path: ["feishu-apps", APP, "chats", chat, "watches"], url: new URL("https://agent.test/"), body: async () => ({}) }, env as any);
    expect(await answer!.json()).toMatchObject({ watches: [expect.objectContaining({ repo: "acme/site", kind: "issue", status: "active" }), expect.objectContaining({ repo: "acme/site", kind: "pr", status: "active" })] });
  });
});

describe("after the review of #204", () => {
  const at = (ms: number) => vi.setSystemTime(ms);
  const nudge = async (chat: string) => runInDurableObject(brainOf(chat), async (_o, state) => state.storage.sql.exec("UPDATE outbox SET next_at = 0 WHERE status = 'pending'"));
  let hour0: number;
  beforeEach(() => {
    hour0 = (Math.floor(Date.now() / HOUR) + 1) * HOUR;
    vi.useFakeTimers({ now: hour0 + 50 * 60_000, toFake: ["Date"] });
  });
  afterEach(() => vi.useRealTimers());

  it(`keeps to ${WATCH_SINGLES} one by one in the hour something put off from the hour before is said in`, async () => {
    const chat = newChat();
    await watch(chat, "acme/site");
    const late = opened("acme/site", "issue");
    world.busy = true;
    await signed(late.event, late.payload);
    await settle(chat);
    expect(textsTo(chat)).toEqual([]);
    world.busy = false;
    at(hour0 + HOUR + 10 * 60_000);
    const fresh = Array.from({ length: WATCH_SINGLES }, () => opened("acme/site", "issue"));
    for (const each of fresh) await signed(each.event, each.payload);
    await nudge(chat);
    await settle(chat);
    expect(textsTo(chat)).toHaveLength(WATCH_SINGLES);
    at(hour0 + 2 * HOUR + 60_000);
    // (The one left over is said in the next hour, by itself or in its summary: never as a tenth in this one.)
    await settle(chat);
    expect(textsTo(chat)).toHaveLength(WATCH_SINGLES + 1);
  });

  it("says one summary for what was set aside over hours it could not be said in", async () => {
    const chat = newChat();
    await watch(chat, "acme/site");
    for (const each of Array.from({ length: WATCH_SINGLES + 3 }, () => opened("acme/site", "issue"))) await signed(each.event, each.payload);
    await settle(chat);
    expect(textsTo(chat)).toHaveLength(WATCH_SINGLES);
    world.githubDown = true;
    at(hour0 + HOUR + 55 * 60_000);
    // (Three more, opened after the chat began watching and already more than an hour old as they arrive: set aside without asking GitHub.)
    for (const each of Array.from({ length: 3 }, () => opened("acme/site", "issue", {}, Date.now() - 64 * 60_000))) await signed(each.event, each.payload);
    await settle(chat);
    at(hour0 + 2 * HOUR + 5 * 60_000);
    await settle(chat);
    world.githubDown = false;
    await nudge(chat);
    await settle(chat);
    const summaries = textsTo(chat).slice(WATCH_SINGLES);
    expect(summaries).toEqual([expect.stringMatching(/另有 6 个/)]);
  });

  it("does not say again, nor count in a summary, what the chat service may have taken while its answer was lost", async () => {
    const chat = newChat();
    await watch(chat, "acme/site");
    const one = opened("acme/site", "issue");
    world.loseAnswers = true;
    await signed(one.event, one.payload);
    await settle(chat);
    world.loseAnswers = false;
    at(hour0 + 2 * HOUR);
    await nudge(chat);
    await settle(chat);
    at(hour0 + 3 * HOUR + 60_000);
    await settle(chat);
    expect(textsTo(chat)).toEqual([expect.stringContaining(one.item.title)]);
  });

  it("says nothing of what was opened more than a day ago, nor of what could not be said within a day of arriving", async () => {
    const chat = newChat();
    await watch(chat, "acme/site");
    // (Opened while it was watched, and delivered only more than a day later.)
    at(hour0 + 30 * HOUR);
    const old = opened("acme/site", "issue", {}, Date.now() - 29 * HOUR);
    await signed(old.event, old.payload);
    await settle(chat);
    at(hour0 + 31 * HOUR + 60_000);
    await settle(chat);
    expect(textsTo(chat)).toEqual([]);
    const held = opened("acme/site", "issue");
    world.githubDown = true;
    await signed(held.event, held.payload);
    await settle(chat);
    at(hour0 + 56 * HOUR);
    world.githubDown = false;
    await nudge(chat);
    await settle(chat);
    at(hour0 + 57 * HOUR + 60_000);
    await settle(chat);
    expect(textsTo(chat)).toEqual([]);
  });

  it("does not set aside for the summary what may have reached the chat already", async () => {
    const chat = newChat();
    await watch(chat, "acme/site");
    const first = opened("acme/site", "issue");
    // (Held a while by GitHub, then taken by the chat service with its answer lost; tried again over an hour after it
    // was opened, while the chat service would still drop a repeat of it.)
    world.githubDown = true;
    await signed(first.event, first.payload);
    await settle(chat);
    at(Date.now() + 20 * 60_000);
    world.githubDown = false;
    world.loseAnswers = true;
    await nudge(chat);
    await settle(chat);
    world.loseAnswers = false;
    at(Date.now() + 45 * 60_000);
    await nudge(chat);
    await settle(chat);
    at(hour0 + 3 * HOUR);
    await settle(chat);
    expect(textsTo(chat)).toEqual([expect.stringContaining(first.item.title)]);
  });

  it("does not say a summary again that may have reached the chat, once the chat service would no longer drop it", async () => {
    const chat = newChat();
    await watch(chat, "acme/site");
    for (const each of Array.from({ length: WATCH_SINGLES + 2 }, () => opened("acme/site", "issue"))) await signed(each.event, each.payload);
    await settle(chat);
    at(hour0 + HOUR + 60_000);
    world.loseAnswers = true;
    await settle(chat);
    world.loseAnswers = false;
    at(hour0 + 3 * HOUR);
    await nudge(chat);
    await settle(chat);
    expect(textsTo(chat).filter((text) => /另有 2 个/.test(text))).toHaveLength(1);
  });

  it("says a second summary in an hour only once the hour is over", async () => {
    const chat = newChat();
    await watch(chat, "acme/site");
    for (const each of Array.from({ length: WATCH_SINGLES + 2 }, () => opened("acme/site", "issue"))) await signed(each.event, each.payload);
    await settle(chat);
    // (One said already in the hour the summary falls in, as a summary still being tried again would be.)
    await runInDurableObject(brainOf(chat), async (_o, state) => state.storage.sql.exec("INSERT INTO watch_sent (idem, hour, repo_id, kind) VALUES ('watch-summary:other', ?, 501, 'summary')", Math.floor((hour0 + HOUR) / HOUR)));
    at(hour0 + HOUR + 60_000);
    await settle(chat);
    expect(textsTo(chat)).toHaveLength(WATCH_SINGLES);
    at(hour0 + 2 * HOUR + 60_000);
    await settle(chat);
    expect(textsTo(chat)[WATCH_SINGLES]).toMatch(/另有 2 个/);
  });

  it("holds, and goes on watching, where GitHub holds it off with its rate limit", async () => {
    const chat = newChat();
    await watch(chat, "acme/site");
    const one = opened("acme/site", "issue");
    world.rateLimited = true;
    await signed(one.event, one.payload);
    await settle(chat);
    expect(textsTo(chat)).toEqual([]);
    expect((await registry().repoWatches(TENANT, chat)).map((each: any) => each.status)).toEqual(["active", "active"]);
    world.rateLimited = false;
    await nudge(chat);
    await settle(chat);
    expect(textsTo(chat)).toEqual([expect.stringContaining(one.item.title)]);
  });
});

describe("offered, and answered, by what the chat may do", () => {
  it("is offered in a group of the tenant's chat app, whether or not anyone there may act on GitHub as themselves", async () => {
    const client = (env as any).GITHUB_CLIENT_ID;
    delete (env as any).GITHUB_CLIENT_ID;
    try {
      expect(await githubConnector.offers!(env as any, { data: { group: true, origin: { app_id: APP } } } as any)).toContain("github_watch_repo");
      expect(await githubConnector.offers!(env as any, { data: { direct: true, origin: { app_id: APP } } } as any)).not.toContain("github_watch_repo");
    } finally {
      (env as any).GITHUB_CLIENT_ID = client;
    }
  });

  it("is set through a repository's own webhook where the App's installation does not take the events", async () => {
    world.appEvents = ["issue_comment"];
    const chat = newChat();
    const { webhook_secret } = await registry().linkGithubRepo("acme/site", TENANT);
    await signed("ping", { zen: "z", hook: { id: 2, active: true, events: ["issues", "pull_request"] }, repository: { id: 501, full_name: "Acme/site" } }, webhook_secret);
    expect((await watch(chat, "acme/site")).ok).toBe(true);
  });

  it("says the same on stopping a repository not anyone may read, whether or not the chat was watching it", async () => {
    const chat = newChat();
    await registry().linkChatRepo(TENANT, chat, "acme/core", { repo_id: 502, installation: INSTALLATION, app_id: APP, tenant_key: ORG });
    await watch(chat, "acme/core");
    await registry().unlinkChatRepo(TENANT, chat, "acme/core");
    const stop = (name: string) => githubWatchRepo.run(context(chat, `@bot 不再关注 ${name}`), { action: "unwatch", repository: name, kinds: null }) as Promise<any>;
    const was = await stop("acme/core");
    const never = await stop("acme/vault");
    expect(JSON.stringify(was).replace("acme/core", "X")).toBe(JSON.stringify(never).replace("acme/vault", "X"));
    expect((await registry().repoWatches(TENANT, chat)).map((each: any) => each.status)).toEqual(["ended", "ended"]);
  });

  it("answers alike, to watch and to stop, for every name this chat has not been shown it may see, and changes nothing", async () => {
    const chat = newChat();
    const ask = (action: string, name: string) => githubWatchRepo.run(context(chat, `@bot 关注 ${name}`), { action, repository: name, kinds: null });
    const answers: unknown[] = [];
    for (const action of ["watch", "unwatch"]) {
      answers.push(await ask(action, "acme/no-such-repo"));
      answers.push(await ask(action, "acme/vault"));
      world.githubDown = true;
      answers.push(await ask(action, "acme/site"));
      world.githubDown = false;
      world.rateLimited = true;
      answers.push(await ask(action, "acme/site"));
      world.rateLimited = false;
      world.chatsDown = true;
      answers.push(await ask(action, "acme/site"));
      world.chatsDown = false;
    }
    expect(new Set(answers.map((each) => JSON.stringify(each).replace(/acme\/[\w-]+/g, "X"))).size).toBe(1);
    expect(await registry().repoWatches(TENANT, chat)).toEqual([]);
  });
});

describe("taking a link away in a browser, after its number was worked out", () => {
  it("is refused for a link whose number was worked out, and goes for one GitHub bore out", async () => {
    const inferred = newChat();
    await registry().linkChatRepo(TENANT, inferred, "acme/core", { app_id: APP, tenant_key: ORG });
    // (Asked for before the number was worked out, as an invitation from before this change was.)
    const before = `b${"y".repeat(44)}${chats}`;
    await registry().inviteChatLink(before, "unlink", TENANT, inferred, "acme/core", { app_id: APP, tenant_key: ORG, chat_name: "team" });
    await watch(inferred, "acme/core");
    expect((await registry().chatRepos(TENANT, inferred))[0]).toMatchObject({ repo_id_source: "inferred" });
    expect(await judged(env as any, (await registry().chatLinkInvitation(before))!, "ghu_admin")).toBe("link_changed");
    const verified = newChat();
    await registry().linkChatRepo(TENANT, verified, "acme/core", { repo_id: 502, installation: INSTALLATION, app_id: APP, tenant_key: ORG });
    const asked = `c${"z".repeat(44)}${chats}`;
    await registry().inviteChatLink(asked, "unlink", TENANT, verified, "acme/core", { app_id: APP, tenant_key: ORG, chat_name: "team" });
    expect(await judged(env as any, (await registry().chatLinkInvitation(asked))!, "ghu_admin")).toMatchObject({ repo_id: 502 });
  });
});
describe("independent review of notification delivery timing", () => {
  let edge: number;
  beforeEach(() => {
    edge = (Math.floor(Date.now() / HOUR) + 2) * HOUR;
    vi.useFakeTimers({ now: edge - 30_000, toFake: ["Date"] });
  });
  afterEach(() => vi.useRealTimers());
  const nudge = async (chat: string) => runInDurableObject(brainOf(chat), async (_o, state) => state.storage.sql.exec("UPDATE outbox SET next_at = 0 WHERE status = 'pending'"));
  function advanceDuringObjectLookup(to: number) {
    const current = globalThis.fetch;
    let advanced = false;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (!advanced && /\/repositories\/\d+\/issues\/\d+$/.test(url.pathname)) {
        advanced = true;
        vi.setSystemTime(to);
      }
      return current(input, init);
    });
  }
  it("counts a notice that crossed the hour during the object lookup in its sending hour", async () => {
    const chat = newChat();
    await watch(chat, "acme/site");
    vi.setSystemTime(edge - 500);
    const first = opened("acme/site","issue");
    await signed(first.event, first.payload);
    advanceDuringObjectLookup(edge + 500);
    await settle(chat);
    expect(Date.now()).toBe(edge + 500);
    expect(textsTo(chat)).toHaveLength(1);
    for (let i = 0; i < 9; i++) {
      const next = opened("acme/site","issue");
      await signed(next.event,next.payload);
    }
    await settle(chat);
    expect(textsTo(chat)).toHaveLength(9);
  });
  it("does not repeat a notice when its retry crosses the channel dedupe deadline during lookup", async () => {
    const chat = newChat();
    await watch(chat, "acme/site");
    vi.setSystemTime(edge);
    const first = opened("acme/site","issue");
    await signed(first.event,first.payload);
    world.loseAnswers = true;
    await settle(chat);
    expect(textsTo(chat)).toHaveLength(1);
    world.loseAnswers = false;
    vi.setSystemTime(edge + HOUR - 500);
    advanceDuringObjectLookup(edge + HOUR + 500);
    await nudge(chat);
    await settle(chat);
    expect(Date.now()).toBe(edge + HOUR + 500);
    expect(textsTo(chat)).toHaveLength(1);
  });
  it("does not repeat a summary when its retry crosses the channel dedupe deadline while the repository is read", async () => {
    const chat = newChat();
    await watch(chat, "acme/site");
    vi.setSystemTime(edge + 60_000);
    for (const each of Array.from({ length: WATCH_SINGLES + 2 }, () => opened("acme/site", "issue"))) await signed(each.event, each.payload);
    await settle(chat);
    vi.setSystemTime(edge + HOUR + 60_000);
    world.loseAnswers = true;
    await settle(chat);
    world.loseAnswers = false;
    expect(textsTo(chat).filter((text) => /另有 2 个/.test(text))).toHaveLength(1);
    vi.setSystemTime(edge + 2 * HOUR + 60_000 - 500);
    const current = globalThis.fetch;
    let advanced = false;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!advanced && /\/repositories\/\d+$/.test(new URL(input instanceof Request ? input.url : input.toString()).pathname)) {
        advanced = true;
        vi.setSystemTime(edge + 2 * HOUR + 60_000 + 500);
      }
      return current(input, init);
    });
    await nudge(chat);
    await settle(chat);
    expect(advanced).toBe(true);
    expect(textsTo(chat).filter((text) => /另有 2 个/.test(text))).toHaveLength(1);
  });

  it("marks an expired summary terminal even if the upstream is still down on day two", async () => {
    const chat = newChat();
    await watch(chat, "acme/site");
    vi.setSystemTime(edge);
    const first = opened("acme/site","issue");
    await signed(first.event,first.payload);
    world.githubDown = true;
    await settle(chat);
    vi.setSystemTime(edge + 2 * HOUR);
    await nudge(chat);
    await settle(chat);
    vi.setSystemTime(edge + 3 * HOUR);
    await settle(chat);
    vi.setSystemTime(edge + 25 * HOUR);
    await nudge(chat);
    await settle(chat);
    const pending = await runInDurableObject(brainOf(chat), async (_o, state) => state.storage.sql.exec("SELECT status FROM outbox WHERE idem LIKE 'watch-summary:%'").toArray().map(row => row.status));
    expect(pending).not.toContain("pending");
  });
});describe("independent followup on the delivery clock", () => {
  let edge: number;
  beforeEach(() => {
    edge = (Math.floor(Date.now() / HOUR) + 2) * HOUR;
    vi.useFakeTimers({ now: edge - 30_000, toFake: ["Date"] });
  });
  afterEach(() => vi.useRealTimers());
  it("uses the local retry deadline when the source clock is two seconds ahead", async () => {
    const chat = newChat();
    await watch(chat, "acme/site");
    vi.setSystemTime(edge);
    const first = opened("acme/site", "issue", {}, edge + 2_000);
    await signed(first.event, first.payload);
    world.loseAnswers = true;
    await settle(chat);
    expect(textsTo(chat)).toHaveLength(1);
    world.loseAnswers = false;
    vi.setSystemTime(edge + HOUR + 1_000);
    await settle(chat);
    expect(textsTo(chat)).toHaveLength(1);
  });
  it("drops a summary whose items expire during a successful repository lookup", async () => {
    const chat = newChat();
    await watch(chat, "acme/site");
    vi.setSystemTime(edge);
    for (const each of Array.from({length: WATCH_SINGLES + 2}, () => opened("acme/site", "issue"))) await signed(each.event, each.payload);
    await settle(chat);
    expect(textsTo(chat)).toHaveLength(WATCH_SINGLES);
    vi.setSystemTime(edge + 24 * HOUR - 500);
    const fetchBefore = globalThis.fetch;
    let moved = false;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!moved && /\/repositories\/\d+$/.test(new URL(input instanceof Request ? input.url : input.toString()).pathname)) {
        moved = true;
        vi.setSystemTime(edge + 24 * HOUR + 500);
      }
      return fetchBefore(input, init);
    });
    await settle(chat);
    expect(moved).toBe(true);
    expect(textsTo(chat)).toHaveLength(WATCH_SINGLES);
    const waiting = await runInDurableObject(brainOf(chat), async (_o, state) => state.storage.sql.exec("SELECT COUNT(*) AS n FROM outbox WHERE idem LIKE 'watch-summary:%' AND status = 'pending'").one().n);
    expect(waiting).toBe(0);
  });
});

describe("after a review of #204 at 5dd3e1f", () => {
  it("keeps nothing of a private repository's words once they are sent, nor shows them to an operator", async () => {
    const chat = newChat();
    await registry().linkChatRepo(TENANT, chat, "acme/core", { repo_id: 502, installation: INSTALLATION, app_id: APP, tenant_key: ORG });
    await watch(chat, "acme/core");
    const { item, event, payload } = opened("acme/core", "issue", { title: "内部安全问题 X" });
    await signed(event, payload);
    await settle(chat);
    expect(textsTo(chat)).toEqual([expect.stringContaining(item.title)]);
    const kept = await runInDurableObject(brainOf(chat), async (_o, state) => state.storage.sql.exec("SELECT private, text FROM outbox WHERE idem LIKE 'watch:%'").toArray());
    expect(kept).toEqual([{ private: 1, text: "" }]);
    const shown = JSON.stringify(await brainOf(chat).inspect());
    expect(shown).not.toContain("acme/core");
    expect(shown).not.toContain("内部安全问题");
  });

  it("keeps the system's other words of a linked repository as private as these", async () => {
    const chat = newChat();
    await runInDurableObject(brainOf(chat), async (_o, state) => state.storage.sql.exec("INSERT INTO sessions (id, session_key, created_at, updated_at) VALUES ('s_link', 'link', 0, 0)"));
    await brainOf(chat).announce("link", "chat-link:x", "这个群绑定了 GitHub 仓库 acme/core", { connector: "feishu", app_id: APP, chat_id: chat });
    expect(await runInDurableObject(brainOf(chat), async (_o, state) => state.storage.sql.exec("SELECT private FROM outbox WHERE idem = 'announce:chat-link:x'").one().private)).toBe(1);
  });

  it("stops watching a repository by its new name once it was renamed, and says so only where something was stopped", async () => {
    const chat = newChat();
    world.repos.set("acme/old", { id: 505, full_name: "acme/old", private: false, owner: 7, created_at: iso(0), installation: INSTALLATION });
    await watch(chat, "acme/old");
    world.repos.get("acme/old")!.full_name = "acme/new";
    const stop = (name: string) => githubWatchRepo.run(context(chat, `@bot 不再关注 ${name}`), { action: "unwatch", repository: name, kinds: null }) as Promise<any>;
    const stopped = await stop("acme/new");
    expect(await registry().repoWatches(TENANT, chat)).toEqual([]);
    const again = await stop("acme/new");
    expect(stopped.note).not.toBe(again.note);
  });

  it("asks about the chat once to list what it watches, and says nothing where the bot is no longer there", async () => {
    const chat = newChat();
    for (const name of ["acme/site", "acme/l1", "acme/l2"]) {
      if (!world.repos.has(name)) world.repos.set(name, { id: 800 + name.length, full_name: name, private: false, owner: 7, created_at: iso(0), installation: INSTALLATION });
      await watch(chat, name);
    }
    world.chatAsks = 0;
    await runInDurableObject(brainOf(chat), async (agent: any) => agent.listRepoWatches("call_once", { connector: "feishu", app_id: APP, chat }));
    await settle(chat);
    expect(textsTo(chat)).toHaveLength(1);
    expect(world.chatAsks).toBeLessThanOrEqual(2);
    world.left.add(chat);
    await runInDurableObject(brainOf(chat), async (agent: any) => agent.listRepoWatches("call_gone", { connector: "feishu", app_id: APP, chat }));
    await settle(chat);
    expect(textsTo(chat)).toHaveLength(1);
  });

  it("hands what was opened only to the chats that watch that kind", async () => {
    const chat = newChat();
    await watch(chat, "acme/site", ["pr"]);
    const { event, payload } = opened("acme/site", "issue");
    await signed(event, payload);
    await settle(chat);
    expect(await runInDurableObject(brainOf(chat), async (_o, state) => state.storage.sql.exec("SELECT COUNT(*) AS n FROM outbox").one().n)).toBe(0);
  });
});

describe("after the review of #204 at 5d82e75", () => {
  const stop = (chat: string, name: string) => githubWatchRepo.run(context(chat, `@bot 不再关注 ${name}`), { action: "unwatch", repository: name, kinds: null }) as Promise<any>;

  it("stops only the repository the name means now, where its old name has gone to another one the chat watches too", async () => {
    const chat = newChat();
    world.repos.set("acme/was", { id: 511, full_name: "acme/was", private: false, owner: 7, created_at: iso(0), installation: INSTALLATION });
    await watch(chat, "acme/was");
    world.repos.get("acme/was")!.full_name = "acme/now";
    world.repos.set("acme/was2", { id: 512, full_name: "acme/was", private: false, owner: 7, created_at: iso(0), installation: INSTALLATION });
    await watch(chat, "acme/was");
    // (Asked by the old name, which now means the other repository: that one is stopped, the renamed one is not.)
    await stop(chat, "acme/was");
    expect([...new Set((await registry().repoWatches(TENANT, chat)).map((each: any) => each.repo_id))]).toEqual([511]);
  });

  it("stops nothing, and says so, where what the name means cannot be found out", async () => {
    const chat = newChat();
    world.repos.set("acme/gone1", { id: 513, full_name: "acme/gone1", private: false, owner: 7, created_at: iso(0), installation: INSTALLATION });
    await watch(chat, "acme/gone1");
    world.githubDown = true;
    const answer = await stop(chat, "acme/gone1");
    expect(answer.ok).not.toBe(true);
    expect(answer.error).toMatch(/cannot be made out from here just now/);
    expect(await registry().repoWatches(TENANT, chat)).toHaveLength(2);
  });

  it("withholds what was said of an earlier failed attempt at such words still being tried, and still sends them", async () => {
    const chat = newChat();
    const { migrate } = await import("../src/brain/schema");
    const target = JSON.stringify({ connector: "feishu", address: { app_id: APP, chat_id: chat } });
    const kept = await runInDurableObject(brainOf(chat), async (_o, state) => {
      const sql = state.storage.sql;
      sql.exec("INSERT INTO outbox (idem, target, text, status, next_at, created_at, private, attempts, error) VALUES ('announce:chat-link:p', ?, '这个群绑定了 GitHub 仓库 acme/core', 'pending', 12345, 0, 0, 2, 'Feishu returned 500: 这个群绑定了 GitHub 仓库 acme/core')", target);
      sql.exec("UPDATE meta SET value = '54' WHERE key = 'schema_version'");
      migrate(state.storage);
      return sql.exec("SELECT private, text, attempts, next_at, error FROM outbox WHERE idem = 'announce:chat-link:p'").one();
    });
    expect(kept).toEqual({ private: 1, text: "这个群绑定了 GitHub 仓库 acme/core", attempts: 2, next_at: 12345, error: "delivery failed; the details are not kept" });
    await runInDurableObject(brainOf(chat), async (_o, state) => state.storage.setAlarm(Date.now()));
    await settle(chat);
    expect(textsTo(chat)).toEqual(["这个群绑定了 GitHub 仓库 acme/core"]);
  });

  it("marks the connector's words of a chat's link kept before this as private: those still to go keep their words, the rest lose them", async () => {
    const chat = newChat();
    const { migrate } = await import("../src/brain/schema");
    const target = JSON.stringify({ connector: "feishu", address: { app_id: APP, chat_id: chat } });
    const kept = await runInDurableObject(brainOf(chat), async (_o, state) => {
      const sql = state.storage.sql;
      sql.exec("INSERT INTO outbox (idem, target, text, status, next_at, created_at, private) VALUES ('announce:chat-link:a', ?, '这个群绑定了 GitHub 仓库 acme/core', 'pending', 0, 0, 0), ('announce:chat-link:b', ?, '这个群与 GitHub 仓库 acme/core 的绑定被解除了', 'sent', 0, 0, 0), ('announce:chat-link:c', ?, '这个群绑定了 GitHub 仓库 acme/core', 'dead', 0, 0, 0)", target, target, target);
      sql.exec("UPDATE outbox SET error = 'Feishu returned 400 code 1: 这个群绑定了 GitHub 仓库 acme/core' WHERE idem = 'announce:chat-link:c'");
      sql.exec("UPDATE meta SET value = '54' WHERE key = 'schema_version'");
      migrate(state.storage);
      return sql.exec("SELECT idem, private, text, error FROM outbox WHERE idem LIKE 'announce:%' ORDER BY idem").toArray();
    });
    expect(kept).toEqual([
      { idem: "announce:chat-link:a", private: 1, text: "这个群绑定了 GitHub 仓库 acme/core", error: null },
      { idem: "announce:chat-link:b", private: 1, text: "", error: null },
      { idem: "announce:chat-link:c", private: 1, text: "", error: "delivery failed; the details are not kept" },
    ]);
  });
});

describe("a watch that waits for GitHub's events to be turned on (#223)", () => {
  const OPS = "ou_ops";
  /** The registry's own work done now: what is due of it (re-checks, words to hand on, cards). */
  const registryNow = async (times = 4) => {
    for (let i = 0; i < times; i++) await runDurableObjectAlarm(registry());
  };
  /** Each installation's next look made due now, as a webhook or the time would. */
  const dueNow = () => runInDurableObject(registry(), async (_o, state) => void state.storage.sql.exec("UPDATE installation_checks SET next_at = 0"));
  const rows = async (chat: string) => (await registry().repoWatches(TENANT, chat)).map((each: any) => `${each.repo}:${each.kind}:${each.status}`).sort();
  const settleAll = async (...chats: string[]) => {
    await registryNow();
    await settle(...chats);
    await registryNow();
    await settle(...chats);
  };
  const lacking = () => {
    world.appEvents = ["issue_comment"];
    world.appLevel = { ...world.appLevel, events: ["issue_comment"] };
  };
  const ticked = () => {
    world.appEvents = ["issues", "pull_request", "issue_comment"];
    world.appLevel = { ...world.appLevel, events: ["issues", "pull_request", "issue_comment"] };
  };
  const installationEvent = (action: string, delivery?: string) => signed("installation", { action, installation: { id: Number(INSTALLATION) }, sender: { id: 1, login: "acme-owner" } }, undefined, delivery);
  // (Each test by itself: what earlier ones left waiting, to be looked at, said or shown, is gone, and the last look long ago.)
  beforeEach(async () => {
    await runInDurableObject(registry(), async (_o, state) => {
      for (const table of ["installation_checks", "watch_notices", "setup_cards", "github_deliveries"]) state.storage.sql.exec(`DELETE FROM ${table}`);
      state.storage.sql.exec("DELETE FROM chat_repo_watches WHERE status = 'waiting'");
    });
  });
  afterEach(async () => {
    await registry().setOperatorContacts([]);
  });

  it("capability guidance polls a quiet installation, edits the same private card, and keeps a transient failure unknown", async () => {
    (env as any).GITHUB_CAPABILITY_GUIDANCE = "1";
    try {
      // Begin with an existing installation that has never been enrolled on this rollout.
      await registry().githubSetupVersion(TENANT, INSTALLATION);
      await runInDurableObject(registry(), (_, state) => {
        state.storage.sql.exec("DELETE FROM capability_uses; DELETE FROM capability_installations; DELETE FROM capability_watch_gaps");
      });
      const ops = "ou_guidance_ops";
      await registry().setOperatorContacts([{connector:"feishu",app_id:APP,open_id:ops}]);
      const target = {tenant:TENANT,installation:INSTALLATION,repo:"acme/board",id:505};
      world.appEvents = ["issue_comment","pull_request"];
      world.appLevel.events = [...world.appEvents];
      world.installPermissions.pull_requests = "read";
      const look = async () => {
        forgetAppSetup();
        await registry().scheduleGithubSetup();
        await runInDurableObject(registry(),async(o,state) => {
          state.storage.sql.exec("UPDATE capability_installations SET next_at=0");
          await o.alarm();
        });
      };
      // The old installation is enrolled by the cron. No webhook or new watch/request.
      await look();
      expect(textsTo(ops)).toHaveLength(1);
      expect(textsTo(ops)[0]).toContain("Subscribe to events → Issues");
      expect(textsTo(ops)[0]).not.toMatch(/acme\/board|ou_|oc_|installation[s]?\/88/);
      const baseline = await registry().githubSetupFor(target,["mention.issue","push","review"]);
      expect(baseline["mention.issue"].state).toBe("operator");
      expect(baseline.push.state).toBe("ready");
      expect(baseline.review.state).toBe("installation_owner");
      expect(await registry().githubSetupFor({...target,tenant:"elsewhere"},["review"])).toEqual({});
      await look(); await look();
      expect(textsTo(ops)).toHaveLength(1);
      world.appDown = true;
      expect((await registry().githubSetupFor(target,["mention.issue"]))["mention.issue"].state).toBe("unknown");
      world.appDown = false;
      world.appLevel.events = world.appEvents = ["issues","pull_request","issue_comment","pull_request_review_comment"];
      world.installPermissions.pull_requests = "write";
      await look();
      expect(textsTo(ops)).toHaveLength(1);
      expect([...world.patched.values()].some(s => s.includes("本次待办已结束"))).toBe(true);
      expect((await registry().githubSetupFor(target,["review"])).review.state).toBe("ready");
    } finally { delete (env as any).GITHUB_CAPABILITY_GUIDANCE; }
  });

  it("activates a pre-guidance waiting row once without a webhook or a new watch version", async () => {
    lacking();
    const chat = newChat();
    await watch(chat, "acme/board", ["issue"]);
    await settleAll(chat);
    const [before] = await registry().repoWatches(TENANT, chat);
    expect(before.status).toBe("waiting");
    const former = (env as any).GITHUB_CAPABILITY_GUIDANCE;
    try {
      (env as any).GITHUB_CAPABILITY_GUIDANCE = "1";
      ticked();
      await dueNow();
      await settleAll(chat);
      const [after] = await registry().repoWatches(TENANT, chat);
      expect(after).toMatchObject({ watch_id: before.watch_id, status: "active" });
      await dueNow();
      await settleAll(chat);
      expect(textsTo(chat).filter(text => text.includes("已开始关注"))).toHaveLength(1);
    } finally {
      (env as any).GITHUB_CAPABILITY_GUIDANCE = former;
    }
  });

  it("waits where the App is not sent the events, says in the chat what is missing and who can turn it on, and starts by itself once they are", async () => {
    lacking();
    const chat = newChat();
    const answer = await watch(chat, "acme/board");
    // (The tool's own answer names nothing of what is missing: that is said by the system, looked at as it is sent.)
    expect(answer.ok).toBe(true);
    expect(answer.note).not.toMatch(/Issues|Pull requests|acme-ops|settings/);
    expect(await rows(chat)).toEqual(["acme/board:issue:waiting", "acme/board:pr:waiting"]);
    await settleAll(chat);
    const [waiting] = textsTo(chat);
    expect(waiting).toMatch(/Issues/);
    expect(waiting).toMatch(/部署/);
    // (The settings link whole, on a line of its own: not broken as outside words are.)
    expect(waiting.split("\n")).toContain("https://github.com/organizations/acme-ops/settings/apps/watch-app");
    expect(waiting).not.toMatch(/已通知部署方/);
    ticked();
    expect((await installationEvent("new_permissions_accepted")).status).toBe(202);
    await settleAll(chat);
    expect(await rows(chat)).toEqual(["acme/board:issue:active", "acme/board:pr:active"]);
    expect(textsTo(chat).at(-1)).toMatch(/已开始关注 acme\/board/);
    const { item, event, payload } = opened("acme/board", "issue");
    await signed(event, payload);
    await settle(chat);
    expect(textsTo(chat).at(-1)).toContain(`https://github.com/acme/board/issues/${item.number}`);
  });

  it("puts a card before the operator once for each App and gap, with no chat or repository named, and says it was told only once it was", async () => {
    lacking();
    await registry().setOperatorContacts([{ connector: "feishu", app_id: APP, open_id: OPS }]);
    const [one, two] = [newChat(), newChat()];
    await watch(one, "acme/board");
    await settleAll(one);
    const cards = () => world.sent.filter((each) => each.to === OPS);
    expect(cards()).toHaveLength(1);
    expect(cards()[0].text).toMatch(/Issues/);
    expect(cards()[0].text).toContain("https://github.com/organizations/acme-ops/settings/apps/watch-app");
    expect(cards()[0].text).toMatch(/1 个群在等/);
    expect(cards()[0].text).not.toMatch(/acme\/board|oc_w/i);
    await watch(two, "acme/board");
    await settleAll(one, two);
    expect(cards()).toHaveLength(1);
    expect(textsTo(two).at(-1)).toMatch(/已通知部署方/);
    expect([...world.patched.values()].at(-1)).toMatch(/2 个群在等/);
    ticked();
    await installationEvent("new_permissions_accepted");
    await settleAll(one, two);
    expect([...world.patched.values()].at(-1)).toMatch(/已生效/);
  });

  it("goes on saying the issues of a private repository it may read, while only the pull requests wait for their read right (review of v3, 3)", async () => {
    world.installPermissions = { issues: "read", metadata: "read" };
    const chat = newChat();
    await registry().linkChatRepo(TENANT, chat, "acme/core", { repo_id: 502, installation: INSTALLATION, app_id: APP, tenant_key: ORG });
    // (From the name as the person wrote it, as anyone asks.)
    expect((await watch(chat, "acme/core")).ok).toBe(true);
    expect(await rows(chat)).toEqual(["acme/core:issue:active", "acme/core:pr:waiting"]);
    await settleAll(chat);
    // (The App asks for it: the installation's owner is to accept it, on the installation's own page.)
    expect(textsTo(chat).at(-1)).toContain(`https://github.com/organizations/acme/settings/installations/${INSTALLATION}`);
    const issue = opened("acme/core", "issue");
    await signed(issue.event, issue.payload);
    await settle(chat);
    expect(textsTo(chat).at(-1)).toContain(`/issues/${issue.item.number}`);
    world.installPermissions = { issues: "read", pull_requests: "read", metadata: "read" };
    await installationEvent("new_permissions_accepted");
    await settleAll(chat);
    expect(await rows(chat)).toEqual(["acme/core:issue:active", "acme/core:pr:active"]);
    expect(textsTo(chat).at(-1)).toMatch(/已开始关注 acme\/core 的 PR/);
    const pr = opened("acme/core", "pr");
    await signed(pr.event, pr.payload);
    const again = opened("acme/core", "issue");
    await signed(again.event, again.payload);
    await settle(chat);
    expect(textsTo(chat).slice(-2).join("\n")).toContain(`/pull/${pr.item.number}`);
    expect(textsTo(chat).slice(-2).join("\n")).toContain(`/issues/${again.item.number}`);
  });

  it("says nothing of a private repository's setup once the chat may no longer see it, and holds what it cannot find out (review of v3, 1)", async () => {
    world.installPermissions = { issues: "read", metadata: "read" };
    const chat = newChat();
    await registry().linkChatRepo(TENANT, chat, "acme/core", { repo_id: 502, installation: INSTALLATION, app_id: APP, tenant_key: ORG });
    await watch(chat, "acme/core", ["pr"]);
    // Not found out just now: nothing said, and the words wait.
    world.chatsDown = true;
    await settleAll(chat);
    expect(textsTo(chat)).toEqual([]);
    world.chatsDown = false;
    // Unlinked before they could be said: nothing of the installation, its account or its page.
    await registry().unlinkChatRepo(TENANT, chat, "acme/core");
    await settleAll(chat);
    expect(textsTo(chat).join("\n")).not.toMatch(/installations|acme\/settings|Pull requests/);
  });

  it("tells a chat its wait ran out though no row of it is left, and lets go of words of a watch stopped and set again, in the same millisecond too (review of v3, 2)", async () => {
    lacking();
    const chat = newChat();
    await watch(chat, "acme/board", ["issue"]);
    await settleAll(chat);
    // The wait runs out: its row goes, and the chat is still told.
    await runInDurableObject(registry(), async (_o, state) => void state.storage.sql.exec("UPDATE chat_repo_watches SET until = 1 WHERE status = 'waiting'"));
    await settleAll(chat);
    expect(await rows(chat)).toEqual([]);
    expect(textsTo(chat).at(-1)).toMatch(/不再等/);
    // Set again: what is still to be said of the earlier one is let go.
    const other = newChat();
    await watch(other, "acme/board", ["issue"]);
    await runInDurableObject(registry(), async (_o, state) => void state.storage.sql.exec("UPDATE chat_repo_watches SET until = 1 WHERE status = 'waiting' AND chat = ?", other));
    await registryNow(1);
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now);
    await watch(other, "acme/board", ["issue"]);
    await githubWatchRepo.run(context(other, "@bot 别再提醒 acme/board 了"), { action: "unwatch", repository: "acme/board", kinds: null });
    await watch(other, "acme/board", ["issue"]);
    vi.restoreAllMocks();
    await settleAll(other);
    expect(textsTo(other).filter((each) => /不再等/.test(each))).toEqual([]);
    expect(await rows(other)).toEqual(["acme/board:issue:waiting"]);
  });

  it("keeps an issue watch as it is when the pull requests are added, takes it away when only they are asked for, and lengthens the wait only for a new request (review of v3, 4)", async () => {
    const chat = newChat();
    await watch(chat, "acme/board", ["issue"]);
    const before = (await registry().repoWatches(TENANT, chat))[0].enabled_at;
    lacking();
    world.appEvents = ["issues", "issue_comment"];
    world.appLevel = { ...world.appLevel, events: ["issues", "issue_comment"] };
    await watch(chat, "acme/board", ["issue", "pr"]);
    const kept = await registry().repoWatches(TENANT, chat);
    expect(kept.map((each: any) => `${each.kind}:${each.status}`)).toEqual(["issue:active", "pr:waiting"]);
    expect(kept[0].enabled_at).toBe(before);
    const until = async () => (await runInDurableObject(registry(), async (_o, state) => state.storage.sql.exec("SELECT until FROM chat_repo_watches WHERE chat = ? AND kind = 'pr'", chat).one().until)) as number;
    const first = await until();
    // The same call made again (the run was interrupted): the wait is not made longer.
    const call = context(chat, "@bot 关注一下 acme/board 的新 issue 和 PR");
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
    await githubWatchRepo.run(call, { action: "watch", repository: "acme/board", kinds: ["issue", "pr"], updates: [] });
    const once = await until();
    await githubWatchRepo.run(call, { action: "watch", repository: "acme/board", kinds: ["issue", "pr"], updates: [] });
    expect(await until()).toBe(once);
    vi.restoreAllMocks();
    expect(once).toBeGreaterThan(first);
    // Only the pull requests: the issues are no longer watched.
    await watch(chat, "acme/board", ["pr"]);
    expect(await rows(chat)).toEqual(["acme/board:pr:waiting"]);
  });

  it("says only that the wait ran out where the last look could not find out how the installation stands", async () => {
    lacking();
    const chat = newChat();
    await watch(chat, "acme/board", ["issue"]);
    await settleAll(chat);
    world.githubDown = true;
    await dueNow();
    await registryNow(1);
    world.githubDown = false;
    await runInDurableObject(registry(), async (_o, state) => void state.storage.sql.exec("UPDATE chat_repo_watches SET until = 1 WHERE status = 'waiting'"));
    await settleAll(chat);
    expect(textsTo(chat).at(-1)).toMatch(/不再等/);
    expect(textsTo(chat).at(-1)).not.toMatch(/Issues/);
  });

  it("looks again once for each delivery, once for every chat waiting on the installation, and ends the wait where the installation is gone", async () => {
    lacking();
    const chats = [newChat(), newChat(), newChat()];
    for (const chat of chats) await watch(chat, "acme/board");
    await settleAll(...chats);
    const looks = () => world.asked.filter((each) => each === `GET /app/installations/${INSTALLATION}`).length;
    const before = looks();
    const delivery = crypto.randomUUID();
    await installationEvent("new_permissions_accepted", delivery);
    await installationEvent("new_permissions_accepted", delivery);
    await registryNow();
    expect(looks() - before).toBe(1);
    // Kept waiting through a suspension, and through what cannot be found out.
    world.suspended = true;
    await installationEvent("suspend");
    await registryNow();
    expect(await rows(chats[0])).toEqual(["acme/board:issue:waiting", "acme/board:pr:waiting"]);
    world.installationGone = true;
    await installationEvent("deleted");
    // (No sooner than ten seconds after the last look.)
    await dueNow();
    await settleAll(...chats);
    for (const chat of chats) {
      expect(await rows(chat)).toEqual([]);
      expect(textsTo(chat).at(-1)).toMatch(/没有设成/);
    }
  });

  it("does not start a watch whose repository its installation no longer covers, and keeps it waiting (review of 4c45f52, 1)", async () => {
    lacking();
    const chat = newChat();
    await watch(chat, "acme/board");
    await settleAll(chat);
    // Taken off the installation meanwhile: the App's word of it would not reach here, whatever it is sent.
    world.repos.get("acme/board")!.installation = undefined;
    ticked();
    await installationEvent("new_permissions_accepted");
    await settleAll(chat);
    expect(await rows(chat)).toEqual(["acme/board:issue:waiting", "acme/board:pr:waiting"]);
    expect(textsTo(chat).join("\n")).not.toMatch(/已开始关注/);
  });

  it("says a watch started once, though handing it to the chat failed at first (review of 4c45f52, 2)", async () => {
    lacking();
    const chat = newChat();
    await watch(chat, "acme/board", ["issue"]);
    await settleAll(chat);
    ticked();
    await installationEvent("new_permissions_accepted");
    // The chat's Brain cannot be reached as the watch starts: what is to be said of it is kept with the start, and said later.
    const real = (env as any).BRAIN.getByName.bind((env as any).BRAIN);
    const spy = vi.spyOn((env as any).BRAIN, "getByName").mockImplementation((name: unknown) => (String(name).endsWith(`:chat:${chat}`) ? { watchState: async () => { throw new Error("not reached"); } } : real(name)));
    await registryNow();
    spy.mockRestore();
    expect(await rows(chat)).toEqual(["acme/board:issue:active"]);
    await runInDurableObject(registry(), async (_o, state) => void state.storage.sql.exec("UPDATE watch_notices SET next_at = 0"));
    await settleAll(chat);
    expect(textsTo(chat).filter((each) => /已开始关注/.test(each))).toHaveLength(1);
  });

  it("says a kind's wait ran out though another kind of the repository is watched, and only of the kinds still waiting (review of 4c45f52, 3)", async () => {
    const chat = newChat();
    await watch(chat, "acme/board", ["issue"]);
    world.appEvents = ["issues", "issue_comment"];
    world.appLevel = { ...world.appLevel, events: ["issues", "issue_comment"] };
    await watch(chat, "acme/board", ["issue", "pr"]);
    await settleAll(chat);
    await runInDurableObject(registry(), async (_o, state) => void state.storage.sql.exec("UPDATE chat_repo_watches SET until = 1 WHERE status = 'waiting'"));
    await settleAll(chat);
    expect(textsTo(chat).at(-1)).toMatch(/PR/);
    expect(textsTo(chat).at(-1)).toMatch(/不再等/);
    // Both waiting, then only the pull requests wanted, before what is missing is said: it is said of them alone.
    const other = newChat();
    lacking();
    await watch(other, "acme/board");
    await watch(other, "acme/board", ["pr"]);
    await settleAll(other);
    const said = textsTo(other).find((each) => /最多等 7 天/.test(each));
    expect(said).toMatch(/的 PR，/);
    expect(said).not.toMatch(/issue/);
  });

  it("puts cards only before whoever is a contact now, and says the operator was told only of them (review of 4c45f52, 4)", async () => {
    lacking();
    await registry().setOperatorContacts([{ connector: "feishu", app_id: APP, open_id: OPS }]);
    const chat = newChat();
    await watch(chat, "acme/board");
    // Replaced before the card went: it goes to the new one only.
    await registry().setOperatorContacts([{ connector: "feishu", app_id: APP, open_id: "ou_ops2" }]);
    await settleAll(chat);
    expect(world.sent.filter((each) => each.to === OPS)).toHaveLength(0);
    expect(world.sent.filter((each) => each.to === "ou_ops2")).toHaveLength(1);
    // Nobody now: the chat is not told that anyone was.
    await registry().setOperatorContacts([]);
    const other = newChat();
    await watch(other, "acme/board");
    await settleAll(other);
    expect(textsTo(other).at(-1)).not.toMatch(/已通知部署方/);
    expect(textsTo(other).at(-1)).toMatch(/请转告/);
  });

  it("counts no chats on the card once it is done, and says when it looks again (review of 4c45f52, 5)", async () => {
    lacking();
    await registry().setOperatorContacts([{ connector: "feishu", app_id: APP, open_id: OPS }]);
    const chat = newChat();
    await watch(chat, "acme/board");
    await watch(chat, "acme/site2");
    await settleAll(chat);
    const card = world.sent.find((each) => each.to === OPS)!.text;
    expect(card).toMatch(/1 个群在等/);
    expect(card).toMatch(/下次自动检查/);
    ticked();
    await installationEvent("new_permissions_accepted");
    await settleAll(chat);
    const done = [...world.patched.values()].at(-1)!;
    expect(done).toMatch(/已生效/);
    expect(done).not.toMatch(/\d+ 个群/);
  });

  it("stops a chat's watches, waiting ones too, once it has people from outside in it, and says nothing late of them (#224)", async () => {
    world.installPermissions = { issues: "read", metadata: "read" };
    const chat = newChat();
    await registry().linkChatRepo(TENANT, chat, "acme/core", { repo_id: 502, installation: INSTALLATION, app_id: APP, tenant_key: ORG });
    await watch(chat, "acme/core");
    expect(await rows(chat)).toEqual(["acme/core:issue:active", "acme/core:pr:waiting"]);
    world.external.add(chat);
    await settleAll(chat);
    expect((await registry().repoWatches(TENANT, chat)).every((each: any) => each.status === "ended")).toBe(true);
    world.installPermissions = { issues: "read", pull_requests: "read", metadata: "read" };
    await installationEvent("new_permissions_accepted");
    await settleAll(chat);
    expect(textsTo(chat).join("\n")).not.toMatch(/已开始关注|最多等 7 天|installations/);
  });

  it("writes the card over once nobody waits, though the first try fails, and sends a new one for the same gap later (review of 4c45f52, 1)", async () => {
    lacking();
    await registry().setOperatorContacts([{ connector: "feishu", app_id: APP, open_id: OPS }]);
    const chat = newChat();
    await watch(chat, "acme/board");
    await settleAll(chat);
    expect(world.sent.filter((each) => each.to === OPS)).toHaveLength(1);
    world.patchDown = true;
    await githubWatchRepo.run(context(chat, "@bot 别再提醒 acme/board 了"), { action: "unwatch", repository: "acme/board", kinds: null });
    await registryNow();
    expect([...world.patched.values()].join("\n")).not.toMatch(/已无群在等/);
    world.patchDown = false;
    await runInDurableObject(registry(), async (_o, state) => void state.storage.sql.exec("UPDATE setup_cards SET next_at = 0"));
    await registryNow();
    expect([...world.patched.values()].at(-1)).toMatch(/已无群在等/);
    // Let go once it said so: another chat waiting on the same is told afresh, and the operator sent a new card.
    const other = newChat();
    await watch(other, "acme/board");
    await settleAll(other);
    expect(world.sent.filter((each) => each.to === OPS)).toHaveLength(2);
  });

  it("names no repository of a wait it can no longer see, and says nothing where the bot has left (review of 4c45f52, 2)", async () => {
    world.installPermissions = { issues: "read", metadata: "read" };
    const chat = newChat();
    await registry().linkChatRepo(TENANT, chat, "acme/core", { repo_id: 502, installation: INSTALLATION, app_id: APP, tenant_key: ORG });
    await watch(chat, "acme/core", ["pr"]);
    await settleAll(chat);
    await registry().unlinkChatRepo(TENANT, chat, "acme/core");
    await runInDurableObject(registry(), async (_o, state) => void state.storage.sql.exec("UPDATE chat_repo_watches SET until = 1 WHERE status = 'waiting'"));
    await settleAll(chat);
    expect(textsTo(chat).slice(1).join("\n")).not.toMatch(/acme\/core/);
    const gone = newChat();
    await registry().linkChatRepo(TENANT, gone, "acme/core", { repo_id: 502, installation: INSTALLATION, app_id: APP, tenant_key: ORG });
    await watch(gone, "acme/core", ["pr"]);
    world.left.add(gone);
    await runInDurableObject(registry(), async (_o, state) => void state.storage.sql.exec("UPDATE chat_repo_watches SET until = 1 WHERE status = 'waiting'"));
    await settleAll(gone);
    expect(textsTo(gone)).toEqual([]);
  });

  it("says each layer of what is missing apart, and puts before the operator only what the App itself lacks (review of 4c45f52, 3)", async () => {
    await registry().setOperatorContacts([{ connector: "feishu", app_id: APP, open_id: OPS }]);
    // The App asks for issues (this installation has not taken them up); it is not sent pull requests at all.
    world.appLevel = { ...world.appLevel, events: ["issues", "issue_comment"] };
    world.appEvents = ["issue_comment"];
    const chat = newChat();
    await watch(chat, "acme/board");
    await settleAll(chat);
    const said = textsTo(chat).at(-1)!;
    expect(said).toMatch(/Pull requests：已通知部署方/);
    expect(said).toMatch(/Issues：需要 acme 的 GitHub 所有者/);
    const card = world.sent.find((each) => each.to === OPS)!.text;
    expect(card).toMatch(/缺少 Pull requests 事件/);
    expect(card).not.toMatch(/Issues/);
  });

  it("tells the first chat the operator was told, where the card went out before its words did (review of 4c45f52, 4)", async () => {
    lacking();
    await registry().setOperatorContacts([{ connector: "feishu", app_id: APP, open_id: OPS }]);
    const chat = newChat();
    await watch(chat, "acme/board");
    await settleAll(chat);
    expect(textsTo(chat).at(-1)).toMatch(/已通知部署方/);
  });

  it("sets nothing where the App itself cannot be asked, rather than guess who can turn it on (review of 4c45f52, 6)", async () => {
    lacking();
    world.appDown = true;
    const chat = newChat();
    const answer = await watch(chat, "acme/board");
    expect(answer.error).toMatch(/could not be found out/);
    expect(await rows(chat)).toEqual([]);
  });

  it("leaves the back-off where it was for a look GitHub brought forward, and keeps no call that set nothing (review of 4c45f52, 7)", async () => {
    lacking();
    const chat = newChat();
    await watch(chat, "acme/board");
    const tries = () => runInDurableObject(registry(), async (_o, state) => state.storage.sql.exec("SELECT tries FROM installation_checks").one().tries as number);
    await installationEvent("new_permissions_accepted");
    await registryNow(1);
    await runInDurableObject(registry(), async (_o, state) => void state.storage.sql.exec("UPDATE installation_checks SET checked_at = 0"));
    await installationEvent("new_permissions_accepted");
    await registryNow(1);
    expect(await tries()).toBe(0);
    const full = newChat();
    for (let i = 0; i < 20; i++) {
      const name = `acme/fill${i}`;
      world.repos.set(name, { id: 900 + i, full_name: name, private: false, owner: 7, created_at: iso(0), installation: INSTALLATION });
      await watch(full, name);
    }
    const refused = context(full, "@bot 关注一下 acme/board 的新 issue 和 PR");
    expect(((await githubWatchRepo.run(refused, { action: "watch", repository: "acme/board", kinds: null, updates: [] })) as any).error).toMatch(/20/);
    expect(await runInDurableObject(registry(), async (_o, state) => state.storage.sql.exec("SELECT COUNT(*) AS n FROM watch_calls WHERE call = ?", refused.callId).one().n)).toBe(0);
  });

  it("watches each kind through whichever way GitHub's word of it reaches here, the App's or the repository's own webhook (review of 75fae5a, 1)", async () => {
    world.repos.set("acme/mixed", { id: 507, full_name: "acme/mixed", private: false, owner: 7, created_at: iso(0), installation: INSTALLATION });
    // The App is sent issues, not pull requests; the repository's own webhook is sent pull requests.
    world.appEvents = ["issues", "issue_comment"];
    world.appLevel = { ...world.appLevel, events: ["issues", "issue_comment"] };
    const { webhook_secret } = await registry().linkGithubRepo("acme/mixed", TENANT);
    await signed("ping", { zen: "z", hook: { id: 1, active: true, events: ["pull_request"] }, repository: { id: 507, full_name: "acme/mixed" } }, webhook_secret);
    const chat = newChat();
    expect((await watch(chat, "acme/mixed")).ok).toBe(true);
    expect(await rows(chat)).toEqual(["acme/mixed:issue:active", "acme/mixed:pr:active"]);
    const pr = opened("acme/mixed", "pr");
    delete (pr.payload as any).installation;
    expect((await signed(pr.event, pr.payload, webhook_secret)).status).toBe(202);
    const issue = opened("acme/mixed", "issue");
    await signed(issue.event, issue.payload);
    await settle(chat);
    expect(textsTo(chat).join("\n")).toContain(`/pull/${pr.item.number}`);
    expect(textsTo(chat).join("\n")).toContain(`/issues/${issue.item.number}`);
    // The pull requests alone: the same.
    const alone = newChat();
    await watch(alone, "acme/mixed", ["pr"]);
    expect(await rows(alone)).toEqual(["acme/mixed:pr:active"]);
  });

  it("says, of a wait narrowed to the pull requests, only what they lack, and that the operator was told of it (review of 75fae5a, 2)", async () => {
    lacking();
    await registry().setOperatorContacts([{ connector: "feishu", app_id: APP, open_id: OPS }]);
    const chat = newChat();
    await watch(chat, "acme/board");
    await watch(chat, "acme/board", ["pr"]);
    await settleAll(chat);
    const said = textsTo(chat).filter((each) => /最多等 7 天/.test(each));
    expect(said).toHaveLength(1);
    expect(said[0]).not.toMatch(/Issues|issue/);
    expect(said[0]).toMatch(/已通知部署方/);
    expect(said[0]).not.toMatch(/请转告/);
  });

  it("writes the card over as having taken effect however the wait ended in a start, also on a new request (review of 75fae5a, 3)", async () => {
    lacking();
    await registry().setOperatorContacts([{ connector: "feishu", app_id: APP, open_id: OPS }]);
    const chat = newChat();
    await watch(chat, "acme/board");
    await settleAll(chat);
    // Ticked, and nobody waits for the look: asked again, it starts there and then.
    ticked();
    forgetAppSetup();
    await watch(chat, "acme/board");
    await settleAll(chat);
    expect(await rows(chat)).toEqual(["acme/board:issue:active", "acme/board:pr:active"]);
    expect(textsTo(chat).filter((each) => /已开始关注/.test(each))).toHaveLength(1);
    expect([...world.patched.values()].at(-1)).toMatch(/已生效/);
  });

  it("keeps a card for a contact taken away and given back before anything was done of it (second outside review, 1)", async () => {
    lacking();
    await registry().setOperatorContacts([{ connector: "feishu", app_id: APP, open_id: OPS }]);
    const chat = newChat();
    await watch(chat, "acme/board");
    await settleAll(chat);
    await registry().setOperatorContacts([{ connector: "feishu", app_id: APP, open_id: "ou_ops2" }]);
    await registry().setOperatorContacts([{ connector: "feishu", app_id: APP, open_id: OPS }]);
    await registryNow();
    expect([...world.patched.values()].join("\n")).not.toMatch(/已改由其他联系人/);
    ticked();
    await installationEvent("new_permissions_accepted");
    await settleAll(chat);
    expect([...world.patched.values()].at(-1)).toMatch(/已生效/);
  });

  it("says, of a wait run out, only what the kinds it is still said of lacked (second outside review, 2)", async () => {
    world.appEvents = ["issue_comment"];
    world.appLevel = { ...world.appLevel, events: ["issues", "issue_comment"] };
    const chat = newChat();
    await watch(chat, "acme/board");
    await settleAll(chat);
    // Both run out; what is to be said of it waits, and meanwhile the issues are asked for again.
    world.chatsDown = true;
    await runInDurableObject(registry(), async (_o, state) => void state.storage.sql.exec("UPDATE chat_repo_watches SET until = 1 WHERE status = 'waiting'"));
    await settleAll(chat);
    world.chatsDown = false;
    await watch(chat, "acme/board", ["issue"]);
    // (What was held is tried again in its time: that time now.)
    await runInDurableObject(brainOf(chat), async (_o, state) => void state.storage.sql.exec("UPDATE outbox SET next_at = 0 WHERE status = 'pending'"));
    await settleAll(chat);
    const over = textsTo(chat).find((each) => /不再等/.test(each))!;
    expect(over).toMatch(/的 PR/);
    expect(over).toMatch(/Pull requests/);
    expect(over).not.toMatch(/Issues/);
  });

  it("puts before the operator only what the App itself still lacks, once part of it was turned on (second outside review, 3)", async () => {
    lacking();
    await registry().setOperatorContacts([{ connector: "feishu", app_id: APP, open_id: OPS }]);
    const chat = newChat();
    await watch(chat, "acme/board");
    await settleAll(chat);
    expect(world.sent.filter((each) => each.to === OPS).at(-1)!.text).toMatch(/Issues、Pull requests/);
    // The App now asks for issues (this installation has yet to take them up); it is still not sent pull requests.
    world.appLevel = { ...world.appLevel, events: ["issues", "issue_comment"] };
    await installationEvent("new_permissions_accepted");
    await settleAll(chat);
    const cards = world.sent.filter((each) => each.to === OPS);
    expect(cards).toHaveLength(2);
    expect(cards[1].text).toMatch(/缺少 Pull requests 事件/);
    expect(cards[1].text).not.toMatch(/Issues/);
    expect([...world.patched.values()].join("\n")).toMatch(/已有新的通知/);
  });

  it("does not lose a card's update to a wake-up an alarm running at the same time set later (second outside review, 4)", async () => {
    lacking();
    await registry().setOperatorContacts([{ connector: "feishu", app_id: APP, open_id: OPS }]);
    const chat = newChat();
    await watch(chat, "acme/board");
    await settleAll(chat);
    const repoId = 505;
    await runInDurableObject(registry(), async (instance: any, state) => {
      await Promise.all([instance.alarm(), instance.unwatchRepo(TENANT, chat, repoId)]);
      // (Either it was seen to in that very run, or a wake-up to see to it is due now: never left for a later look.)
      const at = await state.storage.getAlarm();
      const seenTo = /已无群在等/.test([...world.patched.values()].at(-1) ?? "");
      expect(seenTo || (at !== null && at <= Date.now() + 1_000)).toBe(true);
    });
    await registryNow();
    expect([...world.patched.values()].at(-1)).toMatch(/已无群在等/);
  });

  it("watches a kind only where its events reach here and, of a private repository, it can be read; and starts it once the read right comes (review of 9f30830, 1)", async () => {
    world.installPermissions = { issues: "read", metadata: "read" };
    const chat = newChat();
    await registry().linkChatRepo(TENANT, chat, "acme/core", { repo_id: 502, installation: INSTALLATION, app_id: APP, tenant_key: ORG });
    // The repository's own webhook is sent its pull requests; the installation may not read them.
    const { webhook_secret } = await registry().linkGithubRepo("acme/core", TENANT);
    await signed("ping", { zen: "z", hook: { id: 1, active: true, events: ["pull_request"] }, repository: { id: 502, full_name: "acme/core" } }, webhook_secret);
    await watch(chat, "acme/core");
    expect(await rows(chat)).toEqual(["acme/core:issue:active", "acme/core:pr:waiting"]);
    world.installPermissions = { issues: "read", pull_requests: "read", metadata: "read" };
    await installationEvent("new_permissions_accepted");
    await settleAll(chat);
    expect(await rows(chat)).toEqual(["acme/core:issue:active", "acme/core:pr:active"]);
    const pr = opened("acme/core", "pr");
    delete (pr.payload as any).installation;
    await signed(pr.event, pr.payload, webhook_secret);
    await settle(chat);
    expect(textsTo(chat).join("\n")).toContain(`/pull/${pr.item.number}`);
  });

  it("puts before the operator only what the rows still waiting lack, though narrowed before the first card went (review of 9f30830, 2)", async () => {
    lacking();
    await registry().setOperatorContacts([{ connector: "feishu", app_id: APP, open_id: OPS }]);
    const chat = newChat();
    await watch(chat, "acme/board");
    await watch(chat, "acme/board", ["pr"]);
    await settleAll(chat);
    const cards = world.sent.filter((each) => each.to === OPS);
    expect(cards).toHaveLength(1);
    expect(cards[0].text).toMatch(/缺少 Pull requests 事件/);
    expect(cards[0].text).not.toMatch(/Issues/);
  });

  it("says nothing late of a kind no longer watched as it was (review of 9f30830, 3)", async () => {
    const chat = newChat();
    await watch(chat, "acme/board", ["issue"]);
    world.appEvents = ["issues", "issue_comment"];
    world.appLevel = { ...world.appLevel, events: ["issues", "issue_comment"] };
    await watch(chat, "acme/board", ["issue", "pr"]);
    // The issues taken away before what is missing was said.
    await watch(chat, "acme/board", ["pr"]);
    await settleAll(chat);
    const said = textsTo(chat).find((each) => /最多等 7 天/.test(each))!;
    expect(said).not.toMatch(/issue 已在关注/);
  });

  it("tells the installation's owner, not whoever runs the service, where only the installation has yet to accept a read right the App asks for (review of 21d0334, 1)", async () => {
    await registry().setOperatorContacts([{ connector: "feishu", app_id: APP, open_id: OPS }]);
    // The repository's own webhook is sent pull requests; the App asks to read them and is not sent them itself;
    // this installation has not accepted reading them.
    world.appEvents = ["issues", "issue_comment"];
    world.appLevel = { events: ["issues", "issue_comment"], permissions: { issues: "read", pull_requests: "read", metadata: "read" } };
    world.installPermissions = { issues: "read", metadata: "read" };
    const chat = newChat();
    await registry().linkChatRepo(TENANT, chat, "acme/core", { repo_id: 502, installation: INSTALLATION, app_id: APP, tenant_key: ORG });
    const { webhook_secret } = await registry().linkGithubRepo("acme/core", TENANT);
    await signed("ping", { zen: "z", hook: { id: 1, active: true, events: ["pull_request"] }, repository: { id: 502, full_name: "acme/core" } }, webhook_secret);
    await watch(chat, "acme/core");
    expect(await rows(chat)).toEqual(["acme/core:issue:active", "acme/core:pr:waiting"]);
    await settleAll(chat);
    expect(world.sent.filter((each) => each.to === OPS)).toHaveLength(0);
    const said = textsTo(chat).at(-1)!;
    expect(said).toMatch(/所有者/);
    expect(said).toContain(`https://github.com/organizations/acme/settings/installations/${INSTALLATION}`);
    expect(said).not.toMatch(/已通知部署方|请转告/);
    // Accepted: it starts by itself, and the next pull request comes through the repository's own webhook.
    world.installPermissions = { issues: "read", pull_requests: "read", metadata: "read" };
    await installationEvent("new_permissions_accepted");
    await settleAll(chat);
    expect(await rows(chat)).toEqual(["acme/core:issue:active", "acme/core:pr:active"]);
  });

  it("takes a token GitHub could not issue just now for not known, and asks nobody to change anything (review of 21d0334, 2)", async () => {
    const chat = newChat();
    await registry().linkChatRepo(TENANT, chat, "acme/core", { repo_id: 502, installation: INSTALLATION, app_id: APP, tenant_key: ORG });
    world.mintDown = "pulls";
    const answer = await watch(chat, "acme/core");
    expect(answer.error).toMatch(/could not be found out/);
    await settleAll(chat);
    expect(textsTo(chat).join("\n")).not.toMatch(/所有者|部署/);
    // Waiting already, it waits on through it, saying nothing new, and starts once tokens are issued again.
    world.mintDown = "";
    world.installPermissions = { issues: "read", metadata: "read" };
    await watch(chat, "acme/core");
    await settleAll(chat);
    const before = textsTo(chat).length;
    world.installPermissions = { issues: "read", pull_requests: "read", metadata: "read" };
    world.mintDown = "pulls";
    await installationEvent("new_permissions_accepted");
    await settleAll(chat);
    expect(textsTo(chat)).toHaveLength(before);
    expect(await rows(chat)).toEqual(["acme/core:issue:active", "acme/core:pr:waiting"]);
    world.mintDown = "";
    await dueNow();
    await settleAll(chat);
    expect(await rows(chat)).toEqual(["acme/core:issue:active", "acme/core:pr:active"]);
  });

  it("takes up the cards with something to do first, however many have nothing (review of 21d0334, 3)", async () => {
    lacking();
    await registry().setOperatorContacts([{ connector: "feishu", app_id: APP, open_id: OPS }]);
    await runInDurableObject(registry(), async (_o, state) => {
      for (let i = 0; i < 60; i++) state.storage.sql.exec("INSERT INTO setup_cards (gap, contact, state, message_id, shown, next_at) VALUES (?, ?, 'sent', ?, '', 0)", JSON.stringify([`idle${i}`]), `${APP}:${OPS}`, `om_idle${i}`);
    });
    const chat = newChat();
    await watch(chat, "acme/board");
    await registryNow(1);
    expect(world.sent.filter((each) => each.to === OPS)).toHaveLength(1);
  });

  it("takes the proof that the installation covers a repository, not answered just now, for not known: never for the App not being there (review of b7e9057, 1)", async () => {
    lacking();
    const chat = newChat();
    world.mintDown = "cover";
    const answer = await watch(chat, "acme/board");
    expect(answer.error).toMatch(/could not be found out/);
    expect(answer.error).not.toMatch(/install|installations\/new/i);
    expect(await rows(chat)).toEqual([]);
  });

  it("writes over the card a chat's earlier kinds were counted on, when it asks for other kinds instead (review of b7e9057, 2)", async () => {
    lacking();
    await registry().setOperatorContacts([{ connector: "feishu", app_id: APP, open_id: OPS }]);
    const chat = newChat();
    await watch(chat, "acme/board", ["issue"]);
    await settleAll(chat);
    const first = world.sent.filter((each) => each.to === OPS);
    expect(first).toHaveLength(1);
    expect(first[0].text).toMatch(/缺少 Issues 事件/);
    await watch(chat, "acme/board", ["pr"]);
    await settleAll(chat);
    const cards = world.sent.filter((each) => each.to === OPS);
    expect(cards).toHaveLength(2);
    expect(cards[1].text).toMatch(/缺少 Pull requests 事件/);
    // (The Issues card, the first sent: written over, no longer saying a chat waits on it.)
    const old = [...world.patched.entries()].find(([id]) => id === "om_" + (world.sent.indexOf(first[0]) + 1))?.[1] ?? "";
    expect(old).not.toMatch(/1 个群在等/);
    expect(old).toMatch(/已有新的通知|已无群在等/);
  });

  it("writes the next look's time on the card anew when it moves, a suspension too (review of b7e9057, 3)", async () => {
    lacking();
    await registry().setOperatorContacts([{ connector: "feishu", app_id: APP, open_id: OPS }]);
    const chat = newChat();
    await watch(chat, "acme/board");
    await settleAll(chat);
    const sent = world.sent.find((each) => each.to === OPS)!.text;
    world.suspended = true;
    await runInDurableObject(registry(), async (_o, state) => void state.storage.sql.exec("UPDATE installation_checks SET next_at = 0, tries = 5"));
    await registryNow();
    const now = [...world.patched.values()].at(-1) ?? "";
    expect(now).toMatch(/下次自动检查/);
    expect(/下次自动检查约在 (\d\d:\d\d)/.exec(now)?.[1]).not.toBe(/下次自动检查约在 (\d\d:\d\d)/.exec(sent)?.[1]);
  });

  it("takes whom to put the card before from whoever runs the service, and may be told nobody", async () => {
    const admin = (method: string, body?: unknown) => (exports as any).default.fetch(new Request("https://agent.test/v1/admin/operator-contacts", { method, headers: { authorization: "Bearer test-admin", "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) })).then((r: Response) => r.json());
    expect(await admin("PUT", { contacts: [{ connector: "feishu", app_id: APP, open_id: OPS }] })).toEqual({ contacts: [{ connector: "feishu", app_id: APP, open_id: OPS }] });
    expect(await admin("GET")).toEqual({ contacts: [{ connector: "feishu", app_id: APP, open_id: OPS }] });
    expect((await admin("PUT", { contacts: [{ app_id: "nope", open_id: OPS }] })).error).toBeDefined();
    expect(await admin("PUT", { contacts: [] })).toEqual({ contacts: [] });
  });

  it("counts a waiting repository among the 20 a chat may watch", async () => {
    lacking();
    const chat = newChat();
    for (let i = 0; i < 20; i++) {
      const name = `acme/wait${i}`;
      world.repos.set(name, { id: 800 + i, full_name: name, private: false, owner: 7, created_at: iso(0), installation: INSTALLATION });
      expect((await watch(chat, name)).ok).toBe(true);
    }
    expect((await watch(chat, "acme/board")).error).toMatch(/20/);
  });
});
