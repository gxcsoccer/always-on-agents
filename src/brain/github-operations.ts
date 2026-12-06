import { highPolicy, callerVerifier, repositoryVerifier } from "../connectors/github-high-dispatch";
import { githubWriteMode } from "../connectors/github-dispatch";
import { shadow } from "../connector-shadow";
import { comparePersonalStanding, observeOperation, operationContext, operationKey } from "../connectors/github-authority-shadow";
import type { Env } from "../env";
import { parseScope } from "../events";
import { githubTokenFor } from "../connectors/github-app";
import { grantName } from "../connectors/github-grant";
import {
  interpretReply,
  postApprovalQuestion,
  commentIntegrity,
  pullComments,
  type CiComment,
} from "../connectors/github-ci-approval";
import { active, DurableOperations, bindOperationPorts, type Checked, type OperationProofs, type TargetLease } from "./durable-operations";
import { githubOperationJournal, type StoredOperation } from "./github-operation-journal";
import {
  DAY,
  operationQuestion,
  validOperation,
  verifyOperationDiscussion,
  type OperationRequest,
  type OperationDecision,
} from "../connectors/github-operation";
import { BrainStore } from "./store";

export interface OperationAnswer {
  id: string;
  event: string;
  person: string;
  app: string;
  org: string;
  brain: string;
  session: string;
  button?: "approve" | "deny";
  words?: string;
  context?: string[];
}

/** One instance in the repository Brain. Its transaction is the only way to acquire a send ticket. */
export class GitHubOperations {
  readonly lifecycle: DurableOperations<StoredOperation>;

  constructor(
    readonly store: BrainStore,
    readonly env: Env,
  ) { this.lifecycle = new DurableOperations(githubOperationJournal(store)); }
  ports(proof: Partial<OperationProofs<StoredOperation>>) {
    return bindOperationPorts(this.lifecycle, { offer: async () => null, decide: async () => null,
      verify: async () => ({ not: "unverified operation" }), receipt: () => null, ...proof });
  }
  row(id: string) {
    return this.lifecycle.journal.row(id)!;
  }
  async open(request: OperationRequest) {
    const scope = this.store.scope();
    const origin = parseScope(request.origin.brain);
    if (
      scope.kind !== "repo" ||
      scope.id !== request.repo ||
      scope.tenant !== origin.tenant ||
      origin.kind === "repo" ||
      !validOperation(request)
    )
      return false;
    if (
      request.personal &&
      request.personal.grant !==
        (await grantName({
          tenant: scope.tenant,
          chat_app_id: request.origin.app,
          tenant_key: request.origin.org,
          open_id: request.origin.person,
        }))
    )
      return false;
    if (
      request.origin.target.connector !== "feishu" ||
      request.origin.target.address.app_id !== request.origin.app
    )
      return false;
    if (operationQuestion(request, "feishu").length > 12000) return false;
    const frozen = JSON.stringify(request);
    const now = Date.now();
    if (await highPolicy(this.env, request) !== "wait") return false;
    const insert = () => {
      this.store.sql.exec(
        "INSERT OR IGNORE INTO github_operations(id,repo_id,number,proposal,phase,created,expires) VALUES (?,?,?,?,'pending',?,?)",
        request.id, request.repoId, request.number, frozen, now, now + DAY,
      );
    };
    let accepted: boolean;
    if (githubWriteMode(this.env) === "github-write") {
      const ports = this.ports({ offer: async () => ({ id: request.id, frozen, insert }) });
      try { accepted = await ports.offer(operationContext(request), operationKey(request.op), {}) === request.id; }
      catch (error) {
        if (!(error instanceof Error) || error.message !== "ineligible or closed offer") throw error;
        accepted = false;
      }
    } else accepted = this.lifecycle.offer(request.id, frozen, insert);

    if (accepted) void shadow(() => {
      if (this.row(request.id).phase === "pending") observeOperation(request, undefined, "wait");
    });
    return accepted;
  }
  private asking = new Map<string, Promise<"reask" | "waiting" | undefined>>();

  async askGithub(id: string) {
    const pending = this.asking.get(id);
    if (pending) return pending;
    const work = this.postOrRecoverQuestion(id);
    this.asking.set(id, work);
    try { return await work; }
    finally { this.asking.delete(id); }
  }

  private async postOrRecoverQuestion(id: string): Promise<"reask" | "waiting" | undefined> {
    const row = this.row(id);
    if (!active(row) || row.github_question || row.question_started===2) return;
    const r = JSON.parse(row.proposal) as OperationRequest;
    if (!r.installation) return;
    const token = await githubTokenFor(
      this.env,
      this.store.scope().tenant,
      r.repo,
      r.op.kind==="close" && r.op.object==="issue" ? "issue-close" : "review",
      r.installation,
      r.repoId,
    ).catch(() => undefined);
    if (token?.installation !== r.installation || !token) return "waiting";
    const body = operationQuestion(r, "github");
    const current = this.row(id);
    if (!active(current) || current.github_question) return;
    if (!(await this.env.BRAIN.getByName(r.origin.brain).githubBasisStands(r).catch(() => false))) return "waiting";
    const started =
      this.store.rows(
        "UPDATE github_operations SET question_started=1 WHERE id=? AND question_started=0 AND phase IN ('pending','approved') AND expires>? RETURNING id",
        id,
        Date.now(),
      ).length > 0;
    let q: CiComment | undefined;
    if (started) {
      const sent = await postApprovalQuestion(token.token, r, body);
      if (typeof sent === "object") q = sent;
      if(sent==="refused")this.store.sql.exec("UPDATE github_operations SET question_started=2 WHERE id=? AND github_question IS NULL",id);
    } else {
      const matches = (await pullComments(token.token, r))?.filter(
        (c) => c.bot && c.appId === this.env.GITHUB_APP_ID && c.body === body,
      );
      if (!matches) return "waiting";
      if (matches.length === 1) {
        const intact = await commentIntegrity(token.token, r, matches[0]);
        if (intact === null) return "waiting";
        if (intact) q = matches[0];
      }
      // A complete scan could not recover the original receipt. Never replace that question under an old approval.
      if (!q) return this.row(id)?.phase === "approved" ? "reask" : "waiting";
    }
    if (q?.appId && q.appId === this.env.GITHUB_APP_ID && q.bot)
      this.store.sql.exec(
        "UPDATE github_operations SET github_question=? WHERE id=? AND github_question IS NULL",
        JSON.stringify(q),
        id,
      );
  }
  #record(
    id: string,
    event: string,
    decision: "approve" | "veto" | "uncertain",
    winner?: OperationDecision,
  ) {
    const encoded = winner && JSON.stringify(winner);
    const record = (result: string) => {
      this.store.sql.exec("UPDATE github_operation_inputs SET state=? WHERE request=? AND event=?", decision, id, event);
      if (event.startsWith("feishu:"))
        this.store.sql.exec("UPDATE github_operation_word_work SET result=? WHERE request=? AND event=?", result, id, event);
    };
    if (decision !== "approve" || !winner || githubWriteMode(this.env) !== "github-write")
      return this.lifecycle.decide(id, decision, encoded, record);
    const request = JSON.parse(this.row(id).proposal) as OperationRequest;
    const via = winner.via === "github" ? "providerReply" : winner.event.startsWith("card:") ? "callerCard" : "callerReply";
    const ports = this.ports({ decide: async () => {
      if (await highPolicy(this.env, request, winner) !== "allow") return null;
      return { verdict: decision, winner: encoded, record, current: () => this.store.rows(
        "SELECT 1 FROM github_operation_inputs WHERE request=? AND event=? AND state IN ('checking','received')", id, event,
      ).length === 1 };
    } });
    return ports.decide(operationContext(request), id, via, event);
  }
  private eligible(r: OperationRequest, input: OperationAnswer) {
    const o = r.origin;
    return (
      !!r.personal &&
      o.brain === input.brain &&
      o.session === input.session &&
      o.person === input.person &&
      o.app === input.app &&
      o.org === input.org
    );
  }

  private inactiveAnswer(row: StoredOperation | undefined, input: OperationAnswer) {
    if (row?.phase !== "claimed") return "closed" as const;
    // A new decision cannot undo a dispatched write. If that attempt proves unsent,
    // however, an old approval cannot authorize a second attempt over this person's input.
    if (input.button !== "approve" && this.eligible(JSON.parse(row.proposal), input))
      this.store.sql.exec(
        `INSERT OR IGNORE INTO github_operation_inputs(request,event,state)
         SELECT ?,?,'after_claim' WHERE EXISTS(SELECT 1 FROM github_operation_jobs WHERE id=? AND result IS NULL)`,
        input.id, "feishu:" + input.event, input.id,
      );
    return "late" as const;
  }

  /** The verified Feishu receive path ends at this transaction. It stores no button queue. */
  fileWords(input: OperationAnswer): string {
    const row = this.row(input.id);
    if (
      !row ||
      input.button ||
      typeof input.words !== "string" ||
      !this.eligible(JSON.parse(row.proposal), input)
    )
      return "ineligible";
    const event = "feishu:" + input.event;
    return this.store.transaction(() => {
      const existing = this.store.rows<{ state: string }>(
        "SELECT state FROM github_operation_inputs WHERE request=? AND event=?",
        input.id,
        event,
      )[0];
      if (existing)
        return existing.state === "after_claim" ? "late" : existing.state === "checking"
          ? "filed"
          : existing.state === "uncertain" || existing.state === "clarify"
            ? "uncertain"
            : row.phase;
      if (!active(row)) return this.inactiveAnswer(row, input);
      this.store.sql.exec(
        "INSERT OR IGNORE INTO github_operation_inputs(request,event,state,evidence) VALUES (?,?,'checking',?)",
        input.id,
        event,
        JSON.stringify(input),
      );
      this.store.sql.exec(
        "INSERT INTO github_operation_word_work(request,event,due) VALUES (?,?,?)",
        input.id,
        event,
        Date.now(),
      );
      this.store.sql.exec("UPDATE github_operations SET revision=revision+1 WHERE id=?", input.id);
      return "filed";
    });
  }

  nextWakeAt() {
    return (
      this.store.rows<{ due: number | null }>(
        "SELECT MIN(due) AS due FROM github_operation_word_work",
      )[0]?.due ?? null
    );
  }

  async settleWords(now: number) {
    const work = this.store.rows<{
      request: string;
      event: string;
      evidence: string;
      result: string | null;
    }>(
      "SELECT w.request,w.event,i.evidence,w.result FROM github_operation_word_work w JOIN github_operation_inputs i ON w.request=i.request AND w.event=i.event WHERE w.due<=? ORDER BY i.rowid LIMIT 16",
      now,
    );
    for (const w of work) {
      const input = JSON.parse(w.evidence) as OperationAnswer;
      this.store.sql.exec(
        "UPDATE github_operation_word_work SET due=? WHERE request=? AND event=?",
        Date.now() + 30000,
        w.request,
        w.event,
      );
      try {
        const result = w.result ?? (await this.chat(input));
        this.store.sql.exec(
          "UPDATE github_operation_word_work SET result=? WHERE request=? AND event=?",
          result,
          w.request,
          w.event,
        );
        await this.env.BRAIN.getByName(input.brain).githubWordOutcome(
          input.id,
          input.event,
          result,
        );
        this.store.transaction(() => {
          this.store.sql.exec(
            "UPDATE github_operation_inputs SET evidence=NULL WHERE request=? AND event=?",
            w.request,
            w.event,
          );
          this.store.sql.exec(
            "DELETE FROM github_operation_word_work WHERE request=? AND event=?",
            w.request,
            w.event,
          );
        });
      } catch {
        // An unavailable model or original conversation is retried by the alarm. Until interpreted, the input blocks claim.
      }
    }
  }

  async withdrawIfTaskStopped(id: string) {
    const row = this.row(id);
    if (!active(row)) return row?.phase === "withdrawn";
    const {origin} = JSON.parse(row.proposal) as OperationRequest;
    // Only the originating Brain knows whether this worker was stopped. Let an RPC
    // failure abort this decision before writing anything; the caller can retry it.
    if (!origin.task || !await this.env.BRAIN.getByName(origin.brain).taskTurnStopped(origin.task)) return false;
    const current = this.row(id);
    if (!active(current)) return current?.phase === "withdrawn";
    this.lifecycle.journal.withdraw(id,true);
    return true;
  }
  async chat(input: OperationAnswer) {
    if (githubWriteMode(this.env) === "off") return this.verifyChat(input);
    const row = this.row(input.id);
    if (!active(row)) return this.inactiveAnswer(row, input);
    const verify = await callerVerifier(this.env, JSON.parse(row.proposal), !!input.button);
    return verify ? verify(this, input) : "ineligible";
  }
  async verifyChat(input: OperationAnswer) {
    const row = this.row(input.id);
    if (!active(row)) return this.inactiveAnswer(row, input);
    const r = JSON.parse(row.proposal) as OperationRequest;
    if (!r.personal || !this.eligible(r, input)) return "ineligible";
    const event = "feishu:" + input.event;
    const old = this.store.rows<{ state: string }>(
      "SELECT state FROM github_operation_inputs WHERE request=? AND event=?",
      r.id,
      event,
    )[0];
    if (old && old.state !== "checking") return old.state === "uncertain" ? "uncertain" : row.phase;
    if (!old && !input.button) {
      this.store.sql.exec(
        "INSERT INTO github_operation_inputs(request,event,state) VALUES (?,?,'checking')",
        r.id,
        event,
      );
      this.store.sql.exec("UPDATE github_operations SET revision=revision+1 WHERE id=?", r.id);
    }
    const verdict = input.button
      ? input.button === "deny"
        ? "veto"
        : "approve"
      : await interpretReply(
          this.env,
          operationQuestion(r, "feishu"),
          input.context ?? [],
          input.words ?? "",
          "operation",
        );
    if (verdict === "unreadable") {
      this.store.sql.exec(
        "UPDATE github_operation_inputs SET state='clarify' WHERE request=? AND event=? AND state='checking'",
        r.id,
        event,
      );
      return "unreadable";
    }
    if (input.button || verdict === "approve" || verdict === "veto" || verdict === "stop")
      this.store.sql.exec(
        "UPDATE github_operation_inputs SET state='superseded' WHERE request=? AND event LIKE 'feishu:%' AND state='clarify'",
        r.id,
      );
    const approved = verdict === "approve" && (await this.personalStands(r));
    if (verdict === "approve" && !approved) return this.#record(r.id, event, "uncertain");
    if (input.button && !old)
      this.store.sql.exec(
        "INSERT OR IGNORE INTO github_operation_inputs(request,event,state) VALUES (?,?,'received')",
        r.id,
        event,
      );
    return this.#record(
      r.id,
      event,
      approved ? "approve" : verdict === "stop" || verdict === "veto" ? "veto" : "uncertain",
      { via: "feishu", account: r.personal.account, event: input.event },
    );
  }
  async personalStands(r: OperationRequest) {
    if (!r.personal) return false;
    const live = await this.env.GITHUB_GRANTS.getByName(r.personal.grant).sees(r.repo, r.repoId);
    const stands = (
      typeof live === "object" &&
      live.push &&
      live.account === r.personal.account &&
      live.generation === r.personal.generation &&
      live.mark === r.personal.mark
    );
    await shadow(() => comparePersonalStanding(r, typeof live === "object" ? live : null, stands));
    return stands;
  }
  async comment(
    repo: number,
    number: number,
    installation: string,
    action: string,
    c: CiComment,
    signedAuthor: boolean,
  ) {
    const rows = this.store.rows<StoredOperation>(
      "SELECT * FROM github_operations WHERE repo_id=? AND number=? AND phase IN ('pending','approved') AND expires>?",
      repo,
      number,
      Date.now(),
    );
    for (const row of rows) {
      const r = JSON.parse(row.proposal) as OperationRequest;
      if (!r.installation || r.installation !== installation || !row.github_question) continue;
      if (r.origin.task && await this.withdrawIfTaskStopped(r.id)) continue;
      const q = JSON.parse(row.github_question) as CiComment;
      if (q.id === c.id && action !== "created") {
        this.lifecycle.journal.withdraw(r.id, true);
        continue;
      }
      if (c.bot || c.id <= q.id) continue;
      const event = "github:" + c.id;
      if (action !== "created") {
        const winner = row.winner ? (JSON.parse(row.winner) as OperationDecision) : undefined;
        this.store.sql.exec(
          "INSERT INTO github_operation_inputs(request,event,state) VALUES (?,?,'edited') ON CONFLICT(request,event) DO UPDATE SET state='edited', evidence=NULL",
          r.id,
          event,
        );
        this.store.sql.exec("UPDATE github_operations SET revision=revision+1 WHERE id=?", r.id);
        if (winner?.via === "github" && winner.reply.id === c.id)
          this.lifecycle.journal.withdraw(r.id, false);
        continue;
      }
      if (!signedAuthor) continue;
      const added = this.store.rows(
        "INSERT OR IGNORE INTO github_operation_inputs(request,event,state,evidence) VALUES (?,?,'checking',?) RETURNING event",
        r.id,
        event,
        JSON.stringify(c),
      );
      if (added.length)
        this.store.sql.exec("UPDATE github_operations SET revision=revision+1 WHERE id=?", r.id);
      if (
        !this.store.rows(
          "SELECT 1 FROM github_operation_inputs WHERE request=? AND event=? AND state='checking'",
          r.id,
          event,
        ).length
      )
        continue;
      const proof = await this.discussion(r, q);
      if (proof.state === "unknown") throw new Error("GitHub decision not verified");
      if (proof.state === "invalid") {
        this.lifecycle.journal.withdraw(r.id, false);
      } else if (proof.state === "veto") this.#record(r.id, event, "veto");
      else {
        const accepted = proof.approvals.find((reply) => reply.id === c.id);
        if (
          this.store.rows(
            "SELECT 1 FROM github_operation_inputs WHERE request=? AND event=? AND state='checking'",
            r.id,
            event,
          ).length
        )
          await this.#record(
            r.id,
            event,
            accepted ? "approve" : "uncertain",
            accepted && { via: "github", account: accepted.account, reply: accepted },
          );
      }
    }
  }
  async discussion(r: OperationRequest, q: CiComment) {
    const verify = await repositoryVerifier(this.env, r);
    return verify ? verify(this, r, q) : { state: "invalid" } as const;
  }
  async verifyDiscussion(r: OperationRequest, q: CiComment) {
    const token = await githubTokenFor(
      this.env,
      this.store.scope().tenant,
      r.repo,
      "read",
      r.installation,
      r.repoId,
    );
    if (!token?.installation || token.installation !== r.installation)
      return { state: "unknown" } as const;
    const evidence = this.store
      .rows<{ evidence: string }>(
        "SELECT evidence FROM github_operation_inputs WHERE request=? AND event LIKE 'github:%' AND evidence IS NOT NULL",
        r.id,
      )
      .map((row) => JSON.parse(row.evidence) as CiComment);
    return verifyOperationDiscussion(this.env, token.token, r, q, evidence);
  }
  async claim<T>(
    id: string,
    fresh: (r: OperationRequest, decision: OperationDecision) => Promise<Checked<T>>,
    book?: (ticket:T) => boolean,
  ): Promise<Checked<T>> {
    return this.lifecycle.claim(id, (row, winner) => this.verifyClaim(id, row, winner, fresh), book);
  }
  private async verifyClaim<T>(id: string, row: StoredOperation, encodedWinner: string,
    fresh: (r: OperationRequest, decision: OperationDecision) => Promise<Checked<T>>): Promise<Checked<T>> {
    const r = JSON.parse(row.proposal) as OperationRequest;
    const winner = JSON.parse(encodedWinner) as OperationDecision;
    if (r.origin.run && await this.env.BRAIN.getByName(r.origin.brain).githubWordsPending(id)) return {not:"a received decision is still being checked"};
    if (!(await this.env.BRAIN.getByName(r.origin.brain).githubBasisStands(r, winner)))
      return { not: "request or reply changed" };
    if (r.installation && (row.question_started!==2 || winner.via==="github")) {
      if (!row.github_question) return { not: "question unverified" };
      const current = await this.discussion(r, JSON.parse(row.github_question));
      if (current.state === "veto" || current.state === "invalid")
        await this.#record(id, "sync", "veto");
      if(current.state==="unknown")return {not:"GitHub discussion temporarily unavailable"};
      if (
        current.state !== "clear" ||
        (winner.via === "github" &&
          !current.approvals.some(
            (c) => c.id === winner.reply.id && c.account === winner.account,
          ))
      )
        return { not: "discussion changed" };
    }
    if (winner.via === "feishu" && !(await this.personalStands(r)))
      return { not: "personal grant changed" };
    if (await highPolicy(this.env, r, winner) !== "allow") return { not: "approval no longer covers this operation" };
    const result = await fresh(r, winner);
    void shadow(() => observeOperation(r, winner, "not" in result ? "refuse" : "allow", "not" in result));
    return result;
  }

  async claimForSend<T>(r: OperationRequest, fresh: (r: OperationRequest, winner: OperationDecision) => Promise<Checked<T>>,
    lease: (ticket: T) => TargetLease): Promise<Checked<{ ticket: T; nonce: string }>> {
    if (githubWriteMode(this.env) !== "github-write") {
      const nonce = crypto.randomUUID();
      const result = await this.claim(r.id, fresh, ticket => this.lifecycle.journal.book(r.id, nonce, lease(ticket)));
      return "ok" in result ? { ok: { ticket: result.ok, nonce } } : result;
    }
    let verified: { ticket: T } | undefined;
    let reason = "decision changed or already claimed";
    const ports = this.ports({ verify: async (_ctx, id, row, winner) => {
      const result = await this.verifyClaim(id, row, winner, fresh);
      if ("not" in result) { reason = result.not; return result; }
      verified = { ticket: result.ok };
      return { ok: lease(result.ok) };
    } });
    const claimed = await ports.claim(operationContext(r), r.id);
    return claimed && verified ? { ok: { ticket: verified.ticket, nonce: claimed.ticket } } : { not: reason };
  }
}
