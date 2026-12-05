import type { Env } from "../env";
import { registry } from "../registry";
import { isCommitId } from "../git-object-id";
import type { OperationRequest } from "../connectors/github-operation";
import type { OperationReceipt } from "../connectors/github-approved-write";
import type { BrainStore } from "./store";
import { has } from "./workflow-records";

type Source = {
  binding: string;
  resource: number;
  installation: string;
  tool: string;
  owner: string;
  hops: number;
};
const retained = 7 * 86_400_000;

export class WorkflowEffectReceipts {
  constructor(
    private env: Env,
    private store: BrainStore,
  ) {}

  remember(call: string, source: Source) {
    if (this.env.TEAM_WORKFLOWS !== "dispatch") return;
    const db = this.store.sql;
    db.exec(
      "CREATE TABLE IF NOT EXISTS workflow_effect_calls(call TEXT PRIMARY KEY, binding TEXT, resource INTEGER, installation TEXT, tool TEXT, owner TEXT, hops INTEGER, expires INTEGER)",
    );
    db.exec("CREATE INDEX IF NOT EXISTS workflow_effect_expiry ON workflow_effect_calls(expires)");
    db.exec("DELETE FROM workflow_effect_calls WHERE expires<=?", Date.now());
    db.exec(
      "INSERT OR IGNORE INTO workflow_effect_calls VALUES(?,?,?,?,?,?,?,?)",
      call,
      source.binding,
      source.resource,
      source.installation,
      source.tool,
      source.owner,
      source.hops,
      Date.now() + retained,
    );
  }

  private source(call: string) {
    if (this.env.TEAM_WORKFLOWS !== "dispatch" || !has(this.store, "workflow_effect_calls")) return;
    return this.store.rows<Source>(
      "SELECT binding,resource,installation,tool,owner,hops FROM workflow_effect_calls WHERE call=? AND expires>?",
      call,
      Date.now(),
    )[0];
  }

  // The grant's journal owns the immutable GitHub comment ID. A tool result or a copied marker cannot supply it.
  async comment(call: string) {
    const source = this.source(call);
    if (source?.tool !== "github_comment") return;
    const op = await this.env.GITHUB_GRANTS.getByName(source.owner).op(call);
    if (
      op?.kind !== "comment" ||
      op.stage !== "posted" ||
      op.brain !== this.store.scopeName() ||
      op.repo_id !== source.resource ||
      !op.comment ||
      !Number.isSafeInteger(op.comment.id) ||
      op.comment.id <= 0
    )
      return;
    const receipt = await this.publish(call, source, "comment:" + op.comment.id);
    return { receipt, output: { posted: true, url: op.comment.url } };
  }

  async postedComment(call: string, owner: string, resource: number, id: number) {
    const source = this.source(call);
    if (
      source?.tool === "github_comment" &&
      source.owner === owner &&
      source.resource === resource &&
      Number.isSafeInteger(id) &&
      id > 0
    )
      await this.publish(call, source, "comment:" + id);
  }

  async operation(request: OperationRequest, result: OperationReceipt) {
    if (result.state !== "done" || request.origin.brain !== this.store.scopeName()) return;
    const call = request.origin.call;
    const source = this.source(call);
    if (!source || source.resource !== request.repoId) return;
    let ref: string;
    if (
      request.op.kind === "review" &&
      source.tool ===
        (request.op.verdict === "APPROVE" ? "review.approve" : "review.request_changes") &&
      typeof result.reviewId === "number" &&
      Number.isSafeInteger(result.reviewId) &&
      result.reviewId > 0
    ) {
      ref = "review:" + result.reviewId;
    } else if (
      ((request.op.kind === "signed" && source.tool === "commit.signed") ||
        (request.op.kind === "merge" && source.tool === "pull.merge")) &&
      isCommitId(result.oid)
    ) {
      ref = "commit:" + result.oid.toLowerCase();
    } else return;
    const proposal = this.store.rows<{ proposal: string }>(
      "SELECT proposal FROM github_operation_origins WHERE id=?",
      request.id,
    )[0];
    if (!proposal) return;
    const stored = JSON.parse(proposal.proposal) as OperationRequest;
    if (
      stored.origin.call !== call ||
      stored.repoId !== source.resource ||
      stored.id !== request.id ||
      stored.op.kind !== request.op.kind
    )
      return;
    await this.publish(call, source, ref);
  }

  private async publish(call: string, source: Source, ref: string) {
    const tenant = this.store.scope().tenant;
    const receipt = JSON.stringify([call, ref]);
    this.store.sql.exec(
      "INSERT OR IGNORE INTO workflow_marks(tenant,binding,kind,key,value) VALUES(?,?,'effect',?,?)",
      tenant,
      source.binding,
      receipt,
      JSON.stringify({ hops: source.hops }),
    );
    try {
      await registry(this.env).recordWorkflowEffect(
        tenant,
        source.resource,
        source.installation,
        ref,
        { origin: source.binding, receipt, hops: source.hops },
      );
    } catch {
      this.store.log("workflow_effect_index_unavailable", {});
    }
    return receipt;
  }
}
