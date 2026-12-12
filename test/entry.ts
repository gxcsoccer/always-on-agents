// First: it adds a connector to the configuration, which the modules below read as they load.
import "./notes";
import { withPlan } from "./plan-input";
import { restrictedSource, type ReviewRead } from "../src/connectors/github-review-source";
import { TaskSandbox } from "../src/workers/sandbox/task";
import { DurableObject } from "cloudflare:workers";

import type { Env } from "../src/env";
import production from "../src/index";

export { BrainAgent } from "../src/brain/agent";
export { FeishuGrant } from "../src/connectors/feishu-grant";
export { DoubaoGrant } from "../src/connectors/doubao";
export { GithubGrant } from "../src/connectors/github-grant";
export { FeishuLink } from "../src/connectors/feishu-link";
export { Registry } from "../src/registry";
export { Outbound } from "../src/workers/sandbox/outbound";

/** Stands in for the sandbox worker: records what the Brain asked of it and answers as told. */
export class FakeTask extends DurableObject {
  // Signed-publication integration tests run the real sandbox object with the recorded handoff.
  async prepareSigned(envelope: unknown) {
    return (this.env as any).GATE_TASKS.getByName(this.ctx.id.name).prepareSigned(envelope);
  }
  async resumeSignedOperation(...args: Parameters<import("../src/workers/sandbox/task").TaskSandbox["resumeSignedOperation"]>) {
    return (this.env as any).GATE_TASKS.getByName(this.ctx.id.name).resumeSignedOperation(...args);
  }
  async approvedSignedInput(r: import("../src/connectors/github-operation").OperationRequest) {
    return (this.env as any).GATE_TASKS.getByName(this.ctx.id.name).approvedSignedInput(r);
  }
  async noteSignedCommit(
    r: import("../src/connectors/github-operation").OperationRequest,
    oid: string,
  ) {
    return (this.env as any).GATE_TASKS.getByName(this.ctx.id.name).noteSignedCommit(r, oid);
  }

  async noteSignedSource(path: string, source?: ReviewRead) {
    this.#record("signed_source", { path, source });
  }

  async checkedReview() { return this.ctx.storage.kv.get("checked_review") ?? null; }

  async start(input: unknown) {
    this.#record("start", input);
    this.ctx.storage.kv.put("started", true);
    // As the real task given messages of the conversation: before anything is run on them it asks its own Brain, by
    // its own id, whether they still stand. Asked from inside the start the Brain is waiting for, across real objects.
    const given = input as { id?: string; brain?: string; material?: unknown };
    if (given?.material !== undefined && given.brain && given.id) {
      const said = await Promise.race([(this.env as any).BRAIN.getByName(given.brain).materialStands(given.id).catch((err: unknown) => `threw: ${String(err)}`), new Promise((resolve) => setTimeout(() => resolve("not answered in 5s"), 5_000))]);
      this.#record("askedBrain", said);
    }
    // A test can have the start take effect and the word of it never get back: by what the work is said to be.
    if (String((input as { prompt?: unknown })?.prompt ?? "").includes("(the start is not answered)")) throw new Error("connection lost");
    return { phase: "running" };
  }
  /** As the real task: takes what is said to it while it is at work; or says that it takes no more, for a note that says so. */
  async tell(note: { id: string; text: string }) {
    this.#record("tell", note);
    return { state: note.text.includes("(too late)") ? "closed" : "taken" };
  }
  async told(noteId: string) {
    return ((this.ctx.storage.kv.get("calls") as { method: string; args: any }[] | undefined) ?? []).some((each) => each.method === "tell" && each.args?.id === noteId && !String(each.args.text).includes("(too late)")) ? "taken" : "none";
  }
  /** As the real task: how it stands, or that there is none. */
  async status() {
    return this.ctx.storage.kv.get("started") === true ? { phase: "running" } : { error: "no such task" };
  }
  /** As the real task: what it left for a later one to go on from, once it was started with a repository or without (its plan, and the right it came under, as the real one says them). */
  async snapshot() {
    const first = ((this.ctx.storage.kv.get("calls") as { method: string; args: any }[] | undefined) ?? []).find((each) => each.method === "start")?.args;
    if (!first) return null;
    // (As the real task while it is still under way: nothing left yet to go on from.)
    if ((this.#policy() as { running?: boolean }).running) return null;
    // As the real task that was lent a person's authorisation: it says so, and hands nothing out.
    // (Not one bound to a chat's link: that is nothing of a person's, and what it left can be gone on from.)
    if (first.lend !== undefined && first.lend?.kind !== "github-chat") return { lent: true, repositories: [first.repository, ...(first.repositories ?? [])].filter(Boolean), ...(first.plan ? { plan: first.plan } : {}) };
    // (As the real task: what it left says whether it may hold messages of the conversation, attached to it or to what it went on from.)
    return { record: { id: "kept", dir: "/workspace/job" }, cwd: first.repository ? "/workspace/job/repo" : "/workspace/job/scratch", ...(first.repository ? { repository: first.repository } : {}), ...(first.repositories?.length ? { others: first.repositories } : {}), ...(first.plan ? { plan: first.plan } : {}), until: Date.now() + 3_600_000, ...(first.lend?.kind === "github-chat" && typeof first.lend.under === "string" ? { under: first.lend.under } : {}), ...(first.material !== undefined || first.seed?.material ? { material: true } : {}) };
  }
  /** As the real task: under what its files came to hold something not everyone may read. Nothing, here, unless a test says. */
  async cameUnder(): Promise<{ repo: string; under: string } | undefined> {
    return (this.#policy() as { cameUnder?: { repo: string; under: string } }).cameUnder;
  }
  /** As the real task: whether what it was allowed under still stands. A test can say that it does not, or that it cannot be asked. */
  async standsUnder(): Promise<"holds" | "gone"> {
    const stands = (this.#policy() as { stands?: "gone" | "unknown" }).stands;
    if (stands === "unknown") throw new Error("it could not be found out just now");
    return stands ?? "holds";
  }
  /** As the real task: whether it was ever started here. (The real one also closes an id it never took; nothing here starts one afterwards.) */
  async claimed() {
    return this.ctx.storage.kv.get("started") === true ? "there" : "none";
  }
  #answerGate?: ReturnType<typeof Promise.withResolvers<void>>;
  holdAnswer() { this.#answerGate = Promise.withResolvers<void>(); }
  releaseAnswer() {
    this.#answerGate?.resolve();
    this.#answerGate = undefined;
  }

  async answer(decision: string, reason: string, questionId?: string, standing = false) {
    this.#record("answer", { decision, reason, questionId, standing });
    // Like the real task: the first answer to a question stands, with the reach it was given.
    const answers = (this.ctx.storage.kv.get("answers") as Record<string, { decision: string; standing: boolean }> | undefined) ?? {};
    answers[questionId ?? ""] ??= { decision, standing: decision === "allow" && standing };
    this.ctx.storage.kv.put("answers", answers);
    // A test can have the answer take a while to be confirmed once it has taken effect, so that other things happen meanwhile.
    if (this.#answerGate) await this.#answerGate.promise;
    // A test can have the answer take effect and the word of it never get back.
    if ((this.#policy() as { answerUnheard?: boolean }).answerUnheard) throw new Error("connection lost");
    return { ok: true, ...answers[questionId ?? ""] };
  }
  async decisionOn(questionId: string) {
    // A test can have the task's records be gone, as they are some time after a task ends.
    if ((this.#policy() as { forgotten?: boolean }).forgotten) return { state: "unknown" };
    const answers = (this.ctx.storage.kv.get("answers") as Record<string, { decision: string; standing: boolean }> | undefined) ?? {};
    return answers[questionId] ? { state: "decided", ...answers[questionId] } : { state: "undecided" };
  }
  async cancel() {
    this.#record("cancel", {});
    return { ok: true };
  }
  /** As the real task: told that what it was lent is gone. A test can have it not answer. */
  async revoked() {
    this.#record("revoked", {});
    if ((this.#policy() as { revokedUnheard?: boolean }).revokedUnheard) throw new Error("connection lost");
    return { ok: true };
  }
  // --- the side the outbound proxy talks to; answers are whatever the test configured ---
  async configure(policy: { pushTokens?: Record<string, string>; pushWithdrawn?: boolean; branch?: string; answerUnheard?: boolean; forgotten?: boolean; repository?: string; verdicts?: { state: string; reason: string }[]; modelCalls?: number; ended?: boolean; running?: boolean; tokenWithdrawnAfter?: number; unlent?: boolean; lendingFails?: boolean; endsWhileLending?: boolean; noPublicToken?: boolean; others?: string[]; pullAnswer?: { status: number; body: unknown }; mcpBundle?: unknown; mcpToken?: string }) {
    this.ctx.storage.kv.put("policy", policy);
  }
  #policy() {
    return (this.ctx.storage.kv.get("policy") as { repository?: string; verdicts?: { state: string; reason: string }[]; modelCalls?: number; ended?: boolean; mcpBundle?: unknown; mcpToken?: string } | undefined) ?? {};
  }
  async mcpBundleFor(token: string): Promise<string | null> {
    const policy = this.#policy();
    if (policy.ended === true || !policy.mcpBundle) return null;
    if (token !== (policy.mcpToken ?? "good")) return null;
    return JSON.stringify(policy.mcpBundle);
  }
  async callback(kind: string, token: string, body: unknown) {
    this.#record("callback", { kind, token, body });
    return { ok: token === "good" };
  }
  async outboundMode() {
    if (!await this.isActive()) return false;
    return (this.#policy() as { review?: boolean }).review ? "review" : "work";
  }
  async noteReviewSource(path: string, proof?: ReviewRead) {
    this.#record("review_source", path);
    this.#record("audience", restrictedSource(this.#policy().repository ?? "", path, proof) ?? "shared");
  }
  async isActive() {
    return this.#policy().ended !== true;
  }
  async githubToken() {
    // A test can have the credential withdrawn after it has been asked for a number of times.
    const asked = ((this.ctx.storage.kv.get("token_asks") as number | undefined) ?? 0) + 1;
    this.ctx.storage.kv.put("token_asks", asked);
    if (this.#endsWhileLending()) return undefined;
    // (Or end while it is asked for and be handed one all the same: one that was held from before, say.)
    const policy = this.#policy() as { endsAsLent?: boolean };
    if (policy.endsAsLent) this.ctx.storage.kv.put("policy", { ...policy, ended: true });
    const limit = (this.#policy() as { tokenWithdrawnAfter?: number }).tokenWithdrawnAfter;
    if (limit !== undefined && asked > limit) return undefined;
    return (this.#policy().repository ?? "") ? "test-github-token" : undefined;
  }
  /** As the real task: what a push to one of its repositories goes out under (see TaskSandbox.pushToken). Its first repository's as githubToken; another's as the test says; `false` where the test says it was withdrawn. */
  async pushToken(repo: string) {
    const policy = this.#policy() as { repository?: string; pushTokens?: Record<string, string>; pushWithdrawn?: boolean };
    if (policy.pushWithdrawn) return false;
    if (repo !== policy.repository) return policy.pushTokens?.[repo];
    return this.githubToken();
  }
  /** As the real task: whether a repository may be pushed to, and its one branch there. Its first, and any the test gives a push token for; "main" unless the test names another. */
  async publishing(repo: string) {
    const policy = this.#policy() as { repository?: string; pushTokens?: Record<string, string>; branch?: string };
    return repo === policy.repository || policy.pushTokens?.[repo] !== undefined ? { branch: policy.branch ?? "main" } : undefined;
  }
  /** As the real task: a push to its branch about to be sent, and what became of it as GitHub's report said, kept to be looked at. */
  async claimPush(requestId: string, repo: string, ref: { new: string }) {
    const token = await this.pushToken(repo);
    if (!await this.isActive()) return { not: "this task has ended" };
    if (!token) return { not: "this task is no longer allowed a credential for " + repo };
    return { ok: { token, attempt: await this.pushing(repo, ref.new) } };
  }
  async pushing(repo: string, sha: string) {
    this.#record("pushing", { repo, sha });
    return `try-${sha.slice(0, 4)}`;
  }
  async pushed(repo: string, attempt: string, said: "ok" | "ng" | "unknown") {
    this.#record("pushed", { repo, attempt, said });
  }
  /** As the real task: a pull request the agent asked for, kept to be looked at, and answered as the test says (201 with number 7 otherwise). */
  async pullRequest(repo: string, asked: unknown, given: unknown) {
    this.#record("pullRequest", { repo, asked, given });
    return (this.#policy() as { pullAnswer?: { status: number; body: unknown } }).pullAnswer ?? { status: 201, body: { number: 7, html_url: `https://github.com/${repo}/pull/7`, draft: true } };
  }
  async tokenAsks() {
    return (this.ctx.storage.kv.get("token_asks") as number | undefined) ?? 0;
  }
  async fetchAsks() {
    return (this.ctx.storage.kv.get("fetch_asks") as number | undefined) ?? 0;
  }
  /** A test can have the task end while a credential is asked for: it has ended by the time the asking is over, and is given none. */
  #endsWhileLending(): boolean {
    const policy = this.#policy() as { endsWhileLending?: boolean };
    if (!policy.endsWhileLending) return false;
    this.ctx.storage.kv.put("policy", { ...policy, ended: true });
    return true;
  }
  /** As the real task: what git reads the task's own repository with (cloning, fetching): asked for apart from what a push goes out under. The same by default; a test can say another, to tell the two apart. */
  async githubFetchToken(repo?: string) {
    this.ctx.storage.kv.put("fetch_asks", ((this.ctx.storage.kv.get("fetch_asks") as number | undefined) ?? 0) + 1);
    if (this.#endsWhileLending()) return undefined;
    const policy = this.#policy() as { repository?: string; fetchToken?: string; fetchWithdrawn?: boolean; otherTokens?: Record<string, string> };
    if (repo !== undefined && repo !== policy.repository) return policy.otherTokens?.[repo];
    // (As the real task that was lent a person's authorisation which is no longer to be had: not "none", but "not to be read".)
    if (policy.fetchWithdrawn) return false;
    return (policy.repository ?? "") ? (policy.fetchToken ?? "test-github-token") : undefined;
  }
  /** As the real task: a credential that can only read, lent where the other is; none where the test says the task is not lent one. A test can have the lending fail, or the task end while it is asked. */
  async githubReadToken(repo?: string) {
    const policy = this.#policy() as { repository?: string; unlent?: boolean; lendingFails?: boolean; endsWhileLending?: boolean; otherTokens?: Record<string, string>; readWithdrawn?: boolean };
    // (As the real task lent a person's authorisation that is no longer to be had: not "none", but "not to be read".)
    if (policy.readWithdrawn) return false;
    // (Another of its repositories: what the test lends for that one, as the real task asks for each apart.)
    if (repo !== undefined && repo !== policy.repository) return policy.otherTokens?.[repo];
    if (policy.lendingFails) throw new Error("GitHub refused to issue a token: 500");
    if (policy.endsWhileLending) {
      this.ctx.storage.kv.put("policy", { ...policy, ended: true });
      return undefined;
    }
    return (policy.repository ?? "") && !policy.unlent ? "test-read-token" : undefined;
  }
  /** As the real task: one that is allowed nothing, for what anyone may read; none where the test says such a one cannot be had. */
  async githubPublicToken() {
    const policy = this.#policy() as { repository?: string; noPublicToken?: boolean };
    return (policy.repository ?? "") && !policy.noPublicToken ? "test-public-token" : undefined;
  }
  async noteGithubRead(kind: string, status: number, seen: Record<string, unknown>) {
    // (Which search a page was of, and which page, are kept apart for the tests that ask about them.)
    const { of, page, cut, repo, ...flags } = seen;
    this.#record("noteGithubRead", { kind, status, ...Object.fromEntries(Object.entries(flags).filter(([, value]) => value)) });
    if (of !== undefined) this.#record("searchPage", { of, page, more: flags.more === true, ...(cut ? { cut: true } : {}), repo });
  }
  async repository() {
    return this.#policy().repository ?? "";
  }
  /** As the real task: whether what it reads a repository with is a person's own (lent for issues, pull requests, comments and their search only). */
  async lentToPerson(repo: string) {
    return ((this.#policy() as { personal?: string[] }).personal ?? []).includes(repo);
  }
  /** As the real task: the one it was started on, then the others it was given. */
  async repositories() {
    const policy = this.#policy() as { repository?: string; others?: string[] };
    return [policy.repository ?? "", ...(policy.others ?? [])].filter((each) => each !== "");
  }
  async countModelCall() {
    const policy = this.#policy();
    const left = policy.modelCalls ?? 1_000;
    this.ctx.storage.kv.put("policy", { ...policy, modelCalls: left - 1 });
    return left > 0;
  }
  async withdraw(requestId: string) {
    this.#record("withdraw", { requestId });
  }
  async authorize(requestId: string, action: string, resource: string, refs: unknown) {
    this.#record("authorize", { requestId, action, resource, refs });
    const policy = this.#policy();
    const [next, ...rest] = policy.verdicts ?? [{ state: "deny", reason: "not configured" }];
    if (rest.length > 0) this.ctx.storage.kv.put("policy", { ...policy, verdicts: rest });
    return next;
  }
  async observe(kind: string, body: unknown) {
    this.#record("observe", { kind, body });
  }

  async calls(): Promise<{ method: string; args: unknown }[]> {
    return (this.ctx.storage.kv.get("calls") as { method: string; args: unknown }[] | undefined) ?? [];
  }
  #record(method: string, args: unknown) {
    const calls = (this.ctx.storage.kv.get("calls") as unknown[] | undefined) ?? [];
    calls.push({ method, args });
    this.ctx.storage.kv.put("calls", calls);
  }
}

/** The production entry itself: requests are routed to connectors exactly as they are when deployed. */
export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    return production.fetch(request, env, ctx);
  },
};


/**
 * The real task object, with a container that is never running. Enough to exercise what the object
 * does on its own: the questions it holds for the gate, and when it lets go of them.
 */
export class GateTask extends TaskSandbox {
  constructor(ctx: DurableObjectState, env: any) {
    // Own properties on the real state object, in front of the runtime's own.
    Object.defineProperty(ctx, "container", { value: { running: false }, configurable: true });
    Object.defineProperty(ctx, "exports", { value: { Outbound: () => ({}), DirectoryBackupGateway: {} }, configurable: true });
    super(ctx as any, env);
  }
  /** Started as the sandbox worker starts it: with a plan, where the test gives none of its own. */
  override start(input: Parameters<TaskSandbox["start"]>[0]) {
    return super.start(withPlan(input));
  }
}


/**
 * The other end of a Feishu long connection, for tests. It lives in its own object so that the
 * connection crosses a real boundary, as it does in production: a test tells it what to send and
 * asks it what it received.
 */
export class FakeFeishu extends DurableObject {
  #server?: WebSocket;
  #received: number[][] = [];
  #closeCodes: number[] = [];
  async fetch(_request: Request): Promise<Response> {
    const pair = new WebSocketPair();
    const server = pair[1];
    server.binaryType = "arraybuffer";
    server.accept();
    server.addEventListener("message", (event) => {
      this.#received.push([...new Uint8Array(event.data as ArrayBuffer)]);
    });
    server.addEventListener("close", event => {
      this.#closeCodes.push(event.code);
    });
    this.#server = server;
    return new Response(null, { status: 101, webSocket: pair[0] });
  }
  async send(bytes: number[]): Promise<void> {
    this.#server?.send(Uint8Array.from(bytes));
  }
  async received(): Promise<number[][]> {
    return this.#received;
  }
  async closeCodes(): Promise<number[]> {
    return this.#closeCodes;
  }
  async connected(): Promise<boolean> {
    return this.#server !== undefined;
  }
}
