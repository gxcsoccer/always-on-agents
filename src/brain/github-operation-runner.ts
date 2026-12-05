import { signedPayload } from "../connectors/github-signed-commit";
import type { Env } from "../env";
import { githubTokenFor } from "../connectors/github-app";
import { getWith } from "../connectors/github-reviewers";
import { operationPlaceStands } from "../connectors/github-propose-operation";
import {
  operationReadback,
  sendApprovedWrite,
  targetStands,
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
  private finish(r: OperationRequest, result: OperationReceipt) {
    this.store.transaction(() => {
      this.store.sql.exec(
        "UPDATE github_operation_jobs SET result=?,due=? WHERE id=? AND result IS NULL",
        JSON.stringify(result),
        Date.now(),
        r.id,
      );
      if (result.state === "refused")
        this.store.sql.exec(
          "UPDATE github_operations SET phase='withdrawn' WHERE id=? AND phase IN ('approved','pending')",
          r.id,
        );
      if (result.state !== "unknown")
        this.store.sql.exec("DELETE FROM github_operation_locks WHERE request=?", r.id);
    });
  }
  private async step(j: Job) {
    const r = JSON.parse(j.proposal) as OperationRequest;
    const origin = this.env.BRAIN.getByName(r.origin.brain);
    if (j.result) {
      const result = JSON.parse(j.result) as OperationReceipt;
      if (r.op.kind === "signed" && r.origin.task && result.state === "done" && result.oid)
        await this.env.TASKS.getByName(r.origin.task).noteSignedCommit(r, result.oid);
      await origin.githubOperationOutcome(r, result);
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
        this.finish(
          r,
          await this.env.GITHUB_GRANTS.getByName(r.personal.grant).readOperationResult(r, ticket),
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
      this.finish(
        r,
        read && read.installation === r.installation
          ? await operationReadback(getWith(read.token), r, ticket)
          : unknown,
      );
      return;
    }
    if (j.expires <= Date.now() || ["refused", "withdrawn"].includes(j.phase)) {
      this.finish(r, {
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
        this.finish(r, { state: "refused", why: "the GitHub approval question was refused" });
      else if (!j.github_question && r.installation) await this.approvals.askGithub(r.id);
      return;
    }
    if (j.phase !== "approved" || !j.winner) return;
    const winner = JSON.parse(j.winner) as OperationDecision;
    const person = winner.via === "feishu",
      nonce = crypto.randomUUID();
    let token: string | undefined;
    const claimed = await this.approvals.claim<WriteTicket>(
      r.id,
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
            !(await targetStands(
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
      (ticket) => {
        const key =
          r.op.kind === "signed" ? r.repoId + ":ref:" + r.op.ref : r.repoId + ":" + r.number;
        this.store.sql.exec(
          "DELETE FROM github_operation_locks WHERE target=? AND expires<=?",
          key,
          Date.now(),
        );
        if (
          !this.store.rows(
            "INSERT OR IGNORE INTO github_operation_locks(target,request,expires) VALUES (?,?,?) RETURNING target",
            key,
            r.id,
            j.expires,
          ).length
        )
          return false;
        this.store.sql.exec(
          "UPDATE github_operation_jobs SET nonce=?,ticket=?,due=? WHERE id=?",
          nonce,
          JSON.stringify(ticket),
          ticket.until,
          r.id,
        );
        return true;
      },
    );
    if ("not" in claimed) {
      if (
        [
          "requester's conversation or repository access changed",
          "personal access or frozen target changed",
          "installation or frozen target changed",
          "personal grant changed",
          "request or reply changed",
          "discussion changed",
        ].includes(claimed.not)
      )
        this.finish(r, { state: "refused", why: claimed.not });
      return;
    }
    // The owner has just won the durable claim. Keep the native send bound to this
    // request in this isolate; a serialized ticket cannot recreate the invocation.
    const invocation = new ClaimedSend(r.id, async () =>
      person && r.personal
        ? await this.env.GITHUB_GRANTS.getByName(r.personal.grant).sendClaimedOperation(
            this.store.scopeName(),
            r.id,
            nonce,
          )
        : token
          ? await sendApprovedWrite(
              token,
              r,
              claimed.ok,
              await signedPayload(this.env, r),
              async () => !!(await signedPayload(this.env, r)),
            )
          : { state: "unknown" as const, why: "execution credential unavailable" }
    );
    const result = await redeemGithubSend(invocation, r.id);
    this.finish(r, result);
  }
}

class ClaimedSend {
  async provider(): Promise<never> { throw new Error("a claimed send has no generic provider access"); }
  readonly #request: string;
  #send: (() => Promise<OperationReceipt>) | undefined;
  constructor(request: string, send: () => Promise<OperationReceipt>) {
    this.#request = request;
    this.#send = send;
  }
  static owns(value: unknown): value is ClaimedSend {
    return typeof value === "object" && value !== null && #request in value;
  }
  redeem(request: string): Promise<OperationReceipt> {
    const send = this.#send;
    if (request !== this.#request || !send) return Promise.resolve({ state: "refused", why: "claim does not cover this send" });
    this.#send = undefined;
    return send();
  }
}

/** The same send capability used by the owner. The constructor stays inside this module. */
export async function redeemGithubSend(invocation: unknown, request: string): Promise<OperationReceipt> {
  if (!ClaimedSend.owns(invocation)) return { state: "refused", why: "a live owner claim is required" };
  return invocation.redeem(request);
}
