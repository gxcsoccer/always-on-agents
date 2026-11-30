/**
 * Reading a repository's issues, pull requests and files for whoever asks (RFC #170).
 *
 * With what may read it here: nothing, for a repository anyone may read; the organisation's own
 * installation, in the repository's own conversation or a chat set up for it; otherwise the asker's
 * own GitHub authorisation, in their private chat with the agent or in a chat that is the
 * organisation's own, for a repository of the organisation's that they named themselves. What is
 * read is said where it was asked.
 */
import { scopeName } from "../events";
import { registry } from "../registry";
import { chatFactsFor } from "./feishu-api";
import { chatIs } from "./feishu-docs";
import { githubTokenFor, lentUnder } from "./github-app";
import { grantName, headersFor, redirectUri, reposIn, repositoryOf, setUp } from "./github-grant";
import type { ConnectorTool, ToolContext } from "./types";

const API = "https://api.github.com";
const LATER = "GitHub could not be asked just now; nothing was read. The person can ask again in a little while";
const UNREADABLE = "that repository cannot be read from here: it is not public, and it is not one of this organisation's that the person can read (or that they named themselves). Nothing was read";
/** How much of a body, a comment or a file is given back: enough to work with, not a whole repository's worth. */
const MAX_TEXT = 20_000;
const MAX_COMMENTS = 30;

const clip = (text: unknown) => {
  const whole = typeof text === "string" ? text : "";
  return whole.length > MAX_TEXT ? `${whole.slice(0, MAX_TEXT)}\n…(cut; ${whole.length - MAX_TEXT} more characters)` : whole;
};

type Asked = { what: "search"; query: string } | { what: "issue"; number: number } | { what: "file"; path: string; ref?: string };

/** The paths of GitHub's API one request is read with: of that repository only. */
function pathsOf(repo: string, asked: Asked): string[] {
  if (asked.what === "search") return [`/search/issues?${new URLSearchParams({ q: `repo:${repo} ${asked.query}`.trim(), per_page: "20" })}`];
  if (asked.what === "issue") return [`/repos/${repo}/issues/${asked.number}`, `/repos/${repo}/issues/${asked.number}/comments?per_page=${MAX_COMMENTS}`];
  return [`/repos/${repo}/contents/${asked.path.split("/").map(encodeURIComponent).join("/")}${asked.ref ? `?${new URLSearchParams({ ref: asked.ref })}` : ""}`];
}

/** What GitHub answered, as given back to the model: the parts that say what is there. */
function shaped(repo: string, asked: Asked, answers: { status: number; body: unknown }[]): unknown {
  const [first, second] = answers;
  if (first.status === 404 || first.status === 410) return { error: asked.what === "file" ? "there is no such file there" : asked.what === "issue" ? "there is no issue or pull request of that number there" : "nothing was found" };
  if (first.status === 403 || first.status === 429) return { error: LATER };
  if (first.status < 200 || first.status >= 300) return { error: LATER };
  const body = first.body as Record<string, any>;
  if (asked.what === "search") {
    const items = Array.isArray(body?.items) ? body.items : [];
    return {
      repo,
      total: body?.total_count ?? items.length,
      complete: body?.incomplete_results !== true && items.length >= (body?.total_count ?? 0),
      items: items.map((each: any) => ({ number: each.number, title: each.title, state: each.state, pull_request: Boolean(each.pull_request), url: each.html_url, updated_at: each.updated_at })),
    };
  }
  if (asked.what === "issue") {
    const comments = second && second.status >= 200 && second.status < 300 && Array.isArray(second.body) ? (second.body as any[]) : [];
    return {
      repo,
      number: body.number,
      title: body.title,
      state: body.state,
      pull_request: Boolean(body.pull_request),
      url: body.html_url,
      author: body.user?.login,
      body: clip(body.body),
      comments: comments.map((each) => ({ author: each.user?.login, at: each.created_at, body: clip(each.body) })),
      ...(comments.length >= MAX_COMMENTS ? { note: `only the first ${MAX_COMMENTS} comments are given` } : {}),
    };
  }
  if (Array.isArray(body)) return { repo, path: (asked as { path: string }).path, entries: body.map((each: any) => ({ name: each.name, type: each.type, path: each.path })) };
  const text = body?.encoding === "base64" && typeof body.content === "string" ? new TextDecoder().decode(Uint8Array.from(atob(body.content.replace(/\s/g, "")), (c) => c.charCodeAt(0))) : "";
  return { repo, path: body?.path, size: body?.size, text: clip(text) };
}

/** Reads with a token GitHub is asked with as it is, or with none. */
async function readWith(token: string | undefined, paths: string[]): Promise<{ status: number; body: unknown }[] | "unreachable"> {
  const answers: { status: number; body: unknown }[] = [];
  for (const path of paths) {
    try {
      const answer = await fetch(`${API}${path}`, { redirect: "manual", headers: token ? headersFor(token) : { accept: "application/vnd.github+json", "user-agent": "always-on-agent", "x-github-api-version": "2022-11-28" }, signal: AbortSignal.timeout(20_000) });
      answers.push({ status: answer.status, body: await answer.json().catch(() => null) });
    } catch {
      return "unreachable";
    }
  }
  return answers;
}

function askedOf(args: Record<string, unknown>): Asked | string {
  const what = String(args.what ?? "");
  if (what === "search") {
    const query = String(args.query ?? "").trim();
    return query.length > 200 ? "the search is too long" : { what, query };
  }
  if (what === "issue") {
    const number = Number(args.number);
    return Number.isSafeInteger(number) && number > 0 ? { what, number } : "say which issue or pull request, by its number";
  }
  if (what === "file") {
    const path = String(args.path ?? "").trim().replace(/^\/+/, "");
    if (path.includes("..")) return "give the file's path within the repository";
    const ref = typeof args.ref === "string" && args.ref.trim() ? args.ref.trim() : undefined;
    return { what, path, ...(ref ? { ref } : {}) };
  }
  return "say what to read: search, issue or file";
}

async function read(context: ToolContext, args: Record<string, unknown>): Promise<unknown> {
  const { env, scope, origin } = context;
  const repo = String(args.repo ?? "").trim().replace(/^https:\/\/github\.com\//i, "").replace(/(\.git|\/)+$/i, "").toLowerCase();
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return { error: "name the repository as owner/name" };
  const asked = askedOf(args);
  if (typeof asked === "string") return { error: asked };
  const paths = pathsOf(repo, asked);

  // One anyone may read: read as anyone, whoever asks, wherever.
  const repository = await repositoryOf(env, scope.tenant, repo);
  if (repository === "unknown") return { error: LATER };
  if (repository !== "not_connected" && !repository.private) {
    const answers = await readWith((await githubTokenFor(env, scope.tenant, repo, "public").catch(() => undefined))?.token, paths);
    return answers === "unreachable" ? { error: LATER } : shaped(repo, asked, answers);
  }
  if (repository === "not_connected") {
    const answers = await readWith(undefined, [`/repos/${repo}`]);
    if (answers === "unreachable") return { error: LATER };
    const public_ = answers[0].status === 200 && (answers[0].body as { private?: unknown } | null)?.private === false;
    if (!public_) return { error: UNREADABLE };
    const read = await readWith(undefined, paths);
    return read === "unreachable" ? { error: LATER } : shaped(repo, asked, read);
  }
  // One of the organisation's that is not public. Its own conversation, or a chat set up for it: as that.
  if ((await lentUnder(env, { scope: scopeName(scope) }, repo)) !== undefined) {
    const token = await githubTokenFor(env, scope.tenant, repo, "read").catch(() => undefined);
    if (!token) return { error: LATER };
    const answers = await readWith(token.token, paths);
    return answers === "unreachable" ? { error: LATER } : shaped(repo, asked, answers);
  }
  // Otherwise as the person who asked, with their own authorisation: in their private chat, or in a chat that is the
  // organisation's own now; for a repository they named themselves.
  if (scope.kind !== "user" && scope.kind !== "chat") return { error: UNREADABLE };
  if (!setUp(env) || !redirectUri(env)) return { error: UNREADABLE };
  const app = await registry(env).feishuApp(origin.app_id ?? "");
  if (!app || app.tenant !== scope.tenant || !origin.tenant_key) return { error: UNREADABLE };
  if (![...context.said, ...context.recent].some((each) => reposIn(each.text).includes(repo))) return { error: UNREADABLE };
  if (scope.kind === "chat") {
    let is: ReturnType<typeof chatIs> = "unknown";
    try {
      is = chatIs(await chatFactsFor(env, app.app_id, scope.id), origin.tenant_key);
    } catch {
      // Not known.
    }
    if (is !== "internal") return { error: is === "external" ? "this chat includes people from outside the organisation, so nothing is read here with a person's own authorisation; nothing was read" : LATER };
  }
  const who = { tenant: scope.tenant, chat_app_id: app.app_id, tenant_key: origin.tenant_key, open_id: context.person };
  const name = await grantName(who);
  const grant = env.GITHUB_GRANTS.getByName(name);
  const answers = await grant.read(repo, repository.id, paths).catch(() => "unreachable" as const);
  if (answers === "later" || answers === "unreachable") return { error: LATER };
  if (answers === "no_access") return { error: UNREADABLE };
  if (answers === "unauthorised") {
    // Asked to authorise first, as for anything done as them; the reading is done once they have.
    const standing = await grant.standing().catch(() => undefined);
    if (!standing || standing.authorised === "later") return { error: LATER };
    const invitation = await grant.invite(who, redirectUri(env)!, standing.generation, { brain: scopeName(scope), call: context.callId, text: context.said.map((each) => each.text.trim()).filter(Boolean).join(" ") || repo, where: scope.kind === "chat" ? "chat" : "private", action: `读取 ${repo}` }).catch(() => undefined);
    if (!invitation || invitation === "superseded" || invitation === "full") return { error: LATER };
    return {
      waiting: {
        on: "authorisation",
        subject: name,
        condition: `github|auth|${name}|${invitation.nonce}`,
        generation: invitation.generation,
        until: invitation.expires_at,
        interaction: `github.${name}.${invitation.nonce}`,
        ...(scope.kind === "chat" ? { privately: true as const } : {}),
        request: { repo, ...asked },
      },
    };
  }
  return shaped(repo, asked, answers);
}

export const githubRead: ConnectorTool = {
  name: "github_read",
  description:
    "Reads a GitHub repository's issues, pull requests and files: `what` is `search` (issues and pull requests matching `query`, in that repository only), `issue` (one issue or pull request by `number`, with its comments), or `file` (a file or directory at `path`, at `ref` if given). `repo` is owner/name. A repository anyone may read is read as anyone. One that is not public is read where this conversation is set up for it, or else with the asker's own GitHub authorisation where they named that repository themselves (they are asked to authorise first if they have not; the reading is then done by itself). What is read is said where it was asked. Use this rather than handing work over to look at issues or a few files.",
  effect: "read",
  optional: true,
  // Also where several people talk: as the one who asked.
  shared: true,
  parameters: {
    repo: { type: "string" },
    what: { type: "string", enum: ["search", "issue", "file"] },
    query: { type: "string" },
    number: { type: "number" },
    path: { type: "string" },
    ref: { type: "string" },
  },
  run: read,
};

