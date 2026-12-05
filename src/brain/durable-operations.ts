import { shadow } from "../connector-shadow";
import { comparePolicy, evaluatePolicy, type Decision, type PolicyInput } from "../connector-policy";
import { bindOnceApproval, type ApprovalScope } from "./once-approvals";
import type { BrainStore } from "./store";
import type { Claim, Ctx, HostPorts, Json, Result, Via } from "../connectors/declarations";

export type Phase = "pending" | "approved" | "refused" | "expired" | "claimed" | "withdrawn";
export interface OperationRow { proposal: string; phase: Phase; revision: number; expires: number; winner: string | null }
export type Checked<T> = { ok: T } | { not: string };
type Settlement = { id: string; outcome: Result["outcome"]; encoded: string };
export interface TargetLease { target: string; expires: number; due: number; encodedTicket: string }
export type Verdict = "approve" | "veto" | "uncertain";
export const active = (row?: OperationRow) =>
  !!row && (row.phase === "pending" || row.phase === "approved") && row.expires > Date.now();

// The storage owner implements these synchronous writes against its original rows.
// Exactly one transaction owns the phase change, the target lock and the recovery ticket.
export interface OperationJournal<R extends OperationRow> {
  transaction<T>(step: () => T): T;
  row(id: string): R | undefined;
  transition(id: string, phase: "approved" | "refused", winner?: string): void;
  checking(id: string): boolean;
  consume(id: string, revision: number): boolean;
  unclaim(id: string): void;
  claimState(id: string, ticket: string): "active" | "settled" | undefined;
  book(id: string, nonce: string, lease: TargetLease): boolean;
  withdraw(id: string, bump: boolean): void;
  save(id: string, outcome: Result["outcome"], encoded: string): void;
}

// Both effect claims and workflow activations record a decision inside the transaction of their owner.
export function recordDurableDecision<R extends OperationRow>(
  journal: Pick<OperationJournal<R>, "row" | "transition">, id: string, verdict: Verdict,
  winner: string | undefined, record: (result: Phase | "uncertain") => void, current: () => boolean,
) {
  const row = journal.row(id);
  if (!row || !active(row)) return row?.phase === "claimed" ? "late" : "closed";
  if (!current()) return "closed";
  let phase = row.phase;
  if (verdict === "veto") {
    phase = "refused";
    journal.transition(id, phase);
  } else if (verdict === "approve" && winner && phase === "pending") {
    phase = "approved";
    journal.transition(id, phase, winner);
  }
  const result = verdict === "uncertain" ? verdict : phase;
  record(result);
  return result;
}

export class DurableOperations<R extends OperationRow> {
  constructor(readonly journal: OperationJournal<R>) {}

  offer(id: string, frozen: string, insert: () => void): boolean {
    return this.journal.transaction(() => {
      insert();
      const row = this.journal.row(id);
      return row?.proposal === frozen && active(row);
    });
  }

  decide(id: string, verdict: Verdict, winner: string | undefined, record: (result: Phase | "uncertain") => void,
    current: () => boolean = () => true) {
    return this.journal.transaction(() => recordDurableDecision(this.journal, id, verdict, winner, record, current));
  }

  async claim<T>(id: string, verify: (row: R, winner: string) => Promise<Checked<T>>,
    book?: (ticket: T) => boolean): Promise<Checked<T>> {
    const row = this.journal.row(id);
    if (!row || !active(row) || row.phase !== "approved" || !row.winner) return { not: "no current approval" };
    if (this.journal.checking(id)) return { not: "a received decision is still being checked" };
    const checked = await verify(row, row.winner);
    if ("not" in checked) return checked;
    return this.journal.transaction(() => {
      if (!this.journal.consume(id, row.revision)) return { not: "decision changed or already claimed" };
      if (book && !book(checked.ok)) {
        this.journal.unclaim(id);
        return { not: "another approved operation holds this target" };
      }
      return checked;
    });
  }

  settle(resolve: () => Settlement | null, held?: Claim): void {
    this.journal.transaction(() => {
      const receipt = resolve();
      if (!receipt) throw Error("unverified operation receipt");
      if (held) {
        const state = this.journal.claimState(receipt.id, held.ticket);
        if (!state) throw Error("unverified operation receipt");
        if (state === "settled") return;
      }
      this.journal.save(receipt.id, receipt.outcome, receipt.encoded);
    });
  }
}

type OperationPorts = Pick<HostPorts, "offer" | "decide" | "claim" | "settle">;

// A connector supplies verified facts to the owner. These hooks are private to the owner;
// the adapter never receives these four ports or a way to call the sender.
// The host captures the policy shown and the executor actually verified for this call. Resolve
// its ledger only inside shadow(), after the native transaction has committed.
type PolicyObservation = () => {
  store: BrainStore; scope: ApprovalScope; input: Omit<PolicyInput, "once" | "receipt">; live: Decision;
};
export interface OperationProofs<R extends OperationRow> {
  offer(ctx: Ctx, tool: string, args: Json): Promise<{ id: string; frozen: string; insert(): void; policy?: PolicyObservation } | null>;
  decide(ctx: Ctx, id: string, via: Via, evidence: string): Promise<{
    verdict: Verdict; winner?: string; policy?: PolicyObservation; current(): boolean; record(result: Phase | "uncertain"): void;
  } | null>;
  verify(ctx: Ctx, id: string, row: R, winner: string): Promise<Checked<TargetLease>>;
  // Resolve the ticket and corroborate the receipt against durable owner evidence at settlement.
  receipt(ctx: Ctx, claim: Claim, result: Result): Settlement | null;
}

export function bindOperationPorts<R extends OperationRow>(owner: DurableOperations<R>, proof: OperationProofs<R>): OperationPorts {
  const observe = (policy: PolicyObservation, id: string, approval?: { via: Via; evidence: string; winner: string }) => shadow(() => {
    if (approval && owner.journal.row(id)?.winner !== approval.winner) return;
    const { store, input, scope, live } = policy();
    const once = bindOnceApproval(store, scope);
    const receipt = approval && { via: approval.via, evidence: approval.evidence, as: scope.executor.kind, call: scope.ctx.event };
    comparePolicy(input.tier, live, evaluatePolicy({ ...input, once, receipt }));
  });
  return {
    async offer(ctx, tool, args) {
      const offer = await proof.offer(ctx, tool, args);
      if (!offer || !owner.offer(offer.id, offer.frozen, () => offer.insert())) throw Error("ineligible or closed offer");
      if (offer.policy) await observe(offer.policy, offer.id);
      return offer.id;
    },
    async decide(ctx, proposal, via, evidence) {
      const verified = await proof.decide(ctx, proposal, via, evidence);
      if (!verified) return "ineligible";
      const result = owner.decide(proposal, verified.verdict, verified.winner, r => verified.record(r), () => verified.current());
      if (verified.policy && result === "approved" && verified.verdict === "approve" && verified.winner)
        await observe(verified.policy, proposal, { via, evidence, winner: verified.winner });
      return result;
    },
    async claim(ctx, proposal) {
      const nonce = crypto.randomUUID();
      const outcome = await owner.claim(proposal, (row, winner) => proof.verify(ctx, proposal, row, winner),
        lease => owner.journal.book(proposal, nonce, lease));
      return "ok" in outcome ? { ticket: nonce } : null;
    },
    async settle(ctx, claim, result) {
      owner.settle(() => proof.receipt(ctx, claim, result), claim);
    },
  };
}
