import { shadow } from "../connector-shadow";
import { comparePersonalStanding, observeOperation } from "../connectors/github-authority-shadow";
import type { Env } from "../env";
import { parseScope } from "../events";
import { githubTokenFor } from "../connectors/github-app";
import { grantName } from "../connectors/github-grant";
import {
  interpretReply,
  postApprovalQuestion,
  pristine,
  pullComments,
  type CiComment,
} from "../connectors/github-ci-approval";
import { recheckAndClaim, type WriteDecision } from "../connectors/github-prewrite";
import {
  DAY,
  operationQuestion,
  validOperation,
  verifyOperationDiscussion,
  type OperationRequest,
  type OperationDecision,
} from "../connectors/github-operation";
import { BrainStore } from "./store";

type Phase = "pending" | "approved" | "refused" | "expired" | "claimed" | "withdrawn";
interface RecordRow {
  id: string;
  proposal: string;
  phase: Phase;
  revision: number;
  expires: number;
  winner: string | null;
  github_question: string | null;
  question_started: number;
}
const active = (row?: RecordRow) =>
  !!row && (row.phase === "pending" || row.phase === "approved") && row.expires > Date.now();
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
  constructor(
    readonly store: BrainStore,
    readonly env: Env,
  ) {}
  row(id: string) {
    return this.store.rows<RecordRow>("SELECT * FROM github_operations WHERE id=?", id)[0];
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
    this.store.sql.exec(
      "INSERT OR IGNORE INTO github_operations(id,repo_id,number,proposal,phase,created,expires) VALUES (?,?,?,?,'pending',?,?)",
      request.id,
      request.repoId,
      request.number,
      frozen,
      now,
      now + DAY,
    );
    const stored = this.row(request.id);
    const accepted = stored?.proposal === frozen && active(stored);
    if (accepted && stored.phase === "pending") void shadow(() => observeOperation(request, undefined, "wait"));
    return accepted;
  }
  async askGithub(id: string) {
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
    );
    if (token?.installation !== r.installation || !token) return;
    const body = operationQuestion(r, "github");
    const current = this.row(id);
    if (!active(current) || current.github_question) return;
    if (!(await this.env.BRAIN.getByName(r.origin.brain).githubBasisStands(r))) return;
    const started =
      this.store.rows(
        "UPDATE github_operations SET question_started=1 WHERE id=? AND question_started=0 AND phase='pending' AND expires>? RETURNING id",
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
      if (matches?.length === 1 && (await pristine(token.token, r, matches[0]))) q = matches[0];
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
    return this.store.transaction(() => {
      const row = this.row(id);
      if (!active(row)) return row?.phase === "claimed" ? "late" : "closed";
      this.store.sql.exec(
        "UPDATE github_operation_inputs SET state=? WHERE request=? AND event=?",
        decision,
        id,
        event,
      );
      if (decision === "veto")
        this.store.sql.exec(
          "UPDATE github_operations SET phase='refused', revision=revision+1 WHERE id=?",
          id,
        );
      else if (decision === "approve" && winner && row.phase === "pending")
        this.store.sql.exec(
          "UPDATE github_operations SET phase='approved', winner=?, revision=revision+1 WHERE id=?",
          JSON.stringify(winner),
          id,
        );
      const result = decision === "uncertain" ? "uncertain" : this.row(id).phase;
      if (event.startsWith("feishu:"))
        this.store.sql.exec(
          "UPDATE github_operation_word_work SET result=? WHERE request=? AND event=?",
          result,
          id,
          event,
        );
      return result;
    });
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
        return existing.state === "checking"
          ? "filed"
          : existing.state === "uncertain" || existing.state === "clarify"
            ? "uncertain"
            : row.phase;
      if (!active(row)) return row.phase === "claimed" ? "late" : "closed";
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

  async chat(input: OperationAnswer) {
    const row = this.row(input.id);
    if (!active(row)) return row?.phase === "claimed" ? "late" : "closed";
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
    const rows = this.store.rows<RecordRow>(
      "SELECT * FROM github_operations WHERE repo_id=? AND number=? AND phase IN ('pending','approved') AND expires>?",
      repo,
      number,
      Date.now(),
    );
    for (const row of rows) {
      const r = JSON.parse(row.proposal) as OperationRequest;
      if (!r.installation || r.installation !== installation || !row.github_question) continue;
      const q = JSON.parse(row.github_question) as CiComment;
      if (q.id === c.id && action !== "created") {
        this.store.sql.exec(
          "UPDATE github_operations SET phase='withdrawn', revision=revision+1 WHERE id=?",
          r.id,
        );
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
          this.store.sql.exec("UPDATE github_operations SET phase='withdrawn' WHERE id=?", r.id);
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
        this.store.sql.exec(
          "UPDATE github_operations SET phase='withdrawn' WHERE id=? AND phase IN ('pending','approved')",
          r.id,
        );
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
          this.#record(
            r.id,
            event,
            accepted ? "approve" : "uncertain",
            accepted && { via: "github", account: accepted.account, reply: accepted },
          );
      }
    }
  }
  async discussion(r: OperationRequest, q: CiComment) {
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
    fresh: (r: OperationRequest, decision: OperationDecision) => Promise<WriteDecision<T, string>>,
    book?: (ticket:T) => boolean,
  ): Promise<WriteDecision<T, string>> {
    return recheckAndClaim<{ ticket: T; revision: number }, T, string>({
      recheck: async (): Promise<WriteDecision<{ ticket: T; revision: number }, string>> => {
        const row = this.row(id);
        if (!active(row) || row.phase !== "approved" || !row.winner)
          return { not: "no current approval" };
        if (
          this.store.rows(
            "SELECT 1 FROM github_operation_inputs WHERE request=? AND state IN ('checking','clarify') LIMIT 1",
            id,
          ).length
        )
          return { not: "a received decision is still being checked" };
        const r = JSON.parse(row.proposal) as OperationRequest;
        const winner = JSON.parse(row.winner) as OperationDecision;
        if (r.origin.run && await this.env.BRAIN.getByName(r.origin.brain).githubWordsPending(id)) return {not:"a received decision is still being checked"};
        if (!(await this.env.BRAIN.getByName(r.origin.brain).githubBasisStands(r, winner)))
          return { not: "request or reply changed" };
        if (r.installation && (row.question_started!==2 || winner.via==="github")) {
          if (!row.github_question) return { not: "question unverified" };
          const current = await this.discussion(r, JSON.parse(row.github_question));
          if (current.state === "veto" || current.state === "invalid")
            this.#record(id, "sync", "veto");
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
        const result = await fresh(r, winner);
        void shadow(() => observeOperation(r, winner, "not" in result ? "refuse" : "allow", "not" in result));
        return "not" in result ? result : { ok: { ticket: result.ok, revision: row.revision } };
      },
      claim: ({ ticket, revision }) =>
        this.store.transaction(() => {
          const changed = this.store.rows(
            "UPDATE github_operations SET phase='claimed' WHERE id=? AND revision=? AND phase='approved' AND expires>? AND NOT EXISTS(SELECT 1 FROM github_operation_inputs WHERE request=? AND state IN ('checking','clarify')) RETURNING id",
            id,
            revision,
            Date.now(),
            id,
          );
          if (!changed.length) return {not:"decision changed or already claimed"};
          if (book && !book(ticket)) {
            this.store.sql.exec("UPDATE github_operations SET phase='approved' WHERE id=?",id);
            return {not:"another approved operation holds this target"};
          }
          return {ok:ticket};
        }),
    });
  }
}
