/**
 * How proactive replies are set for a group where recording is on (#165 step 2, docs/design/proactive-reply.zh-CN.md §3):
 * only from the admin side, on by default, with a scope; what is in force is read from the registry where it is used.
 */
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import { feishuConnector } from "../src/connectors/feishu";

const registry = () => (env as any).REGISTRY.getByName("global");
const admin = async (method: string, path: string[], body: Record<string, unknown> = {}) => (await feishuConnector.admin!({ method, path, url: new URL("https://agent.test/"), body: async () => body }, env as any))!;
let made = 0;

/** An app that may record, and a chat of it where recording is on. */
async function recorded() {
  const n = ++made;
  const app = `cli_speak${n}`;
  const chat = `oc_speak${n}`;
  await registry().createTenant("acme", "Acme");
  await registry().setFeishuApp("acme", { app_id: app, app_secret: "s", encrypt_key: "k", bot_open_id: "ou_bot" });
  await registry().setFeishuAmbient(app, true);
  const on = await registry().enableChatAmbient(app, chat, "(operator)");
  return { app, chat, on };
}

describe("proactive replies, as set from the admin side", () => {
  it("are on by default where recording is, with the built-in scope, from when recording was turned on", async () => {
    const { app, chat, on } = await recorded();
    expect(await registry().ambientConfig(app, chat)).toMatchObject({ on: true, gen: on.gen, speak: true, goal: null, since: on.at });
  });

  it("are off where recording is, and say nothing of a chat recording was never turned on in", async () => {
    const { app, chat } = await recorded();
    await registry().disableChatAmbient(app, chat);
    expect(await registry().ambientConfig(app, chat)).toMatchObject({ on: false, speak: false });
    expect(await registry().ambientConfig(app, "oc_never")).toBeNull();
  });

  it("are turned off and on again for one chat, or left to the app, each change a new version, and on again only from then", async () => {
    const { app, chat, on } = await recorded();
    const first = await registry().ambientConfig(app, chat);
    const off = await admin("POST", ["feishu-apps", app, "chats", chat, "ambient"], { speak: false });
    expect(off.status).toBe(200);
    const offNow = await registry().ambientConfig(app, chat);
    expect(offNow).toMatchObject({ speak: false });
    expect(offNow.version).not.toBe(first.version);
    // (Recording itself is left as it was.)
    expect(await registry().chatAmbient(app, chat)).toMatchObject({ on: true, gen: on.gen });
    const before = Date.now();
    expect((await admin("POST", ["feishu-apps", app, "chats", chat, "ambient"], { speak: null })).status).toBe(200);
    const inherited = await registry().ambientConfig(app, chat);
    expect(inherited).toMatchObject({ speak: true });
    expect(inherited.since).toBeGreaterThanOrEqual(before);
    expect(inherited.version).not.toBe(offNow.version);
  });

  it("follow the app's default where a chat was not set, and a chat's own setting over it", async () => {
    const { app, chat } = await recorded();
    const other = `${chat}_b`;
    await registry().enableChatAmbient(app, other, "(operator)");
    await admin("POST", ["feishu-apps", app, "chats", other, "ambient"], { speak: true });
    const set = await admin("POST", ["feishu-apps", app, "ambient"], { speak_default: false });
    expect(set.status).toBe(200);
    expect(await registry().ambientConfig(app, chat)).toMatchObject({ speak: false });
    expect(await registry().ambientConfig(app, other)).toMatchObject({ speak: true });
    const before = Date.now();
    await admin("POST", ["feishu-apps", app, "ambient"], { speak_default: true });
    const again = await registry().ambientConfig(app, chat);
    expect(again).toMatchObject({ speak: true });
    expect(again.since).toBeGreaterThanOrEqual(before);
  });

  it("take the app's scope where a chat has none of its own, and a new version as it changes", async () => {
    const { app, chat } = await recorded();
    const was = await registry().ambientConfig(app, chat);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect((await admin("POST", ["feishu-apps", app, "ambient"], { goal: "只回答部署相关的问题" })).status).toBe(200);
    const now = await registry().ambientConfig(app, chat);
    expect(now).toMatchObject({ goal: "只回答部署相关的问题" });
    expect(now.version).not.toBe(was.version);
    // (Changing the scope is not turning it on: from when it was, still.)
    expect(now.since).toBe(was.since);
    expect((await admin("POST", ["feishu-apps", app, "ambient"], { goal: null })).status).toBe(200);
    expect(await registry().ambientConfig(app, chat)).toMatchObject({ goal: null });
  });

  it("are said for a chat on its GET, and refused when given wrong", async () => {
    const { app, chat } = await recorded();
    const got = await (await admin("GET", ["feishu-apps", app, "chats", chat, "ambient"])).json();
    expect(got).toMatchObject({ on: true, speak: true, goal: null });
    expect((await admin("POST", ["feishu-apps", app, "chats", chat, "ambient"], { speak: "yes" })).status).toBe(400);
    expect((await admin("POST", ["feishu-apps", app, "ambient"], { speak_default: "yes" })).status).toBe(400);
    expect((await admin("POST", ["feishu-apps", app, "ambient"], { goal: "x".repeat(501) })).status).toBe(400);
    expect((await admin("POST", ["feishu-apps", app, "ambient"], { goal: 3 })).status).toBe(400);
    expect((await admin("POST", ["feishu-apps", "cli_nobody", "ambient"], { speak_default: false })).status).toBe(404);
    expect((await admin("POST", ["feishu-apps", app, "chats", "oc_never_on", "ambient"], { speak: false })).status).toBe(404);
  });
});

describe("after Codex's review of #196: what is derived changes only where what is in force does", () => {
  it("refuses a body that would both set proactive replies and turn recording on or off, before anything is written", async () => {
    const { app, chat, on } = await recorded();
    const was = await registry().ambientConfig(app, chat);
    expect((await admin("POST", ["feishu-apps", app, "chats", chat, "ambient"], { speak: true, on: false })).status).toBe(400);
    expect((await admin("POST", ["feishu-apps", app, "chats", chat, "ambient"], { speak: false, retention_hours: 2 })).status).toBe(400);
    expect(await registry().chatAmbient(app, chat)).toMatchObject({ on: true, gen: on.gen });
    expect(await registry().ambientConfig(app, chat)).toEqual(was);
  });

  it("keeps since where proactive replies stay on, whichever setting they go by", async () => {
    const { app, chat } = await recorded();
    // (Turned on by the app's default after recording was: from then.)
    await admin("POST", ["feishu-apps", app, "ambient"], { speak_default: false });
    await new Promise((resolve) => setTimeout(resolve, 5));
    await admin("POST", ["feishu-apps", app, "ambient"], { speak_default: true });
    const first = await registry().ambientConfig(app, chat);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await admin("POST", ["feishu-apps", app, "chats", chat, "ambient"], { speak: true });
    expect((await registry().ambientConfig(app, chat)).since).toBe(first.since);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await admin("POST", ["feishu-apps", app, "chats", chat, "ambient"], { speak: null });
    expect((await registry().ambientConfig(app, chat)).since).toBe(first.since);
  });

  it("keeps the version where the same is set again, for the app and for a chat", async () => {
    const { app, chat } = await recorded();
    await admin("POST", ["feishu-apps", app, "ambient"], { goal: "同一个范围" });
    const once = await registry().ambientConfig(app, chat);
    await admin("POST", ["feishu-apps", app, "ambient"], { goal: "同一个范围" });
    await admin("POST", ["feishu-apps", app, "ambient"], { speak_default: true });
    await admin("POST", ["feishu-apps", app, "chats", chat, "ambient"], { speak: true });
    expect((await registry().ambientConfig(app, chat)).version).toBe(once.version);
  });
});

describe("after Codex's second review of #196", () => {
  it("changes nothing derived where recording is off, whatever the chat's own setting is changed to", async () => {
    const { app, chat } = await recorded();
    await admin("POST", ["feishu-apps", app, "chats", chat, "ambient"], { speak: false });
    await registry().disableChatAmbient(app, chat);
    const off = await registry().ambientConfig(app, chat);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await admin("POST", ["feishu-apps", app, "chats", chat, "ambient"], { speak: true });
    const still = await registry().ambientConfig(app, chat);
    expect(still).toMatchObject({ speak: false, version: off.version, since: off.since });
  });
});
