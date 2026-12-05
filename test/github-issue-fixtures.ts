import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeEach, expect } from "vitest";
import { lendForStart, type PersonLend } from "../src/connectors/github-lend";
import { privateSessionKey, scopeName } from "../src/events";
import { call, model, say } from "./helpers";
import {
  TENANT, CHAT_APP, ORG, PRIVATE, world, registry, someone, STANDS, authorised,
  useGithubInstallation, rowsOf, toolOutputs,
} from "./github-world";

export function useGithubLending() {
  const SESSION = privateSessionKey("feishu", { app_id: CHAT_APP, tenant_key: ORG });
  const INSTALLED = "77";
  const SECRET = "elsewhere/secret";
  useGithubInstallation(INSTALLED);
  beforeEach(() => {
    world.repos.set(SECRET, { id: 301, private: true, full_name: SECRET, members: [], installation: "88" });
  });
  /** A piece of sandbox work as it is looked at before it is written: asked by this person, alone with the agent, on a repository they named. */
  const about = (person: ReturnType<typeof someone>, repo = PRIVATE, over: Record<string, unknown> = {}, actor: Record<string, unknown> = {}) =>
    ({
      scope: { tenant: TENANT, kind: "user" as const, id: person.openId },
      sessionKey: SESSION,
      by: person.openId,
      options: { repository: `https://github.com/${repo}` },
      continueFrom: null,
      actor: { person: person.openId, connector: "feishu", origin: { app_id: CHAT_APP, tenant_key: ORG }, said: [{ ref: 7, text: `看下 ${repo} 的测试为什么挂了` }], recent: [], ...actor },
      ...over,
    }) as Parameters<typeof lendForStart>[1];
  const lent = async (person: ReturnType<typeof someone>) => {
    const prepared = await lendForStart(env as any, about(person));
    expect(prepared.kind).toBe("bound");
    return (prepared as { record: unknown }).record as PersonLend;
  };
  return { SESSION, INSTALLED, SECRET, about, lent };
}

export function usePersonalHandoff() {
  const handed = () => call("hand_over", { worker: "sandbox", title: "看测试", brief: "看看测试为什么挂了。", continue_from: null, repository: `https://github.com/${PRIVATE}`, then: null });
  const startsOf = async (id: string) => ((await (env as any).TASKS.getByName(id).calls()) as { method: string; args: any }[]).filter((each) => each.method === "start");
  return { handed, startsOf };
}

export function useDraftPull(lent: ReturnType<typeof useGithubLending>["lent"]) {
  const BRANCH = "agent/t1-fix-tests";
  const A = "a".repeat(40);
  const B = "b".repeat(40);
  const M = "9".repeat(40);
  /** A piece of work under way that was lent their authorisation for PRIVATE, and asked to change it: at A on its branch. */
  const working = async (person: ReturnType<typeof someone>, record: PersonLend, more: Record<string, unknown> = {}) => {
    const stub = (env as any).GATE_TASKS.getByName(crypto.randomUUID()) as any;
    const id = `task-${Math.random().toString(36).slice(2)}`;
    await runInDurableObject(stub, (_i: unknown, state: DurableObjectState) =>
      state.storage.kv.put("state", {
        id, token: "pass", phase: "running", cwd: "/workspace/job/repo", created_at: Date.now(), starting_since: Date.now(), timings: {}, runs: [], grants: {}, asks: 0, model_calls: 0, out: [], out_seq: 0, checkpoints_taken: 0, recoveries: 0, gate_questions: {}, decisions: {}, inbox: [], checks: [],
        brain: scopeName({ tenant: TENANT, kind: "user", id: person.openId }), lend: record, repository: `https://github.com/${PRIVATE}`,
        plan: { repos: { [PRIVATE]: { by: "person", publish: true } } }, branches: { [PRIVATE]: BRANCH }, published: { [PRIVATE]: { branch: BRANCH, sha: A, sure: true } },
        ...more,
      }),
    );
    const state = () => runInDurableObject(stub, (_i: unknown, kept: DurableObjectState) => kept.storage.kv.get<any>("state"));
    const open = (asked: Record<string, unknown> = {}) => stub.pullRequest(PRIVATE, { act: "open" }, { title: "Fix the flaky test", body: "The test waited on a timer.", head: BRANCH, base: "main", ...asked });
    const edit = (number: number, asked: Record<string, unknown>) => stub.pullRequest(PRIVATE, { act: "edit", number }, asked);
    return { stub, id, state, open, edit };
  };
  /** Someone who authorised, can write to PRIVATE, and was lent theirs for work on it; the work pushed A. */
  const ready = async () => {
    const ann = someone();
    const alone = await authorised(ann);
    world.repos.get(PRIVATE)!.members.push(ann.account);
    world.branches.set(`${PRIVATE}:${BRANCH}`, A);
    const record = await lent(ann);
    return { ann, alone, record, work: await working(ann, record) };
  };
  return { BRANCH, A, B, M, working, ready };
}

export function usePullUndo(SESSION: string) {
  const URL_ = "https://github.com/acme/core/pull/500";
  const undoBy = async (person: ReturnType<typeof someone>, callId: string) => (await person.grant()).undo(URL_, scopeName({ tenant: TENANT, kind: "user", id: person.openId }), SESSION, true, callId, STANDS);
  const rows = async (person: ReturnType<typeof someone>) => runInDurableObject(await person.grant(), async (_i: unknown, state: DurableObjectState) => [...(await state.storage.list<any>({ prefix: "op:" })).entries()].map(([key, each]) => ({ key, ...each })));
  const logOf = async (person: ReturnType<typeof someone>, find: (row: any) => boolean) => (await rows(person)).find(find)?.log;
  /** Time passes for one step: sent long enough ago that it can no longer land. */
  const aged = async (person: ReturnType<typeof someone>, find: (row: any) => boolean) =>
    runInDurableObject(await person.grant(), async (_i: unknown, state: DurableObjectState) => {
      for (const [key, each] of await state.storage.list<any>({ prefix: "op:" })) if (find(each)) await state.storage.put(key, { ...each, sent_at: Date.now() - 6 * 60_000 });
    });
  return { URL_, undoBy, rows, logOf, aged };
}

export let chats = 0;

export function useGroupLink() {
  const web = (path: string, init?: RequestInit): Promise<Response> => (exports as any).default.fetch(new Request(`https://agent.test/v1/github/${path}`, { redirect: "manual", ...init }));
  /** The cookies of this browser, by the visit each is for. Another browser has none of them. */
  const cookies = new Map<string, string>();
  const carried = (visit: string | undefined, browser: "this" | "another") => (browser === "this" && visit && cookies.has(visit) ? { cookie: cookies.get(visit)! } : {});
  const post = (path: string, form: Record<string, string> = {}, browser: "this" | "another" = "this") => web(path, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...carried(form.visit, browser) }, body: new URLSearchParams(form) });
  const back = (query: string, browser: "this" | "another" = "this") => web(`oauth/callback?${query}`, { headers: carried(/state=l\.([^&]+)/.exec(query)?.[1], browser) });
  /** What is over is seen to: its token given back. */
  const seenTo = () => runDurableObjectAlarm(registry());
  /** The tokens given back that this test's GitHub issued, by whose they were. */
  const backOf = () => world.givenBack.map((token) => world.tokens.get(token)?.account).filter((account) => account !== undefined);
  // (What earlier tests left over is seen to first, and is not this test's.)
  beforeEach(async () => {
    await seenTo();
    world.givenBack = [];
  });
  let n = 0;
  const name = () => `${"i".repeat(40)}${String(++n).padStart(3, "0")}`;
  const ORIGIN = { app_id: CHAT_APP, tenant_key: ORG, chat_name: "后端 <b>组</b>" };
  const invite = async (chat: string, repo = PRIVATE, kind: "link" | "unlink" = "link") => (await registry().inviteChatLink(name(), kind, TENANT, chat, repo, ORIGIN)) as { id: string; until: number; made: boolean };
  /** Opens the address and signs in as an account: what the browser is shown when it is back from GitHub. */
  const signIn = async (id: string, account: number, browser: "this" | "another" = "this"): Promise<Response> => signedIn(await post(`link/${id}/login`), account, browser);
  /** From the browser being sent to GitHub to sign in, on: as an account, back here. */
  const signedIn = async (begun: Response, account: number, browser: "this" | "another" = "this"): Promise<Response> => {
    if (begun.status !== 303) return begun;
    const authorize = new URL(begun.headers.get("location")!);
    expect(authorize.origin + authorize.pathname).toBe("https://github.com/login/oauth/authorize");
    const state = authorize.searchParams.get("state")!;
    const given = begun.headers.get("set-cookie")!;
    expect(given).toMatch(/^__Host-lv-[A-Za-z0-9_-]{16}=[A-Za-z0-9_-]{40,}; Path=\/; Max-Age=600; Secure; HttpOnly; SameSite=Lax$/);
    cookies.set(state.slice(2), given.split(";")[0]);
    const code = `code${Math.random().toString(36).slice(2)}`;
    world.codes.set(code, { account, challenge: authorize.searchParams.get("code_challenge")!, redirect: authorize.searchParams.get("redirect_uri")! });
    return back(`state=${state}&code=${code}`, browser);
  };
  const confirmOf = (html: string) => ({ visit: /name="visit" value="([^"]+)"/.exec(html)![1], confirm: /name="confirm" value="([^"]+)"/.exec(html)![1] });
  const links = async (chat: string) => (await registry().chatRepos(TENANT, chat)).map((each: any) => each.repo);
  const admin = (account: number, repo = PRIVATE) => world.admins.add(`${repo}:${account}`);
  const fresh = () => `oc_self_${++chats}`;
  return { web, cookies, post, back, seenTo, backOf, name, ORIGIN, invite, signIn, signedIn, confirmOf, links, admin, fresh };
}

export function useReviewRequests() {
  const KEY = `${PRIVATE}#5`;
  const URL_ = "https://github.com/acme/core/pull/5";
  const requests = (args: Record<string, unknown>, id?: string) => call("github_request_reviewers", { repo: PRIVATE, number: 5, condition: "none", team_reviewers: [], ...args }, id);
  const undoes = (url = URL_) => call("github_undo", { url });
  /** What the judgement of writes made apart answers (§4.1): the tuples, as the person's own words bind them. */
  const writesJudged = (...writes: Record<string, unknown>[]) => [say(JSON.stringify({ writes: writes.map((each) => ({ asked: "yes", confident: true, repo: PRIVATE, prs: "all_open", condition: "none", people: null, per_pr_max: null, when: "now", limit: { only_prs: [], only_users: [], only_teams: [], exclude_prs: [], exclude_users: [], exclude_teams: [], none: false }, ...each })) }))];
  const member = async (chat: string) => {
    const ann = someone();
    world.repos.set(PRIVATE, { ...world.repos.get(PRIVATE)!, members: [ann.account] });
    world.rpulls.set(KEY, { author: 4242, state: "open", merged: false, users: [], teams: [], reviewed: [], events: [] });
    for (const login of ["bob", "carol", "dave", "jia", "yi"]) world.assignable.add(`${PRIVATE}:${login}`);
    await authorised(ann);
    return { ann, group: ann.at(chat) };
  };
  const posts = () => world.reviewerWrites.filter((each) => each.method === "POST");
  const deletes = () => world.reviewerWrites.filter((each) => each.method === "DELETE");
  return { KEY, URL_, requests, undoes, writesJudged, member, posts, deletes };
}

export function useProposalReplies({ requests }: { requests: ReturnType<typeof useReviewRequests>["requests"] }) {
  const proposes = (args: Record<string, unknown>, id: string) => requests({ ...args, propose: true }, id);
  const nulls = { repo: null, number: null, reviewers: null, team_reviewers: null, condition: null, propose: null, from_proposal: null, item: null };
  const fromProposal = (id: string, item: number, callId?: string) => call("github_request_reviewers", { ...nulls, from_proposal: id, item }, callId);
  const carries = (proposal: string, text = "我建议这样安排：") => call("send_message", { text, proposal });
  const lastSent = () => `om_sent_${world.sent.length}`;
  return { proposes, nulls, fromProposal, carries, lastSent };
}

export function useAuthorizationWait(nextRoom: () => string) {
  const INSTALLED = "77";
  // (Places for sandboxes are the tenant's: work other tests here left running is not this test's to wait behind.)
  beforeEach(async () => void (await registry().setLimits(TENANT, { tenant_sandboxes: 50 })));
  afterEach(async () => void (await registry().setLimits(TENANT, { tenant_sandboxes: null })));
  useGithubInstallation(INSTALLED);
  const tasksOf = (stub: unknown) => rowsOf(stub, "SELECT id, op_id FROM tasks");
  const keptOnAuthorisation = async (ann: ReturnType<typeof someone>, brief = "看看构建为什么挂了。") => {
    const room = nextRoom();
    const hers = ann.at(room);
    model.replies([call("hand_over", { worker: "sandbox", title: "看构建", brief, continue_from: null, repository: `https://github.com/${PRIVATE}`, link_chat: null, then: null })], [say("")]);
    await hers.says(`看下 ${PRIVATE} 的构建为什么挂了`);
    const request = toolOutputs()[0].request as string;
    const kept = (await rowsOf(hers.stub, "SELECT subject, condition FROM continuations WHERE id = ?", request))[0];
    expect(kept.condition).toMatch(/^github\|auth\|/);
    return { room, hers, request, subject: kept.subject as string, condition: kept.condition as string };
  };
  const statusOf = async (stub: unknown, request: string) => (await rowsOf(stub, "SELECT status, condition FROM continuations WHERE id = ?", request))[0];
  return { keptOnAuthorisation, statusOf, tasksOf };
}
