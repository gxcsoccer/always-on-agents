// Runs the whole Worker on this machine (Durable Objects, storage and the sandbox container) and
// checks, through the console connector, what a person would see. The model is the real one.
// See docs/local-runtime-e2e.zh-CN.md.
//
// Usage: node e2e/local.mjs [scenario ...]        (no names: every scenario whose services are there)
// Needs: Docker (DOCKER_HOST), and OPENAI_API_KEY and ADMIN_KEY in .dev.vars.
// E2E_BASE=http://127.0.0.1:8798 uses a local Worker already running instead of starting one.
import { spawn } from "node:child_process";
import { createCipheriv, createHash, createHmac, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { mentionCI } from "./github-mention.mjs";
import { setterWatch } from "./rystic-setter-watch.mjs";
import { mentionLocations } from "./rystic-mentions.mjs";
import { triageWithRystic } from "./rystic-triage.mjs";
import { workflowOntologyMvp } from "./workflow-ontology-mvp.mjs";
import { phase2McpWorkflow } from "./phase2-mcp-workflow.mjs";
import { groupRestrictedFollowup } from "./group-restricted-followup.mjs";
import { APP_WEBHOOK_SECRET, ORG, PERSON_API, standins } from "./standins.mjs";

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
async function start(stood, tries = 3, { app = false, sandbox = app, extraVars = {}, persistDir, keepState = false } = {}) {
  if (process.env.E2E_BASE && !stood) {
    const given = new URL(process.env.E2E_BASE);
    if (!["127.0.0.1", "localhost", "[::1]"].includes(given.hostname)) throw new Error("E2E_BASE has to be this machine (127.0.0.1, localhost or [::1])");
    return { base: given.origin, stop: () => undefined };
  }
  const port = await freePort();
  const state = persistDir ?? mkdtempSync(join(tmpdir(), "aoa-e2e-"));
  const through = stood
    ? ["e2e/entry.ts", ...(sandbox ? [] : ["--enable-containers=false"]), ...Object.entries({ ...stood.vars, ...(app ? stood.appVars() : {}), E2E_STANDINS: stood.origin, PUBLIC_ORIGIN: PUBLIC, GRANTS_KEY: randomBytes(24).toString("hex"), ...extraVars }).flatMap(([key, value]) => ["--var", `${key}:${value}`])]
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
    if (!keepState) rmSync(state, { recursive: true, force: true });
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
        return start(stood, tries - 1, { app, sandbox, extraVars, persistDir, keepState });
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
  const someone = (name, githubAccount) => {
    const openId = `ou_e2e_${name}_${tenant.slice(4)}`;
    const account = stood.person(openId, githubAccount);
    const own = `oc_dm_${name}_${tenant.slice(4)}`;
    let lastScope;
    const says = async (text, { chat, mention = Boolean(chat), parentId } = {}) => {
      const id = `om_${randomBytes(6).toString("hex")}`;
      const message = { message_id: id, chat_id: chat ?? own, chat_type: chat ? "group" : "p2p", message_type: "text", create_time: String(Date.now()), ...(parentId ? { parent_id: parentId } : {}), content: JSON.stringify({ text: mention ? `@_user_1 ${text}` : text }), mentions: mention ? [{ key: "@_user_1", id: { open_id: "ou_e2e_bot" }, name: "Agent", mentioned_type: "bot" }] : [] };
      stood.state.sourceMessages.set(id, { ...message, msg_type: "text", body: { content: message.content }, update_time: message.create_time, updated: false,
        mentions: message.mentions.map(m => ({ ...m, id: m.id.open_id, id_type: "open_id" })) });
      const delivered = await deliver("im.message.receive_v1", {
        sender: { sender_type: "user", tenant_key: ORG, sender_id: { open_id: openId } }, message,
      });
      lastScope = delivered.scope;
      return id;
    };
    /** Goes through GitHub's pages from an invitation card, as a browser would, and agrees. */
    const consents = async (card) => {
      const authorize = new URL(/https:\/\/github\.com\/login\/oauth\/authorize[^"\\)\s]*/.exec(card.text)[0].replace(/\\u0026/g, "&"));
      const back = new URL(authorize.searchParams.get("redirect_uri"));
      if (back.origin !== PUBLIC) throw new Error(`sent back to ${back.origin}`);
      const page = await local(`${base}${back.pathname}?${new URLSearchParams({ state: authorize.searchParams.get("state"), code: stood.consent(authorize, account) })}`).then((r) => r.text());
      const [, state] = /name="state" value="([^"]+)"/.exec(page) ?? [];
      const [, confirm] = /name="confirm" value="([^"]+)"/.exec(page) ?? [];
      if (!state || !confirm) throw new Error(`no page to confirm the account on: ${page.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").slice(0, 400)}`);
      const done = await local(`${base}/v1/github/oauth/confirm`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ state, confirm }) });
      if (!done.ok) throw new Error(`confirming the account: ${done.status}`);
    };
    /** Asks for an issue alone with the agent, and authorises GitHub when invited, the whole way through the browser's pages. */
    const authorises = async (repo) => {
      const m = mark();
      const asked = await says(`用我自己的 GitHub 账号在 ${repo} 开一个 issue，标题就写 ${m}，正文写：本地端到端验收。`);
      // (This request's own invitation, by what it says the issue is: the stand-in keeps what every run was sent.)
      const card = await sent((each) => each.type === "interactive" && each.text.includes(m) && /github\.com\/login\/oauth\/authorize/.test(each.text));
      if (!card) throw new Error("no invitation to authorise GitHub");
      await consents(card);
      return { m, asked };
    };
    const inspect = async () => {
      const response = await local(`${base}/v1/admin/scopes/${encodeURIComponent(lastScope)}`, { headers: admin });
      if (!response.ok) throw new Error(`inspecting conversation: ${response.status}`);
      return response.json();
    };
    return { openId, account, own, says, authorises, consents, inspect };
  };
  return {
    tenant,
    app,
    sent,
    someone,
    link: (repo) => (stood.repo(repo), post(`tenants/${tenant}/github-repos`, { repo })),
    /** An installation of the App is this tenant's. */
    installed: (installation) => post(`tenants/${tenant}/github-installations`, { installation_id: installation }),
    /** A group chat may have work done on a repository under the tenant's own credential (an operator's link). */
    linkChat: (chat, repo) => post(`tenants/${tenant}/chat-repos`, { chat, repo }),
    /** Someone's GitHub authorisation is taken away here (as they would by asking): work lent it is stopped. */
    revoke: (person) => local(`${base}/v1/admin/github/grants/${tenant}/${app}/${ORG}/${person.openId}`, { method: "DELETE", headers: admin }).then((r) => r.status),
    /** How a conversation stands, as the admin inspection shows it (its work among it). */
    scope: (chat) => local(`${base}/v1/admin/scopes/${tenant}:chat:${chat}`, { headers: admin }).then((r) => r.json()),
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

/** Confirmation cards for creating an issue sent to `to` (none are sent any more: counted to show that), from the `from`th thing the stand-in was asked to send. */
const confirmations = (stood, to, from = 0) => stood.state.sent.slice(from).filter((each) => each.to === to && each.type === "interactive" && String(each.content?.header?.title?.content ?? "").startsWith("确认在 GitHub 上"));
/** Issues made on the stand-in GitHub in one repository. */
const madeIn = (stood, repo) => stood.state.issues.filter((each) => each.repo === repo.toLowerCase());


/**
 * The world of a group-sandbox scenario (#188): a tenant whose App installation covers this run's repositories, an
 * internal group chat, and the way to read what reached the stand-in GitHub. Private repositories have `members` who
 * may read them; every README holds a mark of its own, so what the work read shows in what it says.
 */
async function groupWorld(base, stood) {
  const f = await feishu(base, stood);
  const t = f.tenant.slice(4);
  const installation = String(700000 + Math.floor(Math.random() * 99999));
  await f.installed(installation);
  const chat = `oc_group_${t}`;
  const repo = (name, hidden, members = []) => {
    const full = `e2e/${name}-${t}`;
    const m = mark();
    stood.appRepo(full, { private: hidden, members: members.map((each) => each.account), installation, mark: m });
    return { name: full, url: `https://github.com/${full}`, mark: m };
  };
  /** What reached the stand-in GitHub from the `from`th request on. */
  const seen = (from = 0) => stood.state.github.slice(from);
  /** git's fetch of a repository's contents (not the look at its refs a stranger's check makes), and with what. */
  const fetches = (from, name) => seen(from).filter((each) => each.host === "github.com" && each.method === "POST" && new RegExp(`^/${name}(\\.git)?/git-upload-pack$`, "i").test(each.path));
  const pushes = (from) => seen(from).filter((each) => each.host === "github.com" && (/git-receive-pack$/.test(each.path) || each.path.includes("receive-pack")));
  /** Work in this chat, newest first, as the admin inspection lists it. */
  const tasks = async () => (await f.scope(chat)).tasks ?? [];
  const until = async (found, within = 600_000) => {
    for (const end = Date.now() + within; Date.now() < end; await sleep(2_000)) {
      const value = await found();
      if (value) return value;
    }
    return undefined;
  };
  /** Things sent into the group (into it, under a message in it, or shown there to one person) from the `from`th on. */
  const inGroup = (from) => stood.state.sent.slice(from).filter((each) => each.to === chat || each.to.startsWith("reply:") || each.to.startsWith(`only:${chat}:`));
  const cards = (from) => stood.state.sent.slice(from).filter((each) => each.type === "interactive");
  /** The invitation to authorise GitHub sent from the `from`th thing on. */
  const invitation = (from) => f.sent((each) => stood.state.sent.indexOf(each) >= from && each.type === "interactive" && /github\.com\/login\/oauth\/authorize/.test(each.text), 300_000);
  return { f, t, chat, installation, repo, seen, fetches, pushes, tasks, until, inGroup, cards, invitation };
}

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
  "github-mention-ci": {
    needs: [], stood: true, app: true, sandbox: false,
    async run(base, stood) {
      const chat = await feishu(base, stood);
      return mentionCI(base, chat, stood, vars.ADMIN_KEY);
    },
  },
  "rystic-setter-watch": {
    needs: ["rystic"], stood: true, app: true, sandbox: false,
    async run(base, stood) {
      return setterWatch(base, await feishu(base, stood), stood);
    },
  },
  "rystic-guidance": {
    needs:["rystic"], stood:true, app:true, sandbox:false,
    async run(base,stood) {
      return mentionLocations(base,await feishu(base,stood),stood,vars.ADMIN_KEY,true);
    }
  },
  "rystic-mentions": {
    needs: ["rystic"], stood: true, app: true, sandbox: false,
    async run(base, stood) {
      return mentionLocations(base, await feishu(base, stood), stood, vars.ADMIN_KEY);
    },
  },
  "rystic-ci-triage": {
    needs: ["rystic"],
    stood: true,
    async run(base, stood) {
      const chat = await feishu(base, stood);
      return triageWithRystic(chat, stood);
    },
  },
  "github-issue": {
    needs: [],
    stood: true,
    async run(base, stood) {
      const f = await feishu(base, stood);
      // (Repositories of this run's own: a repository is linked to one tenant only.)
      const site = `e2e/site-${f.tenant.slice(4)}`;
      await f.link(site);
      const ann = f.someone("ann");
      // She asks alone with the agent, is invited to authorise GitHub, goes through its pages; the issue is then made at once, as her.
      const { m, asked } = await ann.authorises(site);
      const issue = await waitFor(() => madeIn(stood, site).find((each) => each.title.includes(m)));
      // Said back to her, in her own chat with the agent, and nowhere else; nothing put before her to confirm.
      const told = issue ? await f.sent((each) => each.type !== "interactive" && each.text.includes(issue.html_url)) : undefined;
      const toldHere = told ? told.to === ann.own || told.to === `reply:${asked}` : false;
      const made = madeIn(stood, site);
      const cards = confirmations(stood, ann.own).length;
      const ok = made.length === 1 && made[0].title.includes(m) && made[0].user.id === ann.account && toldHere && cards === 0;
      return { ok, made_in_repo: made.length, as_her: made[0]?.user.id === ann.account, told_in_her_chat: toldHere, confirmation_cards: cards };
    },
  },
  "github-two-issues": {
    needs: [],
    stood: true,
    async run(base, stood) {
      const f = await feishu(base, stood);
      const [site, docs] = [`e2e/site-${f.tenant.slice(4)}`, `e2e/docs-${f.tenant.slice(4)}`];
      await f.link(site);
      await f.link(docs);
      const ann = f.someone("ann");
      // Authorised once, alone with the agent (that first request makes an issue of its own in the first repository).
      const { m: first } = await ann.authorises(site);
      if (!(await waitFor(() => madeIn(stood, site).find((each) => each.title.includes(first))))) return { ok: false, authorised: "nothing made after authorising" };
      // In a group: two issues asked for in one message, both made at once, each in its own repository, as her.
      const chat = `oc_group_${f.tenant.slice(4)}`;
      const [a, b] = [mark(), mark()];
      const from = stood.state.sent.length;
      const asked = await ann.says(`用我自己的 GitHub 账号同时开两个 issue：在 ${site} 开一个，标题 ${a}；在 ${docs} 开一个，标题 ${b}。正文都写：本地端到端验收。`, { chat });
      const madeA = await waitFor(() => madeIn(stood, site).find((each) => each.title.includes(a)));
      const madeB = await waitFor(() => madeIn(stood, docs).find((each) => each.title.includes(b)));
      // (Given a moment more: a second one of either, or a card, would come now.)
      await sleep(3_000);
      const told = (issue) => (issue ? f.sent((each) => each.type !== "interactive" && each.text.includes(issue.html_url)) : undefined);
      const [toldA, toldB] = [await told(madeA), await told(madeB)];
      const result = {
        made_a: madeIn(stood, site).filter((each) => each.title.includes(a)).length,
        made_b: madeIn(stood, docs).filter((each) => each.title.includes(b)).length,
        as_her: madeA?.user.id === ann.account && madeB?.user.id === ann.account,
        confirmation_cards: stood.state.sent.slice(from).filter((each) => each.type === "interactive" && String(each.content?.header?.title?.content ?? "").startsWith("确认在 GitHub 上")).length,
        told_where_asked: toldA?.to === `reply:${asked}` && toldB?.to === `reply:${asked}`,
      };
      const ok = result.made_a === 1 && result.made_b === 1 && result.as_her && result.confirmation_cards === 0 && result.told_where_asked;
      return { ok, ...result };
    },
  },
  // Sandbox work in a group lent the asker's own GitHub authorisation (#188): the stand-ins with an App, and the sandbox container.
  "group-sandbox-two-repos": {
    needs: ["docker"],
    stood: true,
    app: true,
    async run(base, stood) {
      const w = await groupWorld(base, stood);
      const ann = w.f.someone("ann");
      const desk = w.repo("desk", true, [ann]);
      const [core, infra] = [w.repo("core", true, [ann]), w.repo("infra", true, [ann])];
      // Authorised once, alone with the agent (that request makes an issue of its own).
      const { m } = await ann.authorises(desk.name);
      if (!(await waitFor(() => madeIn(stood, desk.name).find((each) => each.title.includes(m))))) return { ok: false, authorised: "nothing made after authorising" };
      const [sentFrom, ghFrom] = [stood.state.sent.length, stood.state.github.length];
      const asked = await ann.says(`交给沙箱：把 ${core.url} 和 ${infra.url} 两个仓库一起克隆下来，读每个仓库 README.md 里 marker: 后面的值，原样告诉我两个值。`, { chat: w.chat });
      const answer = await w.f.sent((each) => each.to === `reply:${asked}` && each.text.includes(core.mark) && each.text.includes(infra.mark), 900_000);
      const asAnn = (each) => each.credential.kind === "user" && each.credential.account === ann.account;
      const fetched = { core: w.fetches(ghFrom, core.name), infra: w.fetches(ghFrom, infra.name) };
      const personApi = w.seen(ghFrom).filter((each) => each.host === "api.github.com" && asAnn(each));
      const result = {
        result_under_her_message: Boolean(answer),
        link_or_other_cards_in_group: w.cards(sentFrom).length,
        cloned_with_her_token: { core: fetched.core.some(asAnn), infra: fetched.infra.some(asAnn) },
        cloned_otherwise: [...fetched.core, ...fetched.infra].filter((each) => !asAnn(each)).map((each) => each.credential.kind),
        her_token_api_paths: [...new Set(personApi.map((each) => each.path))],
        her_token_off_allowed_paths: personApi.filter((each) => !PERSON_API.some((allowed) => allowed.test(each.path))).map((each) => each.path),
        installation_tokens_on_git: w.seen(ghFrom).filter((each) => each.host === "github.com" && each.credential.kind === "installation").length,
        pushes: w.pushes(ghFrom).length,
      };
      const ok = result.result_under_her_message && result.link_or_other_cards_in_group === 0 && result.cloned_with_her_token.core && result.cloned_with_her_token.infra && result.cloned_otherwise.length === 0 && result.her_token_off_allowed_paths.length === 0 && result.installation_tokens_on_git === 0 && result.pushes === 0;
      return { ok, ...result };
    },
  },
  "group-sandbox-first-auth": {
    needs: ["docker"],
    stood: true,
    app: true,
    async run(base, stood) {
      const w = await groupWorld(base, stood);
      const bob = w.f.someone("bob");
      const [core, infra] = [w.repo("core", true, [bob]), w.repo("infra", true, [bob])];
      const [sentFrom, ghFrom] = [stood.state.sent.length, stood.state.github.length];
      const asked = await bob.says(`交给沙箱：把 ${core.url} 和 ${infra.url} 两个仓库一起克隆下来，读每个仓库 README.md 里 marker: 后面的值，原样告诉我两个值。`, { chat: w.chat });
      const card = await w.invitation(sentFrom);
      if (!card) return { ok: false, invitation: "none" };
      await sleep(5_000);
      // Before authorising: the card was shown to him alone, and nothing else was sent anywhere.
      const before = { cards: w.cards(sentFrom).map((each) => each.to), sent: stood.state.sent.slice(sentFrom).map((each) => `${each.type}->${each.to}${each.type === "interactive" ? "" : `: ${each.text.slice(0, 200)}`}`), work: (await w.tasks()).length, fetches: w.fetches(ghFrom, core.name).length + w.fetches(ghFrom, infra.name).length };
      await bob.consents(card);
      const answer = await w.f.sent((each) => each.to === `reply:${asked}` && each.text.includes(core.mark) && each.text.includes(infra.mark), 900_000);
      await sleep(10_000);
      const work = await w.tasks();
      const asBob = (each) => each.credential.kind === "user" && each.credential.account === bob.account;
      const result = {
        card_to: before.cards,
        sent_before_authorising: before.sent,
        work_before_authorising: before.work,
        fetched_before_authorising: before.fetches,
        result_under_his_message: Boolean(answer),
        cards_in_all: w.cards(sentFrom).length,
        pieces_of_work: work.length,
        work_status: work.map((each) => each.status),
        cloned_with_his_token: w.fetches(ghFrom, core.name).some(asBob) && w.fetches(ghFrom, infra.name).some(asBob),
      };
      // The card is his alone: shown to him in the group, or sent to him directly (as every GitHub tool does), in which case the
      // group is told only that, in the system's fixed words. No card in the group, nothing started, nothing read before.
      const toHim = before.cards.length === 1 && (before.cards[0] === `only:${w.chat}:${bob.openId}` || before.cards[0] === bob.openId);
      const groupTold = stood.state.sent.slice(sentFrom).filter((each) => each.type !== "interactive" && (each.to === w.chat || each.to.startsWith("reply:")) && stood.state.sent.indexOf(each) < stood.state.sent.indexOf(card));
      const onlyNotice = before.sent.filter((each) => !each.startsWith("interactive")).every((each) => /授权卡片已私聊发你/.test(each)) && groupTold.length <= 1;
      const ok = toHim && onlyNotice && before.work === 0 && before.fetches === 0 && result.result_under_his_message && result.cards_in_all === 1 && result.pieces_of_work === 1 && result.cloned_with_his_token;
      return { ok, ...result };
    },
  },
  "group-sandbox-revoke": {
    needs: ["docker"],
    stood: true,
    app: true,
    async run(base, stood) {
      const w = await groupWorld(base, stood);
      const cat = w.f.someone("cat");
      const desk = w.repo("desk", true, [cat]);
      const [core, infra] = [w.repo("core", true, [cat]), w.repo("infra", true, [cat])];
      const { m } = await cat.authorises(desk.name);
      if (!(await waitFor(() => madeIn(stood, desk.name).find((each) => each.title.includes(m))))) return { ok: false, authorised: "nothing made after authorising" };
      const ghFrom = stood.state.github.length;
      const asked = await cat.says(`交给沙箱：把 ${core.url} 和 ${infra.url} 两个仓库一起克隆下来，先在沙箱里运行 sleep 600，等它结束后再读两个 README.md 里 marker: 后面的值告诉我。`, { chat: w.chat });
      const asCat = (each) => each.credential.kind === "user" && each.credential.account === cat.account;
      const cloned = await w.until(() => w.fetches(ghFrom, core.name).some(asCat) && w.fetches(ghFrom, infra.name).some(asCat), 900_000);
      if (!cloned) return { ok: false, cloned: "not both with her token", seen: w.seen(ghFrom).map((each) => `${each.method} ${each.path} ${each.credential.kind}`).slice(-10) };
      // Running (asleep in the sandbox) with both cloned: the authorisation is taken away.
      await sleep(15_000);
      const [revokedAt, sentAt, ghAt] = [Date.now(), stood.state.sent.length, stood.state.github.length];
      const status = await w.f.revoke(cat);
      const stopped = await w.until(async () => (await w.tasks()).find((each) => ["failed", "cancelled", "lost", "succeeded"].includes(each.status)), 300_000);
      await sleep(30_000);
      const after = w.seen(ghAt);
      const repos = [core.name, infra.name];
      const result = {
        revoke_status: status,
        work: stopped ? { status: stopped.status, reason: stopped.result } : "still running",
        her_token_after: after.filter(asCat).map((each) => each.path),
        anonymous_to_her_repos_after: after.filter((each) => each.credential.kind === "none" && repos.some((name) => each.path.toLowerCase().includes(name))).map((each) => `${each.method} ${each.path}`),
        posted_after: stood.state.sent.slice(sentAt).map((each) => `${each.type}->${each.to}: ${each.text.slice(0, 120)}`),
        result_under_her_message: Boolean(stood.state.sent.find((each) => each.to === `reply:${asked}` && each.text.includes(core.mark))),
        seconds_to_stop: stopped ? Math.round((Date.now() - revokedAt) / 1000) - 30 : null,
      };
      // (She may be told that the work stopped and why; nothing it read is said: neither mark appears anywhere after.)
      const leaked = stood.state.sent.slice(sentAt).filter((each) => each.text.includes(core.mark) || each.text.includes(infra.mark)).length;
      const ok = status === 200 && stopped?.status === "failed" && /no longer stands/.test(String(stopped?.result ?? "")) && result.her_token_after.length === 0 && result.anonymous_to_her_repos_after.length === 0 && leaked === 0 && !result.result_under_her_message;
      return { ok, ...result };
    },
  },
  "group-sandbox-linked-public": {
    needs: ["docker"],
    stood: true,
    app: true,
    async run(base, stood) {
      const w = await groupWorld(base, stood);
      const dan = w.f.someone("dan");
      const [a, b] = [w.repo("site", false), w.repo("docs", false)];
      await w.f.linkChat(w.chat, a.name);
      const ghFrom = stood.state.github.length;
      const first = await dan.says(`交给沙箱：把 ${a.url} 和 ${b.url} 两个仓库一起克隆下来，读每个仓库 README.md 里 marker: 后面的值，原样告诉我两个值。`, { chat: w.chat });
      const one = await w.f.sent((each) => each.to === `reply:${first}` && each.text.includes(a.mark) && each.text.includes(b.mark), 900_000);
      if (!one) return { ok: false, first: "no result" };
      await w.until(async () => (await w.tasks()).every((each) => each.status === "succeeded"), 120_000);
      const second = await dan.says(`接着刚才那个沙箱任务继续做（从它接着做），这次只看 ${a.url}：在原来的工作区里把它 README.md 的第一行原样告诉我。`, { chat: w.chat });
      const two = await w.f.sent((each) => each.to === `reply:${second}` && each.text.includes(a.name.split("/")[1]), 900_000);
      await sleep(5_000);
      const work = await w.tasks();
      const installed = w.seen(ghFrom).filter((each) => each.credential.kind === "installation");
      const result = {
        first_result: Boolean(one),
        second_result: Boolean(two),
        work: work.map((each) => each.status),
        tenant_tokens_that_read_code: installed.filter((each) => Object.keys(each.credential.permissions ?? {}).some((name) => name !== "metadata")).map((each) => `${each.method} ${each.path}`),
        metadata_only_tokens: installed.filter((each) => Object.keys(each.credential.permissions ?? {}).every((name) => name === "metadata")).map((each) => `${each.method} ${each.path}`),
        clones: [a, b].map((each) => ({ repo: each.name, with: [...new Set(w.fetches(ghFrom, each.name).map((one) => one.credential.kind))] })),
        pushes: w.pushes(ghFrom).length,
      };
      const ok = result.first_result && result.second_result && work.length === 2 && result.tenant_tokens_that_read_code.length === 0 && result.pushes === 0 && result.clones.every((each) => each.with.every((kind) => kind === "none"));
      return { ok, ...result };
    },
  },
  "group-sandbox-continue-add-private": {
    needs: ["docker"],
    stood: true,
    app: true,
    async run(base, stood) {
      const w = await groupWorld(base, stood);
      const eve = w.f.someone("eve");
      const pub = w.repo("site", false);
      const [core, infra, tools] = [w.repo("core", true, [eve]), w.repo("infra", true, [eve]), w.repo("tools", true, [eve])];
      const asEve = (each) => each.credential.kind === "user" && each.credential.account === eve.account;
      // (a) The earlier work has ended: going on, with a private one added, asks her to authorise, then starts anew, lent.
      const first = await eve.says(`交给沙箱：克隆 ${pub.url}，读 README.md 里 marker: 后面的值，原样告诉我。`, { chat: w.chat });
      if (!(await w.f.sent((each) => each.to === `reply:${first}` && each.text.includes(pub.mark), 900_000))) return { ok: false, first: "no result" };
      await w.until(async () => (await w.tasks()).every((each) => each.status === "succeeded"), 120_000);
      const [sentA, ghA] = [stood.state.sent.length, stood.state.github.length];
      const goOn = await eve.says(`接着刚才那个沙箱任务继续做（从它接着做），再加上私有仓库 ${core.url}：把两个仓库 README.md 里 marker: 后面的值都告诉我。`, { chat: w.chat });
      const card = await w.invitation(sentA);
      if (!card) return { ok: false, a: "no invitation", sent: stood.state.sent.slice(sentA).map((each) => `${each.type}->${each.to}: ${each.text.slice(0, 160)}`) };
      await eve.consents(card);
      const resultA = await w.f.sent((each) => each.to === `reply:${goOn}` && each.text.includes(core.mark), 600_000);
      // (Where nothing came of it: how the conversation stands, to tell why.)
      if (!resultA) {
        const scope = await w.f.scope(w.chat);
        return { ok: false, a: "no result after authorising", waits: scope.waits, audit: (scope.audit ?? []).slice(0, 12), runs: (scope.runs ?? []).slice(0, 6), sent: stood.state.sent.slice(sentA).map((each) => `${each.type}->${each.to}: ${each.text.slice(0, 200)}`), work: scope.tasks };
      }
      const a = {
        card_to: w.cards(sentA).map((each) => each.to),
        result: Boolean(resultA),
        // Anew: the public one is fetched again (nothing of what was left), the private one with her token.
        public_fetched_again: w.fetches(ghA, pub.name).length > 0,
        private_with_her_token: w.fetches(ghA, core.name).some(asEve),
        private_otherwise: w.fetches(ghA, core.name).filter((each) => !asEve(each)).length,
      };
      // (b) The earlier work is still running: going on, with another private one added, is put behind it (authorised now,
      // so no card), and started anew, lent, once it ends.
      await w.until(async () => (await w.tasks()).every((each) => each.status !== "running"), 300_000);
      const ghB0 = stood.state.github.length;
      const slow = await eve.says(`交给沙箱：克隆 ${pub.url}，先在沙箱里运行 sleep 120，结束后再读 README.md 里 marker: 后面的值告诉我。`, { chat: w.chat });
      const running = await w.until(() => w.fetches(ghB0, pub.name).length > 0, 900_000);
      if (!running) return { ok: false, a, b: "the slow work never cloned" };
      const [sentB, ghB] = [stood.state.sent.length, stood.state.github.length];
      const queued = await eve.says(`接着刚才那个还在跑的沙箱任务继续做（从它接着做），再加上私有仓库 ${infra.url}：把两个仓库 README.md 里 marker: 后面的值都告诉我。`, { chat: w.chat });
      const waiting = await w.until(async () => (await w.tasks()).find((each) => each.status === "queued"), 180_000);
      const resultB = await w.f.sent((each) => each.to === `reply:${queued}` && each.text.includes(infra.mark), 900_000);
      const slowEnded = await w.f.sent((each) => each.to === `reply:${slow}`, 60_000);
      const b = {
        was_queued: Boolean(waiting),
        result: Boolean(resultB),
        cards: w.cards(sentB).length,
        public_fetched_again: w.fetches(ghB, pub.name).length > 0,
        private_with_her_token: w.fetches(ghB, infra.name).some(asEve),
        private_otherwise: w.fetches(ghB, infra.name).filter((each) => !asEve(each)).length,
        earlier_answered: Boolean(slowEnded),
      };
      // (Her card alone: shown to her in the group, or sent to her directly, as for any GitHub authorisation: see group-sandbox-first-auth.)
      // (c) A line of three: the second waits behind the first (still running), the third behind the second, adding a
      // private one she names. The third reads it with her authorisation once its turn comes, started anew.
      await w.until(async () => (await w.tasks()).every((each) => !["running", "queued", "dispatching"].includes(each.status)), 300_000);
      const ghC0 = stood.state.github.length;
      const head = await eve.says(`交给沙箱：克隆 ${pub.url}，先在沙箱里运行 sleep 120，结束后再读 README.md 里 marker: 后面的值告诉我。`, { chat: w.chat });
      if (!(await w.until(() => w.fetches(ghC0, pub.name).length > 0, 900_000))) return { ok: false, a, b, c: "the first of the line never cloned" };
      const middle = await eve.says(`接着刚才那个还在跑的沙箱任务继续做（从它接着做）：在原来的工作区里再把 README.md 第一行原样告诉我。`, { chat: w.chat });
      const second = await w.until(async () => (await w.tasks()).find((each) => each.status === "queued"), 180_000);
      const ghC = stood.state.github.length;
      const tail = await eve.says(`接着刚才那个正在排队的沙箱任务（第二个，ID ${second?.id ?? "?"}，从它接着做），再加上私有仓库 ${tools.url}：把两个仓库 README.md 里 marker: 后面的值都告诉我。`, { chat: w.chat });
      const queuedTwo = await w.until(async () => (await w.tasks()).filter((each) => each.status === "queued").length >= 2, 180_000);
      const resultC = await w.f.sent((each) => each.to === `reply:${tail}` && each.text.includes(tools.mark), 1_200_000);
      const c = {
        two_waiting_at_once: Boolean(queuedTwo),
        result: Boolean(resultC),
        private_with_her_token: w.fetches(ghC, tools.name).some(asEve),
        private_otherwise: w.fetches(ghC, tools.name).filter((each) => !asEve(each)).length,
        answers: { head: Boolean(stood.state.sent.find((each) => each.to === `reply:${head}`)), middle: Boolean(stood.state.sent.find((each) => each.to === `reply:${middle}`)) },
      };
      const ok = c.two_waiting_at_once && c.result && c.private_with_her_token && c.private_otherwise === 0 && a.card_to.length === 1 && (a.card_to[0] === `only:${w.chat}:${eve.openId}` || a.card_to[0] === eve.openId) && a.result && a.public_fetched_again && a.private_with_her_token && a.private_otherwise === 0 && b.was_queued && b.result && b.cards === 0 && b.public_fetched_again && b.private_with_her_token && b.private_otherwise === 0 && w.pushes(ghA).length === 0;
      return { ok, a, b, c, work: (await w.tasks()).map((each) => each.status) };
    },
  },
  // RFC #201: a group chat nobody has talked to the agent in asks it to watch a public repository whose GitHub word
  // reaches here through a webhook of the repository's own; something opened there is then said in the chat, by the system.
  "repo-watch-cold-chat": {
    needs: [],
    stood: true,
    async run(base, stood) {
      const f = await feishu(base, stood);
      const t = f.tenant.slice(4);
      const chat = `oc_watch_${t}`;
      const repo = stood.watchedRepo(`e2e/watched-${t}`);
      const admin = { authorization: `Bearer ${vars.ADMIN_KEY}`, "content-type": "application/json" };
      const { webhook_secret: secret } = await local(`${base}/v1/admin/tenants/${f.tenant}/github-repos`, { method: "POST", headers: admin, body: JSON.stringify({ repo: repo.full_name }) }).then((r) => r.json());
      const hook = async (event, payload) => {
        const raw = JSON.stringify(payload);
        const signature = `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}`;
        const r = await local(`${base}/v1/github/webhook`, { method: "POST", headers: { "content-type": "application/json", "x-github-event": event, "x-hub-signature-256": signature }, body: raw });
        return r.status;
      };
      const pinged = await hook("ping", { zen: "e2e", hook: { id: 1, active: true, events: ["issues", "pull_request"] }, repository: { id: repo.id, full_name: repo.full_name } });
      const amy = f.someone("amy");
      await amy.says(`${repo.full_name} 有新的 issue 或 PR 就在这里提醒一下`, { chat });
      let watches;
      for (const end = Date.now() + 180_000; !watches && Date.now() < end; await sleep(1_000)) {
        const got = await local(`${base}/v1/admin/feishu-apps/${f.app}/chats/${chat}/watches`, { headers: admin }).then((r) => r.json());
        if (got.watches?.length > 0) watches = got.watches;
      }
      const m = mark();
      const delivered = await hook("issues", stood.openIssue(repo, `登录页白屏 ${m}`));
      const told = await f.sent((each) => each.to === chat && each.text.includes(m), 120_000);
      return { ok: Boolean(watches) && Boolean(told) && pinged === 202 && delivered === 202, pinged, watched: watches?.map((each) => `${each.repo}:${each.kind}:${each.status}`), delivered, told: told?.text };
    },
  },
  // RFC #231: a chat that watches a repository is told of a comment on what was opened there, in working hours: judged
  // by the model from its facts, and said by the system under the first message of that issue.
  "repo-watch-updates": {
    needs: [],
    stood: true,
    sandbox: false,
    async run(base, stood) {
      const f = await feishu(base, stood);
      const t = f.tenant.slice(4);
      const chat = `oc_updates_${t}`;
      const repo = stood.watchedRepo(`e2e/updates-${t}`);
      const admin = { authorization: `Bearer ${vars.ADMIN_KEY}`, "content-type": "application/json" };
      // (Every hour of every day, so the run does not wait for a working day.)
      const hours = await local(`${base}/v1/admin/tenants/${f.tenant}/watch-hours`, { method: "PUT", headers: admin, body: JSON.stringify({ hours: { zone: "Asia/Shanghai", days: [1, 2, 3, 4, 5, 6, 7], from: 0, to: 24 } }) }).then((r) => r.status);
      const { webhook_secret: secret } = await local(`${base}/v1/admin/tenants/${f.tenant}/github-repos`, { method: "POST", headers: admin, body: JSON.stringify({ repo: repo.full_name }) }).then((r) => r.json());
      const hook = async (event, payload) => {
        const raw = JSON.stringify(payload);
        const signature = `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}`;
        return (await local(`${base}/v1/github/webhook`, { method: "POST", headers: { "content-type": "application/json", "x-github-event": event, "x-github-delivery": randomBytes(8).toString("hex"), "x-hub-signature-256": signature }, body: raw })).status;
      };
      await hook("ping", { zen: "e2e", hook: { id: 1, active: true, events: ["issues", "pull_request", "issue_comment"] }, repository: { id: repo.id, full_name: repo.full_name } });
      const amy = f.someone("amy");
      await amy.says(`${repo.full_name} 有新的 issue 或 PR 在这里提醒一下，评论之类的更新也说`, { chat });
      let watches;
      for (const end = Date.now() + 180_000; !watches && Date.now() < end; await sleep(1_000)) {
        const got = await local(`${base}/v1/admin/feishu-apps/${f.app}/chats/${chat}/watches`, { headers: admin }).then((r) => r.json());
        if (got.watches?.length > 0) watches = got.watches;
      }
      const m = mark();
      const opened = stood.openIssue(repo, `登录页白屏 ${m}`);
      await hook("issues", opened);
      const first = await f.sent((each) => each.to === chat && each.text.includes(m), 120_000);
      // A comment that asks something of the people here: the model is to judge it worth saying.
      const delivered = await hook("issue_comment", stood.comment(repo, opened.issue.number, `已经定位到原因：Safari 17 下缓存失效，修复需要前端同学确认方案 ${m}`));
      const reply = await f.sent((each) => each.to.startsWith("reply:") && each.text.includes(`/issues/${opened.issue.number}`), 300_000);
      const brain = await local(`${base}/v1/admin/scopes/${encodeURIComponent(`${f.tenant}:chat:${chat}`)}`, { headers: admin }).then((r) => r.json()).catch(() => ({}));
      return { watch_updates: brain.watch_updates, ok: hours === 200 && Boolean(watches) && Boolean(first) && delivered === 202 && Boolean(reply), hours, watched: watches?.map((each) => `${each.repo}:${each.kind}:${each.status}`), first: first?.text, delivered, reply: reply?.text, under: reply?.to };
    },
  },
  // #223: a group chat asks to watch a repository whose GitHub word reaches here only through the App, while the App is
  // not yet sent its issues and pull_request events. The watch waits; the chat is told what is missing and who can turn
  // it on; whoever runs the service is sent a card; once the events are ticked (and GitHub says the installation
  // changed), the chat is told the watch started, and an issue opened then is said there.
  "repo-watch-missing-events": {
    needs: [],
    stood: true,
    app: true,
    sandbox: false,
    async run(base, stood) {
      const f = await feishu(base, stood);
      const t = f.tenant.slice(4);
      const admin = { authorization: `Bearer ${vars.ADMIN_KEY}`, "content-type": "application/json" };
      const installation = String(800000 + Math.floor(Math.random() * 99999));
      await f.installed(installation);
      const chat = `oc_waitwatch_${t}`;
      const repo = stood.watchedRepo(`e2e/waits-${t}`, { installation });
      // The App, as the user's deployment has it: Issues and Pull requests not ticked.
      stood.state.app = { events: ["issue_comment"], permissions: { issues: "write", pull_requests: "write", contents: "write", metadata: "read" } };
      stood.accept(installation, ["issue_comment"]);
      const ops = f.someone("ops");
      await local(`${base}/v1/admin/operator-contacts`, { method: "PUT", headers: admin, body: JSON.stringify({ contacts: [{ connector: "feishu", app_id: f.app, open_id: ops.openId }] }) });
      const hook = async (event, payload) => {
        const raw = JSON.stringify(payload);
        const signature = `sha256=${createHmac("sha256", APP_WEBHOOK_SECRET).update(raw).digest("hex")}`;
        return (await local(`${base}/v1/github/webhook`, { method: "POST", headers: { "content-type": "application/json", "x-github-event": event, "x-github-delivery": randomBytes(8).toString("hex"), "x-hub-signature-256": signature }, body: raw })).status;
      };
      const watches = async () => (await local(`${base}/v1/admin/feishu-apps/${f.app}/chats/${chat}/watches`, { headers: admin }).then((r) => r.json())).watches ?? [];
      const amy = f.someone("amy");
      await amy.says(`${repo.full_name} 有新的 issue 或 PR 就在这里提醒一下`, { chat });
      let waiting;
      for (const end = Date.now() + 180_000; !waiting && Date.now() < end; await sleep(1_000)) {
        const now = await watches();
        if (now.some((each) => each.status === "waiting")) waiting = now;
      }
      // (The card goes out before the chat's words do: the chat is told whoever runs the service was told.)
      const told = await f.sent((each) => each.to === chat && /Issues/.test(each.text) && /已通知部署方/.test(each.text) && /最多等 7 天/.test(each.text), 120_000);
      const card = await f.sent((each) => each.to === ops.openId && each.type === "interactive", 120_000);
      // The events are ticked on the App and accepted on the installation; GitHub says so.
      // (Every event the watch's kinds need, updates' too: each kind waits on its own event, RFC #231 §10.1 d.)
      const all = ["issues", "pull_request", "issue_comment", "pull_request_review", "pull_request_review_comment"];
      stood.state.app = { events: all, permissions: stood.state.app.permissions };
      stood.accept(installation, all);
      const changed = await hook("installation", { action: "new_permissions_accepted", installation: { id: Number(installation) }, sender: { id: 1, login: "e2e-owner" } });
      const started = await f.sent((each) => each.to === chat && /已开始关注/.test(each.text), 120_000);
      const active = await watches();
      const m = mark();
      const delivered = await hook("issues", { ...stood.openIssue(repo, `新问题 ${m}`), installation: { id: Number(installation) } });
      const said = await f.sent((each) => each.to === chat && each.text.includes(m), 120_000);
      const leaked = JSON.stringify(card?.content ?? {}).includes(repo.full_name) || JSON.stringify(card?.content ?? {}).includes(chat);
      const ok = Boolean(waiting) && Boolean(told) && Boolean(card) && !leaked && changed === 202 && Boolean(started) && active.every((each) => each.status === "active") && delivered === 202 && Boolean(said);
      return { ok, waiting: waiting?.map((each) => `${each.kind}:${each.status}`), told: told?.text, card: Boolean(card), card_names_nothing: !leaked, changed, started: started?.text, active: active.map((each) => `${each.kind}:${each.status}`), delivered, said: said?.text };
    },
  },
  // Vertical MVP & 8-gate quantitative evaluation (E1–E8) for WORKFLOW_ONTOLOGY.
  "workflow-ontology-mvp": {
    needs: [],
    stood: true,
    app: true,
    sandbox: false,
    customWorker: true,
    async run(_base, stood) {
      return workflowOntologyMvp({ stood, start, feishu, local, vars, mark, sleep });
    },
  },
  // Phase 2 Step 2A: Live-model verification for External MCP Workflow Runner (P2-E1..P2-E5).
  "phase2-mcp-workflow": {
    needs: [],
    stood: true,
    app: true,
    sandbox: false,
    customWorker: true,
    async run(_base, stood) {
      return phase2McpWorkflow({ stood, start, feishu, local, vars, sleep });
    },
  },
  // Real-model verification for group-chat restricted-reply follow-ups, cross-member isolation, and clean approval cards.
  "group-restricted-followup": {
    needs: [],
    stood: true,
    app: true,
    sandbox: false,
    async run(base, stood) {
      return groupRestrictedFollowup({ base, stood, feishu, mark, sleep, waitFor, madeIn });
    },
  },
  // Waiting on outside test applications (see docs/local-runtime-e2e.zh-CN.md): reported as such until they are set up.
  "two-issues": { needs: ["feishu", "github"] },
  "group-context": { needs: ["feishu"] },
};

const have = new Set(["docker", ...(process.env.RYSTIC_PORT ? ["rystic"] : []), ...(process.env.E2E_FEISHU_APP ? ["feishu"] : []), ...(process.env.E2E_GITHUB_REPO ? ["github"] : [])]);
const asked = process.argv.slice(2);
if (asked.some(name => scenarios[name]?.needs.includes("rystic")) && !have.has("rystic")) {
  console.error("Set RYSTIC_PORT to the port of a disposable github-pulls_open_queue simulator.");
  process.exit(2);
}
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
if (stood && asked.length === 1 && asked[0] === "rystic-guidance") stood.vars.GITHUB_CAPABILITY_GUIDANCE = "1";
if (stood && asked.length === 1 && ["rystic-mentions", "rystic-setter-watch", "rystic-guidance"].includes(asked[0]) && process.env.E2E_SCRIPTED_MODEL === "1") {
  Object.assign(stood.vars, { OPENAI_BASE_URL: stood.origin + "/fixture", OPENAI_API_KEY: "fixture-model" });
}
const { base } = runnable.some((name) => !scenarios[name].stood) ? await start() : { base: "" };
const throughStandins = stood && runnable.some((name) => scenarios[name].stood && !scenarios[name].app) ? await start(stood) : { base: "" };
// (Lent through the App's installations, with the sandbox container: a Worker of its own.)
const throughApp = stood && runnable.some((name) => scenarios[name].app && scenarios[name].sandbox !== false && !scenarios[name].customWorker) ? await start(stood, 3, { app: true }) : { base: "" };
// (Through the App, but with no sandbox to start: for scenarios that do no work in one.)
const throughAppAlone = stood && runnable.some((name) => scenarios[name].app && scenarios[name].sandbox === false && !scenarios[name].customWorker) ? await start(stood, 3, { app: true, sandbox: false }) : { base: "" };
for (const name of chosen) {
  const scenario = scenarios[name];
  const missing = scenario.needs.filter((each) => !have.has(each));
  if (!scenario.run || missing.length > 0) {
    console.log(`PENDING ${name}  (needs ${missing.join(", ") || "a scenario"})`);
    continue;
  }
  const began = Date.now();
  try {
    const { ok, ...seen } = scenario.stood ? await scenario.run(scenario.app ? (scenario.sandbox === false ? throughAppAlone.base : throughApp.base) : throughStandins.base, stood) : await scenario.run(base);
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
