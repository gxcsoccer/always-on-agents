import { githubWriteMode } from "../connectors/github-dispatch";
import { operationContext } from "../connectors/github-authority-shadow";
import { recheckOperation, readOperation, sendBinding } from "../connectors/github-high-dispatch";
import { sendAfterGithubClaim } from "../connectors/github-claimed-send";
import { signedPayload } from "../connectors/github-signed-commit";
import type { Env } from "../env";
import { githubTokenFor } from "../connectors/github-app";
import { getWith } from "../connectors/github-reviewers";
import { operationPlaceStands } from "../connectors/github-propose-operation";
import {
  sendApprovedWrite,
  type WriteTicket,
  type OperationReceipt,
} from "../connectors/github-approved-write";
import type { OperationRequest, OperationDecision } from "../connectors/github-operation";
import { GitHubOperations } from "./github-operations";
import { BrainStore } from "./store";

interface Job {
  id: string;
  phase: string;
  proposal: string;
  winner: string | null;
  github_question: string | null;
  question_started: number;
  expires: number;
  nonce: string | null;
  ticket: string | null;
  result: string | null;
}
export interface HeldOperation {
  request: OperationRequest;
  ticket: WriteTicket;
}

/** A lost response resumes at readback. Only the invocation that booked the repository lock may send. */
export class OperationRunner {
  constructor(
    readonly store: BrainStore,
    readonly env: Env,
    readonly approvals: GitHubOperations,
  ) {}
  track(r: OperationRequest) {
    this.store.sql.exec(
      "INSERT OR IGNORE INTO github_operation_jobs(id,due) VALUES (?,?)",
      r.id,
      Date.now(),
    );
  }
  nextWakeAt() {
    return (
      this.store.rows<{ at: number | null }>(
        "SELECT MIN(CASE WHEN o.phase!='pending' THEN j.due WHEN o.github_question IS NOT NULL OR json_extract(o.proposal,'$.installation') IS NULL OR (o.question_started=2 AND json_extract(o.proposal,'$.personal') IS NOT NULL) THEN o.expires ELSE MIN(o.expires,j.due) END) AS at FROM github_operation_jobs j JOIN github_operations o USING(id) WHERE j.delivered=0",
      )[0]?.at ?? null
    );
  }
  held(id: string, nonce: string): HeldOperation | null {
    const row = this.store.rows<Job>(
      "SELECT o.id,o.phase,o.proposal,o.winner,o.github_question,o.question_started,o.expires,j.nonce,j.ticket,j.result FROM github_operations o JOIN github_operation_jobs j USING(id) WHERE o.id=? AND o.phase='claimed' AND j.nonce=? AND j.result IS NULL",
      id,
      nonce,
    )[0];
    return row?.ticket
      ? { request: JSON.parse(row.proposal), ticket: JSON.parse(row.ticket) }
      : null;
  }
  async settle(now: number) {
    const rows = this.store.rows<Job>(
      "SELECT o.id,o.phase,o.proposal,o.winner,o.github_question,o.question_started,o.expires,j.nonce,j.ticket,j.result FROM github_operations o JOIN github_operation_jobs j USING(id) WHERE j.delivered=0 AND j.due<=? AND (o.phase!='pending' OR o.expires<=? OR (o.github_question IS NULL AND json_extract(o.proposal,'$.installation') IS NOT NULL AND (o.question_started!=2 OR json_extract(o.proposal,'$.personal') IS NULL))) ORDER BY j.due LIMIT 8",
      now,
      now,
    );
    for (const row of rows) {
      this.store.sql.exec(
        "UPDATE github_operation_jobs SET due=? WHERE id=?",
        Date.now() + 30000,
        row.id,
      );
      try {
        await this.step(row);
      } catch {
        /* Alarm retries the recorded stage; it can never mint a second ticket. */
      }
    }
  }
  private async explainWait(r: OperationRequest) {
    const event = "notice:question-wait";
    if (this.store.rows("SELECT 1 FROM github_operation_inputs WHERE request=? AND event=?", r.id, event).length) return;
    await this.env.BRAIN.getByName(r.origin.brain).githubOperationQuestionWaiting(r);
    this.store.sql.exec("INSERT OR IGNORE INTO github_operation_inputs(request,event,state) VALUES(?,?,'notified')", r.id, event);
  }
  private async finish(r: OperationRequest, result: OperationReceipt, nonce?: string | null) {
    const receipt = { id: r.id, outcome: result.state, encoded: JSON.stringify(result) };
    if (nonce && githubWriteMode(this.env) === "github-write") {
      const ports = this.approvals.ports({ receipt: () => receipt });
      await ports.settle(operationContext(r), { ticket: nonce }, { outcome: result.state, evidence: [] });
    } else this.approvals.lifecycle.settle(() => receipt);
  }
  private async step(j: Job) {
    const r = JSON.parse(j.proposal) as OperationRequest;
    const origin = this.env.BRAIN.getByName(r.origin.brain);
    if (j.result) {
      const result = JSON.parse(j.result) as OperationReceipt;
      if (r.op.kind === "signed" && r.origin.task && result.state === "done" && result.oid)
        await this.env.TASKS.getByName(r.origin.task).noteSignedCommit(r, result.oid);
      await origin.githubOperationOutcome(r, result, j.ticket !== null);
      this.store.sql.exec("UPDATE github_operation_jobs SET delivered=1 WHERE id=?", j.id);
      return;
    }
    if (j.phase === "claimed" && j.ticket) {
      const ticket = JSON.parse(j.ticket) as WriteTicket;
      if (Date.now() < ticket.until) {
        this.store.sql.exec(
          "UPDATE github_operation_jobs SET due=? WHERE id=?",
          ticket.until,
          j.id,
        );
        return;
      }
      const unknown: OperationReceipt = {
        state: "unknown",
        why: "the previous send has no verifiable receipt",
      };
      if (ticket.credential === "personal" && r.personal) {
        await this.finish(
          r,
          await this.env.GITHUB_GRANTS.getByName(r.personal.grant).readOperationResult(r, ticket), j.nonce,
        );
        return;
      }
      const read =
        r.installation &&
        (await githubTokenFor(
          this.env,
          this.store.scope().tenant,
          r.repo,
          "read",
          r.installation,
          r.repoId,
        ));
      await this.finish(
        r,
        read && read.installation === r.installation
          ? await readOperation(this.env, getWith(read.token), r, ticket)
          : unknown, j.nonce,
      );
      return;
    }
    if (j.expires <= Date.now() || ["refused", "withdrawn"].includes(j.phase)) {
      await this.finish(r, {
        state: "refused",
        why:
          j.phase === "refused"
            ? "a qualified veto was received"
            : "the request expired or was withdrawn",
      });
      return;
    }
    if (j.phase === "pending") {
      if (j.question_started === 2 && !r.personal)
        await this.finish(r, { state: "refused", why: "the GitHub approval question was refused" });
      else if (!j.github_question && r.installation && await this.approvals.askGithub(r.id) === "waiting") await this.explainWait(r);
      return;
    }
    if (j.phase !== "approved" || !j.winner) return;
    if (r.installation && !j.github_question && j.question_started !== 2) {
      const recovery = await this.approvals.askGithub(r.id);
      if (recovery === "waiting") await this.explainWait(r);
      const current = this.approvals.row(r.id);
      if (recovery === "reask" && current.phase === "approved" && !current.github_question) {
        this.approvals.lifecycle.journal.withdraw(r.id, true);
        await this.finish(r, {state: "refused", why: "original GitHub question could not be verified", needsNewApproval: true});
      }
      return;
    }
    const winner = JSON.parse(j.winner) as OperationDecision;
    const person = winner.via === "feishu";
    let token: string | undefined;
    const claimed = await this.approvals.claimForSend<WriteTicket>(
      r,
      async (frozen, by) => {
        if (!(await operationPlaceStands(this.env, frozen)))
          return { not: "requester's conversation or repository access changed" };
        let account: number;
        if (by.via === "feishu") {
          if (!frozen.personal || by.account !== frozen.personal.account)
            return { not: "invalid personal binding" };
          const broker = this.env.GITHUB_GRANTS.getByName(frozen.personal.grant);
          if (!(await broker.operationStands(frozen)))
            return { not: "personal access or frozen target changed" };
          account = frozen.personal.account;
        } else {
          if (!frozen.installation || !j.github_question)
            return { not: "installation is not an eligible executor" };
          const use =
            frozen.op.kind === "signed"
              ? "signed"
              : frozen.op.kind === "merge"
                ? "merge"
                : frozen.op.kind === "close" && frozen.op.object === "issue"
                  ? "issue-close"
                  : "review";
          const credential = await githubTokenFor(
            this.env,
            this.store.scope().tenant,
            frozen.repo,
            use,
            frozen.installation,
            frozen.repoId,
          );
          if (
            !credential ||
            credential.installation !== frozen.installation ||
            !(await recheckOperation(this.env,
              getWith(credential.token),
              frozen,
              await signedPayload(this.env, frozen),
            ))
          )
            return { not: "installation or frozen target changed" };
          account = JSON.parse(j.github_question).account;
          token = credential.token;
        }
        const started = Date.now();
        return {
          ok: {
            credential: person ? "personal" : "installation",
            account,
            started,
            until: started + 30000,
          },
        };
      },
      ticket => ({
        target: r.op.kind === "signed" ? r.repoId + ":ref:" + r.op.ref : r.repoId + ":" + r.number,
        expires: j.expires, due: ticket.until, encodedTicket: JSON.stringify(ticket),
      }),
    );
    if ("not" in claimed) {
      if (claimed.not === "GitHub discussion temporarily unavailable") await this.explainWait(r);
      if (
        [
          "requester's conversation or repository access changed",
          "personal access or frozen target changed",
          "installation or frozen target changed",
          "personal grant changed",
          "request or reply changed",
          "discussion changed",
          "approval no longer covers this operation",
        ].includes(claimed.not)
      )
        await this.finish(r, { state: "refused", why: claimed.not });
      return;
    }
    // The owner has just won the durable claim. Keep the native send bound to this
    // request in this isolate; a serialized ticket cannot recreate the invocation.
    const result = await sendAfterGithubClaim(r.id, async () =>
      person && r.personal
        ? await this.env.GITHUB_GRANTS.getByName(r.personal.grant).sendClaimedOperation(
            this.store.scopeName(),
            r.id,
            claimed.ok.nonce,
          )
        : token
          ? await sendApprovedWrite(
              token,
              r,
              claimed.ok.ticket,
              await signedPayload(this.env, r),
              async () => !!(await signedPayload(this.env, r)),
            )
          : { state: "unknown" as const, why: "execution credential unavailable" }, await sendBinding(this.env, r)
    );
    await this.finish(r, result, claimed.ok.nonce);
  }
}
