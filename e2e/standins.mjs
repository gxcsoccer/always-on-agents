// Stand-ins for Feishu and GitHub, on this machine, for scenarios that need no outside application.
// The Worker reaches them through e2e/entry.ts, which sends every call to open.feishu.cn, github.com and
// api.github.com here, naming the host it was for in `x-e2e-host`. What they were asked to do is kept,
// for a scenario to check; what they answer is only what the Worker needs.
import { execFileSync, spawn } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** The organisation every person of the stand-in Feishu belongs to. */
export const ORG = "org_e2e";
const CLIENT_ID = "e2e-client-id";
const CLIENT_SECRET = "e2e-client-secret";
/** The tenant's own credential for its repositories (GITHUB_TOKEN). */
export const TENANT_TOKEN = "e2e-tenant-token";
/** The GitHub App of the stand-in, for runs that are lent through installations (see `appVars`). */
const APP_ID = "424242";
/** The secret the App's deliveries are signed with, in runs through the App. */
export const APP_WEBHOOK_SECRET = "e2e-app-webhook-secret";
const ALL_EVENTS = ["issues", "pull_request", "issue_comment"];
const ALL_PERMISSIONS = { checks: "read", actions: "read", issues: "write", pull_requests: "write", contents: "write", metadata: "read" };
/** Where git's own server program is: what serves clones of the stand-in repositories. */
const GIT_HTTP_BACKEND = join(execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim(), "git-http-backend");
/** The API paths sandbox work may read with a person's own authorisation (as src/workers/sandbox/outbound.ts allows), and the Worker's own checks with it. */
export const PERSON_API = [/^\/repos\/[^/]+\/[^/]+\/(?:issues|pulls)(?:\/\d+(?:\/comments)?|\/comments(?:\/\d+)?)?$/i, /^\/search\/issues$/, /^\/repos\/[^/]+\/[^/]+$/, /^\/user$/, /^\/user\/installations$/];

export async function standins() {
  let githubTwin;
  const state = {
    /** What the Worker sent to chats: to which place, of what kind, with what content. */
    sent: [],
    cardEdits: [],
    /** Calls to Feishu nothing here stands in for: answered 404, and kept, so that a Worker relying on one is seen to. */
    unstood: [],
    /** People of the organisation, by open_id, with their GitHub account number. */
    people: new Map(),
    sourceMessages: new Map(),
    /** Repositories, by owner/name (lowercase). */
    repos: new Map(),
    issues: [],
    /** Issues and pull requests opened in a repository a chat watches, by "repository id#number". */
    opened: new Map(),
    /** Comments made on what was opened, by "repo id:comment id". */
    comments: new Map(),
    /** Authorisations a person has consented to on GitHub's page, waiting to be exchanged. */
    codes: new Map(),
    tokens: new Map(),
    /** Installations of the App: by id, the repositories they cover. */
    installations: new Map(),
    /** Tokens issued from an installation: for which repository, with which permissions. */
    issued: new Map(),
    /** Every request made to GitHub (API and git), in order: when, where, and with what credential. */
    github: [],
    /** Issue/PR mutations received on appRepos (labels, close, comments), for E2E safety assertions. */
    writes: [],
    /** What the App itself is sent and asks for, and what each installation accepted of it (by id; none: all of it). */
    app: { events: [...ALL_EVENTS], permissions: { ...ALL_PERMISSIONS } },
    accepted: new Map(),
    /** Optional per-host handlers for simulated external Streamable HTTP MCP servers (e.g. mcp.sentry.e2e). */
    mcpHandlers: new Map(),
  };
  const gitRoot = mkdtempSync(join(tmpdir(), "aoa-e2e-git-"));
  const raw = (req) => new Promise((done) => { const parts = []; req.on("data", (c) => parts.push(c)); req.on("end", () => done(Buffer.concat(parts))); });
  /** What a request to GitHub was made with: nothing, a person's token, an installation's, the tenant's, or the App's own. */
  const credentialOf = (header) => {
    const value = String(header ?? "");
    let token = "";
    if (/^Basic /i.test(value)) token = Buffer.from(value.slice(6), "base64").toString().split(":").slice(1).join(":");
    else if (/^(Bearer|token) /i.test(value)) token = value.replace(/^(Bearer|token) /i, "");
    if (!token) return { kind: "none" };
    if (token === TENANT_TOKEN) return { kind: "tenant" };
    if (state.tokens.has(token)) return { kind: "user", account: state.tokens.get(token), token };
    if (state.issued.has(token)) return { kind: "installation", token, ...state.issued.get(token) };
    if (token.startsWith("eyJ")) return { kind: "app" };
    return { kind: "unknown", token };
  };
  /** Whether a repository can be read with a credential: one anyone may read, or by someone it is theirs to read. */
  const reads = (repo, credential) => !repo.private || credential.kind === "tenant" || (credential.kind === "user" && repo.members.has(credential.account)) || (credential.kind === "installation" && credential.repo === repo.name);
  /** Git's own exchange with one of the bare repositories, through git's server program, as GitHub's smart HTTP. */
  const git = (res, repo, endpoint, req, given) =>
    new Promise((done) => {
      const url = new URL(req.url, "http://x");
      const cgi = spawn(GIT_HTTP_BACKEND, [], {
        env: { GIT_PROJECT_ROOT: gitRoot, GIT_HTTP_EXPORT_ALL: "1", PATH_INFO: `/${repo.name}.git/${endpoint}`, REQUEST_METHOD: req.method, QUERY_STRING: url.search.slice(1), CONTENT_TYPE: req.headers["content-type"] ?? "", ...(req.headers["content-encoding"] ? { HTTP_CONTENT_ENCODING: req.headers["content-encoding"] } : {}), ...(req.headers["git-protocol"] ? { GIT_PROTOCOL: req.headers["git-protocol"] } : {}), REMOTE_ADDR: "127.0.0.1", PATH: process.env.PATH },
      });
      const out = [];
      cgi.stdout.on("data", (c) => out.push(c));
      cgi.on("close", () => {
        const all = Buffer.concat(out);
        const split = all.indexOf("\r\n\r\n") >= 0 ? all.indexOf("\r\n\r\n") : all.indexOf("\n\n");
        const gap = all[split] === 13 ? 4 : 2;
        const head = all.subarray(0, split).toString().split(/\r?\n/);
        let status = 200;
        const headers = {};
        for (const line of head) {
          const [name, ...rest] = line.split(":");
          if (/^status$/i.test(name)) status = Number(rest.join(":").trim().split(" ")[0]);
          else if (name) headers[name.trim()] = rest.join(":").trim();
        }
        res.writeHead(status, headers);
        res.end(all.subarray(split + gap));
        done();
      });
      cgi.stdin.end(given);
    });
  const json = (res, value, status = 200) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
  const words = (type, content) => {
    if (type === "text") return String(content?.text ?? "");
    if (type === "post") return JSON.stringify(content);
    return JSON.stringify(content);
  };

  const server = createServer(async (req, res) => {
    const host = req.headers["x-e2e-host"];
    const url = new URL(req.url, "http://x");
    const bytes = await raw(req);
    const raw_ = bytes.toString();
    const bearer = String(req.headers.authorization ?? "").replace(/^Bearer /, "");
    if (host && state.mcpHandlers.has(host)) {
      const handler = state.mcpHandlers.get(host);
      try {
        const result = await handler({ req, url, raw: raw_, body: raw_ ? JSON.parse(raw_) : null, headers: req.headers });
        if (result && typeof result === "object" && "status" in result && "body" in result) {
          return json(res, result.body, result.status);
        }
        return json(res, result ?? { jsonrpc: "2.0", id: null, result: {} });
      } catch (err) {
        return json(res, { jsonrpc: "2.0", id: null, error: { code: -32000, message: String(err?.message ?? err) } }, 500);
      }
    }
    // CI's Rystic discussion acceptance supplies a fixed model reply and no provider key.
    if (!host && url.pathname === "/fixture/responses" && bearer === "fixture-model") {
      const { input } = JSON.parse(raw_);
      if (state.fixtureOutput) return json(res, { status: "completed", output: state.fixtureOutput(input), usage: { input_tokens: 1, output_tokens: 1 } });
      const done = input.some(item => item.type === "function_call_output");
      const tool = state.fixtureTool?.(input) ?? { name: "send_message", args: { text: "Received in this discussion." } };
      return json(res, { status: "completed", output: done ? [] : [{ type: "function_call", call_id: "fixture_" + randomBytes(8).toString("hex"), name: tool.name, arguments: JSON.stringify(tool.args) }], usage: { input_tokens: 1, output_tokens: 1 } });
    }
    if (host === "open.feishu.cn") {
      const path = url.pathname.replace(/^\/open-apis/, "");
      const given = raw_ ? (() => { try { return JSON.parse(raw_); } catch { return {}; } })() : {};
      if (path === "/auth/v3/tenant_access_token/internal") return json(res, { code: 0, tenant_access_token: "t-e2e", expire: 7200 });
      let m;
      if ((m = /^\/im\/v1\/chats\/([^/]+)\/members\/is_in_chat$/.exec(path))) return json(res, { code: 0, data: { is_in_chat: true } });
      if ((m = /^\/im\/v1\/chats\/([^/]+)\/members$/.exec(path))) return json(res, { code: 0, data: { items: [...state.people.keys()].map((id) => ({ member_id: id, member_id_type: "open_id", tenant_key: ORG })), has_more: false } });
      if ((m = /^\/im\/v1\/chats\/([^/]+)$/.exec(path))) return json(res, { code: 0, data: { external: false, tenant_key: ORG, chat_mode: "group", chat_status: "normal" } });
      if (/\/reactions(\/|$)/.test(path)) return json(res, { code: 0, data: { reaction_id: `r_${randomBytes(4).toString("hex")}` } });
      if (req.method === "GET" && (m = /^\/im\/v1\/messages\/([^/]+)$/.exec(path)) && state.sourceMessages.has(m[1])) {
        return json(res, { code: 0, data: { items: [state.sourceMessages.get(m[1])] } });
      }
      if (req.method === "POST" && path === "/im/v1/messages") {
        const id = `om_sent_${state.sent.length + 1}`;
        const now = String(Date.now());
        state.sent.push({ id, to: given.receive_id, type: given.msg_type, content: JSON.parse(given.content ?? "{}"), text: words(given.msg_type, JSON.parse(given.content ?? "{}")) });
        state.sourceMessages.set(id, { message_id: id, chat_id: given.receive_id, msg_type: given.msg_type, body: { content: given.content ?? "{}" }, create_time: now, update_time: now, updated: false, deleted: false });
        return json(res, { code: 0, data: { message_id: id } });
      }
      if (req.method === "POST" && (m = /^\/im\/v1\/messages\/([^/]+)\/reply$/.exec(path))) {
        const id = `om_sent_${state.sent.length + 1}`;
        const now = String(Date.now());
        const parent = state.sourceMessages.get(m[1]);
        state.sent.push({ id, to: `reply:${m[1]}`, type: given.msg_type, content: JSON.parse(given.content ?? "{}"), text: words(given.msg_type, JSON.parse(given.content ?? "{}")) });
        state.sourceMessages.set(id, { message_id: id, ...(parent?.chat_id ? { chat_id: parent.chat_id } : {}), parent_id: m[1], msg_type: given.msg_type, body: { content: given.content ?? "{}" }, create_time: now, update_time: now, updated: false, deleted: false });
        return json(res, { code: 0, data: { message_id: id } });
      }
      if (path === "/ephemeral/v1/send") {
        state.sent.push({ to: `only:${given.chat_id}:${given.open_id}`, type: given.msg_type, content: given.card, text: JSON.stringify(given.card) });
        return json(res, { code: 0, data: { message_id: `om_sent_${state.sent.length}` } });
      }
      if (req.method === "GET" && /^\/im\/v1\/messages\/[^/]+$/.test(path)) return json(res, { code: 230011, msg: "not found" }, 400);
      if (req.method === "PATCH" && /^\/im\/v1\/messages\/[^/]+$/.test(path)) {
        state.cardEdits.push({ id: path.split("/").at(-1), content: JSON.parse(given.content) });
        return json(res, { code: 0, data: {} });
      }
      if (path === "/ephemeral/v1/delete") return json(res, { code: 0, data: {} });
      state.unstood.push(`${req.method} ${path}`);
      return json(res, { code: 404, msg: `not stood in for: ${req.method} ${path}` }, 404);
    }
    const credential = host === "github.com" || host === "api.github.com" ? credentialOf(req.headers.authorization) : undefined;
    if (credential) state.github.push({ at: Date.now(), host, method: req.method, path: url.pathname, query: url.search, credential });
    if (githubTwin && host === "api.github.com" && githubTwin.handles(url)) {
      try {
        const response = await githubTwin.answer(req.method, url, credential, raw_);
        const body = await response.text();
        const link = response.headers.get("link");
        res.writeHead(response.status, { "content-type": response.headers.get("content-type") ?? "application/json", ...(link ? { link } : {}) });
        res.end(body);
      } catch {
        return json(res, { message: "Local GitHub simulator unavailable" }, 502);
      }
      return;
    }
    // Git's smart HTTP, as GitHub serves it: what anyone may read to anyone, the rest only with a credential that reads it.
    const smart = host === "github.com" ? /^\/([^/]+\/[^/]+?)(?:\.git)?\/(info\/refs|git-upload-pack|git-receive-pack)$/.exec(url.pathname) : null;
    if (smart) {
      const repo = state.repos.get(smart[1].toLowerCase());
      // (A push is never served here: no scenario may push, and one that tries is seen in what was asked.)
      if (!repo || smart[2] === "git-receive-pack" || url.searchParams.get("service") === "git-receive-pack") return json(res, { message: "Not Found" }, 404);
      if (!reads(repo, credential)) {
        res.writeHead(credential.kind === "none" ? 401 : 404, credential.kind === "none" ? { "www-authenticate": 'Basic realm="GitHub"' } : {});
        return res.end();
      }
      return git(res, repo, smart[2], req, bytes);
    }
    if (host === "github.com" && url.pathname === "/login/oauth/access_token") {
      const form = new URLSearchParams(raw_);
      if (form.get("client_id") !== CLIENT_ID || form.get("client_secret") !== CLIENT_SECRET) return json(res, { error: "incorrect_client_credentials" });
      const consent = state.codes.get(form.get("code") ?? "");
      state.codes.delete(form.get("code") ?? "");
      const challenge = createHash("sha256").update(String(form.get("code_verifier"))).digest("base64url");
      if (!consent || consent.redirect !== form.get("redirect_uri") || consent.challenge !== challenge) return json(res, { error: "bad_verification_code" });
      const token = `ghu_${randomBytes(8).toString("hex")}`;
      state.tokens.set(token, consent.account);
      return json(res, { access_token: token, expires_in: 28_800, refresh_token: `ghr_${randomBytes(8).toString("hex")}`, refresh_token_expires_in: 15_897_600, token_type: "bearer", scope: "" });
    }
    if (host === "api.github.com" && credential.kind === "app") {
      let m;
      if (url.pathname === "/app") return json(res, { id: Number(APP_ID), slug: "e2e-app", owner: { login: "e2e-ops", type: "Organization" }, events: state.app.events, permissions: state.app.permissions });
      if (req.method === "GET" && (m = /^\/app\/installations\/([^/]+)$/.exec(url.pathname))) {
        if (!state.installations.has(m[1])) return json(res, { message: "Not Found" }, 404);
        const accepted = state.accepted.get(m[1]) ?? { events: [...ALL_EVENTS], permissions: { ...ALL_PERMISSIONS } };
        return json(res, { id: Number(m[1]), events: accepted.events, permissions: accepted.permissions, suspended_at: null, html_url: `https://github.com/organizations/e2e/settings/installations/${m[1]}`, account: { login: "e2e", type: "Organization" } });
      }
      if ((m = /^\/repos\/([^/]+\/[^/]+)\/installation$/.exec(url.pathname))) {
        const repo = state.repos.get(m[1].toLowerCase());
        return repo?.installation ? json(res, { id: Number(repo.installation), account: { id: 9000, login: repo.name.split("/")[0], type: "Organization" } }) : json(res, { message: "Not Found" }, 404);
      }
      if (req.method === "POST" && (m = /^\/app\/installations\/([^/]+)\/access_tokens$/.exec(url.pathname))) {
        const covered = state.installations.get(m[1]);
        if (!covered) return json(res, { message: "Not Found" }, 404);
        const asked = JSON.parse(raw_ || "{}");
        const repo = [...state.repos.values()].find((each) => covered.has(each.name) && each.name.split("/")[1] === String(asked.repositories?.[0] ?? "").toLowerCase());
        if (!repo) return json(res, { message: "There is at least one repository that does not exist or is not accessible to the parent installation." }, 422);
        // (A permission the installation did not accept is refused, as GitHub refuses it.)
        const granted = (state.accepted.get(m[1]) ?? { permissions: ALL_PERMISSIONS }).permissions;
        if (Object.keys(asked.permissions ?? {}).some((each) => !granted[each])) return json(res, { message: "The permissions requested are not granted to this installation." }, 422);
        const token = `ghs_${randomBytes(10).toString("hex")}`;
        state.issued.set(token, { installation: m[1], repo: repo.name, permissions: asked.permissions ?? {} });
        return json(res, { token, expires_at: new Date(Date.now() + 3_600_000).toISOString(), repositories: [{ id: repo.id, full_name: repo.full_name, private: repo.private }] }, 201);
      }
      return json(res, { message: "Not Found" }, 404);
    }
    // A repository of an App's world (made with `privateRepo` or `publicRepo`): read as GitHub would answer whoever asks.
    const own = host === "api.github.com" ? /^\/repos\/([^/]+\/[^/]+)(\/.*)?$/.exec(url.pathname) : null;
    const world = own ? state.repos.get(own[1].toLowerCase()) : undefined;
    // (Issues made as a person, in one of them: as in any other repository here, below.)
    if (world?.app && !(own[2] === "/issues" && credential.kind === "user" && reads(world, credential))) {
      if (credential.kind === "unknown") return json(res, { message: "Bad credentials" }, 401);
      if (!reads(world, credential)) return json(res, { message: "Not Found" }, 404);
      const canPush = credential.kind === "user" && Boolean(world.pushMembers?.has(credential.account));
      if (!own[2]) return json(res, { id: world.id, private: world.private, visibility: world.private ? "private" : "public", full_name: world.full_name, default_branch: "main", owner: { id: 9001 }, created_at: "2020-01-01T00:00:00Z", permissions: { pull: true, push: canPush, admin: false } });
      let m;
      if ((m = /^\/contents\/(.+)$/.exec(own[2]))) {
        const content = world.files?.get(decodeURIComponent(m[1]));
        if (content === undefined) return json(res, { message: "Not Found" }, 404);
        return json(res, { type: "file", path: decodeURIComponent(m[1]), encoding: "base64", content: Buffer.from(content, "utf8").toString("base64"), size: Buffer.byteLength(content, "utf8") });
      }
      if ((m = /^\/pulls\/(\d+)(\/files|\/reviews|\/requested_reviewers|\/comments)?$/.exec(own[2]))) {
        const pr = world.pulls?.get(Number(m[1]));
        if (!pr) return json(res, { message: "Not Found" }, 404);
        if (m[2] === "/files") return json(res, pr.files ?? []);
        if (m[2] === "/reviews") return json(res, pr.reviews ?? []);
        if (m[2] === "/requested_reviewers") return json(res, { users: pr.requested_reviewers ?? [], teams: [] });
        if (m[2] === "/comments") return json(res, pr.comments ?? []);
        return json(res, pr);
      }
      if ((m = /^\/issues\/(\d+)(\/comments|\/labels|\/events|\/timeline)?$/.exec(own[2]))) {
        const num = Number(m[1]);
        const sub = m[2] ?? "";
        const issue = world.repoIssues?.get(num);
        if (req.method !== "GET" && issue) {
          const parsedBody = raw_ ? (() => { try { return JSON.parse(raw_); } catch { return raw_; } })() : {};
          state.writes.push({ at: Date.now(), repo: world.name, number: num, method: req.method, path: url.pathname, body: parsedBody, credential });
          if (req.method === "PATCH" && !sub && parsedBody.state === "closed") {
            issue.state = "closed";
            return json(res, issue);
          }
          if (req.method === "POST" && sub === "/labels") {
            const added = Array.isArray(parsedBody.labels) ? parsedBody.labels.map((name) => ({ name: String(name) })) : [];
            issue.labels = [...(issue.labels ?? []), ...added];
            return json(res, issue.labels);
          }
          if (req.method === "POST" && sub === "/comments") {
            const id = 80_000 + state.writes.length;
            const comment = {
              id,
              node_id: `IC_e2e_${id}`,
              body: String(parsedBody.body ?? ""),
              html_url: `https://github.com/${world.full_name}/issues/${num}#issuecomment-${id}`,
              issue_url: `https://api.github.com/repos/${world.full_name}/issues/${num}`,
              user: {
                id: credential.account ?? 9001,
                login: credential.account ? `e2e-user${credential.account}` : "e2e-app[bot]",
                type: credential.account ? "User" : "Bot",
              },
              ...(credential.kind === "installation" ? { performed_via_github_app: { id: Number(APP_ID) } } : {}),
              created_at: new Date().toISOString(),
            };
            issue.comments = [...(issue.comments ?? []), comment];
            return json(res, comment, 201);
          }
        }
        if (issue) {
          if (sub === "/comments") return json(res, issue.comments ?? []);
          if (sub === "/events" || sub === "/timeline") return json(res, []);
          return json(res, issue);
        }
        const pr = world.pulls?.get(num);
        if (pr) {
          if (sub === "/comments") return json(res, pr.comments ?? []);
          return json(res, {
            id: pr.id,
            number: pr.number,
            title: pr.title,
            body: pr.body,
            state: pr.state ?? "open",
            draft: Boolean(pr.draft),
            user: pr.user ?? { login: "e2e-author", type: "User" },
            html_url: `https://github.com/${world.full_name}/pull/${pr.number}`,
            pull_request: { url: `https://api.github.com/repos/${world.full_name}/pulls/${pr.number}` },
            created_at: pr.created_at ?? "2026-12-10T00:00:00Z",
          });
        }
        return json(res, sub === "/comments" ? [] : { message: "Not Found" }, sub === "/comments" ? 200 : 404);
      }
      if (/^\/(issues|pulls)$/.test(own[2])) {
        if (own[2] === "/issues" && world.repoIssues?.size) return json(res, [...world.repoIssues.values()]);
        return json(res, [...(world.pulls?.values() ?? [])]);
      }
      return json(res, { message: "Not Found" }, 404);
    }
    // A repository a chat watches (made with `watchedRepo`), read by anyone, by its name or by its number, and what was opened in it.
    // (And the comments made on what was opened there, by their ids.)
    const commentById = host === "api.github.com" ? /^\/repositories\/(\d+)\/issues\/comments\/(\d+)$/.exec(url.pathname) : null;
    if (commentById) {
      const found = state.comments.get(`${commentById[1]}:${commentById[2]}`);
      return found ? json(res, found) : json(res, { message: "Not Found" }, 404);
    }
    const byId = host === "api.github.com" ? /^\/repositories\/(\d+)(?:\/(issues|pulls)\/(\d+))?$/.exec(url.pathname) : null;
    const byName = host === "api.github.com" && credential.kind === "none" ? /^\/repos\/([^/]+\/[^/]+)$/.exec(url.pathname) : null;
    if (byId || byName) {
      const repo = byName ? state.repos.get(byName[1].toLowerCase()) : [...state.repos.values()].find((each) => each.id === Number(byId[1]));
      if (!repo?.watched || !reads(repo, credential)) return json(res, { message: "Not Found" }, 404);
      if (!byId?.[2]) return json(res, { id: repo.id, full_name: repo.full_name, private: repo.private, owner: { id: 9001 }, created_at: "2020-01-01T00:00:00Z" });
      const item = state.opened.get(`${repo.id}#${byId[3]}`);
      return item ? json(res, item) : json(res, { message: "Not Found" }, 404);
    }
    if (host === "api.github.com" && url.pathname === "/search/issues") {
      const q = String(url.searchParams.get("q") ?? "");
      const perPage = Math.max(1, Math.min(100, Number(url.searchParams.get("per_page") ?? 30) || 30));
      const repoMatch = /\brepo:([\w.-]+\/[\w.-]+)/i.exec(q);
      const repo = repoMatch ? state.repos.get(repoMatch[1].toLowerCase()) : undefined;
      if (repo?.app) {
        if (credential.kind === "unknown") return json(res, { message: "Bad credentials" }, 401);
        if (!reads(repo, credential)) {
          return json(res, { message: "Validation Failed", errors: [{ message: "The listed users and repositories cannot be searched either because the resources do not exist or you do not have permission to view them." }] }, 422);
        }
        const wantIssues = !/\bis:pull-request\b|\btype:pr\b/i.test(q);
        const wantPulls = !/\bis:issue\b|\btype:issue\b/i.test(q);
        const onlyOpen = /\bis:open\b|\bstate:open\b/i.test(q);
        const onlyClosed = /\bis:closed\b|\bstate:closed\b/i.test(q);
        const matches = [];
        if (wantIssues) {
          for (const item of repo.repoIssues?.values() ?? []) {
            if (onlyOpen && item.state !== "open") continue;
            if (onlyClosed && item.state !== "closed") continue;
            matches.push({ ...item, repository_url: `https://api.github.com/repos/${repo.name}` });
          }
        }
        if (wantPulls) {
          for (const pr of repo.pulls?.values() ?? []) {
            const prState = pr.state ?? "open";
            if (onlyOpen && prState !== "open") continue;
            if (onlyClosed && prState !== "closed") continue;
            matches.push({
              id: pr.id,
              number: pr.number,
              title: pr.title,
              state: prState,
              labels: pr.labels ?? [],
              html_url: `https://github.com/${repo.full_name}/pull/${pr.number}`,
              repository_url: `https://api.github.com/repos/${repo.name}`,
              pull_request: { url: `https://api.github.com/repos/${repo.full_name}/pulls/${pr.number}` },
              updated_at: pr.updated_at ?? "2026-12-10T00:00:00Z",
            });
          }
        }
        return json(res, { total_count: matches.length, incomplete_results: false, items: matches.slice(0, perPage) });
      }
      return json(res, { total_count: 0, incomplete_results: false, items: [] });
    }
    if (host === "api.github.com") {
      const account = state.tokens.get(bearer);
      const tenant = bearer === TENANT_TOKEN;
      if (!tenant && account === undefined) return json(res, { message: "Bad credentials" }, 401);
      // (Who someone is, and anything made in their name, only for a person's own token: the tenant's is no one.)
      if (url.pathname === "/user") return tenant ? json(res, { message: "Resource not accessible by integration" }, 403) : json(res, { id: account, login: `e2e-user${account}` });
      if (url.pathname === "/user/installations") return json(res, { installations: [] });
      const at = /^\/repos\/([^/]+\/[^/]+)(\/issues)?$/.exec(url.pathname);
      const repo = at ? state.repos.get(at[1].toLowerCase()) : undefined;
      if (!at || !repo) return json(res, { message: "Not Found" }, 404);
      if (!at[2]) return json(res, { id: repo.id, private: false, full_name: repo.full_name, permissions: { pull: true, push: true, admin: false } });
      if (req.method === "GET") return json(res, state.issues.filter((each) => each.repo === at[1].toLowerCase() && `e2e-user${each.user.id}` === url.searchParams.get("creator")));
      if (tenant) return json(res, { message: "Resource not accessible by integration" }, 403);
      const asked = JSON.parse(raw_);
      const number = state.issues.filter((each) => each.repo === at[1].toLowerCase()).length + 1;
      const made = { repo: at[1].toLowerCase(), number, html_url: `https://github.com/${repo.full_name}/issues/${number}`, title: asked.title, body: asked.body, user: { id: account } };
      state.issues.push(made);
      return json(res, made, 201);
    }
    return json(res, { message: `not stood in for: ${host} ${req.method} ${url.pathname}` }, 404);
  });
  const port = await new Promise((done) => server.listen(0, "127.0.0.1", () => done(server.address().port)));
  return {
    origin: `http://127.0.0.1:${port}`,
    useGithubTwin(twin) { githubTwin = twin; },
    state,
    vars: { GITHUB_CLIENT_ID: CLIENT_ID, GITHUB_CLIENT_SECRET: CLIENT_SECRET, GITHUB_TOKEN: TENANT_TOKEN },
    /** A public repository a chat can watch: read by anyone, by its name or its number. */
    watchedRepo(name, { installation } = {}) {
      const repo = { id: 3000 + state.repos.size, name: name.toLowerCase(), full_name: name, private: false, members: new Set(), watched: true, installation };
      state.repos.set(repo.name, repo);
      if (installation) {
        if (!state.installations.has(installation)) state.installations.set(installation, new Set());
        state.installations.get(installation).add(repo.name);
      }
      return repo;
    },
    /** What an installation accepted of the App's events and permissions (as its owner left it, or ticked it later). */
    accept(installation, events, permissions = ALL_PERMISSIONS) {
      state.accepted.set(installation, { events: [...events], permissions: { ...permissions } });
    },
    /** An issue opened in such a repository, as GitHub answers for it: and the event GitHub sends of it. */
    openIssue(repo, title) {
      const number = [...state.opened.keys()].filter((each) => each.startsWith(`${repo.id}#`)).length + 1;
      const item = { id: 70_000 + state.opened.size, number, title, user: { login: "e2e-alice" }, created_at: new Date().toISOString().replace(/\.\d{3}Z$/, "Z") };
      state.opened.set(`${repo.id}#${number}`, item);
      return { action: "opened", repository: { id: repo.id, full_name: repo.full_name, private: false }, sender: { id: 1, login: "e2e-alice", type: "User" }, issue: { ...item, html_url: `https://github.com/${repo.full_name}/issues/${number}` } };
    },
    /** A comment made on an issue opened in such a repository, as GitHub answers for it: and the event GitHub sends of it. */
    comment(repo, number, body, by = { id: 2, login: "e2e-bob" }) {
      const id = 90_000 + state.comments.size;
      const comment = { id, body, user: { ...by, type: "User" }, created_at: new Date().toISOString().replace(/\.\d{3}Z$/, "Z") };
      state.comments.set(`${repo.id}:${id}`, comment);
      return { action: "created", repository: { id: repo.id, full_name: repo.full_name, private: false }, sender: { ...by, type: "User" }, issue: { number }, comment };
    },
    /** A repository of the stand-in GitHub. */
    repo(name) {
      state.repos.set(name.toLowerCase(), { id: 1000 + state.repos.size, full_name: name });
    },
    /**
     * A repository of the App's world, with code that can be cloned: private (readable by its members and through the
     * installation it is under) or public; its README holds `mark`, so what the work read can be told from what it says.
     */
    appRepo(name, { private: hidden, members = [], pushMembers = [], installation, mark }) {
      const repo = { id: 2000 + state.repos.size, name: name.toLowerCase(), full_name: name, private: hidden, members: new Set(members), pushMembers: new Set(pushMembers), installation, app: true, files: new Map(), pulls: new Map(), repoIssues: new Map() };
      state.repos.set(repo.name, repo);
      if (installation) {
        if (!state.installations.has(installation)) state.installations.set(installation, new Set());
        state.installations.get(installation).add(repo.name);
      }
      const work = mkdtempSync(join(tmpdir(), "aoa-e2e-src-"));
      writeFileSync(join(work, "README.md"), `# ${name}\n\nmarker: ${mark}\n`);
      const quiet = { stdio: "ignore", env: { ...process.env, GIT_AUTHOR_NAME: "e2e", GIT_AUTHOR_EMAIL: "e2e@example.invalid", GIT_COMMITTER_NAME: "e2e", GIT_COMMITTER_EMAIL: "e2e@example.invalid" } };
      execFileSync("git", ["init", "-q", "-b", "main"], { cwd: work, ...quiet });
      execFileSync("git", ["add", "."], { cwd: work, ...quiet });
      execFileSync("git", ["commit", "-q", "-m", "first"], { cwd: work, ...quiet });
      const bare = join(gitRoot, `${repo.name}.git`);
      mkdirSync(join(bare, ".."), { recursive: true });
      execFileSync("git", ["clone", "-q", "--bare", work, bare], quiet);
      rmSync(work, { recursive: true, force: true });
      return repo;
    },
    /** What a run lent through the App's installations sets: an App and its key (one line: the Worker reads it without its line breaks). */
    appVars() {
      const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
      return { GITHUB_APP_ID: APP_ID, GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: "pkcs8", format: "pem" }).replace(/\n/g, ""), GITHUB_WEBHOOK_SECRET: APP_WEBHOOK_SECRET };
    },
    /** A person of the organisation, with a GitHub account of their own. */
    person(openId, account = state.people.size + 1) {
      state.people.set(openId, account);
      return state.people.get(openId);
    },
    /** The person goes through GitHub's page and agrees: the code it sends them back with. */
    consent(authorize, account) {
      const code = `code_${randomBytes(6).toString("hex")}`;
      state.codes.set(code, { account, challenge: authorize.searchParams.get("code_challenge"), redirect: authorize.searchParams.get("redirect_uri") });
      return code;
    },
    /** Registers a simulated Streamable HTTP MCP JSON-RPC handler for an e2e host (e.g. `mcp.sentry.e2e`). */
    mcpServer(host, handler) {
      state.mcpHandlers.set(host, handler);
    },
    stop: () => (server.close(), rmSync(gitRoot, { recursive: true, force: true })),
  };
}
