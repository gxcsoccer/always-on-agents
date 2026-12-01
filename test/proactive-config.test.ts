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
