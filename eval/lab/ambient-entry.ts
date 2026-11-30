// Local only, never deployed: the production entry, with every call to Feishu's API sent to a stand-in
// on this machine instead (FEISHU_FAKE_ORIGIN). Everything else is the real thing under `wrangler dev`:
// the Worker runtime, the registry, each scope's Brain and its SQLite, the webhook's decryption and
// signature check, the outbox. Driven by eval/lab/ambient.lab.mjs, which starts the stand-ins (Feishu,
// and a model that answers by rote) and walks listening in a group (#165) through from end to end.
import { env } from "cloudflare:workers";

import main from "../../src/index";

export { BrainAgent } from "../../src/brain/agent";
export { Registry } from "../../src/registry";
export { FeishuGrant } from "../../src/connectors/feishu-grant";
export { DoubaoGrant } from "../../src/connectors/doubao";
export { GithubGrant } from "../../src/connectors/github-grant";
export { FeishuLink } from "../../src/connectors/feishu-link";
export { Outbound } from "../../src/workers/sandbox/outbound";
export { DirectoryBackupGateway, TaskSandbox } from "../../src/workers/sandbox/task";

const FEISHU = "https://open.feishu.cn";
const real = globalThis.fetch;
globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const fake = (env as { FEISHU_FAKE_ORIGIN?: string }).FEISHU_FAKE_ORIGIN;
  if (!fake || !url.startsWith(`${FEISHU}/`)) return real(input, init);
  const moved = `${fake}${url.slice(FEISHU.length)}`;
  return input instanceof Request ? real(new Request(moved, input), init) : real(moved, init);
}) as typeof fetch;

export default main;
