// Listening in a group (#165) against real Feishu: the production entry under `wrangler dev` holds a long
// connection to a test app; a real person (whoever lark-cli is signed in as) writes in a real test group;
// only the model is stood in for (it answers by rote, so the steps come out the same every time).
// It checks what the stand-ins could not: what Feishu really delivers once the app may receive every group
// message, the members list, and the recall event.
//
//   node eval/lab/ambient-real.lab.mjs        (from the repository's root)
//
// Needs, in the git-ignored .dev.vars of this checkout (never printed):
//   FEISHU_TEST_APP_ID, FEISHU_TEST_APP_SECRET   a test app, NOT one in use: one app has one long connection
//   FEISHU_TEST_BOT_OPEN_ID                      that app's bot (from bot/v3/info)
//   FEISHU_TEST_CHAT_ID                          a test group with that bot and the lark-cli user in it
// and lark-cli signed in as a user who is in that group. It writes there as that user, replies to the bot,
// and recalls its own test message (lark-cli asks for that to be confirmed: it is passed --yes, so run this
// only having agreed to that). Not exercised (they would take the bot out or change the group): the bot
// being removed, the group disbanded or made external, and people joining or leaving.
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";

const PORT = 8795;
const B = `http://127.0.0.1:${PORT}`;
const ADMIN = randomBytes(16).toString("hex");
const vars = Object.fromEntries(readFileSync(".dev.vars", "utf8").split("\n").map((line) => line.match(/^\s*([A-Z0-9_]+)\s*=\s*"?(.*?)"?\s*$/)).filter(Boolean).map((m) => [m[1], m[2]]));
for (const name of ["FEISHU_TEST_APP_ID", "FEISHU_TEST_APP_SECRET", "FEISHU_TEST_BOT_OPEN_ID", "FEISHU_TEST_CHAT_ID"]) if (!vars[name]) { console.log(`missing ${name} in .dev.vars`); process.exit(2); }
const APP = vars.FEISHU_TEST_APP_ID;
const BOT = vars.FEISHU_TEST_BOT_OPEN_ID;
const CHAT = vars.FEISHU_TEST_CHAT_ID;
const NONCE = process.env.LAB_MARK ?? randomBytes(3).toString("hex");
// Where an organisation does not let a user's messages be sent through the API (im:message.send_as_user is
// restricted), LAB_MANUAL=1: the person writes each message in the group by hand, as told, and this waits.
const MANUAL = process.env.LAB_MANUAL === "1";
// LAB_SCENARIO=default: recording on by default for the app, checked by the person taking the bot out of the
// test group and adding it back, then the operator turning it off (the card has no off button). Always with backfill off: the app's bot
// may be in other, real groups, and none of them is to be touched.
const SCENARIO = process.env.LAB_SCENARIO ?? "main";

// ---- lark-cli, as the person in the group ----
const lark = (...args) => {
  const out = execFileSync("lark-cli", [...args, "--as", "user", "--format", "json"], { encoding: "utf8" });
  const parsed = JSON.parse(out);
  if (parsed.ok === false) throw new Error(`lark-cli ${args[1]} failed: ${JSON.stringify(parsed.error).slice(0, 300)}`);
  return parsed;
};
const idOf = (value) => JSON.stringify(value).match(/"message_id":"(om_[A-Za-z0-9_-]+)"/)?.[1];
/** In the manual mode: says what to write, and waits until it is there, by the person, in the group. */
async function byHand(instruction, text) {
  console.log(`  → 请在测试群里${instruction}：「${text}」`);
  const written = await until(`the message 「${text}」 to be written`, async () => messages().find((each) => !each.fromBot && each.text.includes(text)), 15 * 60_000);
  return written.id;
}
const say = (text) => (MANUAL ? byHand("发一条消息，不要 @ 机器人", text) : idOf(lark("im", "+messages-send", "--chat-id", CHAT, "--text", text)));
const mention = (text) => (MANUAL ? byHand("@ 机器人发", text) : idOf(lark("im", "+messages-send", "--chat-id", CHAT, "--content", JSON.stringify({ text: `<at user_id="${BOT}"></at> ${text}` }))));
const reply = (to, text) => (MANUAL ? byHand("对机器人刚才那条答复点「回复」（不要开话题，也不要 @），写", text) : idOf(lark("im", "+messages-reply", "--message-id", to, "--text", text)));
const recall = (id) => lark("im", "messages", "delete", "--message-id", id, "--yes");
function messages() {
  const found = [];
  const walk = (value) => { if (Array.isArray(value)) value.forEach(walk); else if (value && typeof value === "object") { if (typeof value.message_id === "string") found.push(value); else Object.values(value).forEach(walk); } };
  walk(lark("im", "+chat-messages-list", "--chat-id", CHAT, "--page-size", "30", "--no-reactions"));
  return found.map((each) => ({ id: each.message_id, text: typeof each.content === "string" ? each.content : JSON.stringify(each.content ?? ""), fromBot: JSON.stringify(each.sender ?? {}).includes('"app"') || JSON.stringify(each.sender ?? {}).includes(APP) }));
}

// ---- the model, by rote ----
const model = { calls: 0 };
const body = (req) => new Promise((resolve) => { let s = ""; req.on("data", (c) => (s += c)); req.on("end", () => resolve(s)); });
const modelServer = createServer(async (req, res) => {
  const asked = JSON.parse(await body(req));
  model.calls += 1;
  const input = asked.input ?? [];
  const call = (name, args) => ({ type: "function_call", id: `fc_${model.calls}`, call_id: `call_${model.calls}`, name, arguments: JSON.stringify(args), status: "completed" });
  const said = (text) => ({ type: "message", role: "assistant", content: [{ type: "output_text", text }] });
  const lastUser = [...input].reverse().find((item) => item.role === "user");
  const userText = typeof lastUser?.content === "string" ? lastUser.content : JSON.stringify(lastUser?.content ?? "");
  const read = input.filter((item) => item.type === "function_call_output").map((each) => { try { return JSON.parse(each.output); } catch { return {}; } }).find((each) => Array.isArray(each.messages));
  let output;
  if (input.some((item) => item.type === "function_call" && item.name === "send_message")) output = [said("")];
  else if (read) output = [call("send_message", { text: `刚才说的是：${read.messages.map((each) => each.text).join(" / ") || "（没有读到）"}`, notify: null })];
  else if (userText.includes("改到周五")) output = [call("send_message", { text: `好的，记下了：改到周五（${NONCE}）`, notify: null })];
  else if (userText.includes("刚才") && asked.tools.some((tool) => tool.name === "read_side_chat")) output = [call("read_side_chat", { query: null, before: null, limit: null })];
  else output = [said("")];
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ status: "completed", output, usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } }));
});

const admin = async (method, path, payload) => {
  const response = await fetch(`${B}/v1/admin/${path}`, { method, headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" }, ...(payload ? { body: JSON.stringify(payload) } : {}) });
  return { status: response.status, body: await response.json().catch(() => ({})) };
};
const scopeName = () => `lab:chat:${CHAT}`;
const scope = async () => (await admin("GET", `scopes/${encodeURIComponent(scopeName())}`)).body;
async function until(what, check, ms = 45_000) {
  const start = Date.now();
  for (;;) {
    const value = await check().catch(() => undefined);
    if (value) return value;
    if (Date.now() - start > ms) throw new Error(`timed out waiting for: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
}
let failures = 0;
const step = (name, ok, detail) => { console.log(`${ok ? "✓" : "✗"} ${name}${ok || detail === undefined ? "" : `\n    ${JSON.stringify(detail).slice(0, 800)}`}`); if (!ok) failures += 1; };

const modelPort = await new Promise((resolve) => modelServer.listen(0, "127.0.0.1", () => resolve(modelServer.address().port)));
const dev = spawn("npx", ["wrangler", "dev", "--port", String(PORT), "--local", "--enable-containers=false", "--persist-to", `.wrangler/ambient-real-${Date.now()}`, "--var", `ADMIN_KEY:${ADMIN}`, "--var", "OPENAI_API_KEY:lab", "--var", `OPENAI_BASE_URL:http://127.0.0.1:${modelPort}/v1`], { stdio: ["ignore", "pipe", "pipe"] });
let devLog = "";
dev.stdout.on("data", (c) => (devLog += c));
dev.stderr.on("data", (c) => (devLog += c));

try {
  await until("wrangler dev", async () => (await fetch(`${B}/v1/admin/scopes`, { headers: { authorization: `Bearer ${ADMIN}` } })).status === 200, 90_000);
  console.log(`wrangler dev is up; test group ${CHAT}; this run's mark ${NONCE}\n`);

  await admin("POST", "tenants", { id: "lab", name: "Lab" });
  const registered = await admin("POST", "tenants/lab/feishu-apps", { app_id: APP, app_secret: vars.FEISHU_TEST_APP_SECRET, bot_open_id: BOT, transport: "long_connection" });
  step("registers the test app on a long connection", registered.status === 200, registered.body);
  const link = await until("the long connection", async () => (await admin("GET", `feishu-links/${APP}`)).body.connected === true && (await admin("GET", `feishu-links/${APP}`)).body);
  step("connects to Feishu", Boolean(link));

  if (SCENARIO === "default") {
    const made = await admin("POST", `feishu-apps/${APP}/ambient`, { allowed: true, default_on: true, backfill: false, announce: true });
    step("makes recording the default for the app, touching no group the bot is in already", made.status === 200 && made.body.default_on === true && made.body.turned_on === 0, made.body);
    console.log("  → 请把机器人移出测试群，再把它拉回来（群设置 → 群机器人）");
    const on = await until("recording to be turned on as the bot is added back", async () => { const got = (await admin("GET", `feishu-apps/${APP}/chats/${CHAT}/ambient`)).body; return got.on === true && got; }, 15 * 60_000);
    step("turns it on by itself as the bot is added to the group", on.by === "(default)", on);
    const card = await until("the card in the group", async () => messages().find((each) => each.fromBot && /群聊记录已开启|Recording is on/.test(each.text)));
    step("tells the group on a card, with no off button", Boolean(card) && !/record_off/.test(card.text), card);
    const off = await admin("POST", `feishu-apps/${APP}/chats/${CHAT}/ambient`, { on: false });
    step("the operator turns it off", off.status === 200, off.body);
    const said = await until("the group to be told it is off", async () => messages().find((each) => each.fromBot && /群聊记录已关闭|Recording is off/.test(each.text)));
    step("and the group is told so", Boolean(said));
    throw Object.assign(new Error("done"), { done: true });
  }
  step("lets the app listen", (await admin("POST", `feishu-apps/${APP}/ambient`, { allowed: true, announce: true })).status === 200);
  const on = await admin("POST", `feishu-apps/${APP}/chats/${CHAT}/ambient`, { on: true, retention_hours: 1 });
  step("turns listening on: Feishu says the group is the organisation's own, the bot is in it, and lists its members", on.status === 200 && on.body.members > 0, on.body);
  if (on.status !== 200) throw new Error("listening could not be turned on; nothing further can be checked");
  const announced = await until("the announcement in the group", async () => messages().find((each) => /群聊记录已开启|Recording is on/.test(each.text)));
  step("the group is told, in fixed words", Boolean(announced));

  const before = (await scope()).heard?.with_words ?? 0;
  const heardId = await say(`记录验证 ${NONCE}：评审改到周四下午三点`);
  const heard = await until("Feishu to deliver a message that does not mention the bot", async () => ((await scope()).heard?.with_words ?? 0) > before && (await scope()).heard);
  step("Feishu delivers a message that does not mention the bot, and it is kept apart", Boolean(heard) && (await scope()).inbox?.pending === 0, heard);

  await mention("刚才评审改到什么时候了？");
  const answer = await until("the answer", async () => messages().find((each) => each.fromBot && each.text.includes("刚才说的是") && each.text.includes(NONCE)));
  step("reads back what was heard and answers from it", Boolean(answer), answer);

  await reply(answer.id, "不对，改到周五了");
  const followed = await until("the answer to a reply without a mention", async () => messages().find((each) => each.fromBot && each.text.includes(`改到周五（${NONCE}）`)));
  step("takes a reply to its answer, without a mention, as addressed", Boolean(followed));

  const words = (await scope()).heard?.with_words;
  recall(heardId);
  const emptied = await until("Feishu to say the message was taken back", async () => ((await scope()).heard?.with_words ?? 0) < words && (await scope()).heard);
  step("Feishu's recall event empties the message", Boolean(emptied), emptied);

  const calls = model.calls;
  await mention("关闭群聊记录");
  const adminOnly = await until("the fixed answer", async () => messages().find((each) => each.fromBot && each.text.includes("只能由管理员在后台关闭")));
  step("the fixed words are answered that only an admin can, with no model called, and it stays on", Boolean(adminOnly) && model.calls === calls && (await admin("GET", `feishu-apps/${APP}/chats/${CHAT}/ambient`)).body.on === true, { calls: model.calls, before: calls });
  step("the operator turns it off", (await admin("POST", `feishu-apps/${APP}/chats/${CHAT}/ambient`, { on: false })).status === 200);
  const registeredOff = await admin("GET", `feishu-apps/${APP}/chats/${CHAT}/ambient`);
  step("off in the registry", registeredOff.body.on === false, registeredOff.body);

  const afterOff = (await scope()).heard;
  await say(`记录验证 ${NONCE}：关了之后的话`);
  await new Promise((resolve) => setTimeout(resolve, 10_000));
  step("keeps nothing said after it was turned off", (await scope()).heard?.heard === afterOff?.heard, { before: afterOff, after: (await scope()).heard });
  const linkAfter = (await admin("GET", `feishu-links/${APP}`)).body;
  console.log(`\nlong connection: ${JSON.stringify({ events: linkAfter.events, ignored: linkAfter.ignored, failures: linkAfter.failures, trouble: linkAfter.trouble ?? null })}`);
} catch (err) {
  if (err.done) {
    const linkAfter = (await admin("GET", `feishu-links/${APP}`)).body;
    console.log(`\nlong connection: ${JSON.stringify({ events: linkAfter.events, ignored: linkAfter.ignored, failures: linkAfter.failures, trouble: linkAfter.trouble ?? null })}`);
  } else {
  failures += 1;
  console.log(`✗ ${err.message}\n--- wrangler dev said (last 3000 characters; no secret is printed by it) ---\n${devLog.slice(-3000)}`);
  }
} finally {
  // Listening is left off and the app is not kept connected after this: the local state goes with wrangler dev.
  dev.kill("SIGTERM");
  modelServer.close();
}
console.log(failures === 0 ? "\nall steps held" : `\n${failures} step(s) did not hold`);
process.exit(failures === 0 ? 0 : 1);
