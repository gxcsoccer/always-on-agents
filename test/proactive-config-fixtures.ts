import { env } from "cloudflare:workers";
import { feishuConnector } from "../src/connectors/feishu";

export const registry = () => (env as any).REGISTRY.getByName("global");
export const admin = async (method: string, path: string[], body: Record<string, unknown> = {}) => (await feishuConnector.admin!({ method, path, url: new URL("https://agent.test/"), body: async () => body }, env as any))!;
let made = 0;

/** An app that may record, and a chat of it where recording is on. */
export async function recorded() {
  const n = ++made;
  const app = `cli_speak${n}`;
  const chat = `oc_speak${n}`;
  await registry().createTenant("acme", "Acme");
  await registry().setFeishuApp("acme", { app_id: app, app_secret: "s", encrypt_key: "k", bot_open_id: "ou_bot" });
  await registry().setFeishuAmbient(app, true);
  const on = await registry().enableChatAmbient(app, chat, "(operator)");
  return { app, chat, on };
}
