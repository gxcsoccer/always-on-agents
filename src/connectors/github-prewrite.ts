/** Evidence is local to this attempt. A refusal never reaches the claim; a lost claim is reconciled by its owner. */
export type WriteDecision<T, R> = { ok: T } | { not: R };

/**
 * Re-read the applicable request, task/lease, target and stop conditions after planning. The owner then
 * compares its current state and consumes the exact operation once, in its own storage transaction.
 * Return the claimed ticket only to the caller that may send. Recovery never enters this function to resend.
 */
export async function recheckAndClaim<P, T, R>(operation: {
  recheck: () => Promise<WriteDecision<P, R>>;
  claim: (proof: P) => WriteDecision<T, R> | Promise<WriteDecision<T, R>>;
}): Promise<WriteDecision<T, R>> {
  const proof = await operation.recheck();
  if ("not" in proof) return proof;
  return operation.claim(proof.ok);
}
