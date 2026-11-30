// Stand-ins for Feishu and GitHub, on this machine, for scenarios that need no outside application.
// The Worker reaches them through e2e/entry.ts, which sends every call to open.feishu.cn, github.com and
// api.github.com here, naming the host it was for in `x-e2e-host`. What they were asked to do is kept,
// for a scenario to check; what they answer is only what the Worker needs.
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";

/** The organisation every person of the stand-in Feishu belongs to. */
export const ORG = "org_e2e";
const CLIENT_ID = "e2e-client-id";
const CLIENT_SECRET = "e2e-client-secret";
/** The tenant's own credential for its repositories (GITHUB_TOKEN). */
export const TENANT_TOKEN = "e2e-tenant-token";

export async function standins() {
  const state = {
    /** What the Worker sent to chats: to which place, of what kind, with what content. */
    sent: [],
    /** Calls to Feishu nothing here stands in for: answered 404, and kept, so that a Worker relying on one is seen to. */
    unstood: [],
    /** People of the organisation, by open_id, with their GitHub account number. */
    people: new Map(),
    /** Repositories, by owner/name (lowercase). */
    repos: new Map(),
    issues: [],
    /** Authorisations a person has consented to on GitHub's page, waiting to be exchanged. */
    codes: new Map(),
    tokens: new Map(),
  };
  const body = (req) => new Promise((done) => { let s = ""; req.on("data", (c) => (s += c)); req.on("end", () => done(s)); });
  const json = (res, value, status = 200) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
  const words = (type, content) => {
    if (type === "text") return String(content?.text ?? "");
    if (type === "post") return JSON.stringify(content);
    return JSON.stringify(content);
  };

  const server = createServer(async (req, res) => {
    const host = req.headers["x-e2e-host"];
    const url = new URL(req.url, "http://x");
    const raw = await body(req);
    const bearer = String(req.headers.authorization ?? "").replace(/^Bearer /, "");
    if (host === "open.feishu.cn") {
      const path = url.pathname.replace(/^\/open-apis/, "");
      const given = raw ? (() => { try { return JSON.parse(raw); } catch { return {}; } })() : {};
      if (path === "/auth/v3/tenant_access_token/internal") return json(res, { code: 0, tenant_access_token: "t-e2e", expire: 7200 });
      let m;
      if ((m = /^\/im\/v1\/chats\/([^/]+)\/members\/is_in_chat$/.exec(path))) return json(res, { code: 0, data: { is_in_chat: true } });
      if ((m = /^\/im\/v1\/chats\/([^/]+)\/members$/.exec(path))) return json(res, { code: 0, data: { items: [...state.people.keys()].map((id) => ({ member_id: id, member_id_type: "open_id", tenant_key: ORG })), has_more: false } });
      if ((m = /^\/im\/v1\/chats\/([^/]+)$/.exec(path))) return json(res, { code: 0, data: { external: false, tenant_key: ORG, chat_mode: "group", chat_status: "normal" } });
      if (/\/reactions(\/|$)/.test(path)) return json(res, { code: 0, data: { reaction_id: `r_${randomBytes(4).toString("hex")}` } });
      if (req.method === "POST" && path === "/im/v1/messages") {
        state.sent.push({ to: given.receive_id, type: given.msg_type, content: JSON.parse(given.content ?? "{}"), text: words(given.msg_type, JSON.parse(given.content ?? "{}")) });
        return json(res, { code: 0, data: { message_id: `om_sent_${state.sent.length}` } });
      }
      if (req.method === "POST" && (m = /^\/im\/v1\/messages\/([^/]+)\/reply$/.exec(path))) {
        state.sent.push({ to: `reply:${m[1]}`, type: given.msg_type, content: JSON.parse(given.content ?? "{}"), text: words(given.msg_type, JSON.parse(given.content ?? "{}")) });
        return json(res, { code: 0, data: { message_id: `om_sent_${state.sent.length}` } });
      }
      if (path === "/ephemeral/v1/send") {
        state.sent.push({ to: `only:${given.chat_id}:${given.open_id}`, type: given.msg_type, content: given.card, text: JSON.stringify(given.card) });
        return json(res, { code: 0, data: { message_id: `om_sent_${state.sent.length}` } });
      }
      if (req.method === "GET" && /^\/im\/v1\/messages\/[^/]+$/.test(path)) return json(res, { code: 230011, msg: "not found" }, 400);
      // A card written over once it is over, or one shown to one person taken away: done, and nothing kept.
      if ((req.method === "PATCH" && /^\/im\/v1\/messages\/[^/]+$/.test(path)) || path === "/ephemeral/v1/delete") return json(res, { code: 0, data: {} });
      state.unstood.push(`${req.method} ${path}`);
      return json(res, { code: 404, msg: `not stood in for: ${req.method} ${path}` }, 404);
    }
    if (host === "github.com" && url.pathname === "/login/oauth/access_token") {
      const form = new URLSearchParams(raw);
      if (form.get("client_id") !== CLIENT_ID || form.get("client_secret") !== CLIENT_SECRET) return json(res, { error: "incorrect_client_credentials" });
      const consent = state.codes.get(form.get("code") ?? "");
      state.codes.delete(form.get("code") ?? "");
      const challenge = createHash("sha256").update(String(form.get("code_verifier"))).digest("base64url");
      if (!consent || consent.redirect !== form.get("redirect_uri") || consent.challenge !== challenge) return json(res, { error: "bad_verification_code" });
      const token = `ghu_${randomBytes(8).toString("hex")}`;
      state.tokens.set(token, consent.account);
      return json(res, { access_token: token, expires_in: 28_800, refresh_token: `ghr_${randomBytes(8).toString("hex")}`, refresh_token_expires_in: 15_897_600, token_type: "bearer", scope: "" });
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
      const asked = JSON.parse(raw);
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
    state,
    vars: { GITHUB_CLIENT_ID: CLIENT_ID, GITHUB_CLIENT_SECRET: CLIENT_SECRET, GITHUB_TOKEN: TENANT_TOKEN },
    /** A repository of the stand-in GitHub. */
    repo(name) {
      state.repos.set(name.toLowerCase(), { id: 1000 + state.repos.size, full_name: name });
    },
    /** A person of the organisation, with a GitHub account of their own. */
    person(openId) {
      state.people.set(openId, state.people.size + 1);
      return state.people.get(openId);
    },
    /** The person goes through GitHub's page and agrees: the code it sends them back with. */
    consent(authorize, account) {
      const code = `code_${randomBytes(6).toString("hex")}`;
      state.codes.set(code, { account, challenge: authorize.searchParams.get("code_challenge"), redirect: authorize.searchParams.get("redirect_uri") });
      return code;
    },
    stop: () => server.close(),
  };
}
