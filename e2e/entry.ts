// For local end-to-end runs only, never deployed: the production entry, with every call to Feishu and
// GitHub sent to the stand-ins on this machine (E2E_STANDINS, see e2e/standins.mjs), naming the host it
// was for. Everything else is the real thing under `wrangler dev`: the Worker, its Durable Objects and
// their storage, the webhook's decryption and signature check, the outbox, and the model.
import { env } from "cloudflare:workers";

import main from "../src/index";

export { BrainAgent } from "../src/brain/agent";
export { Registry } from "../src/registry";
export { FeishuGrant } from "../src/connectors/feishu-grant";
export { DoubaoGrant } from "../src/connectors/doubao";
export { GithubGrant } from "../src/connectors/github-grant";
export { FeishuLink } from "../src/connectors/feishu-link";
export { Outbound } from "../src/workers/sandbox/outbound";
export { DirectoryBackupGateway, TaskSandbox } from "../src/workers/sandbox/task";

const STOOD_IN = new Set(["open.feishu.cn", "github.com", "api.github.com"]);
const real = globalThis.fetch;
globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  const standins = (env as { E2E_STANDINS?: string }).E2E_STANDINS;
  if (!standins || !STOOD_IN.has(url.host)) return real(input, init);
  const moved = `${standins}${url.pathname}${url.search}`;
  // (One request, as asked: what `init` says over what the request carries, as fetch itself takes them.)
  const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
  headers.set("x-e2e-host", url.host);
  return input instanceof Request ? real(new Request(moved, input), { ...init, headers }) : real(moved, { ...init, headers });
}) as typeof fetch;

// Seed an existing verified binding in the disposable local Registry. The notification must still
// pass the production GitHub and Feishu checks when it leaves the outbox.
export default {
  ...main,
  async fetch(request: Request, environment: Parameters<typeof main.fetch>[1], ctx: ExecutionContext) {
    if (new URL(request.url).pathname === "/_e2e/verified-group" && request.method === "POST" && (environment as { E2E_STANDINS?: string }).E2E_STANDINS && environment.ADMIN_KEY && request.headers.get("authorization") === "Bearer " + environment.ADMIN_KEY) {
      const data = await request.json() as { tenant: string; chat: string; repo: string; repo_id: number; installation: string; app_id: string; tenant_key: string };
      await environment.REGISTRY.getByName("global").linkChatRepo(data.tenant, data.chat, data.repo, data);
      return Response.json({ ok: true });
    }
    return main.fetch(request, environment, ctx);
  },
};
