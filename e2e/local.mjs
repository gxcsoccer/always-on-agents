// Runs the whole Worker on this machine (Durable Objects, storage and the sandbox container) and
// checks, through the console connector, what a person would see. The model is the real one.
// See docs/local-runtime-e2e.zh-CN.md.
//
// Usage: node e2e/local.mjs [scenario ...]        (no names: every scenario whose services are there)
// Needs: Docker (DOCKER_HOST), and OPENAI_API_KEY and ADMIN_KEY in .dev.vars.
// E2E_BASE=http://127.0.0.1:8798 uses a local Worker already running instead of starting one.
import { spawn } from "node:child_process";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { ORG, standins } from "./standins.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
/** The local secrets, read only when something is to be run. */
let vars;
function secrets() {
  vars = Object.fromEntries(
    readFileSync(join(root, ".dev.vars"), "utf8")
      .split("\n")
      .map((line) => /^\s*([A-Z_]+)\s*=\s*"?(.*?)"?\s*$/.exec(line))
      .filter(Boolean)
      .map((m) => [m[1], m[2]]),
  );
  if (!vars.ADMIN_KEY || !vars.OPENAI_API_KEY) {
    console.error("set OPENAI_API_KEY and ADMIN_KEY in .dev.vars");
    process.exit(2);
  }
}
/** Only to this machine, and never on to wherever a redirect points: the admin key goes with these requests. */
const local = (url, init = {}) => fetch(url, { ...init, redirect: "manual" }).then((r) => {
  if (r.status >= 300 && r.status < 400) throw new Error(`redirected: ${url}`);
  return r;
});

/** A mark no earlier run could have written: what each check looks for. */
const mark = () => `e2e-${Math.random().toString(36).slice(2, 10)}`;
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

async function freePort() {
  return new Promise((done) => {
    const server = createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => done(port));
    });
  });
}

/** Everything this run started, to be stopped once, whatever way the run ends. */
const started = [];
function stopAll() {
  for (const stop of started.splice(0)) stop();
}
process.on("exit", stopAll);
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => (stopAll(), process.exit(130)));

/**
 * Starts the Worker with its own, empty state; stopped when this process ends. `stood` (the stand-ins
 * for Feishu and GitHub): the same Worker through e2e/entry.ts, which sends those services' calls to
 * them, with what the person-facing GitHub parts need set for this run, and no sandbox container.
 */
async function start(stood, tries = 3) {
  if (process.env.E2E_BASE && !stood) {
    const given = new URL(process.env.E2E_BASE);
    if (!["127.0.0.1", "localhost", "[::1]"].includes(given.hostname)) throw new Error("E2E_BASE has to be this machine (127.0.0.1, localhost or [::1])");
    return { base: given.origin, stop: () => undefined };
  }
  const port = await freePort();
  const state = mkdtempSync(join(tmpdir(), "aoa-e2e-"));
  const through = stood
    ? ["e2e/entry.ts", "--enable-containers=false", ...Object.entries({ ...stood.vars, E2E_STANDINS: stood.origin, PUBLIC_ORIGIN: PUBLIC, GRANTS_KEY: randomBytes(24).toString("hex") }).flatMap(([key, value]) => ["--var", `${key}:${value}`])]
    : [];
  // (A port of its own for the inspector too: two runs at once otherwise both take the default one.)
  const child = spawn("pnpm", ["exec", "wrangler", "dev", ...through, "--local", "--ip", "127.0.0.1", "--port", String(port), "--inspector-port", String(await freePort()), "--persist-to", state], { cwd: root, stdio: ["ignore", "pipe", "pipe"], detached: true });
  let log = "";
  child.stdout.on("data", (chunk) => (log += chunk));
  child.stderr.on("data", (chunk) => (log += chunk));
  // (Stopped, and its state taken away, when this process ends however it ends: see `stopAll`.)
  const stop = () => {
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {}
    rmSync(state, { recursive: true, force: true });
  };
  started.push(stop);
  const base = `http://127.0.0.1:${port}`;
  // (The sandbox image is built on the first start, which takes a while.)
  for (let waited = 0; waited < 600_000; waited += 1_000) {
    if (child.exitCode !== null) {
      // Another run on this machine took a socket it needed as it started (seen with two harnesses at once): tried
      // again on other ports, a few times, and said so; anything else stops here.
      if (/Address already in use/.test(log) && tries > 1) {
        console.error(`(the Worker could not start: a port was taken; trying again on others)`);
        return start(stood, tries - 1);
      }
      throw new Error(`the Worker stopped while starting:\n${log.slice(-2000)}`);
    }
    const ok = await local(`${base}/healthz`).then((r) => r.ok, () => false);
    if (ok) return { base, stop, state };
    await sleep(1_000);
  }
  stop();
  throw new Error(`the Worker did not start:\n${log.slice(-2000)}`);
}

/** A person talking to the agent through the console connector, in a tenant made for this run. */
async function person(base) {
  const admin = { authorization: `Bearer ${vars.ADMIN_KEY}`, "content-type": "application/json" };
  const tenant = mark();
  const made = await local(`${base}/v1/admin/tenants`, { method: "POST", headers: admin, body: JSON.stringify({ id: tenant, name: tenant }) }).then((r) => r.json());
  if (!made.api_key) throw new Error(`no tenant: ${JSON.stringify(made)}`);
  const headers = { authorization: `Bearer ${made.api_key}`, "content-type": "application/json" };
  const user = "e2e";
  let after = 0;
  /** Every reply so far, in order, with when it was seen: nothing read is lost to a later look. */
  const heard = [];
  return {
    tenant,
    heard,
    async says(text) {
      const r = await local(`${base}/v1/console/users/${user}/messages`, { method: "POST", headers, body: JSON.stringify({ text }) });
      if (!r.ok) throw new Error(`not accepted: ${r.status}`);
      return Date.now();
    },
    /** Waits until a reply from position `from` on satisfies `until`, or the time runs out: that reply, or undefined. */
    async hears(until, { from = 0, within = 60_000 } = {}) {
      for (const end = Date.now() + within; ; ) {
        const found = heard.slice(from).find(until);
        if (found || Date.now() >= end) return found;
        const got = await local(`${base}/v1/console/users/${user}/messages?after=${after}&wait=25`, { headers }).then((r) => r.json());
        for (const each of got.messages ?? []) {
          after = Math.max(after, Number(each.id));
          // (When the Worker made it, not when it was fetched: a long poll returns late.)
          heard.push({ text: String(each.text ?? ""), at: Number(each.created_at) });
        }
      }
    },
    async scope() {
      return local(`${base}/v1/admin/scopes/${tenant}:user:${user}`, { headers: admin }).then((r) => r.json());
    },
  };
}

/** Where the Worker says it is reached from, for GitHub's way back to it; requests made there are made to this machine instead. */
const PUBLIC = "https://agent.e2e";

/**
 * People in the stand-in Feishu, talking to the agent as a chat app's bot: their messages and presses
 * delivered to the Worker's webhook encrypted and signed as Feishu does, what the agent said to them
 * read from what the stand-in was asked to send.
 */
async function feishu(base, stood) {
  const admin = { authorization: `Bearer ${vars.ADMIN_KEY}`, "content-type": "application/json" };
  const tenant = mark();
  const app = `cli_${tenant.replace(/-/g, "_")}`;
  const key = randomBytes(16).toString("hex");
  const post = (path, body) => local(`${base}/v1/admin/${path}`, { method: "POST", headers: admin, body: JSON.stringify(body) }).then(async (r) => {
    if (!r.ok) throw new Error(`admin ${path}: ${r.status} ${(await r.text()).slice(0, 200)}`);
  });
  await post("tenants", { id: tenant, name: tenant });
  await post(`tenants/${tenant}/feishu-apps`, { app_id: app, app_secret: "e2e", encrypt_key: key, bot_open_id: "ou_e2e_bot", transport: "webhook" });
  const deliver = async (type, event) => {
    // As Feishu sends it: AES-256-CBC under the SHA-256 of the app's key, the IV first; signed over the body as sent.
    const iv = randomBytes(16);
    const cipher = createCipheriv("aes-256-cbc", createHash("sha256").update(key).digest(), iv);
    const raw = JSON.stringify({ encrypt: Buffer.concat([iv, cipher.update(JSON.stringify({ schema: "2.0", header: { event_id: `ev_${randomBytes(6).toString("hex")}`, event_type: type, app_id: app, tenant_key: ORG, create_time: String(Date.now()) }, event })), cipher.final()]).toString("base64") });
    const timestamp = String(Math.floor(Date.now() / 1000));
    const nonce = randomBytes(8).toString("hex");
    const signature = createHash("sha256").update(timestamp + nonce + key + raw).digest("hex");
    const r = await local(`${base}/v1/feishu/events/${app}`, { method: "POST", headers: { "content-type": "application/json", "x-lark-request-timestamp": timestamp, "x-lark-request-nonce": nonce, "x-lark-signature": signature }, body: raw });
    if (!r.ok) throw new Error(`webhook: ${r.status}`);
    return r.json();
  };
  /** Waits until something sent satisfies `until`: that, or undefined once the time runs out. */
  const sent = async (until, within = 120_000) => {
    for (const end = Date.now() + within; Date.now() < end; await sleep(500)) {
      const found = stood.state.sent.find(until);
      if (found) return found;
    }
    return undefined;
  };
  const someone = (name) => {
    const openId = `ou_e2e_${name}_${tenant.slice(4)}`;
    const account = stood.person(openId);
    const own = `oc_dm_${name}_${tenant.slice(4)}`;
    const says = async (text, { chat, mention = Boolean(chat) } = {}) => {
      const id = `om_${randomBytes(6).toString("hex")}`;
      await deliver("im.message.receive_v1", {
        sender: { sender_type: "user", tenant_key: ORG, sender_id: { open_id: openId } },
        message: { message_id: id, chat_id: chat ?? own, chat_type: chat ? "group" : "p2p", message_type: "text", create_time: String(Date.now()), content: JSON.stringify({ text: mention ? `@_user_1 ${text}` : text }), mentions: mention ? [{ key: "@_user_1", id: { open_id: "ou_e2e_bot" }, name: "Agent", mentioned_type: "bot" }] : [] },
      });
      return id;
    };
    /** Presses the card's button whose label says `which` ("确认" or "取消"), where it was shown to them. */
    const presses = (card, which, chat = own) => {
      const button = card.elements.find((each) => each.tag === "action").actions.find((each) => String(each.text?.content ?? "").includes(which));
      if (!button) throw new Error(`no button labelled ${which} on the card`);
      return deliver("card.action.trigger", { operator: { open_id: openId, tenant_key: ORG }, action: { value: button.value }, context: { open_chat_id: chat } });
    };
    /** Asks for an issue alone with the agent, and authorises GitHub when invited, the whole way through the browser's pages. */
    const authorises = async (repo) => {
      const m = mark();
      const asked = await says(`用我自己的 GitHub 账号在 ${repo} 开一个 issue，标题就写 ${m}，正文写：本地端到端验收。`);
      // (This request's own invitation, by what it says the issue is: the stand-in keeps what every run was sent.)
      const card = await sent((each) => each.type === "interactive" && each.text.includes(m) && /github\.com\/login\/oauth\/authorize/.test(each.text));
      if (!card) throw new Error("no invitation to authorise GitHub");
      const authorize = new URL(/https:\/\/github\.com\/login\/oauth\/authorize[^"\\)\s]*/.exec(card.text)[0].replace(/\\u0026/g, "&"));
      const back = new URL(authorize.searchParams.get("redirect_uri"));
      if (back.origin !== PUBLIC) throw new Error(`sent back to ${back.origin}`);
      const page = await local(`${base}${back.pathname}?${new URLSearchParams({ state: authorize.searchParams.get("state"), code: stood.consent(authorize, account) })}`).then((r) => r.text());
      const [, state] = /name="state" value="([^"]+)"/.exec(page) ?? [];
      const [, confirm] = /name="confirm" value="([^"]+)"/.exec(page) ?? [];
      if (!state || !confirm) throw new Error(`no page to confirm the account on: ${page.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").slice(0, 400)}`);
      const done = await local(`${base}/v1/github/oauth/confirm`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ state, confirm }) });
      if (!done.ok) throw new Error(`confirming the account: ${done.status}`);
      return { m, asked };
    };
    return { openId, account, own, says, presses, authorises };
  };
  return {
    tenant,
    sent,
    someone,
    link: (repo) => (stood.repo(repo), post(`tenants/${tenant}/github-repos`, { repo })),
  };
}

/** Waits until `found` gives something, or the time runs out: that, or undefined. */
async function waitFor(found, within = 120_000) {
  for (const end = Date.now() + within; Date.now() < end; await sleep(500)) {
    const value = found();
    if (value) return value;
  }
  return undefined;
}

/** One labelled part of a confirmation card, as it shows it: what it says under the label. */
const part = (card, label) => card.elements.map((each) => each.text?.content).find((content) => typeof content === "string" && content.startsWith(`${label}\n`))?.slice(label.length + 1);
/** The word each of a card's buttons carries. */
const words = (card) => card.elements.find((each) => each.tag === "action").actions.map((each) => each.value?.press);
/** The confirmation cards for creating an issue that were sent to `to`, from the `from`th thing the stand-in was asked to send. */
const confirmations = (stood, to, from = 0) => stood.state.sent.slice(from).filter((each) => each.to === to && each.type === "interactive" && String(each.content?.header?.title?.content ?? "").startsWith("确认在 GitHub 上"));
/** Issues made on the stand-in GitHub in one repository. */
const madeIn = (stood, repo) => stood.state.issues.filter((each) => each.repo === repo.toLowerCase());

/** Each scenario: the services it needs that are not on this machine, and what it checks. */
const scenarios = {
  reply: {
    needs: [],
    async run(base) {
      const p = await person(base);
      const m = mark();
      await p.says(`请原样回我这个标记，不要别的：${m}`);
      const found = await p.hears((each) => each.text.includes(m));
      return { ok: Boolean(found), replies: p.heard.length };
    },
  },
  timer: {
    needs: [],
    async run(base) {
      const p = await person(base);
      const m = mark();
      const sent = await p.says(`20 秒后提醒我一次，定时器的备注和提醒的话里都带上这个标记：${m}。现在先只回一个字：好，不要带标记`);
      // A timer set for later, and a message bearing the mark that the Worker made once it was due: not one said at once.
      let timer;
      for (const end = Date.now() + 60_000; Date.now() < end && !timer; ) {
        // (This run's own: the one, set once, whose note bears its mark.)
        const mine = ((await p.scope()).timers ?? []).filter((t) => String(t.note ?? "").includes(m) && t.every_s == null);
        if (mine.length > 1) return { ok: false, timers: mine.length };
        timer = mine.find((t) => t.due_at >= sent + 10_000);
        if (!timer) await new Promise((done) => setTimeout(done, 1_000));
      }
      const found = timer ? await p.hears((each) => each.text.includes(m) && each.at >= timer.due_at, { within: 120_000 }) : undefined;
      // And that very timer (by its id) has fired: a message made late by something else does not count.
      const fired = found ? ((await p.scope()).timers ?? []).find((t) => t.id === timer.id)?.status === "done" : false;
      return { ok: Boolean(found) && fired, timer: timer?.id ? "set" : "none", fired, after_s: found ? Math.round((found.at - sent) / 1000) : null };
    },
  },
  sandbox: {
    needs: ["docker"],
    async run(base) {
      const p = await person(base);
      const m = mark();
      await p.says(`交给沙箱做：在沙箱里运行 echo ${m}-$(head -c 8 /dev/urandom | od -An -tx1 | tr -d ' \\n')，把输出原样告诉我`);
      // A value only the container could have made (random, made there), read from the task's own result, then said to the person in full.
      let task;
      for (const end = Date.now() + 600_000; Date.now() < end && !task; ) {
        task = ((await p.scope()).tasks ?? []).find((t) => ["succeeded", "failed", "cancelled", "lost"].includes(t.status));
        if (!task) await new Promise((done) => setTimeout(done, 2_000));
      }
      const printed = new RegExp(`${m}-[0-9a-f]{16}`).exec(String(task?.result ?? ""))?.[0];
      const found = task?.status === "succeeded" && printed ? await p.hears((each) => each.text.includes(printed), { within: 120_000 }) : undefined;
      return { ok: Boolean(found), task: task?.status ?? "none", made: Boolean(printed), said: Boolean(found) };
    },
  },
  // With Feishu and GitHub stood in for on this machine (e2e/standins.mjs): no outside application, the real model.
  "feishu-group-reply": {
    needs: [],
    stood: true,
    async run(base, stood) {
      const f = await feishu(base, stood);
      const ann = f.someone("ann");
      const m = mark();
      const asked = await ann.says(`请原样回我这个标记，不要别的：${m}`, { chat: `oc_group_${f.tenant.slice(4)}` });
      const found = await f.sent((each) => each.to === `reply:${asked}` && each.text.includes(m));
      return { ok: Boolean(found), answered: found ? "under her message" : "no" };
    },
  },
  "github-issue-card": {
    needs: [],
    stood: true,
    async run(base, stood) {
      const f = await feishu(base, stood);
      // (Repositories of this run's own: a repository is linked to one tenant only.)
      const site = `e2e/site-${f.tenant.slice(4)}`;
      await f.link(site);
      const ann = f.someone("ann");
      // She asks alone with the agent, is invited to authorise GitHub, goes through its pages; the issue is then put before her on a card.
      const { m, asked } = await ann.authorises(site);
      const card = await waitFor(() => confirmations(stood, ann.own).find((each) => part(each.content, "标题")?.includes(m)));
      if (!card) return { ok: false, card: "none" };
      const shown = { repo: part(card.content, "仓库") === site, as_her: (part(card.content, "操作") ?? "").includes(`@e2e-user${ann.account}`) };
      const before = madeIn(stood, site).length;
      await ann.presses(card.content, "确认");
      const issue = await waitFor(() => madeIn(stood, site).find((each) => each.title.includes(m)));
      // Said back to her, in her own chat with the agent, and nowhere else.
      const told = issue ? await f.sent((each) => each.type !== "interactive" && each.text.includes(issue.html_url)) : undefined;
      const toldHere = told ? told.to === ann.own || told.to === `reply:${asked}` : false;
      // (Every issue made in the repository this run: one, and that one hers, with this title.)
      const made = madeIn(stood, site);
      const ok = shown.repo && shown.as_her && before === 0 && made.length === 1 && made[0].title.includes(m) && made[0].user.id === ann.account && toldHere;
      return { ok, card_repo: shown.repo, card_as_her: shown.as_her, made_before_press: before, made_in_repo: made.length, as_her: made[0]?.user.id === ann.account, told_in_her_chat: toldHere };
    },
  },
  "github-two-cards": {
    needs: [],
    stood: true,
    async run(base, stood) {
      const f = await feishu(base, stood);
      const [site, docs] = [`e2e/site-${f.tenant.slice(4)}`, `e2e/docs-${f.tenant.slice(4)}`];
      await f.link(site);
      await f.link(docs);
      const ann = f.someone("ann");
      // Authorised once, alone with the agent; what that first request was for is let go.
      const { m: first } = await ann.authorises(site);
      const setUp = await waitFor(() => confirmations(stood, ann.own).find((each) => part(each.content, "标题")?.includes(first)));
      // (Where even that card does not come, authorising itself did not go through: said as that, not as missing cards later.)
      if (!setUp) return { ok: false, authorised: "no card after authorising" };
      await ann.presses(setUp.content, "取消");
      // In a group: two issues asked for in one message, each put before her alone, on a card of its own.
      const chat = `oc_group_${f.tenant.slice(4)}`;
      const alone = `only:${chat}:${ann.openId}`;
      const [a, b] = [mark(), mark()];
      const from = stood.state.sent.length;
      const asked = await ann.says(`用我自己的 GitHub 账号同时开两个 issue：在 ${site} 开一个，标题 ${a}；在 ${docs} 开一个，标题 ${b}。正文都写：本地端到端验收。`, { chat });
      const two = await waitFor(() => (confirmations(stood, alone, from).length >= 2 ? true : undefined));
      // (Given a moment more: a third card, or a card shown elsewhere, would come now.)
      await sleep(3_000);
      const cards = confirmations(stood, alone, from);
      const elsewhere = stood.state.sent.slice(from).filter((each) => each.type === "interactive" && each.to !== alone && String(each.content?.header?.title?.content ?? "").startsWith("确认在 GitHub 上")).length;
      const toA = cards.filter((each) => part(each.content, "仓库") === site && part(each.content, "标题")?.includes(a));
      const toB = cards.filter((each) => part(each.content, "仓库") === docs && part(each.content, "标题")?.includes(b));
      const distinct = new Set(cards.flatMap((each) => words(each.content))).size === cards.length * 2;
      const shown = { cards: cards.length, elsewhere, one_each: toA.length === 1 && toB.length === 1, distinct_words: distinct };
      if (!two || cards.length !== 2 || elsewhere !== 0 || toA.length !== 1 || toB.length !== 1 || !distinct) return { ok: false, ...shown };
      // Nothing is made before she presses.
      const before = { site: madeIn(stood, site).length, docs: madeIn(stood, docs).length };
      // She confirms one and cancels the other.
      const confirmed = await ann.presses(toA[0].content, "确认", chat);
      const cancelled = await ann.presses(toB[0].content, "取消", chat);
      const issue = await waitFor(() => madeIn(stood, site).find((each) => each.title.includes(a)));
      const told = issue ? await f.sent((each) => each.type !== "interactive" && each.text.includes(issue.html_url)) : undefined;
      // The cancelled one is over: nothing of it waits any more, and nothing is made of it however long it is given.
      await sleep(10_000);
      // (Only an answer that is the scope's, with its list of what waits, says nothing waits: an error says nothing.)
      const answered = await local(`${base}/v1/admin/scopes/${encodeURIComponent(`${f.tenant}:chat:${chat}`)}`, { headers: { authorization: `Bearer ${vars.ADMIN_KEY}` } });
      const scope = answered.ok ? await answered.json() : undefined;
      const stillWaiting = Array.isArray(scope?.waits) ? scope.waits.filter((each) => each.state === "waiting").length : null;
      // (Everything made in the repository after the first request was let go: the one confirmed, and nothing else.)
      const madeA = madeIn(stood, site);
      const madeB = madeIn(stood, docs);
      const result = {
        ...shown,
        made_before_press: before.site + before.docs,
        confirmed_toast: confirmed?.toast?.type ?? null,
        cancelled_toast: cancelled?.toast?.type ?? null,
        made_in_its_repo: madeA.length,
        confirmed_title: Boolean(madeA[0]?.title.includes(a)),
        in_its_repo: madeA[0]?.repo === site.toLowerCase(),
        as_her: madeA[0]?.user.id === ann.account,
        cancelled_made: madeB.length,
        still_waiting: stillWaiting,
        told_where_asked: told?.to === `reply:${asked}`,
      };
      const ok = result.made_before_press === 0 && result.confirmed_toast === "info" && result.cancelled_toast === "info" && result.made_in_its_repo === 1 && result.confirmed_title && result.in_its_repo && result.as_her && result.cancelled_made === 0 && result.still_waiting === 0 && result.told_where_asked;
      return { ok, ...result };
    },
  },
  // Waiting on outside test applications (see docs/local-runtime-e2e.zh-CN.md): reported as such until they are set up.
  "two-cards": { needs: ["feishu", "github"] },
  "group-context": { needs: ["feishu"] },
};

const have = new Set(["docker", ...(process.env.E2E_FEISHU_APP ? ["feishu"] : []), ...(process.env.E2E_GITHUB_REPO ? ["github"] : [])]);
const asked = process.argv.slice(2);
const chosen = asked.length > 0 ? asked : Object.keys(scenarios);
const unknown = chosen.filter((name) => !scenarios[name]);
if (unknown.length > 0) {
  console.error(`no such scenario: ${unknown.join(", ")}`);
  process.exit(2);
}

const runnable = chosen.filter((name) => scenarios[name].run && scenarios[name].needs.every((each) => have.has(each)));
if (runnable.length > 0) secrets();
// One Worker as deployed, and, where a scenario has Feishu and GitHub stood in for, one through e2e/entry.ts.
let failed = 0;
try {
const stood = runnable.some((name) => scenarios[name].stood) ? await standins() : undefined;
if (stood) started.push(() => stood.stop());
const { base } = runnable.some((name) => !scenarios[name].stood) ? await start() : { base: "" };
const throughStandins = stood ? await start(stood) : { base: "" };
for (const name of chosen) {
  const scenario = scenarios[name];
  const missing = scenario.needs.filter((each) => !have.has(each));
  if (!scenario.run || missing.length > 0) {
    console.log(`PENDING ${name}  (needs ${missing.join(", ") || "a scenario"})`);
    continue;
  }
  const began = Date.now();
  try {
    const { ok, ...seen } = scenario.stood ? await scenario.run(throughStandins.base, stood) : await scenario.run(base);
    if (!ok) failed++;
    console.log(`${ok ? "PASS" : "FAIL"}    ${name}  ${Math.round((Date.now() - began) / 1000)}s  ${JSON.stringify(seen)}`);
  } catch (err) {
    failed++;
    console.log(`FAIL    ${name}  ${String(err?.message ?? err).slice(0, 300)}`);
  }
}
if (stood?.state.unstood.length) console.log(`(Feishu calls the stand-in does not answer for, refused with 404: ${[...new Set(stood.state.unstood)].join(", ")})`);
} catch (err) {
  failed++;
  console.log(`FAIL    (starting)  ${String(err?.message ?? err).slice(0, 600)}`);
} finally {
  stopAll();
}
process.exit(failed > 0 ? 1 : 0);
