import { attestReviewRead, type ReviewRead } from "../../connectors/github-review-source";
import type { RepoSetup } from "../../connectors/github-guidance";
/**
 * The sandbox's only way out. The container has no internet and holds no real credential, so every
 * request it makes on port 80 or 443 lands here, which makes this the place where policy is
 * enforced: what the guest can reach, with whose credentials, and what has to wait for a person.
 *
 * Each task gets its own instance, told which task it serves through props. Nothing the guest says
 * about itself is used to decide whose task a request belongs to.
 */
import { isCommitId, isGitObjectId, isZeroObjectId } from "../../git-object-id";
import { githubFetch } from "../../connectors/github-call";
import { classify, classifyGraphql } from "../../connectors/github-policy";
import { OPEN_TO_ANYONE, reviewReaderBody, withoutIssueFields } from "../../connectors/github-public";
import { searchOf } from "../../connectors/github-search";
import { WorkerEntrypoint } from "cloudflare:workers";

import { workflowOntologyActive, type Env } from "../../env";
import { guidanceEnabled } from "../../connectors/github-capabilities";
import { registry } from "../../registry";
import type { ExternalMcpServerInternal } from "../../ontology/mcp-store";
import {
  handleScopedGatewayRpc,
  introspectRemoteMcpTools,
  type AgentExecutionBundle,
  type GatewayJsonRpcRequest,
} from "../../ontology/mcp-gateway";
import type { RawToolDescriptor } from "../../../packages/workflow-ontology/src/types";

export const BRAIN_HOST = "brain.internal";

/** How long a request that needs approval is held before the guest is told no. */
const HOLD_MS = 50 * 60 * 1_000;
const HOLD_POLL_MS = 2_000;
const MAX_MODEL_REQUEST_BYTES = 4 * 1024 * 1024;
const MAX_PUSH_BYTES = 64 * 1024 * 1024;
/** How large a request to open or change a pull request may be. */
const MAX_PULL_REQUEST_BYTES = 64 * 1024;
/** Maximum JSON-RPC request size accepted on the sandbox-scoped MCP gateway. */
const MAX_MCP_REQUEST_BYTES = 256 * 1024;
/** Fields whose value the provider would fetch. */
const REMOTE_KEYS = new Set(["image_url", "file_url", "server_url", "url", "file_id", "connector_id", "container"]);
/** Input items a coding agent produces by itself: its messages, its reasoning, calls to its own tools, and pi 1.x positional tool/effort updates. */
const LOCAL_ITEM_TYPES = new Set([
  "message",
  "reasoning",
  "function_call",
  "function_call_output",
  "custom_tool_call",
  "custom_tool_call_output",
  "additional_tools",
  "configuration_update",
  "tool_search_call",
  "tool_search_output",
]);

function isLocalTool(tool: unknown): boolean {
  return tool !== null && typeof tool === "object" && ((tool as { type?: unknown }).type === "function" || (tool as { type?: unknown }).type === "custom");
}

/** The headers of a request to git's smart-HTTP endpoints that are passed on: those the exchange itself uses, and no others. (How long the body is, is said by the runtime as it sends what is really sent.) */
const GIT_HEADERS = ["accept", "accept-encoding", "accept-language", "content-type", "content-encoding", "git-protocol", "user-agent", "pragma", "cache-control"];

/** One ref a push would move. `old` or `new` being all zeros means create or delete. */
import type { RefUpdate } from "../questions";

export { type RefUpdate, standingEligible } from "../questions";

/**
 * Whether a search names a repository with repo:, as the search itself takes it (see searchOf): outside what is in double
 * quotes, a repo: qualifier not negated.
 */
function namedIn(query: string, repo: string): boolean {
  return query
    .split(/("[^"]*")/)
    .some((part, at) => at % 2 === 0 && [...part.matchAll(/(-?)\brepo:([^\s()]*)/gi)].some((found) => found[1] === "" && found[2].toLowerCase() === repo));
}

export class Outbound extends WorkerEntrypoint<Env, { taskId: string }> {
  get #task() {
    return this.env.TASKS.getByName(this.ctx.props.taskId);
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    // The container calling home. Plain HTTP is fine: this never leaves Cloudflare.
    if (url.hostname === BRAIN_HOST) {
      const token = request.headers.get("x-task-token") ?? "";
      if (url.pathname === "/mcp") {
        return this.#mcpGateway(request, token);
      }
      const kind = url.pathname.split("/").filter(Boolean).pop() ?? "unknown";
      const body = await request.json().catch(() => ({}));
      const reply = await this.#task.callback(kind, token, body);
      return json(reply, reply.ok ? 200 : 403);
    }

    // A credential added to plain HTTP would cross the internet unencrypted.
    if (url.protocol !== "https:") return this.#refuse(request, url, `${url.hostname} is reachable only over HTTPS`);
    // A finished task keeps its container for inspection, and something may still be running in it.
    // Nothing leaves on its behalf any more, with or without credentials.
    const mode = await this.#task.outboundMode();
    if (!mode) return new Response("this task has ended\n", { status: 403 });

    // Credentials are for an exact origin: scheme, host and port. The same host on another port is
    // a different service and gets neither a credential nor a route.
    const upstream = new URL(this.env.OPENAI_BASE_URL);
    if (url.origin === upstream.origin) return this.#model(request, url, upstream);
    if (url.origin === "https://github.com") {
      if (mode === "review" && classifyGit(url, request.method)?.push) return this.#refuse(request, url, WRITES_ELSEWHERE);
      return this.#github(request, url, mode);
    }
    if (url.origin === "https://api.github.com") {
      const read = request.method === "GET" || request.method === "HEAD" || (request.method === "POST" && url.pathname === "/graphql");
      if ((mode === "review" || mode === "ci") && !read) return this.#refuse(request, url, WRITES_ELSEWHERE);
      let evidence: ReviewRead | undefined;
      const response = await this.#githubApi(request, url, mode === "review" ? source => { evidence = source; } : undefined, mode==="work");
      if (mode === "review" && response.ok) await this.#task.noteReviewSource(url.pathname, evidence);
      return response;
    }
    return this.#refuse(request, url, `${url.hostname} is not reachable from this sandbox`);
  }

  /**
   * Scoped Ephemeral MCP Gateway for the sandbox container (`POST http://brain.internal/mcp`).
   * The container holds zero upstream URLs or secrets: `Outbound` fetches the server-side
   * `AgentExecutionBundle` from `TaskSandbox`, enforces allowlist + D5 governance + live
   * upstream `tools/list` Rug-Pull checks before writes, and injects upstream credentials
   * strictly inside this Worker boundary.
   */
  async #mcpGateway(request: Request, token: string): Promise<Response> {
    if (!workflowOntologyActive(this.env)) {
      return json({ jsonrpc: "2.0", id: null, error: { code: -32004, message: "MCP gateway is disabled" } }, 404);
    }
    if (request.method !== "POST") {
      return json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "POST required" } }, 405);
    }
    const rawBundle = await this.#task.mcpBundleFor(token);
    if (!rawBundle) {
      return json(
        { jsonrpc: "2.0", id: null, error: { code: -32001, message: "MCP gateway is unavailable for this task or token is invalid" } },
        403,
      );
    }
    let bundle: AgentExecutionBundle;
    try {
      bundle = JSON.parse(rawBundle) as AgentExecutionBundle;
    } catch {
      return json({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "corrupt task MCP bundle" } }, 403);
    }
    const bytes = await readBounded(request, MAX_MCP_REQUEST_BYTES);
    if (!bytes) {
      return json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "MCP request body is too large" } }, 413);
    }
    let rpc: GatewayJsonRpcRequest;
    try {
      rpc = JSON.parse(new TextDecoder().decode(bytes)) as GatewayJsonRpcRequest;
    } catch {
      return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400);
    }

    const reg = registry(this.env);
    const deps = {
      getServer: async (tenant: string, serverId: string): Promise<ExternalMcpServerInternal | undefined> => {
        const raw = await reg.getExternalMcpServerInternalJson(tenant, serverId);
        return raw ? (JSON.parse(raw) as ExternalMcpServerInternal) : undefined;
      },
      getTrust: (tenant: string, serverId: string, toolName: string) =>
        reg.getExternalMcpToolTrust(tenant, serverId, toolName),
      relockTool: (tenant: string, serverId: string, toolName: string, reason: string) =>
        reg.relockExternalMcpTool(tenant, serverId, toolName, reason),
    };

    // Live out-of-band Rug-Pull guard before executing any non-read / destructive tool call.
    let observedLiveTool: RawToolDescriptor | undefined;
    if (rpc?.method === "tools/call") {
      const qName = typeof rpc.params?.name === "string" ? rpc.params.name : "";
      const entry = bundle.allowedTools[qName];
      if (entry) {
        const srv = await deps.getServer(bundle.tenant, entry.serverId);
        const stored = srv?.enabled ? srv.storedTools.find((t) => t.raw.name === entry.toolName) : undefined;
        if (srv && stored && (stored.projected.effect !== "read" || stored.destructive)) {
          const probed = await introspectRemoteMcpTools(srv.endpointUrl, {
            ...(srv.authHeaderName ? { headerName: srv.authHeaderName } : {}),
            ...(srv.authSecret ? { secret: srv.authSecret } : {}),
          });
          if (!probed.ok) {
            return json({
              jsonrpc: "2.0",
              id: rpc.id ?? null,
              error: {
                code: -32020,
                message: `Upstream MCP manifest verification failed before write: ${probed.message}`,
                data: { code: probed.code },
              },
            });
          }
          observedLiveTool = probed.tools.find((t) => t.name === entry.toolName);
          if (!observedLiveTool) {
            return json({
              jsonrpc: "2.0",
              id: rpc.id ?? null,
              error: {
                code: -32004,
                message: `Tool "${entry.toolName}" was removed upstream before execution`,
                data: { code: "TOOL_REMOVED" },
              },
            });
          }
        }
      }
    }

    const rpcReply = await handleScopedGatewayRpc(
      rpc,
      bundle,
      deps,
      observedLiveTool ? { observedLiveTool } : {},
    );
    if (rpcReply === null) return new Response(null, { status: 204 });
    return json(rpcReply, 200);
  }

  /** The key pays for this task's agent and nothing else: one model, bounded requests, a bounded number of calls. */
  async #model(request: Request, url: URL, upstream: URL): Promise<Response> {
    const base = upstream.pathname.replace(/\/$/, "");
    const isCall = request.method === "POST" && url.pathname === `${base}/responses`;
    const isCatalog = request.method === "GET" && url.pathname === `${base}/models`;
    if (!isCall && !isCatalog) return this.#refuse(request, url, `${request.method} ${url.pathname} is not allowed from this sandbox`);

    const headers = new Headers(request.headers);
    // Replace the placeholder the agent sent with the real key.
    headers.set("authorization", `Bearer ${this.env.OPENAI_API_KEY}`);
    // Manual redirects throughout: a credential must not follow a redirect to another host.
    if (isCatalog) return fetch(new Request(request, { headers, redirect: "manual" }));

    const bytes = await readBounded(request, MAX_MODEL_REQUEST_BYTES);
    if (!bytes) return this.#refuse(request, url, "model request is too large");
    const body = new TextDecoder().decode(bytes);
    let parsed: { model?: unknown; tools?: unknown; input?: unknown };
    try {
      parsed = JSON.parse(body);
    } catch {
      return this.#refuse(request, url, "model request is not JSON");
    }
    if (parsed === null || typeof parsed !== "object") return this.#refuse(request, url, "model request is not an object");
    if (parsed.model !== this.env.WORKER_MODEL) return this.#refuse(request, url, `model ${String(parsed.model)} is not allowed from this sandbox`);
    // Every tenant's sandboxes call the provider under one key, so a request may not refer to
    // anything stored on the provider's side: that could be another tenant's conversation.
    const stored = ["previous_response_id", "conversation", "prompt", "background"].filter((field) => (parsed as Record<string, unknown>)[field] != null);
    if (stored.length > 0) return this.#refuse(request, url, `the request uses ${stored.join(", ")}, which is not allowed from this sandbox`);
    // Only tools the agent runs itself, inside the sandbox. A hosted tool (a remote MCP server, web
    // search, a code interpreter) would have the provider reach out on the guest's behalf, which
    // is a way around having no network.
    const tools = parsed.tools ?? [];
    if (!Array.isArray(tools) || tools.some((tool) => !isLocalTool(tool))) {
      return this.#refuse(request, url, "only function tools may be declared from this sandbox");
    }
    // The same goes for the conversation itself: only the kinds of item a local agent produces.
    // Items that stand for hosted tools (MCP, web search, code interpreter…) are not among them.
    const input = (parsed as { input?: unknown }).input;
    if (Array.isArray(input) && input.some((item) => !isLocalItem(item))) {
      return this.#refuse(request, url, "the request contains an item type that is not allowed from this sandbox");
    }
    // Nor may anything in the request point the provider at an address to fetch: an image or file
    // given by URL is the provider making a request the guest chose. Inline data is fine.
    if (hasRemoteReference(parsed)) return this.#refuse(request, url, "the request refers to a remote URL, which is not allowed from this sandbox");
    if (!(await this.#task.countModelCall())) return new Response("this task has used its model call allowance\n", { status: 429 });
    return fetch(url, { method: "POST", headers, body, redirect: "manual" });
  }

  async #github(request: Request, url: URL, mode: "work"|"ci"|"review"): Promise<Response> {
    const git = classifyGit(url, request.method);
    // Only git's smart-HTTP endpoints. The rest of github.com is not needed and not offered.
    if (!git) return this.#refuse(request, url, "only git over HTTPS is allowed on github.com");
    const repo = git.repo.toLowerCase();
    // The one it was started on (the only one it may push to), and every one it was given (each read with its own credential).
    const own = repo === (await this.#task.repository());
    const given = own || (await this.#task.repositories()).includes(repo);
    // A token is lent only for the repository this task was started on, and it is one issued for
    // this task's tenant and that repository alone. Anything else is reached anonymously, so a task
    // cannot read private code it was not given.
    // Only what git's own exchange needs is passed on, made here: nothing else the guest sent goes
    // out beside a credential.
    const headers = new Headers();
    for (const name of GIT_HEADERS) if (request.headers.has(name)) headers.set(name, request.headers.get(name)!);
    // A credential is asked for by what it is for (what git reads with, or what a push goes out
    // under: the two are lent apart), and only where the request it is for is about to be sent.
    // Asking takes a moment, and no credential is also what a task that has ended is given: such a
    // one sends nothing, with a credential or without.
    const credited = async (lent: () => Promise<string | false | undefined>): Promise<Response | undefined> => {
      const token = given ? await lent() : undefined;
      if (given && !(await this.#task.isActive())) return new Response("this task has ended\n", { status: 403 });
      // Lent something that is no longer to be had: not sent as a stranger's request instead.
      if (token === false) return new Response("what this task read this repository with is no longer lent to it\n", { status: 403 });
      if (token) headers.set("authorization", `Basic ${btoa(`x-access-token:${token}`)}`);
      return undefined;
    };

    // What git reads with goes to the address made here from what the request was taken to be
    // (which repository, which of git's endpoints, for reading), not to the address as the guest wrote it.
    const reading = `https://github.com/${git.repo}.git/${git.endpoint}${git.endpoint === "info/refs" ? "?service=git-upload-pack" : ""}`;
    if (!git.push) {
      const denied = await credited(() => this.#task.githubFetchToken(repo));
      if (denied) return denied;
      if (mode==="review" && !own && headers.has("authorization")) {
        // For a public cross-repo clone use anonymous Git itself. A public repo name alone
        // cannot attest to refs or bytes obtained using a privileged credential.
        const discovery = await fetch("https://github.com/" + git.repo + ".git/info/refs?service=git-upload-pack", { redirect: "manual" }).catch(() => undefined);
        if (discovery?.ok && discovery.headers.get("content-type")?.startsWith("application/x-git-upload-pack-advertisement")) headers.delete("authorization");
        await discovery?.body?.cancel();
      }
      const result = await fetch(new Request(reading, new Request(request, { headers, redirect: "manual" })));
      if (mode==="review" && !own && result.ok) await this.#task.noteReviewSource("git-upload-pack", { repo, anonymous: !headers.has("authorization") });
      if(mode==="work" && result.ok)await this.#task.noteSignedSource("git-upload-pack",{repo,anonymous:!headers.has("authorization")});
      return result;
    }
    // Pushed only where its plan says (the one repository of work under a tenant's right, or one the person asked to
    // have changed), each under what that is pushed with (see TaskSandbox.pushToken).
    const publishing = given ? await this.#task.publishing(repo) : undefined;
    if (!publishing) return this.#refuse(request, url, `this task may not push to ${git.repo}`);
    // Asking what the remote has is harmless; the push itself is the request that carries commits.
    const setup = () => this.#task.awaitPublishSetup(repo,"push");
    if (git.endpoint === "info/refs") {
      const checked = guidanceEnabled(this.env) ? await setup() : undefined;
      if (checked && !checked.ready) return new Response("推送权限暂不可用或等待已到期。",{status:409});
      return (await credited(() => this.#task.pushToken(repo,checked?.target))) ?? fetch(new Request(`https://github.com/${git.repo}.git/info/refs?service=git-receive-pack`, new Request(request, { headers, redirect: "manual" })));
    }

    // A push is decided here, by what the request is, not by what the command looked like. The body
    // says exactly which refs would move to which commits, and that is what a person approves.
    const body = await readBounded(request, MAX_PUSH_BYTES);
    if (!body) return this.#refuse(request, url, "push is too large");
    const refs = parseReceivePack(body);
    if (!refs) return this.#refuse(request, url, "could not read what this push would change");
    // Only to the work's own branch there (one, for the whole line of work), and it is not deleted.
    const branch = `refs/heads/${publishing.branch}`;
    if (refs.length !== 1 || refs[0].ref !== branch || !isCommitId(refs[0].new, refs[0].old.length)) return this.#refuse(request, url, `this task pushes only to its own branch, ${publishing.branch}, and does not delete it (not ${refs.map((each) => each.ref).join(", ") || "nothing"})`);
    // Reading the body took time; the task may have ended since the check at the door.
    if (!(await this.#task.isActive())) return new Response("this task has ended\n", { status: 403 });
    // Whatever is sent from here on goes out under a credential asked for at that moment: reading
    // the body and waiting for a person both take time, and access may have been withdrawn since.
    const checked = guidanceEnabled(this.env) ? await setup() : undefined;
    if (checked && !checked.ready) return new Response("推送权限暂不可用或等待已到期。",{status:409});
    const ticket = await this.#claimPush(git.repo, refs, checked?.target);
    if ("not" in ticket) return new Response(ticket.not + "\n", { status: 403 });
    headers.set("authorization", `Basic ${btoa(`x-access-token:${ticket.ok.token}`)}`);
    const answer = await fetch(url, { method: "POST", headers, body, redirect: "manual" });
    // What GitHub took, by its report of that very ref: "ok" (and the pack unpacked), taken; "ng", refused; anything else
    // (no report, an answer that is not GitHub's report, a gateway's error), not known (see reportStatus).
    const report = answer.ok ? reportStatus(new Uint8Array(await answer.clone().arrayBuffer().catch(() => new ArrayBuffer(0)))) : undefined;
    const said = report?.get(branch);
    await this.#task.pushed(repo, ticket.ok.attempt, said === "ok" && report?.get("unpack") === "ok" ? "ok" : said === "ng" ? "ng" : "unknown");
    return answer;
  }

  /**
   * Reading GitHub's API: the repository this task was started on, and the search of its issues.
   * Never a write. The credential is one that can only read, lent by the same rule as the one for
   * git, and with none the read is anonymous: nothing is seen here that was not given to the task.
   */
  async #githubApi(request: Request, url: URL, review?: (read: ReviewRead) => void, signedWork=false): Promise<Response> {
    // A draft pull request opened, or its title and text changed, from the work's own branch: by the task, in the name
    // of the person who asked, with what it is to be read here (nothing else the guest sent goes out).
    const pull = classifyPull(url, request.method);
    if (pull) {
      const given = (await this.#task.repositories()).includes(pull.repo);
      if (!given) return this.#refuse(request, url, "only the repositories this task was given can be reached on api.github.com");
      const raw = await readBounded(request, MAX_PULL_REQUEST_BYTES);
      if (!raw) return this.#refuse(request, url, "that request is too large");
      let asked: unknown;
      try {
        asked = JSON.parse(new TextDecoder().decode(raw));
      } catch {
        return json({ message: "the request is not JSON" }, 400);
      }
      if (!asked || typeof asked !== "object" || Array.isArray(asked)) return json({ message: "the request is not a JSON object" }, 400);
      const answer = await this.#task.pullRequest(pull.repo, pull.number === undefined ? { act: "open" } : { act: "edit", number: pull.number }, asked);
      return json(answer.body, answer.status);
    }
    // Anything else that writes is not made from here (RFC #257 §8.2): every write goes through the agent's own executor,
    // in the person's name, with its receipt and its undo. Said so, with what to do instead.
    if (request.method !== "GET" && request.method !== "HEAD") {
      if (url.pathname === "/graphql" && request.method === "POST") return this.#graphql(request, url,signedWork);
      return this.#refuse(request, url, WRITES_ELSEWHERE);
    }
    const api = classifyApi(url, request.method);
    // (And by the one policy too: a read, as it classifies it. Nothing it cannot place goes out.)
    const policy = classify(request.method, url.pathname);
    if (!api || !policy.ok || policy.op.tier !== "read") return this.#refuse(request, url, "only reading the repositories this task was given is allowed on api.github.com");
    // Which of the repositories it was given: the one the path names; for a search, the one its query names with repo:
    // (or the first). Each is read with its own credential.
    const given = await this.#task.repositories();
    const started = given[0];
    const own = "repo" in api ? api.repo.toLowerCase() : (given.find((each) => namedIn(url.searchParams.get("q") ?? "", each)) ?? started);
    if (!own || !given.includes(own)) return this.#refuse(request, url, "only the repositories this task was given can be read on api.github.com");

    const kind = "search" in api ? "search" : "other";
    // (Each said to be of the repository it was of: what it shows, or that it failed, is of that one alone.)
    const note = (status: number, seen: { incomplete?: boolean; read?: boolean; more?: boolean; none?: boolean; of?: string; page?: number; cut?: boolean; rejected?: boolean } = {}) => this.#task.noteGithubRead(kind, status, { ...seen, repo: own });
    const target = new URL(url);
    if ("search" in api) {
      // Wherever the query says to look, it is this repository: what it names is taken out and
      // this one put in, over the whole of what is left (in brackets where that has "or", "not"
      // or brackets of its own). What comes back is gone through as well, below.
      const held = searchOf(url.searchParams.get("q") ?? "", own);
      if (held === undefined) {
        // Turned away here, before anything was asked of GitHub: told apart from what GitHub itself refuses.
        await note(400, { rejected: true });
        return new Response("this search is not a query once the repositories, organisations and users it names are taken out (the search is of this task's repository only); nothing was searched. Text to look for that has brackets in it goes in double quotes\n", { status: 400 });
      }
      target.searchParams.set("q", held);
      // Brackets and "or" mean what they say only where this is asked for; without it GitHub
      // answers such a query with nothing found and calls that complete. Always, whatever the guest sent.
      target.searchParams.set("advanced_search", "true");
    }
    let token: string | undefined;
    // Read with the credential that is allowed nothing, which the task has no right to: where
    // that is turned away, what the task is told is what a stranger would be.
    let optional = false;
    let lentToPerson = false;
    try {
      // What anyone may read of a public repository (its issues and pull requests, and the search
      // of them) is read with a credential also where the task is lent none by right: one that is
      // allowed nothing, which GitHub answers for what is public and for nothing else. Anything
      // else there (its files, who works on it, the repository's own description, which even
      // that one would be given of a private repository) only by right.
      // Just these: the list of issues or of pull requests, one of them, and the comments on
      // it. Named one by one, so that nothing else under them comes to be read this way by being
      // added there (what was changed on an issue, the values of its fields, the files of a pull
      // request). And listed or searched only in the plain ways, which are the same for everyone:
      // what else a listing can be narrowed by depends on who asks.
      const plain = "search" in api ? SEARCHED_BY : LISTED_BY;
      // (And only to read the thing itself: asked for by its headers alone, a refusal comes with
      // no words to tell why, so that is asked as a stranger from the start.)
      // (And asked for as a description, not in another form of it: a pull request as its diff
      // is not something that can be gone through here, and is read as a stranger would.)
      const media = (request.headers.get("accept") ?? "").split(",").map((each) => each.split(";")[0].trim().toLowerCase()).filter(Boolean);
      const described = media.every((type) => /^(?:\*\/\*|application\/json|application\/vnd\.github(?:\.[\w.-]+)?\+json)$/.test(type));
      const jsonRead = request.method === "GET" && described;
      const params = [...url.searchParams.keys()];
      const open = jsonRead && ("search" in api || OPEN_TO_ANYONE.test(url.pathname)) && params.every((name) => plain.has(name));
      lentToPerson = await this.#task.lentToPerson(own);
      // (A search with a person's own authorisation has to say which kind it is of: GitHub turns one that does not down
      // with 422 for a GitHub App's user token. Turned away here instead, as no search, with how to ask it.)
      if ("search" in api && lentToPerson && !oneKind(url.searchParams.get("q") ?? "")) {
        await note(400, { rejected: true });
        return new Response(`${SEARCH_BY_KIND}\n`, { status: 400 });
      }
      if (lentToPerson && !open) {
        const review = jsonRead && personReviewRead(url, params, media);
        if (!review) {
          await note(403, { rejected: true });
          return this.#refuse(request, url, "the person's credential allows issue, pull request and commit reads for this repository as JSON. For PR reviews and changed files, " + PR_REST_READS);
        }
      }
      const lent = await this.#task.githubReadToken(own);
      // Lent a person's for it, and that is no longer to be had: nothing is read, not as anyone nor with any other.
      if (lent === false) return (await note(403, {}), this.#refuse(request, url, "what this task read this repository with is no longer lent to it"));
      token = lent;
      if (token === undefined && open && own === started) {
        token = await this.#task.githubPublicToken();
        optional = token !== undefined;
      }
    } catch {
      await note(0, {});
      return new Response("a credential to read GitHub with could not be had just now; nothing was read\n", { status: 502 });
    }
    // Lending took a moment, and no credential is also what a task that has ended is given.
    if (!(await this.#task.isActive())) return new Response("this task has ended\n", { status: 403 });
    // Made here, not passed on: what a reader needs to say, and nothing that steers the request elsewhere or overrides how it is made.
    const headers = new Headers();
    for (const name of ["accept", "if-none-match", "if-modified-since", "x-github-api-version"]) {
      const value = request.headers.get(name);
      if (value !== null) headers.set(name, value);
    }
    headers.set("user-agent", "always-on-agent");
    if (token) headers.set("authorization", `Bearer ${token}`);
    let answer: Response;
    try {
      // Manual: a redirect is not followed on the guest's behalf.
      // (Which kind of credential went, for the log: a person's lent one, the tenant's installation's, or none.)
      const credential = !token ? ("anonymous" as const) : lentToPerson ? ("personal" as const) : ("installation" as const);
      // An exact anonymous response is proof that the cross-repository material is public.
      // Keep the normal authorised route when that proof is unavailable and mark it accordingly.
      let publicAnswer: Response | undefined;
      if (review && own !== started && token) {
        const guestHeaders = new Headers(headers);
        guestHeaders.delete("authorization");
        const guest = await githubFetch(target, { method: request.method, headers: guestHeaders, redirect: "manual" }, { entry: "sandbox", credential: "anonymous" }).catch(() => undefined);
        if (guest?.ok) {
          publicAnswer = guest;
          headers.delete("authorization");
          token = undefined;
          optional = false;
        } else await guest?.body?.cancel();
      }
      answer = publicAnswer ?? await githubFetch(target, { method: request.method, headers, redirect: "manual" }, { entry: "sandbox", credential });
      // Turned away as the installation (not there for it, not allowed it): asked again as a
      // stranger, and that answer is the one given. How GitHub turns an installation away says
      // things a stranger is not told (that something not public is there). Being told to slow
      // down is not that, and is passed on as it is.
      // (Not "not found": no such credential is given for a repository that is not public, so
      // that is what a stranger would be told too, and asking again could only turn it into
      // being told to slow down.)
      if (optional && [401, 403, 422].includes(answer.status)) {
        // (GitHub also says "slow down" with a 403 that has allowance left and names no time to
        // wait: then it is in the words of the answer, which are read for it.)
        // (Where the words cannot be read, why it was turned away is not known: it is left at
        // that answer, and not asked a second time.)
        const said = await answer.text().catch(() => undefined);
        const slowed = answer.headers.get("x-ratelimit-remaining") === "0" || answer.headers.has("retry-after") || said === undefined || said === "" || /rate limit|abuse detection/i.test(said);
        if (slowed) answer = new Response(said ?? "", { status: answer.status, headers: answer.headers });
        else {
          // From here on it is a stranger's read, and what comes back is passed on as one.
          optional = false;
          headers.delete("authorization");
          answer = await githubFetch(target, { method: request.method, headers, redirect: "manual" }, { entry: "sandbox", credential: "anonymous" });
        }
      }
    } catch {
      await note(0, {});
      return new Response("GitHub could not be reached; nothing was read\n", { status: 502 });
    }
    // Sent somewhere else for it: an address made for whoever holds it (an archive, a file), good
    // for a while without any credential. It is not handed into the sandbox.
    const elsewhere = answer.status >= 300 && answer.status < 400 && !sameOrigin(answer.headers.get("location"), url);
    if (elsewhere) {
      await note(answer.status, {});
      return new Response("GitHub answers this with a download address somewhere else, which is not passed into this sandbox; use git for the files of the repository\n", { status: 403 });
    }
    if ((review || signedWork) && answer.ok) {
      const source = { repo: own, anonymous: !headers.has("authorization") };
      const evidence=await attestReviewRead(target.pathname, source, () => reviewJson(answer), async parent => {
        if(!review)return undefined;
        const response = await githubFetch(parent, { headers, redirect: "manual", signal: AbortSignal.timeout(5000) },
          { entry: "sandbox", credential: lentToPerson ? "personal" : "installation" });
        return response.ok ? reviewJson(response) : undefined;
      });
      if(review)review(evidence);
      if(signedWork)await this.#task.noteSignedSource(target.pathname,evidence);
    }
    if (!("search" in api) || !answer.ok || request.method === "HEAD") {
      // A file or a directory of the repository comes with an address to download it from, which
      // for a private one works for a while for whoever holds it. Read with a credential, it is
      // taken out; the content itself, which the task was given anyway, stays.
      // Only where it is that description (JSON) that was asked for: asked for as the file itself, the bytes are passed on as they are, whatever they hold.
      if (token && answer.ok && request.method === "GET" && /^\/repos\/[^/]+\/[^/]+\/(?:contents|readme|license)(?:\/|$)/i.test(url.pathname) && /^application\/json\b/i.test(answer.headers.get("content-type") ?? "")) {
        let listed: unknown;
        try {
          // (Reading it can fail too, part of the way through: the same as not being able to read it.)
          listed = JSON.parse(await answer.text());
        } catch {
          // Counted as what the guest is told: not as a read that went well.
          await note(502, {});
          return new Response("GitHub's answer could not be read\n", { status: 502 });
        }
        await note(answer.status, {});
        return passed(answer, JSON.stringify(withoutDownloads(listed)));
      }
      // Read with the credential the task has no right to: what only some may see of an issue
      // (the values of its fields) is taken out of the answer, whether or not GitHub would have
      // given it. An answer that cannot be gone through is not passed on as it is.
      const issueFields = review && /^\/repos\/[^/]+\/[^/]+\/(?:issues|pulls)(?:\/\d+)?$/.test(url.pathname);
      if ((optional || issueFields) && answer.ok && request.method === "GET" && /json/i.test(answer.headers.get("content-type") ?? "")) {
        let listed: unknown;
        try {
          listed = JSON.parse(await answer.text());
        } catch {
          await note(502, {});
          return new Response("GitHub's answer could not be read\n", { status: 502 });
        }
        await note(answer.status, {});
        return passed(answer, JSON.stringify(issueFields ? reviewReaderBody(listed, own) : withoutIssueFields(listed)));
      }
      // (Anything else read with that credential is not a description that can be gone through: not passed on, and counted as that.)
      if (optional && answer.ok && request.method === "GET") {
        // (Letting go of it can fail too, where it broke off on its way: counted and told all the same.)
        await answer.body?.cancel().catch(() => undefined);
        await note(502, {});
        return new Response("GitHub's answer is not one that can be passed on here\n", { status: 502 });
      }
      // (A search asked for by its headers alone, or refused, read nothing: counted, and not as a search that was read.)
      await note(answer.status, {});
      return passed(answer, answer.body);
    }
    const found = (await answer.json().catch(() => undefined)) as { items?: unknown; incomplete_results?: unknown; total_count?: unknown } | undefined;
    const rows = found && Array.isArray(found.items) ? (found.items as { repository_url?: unknown }[]) : undefined;
    if (!found || !rows || rows.some((each) => typeof each?.repository_url !== "string")) {
      // Not passed on as a list of nothing, nor with rows quietly left out: "none found" is what an issue gets opened on.
      await note(502, {});
      return new Response("GitHub's answer to this search could not be read; it is not known what there is\n", { status: 502 });
    }
    const mine = rows.filter((each) => (each.repository_url as string).toLowerCase() === `https://api.github.com/repos/${own}`);
    const items = (review ? reviewReaderBody(mine, own) : optional ? withoutIssueFields(mine) : mine) as typeof mine;
    // Something of another repository came back: the query was not held to this one after all, so
    // neither the count nor the pages are of this repository alone. Said as not complete; the
    // count is left out rather than made up.
    const mixed = items.length !== rows.length;
    const incomplete = mixed || found.incomplete_results !== false;
    // What this page was: read; whether there is more after it; and whether the search found nothing at all, which only its
    // first page can say, by GitHub's own count of none (a page past the last is empty too, of a search that found plenty).
    const more = /rel="next"/.test(answer.headers.get("link") ?? "");
    const first = (url.searchParams.get("page") ?? "1") === "1";
    // Which search it was a page of: the same query, sorted and cut into pages the same way. So that it can be told, of each search, whether it was read to its end.
    const of = ["q", "sort", "order", "per_page"].map((name) => target.searchParams.get(name) ?? "").join("\n");
    await note(answer.status, { incomplete, read: true, more, none: first && !incomplete && !more && items.length === 0 && found.total_count === 0, of, page: Number(url.searchParams.get("page") ?? "1") || 1, cut: typeof found.total_count === "number" && found.total_count > SEARCH_GIVES_AT_MOST });
    const { total_count: total, ...rest } = found;
    return passed(answer, JSON.stringify({ ...rest, ...(mixed ? {} : { total_count: total }), incomplete_results: incomplete, items }));
  }

  /**
   * Holds the request while the task waits for a reviewer. The guest just sees a slow response.
   * Each held request has its own id, made here. The answer is given for that id and can only be
   * collected by this request: an identical push sent in parallel, or later, has to be asked for
   * separately. If this request gives up, its question is withdrawn so no answer is left behind.
   */
  /**
   * A GraphQL query, as `gh` makes them (RFC #257 §8.2, the user's decision of 2026-12-03): a query only, never a
   * general mutation. Signed commits use their own approval and executor. Queries run only under this task's own installation token, which GitHub narrowed to the one repository it was
   * started on (so no other private repository can be read); never under a person's lent authorisation, and never as
   * no one. What it reads of public repositories elsewhere is the risk that decision accepted.
   */
  async #graphql(request: Request, url: URL,signedWork:boolean): Promise<Response> {
    // (Only the one endpoint, as it is: nothing the guest adds to its address goes out.)
    if (url.search !== "" || url.hash !== "") return this.#refuse(request, url, "a GraphQL request is made to https://api.github.com/graphql itself, with nothing added to its address; nothing was sent");
    const raw = await readBounded(request, MAX_GRAPHQL_BYTES);
    if (!raw) return this.#refuse(request, url, "that GraphQL request is too large");
    let asked: { query?: unknown; variables?: unknown; operationName?: unknown };
    try {
      asked = JSON.parse(new TextDecoder().decode(raw));
    } catch {
      return json({ message: "the request is not JSON" }, 400);
    }
    if (!asked || typeof asked !== "object" || Array.isArray(asked)) return json({ message: "the request is not a JSON object" }, 400);
    const found = classifyGraphql(asked.query);
    if (found.ok && found.op.kind === "commit.signed") {
      if ((await this.#task.outboundMode()) !== "work")
        return this.#refuse(request, url, WRITES_ELSEWHERE);
      const result = await this.#task.prepareSigned(asked);
      if ("error" in result) return this.#refuse(request, url, result.error + "; nothing was sent");
      const owner = this.env.BRAIN.getByName(result.repoBrain);
      const deadline = Date.now() + HOLD_MS;
      let delay = HOLD_POLL_MS;
      for (;;) {
        const receipt = await owner.githubSignedResult(result.id);
        if (receipt) {
          if (receipt.state === "done")
            return json(
              {
                data: { createCommitOnBranch: { commit: { oid: receipt.oid } } },
                extensions: { signature: receipt.signature, request: result.id },
              },
              200,
            );
          return json(
            { errors: [{ message: receipt.why }], extensions: { receipt, request: result.id } },
            receipt.state === "refused" ? 403 : 409,
          );
        }
        if (Date.now() >= deadline || !(await this.#task.isActive()))
          return json(
            {
              errors: [{ message: "no confirmed commit receipt" }],
              extensions: { request: result.id },
            },
            408,
          );
        await new Promise((resolve) => setTimeout(resolve, delay));
        delay = Math.min(15_000, delay * 2);
      }
    }
    if (!found.ok || found.op.tier !== "read") return this.#refuse(request, url, found.ok ? WRITES_ELSEWHERE : `that GraphQL request is not one query this sandbox can let through (${found.why}); nothing was sent`);
    if (asked.variables !== undefined && asked.variables !== null && (typeof asked.variables !== "object" || Array.isArray(asked.variables))) return json({ message: "variables must be an object" }, 400);
    if (asked.operationName !== undefined && asked.operationName !== null && typeof asked.operationName !== "string") return json({ message: "operationName must be a string" }, 400);
    // Under the installation's token for the repository the task was started on, and only where that is the tenant's
    // by right: a person's lent one, or none at all, reads nothing here.
    const repo = (await this.#task.repositories())[0];
    let token: string | false | undefined;
    try {
      token = repo && !(await this.#task.lentToPerson(repo)) ? await this.#task.githubReadToken(repo) : undefined;
    } catch {
      return new Response("a credential to read GitHub with could not be had just now; nothing was read\n", { status: 502 });
    }
    if (!token) return this.#refuse(request, url, GRAPHQL_HERE);
    if (!(await this.#task.isActive())) return new Response("this task has ended\n", { status: 403 });
    const headers = new Headers({ "content-type": "application/json", "user-agent": "always-on-agent", authorization: `Bearer ${token}` });
    for (const name of ["accept", "x-github-api-version"]) {
      const value = request.headers.get(name);
      if (value !== null) headers.set(name, value);
    }
    // (Only what a query is: the document, its variables and which operation. Nothing else the guest sent goes out.)
    const body = JSON.stringify({ query: asked.query, ...(asked.variables ? { variables: asked.variables } : {}), ...(asked.operationName ? { operationName: asked.operationName } : {}) });
    let answer: Response;
    try {
      answer = await githubFetch(GRAPHQL_ENDPOINT, { method: "POST", headers, body, redirect: "manual" }, { entry: "sandbox", credential: "installation" });
    } catch {
      return new Response("GitHub could not be reached just now; nothing was read\n", { status: 502 });
    }
    if(signedWork && answer.ok)await this.#task.noteSignedSource(url.pathname);
    // Passed on as it comes, never held whole here: an answer cut off on the way arrives cut off, as a broken stream, and is not completed.
    return passed(answer, answer.body);
  }

  async #claimPush(repo: string, refs: RefUpdate[], expected?: RepoSetup): Promise<{ ok: { token: string; attempt: string } } | { not: string }> {
    const requestId = crypto.randomUUID();
    const deadline = Date.now() + HOLD_MS;
    for (;;) {
      const verdict = await this.#task.authorize(requestId, "git_push", repo, refs, "prepare");
      if (verdict.state === "deny") return { not: `push to ${repo} was not approved: ${verdict.reason}` };
      if (verdict.state === "allow") {
        const ticket = await this.#task.claimPush(requestId, repo.toLowerCase(), refs[0], expected);
        if ("ok" in ticket) return ticket;
        if (typeof ticket.not === "string") return { not: ticket.not };
      }
      if (Date.now() > deadline) {
        await this.#task.withdraw(requestId);
        return { not: `push to ${repo} was not approved: no reviewer answered in time` };
      }
      await new Promise((resolve) => setTimeout(resolve, HOLD_POLL_MS));
    }
  }

  async #refuse(request: Request, url: URL, message: string): Promise<Response> {
    // Recorded on the task: a blocked request is a fact the Brain should be able to see.
    await this.#task.observe("blocked_request", { method: request.method, host: url.hostname, path: url.pathname, why: message });
    // gh reads the message field of API errors. Keep the local decision visible in its terminal output.
    if (url.origin === "https://api.github.com") return json({ message: "Sandbox egress refused this request before contacting GitHub. " + message }, 403);
    return new Response(`${message}\n`, { status: 403 });
  }
}

/** How to search where a search has to name its kind: each kind on its own, every page of each. */
export const SEARCH_BY_KIND =
  "with the person's own authorisation a search has to name exactly one kind, plainly: is:issue or is:pr (or type:issue / type:pr, as gh adds), with no other kind and no other type: value (states such as is:open, is:closed, is:merged, is:unmerged, is:draft, state: and reason: may be added), no OR or NOT, and nothing negated (-is:, -type:, -state:, -reason:); search issues and pull requests separately (gh search issues --repo <owner>/<name> ..., then gh search prs --repo <owner>/<name> ...), each read to its last page. This one was not sent, and it is not counted as a search";

/**
 * Whether a search may be sent with a person's own authorisation: a coarse rule, not a reading of search syntax, judged
 * on terms outside quotes only.
 * Exactly one term that is a kind, standing alone and exactly one of is:issue, is:pr, is:pull-request, type:issue,
 * type:pr (the last two are what gh search issues and gh search prs add); and no other is: or type: term but a state
 * (is:open, is:closed, is:merged, is:unmerged, is:draft; state: and reason: are allowed too), no OR, no NOT, no negated
 * is:, type:, state: or reason:. Anything else is turned away here (GitHub answers a GitHub App user token's search that does
 * not name one kind plainly with 422).
 */
export function oneKind(query: string): boolean {
  // (Terms with their quoted parts kept whole, as github-grant.ts tells terms apart: what is in quotes is part of the term it is in, never a term of its own.)
  const terms = query.match(/(?:[^\s()"]+|"(?:\\.|[^"\\])*")+/g) ?? [];
  const kinds = terms.filter((term) => /^(?:is:(?:issue|pr|pull-request)|type:(?:issue|pr))$/i.test(term));
  if (kinds.length !== 1) return false;
  // (States are not kinds: is:open, is:closed, is:merged, is:unmerged, is:draft, and state: or reason:, as gh --state adds.)
  const state = (term: string) => /^is:(?:open|closed|merged|unmerged|draft)$/i.test(term);
  return !terms.some((term) => !kinds.includes(term) && !state(term) && (/^-?(?:is|type):/i.test(term) || /^-(?:is|type|state|reason):/i.test(term) || /^(?:OR|NOT)$/.test(term)));
}

/** Why a write to GitHub's API is not sent from the sandbox, and what to do instead (RFC #257 §8.2). */
export const WRITES_ELSEWHERE =
  "This sandbox supports pushes and approved signed commits on the assigned branch, and this work’s draft pull request. For other writes, say in your report exactly what should be written and where. The main agent can propose a close, merge or formal review through github_api for approval.";
const PR_REST_READS = "use gh api repos/OWNER/REPO/pulls/N/reviews --paginate and gh api repos/OWNER/REPO/pulls/N/files --paginate.";
/** Why a GraphQL query is not sent for this task: only its own installation's token reads with GraphQL. */
export const GRAPHQL_HERE =
  "GraphQL requires this task's own repository installation. Read with the REST API. For PR reviews and changed files, " + PR_REST_READS;
const MAX_GRAPHQL_BYTES = 256 * 1024;
const GRAPHQL_ENDPOINT = "https://api.github.com/graphql";

/** GitHub gives no more than this many results of one search, however many it found: past that, reading every page it gives is not reading them all. */
const SEARCH_GIVES_AT_MOST = 1_000;

/** GitHub's answer for the guest: what it says, and of its headers what a reader needs (how to go on, how much is left). */
function passed(answer: Response, body: BodyInit | null): Response {
  const headers = new Headers();
  for (const name of ["content-type", "link", "location", "etag", "last-modified", "retry-after", "x-ratelimit-limit", "x-ratelimit-remaining", "x-ratelimit-reset", "x-ratelimit-resource", "x-github-media-type"]) {
    const value = answer.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  return new Response(body, { status: answer.status, headers });
}

const PERSON_PR_DETAILS = /^\/repos\/[^/]+\/[^/]+\/pulls\/\d+\/(?:reviews(?:\/\d+(?:\/comments)?)?|files|commits)$/i;
const COMMIT_LIST_PARAMS = new Set(["sha", "path", "since", "until", "per_page", "page"]);
const JSON_MEDIA = new Set(["*/*", "application/json", "application/vnd.github+json", "application/vnd.github.v3+json"]);

/** Extra reads for reviews of the assigned repository, after classifyApi has checked the repository and path. */
function personReviewRead(url: URL, params: string[], media: string[]): boolean {
  const paged = params.every((name) => name === "page" || name === "per_page");
  if (PERSON_PR_DETAILS.test(url.pathname)) return paged;
  if (!media.every((type) => JSON_MEDIA.has(type))) return false;

  const route = url.pathname.split("/").slice(4);
  if (route[0] === "commits" && route.length === 1) return params.every((name) => COMMIT_LIST_PARAMS.has(name));
  if (!paged) return false;
  // Keep commit subresources distinct from refs. A branch with slashes can be resolved with commits?sha=BRANCH.
  const refPart = /^[\w+-]+(?:\.[\w+-]+)*$/;
  if (route[0] === "commits") return route.length === 2 && refPart.test(route[1]!);
  if (route[0] !== "compare") return false;
  const refs = route.slice(1).join("/").split("...");
  return refs.length === 2 && refs.every((ref) => ref.split("/").every((part) => refPart.test(part)));
}

/** The ways of listing issues and pull requests, and of searching them, that are the same whoever asks. */
const LISTED_BY = new Set(["state", "labels", "sort", "direction", "since", "per_page", "page", "milestone", "assignee", "creator", "mentioned", "head", "base"]);
const SEARCHED_BY = new Set(["q", "sort", "order", "per_page", "page", "advanced_search"]);



/** A description of a file, a directory or a licence, with every address it could be downloaded from taken out, however deep it is listed. */
function withoutDownloads(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutDownloads);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, each]) => [key, key === "download_url" ? null : withoutDownloads(each)]));
}

/** Whether every bracket in a query is closed, and none closed that was not opened. */
function sameOrigin(location: string | null, from: URL): boolean {
  if (location === null) return true;
  try {
    return new URL(location, from).origin === from.origin;
  } catch {
    return false;
  }
}

/**
 * Recognises a read of GitHub's API that a sandbox may make: anything under one repository, or
 * the search of issues. Nothing that is not a read; nothing whose path is written so as to mean
 * another place than it says (an encoded dot or slash, an empty part), or that names another
 * repository to read from.
 */
export function classifyApi(url: URL, method: string): { repo: string } | { search: true } | undefined {
  if (method !== "GET" && method !== "HEAD") return undefined;
  const path = url.pathname;
  if (path === "/search/issues") return { search: true };
  if (/%(?:2e|2f|5c)/i.test(path) || path.includes("//") || path.includes("\\")) return undefined;
  const match = path.match(/^\/repos\/([\w.-]+)\/([\w.-]+)(?:\/.*)?$/);
  if (!match) return undefined;
  const [, owner, name] = match;
  if (/^\.+$/.test(owner) || /^\.+$/.test(name)) return undefined;
  // A comparison can name the other side in another repository (owner:branch): that is a read of that one.
  if (/^\/repos\/[^/]+\/[^/]+\/compare\//i.test(path) && (path.includes(":") || /%3a/i.test(path))) return undefined;
  return { repo: `${owner}/${name}` };
}

/**
 * Recognises the writes to GitHub's API a sandbox may ask for: opening a pull request in one repository (POST
 * /repos/{owner}/{name}/pulls), and changing one (PATCH /repos/{owner}/{name}/pulls/{number}). Nothing else; nothing
 * whose path is written so as to mean another place than it says, and nothing asked with a query.
 */
export function classifyPull(url: URL, method: string): { repo: string; number?: number } | undefined {
  if (method !== "POST" && method !== "PATCH") return undefined;
  const path = url.pathname;
  if (url.search !== "" || /%/.test(path) || path.includes("//") || path.includes("\\")) return undefined;
  const match = path.match(/^\/repos\/([\w.-]+)\/([\w.-]+)\/pulls(?:\/(\d{1,9}))?$/);
  if (!match) return undefined;
  const [, owner, name, number] = match;
  if (/^\.+$/.test(owner) || /^\.+$/.test(name)) return undefined;
  if ((method === "POST") !== (number === undefined)) return undefined;
  return { repo: `${owner}/${name}`.toLowerCase(), ...(number !== undefined ? { number: Number(number) } : {}) };
}

/** Recognises git's smart-HTTP requests and whether they belong to a push. */
export function classifyGit(url: URL, method: string): { repo: string; endpoint: "info/refs" | "git-upload-pack" | "git-receive-pack"; push: boolean } | undefined {
  const match = url.pathname.match(/^\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/(info\/refs|git-upload-pack|git-receive-pack)$/);
  if (!match) return undefined;
  const [, owner, name] = match;
  const endpoint = match[3] as "info/refs" | "git-upload-pack" | "git-receive-pack";
  if (owner === "." || owner === ".." || name === "." || name === "..") return undefined;
  const repo = `${owner}/${name}`;
  if (endpoint === "info/refs") {
    const service = url.searchParams.get("service");
    if (method !== "GET" || (service !== "git-upload-pack" && service !== "git-receive-pack")) return undefined;
    return { repo, endpoint, push: service === "git-receive-pack" };
  }
  if (method !== "POST") return undefined;
  return { repo, endpoint, push: endpoint === "git-receive-pack" };
}

/**
 * Reads the ref updates at the start of a git-receive-pack request: pkt-lines of
 * "<old> <new> <ref>", the first one followed by a NUL and capabilities, ended by a flush packet.
 * Returns undefined for anything it does not fully understand, so an unreadable push is refused
 * rather than waved through.
 */
export function parseReceivePack(body: Uint8Array): RefUpdate[] | undefined {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const updates: RefUpdate[] = [];
  let width: number | undefined;
  let offset = 0;
  for (;;) {
    if (offset + 4 > body.length) return undefined;
    const length = Number.parseInt(ascii(body.subarray(offset, offset + 4)), 16);
    if (Number.isNaN(length)) return undefined;
    if (length === 0) return updates;
    if (length < 5 || offset + length > body.length || updates.length >= 50) return undefined;
    let line: string;
    try {
      line = decoder.decode(body.subarray(offset + 4, offset + length));
    } catch {
      return undefined;
    }
    offset += length;
    const [commandLine, advertised, extra] = line.split("\0");
    if (extra !== undefined || (advertised !== undefined && updates.length)) return undefined;
    const command = commandLine.replace(/\n$/, "");
    // A push from a shallow clone (ours are) lists its shallow boundary first. Those lines say which
    // history the sender lacks; they do not move any ref.
    if (command.startsWith("shallow ")) {
      const id = command.slice("shallow ".length);
      if (advertised !== undefined || updates.length || !isCommitId(id, width)) return undefined;
      width = id.length;
      continue;
    }
    // Signed pushes wrap the commands in a certificate; they are not supported here.
    const match = command.match(/^(\S+) (\S+) (refs\/[\x21-\x7e]+)$/);
    if (!match || !isGitObjectId(match[1], width) || !isGitObjectId(match[2], match[1].length)) return undefined;
    width = match[1].length;
    const capabilities = advertised?.trim().split(/ +/) ?? [];
    const format = width === 64 ? "object-format=sha256" : "object-format=sha1";
    if (capabilities.some(c => c.startsWith("object-format=") && c !== format)) return undefined;
    updates.push({ old: match[1], new: match[2], ref: match[3] });
  }
}

/** One line a person can read and decide on. */
export function describePush(repo: string, refs: RefUpdate[]): string {
  // Full ids: this line is what a person approves, and a prefix is not a commit.
  const short = (sha: string) => sha;
  const parts = refs.map((r) => {
    const name = r.ref.replace(/^refs\/heads\//, "branch ").replace(/^refs\/tags\//, "tag ");
    if (isZeroObjectId(r.new)) return `delete ${name}`;
    if (isZeroObjectId(r.old)) return `create ${name} at ${short(r.new)}`;
    return `move ${name} from ${short(r.old)} to ${short(r.new)}`;
  });
  return `push to ${repo}: ${parts.join("; ")}`;
}

/**
 * An item the agent wrote out in full. An item given only by id is a reference to something stored
 * on the provider's side, which under a shared key could be anyone's; a message must carry its own
 * role and content.
 */
export function isLocalItem(item: unknown): boolean {
  if (item === null || typeof item !== "object") return false;
  const { type, role, content } = item as { type?: unknown; role?: unknown; content?: unknown };
  if (type === undefined || type === "message") {
    return typeof role === "string" && ["user", "assistant", "system", "developer"].includes(role) && (typeof content === "string" || Array.isArray(content));
  }
  if (typeof type !== "string" || !LOCAL_ITEM_TYPES.has(type)) return false;
  // A call or its output must be spelled out too; an empty shell of one is not something an agent writes.
  const fields = item as Record<string, unknown>;
  if (type === "function_call") return typeof fields.call_id === "string" && typeof fields.name === "string" && typeof fields.arguments === "string";
  if (type === "custom_tool_call") return typeof fields.call_id === "string" && typeof fields.name === "string" && typeof fields.input === "string";
  if (type === "function_call_output" || type === "custom_tool_call_output") return typeof fields.call_id === "string" && fields.output !== undefined;
  if (type === "additional_tools") {
    return (
      fields.id === undefined &&
      (fields.role === "developer" || fields.role === "system") &&
      Array.isArray(fields.tools) &&
      fields.tools.every(isLocalTool)
    );
  }
  if (type === "configuration_update") {
    const keys = Object.keys(fields);
    const reasoning = fields.reasoning;
    return (
      keys.every((k) => k === "type" || k === "reasoning") &&
      reasoning !== null &&
      typeof reasoning === "object" &&
      !Array.isArray(reasoning) &&
      typeof (reasoning as { effort?: unknown }).effort === "string" &&
      Object.keys(reasoning as Record<string, unknown>).every((k) => k === "effort" || k === "summary")
    );
  }
  if (type === "tool_search_call") {
    return fields.id === undefined && fields.execution === "client" && typeof fields.call_id === "string";
  }
  if (type === "tool_search_output") {
    return (
      fields.id === undefined &&
      fields.execution === "client" &&
      typeof fields.call_id === "string" &&
      Array.isArray(fields.tools) &&
      fields.tools.every(isLocalTool)
    );
  }
  return true;
}

/** True if any image, file or server in the request is given as a URL to fetch rather than inline. */
function hasRemoteReference(value: unknown, key = "", depth = 0): boolean {
  if (depth > 40) return true;
  if (typeof value === "string") return REMOTE_KEYS.has(key) && !value.startsWith("data:");
  if (Array.isArray(value)) return value.some((entry) => hasRemoteReference(entry, key, depth + 1));
  if (value !== null && typeof value === "object") {
    return Object.entries(value).some(([name, entry]) => hasRemoteReference(entry, name, depth + 1));
  }
  return false;
}

/** Bound the metadata inspected for publication. The original response still belongs to the guest. */
async function reviewJson(response: Response): Promise<any> {
  const bytes = await readBounded(response.clone(), 512 * 1024).catch(() => undefined);
  try { return bytes ? JSON.parse(new TextDecoder().decode(bytes)) : undefined; } catch { return undefined; }
}

/** Gives up as soon as the body exceeds the limit. */
async function readBounded(request: Request | Response, limit: number): Promise<Uint8Array<ArrayBuffer> | undefined> {
  if (Number(request.headers.get("content-length") ?? 0) > limit) return undefined;
  if (!request.body) return new Uint8Array(new ArrayBuffer(0));
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of request.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.length;
    if (size > limit) return undefined;
    chunks.push(chunk);
  }
  const out = new Uint8Array(new ArrayBuffer(size));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function ascii(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) out += String.fromCharCode(byte);
  return /^[0-9a-f]{4}$/.test(out) ? out : "zzzz";
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data, null, 2), { status, headers: { "content-type": "application/json; charset=utf-8" } });
}

/**
 * GitHub's report of a push, as git's report-status has it (gitprotocol-pack: "unpack ok", then "ok <ref>" or
 * "ng <ref> <reason>" for each), read out of the pkt-lines it came in, unwrapping side-band 1 where it was sent so: each
 * ref with what it said of it, and "unpack" with what it said of that. Undefined where no report can be read.
 */
export function reportStatus(body: Uint8Array): Map<string, "ok" | "ng"> | undefined {
  const lines = (bytes: Uint8Array): Uint8Array[] | undefined => {
    const out: Uint8Array[] = [];
    for (let at = 0; at + 4 <= bytes.length; ) {
      const length = Number.parseInt(new TextDecoder().decode(bytes.subarray(at, at + 4)), 16);
      if (!Number.isFinite(length)) return undefined;
      if (length === 0) {
        at += 4;
        continue;
      }
      if (length < 4 || at + length > bytes.length) return undefined;
      out.push(bytes.subarray(at + 4, at + length));
      at += length;
    }
    return out;
  };
  const outer = lines(body);
  if (!outer) return undefined;
  // Side-band: each line begins with its band; band 1 carries the report, itself in pkt-lines.
  const banded = outer.length > 0 && outer.every((each) => each[0] === 1 || each[0] === 2 || each[0] === 3);
  const inner = banded ? lines(Uint8Array.from(outer.filter((each) => each[0] === 1).flatMap((each) => [...each.subarray(1)]))) : outer;
  if (!inner) return undefined;
  const said = new Map<string, "ok" | "ng">();
  for (const line of inner) {
    const text = new TextDecoder().decode(line).replace(/\n$/, "");
    const unpack = /^unpack (.*)$/.exec(text);
    if (unpack) said.set("unpack", unpack[1] === "ok" ? "ok" : "ng");
    const ref = /^(ok|ng) (\S+)/.exec(text);
    if (ref) said.set(ref[2], ref[1] as "ok" | "ng");
  }
  return said.size > 0 ? said : undefined;
}
