import { exports } from "cloudflare:workers";
import { afterEach, beforeEach, expect } from "vitest";
import { APP_ID, chats } from "./feishu-docs-world";

export function useGroupDocuments() {
  const turn = (on: boolean) => (exports as any).default.fetch(new Request(`https://agent.test/v1/admin/feishu-apps/${APP_ID}/oauth`, { method: "POST", headers: { authorization: "Bearer test-admin", "content-type": "application/json" }, body: JSON.stringify({ group_documents: on }) })) as Promise<Response>;
  let groups = 0;
  const chat = (about: { external: boolean; org?: string; botIn?: boolean; mode?: string; fails?: boolean; lapsedOnce?: boolean } = { external: false }) => {
    const id = `oc_g${++groups}`;
    chats.set(id, about);
    return id;
  };
  beforeEach(async () => {
    expect(await (await turn(true)).json()).toMatchObject({ ok: true, group_documents: true });
  });
  afterEach(async () => void (await turn(false)));
  return { turn, chat };
}
