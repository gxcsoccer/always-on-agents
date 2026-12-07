/** Shared GitHub and Feishu fixtures backed by the real Brain and Workers storage. */
import { alarmRPC, storageRPC } from "./do-timing";
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeEach, expect, vi } from "vitest";
import { challengeOf } from "../src/connectors/feishu-grant";
import { chatWebhookRequest } from "./chat-webhook-request";
import { normalize, receiveFeishu } from "../src/connectors/feishu";
import { grantName } from "../src/connectors/github-grant";
import { scopeName } from "../src/events";
import type { FeishuApp } from "../src/registry";
import { call, installFakeModel, model, modelCalls, say, wake } from "./helpers";

export const TENANT = "gh";
export const CHAT_APP = "cli_gh";
/** The receipt the simulated channel returns for an outgoing message. */
export const sentMessageId = (index: number) => `om_sent_${index + 1}`;
export const ORG = "org_gh";
export const APP: FeishuApp = { app_id: CHAT_APP, tenant: TENANT, app_secret: "chat-secret", encrypt_key: null, verification_token: null, bot_open_id: "ou_bot", token: null, token_expires_at: null, transport: "long_connection", oauth_v2: 0, oauth_offline: 0 };
export const PUBLIC = "acme/site";
export const PRIVATE = "acme/core";

/** GitHub and the chat service, as far as these tests need them. */
export const world = {
  /** How many reads of a pull request GitHub does not answer just now (see world.readsDownAfterWrite). */
  pullReadsDown: 0,
  sent: [] as { to: string; type: string; content: any }[],
  /** Cards the chat service was asked to take away, or to show as over (with what they were written over with). */
  closed: [] as { id: string; card?: any }[],
  codes: new Map<string, { account: number; challenge: string; redirect: string }>(),
  /** Tokens GitHub has issued: whose, and whether each is still good. */
  tokens: new Map<string, { account: number; good: boolean }>(),
  refreshes: new Map<string, number>(),
  repos: new Map<string, { id: number; private: boolean; visibility?: "public"|"private"|"internal"; full_name: string; members: number[]; installation?: string }>(),
  /** Files in repositories, by "owner/name:path". */
  files: new Map<string, string>(),
  /** Messages of a chat the agent was not sent, by id: as the chat service gives them when asked. */
  messages: new Map<string, { chat: string; by: string; text: string; updated?: boolean }>(),
  /** messages.get responses for requests whose original body went through the Feishu connector. */
  received: new Map<string, { message_id: string; msg_type: string; create_time: string; update_time: string; updated: boolean; body: { content: string }; mentions: unknown[] }>(),
  /** Every search query asked of GitHub. */
  searches: [] as string[],
  /** How GitHub answers a search of one kind (issue, pull, or none where it names both), where a test says. */
  searchHalf: undefined as undefined | ((kind: string) => Response | undefined),
  /** What GitHub says in turning a search down (422), where a test says. */
  searchRefused: "",
  /** Files are answered without their text (as GitHub does of one too large). */
  noInline: false,
  /** Whether a search answers with rows of another repository as well. */
  searchLeaks: false,
  /** GitHub gives no answer to git asked as a stranger, or to the App asking for a token. */
  gitDown: false,
  /** How git answers a stranger for one repository, where a test says. */
  gitAnswers: new Map<string, () => Response>(),
  /** How long git takes to answer a stranger's look, where a test says (ms). */
  gitSlow: 0,
  appDown: false,
  issues: [] as { repo: string; number: number; html_url: string; title: string; body: string; user: { id: number }; state?: string; state_reason?: string }[],
  /** Repositories one account in particular cannot see (whatever the others can), as "owner/name:account". */
  hiddenFrom: new Set<string>(),
  /** Comments deleted on GitHub, by id. */
  deleted: new Set<number>(),
  /** Issues and comments GitHub answers 404 for although they are there (it does that at times), by "repo#number" or comment id. */
  hidden: new Set<string>(),
  /** GitHub no longer takes the token as an issue is closed or a comment deleted. */
  refuseWrite: false,
  comments: [] as { repo: string; number: number; id: number; html_url: string; body: string; user: { id: number } }[],
  /** Every comment asked of GitHub. */
  commentWrites: [] as { repo: string; number: number; body: any; bearer: string }[],
  /** Labels and assignees of issues, by "owner/name#n", and every change of them asked of GitHub. */
  labels: new Map<string, string[]>(),
  assignees: new Map<string, string[]>(),
  editWrites: [] as { method: string; path: string; body?: any }[],
  /** How a change of labels or assignees is answered, where a test says: turned away, or taken and never answered. */
  editAnswer: undefined as undefined | "forbidden" | "lost",
  /** Logins GitHub will not assign (silently left out, as GitHub does). */
  unassignable: new Set<string>(),
  /** Label and assignee events of issues, by "owner/name#n", as GitHub lists them. */
  issueEvents: new Map<string, any[]>(),
  /** Someone else's change of the same name made just as one is sent, where a test says (by account). */
  interleave: undefined as undefined | { by: number; event: string; item: string },
  /** Called before each change of labels or assignees is applied: may answer it instead (a 503, say), or change things first. */
  editHook: undefined as undefined | ((method: string, path: string) => Response | undefined),
  /** Answers a GET of api.github.com before anything else, where a test says. */
  readHook: undefined as undefined | ((path: string) => Response | undefined),
  /** Issue events not listed yet (GitHub's lag), where a test says. */
  eventsLag: false,
  /** Issues nobody may comment on. */
  locked: new Set<string>(),
  /** How GitHub answers when asked about an issue, where not as usual: by status. */
  looked: new Map<string, number>(),
  /** How GitHub holds off a look at one issue (a rate limit), by issue. */
  throttled: new Map<string, { status: number; headers: Record<string, string>; body: string }>(),
  /** Every creation asked of GitHub. */
  writes: [] as { repo: string; body: any; bearer: string }[],
  /** Every request asked of GitHub that changes something (any method but GET, and GraphQL mutations; not the app's own token minting). */
  mutations: [] as { method: string; path: string }[],
  /** How many of the next creations GitHub takes without the answer coming back. */
  dropAnswers: 0,
  /** GitHub does not answer a listing of issues. */
  listingDown: false,
  /** GitHub does not answer when asked about a repository. */
  reposDown: false,
  userDown: false,
  /** GitHub gives no answer to a renewal. */
  renewalsDown: false,
  duringWrite: undefined as undefined | (() => unknown),
  /** Something that happens while GitHub is asked about a repository. */
  duringRepo: undefined as undefined | (() => unknown),
  duringBranchRead: undefined as undefined | (() => unknown),
  renewals: 0,
  /** How long an access token lasts, in seconds. */
  lasts: 28_800,
  external: new Set<string>(),
  /** The chat service gives no answer about chats. */
  chatsDown: false,
  /** The chat service holds every message off for now (429). */
  messagesHeld: false,
  cardsRefused: false,
  privateCardsRefused: false,
  uncertainCardHop: undefined as "aside" | "direct" | undefined,
  /** Who has left which chat, as "chat:open_id". */
  gone: new Set<string>(),
  /** Whether the chat service lists a chat's members one to a page. */
  membersPaged: false,
  /** Whether the chat service cannot say who is in a chat just now. */
  membersDown: false,
  /** Through which app, and of which organisation, each person is: as the chat service would say when they press. */
  people: new Map<string, { app: FeishuApp; org: string }>(),
  /** Who administers which repository ("owner/name:account"), and the tokens given back to GitHub. */
  admins: new Set<string>(),
  /** GitHub does not take tokens back just now. */
  backDown: false,
  givenBack: [] as string[],
  /** Chats the bot is not in. */
  left: new Set<string>(),
  /** Whose account each installation of the App is on. */
  installed: new Map<string, { id: number; login: string; type: "User" | "Organization" }>(),
  /** Accounts that cannot see the repositories that are not public. */
  strangers: new Set<number>(),
  issued: 0,
  /** Pull requests, and where each branch is (by "owner/name:branch"). */
  pulls: [] as { repo: string; number: number; title: string; body: string; state: "open" | "closed"; merged: boolean; draft: boolean; user: number; head: { ref: string; sha: string }; base: string }[],
  branches: new Map<string, string>(),
  /** Every write of a pull request asked of GitHub, and with which token. */
  pullWrites: [] as { method: string; path: string; body: any; bearer: string }[],
  /** How many of the next pull request writes GitHub takes without the answer coming back. */
  dropPullAnswers: 0,
  /** Something that happens as a pull request is read (before anything is written to it), where a test says. */
  duringPullRead: undefined as undefined | (() => unknown),
  /** Something done on GitHub just after a pull request write is taken (someone changing it just then), where a test says. */
  afterPullWrite: undefined as undefined | ((pull: any) => void),
  /** How many reads of a pull request, after a write is taken, GitHub does not answer. */
  readsDownAfterWrite: 0,
  /** Something that happens as a change of a pull request's title reaches GitHub, before it is applied (it may throw: then it never is). */
  beforeTitleWrite: undefined as undefined | (() => Promise<void>),
  /** How GitHub answers the next change of a pull request outright, where a test says (by status). */
  refuseNextPullWrite: 0,
  /** Pull requests reviews are asked for on (RFC #243), by "owner/name#n": who wrote it, who is asked, who reviewed, and its review-request events. */
  rpulls: new Map<string, { author: number; state: "open" | "closed"; merged: boolean; users: string[]; teams: string[]; reviewed: string[]; events: any[] }>(),
  /** Who may be asked for reviews there, as "owner/name:login". */
  assignable: new Set<string>(),
  /** Every write of review requests asked of GitHub, and with which token. */
  reviewerWrites: [] as { method: string; path: string; body: any; bearer: string }[],
  /** Something done on GitHub as a request for reviews reaches it, before it is applied (someone else asking, say). */
  duringReviewers: undefined as undefined | (() => unknown),
  /** How many of the next requests for reviews GitHub takes without the answer coming back. */
  dropReviewerAnswers: 0,
  /** What GitHub's 201 to a request for reviews says, where it is not the pull request (a raw body). */
  reviewerAnswerBody: undefined as undefined | string,
  /** Who may triage (and so ask for reviews) but not push, as "owner/name:account". */
  triagers: new Set<string>(),
  /** GitHub does not list a pull request's events yet (they come a little after). */
  eventsHidden: false,
};
let nextEvent = 1;
/** Someone else asks for a review by hand, as GitHub records it. */
export const askedByHand = (key: string, login: string, by = 9_999) => {
  const pr = world.rpulls.get(key)!;
  if (!pr.users.includes(login)) pr.users.push(login);
  pr.events.push({ id: nextEvent++, event: "review_requested", actor: { id: by }, review_requester: { id: by }, requested_reviewer: { login }, created_at: new Date().toISOString() });
};
/** (An account can have been given another name since: by its number it is the same.) */
export const renamed = new Map<number, string>();
export const loginOf = (account: number) => renamed.get(account) ?? `user${account}`;


export function installWorld() {
  world.files.clear();
  world.messages.clear();
  world.received.clear();
  world.searchLeaks = false;
  world.deleted.clear();
  world.hidden.clear();
  world.hiddenFrom.clear();
  world.refuseWrite = false;
  world.noInline = false;
  world.searchRefused = "";
  world.searchHalf = undefined;
  world.searches.length = 0;
  world.sent.length = 0;
  world.closed.length = 0;
  world.codes.clear();
  world.tokens.clear();
  world.refreshes.clear();
  world.issues.length = 0;
  world.writes.length = 0;
  world.mutations.length = 0;
  world.comments.length = 0;
  world.commentWrites.length = 0;
  world.labels.clear();
  world.assignees.clear();
  world.editWrites.length = 0;
  world.editAnswer = undefined;
  world.unassignable.clear();
  world.issueEvents.clear();
  world.interleave = undefined;
  world.editHook = undefined;
  world.readHook = undefined;
  world.eventsLag = false;
  world.locked.clear();
  world.looked.clear();
  world.dropAnswers = 0;
  world.listingDown = false;
  world.reposDown = false;
  world.userDown = false;
  world.gitDown = false;
  world.gitAnswers.clear();
  world.appDown = false;
  world.renewalsDown = false;
  world.duringWrite = undefined;
  world.duringRepo = undefined;
  world.duringBranchRead = undefined;
  world.renewals = 0;
  world.lasts = 28_800;
  world.external.clear();
  world.admins.clear();
  renamed.clear();
  world.backDown = false;
  world.givenBack = [];
  world.messagesHeld = false;
  world.chatsDown = false;
  world.cardsRefused = false;
  world.privateCardsRefused = false;
  world.uncertainCardHop = undefined;
  world.people.clear();
  world.gone.clear();
  world.membersDown = false;
  world.membersPaged = false;
  world.left.clear();
  world.strangers.clear();
  world.repos.clear();
  world.installed.clear();
  world.pulls = [];
  world.branches.clear();
  world.pullWrites = [];
  world.dropPullAnswers = 0;
  world.duringPullRead = undefined;
  world.afterPullWrite = undefined;
  world.readsDownAfterWrite = 0;
  world.pullReadsDown = 0;
  world.beforeTitleWrite = undefined;
  world.refuseNextPullWrite = 0;
  world.rpulls.clear();
  world.assignable.clear();
  world.reviewerWrites = [];
  world.duringReviewers = undefined;
  world.dropReviewerAnswers = 0;
  world.reviewerAnswerBody = undefined;
  world.triagers.clear();
  world.eventsHidden = false;
  world.repos.set(PUBLIC, { id: 101, private: false, full_name: "Acme/site", members: [] });
  world.repos.set(PRIVATE, { id: 102, private: true, full_name: "acme/core", members: [] });
  world.repos.set("other/thing", { id: 201, private: false, full_name: "other/thing", members: [] });
  const modelFetch = globalThis.fetch;
  const grant = (account: number) => {
    const n = ++world.issued;
    const [access, refresh] = [`ghu_${n}`, `ghr_${n}`];
    world.tokens.set(access, { account, good: true });
    world.refreshes.set(refresh, account);
    return { access_token: access, expires_in: world.lasts, refresh_token: refresh, refresh_token_expires_in: 15_897_600, token_type: "bearer", scope: "" };
  };
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.host === "model.test") return modelFetch(input, init);
    // A repository asked for by its number, as GitHub answers it: the one of that number, whatever it is called.
    const byNumber = url.host === "api.github.com" ? /^\/repositories\/(\d+)(\/.*)?$/.exec(url.pathname) : null;
    if (url.host === "api.github.com" && (init?.method ?? "GET") !== "GET" && (url.pathname !== "/graphql" || /^\s*mutation\b/.test(String(JSON.parse(String(init?.body ?? "{}")).query ?? ""))) && !/^\/app\/installations\/[^/]+\/access_tokens$/.test(url.pathname)) world.mutations.push({ method: init!.method!, path: url.pathname });
    const hooked = url.host === "api.github.com" && (init?.method ?? "GET") === "GET" ? world.readHook?.(url.pathname) : undefined;
    if (hooked) return hooked;
    if (byNumber) {
      const named = [...world.repos.values()].find((each) => each.id === Number(byNumber[1]));
      if (!named) return Response.json({ message: "Not Found" }, { status: 404 });
      url.pathname = `/repos/${named.full_name.toLowerCase()}${byNumber[2] ?? ""}`;
    }
    const bearer = String((init?.headers as Record<string, string> | undefined)?.authorization ?? "").replace(/^Bearer /, "");
    if (url.host === "open.feishu.cn") {
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (url.pathname.endsWith("/auth/v3/tenant_access_token/internal")) return Response.json({ code: 0, tenant_access_token: String(body.app_id).startsWith("cli_says_") ? `t-${body.app_id}` : "t-app", expire: 7200 });
      const directoryUser = /^\/open-apis\/contact\/v3\/users\/([^/]+)$/.exec(url.pathname);
      if (directoryUser && (init?.method ?? "GET") === "GET") {
        const openId = directoryUser[1];
        const person = world.people.get(openId);
        if (!person) return new Response(null, { status: 404 });
        return Response.json({
          code: 0,
          data: { user: { open_id: openId, tenant_key: person.org, name: "Test colleague", status: { is_activated: true } } },
        });
      }
      // One message, asked for by id (a message replied to that the agent was not sent): as the test wrote it.
      const asked = (init?.method ?? "GET") === "GET" ? /\/im\/v1\/messages\/([^/]+)$/.exec(url.pathname) : null;
      if (asked) {
        const kept = world.messages.get(asked[1]);
        // (A message that did reach the agent: as the chat service says of it now, edited in place or not.)
        if (world.received.has(asked[1])) return Response.json({ code: 0, data: { items: [world.received.get(asked[1])] } });
        if (!kept && asked[1].startsWith("om_bare_")) return Response.json({ code: 0, data: { items: [{ message_id: asked[1] }] } });
        if (!kept && asked[1].startsWith("om_")) return Response.json({ code: 0, data: { items: [{ message_id: asked[1], create_time: "1000", update_time: "1000", updated: false }] } });
        if (!kept) return Response.json({ code: 230011, msg: "not found" });
        return Response.json({ code: 0, data: { items: [{ message_id: asked[1], chat_id: kept.chat, msg_type: "text", body: { content: JSON.stringify({ text: kept.text }) }, sender: { sender_type: "user", id: kept.by, id_type: "open_id", tenant_key: ORG }, create_time: "1000", update_time: kept.updated ? "5000" : "1000", updated: !!kept.updated }] } });
      }
      // Who is in a chat: everyone the test has not had leave it, on as many pages as the test says.
      const members = /\/im\/v1\/chats\/([^/]+)\/members$/.exec(url.pathname);
      if (members) {
        if (world.membersDown) return Response.json({ code: 99991400, msg: "busy" }, { status: 500 });
        const everyone = [...world.people.keys()].filter((each) => !world.gone.has(`${members[1]}:${each}`));
        // (One member to a page where the test says so: the one looked for is then found further on.)
        const at = Number(url.searchParams.get("page_token") || 0);
        const size = world.membersPaged ? 1 : everyone.length + 1;
        const page = everyone.slice(at, at + size);
        const more = at + size < everyone.length;
        return Response.json({ code: 0, data: { items: page.map((each) => ({ member_id: each, name: "测试成员", tenant_key: ORG })), has_more: more, page_token: more ? String(at + size) : "" } });
      }
      const chat = /\/im\/v1\/chats\/([^/]+)(\/members\/is_in_chat)?$/.exec(url.pathname);
      if (chat && world.chatsDown) throw new Error("the chat service is down");
      if (chat && (init?.method ?? "GET") === "GET") return Response.json({ code: 0, data: chat[2] ? { is_in_chat: !world.left.has(chat[1]) } : { external: bearer.startsWith("t-cli_says_") ? bearer.includes("outside") : world.external.has(chat[1]), tenant_key: ORG, chat_mode: "group", chat_status: "normal", name: "team" } });
      // (The chat service refusing to show any card, outright.)
      const cardHop = url.pathname.endsWith("/ephemeral/v1/send") ? "aside" : body.msg_type === "interactive" && world.people.has(body.receive_id) ? "direct" : undefined;
      if (cardHop && cardHop === world.uncertainCardHop) throw new Error("simulated lost delivery receipt");
      if (cardHop && world.privateCardsRefused) return Response.json({code:230013}, {status:400});
      if (world.cardsRefused && (url.pathname.endsWith("/ephemeral/v1/send") || body.msg_type === "interactive")) return Response.json({ code: 230099, msg: "refused" }, { status: 400 });
      if (world.messagesHeld && (url.pathname.endsWith("/im/v1/messages") || /\/im\/v1\/messages\/[^/]+\/reply$/.test(url.pathname))) return Response.json({ code: 99991400, msg: "busy" }, { status: 429 });
      if (url.pathname.endsWith("/im/v1/messages") || /\/im\/v1\/messages\/[^/]+\/reply$/.test(url.pathname)) {
        const content = JSON.parse(body.content);
        const words = body.msg_type === "text" || body.msg_type === "post";
        world.sent.push({ to: body.receive_id ?? `reply:${/\/messages\/([^/]+)\/reply$/.exec(url.pathname)?.[1] ?? ""}`, type: words ? "text" : body.msg_type, content: body.msg_type === "post" ? { text: content.zh_cn.content.flat().map((each: any) => each.text).join("") } : content });
        return Response.json({ code: 0, data: { message_id: sentMessageId(world.sent.length - 1) } });
      }
      // A card shown to one member of a chat, there; and a card taken away or written over once it is over.
      if (url.pathname.endsWith("/ephemeral/v1/send")) {
        world.sent.push({ to: `only:${body.chat_id}:${body.open_id}`, type: body.msg_type, content: body.card });
        return Response.json({ code: 0, data: { message_id: sentMessageId(world.sent.length - 1) } });
      }
      if (url.pathname.endsWith("/ephemeral/v1/delete")) world.closed.push({ id: body.message_id });
      const patched = init?.method === "PATCH" ? /\/im\/v1\/messages\/([^/]+)$/.exec(url.pathname) : null;
      if (patched) world.closed.push({ id: patched[1], card: JSON.parse(body.content) });
      return Response.json({ code: 0, data: {} });
    }
    if (url.host === "github.com" && url.pathname === "/login/oauth/access_token") {
      const form = new URLSearchParams(String(init?.body));
      if (form.get("client_id") !== "test-client-id" || form.get("client_secret") !== "test-client-secret") return Response.json({ error: "incorrect_client_credentials" });
      if (form.get("grant_type") === "refresh_token") {
        if (world.renewalsDown) return Response.json({ message: "unavailable" }, { status: 503 });
        world.renewals++;
        const account = world.refreshes.get(form.get("refresh_token") ?? "");
        // What renews a token is taken once, and what it renewed is no good from then on.
        world.refreshes.delete(form.get("refresh_token") ?? "");
        if (account === undefined) return Response.json({ error: "bad_refresh_token" });
        for (const [token, each] of world.tokens) if (each.account === account) world.tokens.set(token, { ...each, good: false });
        return Response.json(grant(account));
      }
      const consent = world.codes.get(form.get("code") ?? "");
      world.codes.delete(form.get("code") ?? "");
      if (!consent || consent.redirect !== form.get("redirect_uri") || (await challengeOf(String(form.get("code_verifier")))) !== consent.challenge) return Response.json({ error: "bad_verification_code" });
      return Response.json(grant(consent.account));
    }
    // Git, asked as a stranger would: only what anyone may read is there.
    const git = url.host === "github.com" ? /^\/([^/]+\/[^/]+?)\.git\/info\/refs$/.exec(url.pathname) : null;
    if (git && world.gitSlow > 0) await new Promise((done) => setTimeout(done, world.gitSlow));
    if (git && world.gitAnswers.has(git[1].toLowerCase())) return world.gitAnswers.get(git[1].toLowerCase())!();
    if (git) return world.gitDown ? new Response("", { status: 503 }) : world.repos.get(git[1].toLowerCase())?.private === false ? new Response("refs") : new Response("", { status: 401 });
    if (url.host !== "api.github.com") throw new Error(`unexpected fetch to ${url.href}`);
    // The App asks for a token of one installation, for one repository: only where that installation covers it.
    const installation = /^\/app\/installations\/([^/]+)\/access_tokens$/.exec(url.pathname);
    if (installation) {
      if (world.appDown) return Response.json({ message: "unavailable" }, { status: 503 });
      const wanted = JSON.parse(String(init?.body)).repositories[0];
      const covered = [...world.repos.values()].filter((each) => each.installation === installation[1] && each.full_name.split("/")[1].toLowerCase() === wanted.toLowerCase());
      if (covered.length !== 1) return Response.json({ message: "not there" }, { status: 422 });
      return Response.json({ token: `ghs_${installation[1]}`, expires_at: new Date(Date.now() + 3_600_000).toISOString(), repositories: covered.map((each) => ({ id: each.id, full_name: each.full_name, private: each.private })) }, { status: 201 });
    }
    // The App asks, as itself, what it is called and which installation covers a repository.
    if (bearer.split(".").length === 3 && url.pathname === "/app") return world.appDown ? Response.json({ message: "unavailable" }, { status: 503 }) : Response.json({ slug: "test-app" });
    const over = bearer.split(".").length === 3 ? /^\/repos\/([^/]+\/[^/]+)\/installation$/.exec(url.pathname) : null;
    if (over) {
      const covered = world.repos.get(over[1].toLowerCase())?.installation;
      return covered ? Response.json({ id: Number(covered), account: world.installed.get(covered) ?? { id: 1, login: "acme", type: "Organization" } }) : Response.json({ message: "Not Found" }, { status: 404 });
    }
    // The app gives one token back: it is no good from then on.
    if (/^\/applications\/test-client-id\/token$/.test(url.pathname) && init?.method === "DELETE") {
      if (world.backDown) return Response.json({ message: "unavailable" }, { status: 503 });
      const back = JSON.parse(String(init.body)).access_token;
      world.givenBack.push(back);
      if (world.tokens.has(back)) world.tokens.set(back, { ...world.tokens.get(back)!, good: false });
      return new Response(null, { status: 204 });
    }
    // Asked as anyone, with no token: only what anyone may read is there.
    if (!bearer) {
      const named = (/^\/repos\/([^/]+\/[^/]+)/.exec(url.pathname)?.[1] ?? /repo:(\S+)/.exec(url.searchParams.get("q") ?? "")?.[1] ?? "").toLowerCase();
      if (world.repos.get(named)?.private !== false) return Response.json({ message: "Not Found" }, { status: 404 });
    }
    // The tenant's own credential for its repositories, or a person's token (or none, for what anyone may read).
    const tenant = bearer === "test-github-token" || bearer.startsWith("ghs_") || bearer === "";
    const user = world.tokens.get(bearer);
    if (!tenant && !user?.good) return Response.json({ message: "Bad credentials" }, { status: 401 });
    if (url.pathname === "/user" && world.userDown) return Response.json({ message: "unavailable" }, { status: 503 });
    if (url.pathname === "/user") return Response.json({ id: user!.account, login: loginOf(user!.account) });
    if (url.pathname === "/user/installations") return Response.json({ installations: [...world.installed].filter(([, on]) => on.id === user!.account).map(([id, on]) => ({ id: Number(id), account: { id: on.id }, html_url: `https://github.com/settings/installations/${id}` })) });
    // Review requests of a pull request (RFC #243): read, asked for, taken back; who may be asked; the events of it.
    const rv = /^\/repos\/([^/]+\/[^/]+)\/(?:pulls\/(\d+)(\/requested_reviewers|\/reviews|\/files)?|issues\/(\d+)\/events|assignees\/([^/]+)|commits)$/.exec(url.pathname);
    const rvKey = rv ? `${rv[1].toLowerCase()}#${rv[2] ?? rv[4]}` : "";
    if (rv && (rv[5] !== undefined || url.pathname.endsWith("/commits") || world.rpulls.has(rvKey))) {
      const repoName = rv[1].toLowerCase();
      if (url.pathname.endsWith("/commits")) return Response.json([]);
      if (rv[5] !== undefined) return new Response(null, { status: world.assignable.has(`${repoName}:${decodeURIComponent(rv[5]).toLowerCase()}`) ? 204 : 404 });
      const pr = world.rpulls.get(rvKey)!;
      const number = Number(rv[2] ?? rv[4]);
      const shown = () => ({ number, html_url: `https://github.com/${world.repos.get(repoName)!.full_name}/pull/${number}`, node_id: `PR_kw${number}`, state: pr.state, merged: pr.merged, draft: false, user: { login: loginOf(pr.author), id: pr.author }, base: { ref: "main", sha: "1".repeat(40) }, requested_reviewers: pr.users.map((login) => ({ login })), requested_teams: pr.teams.map((slug) => ({ slug })) });
      if (rv[4] !== undefined) return Response.json(world.eventsHidden ? [] : pr.events);
      if (rv[3] === "/files") return Response.json([{ filename: "src/a.ts", changes: 10 }]);
      if (rv[3] === "/reviews") return Response.json(pr.reviewed.map((login) => ({ user: { login }, state: "APPROVED" })));
      if (rv[3] === "/requested_reviewers") {
        const method = init?.method ?? "GET";
        if (method === "GET") return Response.json({ users: pr.users.map((login) => ({ login })), teams: pr.teams.map((slug) => ({ slug })) });
        const body = JSON.parse(String(init?.body));
        world.reviewerWrites.push({ method, path: url.pathname, body, bearer });
        await world.duringReviewers?.();
        const by = user!.account;
        if (method === "POST") {
          if ((body.reviewers as string[]).some((login) => login === loginOf(pr.author).toLowerCase())) return Response.json({ message: "Review cannot be requested from pull request author." }, { status: 422 });
          if ((body.reviewers as string[]).some((login) => !world.assignable.has(`${repoName}:${login}`))) return Response.json({ message: "Reviews may only be requested from collaborators." }, { status: 422 });
          for (const login of body.reviewers as string[]) if (!pr.users.includes(login)) (pr.users.push(login), pr.events.push({ id: nextEvent++, event: "review_requested", actor: { id: by }, review_requester: { id: by }, requested_reviewer: { login }, created_at: new Date().toISOString() }));
          for (const slug of body.team_reviewers as string[]) if (!pr.teams.includes(slug)) (pr.teams.push(slug), pr.events.push({ id: nextEvent++, event: "review_requested", actor: { id: by }, review_requester: { id: by }, requested_team: { slug }, created_at: new Date().toISOString() }));
          if (world.dropReviewerAnswers > 0) return (world.dropReviewerAnswers--, Promise.reject(new Error("network")));
          if (world.reviewerAnswerBody !== undefined) return new Response(world.reviewerAnswerBody, { status: 201, headers: { "content-type": "application/json" } });
          return Response.json(shown(), { status: 201 });
        }
        for (const login of body.reviewers as string[]) if (pr.users.includes(login)) (pr.users.splice(pr.users.indexOf(login), 1), pr.events.push({ id: nextEvent++, event: "review_request_removed", actor: { id: by }, review_requester: { id: by }, requested_reviewer: { login }, created_at: new Date().toISOString() }));
        return Response.json(shown());
      }
      return Response.json(shown());
    }
    // A search of one repository's issues and pull requests, by words in their titles.
    if (url.pathname === "/search/issues") {
      if (world.searchRefused) return Response.json({ message: "Validation Failed", errors: [{ message: world.searchRefused, resource: "Search", field: "q", code: "invalid" }] }, { status: 422 });
      const q = url.searchParams.get("q") ?? "";
      const name = (/repo:(\S+)/.exec(q)?.[1] ?? "").toLowerCase();
      const there = world.repos.get(name);
      if (!there || (!tenant && there.private && world.strangers.has(user!.account))) return Response.json({ message: "Validation Failed" }, { status: 422 });
      // (As GitHub does: a person's token of a GitHub App has to say whether it searches issues or pull requests.)
      world.searches.push(q);
      const kinds = [/\bis:issue\b/.test(q) && "issue", /\bis:pull-request\b/.test(q) && "pull"].filter(Boolean);
      // (Two kinds named together are taken as either, as GitHub does.)
      const kind = kinds.length === 1 ? kinds[0] : kinds.length > 1 ? "both" : undefined;
      const halfSaid = kind ? world.searchHalf?.(kind as string) : undefined;
      if (halfSaid) return halfSaid;
      if (user && !kind) return Response.json({ message: "Validation Failed", errors: [{ message: "Query must include 'is:issue' or 'is:pull-request'", resource: "Search", field: "q", code: "invalid" }] }, { status: 422 });
      const words = q.replace(/repo:\S+|is:issue|is:pull-request/g, "").replace(/[()]/g, " ").trim().toLowerCase();
      const items = world.issues.filter((each) => each.repo === name && (!kind || kind === "both" || Boolean((each as { pull?: boolean }).pull) === (kind === "pull")) && (!words || each.title.toLowerCase().includes(words))).map((each) => ({ number: each.number, title: each.title, state: "open", html_url: each.html_url, repository_url: `https://api.github.com/repos/${each.repo}`, ...((each as { pull?: boolean }).pull ? { pull_request: { url: each.html_url } } : {}) }));
      // (As GitHub can: rows of another repository too, where a test says.)
      const others = world.searchLeaks ? [{ number: 99, title: "别处的", state: "open", html_url: "https://github.com/other/thing/issues/99", repository_url: "https://api.github.com/repos/other/thing" }] : [];
      return Response.json({ total_count: items.length + others.length, incomplete_results: false, items: [...items, ...others] });
    }
    // A file of a repository.
    const file = /^\/repos\/([^/]+\/[^/]+)\/contents\/(.+)$/.exec(url.pathname);
    if (file) {
      const there = world.repos.get(file[1].toLowerCase());
      const path = decodeURIComponent(file[2]);
      const text = world.files.get(`${file[1].toLowerCase()}:${path}`);
      if (!there || text === undefined || (!tenant && there.private && world.strangers.has(user!.account))) return Response.json({ message: "Not Found" }, { status: 404 });
      if (world.noInline) return Response.json({ path, size: text.length, encoding: "none", content: "" });
      return Response.json({ path, size: text.length, encoding: "base64", content: btoa(String.fromCharCode(...new TextEncoder().encode(text))) });
    }
    // One comment, by its id: read, or deleted by whoever wrote it.
    const byId = /^\/repos\/([^/]+\/[^/]+)\/issues\/comments\/(\d+)$/.exec(url.pathname);
    if (byId) {
      const [name, id] = [byId[1].toLowerCase(), Number(byId[2])];
      const where = world.repos.get(name);
      const found = world.comments.find((each) => each.repo === name && each.id === id && !world.deleted.has(id) && !world.hidden.has(String(id)));
      if (!where || !found || (!tenant && where.private && world.strangers.has(user!.account))) return Response.json({ message: "Not Found" }, { status: 404 });
      if ((init?.method ?? "GET") === "DELETE" && world.refuseWrite) return Response.json({ message: "Bad credentials" }, { status: 401 });
      if ((init?.method ?? "GET") === "DELETE") {
        if (found.user.id !== user?.account) return Response.json({ message: "Must have admin rights" }, { status: 403 });
        world.deleted.add(id);
        return new Response(null, { status: 204 });
      }
      return Response.json({ ...found, user: { id: found.user.id } });
    }
    // Labels and assignees of one issue.
    const issueEventsOf = /^\/repos\/([^/]+\/[^/]+)\/issues\/(\d+)\/events$/.exec(url.pathname);
    if (issueEventsOf && !world.rpulls.has(`${issueEventsOf[1].toLowerCase()}#${issueEventsOf[2]}`)) return Response.json(world.eventsLag ? [] : (world.issueEvents.get(`${issueEventsOf[1].toLowerCase()}#${issueEventsOf[2]}`) ?? []));
    const edits = /^\/repos\/([^/]+\/[^/]+)\/issues\/(\d+)\/(labels|assignees)(?:\/([^/]+))?$/.exec(url.pathname);
    if (edits && init?.method && init.method !== "GET") {
      const key = `${edits[1].toLowerCase()}#${edits[2]}`;
      // (Made through the app the person authorised, as GitHub records a write made with its token; anything else through none.)
      const log = (event: string, item: string, by: number, viaApp = true) => {
        const list = world.issueEvents.get(key) ?? [];
        list.push({ id: nextEvent++, event, actor: { id: by }, performed_via_github_app: viaApp ? { client_id: (env as any).GITHUB_CLIENT_ID } : null, ...(event.endsWith("labeled") ? { label: { name: item } } : { assignee: { login: item } }), created_at: new Date().toISOString() });
        world.issueEvents.set(key, list);
      };
      if (world.interleave) (log(world.interleave.event, world.interleave.item, world.interleave.by, false), (world.interleave = undefined));
      const hooked = world.editHook?.(init.method, url.pathname);
      if (hooked) return hooked;
      // (A change by someone else, made in the world directly, is logged as theirs.)
      (world as any).logEdit = log;
      if (!world.issues.some((each) => `${each.repo}#${each.number}` === key)) return Response.json({ message: "Not Found" }, { status: 404 });
      const body = init.body ? JSON.parse(String(init.body)) : undefined;
      world.editWrites.push({ method: init.method, path: url.pathname, ...(body ? { body } : {}) });
      if (world.editAnswer === "forbidden") return Response.json({ message: "Must have triage access" }, { status: 403 });
      const lower = (list: string[]) => list.map((each) => each.toLowerCase());
      if (edits[3] === "labels") {
        const now = world.labels.get(key) ?? [];
        const next = init.method === "POST" ? [...now, ...body.labels.filter((each: string) => !lower(now).includes(each.toLowerCase()))] : now.filter((each) => each.toLowerCase() !== decodeURIComponent(edits[4] ?? "").toLowerCase());
        for (const each of next) if (!lower(now).includes(each.toLowerCase())) log("labeled", each, user!.account);
        for (const each of now) if (!lower(next).includes(each.toLowerCase())) log("unlabeled", each, user!.account);
        world.labels.set(key, next);
        if (world.editAnswer === "lost") return Promise.reject(new Error("network"));
        return Response.json(next.map((name) => ({ name })));
      }
      const now = world.assignees.get(key) ?? [];
      const asked = (body.assignees as string[]).filter((each) => !world.unassignable.has(each.toLowerCase()));
      const next = init.method === "POST" ? [...now, ...asked.filter((each) => !lower(now).includes(each.toLowerCase()))] : now.filter((each) => !lower(body.assignees).includes(each.toLowerCase()));
      for (const each of next) if (!lower(now).includes(each.toLowerCase())) log("assigned", each, user!.account);
      for (const each of now) if (!lower(next).includes(each.toLowerCase())) log("unassigned", each, user!.account);
      world.assignees.set(key, next);
      if (world.editAnswer === "lost") return Promise.reject(new Error("network"));
      return Response.json({ number: Number(edits[2]), assignees: next.map((login) => ({ login })) }, { status: init.method === "POST" ? 201 : 200 });
    }
    // One issue, and its comments.
    const one = /^\/repos\/([^/]+\/[^/]+)\/issues\/(\d+)(\/comments)?$/.exec(url.pathname);
    if (one) {
      const [name, number] = [one[1].toLowerCase(), Number(one[2])];
      const where = world.repos.get(name);
      const issue = world.issues.find((each) => each.repo === name && each.number === number);
      if (!where || !issue || (!tenant && where.private && world.strangers.has(user!.account))) return Response.json({ message: "Not Found" }, { status: 404 });
      const held = !one[3] ? world.throttled.get(`${name}#${number}`) : undefined;
      if (held) return new Response(held.body, { status: held.status, headers: held.headers });
      if (!one[3] && world.looked.has(`${name}#${number}`)) return new Response(null, { status: world.looked.get(`${name}#${number}`)!, headers: { location: "https://api.github.com/repositories/1/issues/1" } });
      // Closed by whoever wrote it (or one who may write there).
      if (!one[3] && world.hidden.has(`${name}#${number}`)) return Response.json({ message: "Not Found" }, { status: 404 });
      if (!one[3] && init?.method === "PATCH" && world.refuseWrite) return Response.json({ message: "Bad credentials" }, { status: 401 });
      if (!one[3] && init?.method === "PATCH") {
        if (issue.user.id !== user?.account) return Response.json({ message: "Must have push access" }, { status: 403 });
        Object.assign(issue, JSON.parse(String(init.body)));
        return Response.json(issue);
      }
      if (!one[3]) return Response.json({ number, title: issue.title, html_url: issue.html_url, body: issue.body, user: issue.user, state: issue.state ?? "open", locked: world.locked.has(`${name}#${number}`), labels: (world.labels.get(`${name}#${number}`) ?? []).map((each) => ({ name: each })), assignees: (world.assignees.get(`${name}#${number}`) ?? []).map((login) => ({ login })), ...((issue as { pull?: boolean }).pull ? { pull_request: { url: issue.html_url } } : {}) });
      if ((init?.method ?? "GET") === "GET") {
        if (world.listingDown) return Response.json({ message: "down" }, { status: 502 });
        const page = Number(url.searchParams.get("page") ?? 1);
        // Oldest first, a hundred to a page, and not to be asked for by who wrote them.
        return Response.json(world.comments.filter((each) => each.repo === name && each.number === number).slice((page - 1) * 100, page * 100));
      }
      const body = JSON.parse(String(init?.body));
      world.commentWrites.push({ repo: name, number, body, bearer });
      await world.duringWrite?.();
      if (world.locked.has(`${name}#${number}`)) return Response.json({ message: "Unable to create comment because issue is locked." }, { status: 403 });
      const id = 9_000 + world.comments.length + 1;
      const made = { repo: name, number, id, html_url: `${issue.html_url}#issuecomment-${id}`, body: body.body, user: { id: user!.account } };
      world.comments.push(made);
      if (world.dropAnswers > 0) return (world.dropAnswers--, Promise.reject(new Error("network")));
      return Response.json(made, { status: 201 });
    }
    // Pull requests, and where a branch is: as a person's token sees them where they can see the repository.
    const pulled = /^\/repos\/([^/]+\/[^/]+)\/(?:pulls(?:\/(\d+))?|git\/ref\/heads\/(.+))$/.exec(url.pathname);
    if (pulled || url.pathname === "/graphql") {
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      const described = (pull: (typeof world.pulls)[number]) => ({ number: pull.number, html_url: `https://github.com/${world.repos.get(pull.repo)!.full_name}/pull/${pull.number}`, node_id: `PR_${pull.repo}_${pull.number}`, state: pull.state, merged: pull.merged, draft: pull.draft, title: pull.title, body: pull.body, user: { id: pull.user }, head: { ref: pull.head.ref, sha: pull.head.sha, repo: { full_name: world.repos.get(pull.repo)!.full_name } }, base: { ref: pull.base } });
      let downAfter = 0;
      const written = (answer: Response, pull?: (typeof world.pulls)[number]) => {
        if (pull) world.afterPullWrite?.(pull);
        downAfter = world.readsDownAfterWrite;
        if (downAfter > 0) world.pullReadsDown = downAfter;
        return world.dropPullAnswers > 0 ? (world.dropPullAnswers--, Promise.reject(new Error("network"))) : answer;
      };
      if (method !== "GET") world.pullWrites.push({ method, path: url.pathname, body, bearer });
      if (url.pathname === "/graphql") {
        const pull = world.pulls.find((each) => `PR_${each.repo}_${each.number}` === body.variables.id);
        if (!pull) return Response.json({ errors: [{ message: "not found" }] });
        pull.draft = String(body.query).includes("convertPullRequestToDraft");
        return written(Response.json({ data: {} }), pull);
      }
      const name = pulled![1].toLowerCase();
      const repo = world.repos.get(name);
      if (!repo || (repo.private && !tenant && world.hiddenFrom.has(`${name}:${user!.account}`))) return Response.json({ message: "Not Found" }, { status: 404 });
      if (pulled![3]) {
        await world.duringBranchRead?.();
        const sha = world.branches.get(`${name}:${decodeURIComponent(pulled![3])}`);
        return sha ? Response.json({ ref: `refs/heads/${decodeURIComponent(pulled![3])}`, object: { sha } }) : Response.json({ message: "Not Found" }, { status: 404 });
      }
      if (!pulled![2] && method === "GET") {
        const branch = (url.searchParams.get("head") ?? "").split(":")[1];
        return Response.json(world.pulls.filter((each) => each.repo === name && each.head.ref === branch).map(described));
      }
      if (!pulled![2] && method === "POST") {
        if (tenant || !repo.members.includes(user!.account)) return Response.json({ message: "Resource not accessible" }, { status: 403 });
        if (body.base !== "main" && !world.branches.has(`${name}:${body.base}`)) return Response.json({ message: "Validation Failed", errors: [{ message: "base is not a branch" }] }, { status: 422 });
        const pull = { repo: name, number: 500 + world.pulls.length, title: body.title, body: body.body, state: "open" as const, merged: false, draft: body.draft === true, user: user!.account, head: { ref: body.head, sha: world.branches.get(`${name}:${body.head}`) ?? "" }, base: body.base };
        world.pulls.push(pull);
        return written(Response.json(described(pull), { status: 201 }), pull);
      }
      const pull = world.pulls.find((each) => each.repo === name && each.number === Number(pulled![2]));
      if (!pull) return Response.json({ message: "Not Found" }, { status: 404 });
      if (method === "GET") {
        if (world.pullReadsDown > 0) return (world.pullReadsDown--, Response.json({ message: "unavailable" }, { status: 503 }));
        await world.duringPullRead?.();
        return Response.json(described(pull));
      }
      if (world.refuseNextPullWrite) {
        const status = world.refuseNextPullWrite;
        world.refuseNextPullWrite = 0;
        return Response.json({ message: "refused" }, { status });
      }
      if (body.title !== undefined && world.beforeTitleWrite) {
        const wait = world.beforeTitleWrite;
        world.beforeTitleWrite = undefined;
        await wait();
      }
      if (body.title !== undefined) pull.title = body.title;
      if (body.body !== undefined) pull.body = body.body;
      if (body.state === "closed") pull.state = "closed";
      return written(Response.json(described(pull)), pull);
    }
    const at = /^\/repos\/([^/]+\/[^/]+)(\/issues)?$/.exec(url.pathname);
    const repo = at ? world.repos.get(at[1].toLowerCase()) : undefined;
    if (!at || !repo || (!tenant && repo.private && (world.strangers.has(user!.account) || world.hiddenFrom.has(`${at[1].toLowerCase()}:${user!.account}`)))) return Response.json({ message: "Not Found" }, { status: 404 });
    if (!at[2] && world.reposDown) return Response.json({ message: "unavailable" }, { status: 503 });
    // (A person's look at a repository held off by the rate limit, where a test says.)
    const limit = !at[2] && !tenant ? world.throttled.get(`repo:${at[1].toLowerCase()}`) : undefined;
    if (limit) return new Response(limit.body, { status: limit.status, headers: limit.headers });
    // (Where there is an App, a person's token of it sees nothing that is not public and that the App is not installed over.)
    if (!tenant && repo.private && !repo.installation && (env as any).GITHUB_APP_ID) return Response.json({ message: "Not Found" }, { status: 404 });
    // (What the one asking may do there: to push, they have to be one of those the repository lets write.)
    if (!at[2]) await world.duringRepo?.();
    if (!at[2]) return Response.json({ id: repo.id, private: repo.private, visibility:repo.visibility, full_name: repo.full_name, permissions: { pull: true, triage: tenant || repo.members.includes(user!.account) || world.triagers.has(`${at[1].toLowerCase()}:${user!.account}`), push: tenant || repo.members.includes(user!.account), admin: !tenant && world.admins.has(`${at[1].toLowerCase()}:${user!.account}`) } });
    if ((init?.method ?? "GET") === "GET") {
      if (world.listingDown) return Response.json({ message: "down" }, { status: 502 });
      return Response.json(world.issues.filter((each) => each.repo === at[1].toLowerCase() && loginOf(each.user.id) === url.searchParams.get("creator")));
    }
    const body = JSON.parse(String(init?.body));
    world.writes.push({ repo: at[1].toLowerCase(), body, bearer });
    await world.duringWrite?.();
    const number = world.issues.length + 1;
    const made = { repo: at[1].toLowerCase(), number, html_url: `https://github.com/${repo.full_name}/issues/${number}`, title: body.title, body: body.body, user: { id: user!.account } };
    world.issues.push(made);
    if (world.dropAnswers > 0) return (world.dropAnswers--, Promise.reject(new Error("network")));
    return Response.json(made, { status: 201 });
  });
}

let people = 0;
let ticks = 0;
export const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
export const rowsOf = (stub: any, query: string, ...args: unknown[]): Promise<any[]> => storageRPC(stub, (_i: unknown, state: DurableObjectState) => state.storage.sql.exec(query, ...(args as any[])).toArray());
export const admin = (method: string, path: string, body?: unknown) => (exports as any).default.fetch(new Request(`https://agent.test/v1/admin/${path}`, { method, headers: { authorization: "Bearer test-admin", "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) })) as Promise<Response>;
export const registry = () => (env as any).REGISTRY.getByName("global");

export async function rest(stub: any) {
  const pending = () =>
    storageRPC(stub, (_i: unknown, state: DurableObjectState) => {
      const sql = state.storage.sql;
      const now = Date.now();
      const run = sql.exec<{ retry_at: number | null }>("SELECT r.retry_at FROM runs r JOIN meta m ON m.value = r.id WHERE m.key = 'active_run'").toArray()[0];
      const next = sql.exec<{ id: number; next_at: number }>("SELECT id, next_at FROM outbox WHERE status = 'pending' ORDER BY id LIMIT 1").toArray()[0];
      const processing = (run !== undefined && !(run.retry_at && run.retry_at > now)) || sql.exec("SELECT 1 FROM inbox WHERE status = 'pending' LIMIT 1").toArray().length > 0;
      return { processing, due: next && next.next_at <= now ? next.id : null };
    });
  let previousDue: number | null = null;
  for (let i = 0; i < 300; i++) {
    await wake(stub);
    const { processing, due } = await pending();
    if (!processing && due === null) return;
    // A wake can leave a newly queued message ready to send. Give that row one immediate
    // delivery pass. Still yield for an in-flight run or a row that did not advance.
    if (processing || due === previousDue) await sleep(10);
    previousDue = due;
  }
  throw new Error("the Brain did not come to rest");
}

/** A person of a tenant, with a GitHub account of their own. */
export function someone(tenant = TENANT, app = APP, org = ORG) {
  const openId = `ou_g${++people}`;
  world.people.set(openId, { app, org });
  const account = people;
  const who = { tenant, chat_app_id: app.app_id, tenant_key: org, open_id: openId };
  const grant = async () => (env as any).GITHUB_GRANTS.getByName(await grantName(who)) as any;
  let n = 0;
  const stored = async () => storageRPC(await grant(), (_i: unknown, state: DurableObjectState) => state.storage.get<any>("grant"));
  /** Where they talk to the agent: alone (their own chat), or in a chat several people share. */
  const at = (chatId?: string) => {
    const stub = (env as any).BRAIN.getByName(scopeName(chatId ? { tenant, kind: "chat", id: chatId } : { tenant, kind: "user", id: openId })) as any;
    const envelope = (text: string, mentions: unknown[] = [], post?: unknown[][], parent?: string) => ({
      schema: "2.0",
      header: { event_type: "im.message.receive_v1", tenant_key: org, app_id: app.app_id },
      event: {
        sender: { sender_type: "user", tenant_key: org, sender_id: { open_id: openId } },
        message: chatId
          ? { message_id: `om_${chatId}_${openId}_${++n}`, create_time: String(Date.now()), chat_id: chatId, chat_type: "group", ...(parent ? { parent_id: parent } : {}), message_type: "text", content: JSON.stringify({ text: `@_user_1 ${text}` }), mentions: [{ key: "@_user_1", id: { open_id: "ou_bot" }, name: "Agent", mentioned_type: "bot" }, ...mentions] }
          : { message_id: `om_${openId}_${++n}`, create_time: String(Date.now()), chat_id: `oc_${openId}`, chat_type: "p2p", ...(post ? { message_type: "post", content: JSON.stringify({ title: "", content: post }) } : { message_type: "text", content: JSON.stringify({ text }) }), ...(mentions.length ? { mentions } : {}), ...(parent ? { parent_id: parent, root_id: parent } : {}) },
      },
    });
    const event = (...args: Parameters<typeof envelope>) => normalize(app, envelope(...args))!.event;
    // Same server metadata for a link preview and a human edit; the latter changes the returned body.
    const saysViaFeishu = async (text: string, parent?: string, mentions: unknown[] = []) => {
      const body = envelope(text, mentions, undefined, parent);
      const m = body.event.message;
      world.received.set(m.message_id, {
        message_id: m.message_id, msg_type: m.message_type, body: { content: m.content },
        create_time: m.create_time, update_time: String(Number(m.create_time) + 4000), updated: true,
        mentions: (m.mentions ?? []).map((entry: any) => {
          const bot = entry.id.open_id === app.bot_open_id;
          return { key: entry.key, id: bot ? app.app_id : entry.id.open_id, id_type: bot ? "app_id" : "open_id", name: entry.name };
        }),
      });
      if (app.transport === "webhook") {
        if (!app.encrypt_key) throw new Error("The test webhook needs a signing key");
        const response = await exports.default.fetch(await chatWebhookRequest(app.app_id, app.encrypt_key, body));
        expect(response.status).toBe(200);
      } else {
        await receiveFeishu(env as any, app, body);
      }
      await rest(stub);
      return m.message_id;
    };
    const says = async (text: string, mentions: unknown[] = [], post?: unknown[][], parent?: string) => {
      await stub.ingest(event(text, mentions, post, parent));
      await rest(stub);
      return `om_${openId}_${n}`;
    };
    /** Written as a reply to an earlier message, by that one's id. */
    const replies = (to: string, text: string) => says(text, [], undefined, to);
    /** Lets what is due happen: the grant telling the Brain, the Brain carrying on. */
    const settle = async () => {
      await alarmRPC(await grant());
      await vi.waitFor(async () => expect((await stored())?.owed).toBeUndefined(), { interval: 5 });
      await rest(stub);
    };
    const later = async () => {
      await rowsOf(stub, "UPDATE continuations SET check_at = ? WHERE status = 'waiting' AND check_at IS NOT NULL", ++ticks);
      await rest(stub);
    };
    const to = chatId ?? `oc_${openId}`;
    const mine = (each: { to: string }) => each.to === to || each.to.startsWith(`reply:om_${chatId ? `${chatId}_` : `${openId}_`}`);
    const heard = () => world.sent.filter((each) => mine(each) && each.type === "text").map((each) => String(each.content.text));
    const cards = () => world.sent.filter((each) => mine(each) && each.type === "interactive").map((each) => each.content);
    return { stub, event, says, saysViaFeishu, replies, settle, later, heard, cards };
  };
  /** What they were sent directly, outside any chat they asked in. */
  const directly = (type: "text" | "interactive") => world.sent.filter((each) => each.to === openId && each.type === type).map((each) => each.content);
  /** Cards shown to them alone in a chat several people share, in that chat. */
  const onlyIn = (chatId: string) => world.sent.filter((each) => each.to === `only:${chatId}:${openId}` && each.type === "interactive").map((each) => each.content);
  return { openId, account, who, grant, stored, at, directly, onlyIn };
}

/** Where a card leads: its one button's address; or, where what is pressed on it is a choice, the address in the line under that. */
export const linkOn = (card: any) => new URL(card.elements.find((e: any) => e.tag === "action").actions[0].url ?? /\]\((https:[^)]+)\)/.exec(card.elements.find((e: any) => e.text?.tag === "lark_md").text.content)![1]);
/** The person goes through GitHub's page as some account, comes back, and says on the page they are shown that the account is to be used. */
export async function consent(authorize: URL, account: number, confirms = true): Promise<Response> {
  const back = new URL(authorize.searchParams.get("redirect_uri")!);
  back.searchParams.set("state", authorize.searchParams.get("state")!);
  const code = `code${Math.random().toString(36).slice(2)}`;
  world.codes.set(code, { account, challenge: authorize.searchParams.get("code_challenge")!, redirect: authorize.searchParams.get("redirect_uri")! });
  back.searchParams.set("code", code);
  const shown: Response = await (exports as any).default.fetch(new Request(back));
  if (shown.status !== 200 || !confirms) return shown;
  const html = await shown.text();
  expect(html).toContain(`@${loginOf(account)}`);
  return confirm(authorize.searchParams.get("state")!, /name="confirm" value="([^"]+)"/.exec(html)![1]);
}
export const confirm = (state: string, word: string): Promise<Response> => (exports as any).default.fetch(new Request("https://agent.test/v1/github/oauth/confirm", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ state, confirm: word }) }));
export const toolOutputs = (asked: any = modelCalls.at(-1)): any[] => {
  const input = asked.input as any[];
  return input.slice(input.map((each) => each.role).lastIndexOf("user") + 1).filter((each) => each.type === "function_call_output").map((each) => JSON.parse(each.output)).filter((each) => JSON.stringify(each) !== '{"ok":true}');
};
export const opens = (repo: string, title = "重连后消息重复", body = "重连之后同一条消息收到两次。") => call("github_create_issue", { repo, title, body });
export const comments = (repo: string, number: number, body = "我这边也遇到了。") => call("github_comment", { repo, number, body });
/** An issue someone else opened, there to be commented on. */
/** The last check bound to a request, where a test drives the executor directly: it stands. */
export const STANDS = async () => "yes" as const;

export const reported = (repo: string, number: number, title: string) => {
  const made = { repo, number, html_url: `https://github.com/${world.repos.get(repo)!.full_name}/issues/${number}`, title, body: "", user: { id: 9_999 } };
  world.issues.push(made);
  return made;
};
/** The model says something to the person, and stops. */
export const done = (text: string) => [[call("send_message", { text })], [say("")]];
export const offered = (asked: any): string[] => asked.tools.map((t: any) => t.name);
export async function signed(event: string, payload: unknown, secret = "test-webhook-secret"): Promise<Response> {
  const raw = JSON.stringify(payload);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = [...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(raw)))].map((b) => b.toString(16).padStart(2, "0")).join("");
  return (exports as any).default.fetch(new Request("https://agent.test/v1/github/webhook", { method: "POST", headers: { "x-github-event": event, "x-hub-signature-256": `sha256=${mac}`, "content-type": "application/json" }, body: raw }));
}
/**
 * Keeps an issue or comment to be done under a call, as the tool would: for tests of how it is sent.
 */
export async function begun(grant: any, who: unknown, call: string, what: Record<string, unknown>, brain = "b"): Promise<any> {
  await grant.begin(who, call, what, brain);
  return grant.op(call);
}
/** Asks for an issue alone with the agent, authorises when invited, and is left with it created. */
export async function authorised(person: ReturnType<typeof someone>, repo = PUBLIC) {
  const alone = person.at();
  model.replies([opens(repo)], [say("")]);
  await alone.says(`在 ${repo} 提个 issue：重连后消息重复`);
  // They authorise; then it is created.
  model.replies(...done("建好了"));
  expect((await consent(linkOn(alone.cards().at(-1)), person.account)).status).toBe(200);
  await alone.settle();
  return alone;
}

export async function setupGithubWorld() {
  installFakeModel();
  installWorld();
  await registry().createTenant(TENANT, TENANT);
  await registry().setFeishuApp(TENANT, { app_id: CHAT_APP, app_secret: "chat-secret", bot_open_id: "ou_bot", transport: "long_connection" });
  for (const repo of [PUBLIC, PRIVATE]) await registry().linkGithubRepo(repo, TENANT);
}

export function useGithubInstallation(installation: string, tenant = TENANT) {
  let key: string;
  // With the App set up, and one installation of the tenant's that covers its two repositories.
  beforeEach(async () => {
    key ??= await (async () => {
      const pair = (await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
      const der = new Uint8Array((await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer);
      return `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...der)).replace(/(.{64})/g, "$1\n")}\n-----END PRIVATE KEY-----\n`;
    })();
    Object.assign(env as any, { GITHUB_APP_ID: "4242", GITHUB_APP_PRIVATE_KEY: key });
    await registry().linkGithubInstallation(installation, tenant);
    for (const repo of [PUBLIC, PRIVATE]) world.repos.get(repo)!.installation = installation;
  });
  afterEach(() => {
    delete (env as any).GITHUB_APP_ID;
    delete (env as any).GITHUB_APP_PRIVATE_KEY;
  });
}
