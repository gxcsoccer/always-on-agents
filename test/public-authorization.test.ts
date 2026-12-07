import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { publicAuthWords as words, publicReturnCode, unusedPublicCode, matchPublicCode } from "../src/public-authorization";
import { challengeOf, random } from "../src/oauth-crypto";
import { GithubGrant } from "../src/connectors/github-grant";
import { PublicAuthorization } from "../src/brain/public-authorization";
import { BrainAgent } from "../src/brain/agent";
import { Requests, type RequestsHost } from "../src/brain/requests";
import { BrainStore } from "../src/brain/store";
import type { Env } from "../src/env";
import { chatWebhookRequest } from "./chat-webhook-request";
import {
  APP,
  ORG,
  PRIVATE,
  PUBLIC,
  TENANT,
  authorised,
  consent,
  confirm,
  done,
  linkOn,
  opens,
  registry,
  rest,
  rowsOf,
  setupGithubWorld,
  someone,
  world,
} from "./github-world";
import { useAuthorizationWait } from "./github-issue-fixtures";
import { githubPublicAuthorization } from "../src/connectors/github-public-authorization";
import { call, model, modelCalls, say } from "./helpers";

const endpoint = (url: URL | string, init?: RequestInit) => exports.default.fetch(new Request(url, { redirect: "manual", ...init }));
let room: string;
beforeEach(async () => {
  room = "oc_public_" + crypto.randomUUID().replaceAll("-", "");
  await setupGithubWorld();
  Object.assign(env, { PUBLIC_AUTH_CARD: "on" });
  world.privateCardsRefused = true;
});
afterEach(() => {
  Object.assign(env, { PUBLIC_AUTH_CARD: "off" });
});

async function ask(person = someone(), thread?: string, title = "重连后消息重复") {
  const here = person.at(room);
  model.replies([opens(PUBLIC, title)], [say("")]);
  const message = here.event(`在 ${PUBLIC} 提个 issue：${title}`);
  if (thread) {
    message.session_key = "thread:" + thread;
    Object.assign(message.reply_to!.address, { thread: "1", thread_id: thread });
  }
  await here.stub.ingest(message);
  await rest(here.stub);
  return { person, here, message };
}

async function fallback(thread?: string) {
  const { person, here, message } = await ask(undefined, thread);
  const cards = await rowsOf(here.stub, "SELECT * FROM public_auth_cards");
  expect(cards).toHaveLength(1);
  const [card] = cards;
  const body = here.cards()[0];
  if (!body) throw new Error("Public card did not reach the group: " + JSON.stringify(await rowsOf(here.stub, "SELECT idem,status,error FROM outbox")));
  const url = linkOn(body);
  const reply = (code: string, event = crypto.randomUUID(), changes = {}) => ({
    tenant: TENANT,
    app: APP.app_id,
    org: ORG,
    person: person.openId,
    chat: room,
    session: message.session_key,
    parent: card.receipt,
    code,
    event,
    ...changes,
  });
  return { person, here, card, body, url, reply };
}

async function visit(url: URL) {
  const start = await endpoint(url);
  expect(start.status, url.pathname + " " + (await start.clone().text())).toBe(302);
  return new URL(start.headers.get("location")!);
}

async function browser(url: URL, account: number) {
  return returnedBrowser(await visit(url), account);
}

async function returnedBrowser(authorize: URL, account: number) {
  const shown = await consent(authorize, account, false);
  expect(shown.status).toBe(200);
  const html = await shown.text();
  const secret = /name="confirm" value="([^"]+)"/.exec(html)![1];
  const state = /name="state" value="([^"]+)"/.exec(html)![1];
  const decide = (decision: string) =>
    endpoint(new URL("confirm", authorize.searchParams.get("redirect_uri")!), {
      method: "POST",
      body: new URLSearchParams({ state, confirm: secret, decision }),
    });
  const issue = async () => {
    const res = await decide("agree");
    expect(res.status).toBe(200);
    const body = await res.text();
    return /<strong>([0-9]{6})<\/strong>/.exec(body)![1];
  };
  return { html, secret, state, decide, issue, authorize };
}

async function signedCode(sender: string, code: string, parent?: string, id = "om_return") {
  const secret = "public-card-test-key";
  await registry().setFeishuApp(TENANT, { ...APP, transport: "webhook", encrypt_key: secret, verification_token: "test-verification" });
  const message = {
    message_id: id,
    ...(parent ? { parent_id: parent.replace("feishu:message:", "") } : {}),
    chat_id: room,
    chat_type: "group",
    message_type: "text",
    content: JSON.stringify({ text: "@_bot " + code }),
    mentions: [{ key: "@_bot", id: { open_id: APP.bot_open_id } }],
    create_time: String(Date.now()),
  };
  const payload = {
    schema: "2.0",
    header: { event_id: id, app_id: APP.app_id, tenant_key: ORG, token: "test-verification", event_type: "im.message.receive_v1" },
    event: { message, sender: { sender_type: "user", tenant_key: ORG, sender_id: { open_id: sender } } },
  };
  return { send: async (sign = true) => exports.default.fetch(await chatWebhookRequest(APP.app_id, secret, payload, { sign })) };
}

type Example = Awaited<ReturnType<typeof fallback>>;

/** Exercise the same cancellation transaction as the cancel_request tool, with no model timing dependency. */
async function cancelRequest({ here, card }: Example) {
  await runInDurableObject(here.stub, (_i, state) => {
    const requests = new Requests(new BrainStore(state), {
      env,
      handsTo: () => undefined,
      waitUntil: () => {},
      closeInvitation: async () => false,
      unshown: async () => {},
    } as unknown as RequestsHost);
    requests.cancel(requests.record(card.request)!, "cancel-test");
  });
}

async function claimOf(example: Example) {
  const { here, card } = example;
  const [row] = await rowsOf(here.stub, "SELECT claim,attempt FROM public_auth_cards WHERE entry=?", card.entry);
  expect(row.claim).toBeTruthy();
  return [card.entry, row.attempt, 1, row.claim] as const;
}

describe("public authorization fallback", () => {
  it.each([undefined, "topic"])("delivers a fresh public template after confirmed private refusals, then resumes once (%s)", async (thread) => {
    const { here, person, body, url, card, reply } = await fallback(thread);
    const hops = await rowsOf(here.stub, "SELECT public_refusal,status FROM outbox WHERE idem GLOB 'invite:*' ORDER BY id");
    expect(hops).toEqual(Array.from({ length: thread ? 1 : 2 }, () => ({ public_refusal: "outside", status: "dead" })));
    expect(JSON.stringify(body)).toContain("回复这张卡片");
    expect(JSON.stringify(body)).not.toMatch(/acme|issue|重连后|login\/oauth/);
    expect(card.receipt).toMatch(/^feishu:message:/);
    const page = await browser(url, person.account);
    expect(page.html).toContain("飞书用户 测试成员（来自群 team）");
    expect(page.html).toContain("同意绑定，给我验证码");
    expect(page.html).toContain("不是我要授权的");
    expect((await confirm(page.state.slice(7), page.secret)).status).toBe(400);
    expect((await person.stored()).grant).toBeUndefined();
    const code = await page.issue();
    expect((await page.decide("agree")).status).toBe(400);
    expect((await person.stored()).grant).toBeUndefined();
    const input = reply(code);
    expect(await here.stub.returnPublicAuthorizationCode(input)).toBe(true);
    await here.stub.returnPublicAuthorizationCode(input);
    await here.stub.returnPublicAuthorizationCode(reply(code));
    model.replies(...done("已完成"));
    await runDurableObjectAlarm(here.stub);
    await here.settle();
    expect((await person.stored()).grant.account).toBe(person.account);
    expect(world.writes).toHaveLength(1);
    expect(here.heard().filter((t) => t === words.success)).toHaveLength(1);
    expect((await rowsOf(here.stub, "SELECT status FROM continuations"))[0].status).toBe("done");
    expect((await endpoint(url)).status).toBe(410);
  });

  it("preserves private delivery when available and leaves the fallback off by default", async () => {
    world.privateCardsRefused = false;
    const first = await ask();
    expect(first.person.onlyIn(room), JSON.stringify(world.sent)).toHaveLength(1);
    expect(first.here.cards()).toHaveLength(0);
    Object.assign(env, { PUBLIC_AUTH_CARD: "off" });
    world.privateCardsRefused = true;
    const next = await ask();
    expect(await rowsOf(next.here.stub, "SELECT * FROM public_auth_cards")).toHaveLength(0);
    const failed = await rowsOf(next.here.stub, "SELECT status,public_refusal FROM outbox WHERE status='dead' AND idem GLOB 'invite:*'");
    expect(failed).toEqual(Array(2).fill({ status: "dead", public_refusal: null }));
  });

  it.each(["aside", "direct"] as const)("emits zero public cards when the %s delivery is uncertain", async (hop) => {
    world.uncertainCardHop = hop;
    const { here } = await ask();
    for (let round = 0; round < 5; round++) {
      await rowsOf(here.stub, "UPDATE outbox SET next_at=0 WHERE status='pending'");
      await rest(here.stub);
    }
    const privateRows = await rowsOf(here.stub, "SELECT status,uncertain FROM outbox WHERE idem GLOB 'invite:*'");
    expect(privateRows.some((row) => row.uncertain === 1)).toBe(true);
    expect(await rowsOf(here.stub, "SELECT * FROM public_auth_cards")).toEqual([]);
    expect(here.cards()).toHaveLength(0);
  });

  it("reports a refused public delivery once and closes the entry without a receipt", async () => {
    world.cardsRefused = true;
    const { here } = await ask();
    expect(await rowsOf(here.stub, "SELECT receipt FROM public_auth_cards")).toEqual([{ receipt: null }]);
    expect(await rowsOf(here.stub, "SELECT status FROM continuations")).toEqual([{ status: "failed" }]);
    expect(here.heard()).toContain(words.refused);
  });

  it("binds the chat reply to the verified sender, group, thread and parent; charges five distinct wrong messages across visits", async () => {
    const { url, reply, here, person, card } = await fallback("topic");
    const grant = await person.grant();
    const page = await browser(url, person.account);
    const code = await page.issue();
    const post = (changes: object) => here.stub.returnPublicAuthorizationCode({ ...reply(code), ...changes });
    const attempts = async () => (await rowsOf(here.stub, "SELECT errors FROM public_auth_cards WHERE entry=?", card.entry))[0].errors;
    for (const field of ["person", "app", "tenant", "org"]) expect(await post({ [field]: "another" })).toBe(true);
    for (const field of ["chat", "parent", "session"]) expect(await post({ [field]: "another" })).toBe(false);
    expect(await attempts()).toBe(0);
    expect(await rowsOf(here.stub, "SELECT text FROM outbox WHERE text=?", words.other)).toHaveLength(4);
    await rest(here.stub);
    const delivered = world.sent.filter((m) => m.content?.text?.includes("这个验证码只能由"));
    expect(delivered.map((m) => m.content.text)).toEqual(Array(4).fill(`这个验证码只能由 <at user_id="${person.openId}"></at> 发出。`));
    const wrong = code === "123456" ? "123457" : "123456";
    const event = reply(wrong);
    await Promise.all([here.stub.returnPublicAuthorizationCode(event), here.stub.returnPublicAuthorizationCode(event)]);
    expect(await attempts()).toBe(1);
    const second = await browser(url, person.account);
    expect(await attempts()).toBe(1);
    for (let i = 0; i < 4; i++) await here.stub.returnPublicAuthorizationCode(reply(wrong));
    expect(await attempts()).toBe(5);
    expect((await endpoint(url)).status).toBe(410);
    expect((await second.decide("agree")).status).toBe(400);
    expect((await person.stored()).grant).toBeUndefined();
    expect(await grant.publicGeneration(1)).toBe(false);
    expect(await rowsOf(here.stub, "SELECT text FROM outbox WHERE text=?", words.exhausted)).toHaveLength(1);
  });

  it("keeps parallel OAuth attempts independent and accepts only the newest consent on its own card", async () => {
    const { url, person, here, reply, card } = await fallback("topic");
    const a = await browser(url, someone().account);
    const b = await browser(url, person.account);
    expect(a.state).not.toBe(b.state);
    expect(a.authorize.searchParams.get("code_challenge")).not.toBe(b.authorize.searchParams.get("code_challenge"));
    expect((await a.decide("decline")).status).toBe(200);
    const old = await b.issue();
    const later = await browser(url, person.account);
    const fresh = await later.issue();
    expect(fresh).not.toBe(old);
    const second = await ask(person, "topic", "记录第二个问题");
    const [other] = await rowsOf(here.stub, "SELECT * FROM public_auth_cards WHERE entry!=?", card.entry);
    const otherPage = await browser(linkOn(second.here.cards().at(-1)), person.account);
    const otherCode = await otherPage.issue();
    expect(new Set([old, fresh, otherCode]).size).toBe(3);
    await here.stub.returnPublicAuthorizationCode(reply(old));
    await here.stub.returnPublicAuthorizationCode(reply(otherCode));
    await here.stub.returnPublicAuthorizationCode(reply(fresh, crypto.randomUUID(), { parent: other.receipt }));
    expect((await person.stored()).grant).toBeUndefined();
    expect(await rowsOf(here.stub, "SELECT status FROM continuations")).toEqual([{ status: "waiting" }, { status: "waiting" }]);
    await here.stub.returnPublicAuthorizationCode(reply(fresh));
    expect((await claimOf({ here, card } as Example))[0]).toBe(card.entry);
  });

  it("handles a signed card reply before model ingestion and rejects a wrongly signed delivery", async () => {
    const example = await fallback();
    const { url, person, here, card } = example;
    const page = await browser(url, person.account);
    const code = await page.issue();
    const message = await signedCode(person.openId, code, card.receipt);
    const wrong = await message.send(false);
    expect(wrong.ok).toBe(false);
    expect((await rowsOf(here.stub, "SELECT claim FROM public_auth_cards"))[0].claim).toBeNull();
    const result = await message.send();
    expect(result.ok).toBe(true);
    await claimOf(example);
    expect(await rowsOf(here.stub, "SELECT id FROM inbox WHERE source_id=? OR text LIKE ?", "om_return", "%" + code + "%")).toEqual([]);
  });

  it.each(["cancel", "timeout", "expired attempt", "revoked"])("cannot install after %s wins before the claim", async (why) => {
    const example = await fallback();
    const { url, person, here, reply, card } = example;
    const page = await browser(url, person.account);
    const code = await page.issue();
    if (why === "cancel") await cancelRequest(example);
    if (why === "timeout") await rowsOf(here.stub, "UPDATE continuations SET until=1");
    if (why === "revoked") await (await person.grant()).drop();
    if (why === "expired attempt")
      await runInDurableObject(await person.grant(), async (_i, state) => {
        const stored = await state.storage.get<any>("grant");
        stored.pending.find((p: any) => p.public).expires_at = 1;
        await state.storage.put("grant", stored);
      });
    await here.stub.returnPublicAuthorizationCode(reply(code));
    expect((await person.stored()).grant).toBeUndefined();
    expect((await rowsOf(here.stub, "SELECT claim FROM public_auth_cards WHERE entry=?", card.entry))[0].claim).toBeNull();
    expect(world.writes).toHaveLength(0);
  });

  it.each(["resume", "cancel", "revoke before install", "revoke after install"])(
    "recovers the same claim across object restarts and lost acknowledgements (%s)",
    async (mode) => {
      const example = await fallback();
      const { here, person, reply, url, card } = example;
      const page = await browser(url, person.account);
      const code = await page.issue();
      await here.stub.returnPublicAuthorizationCode(reply(code));
      const claim = await claimOf(example);
      const grant = await person.grant();
      if (mode === "cancel") await cancelRequest(example);
      if (mode === "revoke before install") await grant.drop();
      // Simulate the installation committing while its RPC result is lost to the Brain.
      const first = await grant.installPublic(...claim);
      const mark = (await person.stored()).grant?.mark;
      if (mode === "revoke after install") await grant.drop();
      const repeated = await runInDurableObject(grant, (_i, state) => new GithubGrant(state, env as Env).installPublic(...claim));
      expect(first).toBe(mode === "revoke before install" ? "revoked" : "installed");
      expect(repeated).toBe(mode === "revoke after install" ? "installed_then_revoked" : first);
      if (mode === "resume") model.replies(...done("已完成"));
      await rowsOf(here.stub, "UPDATE continuations SET until=1");
      await runInDurableObject(here.stub, (_i, state) => new BrainAgent(state, env as Env).alarm());
      await rest(here.stub);
      const [request] = await rowsOf(here.stub, "SELECT status,why FROM continuations WHERE id=?", card.request);
      expect(request.status).toBe(mode === "resume" ? "done" : mode === "cancel" ? "cancelled" : "void");
      const expected = mode === "resume" ? words.success : mode === "cancel" ? words.cancelled : words.revoked;
      expect(await rowsOf(here.stub, "SELECT id FROM outbox WHERE text=?", expected)).toHaveLength(1);
      expect(world.writes).toHaveLength(mode === "resume" ? 1 : 0);
      if (mode.startsWith("revoke")) expect((await person.stored()).grant).toBeUndefined();
      else expect((await person.stored()).grant.mark).toBe(mark);
    },
  );

  it.each(["same code", "fresh consent"])("recovers when Brain restarts after a match but before its claim (%s)", async (recovery) => {
    const example = await fallback();
    const { here, person, url, reply, card } = example;
    const original = await (await browser(url, person.account)).issue();
    const lost = reply(original);
    // Lose exactly the Brain transaction following the real credential owner's match.
    await expect(runInDurableObject(here.stub, (_instance, state) => {
      const store = new BrainStore(state);
      const requests = new Requests(store, { env } as RequestsHost);
      vi.spyOn(store, "transaction").mockImplementationOnce(() => { throw new Error("interrupted before commit"); });
      return requests.publicAuth.receive(lost, () => { throw new Error("unexpected request closure"); });
    })).rejects.toThrow("interrupted before commit");
    expect(await rowsOf(here.stub, "SELECT claim,errors FROM public_auth_cards")).toEqual([{ claim: null, errors: 0 }]);
    const code = recovery === "same code" ? original : await (await browser(url, person.account)).issue();
    const retry = reply(code);
    await runInDurableObject(here.stub, (_instance, state) => new BrainAgent(state, env as Env).returnPublicAuthorizationCode(retry));
    expect((await claimOf(example))[0]).toBe(card.entry);
    model.replies(...done("完成"));
    await rest(here.stub);
    expect(world.writes).toHaveLength(1);
  });

  it.each(["ordinary", "expired", "cancelled", "disabled"])("routes six digits into the conversation when the card cannot handle a new message (%s)", async (kind) => {
    const sample = await fallback();
    const { here, person, card } = sample;
    if (kind === "expired") await rowsOf(here.stub, "UPDATE continuations SET until=0");
    if (kind === "cancelled") await cancelRequest(sample);
    if (kind === "disabled") Object.assign(env, { PUBLIC_AUTH_CARD: "off" });
    const sender = kind === "expired" || kind === "cancelled" ? someone().openId : person.openId;
    const signed = await signedCode(sender, "080123", kind === "ordinary" ? undefined : card.receipt, "om_ordinary");
    model.replies([say("")]);
    expect((await signed.send()).ok).toBe(true);
    await rest(here.stub);
    expect(await rowsOf(here.stub, "SELECT text FROM inbox WHERE source_id='om_ordinary'")).toEqual([{ text: expect.stringContaining("080123") }]);
    expect(modelCalls.some((m) => JSON.stringify(m.input).includes("080123"))).toBe(true);
    expect(await rowsOf(here.stub, "SELECT id FROM outbox WHERE idem GLOB 'public-auth-notice:*:om_ordinary'")).toEqual([]);
  });

  it("does not claim an earlier match that returns after the next consent was selected", async () => {
    const sample = await fallback();
    const { url, here, person, card, reply } = sample;
    const first = await (await browser(url, person.account)).issue();
    const owner = await person.grant();
    const earlierMatch = await owner.matchPublic(card.entry, 1, first);
    expect(earlierMatch).toMatchObject({ nonce: expect.any(String) });
    const fresh = await (await browser(url, person.account)).issue();
    const delayed = reply(first);
    // Deliver the old RPC result after a real browser has already selected its successor.
    await runInDurableObject(here.stub, (_instance, state) => {
      const brain = new PublicAuthorization(new BrainStore(state), { env, enqueueMessage: () => ({ ok: true }) } as RequestsHost, {
        ...githubPublicAuthorization,
        credential: () => ({ matchPublic: async () => earlierMatch, installPublic: vi.fn(), publicGeneration: vi.fn(), closePublic: vi.fn() }),
      });
      return brain.receive(delayed, () => { throw new Error("unexpected closure"); });
    });
    expect(await rowsOf(here.stub, "SELECT claim,errors FROM public_auth_cards")).toEqual([{ claim: null, errors: 1 }]);
    await here.stub.returnPublicAuthorizationCode(reply(fresh));
    expect((await claimOf(sample))[0]).toBe(card.entry);
  });

  it("retires the selected attempt on an ambiguous digest and allows a new consent", async () => {
    const sample = await fallback();
    const { url, here, person, card, reply } = sample;
    const old = await (await browser(url, person.account)).issue();
    await runInDurableObject(await person.grant(), async (_i, state) => {
      const stored = await state.storage.get<any>("grant");
      const active = stored.pending.find((p: any) => p.public?.active);
      stored.pending.push({ ...active, nonce: "duplicate-test-record", public: { ...active.public, active: false } });
      await state.storage.put("grant", stored);
    });
    await here.stub.returnPublicAuthorizationCode(reply(old));
    expect(await rowsOf(here.stub, "SELECT claim,attempt,errors FROM public_auth_cards")).toEqual([{ claim: null, attempt: null, errors: 1 }]);
    const fresh = await (await browser(url, person.account)).issue();
    expect(fresh).not.toBe(old);
    await here.stub.returnPublicAuthorizationCode(reply(fresh));
    expect((await claimOf(sample))[0]).toBe(card.entry);
  });

  it("preserves a browser at GitHub across previews of the same card and another card", async () => {
    const { url, person, card, reply, here } = await fallback();
    const first = await visit(url);
    const next = await ask(person, "second-topic", "另一张授权卡");
    const second = await visit(linkOn(next.here.cards().at(-1)));
    const before = await person.stored();
    // Model a full batch of previews directly in the fixture's grant owner, without network traffic.
    const owner = await person.grant();
    const entries = await rowsOf(here.stub, "SELECT p.entry,c.interaction,c.until FROM public_auth_cards p JOIN continuations c ON c.id=p.request");
    await runInDurableObject(owner, async (instance) => {
      for (const row of entries) {
        const [, name, parent] = row.interaction.split(".");
        for (let i = 0; i < 96; i++) {
          expect(await instance.publicVisit(name, parent, row.entry, before.who, "测试成员", "测试群", row.until)).toBeTruthy();
        }
      }
    });
    expect((await person.stored()).pending).toEqual(before.pending);
    const older = await returnedBrowser(first, person.account);
    const other = await returnedBrowser(second, person.account);
    expect((await other.decide("decline")).status).toBe(200);
    await here.stub.returnPublicAuthorizationCode(reply(await older.issue()));
    expect((await rowsOf(here.stub, "SELECT claim FROM public_auth_cards WHERE entry=?",card.entry))[0].claim).toBeTruthy();
  });

  it("retries Feishu names immediately after a failure and caches a verified result", async () => {
    const { url } = await fallback();
    world.membersDown = true;
    expect((await endpoint(url)).status).toBe(410);
    world.membersDown = false;
    expect((await endpoint(url)).status).toBe(302);
    world.membersDown = true;
    expect((await endpoint(url)).status).toBe(302);
  });

  it("keeps a rejected or repeated OAuth return out of the waiting slots", async () => {
    const { url, person } = await fallback();
    const first = await visit(url);
    const second = await visit(url);
    const state = first.searchParams.get("state")!.split(".");
    const foreign = second.searchParams.get("state")!.split(".");
    const back = new URL(first.searchParams.get("redirect_uri")!);
    back.searchParams.set("error","access_denied");
    back.searchParams.set("state", [...state.slice(0,3),foreign[3]].join("."));
    expect((await endpoint(back)).status).toBe(400);
    back.searchParams.set("state",state.join("."));
    expect((await endpoint(back)).status).toBe(200);
    expect((await endpoint(back)).status).toBe(400);
    expect((await person.stored()).pending.filter((p: any) => p.public)).toHaveLength(0);
    expect(await (await returnedBrowser(second,person.account)).issue()).toMatch(/^\d{6}$/);
  });

  it("records only an explicit cancellation or a verified GitHub return for a sealed ticket", async () => {
    const { url, person } = await fallback();
    const visitUrl = await visit(url);
    const back = new URL(visitUrl.searchParams.get("redirect_uri")!);
    back.searchParams.set("state", visitUrl.searchParams.get("state")!);
    expect((await endpoint(back)).status).toBe(400);
    back.searchParams.set("error", "unknown");
    expect((await endpoint(back)).status).toBe(400);
    back.searchParams.set("error", "access_denied");
    back.searchParams.set("code", "unknown-code");
    expect((await endpoint(back)).status).toBe(400);
    back.searchParams.delete("error");
    expect((await endpoint(back)).status).toBe(400);
    await runInDurableObject(await person.grant(), async (_instance, state) => {
      expect(state.storage.sql.exec("SELECT count(*) AS n FROM public_oauth_returns").one().n).toBe(0);
    });
    const confirmed = await returnedBrowser(visitUrl, person.account);
    expect((await endpoint(back)).status).toBe(400);
    expect(await confirmed.issue()).toMatch(/^\d{6}$/);
  });

  it("accepts one of two simultaneous verified returns and keeps its confirmation usable", async () => {
    const { url, person } = await fallback();
    const authorize = await visit(url);
    const responses = await Promise.all([consent(authorize, person.account, false), consent(authorize, person.account, false)]);
    expect(responses.map((response) => response.status).sort()).toEqual([200, 400]);
    const shown = await responses.find((response) => response.status === 200)!.text();
    const state = /name="state" value="([^"]+)"/.exec(shown)![1];
    const confirm = /name="confirm" value="([^"]+)"/.exec(shown)![1];
    const accepted = await endpoint(new URL("confirm", authorize.searchParams.get("redirect_uri")!), {
      method: "POST", body: new URLSearchParams({ state, confirm, decision: "agree" }),
    });
    expect(accepted.status).toBe(200);
    expect(await accepted.text()).toMatch(/<strong>[0-9]{6}<\/strong>/);
  });

  it("bounds anonymous cancellation receipts without displacing a verified return", async () => {
    const { url, person } = await fallback();
    const first = await visit(url);
    const cancel = async (authorize: URL) => {
      const back = new URL(authorize.searchParams.get("redirect_uri")!);
      back.searchParams.set("state", authorize.searchParams.get("state")!);
      back.searchParams.set("error", "access_denied");
      return endpoint(back);
    };
    expect((await cancel(first)).status).toBe(200);
    const grant = await person.grant();
    await runInDurableObject(grant, async (_instance, state) => {
      const until = Date.now() + 60_000;
      for (let i = 1; i < 128; i++) state.storage.sql.exec("INSERT INTO public_oauth_returns VALUES(?,?)", "cancel:fixture-" + i, until);
    });
    expect((await cancel(await visit(url))).status).toBe(400);
    expect((await consent(first, person.account, false)).status).toBe(400);
    expect(await (await browser(url, person.account)).issue()).toMatch(/^\d{6}$/);
    await runInDurableObject(grant, async (_instance, state) => {
      expect(state.storage.sql.exec("SELECT count(*) AS n FROM public_oauth_returns WHERE nonce GLOB 'cancel:*'").one().n).toBe(128);
    });
  });

  it("lets the asker sign in after another GitHub account returns repeatedly on the same card", async () => {
    const { url, person, here, reply } = await fallback();
    const member = someone().account;
    const first = await browser(url, member);
    for (let i = 0; i < 6; i++) await browser(url, member);
    const latest = await browser(url, member);
    const waiting = (await person.stored()).pending.filter((p: any) => p.public && p.held);
    expect(waiting.map((p: any) => p.held.account)).toEqual([member]);
    expect((await first.decide("agree")).status).toBe(400);
    const asker = await browser(url, person.account);
    expect((await latest.decide("decline")).status).toBe(200);
    await here.stub.returnPublicAuthorizationCode(reply(await asker.issue()));
    expect((await rowsOf(here.stub, "SELECT claim FROM public_auth_cards"))[0].claim).toBeTruthy();
  });

  it("expires a five-minute consent even while its card and OAuth invitation are live", async () => {
    const { url, person } = await fallback();
    const first = await browser(url, person.account);
    for (let i = 1; i < 8; i++) await browser(url, someone().account);
    const grant = await person.grant();
    await runInDurableObject(grant, async (_instance, state) => {
      const stored = await state.storage.get<any>("grant");
      const pending = stored.pending.find((p: any) => p.public && p.held?.account === person.account);
      expect(pending.expires_at).toBeGreaterThan(Date.now());
      pending.held.until = Date.now() - 1;
      await state.storage.put("grant", stored);
    });
    expect((await first.decide("agree")).status).toBe(400);
    const next = await browser(url, someone().account);
    expect(await next.issue()).toMatch(/^\d{6}$/);
    expect((await person.stored()).pending.some((p: any) => p.public && p.held?.account === person.account)).toBe(false);
  });

  it("keeps an issued code usable after its web confirmation expires and the account signs in again", async () => {
    const { url, person, here, reply } = await fallback();
    const code = await (await browser(url, person.account)).issue();
    await runInDurableObject(await person.grant(), async (_instance, state) => {
      const stored = await state.storage.get<any>("grant");
      stored.pending.find((p: any) => p.public?.digest).held.until = Date.now() - 1;
      await state.storage.put("grant", stored);
    });
    await browser(url, person.account);
    await here.stub.returnPublicAuthorizationCode(reply(code));
    expect((await rowsOf(here.stub, "SELECT claim FROM public_auth_cards"))[0].claim).toBeTruthy();
  });

  it("bounds confirmed browsers per card and preserves existing browsers on both cards", async () => {
    const { url, person } = await fallback();
    const next = await ask(person, "separate-card", "另一个授权请求");
    const second = await visit(linkOn(next.here.cards().at(-1)));
    const held = await browser(url, person.account);
    const rest = [];
    for (let i = 1; i < 8; i++) rest.push(await browser(url, someone().account));
    const ninth = someone().account;
    const full = await consent(await visit(url), ninth, false);
    expect(full.status).toBe(429);
    expect(await full.text()).toContain("稍后");
    const replacement = await browser(url, person.account);
    expect((await held.decide("agree")).status).toBe(400);
    const other = await returnedBrowser(second, person.account);
    expect((await rest[0].decide("decline")).status).toBe(200);
    expect((await consent(await visit(url), ninth, false)).status).toBe(200);
    expect(await replacement.issue()).toMatch(/^\d{6}$/);
    expect(await other.issue()).toMatch(/^\d{6}$/);
  });

  it("preserves the waiting browsers when all of an asker's slots are occupied", async () => {
    const { url, person } = await fallback();
    const held = await browser(url, person.account);
    const second = await ask(person, "second-card", "另一个授权请求");
    const other = linkOn(second.here.cards().at(-1));
    await runInDurableObject(await person.grant(), async (_instance, state) => {
      const stored = await state.storage.get<any>("grant");
      const live = stored.pending.find((p: any) => p.public && p.held);
      for (let i = 1; i < 96; i++) {
        stored.pending.push({ ...live, nonce: "fixture-" + i, public: { ...live.public, entry: "card-" + i } });
      }
      await state.storage.put("grant", stored);
    });
    const pending = (await person.stored()).pending;
    expect((await consent(await visit(other), person.account, false)).status).toBe(429);
    expect((await person.stored()).pending).toEqual(pending);
    expect((await held.decide("decline")).status).toBe(200);
    expect(await (await browser(other, person.account)).issue()).toMatch(/^\d{6}$/);
  });

  it("finishes a still-live public redirect issued by the preceding version", async () => {
    const { url, here, card, person, reply } = await fallback();
    const redirect = await visit(url), nonce = random(32), verifier = random(48);
    await runInDurableObject(await person.grant(), async (_i, state) => {
      const stored = await state.storage.get<any>("grant");
      const source = stored.pending.find((p: any) => !p.public);
      stored.pending.push({ nonce, verifier, redirect: source.redirect, expires_at: Date.now() + 60000,
        public: { entry: card.entry, brain: source.brain, personName: "测试成员", chatName: "测试群" } });
      await state.storage.put("grant",stored);
    });
    redirect.searchParams.set("state", "public." + card.owner + "." + nonce);
    redirect.searchParams.set("code_challenge",await challengeOf(verifier));
    const earlier = await browser(url, person.account);
    const previous = await returnedBrowser(redirect,person.account);
    expect((await earlier.decide("agree")).status).toBe(400);
    expect((await consent(redirect,person.account,false)).status).toBe(400);
    await here.stub.returnPublicAuthorizationCode(reply(await previous.issue()));
    expect((await rowsOf(here.stub, "SELECT claim FROM public_auth_cards"))[0].claim).toBeTruthy();
  });

  it("rejects a pre-revocation ticket without reserving a hold", async () => {
    const { url, person } = await fallback();
    const first = await visit(url);
    await (await person.grant()).drop();
    expect((await consent(first,person.account,false)).status).toBe(400);
    expect((await person.stored()).pending).toHaveLength(0);
  });

  it("reserves a revoked code until its deadline even when consent draws the same starting number", async () => {
    const first = await fallback();
    const rng = crypto.getRandomValues.bind(crypto);
    const draw = vi.spyOn(crypto, "getRandomValues").mockImplementation((array) => {
      if (array instanceof Uint32Array && array.length === 1) { array[0] = 42; return array; }
      return rng(array);
    });
    try {
      const old = await (await browser(first.url, first.person.account)).issue();
      expect(old).toBe("000042");
      await (await first.person.grant()).drop();
      const next = await ask(first.person, "new-topic", "另一个请求");
      const code = await (await browser(linkOn(next.here.cards().at(-1)), first.person.account)).issue();
      expect(code).toBe("000043");
    } finally { draw.mockRestore(); }
  });

  it("keeps a public attempt inside the request deadline even if the private invitation expires first", async () => {
    const { url, person, here } = await fallback();
    await runInDurableObject(await person.grant(), async (_i, state) => {
      const stored = await state.storage.get<any>("grant");
      stored.pending.find((p: any) => !p.public).expires_at = Date.now() - 1;
      await state.storage.put("grant", stored);
    });
    const until = Date.now() + 45_000;
    await rowsOf(here.stub, "UPDATE continuations SET until=?", until);
    const page = await browser(url, person.account);
    expect(await page.issue()).toMatch(/^\d{6}$/);
    expect((await person.stored()).pending.find((p: any) => p.public).expires_at).toBe(until);
  });

  it("keeps a definitive ownership conflict across a lost return, even if the other person later revokes", async () => {
    const other = someone();
    await authorised(other);
    const example = await fallback();
    const { url, person, here, reply } = example;
    const page = await browser(url, other.account);
    await here.stub.returnPublicAuthorizationCode(reply(await page.issue()));
    const claim = await claimOf(example);
    const mine = await person.grant();
    expect(await mine.installPublic(...claim)).toBe("another");
    await (await other.grant()).drop();
    expect(await mine.installPublic(...claim)).toBe("another");
    expect((await person.stored()).grant).toBeUndefined();
  });

  it("leaves cancellation to the ordinary conversation once the request has resumed", async () => {
    const example = await fallback();
    const { here, url, reply, person, card } = example;
    await here.stub.returnPublicAuthorizationCode(reply(await (await browser(url, person.account)).issue()));
    const original = Requests.prototype.resume;
    let cancelled = false;
    const hook = vi.spyOn(Requests.prototype, "resume").mockImplementation(async function (this: Requests, event) {
      const run = await original.call(this, event);
      if (run && !cancelled) {
        this.cancel(this.record(card.request)!, "cancel-after-resume");
        cancelled = true;
      }
      return run;
    });
    model.replies([say("")]);
    try { await rest(here.stub); } finally { hook.mockRestore(); }
    expect(cancelled).toBe(true);
    expect(await rowsOf(here.stub, "SELECT status FROM continuations WHERE id=?", card.request)).toEqual([{ status: "cancelled" }]);
    expect(await rowsOf(here.stub, "SELECT id FROM outbox WHERE text=?", words.cancelled)).toEqual([]);
  });

  it("stops subsequent GitHub calls when authorization is revoked after the owned request resumed", async () => {
    const example = await fallback();
    const { here, person, reply, url } = example;
    const page = await browser(url, person.account);
    await here.stub.returnPublicAuthorizationCode(reply(await page.issue()));
    let revoked = false;
    const resume = Requests.prototype.resume;
    const hook = vi.spyOn(Requests.prototype, "resume").mockImplementation(async function (this: Requests, event) {
      const run = await resume.call(this, event);
      if (run && !revoked) {
        await (await person.grant()).drop();
        revoked = true;
        await this.conditionReported("feishu", this.record(example.card.request)!.subject, "dropped:2");
      }
      return run;
    });
    model.replies(...done("已停止"));
    try {
      await runDurableObjectAlarm(here.stub);
      await rest(here.stub);
    } finally {
      hook.mockRestore();
    }
    expect(revoked).toBe(true);
    expect(world.writes).toHaveLength(0);
    expect(await rowsOf(here.stub, "SELECT id FROM outbox WHERE text=?", words.stopped("GitHub"))).toHaveLength(1);
  });

  it("abandoning one OAuth callback leaves the other browser and the original request open", async () => {
    const { url, here, person } = await fallback();
    const lost = await visit(url);
    const other = await browser(url, person.account);
    const denied = new URL(lost.searchParams.get("redirect_uri")!);
    denied.searchParams.set("state", lost.searchParams.get("state")!);
    denied.searchParams.set("error", "access_denied");
    expect(await (await endpoint(denied)).text()).toContain("没有授权");
    expect((await endpoint(denied)).status).toBe(400);
    expect(await other.issue()).toMatch(/^[0-9]{6}$/);
    expect((await rowsOf(here.stub, "SELECT status FROM continuations"))[0].status).toBe("waiting");
    expect((await person.stored()).grant).toBeUndefined();
  });

  it("does not offer this entry for another provider or an operation approval", async () => {
    const { here } = await fallback();
    const [request] = await rowsOf(here.stub, "SELECT * FROM continuations");
    expect(githubPublicAuthorization.accepts(request)).toBe(true);
    expect(githubPublicAuthorization.accepts({ ...request, condition: "another-provider|auth|new" })).toBe(false);
    expect(githubPublicAuthorization.accepts({ ...request, events: JSON.stringify({ githubOperation: {} }) })).toBe(false);
  });

  it("opens the public authorization card for a personal repository read", async () => {
    const person = someone(),
      here = person.at(room);
    model.replies([call("github_read", { repo: PRIVATE, what: "issue", number: 7 })], [say("")]);
    await here.says(`帮我读一下 ${PRIVATE} 的 7 号 issue`);
    expect(await rowsOf(here.stub, "SELECT receipt FROM public_auth_cards")).toEqual([{ receipt: expect.stringMatching(/^feishu:message:/) }]);
    expect((await visit(linkOn(here.cards()[0]))).searchParams.has("code_challenge")).toBe(true);
  });

  describe("personal GitHub lending", () => {
    const { keptOnAuthorisation } = useAuthorizationWait(() => room);
    it("offers the same entry for a worker waiting for the asker's GitHub access", async () => {
      const { hers, request } = await keptOnAuthorisation(someone());
      expect(await rowsOf(hers.stub, "SELECT request,receipt FROM public_auth_cards")).toEqual([
        { request, receipt: expect.stringMatching(/^feishu:message:/) },
      ]);
      expect((await visit(linkOn(hers.cards()[0]))).searchParams.has("code_challenge")).toBe(true);
    });
  });

  it("requires the bot mention and an exact six-digit reply", () => {
    const mentions = [{ key: "@_bot", id: { open_id: "bot" } }];
    expect(publicReturnCode("@_bot 000123", "bot", mentions)).toBe("000123");
    for (const text of ["@_bot 12345", "@_bot １２３４５６", "@_bot code 123456", "123456", "@_bot 123 456"])
      expect(publicReturnCode(text, "bot", mentions)).toBeUndefined();
    expect(publicReturnCode("@_bot 000123", "other", mentions)).toBeUndefined();
  });

  it("reserves every unexpired code including replaced codes when the random draw repeats; refuses ambiguous matches", async () => {
    const now = Date.now();
    const item = (entry: string, nonce: string, digest: string, active: boolean) => ({
      nonce,
      expires_at: now + 60_000,
      public: { entry, brain: "room", personName: "P", chatName: "C", digest, active },
    });
    const pending = [item("A", "a", "000042", false), item("B", "b", "000043", true)];
    expect(await unusedPublicCode(pending, async (s) => s, 42)).toEqual({ code: "000044", hash: "000044" });
    pending.push(item("A", "c", "000043", true));
    expect(matchPublicCode(pending, "A", "000043", now)).toBe("ambiguous");
    expect(pending[2].public.active).toBe(true);
    expect(pending[1].public.active).toBe(true);
  });
});
