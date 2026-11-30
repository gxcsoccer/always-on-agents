// Listening in a group (#165), walked through from end to end under `wrangler dev`, on this machine and
// with nothing real but the Worker runtime: Feishu and the model are stand-ins started here. No keys and
// no Docker are needed (containers are turned off: no sandbox work is asked for).
//
//   node eval/lab/ambient.lab.mjs            (from the repository's root; exits 0 when every step held)
//
// What it does, as an operator and the people of one group would:
//   1. registers a Feishu app (webhook, encrypted and signed), lets it listen, turns listening on in a chat
//   2. the chat is told, in fixed words; Bob says something there without mentioning the agent
//   3. it is kept apart: nothing waits in the inbox, no model is called
//   4. Ann mentions the agent and asks what was just said: the model reads it back and answers
//   4b. Bob replies to that answer without mentioning the agent: taken as addressed, and answered
//   5. Bob takes his message back: its words are gone
//   6. Ann says "关闭群聊记录": off in the registry and in the chat, answered in fixed words, no model called
//   7. what Bob says after that is not kept
//   8. the operator makes it the default; the bot is added to another group: on there by itself, on a card
//   9. Bob presses the card's off button: off there
import { spawn } from "node:child_process";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";

const PORT = 8796;
const B = `http://127.0.0.1:${PORT}`;
const ADMIN = "lab-admin-key";
const APP = "cli_lab_ambient";
const ENCRYPT = "lab-encrypt-key";
const CHAT = "oc_lab_room";
const SCOPE = `acme:chat:${CHAT}`;

const body = (req) => new Promise((resolve) => { let s = ""; req.on("data", (c) => (s += c)); req.on("end", () => resolve(s)); });
const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
const json = (res, value, status = 200) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };

// ---- Feishu, as far as this asks of it: the app's token, the chat, its members, messages sent and reactions ----
const feishu = { sent: [], asked: [] };
let sentCount = 0;
const feishuServer = createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  const raw = await body(req);
  feishu.asked.push(`${req.method} ${url.pathname}`);
  const path = url.pathname.replace(/^\/open-apis/, "");
  if (path === "/auth/v3/tenant_access_token/internal") return json(res, { code: 0, tenant_access_token: "t-lab", expire: 7200 });
  if (path === "/im/v1/chats") return json(res, { code: 0, data: { items: [], has_more: false } });
  if (/^\/im\/v1\/chats\/oc_[^/]+\/members\/is_in_chat$/.test(path)) return json(res, { code: 0, data: { is_in_chat: true } });
  if (/^\/im\/v1\/chats\/oc_[^/]+\/members$/.test(path)) return json(res, { code: 0, data: { items: ["ou_ann", "ou_bob"].map((id) => ({ member_id: id, member_id_type: "open_id", name: id, tenant_key: "tk" })), has_more: false } });
  if (/^\/im\/v1\/chats\/oc_[^/]+$/.test(path)) return json(res, { code: 0, data: { external: false, tenant_key: "tk", chat_mode: "group", chat_status: "normal" } });
  if (/\/reactions(\/|$)/.test(path)) return json(res, { code: 0, data: { reaction_id: "r_lab" } });
  if (req.method === "POST" && /^\/im\/v1\/messages(\/[^/]+\/reply)?$/.test(path)) {
    const sent = JSON.parse(raw || "{}");
    feishu.sent.push({ path, chat: sent.receive_id, type: sent.msg_type, text: (() => { try { return JSON.parse(sent.content ?? "{}").text ?? sent.content; } catch { return sent.content; } })() });
    return json(res, { code: 0, data: { message_id: `om_sent_${++sentCount}` } });
  }
  if (req.method === "GET" && /^\/im\/v1\/messages\/[^/]+$/.test(path)) return json(res, { code: 230011, msg: "not found" }, 400);
  return json(res, { code: 1, msg: `not stood in for: ${req.method} ${path}` }, 404);
});

// ---- the model: asked what was just said, it reads it back and says so; otherwise it stays quiet ----
const model = { calls: 0 };
const modelServer = createServer(async (req, res) => {
  const asked = JSON.parse(await body(req));
  model.calls += 1;
  const input = asked.input ?? [];
  const outputs = input.filter((item) => item.type === "function_call_output");
  const call = (name, args) => ({ type: "function_call", id: `fc_${model.calls}`, call_id: `call_${model.calls}`, name, arguments: JSON.stringify(args), status: "completed" });
  const say = (text) => ({ type: "message", role: "assistant", content: [{ type: "output_text", text }] });
  const lastUser = [...input].reverse().find((item) => item.role === "user");
  const userText = typeof lastUser?.content === "string" ? lastUser.content : JSON.stringify(lastUser?.content ?? "");
  const read = outputs.map((each) => { try { return JSON.parse(each.output); } catch { return {}; } }).find((each) => Array.isArray(each.messages));
  const sentAlready = input.some((item) => item.type === "function_call" && item.name === "send_message");
  let output;
  if (sentAlready) output = [say("")];
  else if (read) output = [call("send_message", { text: `刚才说的是：${read.messages.map((each) => each.text).join(" / ")}`, notify: null })];
  else if (userText.includes("改到周五")) output = [call("send_message", { text: "好的，记下了：改到周五", notify: null })];
  else if (userText.includes("刚才") && asked.tools.some((tool) => tool.name === "read_side_chat")) output = [call("read_side_chat", { query: null, before: null, limit: null })];
  else output = [say("")];
  json(res, { status: "completed", output, usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } });
});

// ---- Feishu's webhook delivery: encrypted with the app's key, signed over the body as sent ----
function encrypted(event) {
  const key = createHash("sha256").update(ENCRYPT).digest();
  const iv = randomBytes(16);
  const cipher = createCipheriv("aes-256-cbc", key, iv);
  return JSON.stringify({ encrypt: Buffer.concat([iv, cipher.update(JSON.stringify(event), "utf8"), cipher.final()]).toString("base64") });
}
async function deliver(type, event) {
  const raw = encrypted({ schema: "2.0", header: { event_id: `ev_${randomBytes(6).toString("hex")}`, event_type: type, app_id: APP, tenant_key: "tk", create_time: String(Date.now()) }, event });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const nonce = randomBytes(8).toString("hex");
  const signature = createHash("sha256").update(timestamp + nonce + ENCRYPT + raw).digest("hex");
  const response = await fetch(`${B}/v1/feishu/events/${APP}`, { method: "POST", headers: { "content-type": "application/json", "x-lark-request-timestamp": timestamp, "x-lark-request-nonce": nonce, "x-lark-signature": signature }, body: raw });
  return { status: response.status, body: await response.json().catch(() => ({})) };
}
let messageCount = 0;
const groupMessage = (from, text, { mention = false, id = `om_lab_${++messageCount}`, parent } = {}) => ({
  sender: { sender_type: "user", tenant_key: "tk", sender_id: { open_id: from } },
  message: { message_id: id, chat_id: CHAT, chat_type: "group", message_type: "text", ...(parent ? { parent_id: parent, root_id: parent } : {}), create_time: String(Date.now()), content: JSON.stringify({ text: mention ? `@_user_1 ${text}` : text }), mentions: mention ? [{ key: "@_user_1", id: { open_id: "ou_lab_bot" }, name: "Agent", mentioned_type: "bot" }] : [] },
});

const admin = async (method, path, payload) => {
  const response = await fetch(`${B}/v1/admin/${path}`, { method, headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" }, ...(payload ? { body: JSON.stringify(payload) } : {}) });
  return { status: response.status, body: await response.json().catch(() => ({})) };
};
const scope = async () => (await admin("GET", `scopes/${SCOPE}`)).body;
async function until(what, check, ms = 20_000) {
  const start = Date.now();
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() - start > ms) throw new Error(`timed out waiting for: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

let failures = 0;
function step(name, ok, detail) {
  console.log(`${ok ? "✓" : "✗"} ${name}${ok || detail === undefined ? "" : `\n    ${JSON.stringify(detail).slice(0, 600)}`}`);
  if (!ok) failures += 1;
}

const feishuPort = await listen(feishuServer);
const modelPort = await listen(modelServer);
const config = readFileSync("wrangler.jsonc", "utf8").replace(/"main":\s*"src\/index\.ts"/, '"main": "eval/lab/ambient-entry.ts"').replace(/"name":\s*"always-on-agent"/, '"name": "always-on-agent-ambient-lab"');
writeFileSync("wrangler.ambient-lab.jsonc", config);
const vars = { ADMIN_KEY: ADMIN, OPENAI_API_KEY: "lab", OPENAI_BASE_URL: `http://127.0.0.1:${modelPort}/v1`, FEISHU_FAKE_ORIGIN: `http://127.0.0.1:${feishuPort}` };
const dev = spawn("npx", ["wrangler", "dev", "-c", "wrangler.ambient-lab.jsonc", "--port", String(PORT), "--local", "--enable-containers=false", "--persist-to", `.wrangler/ambient-lab-${Date.now()}`, ...Object.entries(vars).flatMap(([k, v]) => ["--var", `${k}:${v}`])], { stdio: ["ignore", "pipe", "pipe"] });
let devLog = "";
dev.stdout.on("data", (chunk) => (devLog += chunk));
dev.stderr.on("data", (chunk) => (devLog += chunk));
const stop = () => { dev.kill("SIGTERM"); feishuServer.close(); modelServer.close(); rmSync("wrangler.ambient-lab.jsonc", { force: true }); };

try {
  await until("wrangler dev to be ready", async () => (await fetch(`${B}/v1/admin/scopes`, { headers: { authorization: `Bearer ${ADMIN}` } }).then((r) => r.status === 200).catch(() => false)), 90_000);
  console.log(`wrangler dev is up on ${B} (Feishu stand-in :${feishuPort}, model stand-in :${modelPort})\n`);

  // 1. An operator registers the app, lets it listen, and turns listening on in the chat.
  await admin("POST", "tenants", { id: "acme", name: "Acme" });
  step("registers the app", (await admin("POST", "tenants/acme/feishu-apps", { app_id: APP, app_secret: "s", encrypt_key: ENCRYPT, bot_open_id: "ou_lab_bot", transport: "webhook" })).status === 200);
  step("lets the app listen", (await admin("POST", `feishu-apps/${APP}/ambient`, { allowed: true, announce: true })).status === 200);
  const on = await admin("POST", `feishu-apps/${APP}/chats/${CHAT}/ambient`, { on: true, retention_hours: 24 });
  step("turns listening on in the chat, having listed its members", on.status === 200 && on.body.gen === 1 && on.body.members === 2, on);

  // 2. The chat is told, in fixed words.
  const told = await until("the chat to be told", async () => feishu.sent.find((each) => /stop recording|关闭群聊记录/.test(each.text ?? "")));
  step("tells the chat that listening is on, for how long, and how to turn it off", /24/.test(told.text), told);

  // 3. Bob says something without mentioning the agent: kept apart, nothing waits, no model is called.
  const heard = await deliver("im.message.receive_v1", groupMessage("ou_bob", "评审改到周四下午三点", { id: "om_bob_1" }));
  step("the webhook takes the message", heard.status === 200 && heard.body.heard === true, heard);
  const afterHeard = await scope();
  step("keeps it apart: one heard, nothing in the inbox, no model called", afterHeard.heard?.with_words === 1 && afterHeard.inbox?.pending === 0 && model.calls === 0, { heard: afterHeard.heard, inbox: afterHeard.inbox, model: model.calls });

  // 4. Ann mentions the agent and asks what was just said.
  await deliver("im.message.receive_v1", groupMessage("ou_ann", "刚才评审改到什么时候了？", { mention: true }));
  const answer = await until("the answer", async () => feishu.sent.find((each) => /刚才说的是/.test(each.text ?? "")));
  step("reads back what was heard and answers from it", /周四下午三点/.test(answer.text), answer);
  const items = JSON.stringify(await scope());
  step("keeps nothing of what was read once the run is over (as shown to an operator)", !items.includes("周四下午三点"), undefined);

  // 4b. Bob replies to that answer without mentioning the agent: it is one of its own answers, so the reply is for it.
  const answerId = `om_sent_${feishu.sent.indexOf(answer) + 1}`;
  const replied = await deliver("im.message.receive_v1", groupMessage("ou_bob", "不对，改到周五了", { parent: answerId }));
  step("takes a reply to one of its answers as addressed", replied.body.addressed === true, replied.body);
  const followed = await until("the answer to the reply", async () => feishu.sent.find((each) => /改到周五/.test(each.text ?? "")));
  step("answers it, as a reply to that message", /\/reply$/.test(followed.path), followed);
  // A reply to someone else's message, without a mention, is only heard.
  const aside = await deliver("im.message.receive_v1", groupMessage("ou_ann", "好", { parent: "om_bob_1" }));
  step("only hears a reply to someone else's message", aside.body.heard === true, aside.body);

  // 5. Bob takes his message back.
  await deliver("im.message.recalled_v1", { message_id: "om_bob_1", chat_id: CHAT, recall_time: String(Date.now()), recall_type: "message_owner" });
  // (Ann's "好" stays: only Bob's own message was taken back.)
  step("empties a message that was taken back, and only that one", (await scope()).heard?.with_words === 1, (await scope()).heard);

  // 6. Ann turns it off with the fixed words: no model.
  const callsBefore = model.calls;
  await deliver("im.message.receive_v1", groupMessage("ou_ann", "关闭群聊记录", { mention: true }));
  const off = await until("the off answer", async () => feishu.sent.find((each) => /群聊记录已关闭/.test(each.text ?? "")));
  step("answers the fixed words in fixed words", Boolean(off));
  step("calls no model for them", model.calls === callsBefore, { calls: model.calls, before: callsBefore });
  const registered = await admin("GET", `feishu-apps/${APP}/chats/${CHAT}/ambient`);
  step("is off in the registry, under a new generation", registered.body.on === false && registered.body.gen === 2, registered.body);

  // 7. What Bob says after that is not kept.
  const later = await deliver("im.message.receive_v1", groupMessage("ou_bob", "那就这么定了"));
  const afterOff = await scope();
  step("keeps nothing said after it was turned off", afterOff.heard?.heard === 2 && afterOff.heard?.with_words === 0 && later.body.heard !== true, { later: later.body, heard: afterOff.heard });

  // 8. The operator makes recording the default for the app; the bot is then added to another group.
  const OTHER = "oc_lab_other";
  const defaulted = await admin("POST", `feishu-apps/${APP}/ambient`, { allowed: true, default_on: true });
  step("makes recording the default for the app", defaulted.status === 200 && defaulted.body.default_on === true, defaulted.body);
  await deliver("im.chat.member.bot.added_v1", { chat_id: OTHER, operator_id: { open_id: "ou_ann" } });
  const other = await admin("GET", `feishu-apps/${APP}/chats/${OTHER}/ambient`);
  step("turns it on by itself in a group the bot is added to", other.body.on === true && other.body.by === "(default)", other.body);
  const card = feishu.sent.find((each) => each.chat === OTHER && each.type === "interactive");
  step("tells that group on a card with an off button", Boolean(card) && /record_off/.test(card.text), card);

  // 9. Bob presses the card's off button.
  const word = JSON.parse(card.text).elements.flatMap((each) => each.actions ?? []).find((each) => each.value?.aoa === "record_off").value;
  const pressed = await deliver("card.action.trigger", { operator: { open_id: "ou_bob", tenant_key: "tk" }, action: { value: word }, context: { open_chat_id: OTHER } });
  step("the button turns it off for a member, and says so", /已关闭/.test(pressed.body.toast?.content ?? ""), pressed.body);
  step("off in the registry", (await admin("GET", `feishu-apps/${APP}/chats/${OTHER}/ambient`)).body.on === false);
} catch (err) {
  failures += 1;
  console.log(`✗ ${err.message}\n--- wrangler dev said (last 3000 characters) ---\n${devLog.slice(-3000)}`);
} finally {
  stop();
}
console.log(failures === 0 ? "\nall steps held" : `\n${failures} step(s) did not hold`);
process.exit(failures === 0 ? 0 : 1);
