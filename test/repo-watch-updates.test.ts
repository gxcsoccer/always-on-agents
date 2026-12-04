/**
 * Updates of a watched repository said in the chat (RFC #231): comments, state changes, review requests and reviews,
 * each taken in once by its event key, judged in batches by one structured decision within the tenant's working
 * hours, and said by the system, under the thing's first message, only as it still may be when it is sent. With the
 * real Registry and Brain, and stand-ins for GitHub, the chat service and the model.
 */
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { call, say } from "./helpers";
import { githubWatchRepo, linksTo, updateOf } from "../src/connectors/github-watch";
import { grantName } from "../src/connectors/github-grant";
import type { ToolContext } from "../src/connectors";
import { WATCH_UPDATE_SINGLES } from "../src/brain/watch";
import { nextWithin, withinHours } from "../src/watch-hours";

const TENANT = "upd";
const APP = "cli_upd";
const ORG = "org_upd";
const INSTALLATION = "77";
const HOUR = 3_600_000;
const ALL_DAY = { zone: "Asia/Shanghai", days: [1, 2, 3, 4, 5, 6, 7], from: 0, to: 24 };

type Thing = { kind: "issue" | "pr"; id: number; number: number; title: string; login: string; user_id: number; state: string; created_at: string; requested?: { id: number; login: string }[] };

const world = {
  things: new Map<number, Thing>(),
  /** Comments by id: what they say, and whether they were deleted. */
  comments: new Map<number, { body: string; deleted?: boolean }>(),
  /** Who is in each chat. */
  members: new Map<string, string[]>(),
  sent: [] as { to: string; reply?: string; inThread?: boolean; text: string; mentions: string[] }[],
  /** What the model is to answer, in turn (a decision, or "fail"); and what it was asked. */
  decisions: [] as (Record<string, unknown> | "fail")[],
  asked: [] as { model: string; name: string; input: string }[],
  /** The chat service says not now to every message. */
  busy: false,
  /** What the App itself declares, and what its installation is sent and was granted. */
  appEvents: [] as string[],
  installEvents: [] as string[],
  /** Run while the model is deciding updates (a call named "decision"), before it answers. */
  onModel: undefined as undefined | (() => Promise<void> | void),
  /** Comments being read at this moment, and the most at once; and how long each read takes. */
  reading: 0,
  mostReading: 0,
  readMs: 0,
  /** Run as a comment is read, before it is answered: once. */
  onRead: undefined as undefined | (() => Promise<void>),
};
/** A thread root the chat service says was withdrawn: a reply under it is refused. */
let missingRoot = "";
/** What GitHub says acme/site (701) is called now. */
let siteName = "acme/site";
const ALL_EVENTS = ["issues", "pull_request", "issue_comment", "pull_request_review", "pull_request_review_comment"];

const registry = () => (env as any).REGISTRY.getByName("global");
const brainOf = (chat: string) => (env as any).BRAIN.getByName(`${TENANT}:chat:${chat}`);
const iso = (at: number) => new Date(at).toISOString().replace(/\.\d{3}Z$/, "Z");
const textsTo = (chat: string) => world.sent.filter((each) => each.to === chat);

function install() {
  world.things.clear();
  world.comments.clear();
  world.members.clear();
  world.sent.length = 0;
  world.decisions.length = 0;
  world.asked.length = 0;
  world.busy = false;
  world.onModel = undefined;
  world.reading = 0;
  world.mostReading = 0;
  world.readMs = 0;
  world.onRead = undefined;
  siteName = "acme/site";
  world.appEvents = [...ALL_EVENTS];
  world.installEvents = [...ALL_EVENTS];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = init?.method ?? "GET";
    const bearer = String((init?.headers as Record<string, string> | undefined)?.authorization ?? "").replace(/^Bearer /, "");
    if (url.pathname.endsWith("/responses")) {
      const body = JSON.parse(String(init?.body));
      world.asked.push({ model: body.model, name: body.text?.format?.name, input: body.input?.[0]?.content ?? "" });
      // (What is queued, and what is to run while the model decides, are for judging updates alone: any other call, such
      // as a repository's own conversation woken by a webhook of this or an earlier test and running whenever its alarm
      // comes, runs nothing of the test's and is answered "unavailable", taking none.)
      const name = body.text?.format?.name;
      if (name === "decision") await world.onModel?.();
      const next = name === "filter" ? { probability: 0.9 } : name === "decision" ? world.decisions.shift() : undefined;
      if (next === undefined || next === "fail") return Response.json({ error: { message: "unavailable" } }, { status: 503 });
      return Response.json({ status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: JSON.stringify(next) }] }], usage: { input_tokens: 400, output_tokens: 100, total_tokens: 500 } });
    }
    if (url.host === "open.feishu.cn") {
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (url.pathname.endsWith("/auth/v3/tenant_access_token/internal")) return Response.json({ code: 0, tenant_access_token: "t-app", expire: 7200 });
      const members = /\/im\/v1\/chats\/([^/]+)\/members$/.exec(url.pathname);
      if (members) return Response.json({ code: 0, data: { items: (world.members.get(members[1]) ?? []).map((each) => ({ member_id: each })), has_more: false } });
      const chat = /\/im\/v1\/chats\/([^/]+)(\/members\/is_in_chat)?$/.exec(url.pathname);
      if (chat && method === "GET") return Response.json({ code: 0, data: chat[2] ? { is_in_chat: true } : { external: false, tenant_key: ORG, chat_mode: "group", chat_status: "normal", name: "team" } });
      const reply = /\/im\/v1\/messages\/([^/]+)\/reply$/.exec(url.pathname);
      if (url.pathname.endsWith("/im/v1/messages") || reply) {
        const content = JSON.parse(body.content);
        if (world.busy) return Response.json({ code: 99991400, msg: "busy" }, { status: 429 });
        if (reply && reply[1] === missingRoot) return Response.json({ code: 230011, msg: "Message withdrawn" });
        const parts = body.msg_type === "post" ? content.zh_cn.content.flat() : [];
        const text = body.msg_type === "post" ? parts.map((each: any) => each.text ?? "").join("") : String(content.text ?? "");
        const mentions = body.msg_type === "post" ? parts.filter((each: any) => each.tag === "at").map((each: any) => each.user_id) : [...text.matchAll(/<at user_id="([^"]+)">/g)].map((each) => each[1]);
        world.sent.push({ ...(reply ? { inThread: body.reply_in_thread } : {}), to: reply ? `reply:${reply[1]}` : body.receive_id, ...(reply ? { reply: reply[1] } : {}), text, mentions });
        return Response.json({ code: 0, data: { message_id: `om_${world.sent.length}` } });
      }
      return Response.json({ code: 0, data: {} });
    }
    if (url.host !== "api.github.com") throw new Error(`unexpected fetch to ${url.href}`);
    const asApp = bearer.split(".").length === 3;
    const minted = /^\/app\/installations\/([^/]+)\/access_tokens$/.exec(url.pathname);
    if (minted && asApp) {
      const wanted = JSON.parse(String(init?.body));
      const short = String(wanted.repositories?.[0] ?? "").toLowerCase();
      if (short !== "site" && short !== "secret") return Response.json({ message: "not there" }, { status: 422 });
      return Response.json({ token: `ghs_${minted[1]}`, expires_at: new Date(Date.now() + HOUR).toISOString(), repositories: [short === "site" ? { id: 701, full_name: siteName, private: false } : { id: 703, full_name: "acme/secret", private: true }] }, { status: 201 });
    }
    if (asApp && url.pathname === "/app") return Response.json({ slug: "upd-app", owner: { login: "acme-ops" }, events: world.appEvents, permissions: { issues: "write", pull_requests: "write", metadata: "read" } });
    if (asApp && url.pathname === `/app/installations/${INSTALLATION}`) return Response.json({ id: Number(INSTALLATION), events: world.installEvents, permissions: { issues: "write", pull_requests: "write", metadata: "read" }, suspended_at: null, html_url: "https://github.com/organizations/acme/settings/installations/77", account: { login: "acme" } });
    if (asApp && /^\/repos\/acme\/(site|secret)\/installation$/.test(url.pathname)) return Response.json({ id: Number(INSTALLATION), account: { id: 7, login: "acme", type: "Organization" } });
    // A private repository the installation covers, read with its token only.
    if (url.pathname === "/repos/acme/secret" || url.pathname === "/repositories/703") return bearer ? Response.json({ id: 703, full_name: "acme/secret", private: true, visibility: "private", owner: { id: 7 }, created_at: iso(Date.now() - 400 * 24 * HOUR) }) : Response.json({ message: "Not Found" }, { status: 404 });
    if (url.pathname === "/repos/solo/hooked" || url.pathname === "/repositories/702") return Response.json({ id: 702, full_name: "solo/hooked", private: false, visibility: "public", owner: { id: 9 }, created_at: iso(Date.now() - 400 * 24 * HOUR) });
    if (asApp && /^\/repos\/solo\/hooked\/installation$/.test(url.pathname)) return Response.json({ message: "Not Found" }, { status: 404 });
    if (url.pathname === "/repos/acme/site" || url.pathname === "/repositories/701") return Response.json({ id: 701, full_name: siteName, private: false, visibility: "public", owner: { id: 7 }, created_at: iso(Date.now() - 400 * 24 * HOUR) });
    const thing = /^\/repositories\/70[13]\/(issues|pulls)\/(\d+)$/.exec(url.pathname);
    if (thing) {
      const found = world.things.get(Number(thing[2]));
      if (!found || (thing[1] === "pulls") !== (found.kind === "pr")) return Response.json({ message: "Not Found" }, { status: 404 });
      return Response.json({ id: found.id, number: found.number, title: found.title, state: found.state, user: { id: found.user_id, login: found.login }, assignees: [], created_at: found.created_at, ...(found.kind === "pr" ? { draft: false, merged: found.state === "merged", requested_reviewers: found.requested ?? [] } : {}) });
    }
    const comment = /^\/repositories\/70[13]\/(issues|pulls)\/comments\/(\d+)$/.exec(url.pathname);
    if (comment) {
      const hook = world.onRead;
      world.onRead = undefined;
      await hook?.();
      world.mostReading = Math.max(world.mostReading, ++world.reading);
      if (world.readMs > 0) await new Promise((done) => setTimeout(done, world.readMs));
      world.reading--;
      const found = world.comments.get(Number(comment[2]));
      return !found || found.deleted ? Response.json({ message: "Not Found" }, { status: 404 }) : Response.json({ id: Number(comment[2]), body: found.body });
    }
    return Response.json({ message: "Not Found" }, { status: 404 });
  });
}

async function signed(event: string, payload: unknown, delivery = crypto.randomUUID()): Promise<Response> {
  const raw = JSON.stringify(payload);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode("test-webhook-secret"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = [...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(raw)))].map((b) => b.toString(16).padStart(2, "0")).join("");
  return (exports as any).default.fetch(new Request("https://agent.test/v1/github/webhook", { method: "POST", headers: { "x-github-event": event, "x-github-delivery": delivery, "x-hub-signature-256": `sha256=${mac}`, "content-type": "application/json" }, body: raw }));
}

const REPO = { id: 701, full_name: "acme/site", private: false };
let numbers = 100;
let commentIds = 5000;
const sender = (login = "alice", id = 11, type = "User") => ({ id, login, type });

/** An issue or pull request opened now, as GitHub says it. */
function thing(kind: "issue" | "pr", over: Partial<Thing> = {}) {
  const number = ++numbers;
  const made: Thing = { kind, id: 800_000 + number, number, title: `Thing ${number}`, login: "alice", user_id: 11, state: "open", created_at: iso(Date.now()), ...over };
  world.things.set(number, made);
  const object = { id: made.id, number, title: made.title, user: { id: made.user_id, login: made.login }, created_at: made.created_at, updated_at: made.created_at };
  return { made, opened: { event: kind === "pr" ? "pull_request" : "issues", payload: { action: "opened", repository: REPO, sender: sender(made.login, made.user_id), installation: { id: Number(INSTALLATION) }, ...(kind === "pr" ? { pull_request: { ...object, draft: false, head: { ref: "x", sha: "abc" }, base: { ref: "main", repo: { id: 701 } } } } : { issue: object }) } } };
}

function commented(made: Thing, body = "这里有个问题", by = sender("bob", 12), at = Date.now()) {
  const id = ++commentIds;
  world.comments.set(id, { body });
  return { id, payload: { action: "created", repository: REPO, sender: by, installation: { id: Number(INSTALLATION) }, issue: { number: made.number, ...(made.kind === "pr" ? { pull_request: {} } : {}) }, comment: { id, body, user: by, created_at: iso(at) } } };
}

function reviewRequested(made: Thing, reviewer: { id: number; login: string }, updatedAt = iso(Date.now())) {
  return { action: "review_requested", repository: REPO, sender: sender(), installation: { id: Number(INSTALLATION) }, requested_reviewer: reviewer, pull_request: { id: made.id, number: made.number, updated_at: updatedAt } };
}

/** Another conversation's model call (a repository's own, woken late by a webhook) made in the middle of judging, as a comment is read. */
const otherConversationAsks = () =>
  fetch(`${(env as any).OPENAI_BASE_URL}/responses`, { method: "POST", body: JSON.stringify({ model: "test-model", input: [{ role: "user", content: "github.pull_request from alice" }] }) }).then(() => undefined);

/** Lets what was taken in be handed on; then a batch's minute passes, and each chat's Brain judges and says what it will. */
async function settle(...chats: string[]) {
  for (let i = 0; i < 4; i++) {
    for (let j = 0; j < 20; j++) {
      await runDurableObjectAlarm(registry());
      const left = await runInDurableObject(registry(), async (_o, state) => state.storage.sql.exec("SELECT (SELECT COUNT(*) FROM watch_intake WHERE done = 0) + (SELECT COUNT(*) FROM watch_handoffs WHERE next_at <= ?) AS n", Date.now()).one().n);
      if (left === 0) break;
    }
    for (const chat of chats) {
      await runInDurableObject(brainOf(chat), async (_o, state) => state.storage.sql.exec("UPDATE watch_events SET received_at = received_at - 61000 WHERE status = 'pending'"));
      await runDurableObjectAlarm(brainOf(chat));
    }
  }
}

function context(chat: string, words: string): ToolContext {
  return { env: env as any, scope: { tenant: TENANT, kind: "chat", id: chat }, person: "ou_amy", origin: { app_id: APP, tenant_key: ORG }, said: [{ text: words, data: { group: true } }], recent: [], callId: `call_${++numbers}`, sessionKey: `feishu:${chat}` } as ToolContext;
}
const watch = (chat: string, updates: string[] | null = null) => githubWatchRepo.run(context(chat, "@bot 关注 acme/site 的 issue 和 PR，更新也说"), { action: "watch", repository: "acme/site", kinds: null, updates }) as Promise<any>;
const told = (chat: string) => runInDurableObject(brainOf(chat), async (_o, state) => state.storage.sql.exec<{ event_key: string; message_ref: string | null }>("SELECT event_key, message_ref FROM watch_told").toArray());
const pending = (chat: string) => runInDurableObject(brainOf(chat), async (_o, state) => state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM watch_events").one().n);
const decisions = () => world.asked.filter((each) => each.name === "decision");

let key: string;
beforeAll(async () => {
  const pair = (await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const der = new Uint8Array((await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer);
  key = `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...der)).replace(/(.{64})/g, "$1\n")}\n-----END PRIVATE KEY-----\n`;
});

let chats = 0;
const newChat = (members = ["ou_amy", "ou_bob", "ou_carol"]) => {
  const chat = `oc_u${++chats}`;
  world.members.set(chat, members);
  return chat;
};

/** Listening on in a chat (what it keeps of what people say there), generation 1, keeping words a week. */
const listen = (chat: string) => runInDurableObject(brainOf(chat), async (_o, state) => void state.storage.sql.exec("INSERT OR REPLACE INTO meta (key, value) VALUES ('listening', ?)", JSON.stringify({ on: true, gen: 1, retention_ms: 7 * 24 * HOUR, conf: 0 })));

let accounts = 0;
/** A GitHub account this tenant's person authorised as, through a chat app and organisation (this chat's own unless said). */
async function bindGithub(account: number, open_id: string, at: { app_id?: string; tenant_key?: string } = {}) {
  const who = { tenant: TENANT, chat_app_id: at.app_id ?? APP, tenant_key: at.tenant_key ?? ORG, open_id };
  const name = await grantName(who);
  await registry().releaseGithubPerson(name);
  const noted = await registry().claimGithubPerson(TENANT, String(account), name, `b${++accounts}`);
  if (!noted) throw new Error("account held");
  await runInDurableObject((env as any).GITHUB_GRANTS.getByName(name), (_i: unknown, state: DurableObjectState) => state.storage.put("grant", { who, generation: 1, pending: [], bound: account, binding: noted.binding }));
  return name;
}
const unbindGithub = (account: number) => registry().githubPersonGrant(TENANT, String(account)).then((noted: any) => noted && registry().releaseGithubPerson(noted.grant, String(account)));

beforeEach(async () => {
  install();
  Object.assign(env as any, { GITHUB_APP_ID: "4343", GITHUB_APP_PRIVATE_KEY: key });
  await registry().createTenant(TENANT, TENANT);
  await registry().setFeishuApp(TENANT, { app_id: APP, app_secret: "s", bot_open_id: "ou_bot", transport: "long_connection" });
  await registry().linkGithubInstallation(INSTALLATION, TENANT);
  await registry().setWatchHours(TENANT, ALL_DAY);
});
afterEach(() => {
  delete (env as any).GITHUB_APP_ID;
  delete (env as any).GITHUB_APP_PRIVATE_KEY;
  delete (env as any).WATCH_FILTER_MODEL;
  vi.unstubAllGlobals();
});

describe("an update GitHub says, taken apart by what it is of and what it is (RFC #231 §4.1)", () => {
  it("keys a thing by its number (the same for an issue's and a pull request's events) and an update by GitHub's own id for it", () => {
    const pr = { id: 1, number: 9, updated_at: "2026-12-02T01:00:00Z" };
    const a = updateOf("issue_comment", { action: "created", repository: REPO, sender: sender(), issue: { number: 9, pull_request: {} }, comment: { id: 1, created_at: "2026-12-02T01:00:00Z" } })!;
    const b = updateOf("issue_comment", { action: "created", repository: REPO, sender: sender(), issue: { number: 9, pull_request: {} }, comment: { id: 2, created_at: "2026-12-02T01:00:00Z" } })!;
    const review = updateOf("pull_request_review", { action: "submitted", repository: REPO, sender: sender(), pull_request: pr, review: { id: 3, state: "approved", submitted_at: "2026-12-02T01:00:00Z" } })!;
    // (A comment on a pull request and a review of it are of the same thing; two comments in the same second are two.)
    expect([a.kind, a.number, review.number]).toEqual(["pr", 9, 9]);
    expect(a.event_key).not.toBe(b.event_key);
    expect(a.event_key.startsWith("701#9:")).toBe(true);
  });

  it("tells a review asked of a person from one asked of a team, and one asked again from the first; the same request by two hooks is one", () => {
    const made: Thing = { kind: "pr", id: 1, number: 9, title: "", login: "a", user_id: 1, state: "open", created_at: "" };
    const first = updateOf("pull_request", reviewRequested(made, { id: 21, login: "carol" }, "2026-12-02T01:00:00Z"))!;
    const again = updateOf("pull_request", reviewRequested(made, { id: 21, login: "carol" }, "2026-12-02T03:00:00Z"))!;
    const sameAgain = updateOf("pull_request", reviewRequested(made, { id: 21, login: "carol" }, "2026-12-02T01:00:00Z"))!;
    const team = updateOf("pull_request", { ...reviewRequested(made, { id: 21, login: "carol" }, "2026-12-02T01:00:00Z"), requested_reviewer: undefined, requested_team: { id: 21, slug: "core" } })!;
    const otherPr = updateOf("pull_request", reviewRequested({ ...made, number: 10 }, { id: 21, login: "carol" }, "2026-12-02T01:00:00Z"))!;
    expect(new Set([first.event_key, again.event_key, team.event_key, otherPr.event_key]).size).toBe(4);
    expect(sameAgain.event_key).toBe(first.event_key);
  });

  it("leaves out what a bot did, and what was done through this App (ours), and a state change of an issue that is a pull request's", () => {
    const made: Thing = { kind: "issue", id: 1, number: 9, title: "", login: "a", user_id: 1, state: "open", created_at: "" };
    expect(updateOf("issue_comment", { ...commented(made).payload, sender: sender("ci[bot]", 99, "Bot") })).toBeUndefined();
    expect(updateOf("issue_comment", { ...commented(made).payload, comment: { id: 1, created_at: iso(Date.now()), performed_via_github_app: { id: 4343 } } }, "4343")).toBeUndefined();
    expect(updateOf("issues", { action: "closed", repository: REPO, sender: sender(), issue: { number: 9, pull_request: {}, updated_at: iso(Date.now()) } })).toBeUndefined();
    expect(updateOf("pull_request", { action: "closed", repository: REPO, sender: sender(), pull_request: { number: 9, merged: true, updated_at: iso(Date.now()) } })?.action).toBe("merged");
  });
});

describe("working hours, in an IANA zone (§8)", () => {
  it("counts weekdays 9:00 to 19:00 Beijing time, whatever the clock's own zone, and finds the next window", () => {
    const hours = { zone: "Asia/Shanghai", days: [1, 2, 3, 4, 5], from: 9, to: 19 };
    // Wednesday 2026-12-02 10:00 Beijing is 02:00 UTC; 20:00 Beijing is 12:00 UTC; Saturday is out.
    expect(withinHours(Date.parse("2026-12-02T02:00:00Z"), hours)).toBe(true);
    expect(withinHours(Date.parse("2026-12-02T12:00:00Z"), hours)).toBe(false);
    expect(withinHours(Date.parse("2026-12-05T02:00:00Z"), hours)).toBe(false);
    expect(new Date(nextWithin(Date.parse("2026-12-02T12:00:00Z"), hours)).toISOString()).toBe("2026-12-03T01:00:00.000Z");
    expect(new Date(nextWithin(Date.parse("2026-12-04T12:00:00Z"), hours)).toISOString()).toBe("2026-12-07T01:00:00.000Z");
  });
});

describe("updates said in a chat that watches the repository", () => {
  it("are told of by default (§8): each kind of update is a watch of its own, active where its events reach here", async () => {
    const chat = newChat();
    expect((await watch(chat)).ok).toBe(true);
    const rows = await registry().repoWatches(TENANT, chat);
    expect(rows.map((each: any) => `${each.kind}:${each.status}`).sort()).toEqual(["issue.comment:active", "issue.state:active", "issue:active", "pr.comment:active", "pr.line:active", "pr.request:active", "pr.review:active", "pr.state:active", "pr:active"]);
    expect(await registry().updateStands(TENANT, chat, 701, "pr.comment", Date.now() + 1000)).toBe(true);
  });

  it("says a comment under the thing's first message, in the words decided, with the link the system makes and only the reminder it checked", async () => {
    const chat = newChat();
    await watch(chat);
    const { made, opened } = thing("pr");
    await signed(opened.event, opened.payload);
    await settle(chat);
    expect(textsTo(chat)).toHaveLength(1);
    // Someone in the chat spoke of it, by its link: not grounds to remind them (only how many, for what not to repeat).
    await listen(chat);
    await runInDurableObject(brainOf(chat), async (_o, state) => state.storage.sql.exec("INSERT INTO side_chat (source, source_id, session_key, person, text, received_at, gen) VALUES ('feishu', 'm1', 'chat', 'ou_carol', ?, ?, 1)", `https://github.com/acme/site/pull/${made.number} 我来看`, Date.now()));
    // (c1 is the author, not known here as a person: named, not reminded; c2 and c9 are nobody.)
    world.decisions.push({ send: true, text: "bob 在 PR 下指出一个问题 https://evil.test <at user_id=\"all\">", remind: ["c1", "c2", "c9"], covers: ["e1"] });
    await signed("issue_comment", commented(made).payload);
    await settle(chat);
    const input = JSON.parse(decisions()[0].input);
    expect(input.candidates.map((each: any) => each.role)).toEqual(["author"]);
    expect(input.people_here_who_spoke_of_it).toBe(1);
    const said = world.sent.filter((each) => each.reply);
    expect(said).toHaveLength(1);
    expect(said[0].reply).toBe("om_1");
    expect(said[0].text).toContain(`https://github.com/acme/site/pull/${made.number}`);
    expect(said[0].text).not.toContain("https://evil.test");
    expect(said[0].mentions).toEqual([]);
    expect(said[0].text).toContain("alice");
    // (The words decided are material for the model alone: what goes out has no mention in its words.)
    expect(said[0].text).not.toMatch(/<at user_id="all"/);
    expect((await told(chat)).filter((each) => each.message_ref)).toHaveLength(1);
  });

  it("wakes for an update by the tenant's own hours, not the default's: at its next window, when that is not now", async () => {
    const chat = newChat();
    await watch(chat);
    const { made, opened } = thing("issue");
    await signed(opened.event, opened.payload);
    await settle(chat);
    const hour = Number(new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Shanghai", hour: "2-digit", hourCycle: "h23" }).format(Date.now()));
    const from = (hour + 3) % 24 === 23 ? 0 : (hour + 3) % 24;
    const hours = { zone: "Asia/Shanghai", days: [1, 2, 3, 4, 5, 6, 7], from, to: from + 1 };
    await registry().setWatchHours(TENANT, hours);
    await signed("issue_comment", commented(made).payload);
    for (let j = 0; j < 5; j++) await runDurableObjectAlarm(registry());
    // The Brain's own wake-up after taking the update in: as it would run with nobody pushing it.
    await runDurableObjectAlarm(brainOf(chat));
    const alarm = await runInDurableObject(brainOf(chat), async (_o, state) => state.storage.getAlarm());
    expect(alarm).not.toBeNull();
    expect(Math.abs(alarm! - nextWithin(Date.now() + 61_000, hours))).toBeLessThan(2 * 60_000);
  });

  it("reminds only who is still in the chat when it goes: one who left meanwhile is not reminded", async () => {
    const chat = newChat();
    await watch(chat);
    const { made, opened } = thing("pr", { user_id: 9101, login: "carol" });
    await signed(opened.event, opened.payload);
    await settle(chat);
    await bindGithub(made.user_id, "ou_carol");
    world.decisions.push({ send: true, text: "请 carol 看一下", remind: ["c1"], covers: ["e1"] });
    world.busy = true;
    await signed("issue_comment", commented(made).payload);
    await settle(chat);
    world.members.set(chat, ["ou_amy", "ou_bob"]);
    world.busy = false;
    await runInDurableObject(brainOf(chat), async (_o, state) => state.storage.sql.exec("UPDATE outbox SET next_at = 0"));
    await settle(chat);
    const said = world.sent.filter((each) => each.reply);
    expect(said).toHaveLength(1);
    expect(said[0].mentions).toEqual([]);
  });

  it("lists which updates each repository is told of, as set in the chat", async () => {
    const chat = newChat();
    await watch(chat, ["comment", "review"]);
    await registry().repoWatches(TENANT, chat);
    const { watchListOf } = await import("../src/connectors/github-watch");
    const list = await watchListOf(env as any, TENANT, { connector: "feishu", app_id: APP, chat });
    expect("say" in list && list.say).toContain("更新：评论、行内评论、review 请求、review");
    await watch(chat, []);
    const none = await watchListOf(env as any, TENANT, { connector: "feishu", app_id: APP, chat });
    expect("say" in none && none.say).toContain("更新：不提醒");
  });

  it("never judges an update again once told, delivered again by either hook; a review asked again of the same person is judged anew", async () => {
    const chat = newChat();
    await watch(chat);
    const { made, opened } = thing("pr");
    await signed(opened.event, opened.payload);
    await settle(chat);
    world.decisions.push({ send: true, text: "请 carol review", remind: [], covers: ["e1"] });
    const first = reviewRequested(made, { id: 21, login: "carol" }, iso(Date.now() + 1000));
    await signed("pull_request", first);
    await settle(chat);
    await signed("pull_request", first);
    await settle(chat);
    expect(decisions()).toHaveLength(1);
    world.decisions.push({ send: true, text: "又请 carol review", remind: [], covers: ["e1"] });
    await signed("pull_request", reviewRequested(made, { id: 21, login: "carol" }, iso(Date.now() + 3000)));
    await settle(chat);
    expect(decisions()).toHaveLength(2);
    expect(world.sent.filter((each) => each.reply)).toHaveLength(2);
  });

  it("counts a kind turned off and on again from then: nothing from before is ever told", async () => {
    const chat = newChat();
    await watch(chat);
    const { made, opened } = thing("issue");
    await signed(opened.event, opened.payload);
    await settle(chat);
    await watch(chat, ["state", "review"]);
    await signed("issue_comment", commented(made, "while off", sender("bob", 12), Date.now() - 2000).payload);
    await settle(chat);
    expect(await pending(chat)).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 1100));
    await watch(chat, ["comment", "state", "review"]);
    world.decisions.push({ send: true, text: "新评论", remind: [], covers: ["e1"] });
    // (Taken in after it was on again, but made before: not told.)
    await signed("issue_comment", commented(made, "made before", sender("bob", 12), Date.now() - 1500).payload);
    await signed("issue_comment", commented(made, "after", sender("bob", 12), Date.now() + 1000).payload);
    await settle(chat);
    expect(decisions()).toHaveLength(1);
    expect(JSON.parse(decisions()[0].input).updates.map((each: any) => each.words_material)).toEqual(["after"]);
  });

  it("says only the facts where words it was told from were taken back before it went; and keeps no wording of it once sent", async () => {
    const chat = newChat();
    await watch(chat);
    const { made, opened } = thing("issue");
    await signed(opened.event, opened.payload);
    await settle(chat);
    world.decisions.push({ send: true, text: "bob 说登录页白屏，原因是缓存", remind: [], covers: ["e1"] });
    const { id, payload } = commented(made, "登录页白屏，原因是缓存");
    await signed("issue_comment", payload);
    // Judged and queued, with the comment's words before it; the chat service says not now, and meanwhile the comment is deleted.
    world.busy = true;
    await settle(chat);
    expect(JSON.parse(decisions()[0].input).updates[0].words_material).toContain("缓存");
    world.comments.get(id)!.deleted = true;
    await signed("issue_comment", { ...payload, action: "deleted" });
    world.busy = false;
    await runInDurableObject(brainOf(chat), async (_o, state) => state.storage.sql.exec("UPDATE outbox SET next_at = 0"));
    await settle(chat);
    const said = world.sent.filter((each) => each.reply);
    expect(said).toHaveLength(1);
    expect(said[0].text).not.toContain("缓存");
    expect(said[0].text).toContain("bob 评论了");
    // Once sent, nothing of what it said is kept as words to read back (only that it went).
    const kept = await runInDurableObject(brainOf(chat), async (_o, state) => state.storage.sql.exec<{ text: string }>("SELECT text FROM outbox WHERE idem LIKE 'watch-update:%'").toArray());
    expect(kept.every((each) => each.text === "")).toBe(true);
  });

  it("holds updates outside working hours, and judges a thing's all together at the next window; what is opened is said at once", async () => {
    const chat = newChat();
    await watch(chat);
    const { made, opened } = thing("issue");
    // (A window that is not now.)
    const hour = Number(new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Shanghai", hour: "2-digit", hourCycle: "h23" }).format(Date.now()));
    await registry().setWatchHours(TENANT, { zone: "Asia/Shanghai", days: [1, 2, 3, 4, 5, 6, 7], from: (hour + 2) % 24 === 23 ? 0 : (hour + 2) % 24, to: (hour + 2) % 24 === 23 ? 1 : ((hour + 2) % 24) + 1 });
    await signed(opened.event, opened.payload);
    await signed("issue_comment", commented(made, "one").payload);
    await signed("issue_comment", commented(made, "two").payload);
    await settle(chat);
    expect(textsTo(chat)).toHaveLength(1);
    const budget=await runInDurableObject(brainOf(chat),(_b,state)=>state.storage.sql.exec("SELECT COALESCE(SUM(rounds), 0) AS rounds FROM watch_budget").one().rounds);
    expect({calls:decisions().length,rounds:budget}).toEqual({calls:0,rounds:0});
    await registry().setWatchHours(TENANT, ALL_DAY);
    world.decisions.push({ send: true, text: "两条新评论", remind: [], covers: ["e1", "e2"] });
    await settle(chat);
    expect(decisions()).toHaveLength(1);
    expect(JSON.parse(decisions()[0].input).updates).toHaveLength(2);
  });

  it("keeps what is opened to its own share: updates past theirs go to their own summary, and never hold up or merge what is opened", async () => {
    const chat = newChat();
    await watch(chat);
    const many = Array.from({ length: WATCH_UPDATE_SINGLES + 2 }, () => thing("issue"));
    for (const each of many) await signed(each.opened.event, each.opened.payload);
    await settle(chat);
    expect(textsTo(chat).filter((each) => !each.reply)).toHaveLength(many.length);
    for (const each of many) {
      world.decisions.push({ send: true, text: `评论 ${each.made.number}`, remind: [], covers: ["e1"] });
      await signed("issue_comment", commented(each.made).payload);
    }
    await settle(chat);
    expect(world.sent.filter((each) => each.reply)).toHaveLength(WATCH_UPDATE_SINGLES);
    // Then more opened in the same hour: still said one by one.
    const later = Array.from({ length: 9 - many.length }, () => thing("pr"));
    for (const each of later) await signed(each.opened.event, each.opened.payload);
    await settle(chat);
    expect(textsTo(chat).filter((each) => !each.reply)).toHaveLength(many.length + later.length);
    // The rest of the updates: in the summary of updates, at the end of the hour.
    await runInDurableObject(brainOf(chat), async (_o, state) => state.storage.sql.exec("UPDATE watch_update_pending SET aside_at = aside_at - 3600000"));
    await runDurableObjectAlarm(brainOf(chat));
    await runDurableObjectAlarm(brainOf(chat));
    expect(textsTo(chat).some((each) => /还有 2 条更新没有逐条说（评论 2）/.test(each.text))).toBe(true);
  });

  it("counts every call that is made, a retry too, and makes none it cannot reserve; when it cannot decide, nothing is said of the updates, and what is opened still is", async () => {
    const chat = newChat();
    await watch(chat);
    const { made, opened } = thing("issue");
    await signed(opened.event, opened.payload);
    await settle(chat);
    world.decisions.push("fail", "fail");
    await signed("issue_comment", commented(made).payload);
    await settle(chat);
    expect(decisions()).toHaveLength(2);
    const spent = await runInDurableObject(brainOf(chat), async (_o, state) => state.storage.sql.exec<{ rounds: number; tokens: number }>("SELECT rounds, tokens FROM watch_budget").one());
    expect(spent.rounds).toBe(2);
    expect(spent.tokens).toBe(16_000);
    expect(world.sent.filter((each) => each.reply)).toHaveLength(0);
    // (The day's calls used up: none is made, and what is opened is said as ever.)
    await runInDurableObject(brainOf(chat), async (_o, state) => state.storage.sql.exec("UPDATE watch_budget SET rounds = 100"));
    await signed("issue_comment", commented(made).payload);
    const next = thing("issue");
    await signed(next.opened.event, next.opened.payload);
    await settle(chat);
    expect(decisions()).toHaveLength(2);
    expect(textsTo(chat).filter((each) => !each.reply)).toHaveLength(2);
  });

  it("asks the filter first where one is set, with facts and no words", async () => {
    (env as any).WATCH_FILTER_MODEL = "cheap";
    const chat = newChat();
    await watch(chat);
    const { made, opened } = thing("issue");
    await signed(opened.event, opened.payload);
    await settle(chat);
    world.decisions.push({ send: false, text: "", remind: [], covers: ["e1"] });
    await signed("issue_comment", commented(made, "secret words").payload);
    await settle(chat);
    const filter = world.asked.find((each) => each.name === "filter")!;
    expect(filter.model).toBe("cheap");
    expect(filter.input).not.toContain("secret words");
    expect(world.sent.filter((each) => each.reply)).toHaveLength(0);
    expect((await told(chat)).map((each) => each.message_ref)).toEqual([null]);
  });
});

describe("updates whose GitHub events do not reach here yet (§5): waiting, said, and started by themselves, as #223's watches", () => {
  const setRows = async (chat: string) => (await registry().repoWatches(TENANT, chat)).map((each: any) => `${each.kind}:${each.status}`).sort();

  it("watches what is opened at once and lets only the kinds of update that lack their events wait, saying what is missing and who can turn it on", async () => {
    world.appEvents = ["issues", "pull_request"];
    world.installEvents = ["issues", "pull_request"];
    const chat = newChat();
    const set = await watch(chat);
    expect(set.ok).toBe(true);
    expect(await setRows(chat)).toEqual(["issue.comment:waiting", "issue.state:active", "issue:active", "pr.comment:waiting", "pr.line:waiting", "pr.request:active", "pr.review:waiting", "pr.state:active", "pr:active"]);
    await settle(chat);
    const said = textsTo(chat).map((each) => each.text).join("\n");
    expect(said).toMatch(/Issue comment/);
    expect(said).toMatch(/Pull request review/);
    expect(said).toMatch(/开通后会自动开始/);
    // What is opened is said meanwhile, as ever.
    const { opened } = thing("issue");
    await signed(opened.event, opened.payload);
    await settle(chat);
    expect(textsTo(chat).some((each) => each.text.includes("新 issue"))).toBe(true);
  });

  it("starts the waiting kinds by itself once GitHub sends their events, says so, and then tells of a comment", async () => {
    world.appEvents = ["issues", "pull_request"];
    world.installEvents = ["issues", "pull_request"];
    const chat = newChat();
    await watch(chat);
    await settle(chat);
    world.appEvents = [...ALL_EVENTS];
    world.installEvents = [...ALL_EVENTS];
    await signed("installation", { action: "new_permissions_accepted", installation: { id: Number(INSTALLATION) }, sender: sender() });
    await settle(chat);
    expect(await setRows(chat)).toEqual(["issue.comment:active", "issue.state:active", "issue:active", "pr.comment:active", "pr.line:active", "pr.request:active", "pr.review:active", "pr.state:active", "pr:active"]);
    expect(textsTo(chat).some((each) => /已开始关注/.test(each.text) && /评论/.test(each.text))).toBe(true);
    const { made, opened } = thing("issue");
    await signed(opened.event, opened.payload);
    await settle(chat);
    world.decisions.push({ send: true, text: "bob 评论了", remind: [], covers: ["e1"] });
    await signed("issue_comment", commented(made, "after", sender("bob", 12), Date.now() + 1000).payload);
    await settle(chat);
    expect(world.sent.filter((each) => each.reply)).toHaveLength(1);
  });

  it("gives a watch set before updates were known its kinds of update, by the same rule: waiting (and said) where their events are missing", async () => {
    world.appEvents = ["issues", "pull_request"];
    world.installEvents = ["issues", "pull_request"];
    const chat = newChat();
    await watch(chat, []);
    expect(await setRows(chat)).toEqual(["issue:active", "pr:active"]);
    // As a watch made before there were updates (nobody chose its kinds of update): marked once to be given them (by
    // default on), and the registry sees to it.
    await runInDurableObject(registry(), async (_o, state) => state.storage.sql.exec("DELETE FROM watch_updates_chosen WHERE chat = ?", chat));
    await registry().giveUpdatesTo(TENANT, chat);
    await settle(chat);
    expect(await setRows(chat)).toEqual(["issue.comment:waiting", "issue.state:active", "issue:active", "pr.comment:waiting", "pr.line:waiting", "pr.request:active", "pr.review:waiting", "pr.state:active", "pr:active"]);
    expect(textsTo(chat).some((each) => /Issue comment/.test(each.text))).toBe(true);
  });
});

describe("a repository reached only through a webhook of its own that is not sent some kinds of update (§5)", () => {
  it("watches what it can and says which kinds of update will not be told, and why; never refuses the whole watch for them", async () => {
    // (Not covered by the App: its own webhook, pinged with only the events it is sent.)
    world.installEvents = [...ALL_EVENTS];
    await registry().linkGithubRepo("solo/hooked", TENANT);
    await registry().notePing("solo/hooked", { events: ["issues", "pull_request", "issue_comment"], active: true });
    const chat = newChat();
    const set = (await githubWatchRepo.run(context(chat, "@bot 关注 solo/hooked 的 issue 和 PR，更新也说"), { action: "watch", repository: "solo/hooked", kinds: null, updates: null })) as any;
    expect(set.ok).toBe(true);
    expect(set.note).toMatch(/reviews: /);
    expect(set.note).toMatch(/Pull request review/);
    const rows = (await registry().repoWatches(TENANT, chat)).map((each: any) => `${each.kind}:${each.status}`).sort();
    expect(rows).toEqual(["issue.comment:active", "issue.state:active", "issue:active", "pr.comment:active", "pr.request:active", "pr.state:active", "pr:active"]);
  });
});

// Acceptance cases from the review of c156b72 (review 6144904206), as written.
describe("Review of the implementation: held across a weekend, in the thread, explicit off kept, receipts, own events, recovery", () => {
  it("sends updates inside the first notice's topic", async () => {
    const chat = newChat();
    await watch(chat);
    const { made, opened } = thing("issue");
    await signed(opened.event, opened.payload);
    await settle(chat);
    world.decisions.push({send: true, text: "评论到了", remind: [], covers: ["e1"]});
    await signed("issue_comment", commented(made).payload);
    await settle(chat);
    expect((world.sent.find(m => m.reply) as any)?.inThread).toBe(true);
  });

  it("respects explicitly switching all updates off while the migration is pending", async () => {
    const chat = newChat();
    await watch(chat, []);
    await registry().giveUpdatesTo(TENANT, chat);
    await watch(chat, []);
    await settle(chat);
    const active = (await registry().repoWatches(TENANT, chat)).map((r:any) => r.kind).sort();
    expect(active).toEqual(["issue","pr"]);
  });

  it("does not record an overflow update as delivered while the summary is still waiting", async () => {
    const chat = newChat();
    await watch(chat);
    const { made } = thing("issue");
    await runInDurableObject(brainOf(chat), async (o,state) => {
      await o.inspect();
      for (let i=0; i<WATCH_UPDATE_SINGLES; i++)
        state.storage.sql.exec("INSERT INTO watch_sent (idem, hour, repo_id, kind) VALUES (?, ?, 701, 'update')", "prior-" + i, Math.floor(Date.now()/HOUR));
    });
    world.decisions.push({send:true, text:"第七条", remind:[], covers:["e1"]});
    await signed("issue_comment", commented(made).payload);
    await settle(chat);
    expect(world.sent).toHaveLength(0);
    expect((await told(chat)).filter(r => r.message_ref)).toHaveLength(0);
  });

  it("keeps a Friday evening update until Monday opening", async () => {
    const clock = vi.spyOn(Date, "now");
    try {
      clock.mockReturnValue(Date.parse("2026-12-04T10:00:00Z")); // Fri 18:00
      await registry().setWatchHours(TENANT, {zone:"Asia/Shanghai",days:[1,2,3,4,5],from:9,to:19});
      const chat = newChat();
      await watch(chat);
      const { made } = thing("issue");
      clock.mockReturnValue(Date.parse("2026-12-04T12:00:00Z")); // Fri 20:00
      await signed("issue_comment", commented(made).payload);
      await settle(chat);
      expect(await pending(chat)).toBe(1);
      const times = await runInDurableObject(brainOf(chat), async (_o, state) => state.storage.sql.exec('SELECT received_at, status FROM watch_events').one());
        const budget=await runInDurableObject(brainOf(chat),(_b,state)=>state.storage.sql.exec("SELECT COALESCE(SUM(rounds), 0) AS rounds FROM watch_budget").one().rounds);
    expect({calls:decisions().length,rounds:budget}).toEqual({calls:0,rounds:0});
      clock.mockReturnValue(Date.parse("2026-12-07T01:00:00Z")); // Mon 09:00
      world.decisions.push({send:true, text:"周五的更新", remind:[], covers:["e1"]});
      await runInDurableObject(brainOf(chat), async o => o.alarm());
        expect(decisions()).toHaveLength(1);
      expect(world.sent).toHaveLength(1);
    } finally {
      clock.mockRestore();
    }
  });

  it("continues delivering requested reviews when the subscribed pull_request event is sufficient", async () => {
    world.installEvents = ["issues", "pull_request"];
    world.appEvents = ["issues", "pull_request"];
    const chat = newChat();
    await watch(chat);
    const {made} = thing("pr");
    world.decisions.push({send:true,text:"请 review",remind:[],covers:["e1"]});
    await signed("pull_request",reviewRequested(made,{id:21,login:"reviewer"}));
    await settle(chat);
    expect(decisions()).toHaveLength(1);
  });

  it("sends a fresh update for its first open window after an interrupted judgment", async () => {
    const chat = newChat();
    await watch(chat);
    const {made} = thing("issue");
    await signed("issue_comment",commented(made).payload);
    await runDurableObjectAlarm(registry());
    await runInDurableObject(brainOf(chat), async(_o,state)=>{
      expect(state.storage.sql.exec("SELECT COUNT(*) AS n FROM watch_events").one().n).toBe(1);
      state.storage.sql.exec("UPDATE watch_events SET status='judging', received_at=received_at-600000");
    });
    world.decisions.push({send:true,text:"更新",remind:[],covers:["e1"]});
    await settle(chat);
    expect(decisions()).toHaveLength(1);
  });
});

describe("before each attempt, every update a message tells of is looked at again (review on c156b72)", () => {
  it("says only those that still stand, rendered afresh from their facts, with no reminder and none of the old words, where any no longer does", async () => {
    const chat = newChat();
    await watch(chat);
    const { made, opened } = thing("pr");
    await signed(opened.event, opened.payload);
    await settle(chat);
    world.decisions.push({ send: true, text: "模型写的措辞：评论和 review 请求都到了", remind: ["c2"], covers: ["e1", "e2"] });
    world.busy = true;
    await signed("issue_comment", commented(made, "a comment", sender("bob", 12), Date.now() + 1000).payload);
    await signed("pull_request", reviewRequested(made, { id: 21, login: "carol" }, iso(Date.now() + 1000)));
    await settle(chat);
    expect(decisions()).toHaveLength(1);
    // Review requests are turned off before it goes: that one no longer stands.
    await watch(chat, ["comment", "state"]);
    world.busy = false;
    await runInDurableObject(brainOf(chat), async (_o, state) => state.storage.sql.exec("UPDATE outbox SET next_at = 0"));
    await settle(chat);
    const said = world.sent.filter((each) => each.reply);
    expect(said).toHaveLength(1);
    expect(said[0].text).not.toContain("模型写的措辞");
    expect(said[0].text).toContain("bob 评论了");
    expect(said[0].text).not.toContain("请求 review");
    expect(said[0].mentions).toEqual([]);
    // (What it no longer tells of is judged, not told by it; what it tells of is told by it.)
    const marks = await told(chat);
    expect(marks.filter((each) => each.message_ref).length).toBe(1);
  });

  it("lets go of what it kept to say once it is sent, in the same step", async () => {
    const chat = newChat();
    await watch(chat);
    const { made, opened } = thing("issue");
    await signed(opened.event, opened.payload);
    await settle(chat);
    world.decisions.push({ send: true, text: "评论", remind: [], covers: ["e1"] });
    await signed("issue_comment", commented(made).payload);
    await settle(chat);
    const left = await runInDurableObject(brainOf(chat), async (_o, state) => state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM watch_out").one().n);
    expect(left).toBe(0);
  });

  it("lists a repository reached only through its own webhook with the updates it does cover, nothing more", async () => {
    await registry().linkGithubRepo("solo/hooked", TENANT);
    await registry().notePing("solo/hooked", { events: ["issues", "pull_request", "issue_comment"], active: true });
    const chat = newChat();
    await githubWatchRepo.run(context(chat, "@bot 关注 solo/hooked 的 issue 和 PR，更新也说"), { action: "watch", repository: "solo/hooked", kinds: null, updates: null });
    const { watchListOf } = await import("../src/connectors/github-watch");
    const list = await watchListOf(env as any, TENANT, { connector: "feishu", app_id: APP, chat });
    // (Review requests reach here by pull_request; reviews, by pull_request_review, do not: listed as they are.)
    expect("say" in list && list.say).toContain("更新：评论、状态变化、review 请求）");
  });
});

// The second review round on 6ee0c26 (review 6145005389), as written.
describe("The second review: receipts, leases, a withdrawn root, the user's choice, line comments, a weekend at the hand-off", () => {
  it("records only summarized events when one category was disabled before the receipt", async () => {
    const chat = newChat();
    await watch(chat);
    const { made } = thing("pr");
    await runInDurableObject(brainOf(chat), async (o, state) => {
      await o.inspect();
      for (let i=0; i<WATCH_UPDATE_SINGLES; i++)
        state.storage.sql.exec("INSERT INTO watch_sent (idem,hour,repo_id,kind) VALUES (?,?,701,'update')", "before"+i, Math.floor(Date.now()/HOUR));
    });
    world.decisions.push({send:true,text:"评论和请求",remind:[],covers:["e1","e2"]});
    await signed("issue_comment", commented(made).payload);
    await signed("pull_request", reviewRequested(made,{id:21,login:"carol"}));
    await settle(chat);
    await watch(chat, ["comment"]);
    await runInDurableObject(brainOf(chat), async(_o,state) => state.storage.sql.exec("UPDATE watch_update_pending SET aside_at = aside_at - 3600000"));
    await settle(chat);
    expect(world.sent.map(row=>row.text).join(" ")).toContain("评论 1");
    expect((await told(chat)).filter(row=>row.message_ref)).toHaveLength(1);
  });

  it("schedules a wake at the remaining judgment lease in a quiet group", async () => {
    const chat = newChat();
    await watch(chat);
    const {made}=thing("issue");
    await signed("issue_comment", commented(made).payload);
    await runDurableObjectAlarm(registry());
    const until = Date.now()+240000;
    const next=await runInDurableObject(brainOf(chat), async(o,state) => {
      expect(state.storage.sql.exec("SELECT COUNT(*) AS n FROM watch_events").one().n).toBe(1);
      state.storage.sql.exec("UPDATE watch_events SET status='judging',next_at=?",until);
      await state.storage.deleteAlarm();
      await o.alarm();
      return await state.storage.getAlarm();
    });
    expect(next).not.toBeNull();
    expect(next!).toBeLessThanOrEqual(until+1000);
  });

  it("makes a new root for the next public update after a definitively withdrawn root", async () => {
    const chat = newChat();
    await watch(chat);
    const { made, opened } = thing("issue");
    await signed(opened.event,opened.payload);
    await settle(chat);
    missingRoot="om_1";
    try {
      for(let i=0;i<2;i++) {
        world.decisions.push({send:true,text:"新进展",remind:[],covers:["e1"]});
        await signed("issue_comment",commented(made).payload);
        await settle(chat);
      }
      expect(world.sent.length).toBeGreaterThan(1);
    } finally { missingRoot=""; }
  });

  it("keeps the user's choice when it arrives during background migration lookups", async () => {
    const chat = newChat();
    await watch(chat, []);
    await runInDurableObject(registry(), async(_o,state) => state.storage.sql.exec("DELETE FROM watch_updates_chosen WHERE chat=?", chat));
    const { giveUpdates }=await import("../src/connectors/github-watch");
    const original=globalThis.fetch;
    let announce!:()=>void;
    let release!:()=>void;
    const paused=new Promise<void>(r=>announce=r);
    const resume=new Promise<void>(r=>release=r);
    let stopOnce=true;
    vi.stubGlobal("fetch",async(...args:Parameters<typeof fetch>)=>{
      if(stopOnce){stopOnce=false; announce(); await resume;}
      return original(...args);
    });
    const running=giveUpdates(env as any,TENANT,chat);
    await paused;
    try { await watch(chat,[]); } finally { release(); }
    expect(await running).toBe(true);
    expect((await registry().repoWatches(TENANT,chat)).map((r:any)=>r.kind).sort()).toEqual(["issue","pr"]);
  });

  it("accepts a line comment when the installation subscribes to line comments only among PR comment events", async()=>{
    world.installEvents=world.appEvents=["issues","pull_request","pull_request_review_comment"];
    const chat=newChat();
    await watch(chat);
    const {made}=thing("pr");
    const comment=commented(made);
    world.decisions.push({send:true,text:"一条行内评论",remind:[],covers:["e1"]});
    await signed("pull_request_review_comment",{...comment.payload,pull_request:{number:made.number}});
    await settle(chat);
    expect(decisions()).toHaveLength(1);
  });

  it("delivers an already accepted Friday update if its first group handoff is Monday morning",async()=>{
    const clock=vi.spyOn(Date,"now");
    try {
      clock.mockReturnValue(Date.parse("2026-12-04T10:00:00Z"));
      await registry().setWatchHours(TENANT,{zone:"Asia/Shanghai",days:[1,2,3,4,5],from:9,to:19});
      const chat=newChat();
      await watch(chat);
      const {made}=thing("issue");
      clock.mockReturnValue(Date.parse("2026-12-04T12:00:00Z"));
      await signed("issue_comment",commented(made).payload);
      const kept=await runInDurableObject(registry(),async(_o,state)=>state.storage.sql.exec("SELECT COUNT(*) AS n FROM watch_intake WHERE done=0 AND what='update'").one().n);
      expect(kept).toBe(1);
      clock.mockReturnValue(Date.parse("2026-12-07T01:00:00Z"));
      world.decisions.push({send:true,text:"更新",remind:[],covers:["e1"]});
      await settle(chat);
      expect(decisions()).toHaveLength(1);
      expect(world.sent).toHaveLength(1);
    } finally {clock.mockRestore();}
  });
});

describe("a decision is kept whole and never mended (§10.1 c)", () => {
  async function queued(chat: string, text: string, body = "原来的评论") {
    const { made, opened } = thing("issue");
    await signed(opened.event, opened.payload);
    await settle(chat);
    world.decisions.push({ send: true, text, remind: [], covers: ["e1"] });
    world.busy = true;
    const comment = commented(made, body, sender("bob", 12), Date.now() + 1000);
    await signed("issue_comment", comment.payload);
    await settle(chat);
    return { made, id: comment.id };
  }
  const release = async (chat: string) => {
    world.busy = false;
    await runInDurableObject(brainOf(chat), async (_o, state) => state.storage.sql.exec("UPDATE outbox SET next_at = 0"));
    await settle(chat);
  };

  it("says only the facts where a comment it was made from was edited since", async () => {
    const chat = newChat();
    await watch(chat);
    const { id } = await queued(chat, "模型的措辞：bob 说的是 A");
    world.comments.get(id)!.body = "改过的评论：其实是 B";
    await release(chat);
    const said = world.sent.filter((each) => each.reply);
    expect(said).toHaveLength(1);
    expect(said[0].text).not.toContain("模型的措辞");
    expect(said[0].text).toContain("bob 评论了");
  });

  it("makes the link from the repository's name as it is when it goes", async () => {
    const chat = newChat();
    await watch(chat);
    const { made } = await queued(chat, "一条评论");
    siteName = "acme/site-two";
    await release(chat);
    const said = world.sent.filter((each) => each.reply)[0].text;
    expect(said).toContain(`https://github.com/acme/site-two/issues/${made.number}`);
    expect(said).not.toContain(`https://github.com/acme/site/issues/`);
  });

  it("keeps a decision made of the facts once it was made, on every later attempt, even where what changed changes back", async () => {
    const chat = newChat();
    await watch(chat);
    await queued(chat, "模型的措辞：一条评论");
    // Comments turned off: on the next attempt (still refused) the decision is made anew, of the facts.
    await watch(chat, ["state", "review"]);
    await runInDurableObject(brainOf(chat), async (_o, state) => state.storage.sql.exec("UPDATE outbox SET next_at = 0"));
    await settle(chat);
    const after = await runInDurableObject(brainOf(chat), async (_o, state) => state.storage.sql.exec<{ item: string }>("SELECT item FROM watch_out WHERE kind = 'update'").toArray());
    // (Nothing it told of still stands: there is nothing left to say, and nothing is kept.)
    expect(after).toHaveLength(0);
    await watch(chat, ["comment", "state", "review"]);
    await release(chat);
    expect(world.sent.filter((each) => each.text.includes("模型的措辞"))).toHaveLength(0);
  });
});

// The third review round on f1f0e8d (review 6145189006), as written.
describe("The third review: a removed watch, the attempted cover set, the window re-checked before sending", () => {
  it("keeps a legacy repository unfollowed when migration commits after unwatch", async () => {
    const chat = newChat();
    await watch(chat, []);
    await runInDurableObject(registry(), async(_o,state) => state.storage.sql.exec("DELETE FROM watch_updates_chosen WHERE chat=?", chat));
    const { giveUpdates }=await import("../src/connectors/github-watch");
    const original=globalThis.fetch;
    let pause!:()=>void, release!:()=>void;
    const atNetwork=new Promise<void>(r=>pause=r);
    const resumed=new Promise<void>(r=>release=r);
    let once=true;
    vi.stubGlobal("fetch",async(...args:Parameters<typeof fetch>)=>{
      if(once){ once=false; pause(); await resumed; }
      return original(...args);
    });
    const running=giveUpdates(env as any,TENANT,chat);
    await atNetwork;
    try { expect(await registry().unwatchRepo(TENANT,chat,REPO.id)).toBe(2); }
    finally { release(); }
    await running;
    expect(await registry().repoWatches(TENANT,chat)).toHaveLength(0);
  });

  it("limits uncertain summary accounting to the keys actually attempted",async()=>{
    const chat=newChat();
    await watch(chat);
    const {made}=thing("pr");
    await runInDurableObject(brainOf(chat),async(o,state)=>{
      await o.inspect();
      for(let i=0;i<WATCH_UPDATE_SINGLES;i++)
        state.storage.sql.exec("INSERT INTO watch_sent (idem,hour,repo_id,kind) VALUES (?,?,701,'update')","prior"+i,Math.floor(Date.now()/HOUR));
    });
    world.decisions.push({send:true,text:"评论和请求",remind:[],covers:["e1","e2"]});
    await signed("issue_comment",commented(made).payload);
    await signed("pull_request",reviewRequested(made,{id:21,login:"carol"}));
    await settle(chat);
    await watch(chat,["comment"]);
    let attempted="";
    const mock=globalThis.fetch;
    vi.stubGlobal("fetch",async(...args:Parameters<typeof fetch>)=>{
      const [input,init]=args;
      if(new URL(typeof input==="string"?input:input instanceof URL?input.href:input.url).pathname.endsWith("/im/v1/messages") && init?.method==="POST") {
        attempted=String(init.body);
        throw new Error("delivery receipt unavailable");
      }
      return mock(...args);
    });
    await runInDurableObject(brainOf(chat),async(o,state)=>{
      state.storage.sql.exec("UPDATE watch_update_pending SET aside_at=aside_at-3600000");
      await o.alarm();
      const p=state.storage.sql.exec("SELECT o.uncertain AS uncertain,json_array_length(w.item,'$.counted') AS counted FROM outbox o JOIN watch_out w ON w.idem=o.idem WHERE w.kind='update-summary'").one();
      expect(p).toEqual({uncertain:1,counted:1});
      state.storage.sql.exec("UPDATE outbox SET next_at=0,first_attempt_at=first_attempt_at-3700000 WHERE idem LIKE 'watch-updates:%'");
      await o.alarm();
    });
    expect(attempted).toContain("评论 1");
    expect((await told(chat)).filter(row=>row.message_ref)).toHaveLength(1);
  });

  it("holds an update if a repository check crosses the end of working hours",async()=>{
    const clock=vi.spyOn(Date,"now");
    try{
      clock.mockReturnValue(Date.parse("2026-12-02T10:58:00Z"));
      const chat=newChat();
      await registry().setWatchHours(TENANT,{zone:"Asia/Shanghai",days:[1,2,3,4,5],from:9,to:19});
      await watch(chat);
      const {made}=thing("issue");
      world.busy=true;
      world.decisions.push({send:true,text:"一条更新",remind:[],covers:["e1"]});
      await signed("issue_comment",commented(made).payload);
      await settle(chat);
      expect(decisions()).toHaveLength(1);
      expect(world.sent).toHaveLength(0);
      clock.mockReturnValue(Date.parse("2026-12-02T10:59:59Z"));
      world.busy=false;
      const mock=globalThis.fetch;
      let advanced=false;
      vi.stubGlobal("fetch",async(...args:Parameters<typeof fetch>)=>{
        if(String(args[0]).endsWith("/repositories/701")) {
          clock.mockReturnValue(Date.parse("2026-12-02T11:00:01Z")); advanced=true;
        }
        return mock(...args);
      });
      await runInDurableObject(brainOf(chat),async(o,state)=>{
        state.storage.sql.exec("UPDATE outbox SET next_at=0 WHERE status='pending'");
        await o.alarm();
      });
      expect(advanced).toBe(true);
      expect(world.sent).toHaveLength(0);
    } finally {clock.mockRestore();}
  });
});

describe("an update in a private repository counts only from when the chat's link to it began (updateStandsHere, §10.1)", () => {
  const SECRET = { id: 703, full_name: "acme/secret", private: true };
  const link = (chat: string) => registry().linkChatRepo(TENANT, chat, "acme/secret", { repo_id: 703, installation: INSTALLATION, app_id: APP, tenant_key: ORG });
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const comment = (made: Thing, at: number, body = "一条评论") => {
    const id = ++commentIds;
    world.comments.set(id, { body });
    return { action: "created", repository: SECRET, sender: sender("bob", 12), installation: { id: Number(INSTALLATION) }, issue: { number: made.number }, comment: { id, body, user: sender("bob", 12), created_at: iso(at) } };
  };
  /** A chat watching acme/secret, with the opened issue said; then its link made anew at T, after the watch began. */
  async function linkedAnew() {
    const chat = newChat();
    await link(chat);
    const set = (await githubWatchRepo.run(context(chat, "@bot 关注 acme/secret 的 issue 和 PR，更新也说"), { action: "watch", repository: "acme/secret", kinds: null, updates: null })) as any;
    expect(set.ok).toBe(true);
    const number = ++numbers;
    const made: Thing = { kind: "issue", id: 800_000 + number, number, title: `Secret ${number}`, login: "alice", user_id: 11, state: "open", created_at: iso(Date.now()) };
    world.things.set(number, made);
    await signed("issues", { action: "opened", repository: SECRET, sender: sender(), installation: { id: Number(INSTALLATION) }, issue: { id: made.id, number, title: made.title, user: { id: 11, login: "alice" }, created_at: made.created_at, updated_at: made.created_at } });
    await settle(chat);
    await pause(1100);
    const between = Date.now();
    await pause(1100);
    await registry().unlinkChatRepo(TENANT, chat, "acme/secret");
    await link(chat);
    const T = Date.now();
    await pause(1100);
    return { chat, made, between, T };
  }

  // (Slow by nature: many model turns and stubbed services in one test. On CI's shared runners it took 2.7–7s against the 5s default, while every file ran ~1.4x slower than on main's run; this test gets room, the default stays.)
  it("in judging: one from before T is not even judged; one from after T is", { timeout: 20_000 }, async () => {
    const { chat, made, between } = await linkedAnew();
    await signed("issue_comment", comment(made, between));
    await settle(chat);
    const budget=await runInDurableObject(brainOf(chat),(_b,state)=>state.storage.sql.exec("SELECT COALESCE(SUM(rounds), 0) AS rounds FROM watch_budget").one().rounds);
    expect({calls:decisions().length,rounds:budget}).toEqual({calls:0,rounds:0});
    world.decisions.push({ send: true, text: "新评论", remind: [], covers: ["e1"] });
    await signed("issue_comment", comment(made, Date.now()));
    await settle(chat);
    expect(decisions()).toHaveLength(1);
    expect(world.sent.filter((each) => each.reply)).toHaveLength(1);
  });

  it("in a single send: one judged before the link was made anew is not sent once its time falls before T", async () => {
    const chat = newChat();
    await link(chat);
    await githubWatchRepo.run(context(chat, "@bot 关注 acme/secret 的 issue 和 PR，更新也说"), { action: "watch", repository: "acme/secret", kinds: null, updates: null });
    const number = ++numbers;
    const made: Thing = { kind: "issue", id: 800_000 + number, number, title: `Secret ${number}`, login: "alice", user_id: 11, state: "open", created_at: iso(Date.now()) };
    world.things.set(number, made);
    await signed("issues", { action: "opened", repository: SECRET, sender: sender(), installation: { id: Number(INSTALLATION) }, issue: { id: made.id, number, title: made.title, user: { id: 11, login: "alice" }, created_at: made.created_at, updated_at: made.created_at } });
    await settle(chat);
    await pause(1100);
    world.decisions.push({ send: true, text: "新评论", remind: [], covers: ["e1"] });
    world.busy = true;
    await signed("issue_comment", comment(made, Date.now()));
    await settle(chat);
    expect(decisions()).toHaveLength(1);
    await pause(1100);
    await registry().unlinkChatRepo(TENANT, chat, "acme/secret");
    await link(chat);
    world.busy = false;
    await runInDurableObject(brainOf(chat), async (_o, state) => state.storage.sql.exec("UPDATE outbox SET next_at = 0"));
    await settle(chat);
    expect(world.sent.filter((each) => each.reply)).toHaveLength(0);
  });

  it("in a summary: only what came after T is counted", async () => {
    const chat = newChat();
    await link(chat);
    await githubWatchRepo.run(context(chat, "@bot 关注 acme/secret 的 issue 和 PR，更新也说"), { action: "watch", repository: "acme/secret", kinds: null, updates: null });
    const number = ++numbers;
    const made: Thing = { kind: "issue", id: 800_000 + number, number, title: `Secret ${number}`, login: "alice", user_id: 11, state: "open", created_at: iso(Date.now()) };
    world.things.set(number, made);
    await runInDurableObject(brainOf(chat), async (o, state) => {
      await o.inspect();
      for (let i = 0; i < WATCH_UPDATE_SINGLES; i++) state.storage.sql.exec("INSERT INTO watch_sent (idem, hour, repo_id, kind) VALUES (?, ?, 703, 'update')", `before${i}`, Math.floor(Date.now() / HOUR));
    });
    await pause(1100);
    const before = Date.now();
    world.decisions.push({ send: true, text: "一条", remind: [], covers: ["e1"] });
    await signed("issue_comment", comment(made, before));
    await settle(chat);
    await pause(1100);
    await registry().unlinkChatRepo(TENANT, chat, "acme/secret");
    await link(chat);
    await pause(1100);
    world.decisions.push({ send: true, text: "两条", remind: [], covers: ["e1"] });
    await signed("issue_comment", comment(made, Date.now()));
    await settle(chat);
    await runInDurableObject(brainOf(chat), async (_o, state) => state.storage.sql.exec("UPDATE watch_update_pending SET aside_at = aside_at - 3600000"));
    await settle(chat);
    const summary = world.sent.find((each) => /条更新没有逐条说/.test(each.text));
    expect(summary?.text).toContain("还有 1 条更新");
  });
});

describe("whom an update reminds, and what the chat's words count for (outside review of #232)", () => {
  async function remindAuthor(user_id: number, before: (made: Thing, chat: string) => Promise<void>, between?: () => Promise<void>) {
    const start = world.sent.length;
    const chat = newChat();
    await watch(chat);
    const { made, opened } = thing("pr", { user_id, login: "alice" });
    await signed(opened.event, opened.payload);
    await settle(chat);
    await before(made, chat);
    world.decisions.push({ send: true, text: "alice 请看一下", remind: ["c1"], covers: ["e1"] });
    if (between) world.busy = true;
    await signed("issue_comment", commented(made).payload);
    await settle(chat);
    if (between) {
      await between();
      world.busy = false;
      await runInDurableObject(brainOf(chat), async (_o, state) => state.storage.sql.exec("UPDATE outbox SET next_at = 0"));
      await settle(chat);
    }
    const said = world.sent.slice(start).filter((each) => each.reply);
    expect(said).toHaveLength(1);
    return { said: said[0], input: JSON.parse(decisions().at(-1)!.input), chat };
  }

  it("reminds a GitHub account's person only through this chat's own app and organisation: open_ids are per app", async () => {
    const { said } = await remindAuthor(9201, async (made) => void (await bindGithub(made.user_id, "ou_amy")));
    expect(said.mentions).toEqual(["ou_amy"]);
    // The same open_id, authorised through another chat app of the tenant: another person here, or nobody.
    const other = await remindAuthor(9202, async (made) => void (await bindGithub(made.user_id, "ou_amy", { app_id: "cli_other" })));
    expect(other.input.candidates[0].in_chat).toBe(false);
    expect(other.said.mentions).toEqual([]);
    expect(other.said.text).toContain("alice");
    // Through this app, but in another organisation.
    const elsewhere = await remindAuthor(9203, async (made) => void (await bindGithub(made.user_id, "ou_amy", { tenant_key: "org_other" })));
    expect(elsewhere.said.mentions).toEqual([]);
  });

  it("looks again at the account's binding before each attempt: given up, or now another person's, and it says the facts alone", async () => {
    const gone = await remindAuthor(9211, async (made) => void (await bindGithub(made.user_id, "ou_amy")), () => unbindGithub(9211));
    expect(gone.said.mentions).toEqual([]);
    expect(gone.said.text).not.toContain("请看一下");
    const moved = await remindAuthor(9212, async (made) => void (await bindGithub(made.user_id, "ou_amy")), async () => {
      await unbindGithub(9212);
      await bindGithub(9212, "ou_bob");
    });
    expect(moved.said.mentions).toEqual([]);
    expect(moved.said.text).not.toContain("请看一下");
    // Bound again by the same person (a new binding): not the one decided on, either.
    const again = await remindAuthor(9213, async (made) => void (await bindGithub(made.user_id, "ou_amy")), async () => {
      await unbindGithub(9213);
      await bindGithub(9213, "ou_amy");
    });
    expect(again.said.mentions).toEqual([]);
  });

  it("counts who here spoke of the thing only by its full link in this repository, never by a bare number, and never reminds them for it", async () => {
    const note = (chat: string, id: string, person: string, text: string) => listen(chat).then(() => runInDurableObject(brainOf(chat), async (_o, state) => state.storage.sql.exec("INSERT INTO side_chat (source, source_id, session_key, person, text, received_at, gen) VALUES ('feishu', ?, 'chat', ?, ?, ?, 1)", id, person, text, Date.now())));
    const bare = await remindAuthor(9221, async (made, chat) => {
      const n = made.number;
      // (In a chat that watches several repositories a bare number names nothing; nor does another repository's link, or a longer number's.)
      await note(chat, "b1", "ou_amy", `#${n} 我来看`);
      await note(chat, "b2", "ou_bob", `看下 /${n}`);
      await note(chat, "b3", "ou_carol", `https://github.com/acme/other/pull/${n}`);
      await note(chat, "b4", "ou_carol", `https://github.com/acme/site/pull/${n}0`);
      // (Nor the same path under another site, a mirror's; nor the number with more to its name.)
      await note(chat, "b5", "ou_amy", `https://mirror.example/github.com/acme/site/pull/${n}`);
      await note(chat, "b6", "ou_bob", `https://github.com/acme/site/pull/${n}-notes`);
    });
    expect(bare.input.people_here_who_spoke_of_it).toBe(0);
    const linked = await remindAuthor(9222, async (made, chat) => {
      await note(chat, "l1", "ou_amy", `https://GitHub.com/acme/site/issues/${made.number}#issuecomment-1 这个我看过`);
      await note(chat, "l2", "ou_bob", `见 github.com/acme/site/pull/${made.number}`);
      // (With the default port written out: the same address, found by what the chat keeps too.)
      await note(chat, "l3", "ou_carol", `https://github.com:443/acme/site/pull/${made.number}`);
    });
    expect(linked.input.people_here_who_spoke_of_it).toBe(3);
    // Who spoke of it is no candidate: the author alone is, and not known here as anyone, so nobody is reminded.
    expect(linked.input.candidates.map((each: any) => each.role)).toEqual(["author"]);
    expect(linked.said.mentions).toEqual([]);
    // (Nothing any of them wrote is given to the model: only how many.)
    expect(JSON.stringify(linked.input)).not.toContain("这个我看过");
  });

  it("keeps what it says out of the conversation: private, its words wiped once sent, never an answer anyone reads back", async () => {
    const { chat } = await remindAuthor(9231, async () => undefined);
    await runInDurableObject(brainOf(chat), async (_o, state) => {
      const rows = state.storage.sql.exec<{ idem: string; text: string; private: number; run_id: string | null }>("SELECT idem, text, private, run_id FROM outbox WHERE idem LIKE 'watch%'").toArray();
      expect(rows.length).toBe(2);
      expect(rows.every((each) => each.private === 1 && each.text === "" && each.run_id === null)).toBe(true);
      expect(state.storage.sql.exec("SELECT 1 FROM said").toArray()).toHaveLength(0);
      expect(state.storage.sql.exec("SELECT 1 FROM items i JOIN sessions s ON s.id = i.session_id WHERE s.session_key = 'system:repo-watch'").toArray()).toHaveLength(0);
    });
  });
});

describe("which of the two the model is to pick: watching (by event) or a timer (by time)", () => {
  it("says so in each tool's own description, naming the other", async () => {
    const { TOOLS } = await import("../src/brain/tools");
    const timer = TOOLS.find((each: any) => each.name === "set_timer") as any;
    expect(timer.description).toContain("github_watch_repo");
    expect(githubWatchRepo.description).toContain("set_timer");
    expect(githubWatchRepo.description).toMatch(/summary|digest/);
  });
});

describe("second outside review of #232 (against de3d979)", () => {
  it("tells of a person closing or reopening an issue that was opened through the App: the issue's own mark is who made it, not who acted", () => {
    const issue = { number: 9, updated_at: iso(Date.now()), performed_via_github_app: { id: 4343 } };
    expect(updateOf("issues", { action: "closed", repository: REPO, sender: sender("carol", 21), issue }, "4343")?.action).toBe("closed");
    expect(updateOf("issues", { action: "reopened", repository: REPO, sender: sender("carol", 21), issue }, "4343")?.action).toBe("reopened");
    const pr = { number: 9, merged: true, updated_at: iso(Date.now()), performed_via_github_app: { id: 4343 } };
    expect(updateOf("pull_request", { action: "closed", repository: REPO, sender: sender("carol", 21), pull_request: pr }, "4343")?.action).toBe("merged");
    expect(updateOf("pull_request", { action: "review_requested", repository: REPO, sender: sender("carol", 21), requested_reviewer: { id: 22, login: "dan" }, pull_request: pr }, "4343")?.watch).toBe("pr.request");
    // (What the App itself does, as its bot, is still left out; and what it writes, by the comment's own mark.)
    expect(updateOf("issues", { action: "closed", repository: REPO, sender: sender("ours[bot]", 99, "Bot"), issue }, "4343")).toBeUndefined();
    const comment = { id: 5, created_at: iso(Date.now()), performed_via_github_app: { id: 4343 } };
    expect(updateOf("issue_comment", { action: "created", repository: REPO, sender: sender("carol", 21), issue: { number: 9 }, comment }, "4343")).toBeUndefined();
  });

  it("counts who spoke of the thing only from what listening keeps now: this generation, within retention, while on", async () => {
    const chat = newChat();
    await watch(chat);
    const { made, opened } = thing("pr");
    await signed(opened.event, opened.payload);
    await settle(chat);
    const link = `https://github.com/acme/site/pull/${made.number}`;
    await runInDurableObject(brainOf(chat), async (_o, state) => {
      state.storage.sql.exec("INSERT OR REPLACE INTO meta (key, value) VALUES ('listening', ?)", JSON.stringify({ on: true, gen: 3, retention_ms: 7 * 24 * HOUR, conf: 0 }));
      const add = (id: string, person: string, gen: number, at: number) => state.storage.sql.exec("INSERT INTO side_chat (source, source_id, session_key, person, text, received_at, gen) VALUES ('feishu', ?, 'chat', ?, ?, ?, ?)", id, person, link, at, gen);
      add("g3", "ou_amy", 3, Date.now());
      add("g2", "ou_bob", 2, Date.now());
      add("old", "ou_carol", 3, Date.now() - 8 * 24 * HOUR);
    });
    world.decisions.push({ send: false, text: "", remind: [], covers: ["e1"] });
    await signed("issue_comment", commented(made).payload);
    await settle(chat);
    expect(JSON.parse(decisions().at(-1)!.input).people_here_who_spoke_of_it).toBe(1);
    // Listening turned off: nothing it kept counts.
    const { made: other, opened: second } = thing("pr");
    await signed(second.event, second.payload);
    await settle(chat);
    await runInDurableObject(brainOf(chat), async (_o, state) => {
      state.storage.sql.exec("INSERT OR REPLACE INTO meta (key, value) VALUES ('listening', ?)", JSON.stringify({ on: false, gen: 3, retention_ms: 7 * 24 * HOUR, conf: 0 }));
      state.storage.sql.exec("INSERT INTO side_chat (source, source_id, session_key, person, text, received_at, gen) VALUES ('feishu', 'off', 'chat', 'ou_amy', ?, ?, 3)", `https://github.com/acme/site/pull/${other.number}`, Date.now());
    });
    world.decisions.push({ send: false, text: "", remind: [], covers: ["e1"] });
    await signed("issue_comment", commented(other).payload);
    await settle(chat);
    expect(JSON.parse(decisions().at(-1)!.input).people_here_who_spoke_of_it).toBe(0);
  });

  it("settles a model call on the day it was reserved on, though it ends after midnight UTC", async () => {
    const midnight = Math.ceil(Date.now() / (24 * HOUR)) * 24 * HOUR;
    vi.useFakeTimers({ now: midnight - 30_000, toFake: ["Date"] });
    try {
      const chat = newChat();
      await watch(chat);
      const { made, opened } = thing("issue");
      await signed(opened.event, opened.payload);
      await settle(chat);
      world.onModel = () => void vi.setSystemTime(midnight + 30_000);
      // (Another conversation's call meanwhile neither moves the clock meant for the judging's call nor takes its answer.)
      world.onRead = otherConversationAsks;
      world.decisions.push({ send: false, text: "", remind: [], covers: ["e1"] });
      await signed("issue_comment", commented(made).payload);
      await settle(chat);
      const days = await runInDurableObject(brainOf(chat), async (_o, state) => state.storage.sql.exec<{ day: string; rounds: number; tokens: number }>("SELECT day, rounds, tokens FROM watch_budget ORDER BY day").toArray());
      const before = new Date(midnight - 30_000).toISOString().slice(0, 10);
      expect(days.find((each) => each.day === before)).toMatchObject({ rounds: 1, tokens: 500 });
      expect(days.filter((each) => each.day !== before).every((each) => each.tokens === 0 && each.rounds === 0)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reads a batch's comments at once, not one after another", async () => {
    const chat = newChat();
    await watch(chat);
    const { made, opened } = thing("pr");
    await signed(opened.event, opened.payload);
    await settle(chat);
    world.readMs = 30;
    world.decisions.push({ send: false, text: "", remind: [], covers: [] });
    // (Handed to the chat's Brain as one batch, so that only how they are read is in question: none is ripe until all
    // four are in, so a wake-up of its own in between judges nothing; then the batch's minute is made to have passed.)
    for (let i = 0; i < 4; i++) await brainOf(chat).watchUpdate({ connector: "feishu", app_id: APP, chat }, { ...updateOf("issue_comment", commented(made, `comment ${i}`, sender("bob", 12), Date.now() + i).payload)!, received_at: Date.now() });
    await runInDurableObject(brainOf(chat), async (_o, state) => state.storage.sql.exec("UPDATE watch_events SET received_at = received_at - 61000 WHERE status = 'pending'"));
    await runDurableObjectAlarm(brainOf(chat));
    expect(decisions()).toHaveLength(1);
    expect(world.mostReading).toBeGreaterThan(1);
  });

  it("is not robbed of its decision by another conversation's model call made meanwhile (the stand-in hands decisions to judging alone)", async () => {
    const chat = newChat();
    await watch(chat);
    const { made, opened } = thing("pr");
    await signed(opened.event, opened.payload);
    await settle(chat);
    world.decisions.push({ send: false, text: "", remind: [], covers: [] });
    // (As a repository's own conversation, woken late by an earlier test's webhook, asks the model in the middle of judging.)
    world.onRead = otherConversationAsks;
    await brainOf(chat).watchUpdate({ connector: "feishu", app_id: APP, chat }, { ...updateOf("issue_comment", commented(made).payload)!, received_at: Date.now() });
    await runInDurableObject(brainOf(chat), async (_o, state) => state.storage.sql.exec("UPDATE watch_events SET received_at = received_at - 61000 WHERE status = 'pending'"));
    await runDurableObjectAlarm(brainOf(chat));
    expect(decisions()).toHaveLength(1);
  });

  it("queues nothing from a judging whose lease was taken over meanwhile, or whose updates were told meanwhile", async () => {
    for (const meanwhile of ["taken", "told"] as const) {
      const chat = newChat();
      await watch(chat);
      const { made, opened } = thing("pr");
      await signed(opened.event, opened.payload);
      await settle(chat);
      const start = world.sent.length;
      world.onModel = async () => {
        world.onModel = undefined;
        await runInDurableObject(brainOf(chat), async (_o, state) => {
          if (meanwhile === "taken") state.storage.sql.exec("UPDATE watch_events SET next_at = next_at + 1 WHERE status = 'judging'");
          else state.storage.sql.exec("INSERT INTO watch_told (event_key, message_ref, at) SELECT event_key, 'other', ? FROM watch_events WHERE status = 'judging'", Date.now());
        });
      };
      world.onRead = otherConversationAsks;
      world.decisions.push({ send: true, text: "说一下", remind: [], covers: ["e1"] });
      await signed("issue_comment", commented(made).payload);
      await settle(chat);
      expect(world.sent.slice(start).filter((each) => each.reply), meanwhile).toHaveLength(0);
      const out = await runInDurableObject(brainOf(chat), async (_o, state) => state.storage.sql.exec("SELECT 1 FROM watch_out WHERE kind = 'update'").toArray());
      expect(out, meanwhile).toHaveLength(0);
      // (Not even queued and let go later: nothing was put in the outbox for it.)
      const queued = await runInDurableObject(brainOf(chat), async (_o, state) => state.storage.sql.exec("SELECT 1 FROM outbox WHERE idem LIKE 'watch-update:%'").toArray());
      expect(queued, meanwhile).toHaveLength(0);
    }
  });
});

it("review lease: an obsolete read must leave a freshly re-established watch active", async () => {
  const chat = newChat();
  await watch(chat);
  const { made } = thing("pr");
  const one = updateOf("issue_comment", commented(made).payload)!;
  await brainOf(chat).watchUpdate({connector:"feishu", app_id:APP, chat}, { ...one, received_at: Date.now()-61_000 });
  const original = globalThis.fetch;
  let started!: () => void, release!: () => void;
  const hasStarted = new Promise<void>(resolve => {started=resolve});
  const resume = new Promise<void>(resolve => {release=resolve});
  let first = true;
  vi.stubGlobal("fetch",async (...args:Parameters<typeof fetch>)=>{
    const p = new URL(String(args[0] instanceof Request ? args[0].url : args[0])).pathname;
    if (first && p.endsWith("/is_in_chat")) {
      first=false;
      started();
      await resume;
      return Response.json({code:0, data:{is_in_chat:false}});
    }
    return original(...args);
  });
  const running=runDurableObjectAlarm(brainOf(chat));
  await hasStarted;
  try {
    const changed=await runInDurableObject(brainOf(chat),(_brain,state)=>state.storage.sql.exec("UPDATE watch_events SET next_at=next_at+600000 WHERE status='judging' RETURNING event_key").toArray());
    expect(changed.length).toBe(1);
    await registry().unwatchRepo(TENANT,chat,REPO.id);
    await watch(chat);
    expect((await registry().repoWatches(TENANT,chat)).some((r:any)=>r.kind==="pr" && r.status==="active"),"new watch is active before old reply").toBe(true);
  } finally { release(); }
  await running;
  const after=await registry().repoWatches(TENANT,chat);
  expect(after.map((r:any)=>r.status),"new watch after old reply").toContain("active");
});

it("review lease: no paid decision starts when this judging lost its lease during the cheap filter", async () => {
  const chat=newChat();
  await watch(chat);
  const { made,opened }=thing("pr");
  await signed(opened.event,opened.payload); await settle(chat);
  const oldModel=(env as any).WATCH_FILTER_MODEL;
  (env as any).WATCH_FILTER_MODEL="review-filter";
  const original=globalThis.fetch;
  let changed=0;
  vi.stubGlobal("fetch",async (...args:Parameters<typeof fetch>)=>{
    const u=new URL(String(args[0] instanceof Request?args[0].url:args[0]));
    if (u.pathname.endsWith("/responses") && JSON.parse(String(args[1]?.body)).text?.format?.name==="filter") {
      const result=await original(...args);
      changed=await runInDurableObject(brainOf(chat),(_b,state)=>state.storage.sql.exec("UPDATE watch_events SET next_at=next_at+600000 WHERE status='judging' RETURNING event_key").toArray().length);
      return result;
    }
    return original(...args);
  });
  try {
    world.decisions.push({send:true,text:"公共更新",remind:[],covers:["e1"]});
    await signed("issue_comment",commented(made).payload); await settle(chat);
    expect(changed).toBe(1);
    const budget=await runInDurableObject(brainOf(chat),(_b,state)=>state.storage.sql.exec("SELECT COALESCE(SUM(rounds), 0) AS rounds FROM watch_budget").one().rounds);
    expect({calls:decisions().length,rounds:budget}).toEqual({calls:0,rounds:0});
  } finally {
    if(oldModel===undefined) delete (env as any).WATCH_FILTER_MODEL;
    else (env as any).WATCH_FILTER_MODEL=oldModel;
  }
});

it("review lease: a fresh subscription survives a delayed old reply even without a lease takeover", async () => {
  const chat = newChat();
  await watch(chat);
  const { made } = thing("pr");
  const one = updateOf("issue_comment", commented(made).payload)!;
  await brainOf(chat).watchUpdate({connector:"feishu", app_id:APP, chat}, { ...one, received_at: Date.now()-61_000 });
  const original = globalThis.fetch;
  let started!: () => void, release!: () => void;
  const hasStarted = new Promise<void>(resolve => {started=resolve});
  const resume = new Promise<void>(resolve => {release=resolve});
  let first = true;
  vi.stubGlobal("fetch",async (...args:Parameters<typeof fetch>)=>{
    const p = new URL(String(args[0] instanceof Request ? args[0].url : args[0])).pathname;
    if (first && p.endsWith("/is_in_chat")) {
      first=false;
      started();
      await resume;
      return Response.json({code:0, data:{is_in_chat:false}});
    }
    return original(...args);
  });
  const running=runDurableObjectAlarm(brainOf(chat));
  await hasStarted;
  try {
    const changed=await runInDurableObject(brainOf(chat),(_brain,state)=>state.storage.sql.exec("SELECT event_key FROM watch_events WHERE status='judging'").toArray());
    expect(changed.length).toBe(1);
    await registry().unwatchRepo(TENANT,chat,REPO.id);
    await watch(chat);
    expect((await registry().repoWatches(TENANT,chat)).some((r:any)=>r.kind==="pr" && r.status==="active"),"new watch is active before old reply").toBe(true);
  } finally { release(); }
  await running;
  const after=await registry().repoWatches(TENANT,chat);
  expect(after.map((r:any)=>r.status),"new watch after old reply").toContain("active");
});


it("review group: a fresh internal watch survives a delayed earlier external classification", async () => {
  const chat = newChat();
  await watch(chat);
  const { made } = thing("pr");
  const one = updateOf("issue_comment", commented(made).payload)!;
  await brainOf(chat).watchUpdate({connector:"feishu", app_id:APP, chat}, { ...one, received_at: Date.now()-61_000 });
  const original = globalThis.fetch;
  let started!: () => void, release!: () => void;
  const hasStarted = new Promise<void>(resolve => {started=resolve});
  const resume = new Promise<void>(resolve => {release=resolve});
  let first = true;
  vi.stubGlobal("fetch",async (...args:Parameters<typeof fetch>)=>{
    const p = new URL(String(args[0] instanceof Request ? args[0].url : args[0])).pathname;
    if (first && p.endsWith("/chats/"+chat)) {
      first=false;
      started();
      await resume;
      return Response.json({code:0, data:{external:true,tenant_key:ORG,chat_mode:"group",chat_status:"normal",name:"team"}});
    }
    return original(...args);
  });
  const running=runDurableObjectAlarm(brainOf(chat));
  await hasStarted;
  try {
    const changed=await runInDurableObject(brainOf(chat),(_brain,state)=>state.storage.sql.exec("SELECT event_key FROM watch_events WHERE status='judging'").toArray());
    expect(changed.length).toBe(1);
    await registry().unwatchRepo(TENANT,chat,REPO.id);
    await watch(chat);
    expect((await registry().repoWatches(TENANT,chat)).some((r:any)=>r.kind==="pr" && r.status==="active"),"new watch is active before old reply").toBe(true);
  } finally { release(); }
  await running;
  const after=await registry().repoWatches(TENANT,chat);
  expect(after.map((r:any)=>r.status),"new watch after old reply").toContain("active");
});

describe("ending a whole chat's watches is made against the watches it was looked at with (§10.1 e)", () => {
  it("ends nothing and says to look again where a watch was set since the look; ends all of them where none was", async () => {
    const chat = newChat();
    await watch(chat);
    const seen = await registry().chatWatchIds(TENANT, chat);
    await registry().unwatchRepo(TENANT, chat, REPO.id);
    await watch(chat);
    await runInDurableObject(registry(), async (_o, state) => void state.storage.sql.exec("INSERT INTO watch_notices (id, tenant, chat, connector, app_id, repo_id, repo, what, detail, watch_ids, next_at) VALUES ('n1', ?, ?, 'feishu', ?, 701, 'acme/site', 'started', '{}', '[]', 0)", TENANT, chat, APP));
    expect(await registry().endChatWatches(TENANT, chat, "outside", seen)).toBe("changed");
    expect((await registry().repoWatches(TENANT, chat)).filter((each: any) => each.status === "active").length).toBe(9);
    const notices = () => runInDurableObject(registry(), async (_o, state) => state.storage.sql.exec("SELECT id FROM watch_notices WHERE chat = ?", chat).toArray().length);
    expect(await notices()).toBe(1);
    // Looked at again, as the chat is now: all of it ends, and what was to be said of it goes.
    expect(await registry().endChatWatches(TENANT, chat, "outside", await registry().chatWatchIds(TENANT, chat))).toBe("ended");
    expect((await registry().repoWatches(TENANT, chat)).every((each: any) => each.status === "ended")).toBe(true);
    expect(await notices()).toBe(0);
  });
});

describe("an update past its day while it was being looked at is not said (follow-up of #232)", () => {
  it("drops a day-old update when the repository reply returns just after expiry",async()=>{
    const clock=vi.spyOn(Date,"now");
    try{
      clock.mockReturnValue(Date.parse("2026-12-01T04:00:00Z"));
      const chat=newChat();
      await registry().setWatchHours(TENANT,{zone:"Asia/Shanghai",days:[1,2,3,4,5],from:9,to:19});
      await watch(chat);
      const {made}=thing("issue");
      world.busy=true;
      world.decisions.push({send:true,text:"一条更新",remind:[],covers:["e1"]});
      await signed("issue_comment",commented(made).payload);
      await settle(chat);
      expect(decisions()).toHaveLength(1);
      expect(world.sent).toHaveLength(0);
      clock.mockReturnValue(Date.parse("2026-12-02T03:59:59Z"));
      world.busy=false;
      const mock=globalThis.fetch;
      let advanced=false;
      vi.stubGlobal("fetch",async(...args:Parameters<typeof fetch>)=>{
        if(String(args[0]).endsWith("/repositories/701")) {
          clock.mockReturnValue(Date.parse("2026-12-02T04:00:01Z")); advanced=true;
        }
        return mock(...args);
      });
      await runInDurableObject(brainOf(chat),async(o,state)=>{
        state.storage.sql.exec("UPDATE outbox SET next_at=0 WHERE status='pending'");
        await o.alarm();
      });
      expect(advanced).toBe(true);
      expect(world.sent).toHaveLength(0);
      // Looked at again: past its day, it is let go, told by nothing.
      await runInDurableObject(brainOf(chat), async (o, state) => {
        state.storage.sql.exec("UPDATE outbox SET next_at = 0 WHERE status = 'pending'");
        await o.alarm();
        expect(state.storage.sql.exec("SELECT 1 FROM watch_out").toArray()).toHaveLength(0);
      });
      expect(world.sent).toHaveLength(0);
      expect((await told(chat)).filter((each) => each.message_ref)).toHaveLength(0);
    } finally {clock.mockRestore();}
  });

  it("counts nothing in a summary of updates that ran out of its day while the repository was being read", async () => {
    const clock = vi.spyOn(Date, "now");
    try {
      clock.mockReturnValue(Date.parse("2026-12-01T04:00:00Z"));
      const chat = newChat();
      await registry().setWatchHours(TENANT, { zone: "Asia/Shanghai", days: [1, 2, 3, 4, 5], from: 9, to: 19 });
      await watch(chat);
      const { made } = thing("issue");
      await runInDurableObject(brainOf(chat), async (o, state) => {
        await o.inspect();
        for (let i = 0; i < WATCH_UPDATE_SINGLES; i++) state.storage.sql.exec("INSERT INTO watch_sent (idem, hour, repo_id, kind) VALUES (?, ?, 701, 'update')", `prior${i}`, Math.floor(Date.now() / HOUR));
      });
      world.decisions.push({ send: true, text: "一条更新", remind: [], covers: ["e1"] });
      await signed("issue_comment", commented(made).payload);
      await settle(chat);
      // Set aside for the summary; the summary is tried and the chat service says not now.
      world.busy = true;
      await runInDurableObject(brainOf(chat), async (o, state) => {
        expect(state.storage.sql.exec("SELECT 1 FROM watch_update_pending").toArray()).toHaveLength(1);
        state.storage.sql.exec("UPDATE watch_update_pending SET aside_at = aside_at - 3600000");
        await o.alarm();
        expect(state.storage.sql.exec("SELECT 1 FROM watch_out WHERE kind = 'update-summary'").toArray()).toHaveLength(1);
      });
      expect(world.sent).toHaveLength(0);
      clock.mockReturnValue(Date.parse("2026-12-02T03:59:59Z"));
      world.busy = false;
      const mock = globalThis.fetch;
      let advanced = false;
      vi.stubGlobal("fetch", async (...args: Parameters<typeof fetch>) => {
        if (String(args[0]).endsWith("/repositories/701")) {
          clock.mockReturnValue(Date.parse("2026-12-02T04:00:01Z"));
          advanced = true;
        }
        return mock(...args);
      });
      for (let i = 0; i < 2; i++) {
        await runInDurableObject(brainOf(chat), async (o, state) => {
          state.storage.sql.exec("UPDATE outbox SET next_at = 0 WHERE status = 'pending'");
          await o.alarm();
        });
      }
      expect(advanced).toBe(true);
      expect(world.sent).toHaveLength(0);
    } finally {
      clock.mockRestore();
    }
  });
});

describe("what counts as a link to a thing (follow-up of #232)", () => {
  // The spec (watch-updates-agentic §4.4, item 5): a candidate starts at a boundary (start, a character no address has,
  // or an opening bracket or quote) or after a label's colon; runs over address characters, commas too; is trimmed of
  // sentence marks and unbalanced closing brackets; has the authority github.com or www.github.com (":443" only over
  // https) and the path /owner/name/(issues|pull)/N with N a whole segment, then anything or nothing.
  const counted: [string, string][] = [
    ["explicit scheme", "https://github.com/acme/site/pull/12"],
    ["http", "http://github.com/acme/site/pull/12"],
    ["bare host", "github.com/acme/site/issues/12"],
    ["www, bare", "www.github.com/acme/site/pull/12"],
    ["case", "见 https://GitHub.com/Acme/Site/pull/12"],
    ["subpath", "https://github.com/acme/site/pull/12/files"],
    ["commits subpath", "github.com/acme/site/pull/12/commits/abc123"],
    ["fragment", "(https://www.github.com/acme/site/issues/12#issuecomment-3)"],
    ["query", "https://github.com/acme/site/pull/12?w=1"],
    ["default port over https", "https://github.com:443/acme/site/pull/12"],
    ["sentence end", "看一下 https://github.com/acme/site/pull/12."],
    ["Chinese right before and after", "看https://github.com/acme/site/pull/12。"],
    ["label", "PR:https://github.com/acme/site/pull/12"],
    ["label, space", "PR: https://github.com/acme/site/pull/12"],
    ["label, bare host", "PR：github.com/acme/site/pull/12"],
    ["Chinese label, full-width colon", "评审：https://github.com/acme/site/pull/12，谢谢"],
    ["angle brackets", "<https://github.com/acme/site/pull/12>"],
    ["list, comma after", "1. https://github.com/acme/site/pull/12, 2. 另一个"],
    ["markdown", "[review](https://github.com/acme/site/pull/12/files)"],
    ["markdown, bare host", "[PR](github.com/acme/site/pull/12)"],
    ["quoted", "\"https://github.com/acme/site/pull/12\""],
    ["CJK quotes", "「https://github.com/acme/site/pull/12」"],
    ["among others", "https://example.com/x 和 https://github.com/acme/site/pull/12"],
  ];
  const notCounted: [string, string][] = [
    ["bare number", "#12"],
    ["bare path", "/12"],
    ["other repository", "https://github.com/acme/other/pull/12"],
    ["longer number", "https://github.com/acme/site/pull/120"],
    ["leading zero", "https://github.com/acme/site/pull/012"],
    ["suffix", "https://github.com/acme/site/pull/12-notes"],
    ["extension", "https://github.com/acme/site/pull/12.html"],
    ["underscore", "https://github.com/acme/site/pull/12_x"],
    ["repository prefix", "https://github.com/acme/site-old/pull/12"],
    ["owner prefix", "https://github.com/xacme/site/pull/12"],
    ["not issues or pull", "https://github.com/acme/site/blob/main/12"],
    ["mirror path", "https://mirror.example/github.com/acme/site/pull/12"],
    ["mirror path after ;", "https://mirror.example/r;github.com/acme/site/pull/12"],
    ["mirror query in brackets", "https://mirror.example/?q=(https://github.com/acme/site/pull/12)"],
    ["mirror query", "http://evil.example/?u=github.com/acme/site/pull/12"],
    ["comma in another address", "https://evil.example/a,github.com/acme/site/pull/12"],
    ["letters glued on", "abgithub.com/acme/site/pull/12"],
    ["other host", "https://notgithub.com/acme/site/pull/12"],
    ["host suffix", "https://github.com.evil.example/acme/site/pull/12"],
    ["user in authority", "https://user@github.com/acme/site/pull/12"],
    ["user before another host", "https://user@evil.example/github.com/acme/site/pull/12"],
    ["other port", "https://github.com:8443/acme/site/pull/12"],
    ["443 over http", "http://github.com:443/acme/site/pull/12"],
    ["other scheme", "ftp://github.com/acme/site/pull/12"],
    ["empty segment", "https://github.com/acme//site/pull/12"],
  ];
  it.each(counted)("counts: %s", (_name, text) => expect(linksTo(text, "acme/site", 12)).toBe(true));
  it.each(notCounted)("does not count: %s", (_name, text) => expect(linksTo(text, "acme/site", 12)).toBe(false));
});

describe("signed GitHub mentions in a repository discussion", () => {
  it.each(["issue body", "PR body", "PR comment", "inline", "non-writer", "withdrawn", "edited first", "missing thread", "unpublished", "cross-repo", "other author", "external group"] as const)("keeps the original audience, repository and reply location: %s", async (mode) => {
    const group = "oc_mention_" + ++numbers;
    const repo = "discussion" + numbers + "/site";
    siteName = repo;
    const commentId = ++commentIds;
    const rootId = ++commentIds;
    const watched = mode === "PR body" || mode === "inline";
    if (watched) await registry().setRepoWatch(TENANT, group, { connector: "feishu", app_id: APP, tenant_key: ORG }, { id: REPO.id, name: repo }, ["pr", "pr.line"], "ou_amy");
    await registry().linkChatRepo(TENANT, group, repo, { repo_id: REPO.id, app_id: APP, tenant_key: ORG, installation: INSTALLATION });
    const at = iso(Date.now() + 1000);
    const { made, opened } = thing(mode === "issue body" ? "issue" : "pr", { created_at: at });
    const inBody = mode.endsWith("body");
    const inline = mode === "inline" || mode === "missing thread" || mode === "unpublished";
    const author = sender();
    const ref = "/repos/" + repo;
    const api = "https://api.github.com" + ref;
    const object = { id: inBody ? made.id : commentId, number: made.number, user: author, body: "@always-on-agent help with this change", author_association: "MEMBER", updated_at: at, created_at: at,
      ...(inline ? { in_reply_to_id: rootId, pull_request_review_id: 19, pull_request_url: api + "/pulls/" + made.number } : { issue_url: api + "/issues/" + made.number }) };
    const type = inBody ? opened.event : inline ? "pull_request_review_comment" : "issue_comment";
    const payload = { ...opened.payload, repository: { ...REPO, full_name: repo }, action: inBody ? "opened" : "created", ...(inBody ? { [made.kind === "pr" ? "pull_request" : "issue"]: object } :
      { comment: object, ...(inline ? { pull_request: { number: made.number } } : { issue: { number: made.number, pull_request: {} } }) }) };
    const detail = inBody ? (made.kind === "pr" ? "/pulls/" : "/issues/") + made.number : (inline ? "/pulls/comments/" + commentId : "/issues/comments/" + commentId);
    const expected = inline ? "/pulls/" + made.number + "/comments/" + rootId + "/replies" : "/issues/" + made.number + "/comments";
    const seen: string[] = [];
    const posted: string[] = [];
    const offered: string[][] = [];
    const previous = globalThis.fetch;
    let step = 0;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname.endsWith("/responses")) {
        const req = JSON.parse(String(init?.body));
        if (!req.tools?.some((t: any) => t.name === "github_read")) return Response.json({ status: "completed", output: [say("")], usage: { input_tokens: 1, output_tokens: 1 } });
        if (mode === "other author") expect(JSON.stringify(req.input)).not.toContain("other-author-instruction");
        offered.push(req.tools.map((t: any) => t.name).sort());
        const output = step++ === 0 ? [call("github_read", { repo: mode === "cross-repo" ? "acme/secret" : repo, what: "issue", number: made.number })]
          : step === 2 ? [call("send_message", { text: "Result in place" }), call("send_message", { text: "Duplicate" })] : [say("")];
        return Response.json({ status: "completed", output, usage: { input_tokens: 5, output_tokens: 5 } });
      }
      if (mode === "external group" && url.pathname.endsWith("/chats/" + group)) return Response.json({ code: 0, data: { external: true, tenant_key: ORG, chat_mode: "group" } });
      if (mode === "cross-repo") expect(url.pathname).not.toMatch(/^\/repos\/acme\/secret/);
      const path = url.pathname.slice(ref.length);
      if (!url.pathname.startsWith(ref + "/")) return previous(input, init);
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer ghs_77");
      seen.push(path);
      if (init?.method === "POST") {
        posted.push(path);
        return Response.json({ id: 987 });
      }
      if (path === "/pulls/" + made.number + "/reviews/19") return Response.json({ id: 19, state: mode === "unpublished" ? "PENDING" : "COMMENTED" });
      if (path === detail) return Response.json(object);
      if (path === "/pulls/comments/" + rootId) return mode === "missing thread" ? new Response(null, { status: 404 }) : Response.json({ id: rootId, pull_request_url: object.pull_request_url });
      if (path === "/collaborators/alice/permission") return Response.json({ user: author, permission: mode === "non-writer" ? "read" : "write" });
      if (path.endsWith("/comments")) return Response.json([]);
      if (path === "/issues/" + made.number) return Response.json({ number: made.number, title: "Original issue" });
      return previous(input, init);
    });
    const brain = (env as any).BRAIN.getByName(TENANT + ":repo:" + repo);
    if (mode === "other author") {
      const bystander = { id: 713, login: "another", type: "User" };
      const heard = await signed(type, { ...payload, sender: bystander, comment: { ...object, id: ++commentIds, user: bystander, body: "other-author-instruction" } });
      expect(await heard.json()).toHaveProperty("ignored");
    }
    if (mode === "edited first") await signed(type, { ...payload, action: "edited", comment: { ...object, body: "changed" } });
    if (mode === "withdrawn") await signed(type, { ...payload, action: "deleted" });
    expect(await (await signed(type, payload)).json()).toMatchObject({ accepted: true, duplicate: false });
    expect(await (await signed(type, payload)).json()).toMatchObject({ duplicate: true });
    for (let i = 0; i < 5; i++) await runDurableObjectAlarm(brain);
    await settle(group);
    if (["withdrawn", "edited first", "missing thread", "unpublished", "non-writer"].includes(mode)) {
      expect(posted).toEqual([]);
      if (mode !== "non-writer") expect(textsTo(group)).toEqual([]);
      return;
    }
    expect(offered[0]).toEqual(["github_read", "send_message"]);
    expect(posted).toEqual([expected]);
    expect(seen).toContain("/collaborators/alice/permission");
    if (mode === "external group") {
      expect(textsTo(group)).toEqual([]);
      return;
    }
    const anchor = inBody ? "" : inline ? "#discussion_r" + commentId : "#issuecomment-" + commentId;
    const link = "https://github.com/" + repo + "/" + (made.kind === "pr" ? "pull/" : "issues/") + made.number + anchor;
    expect(textsTo(group).map(m => m.text)).toContainEqual(link);
    expect(textsTo(group).filter(m => m.text.includes(link))).toHaveLength(1);
    expect(world.sent.some(m => m.text.includes("Result in place"))).toBe(false);
  });
});
