import type { OperationReceipt } from "./github-approved-write";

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

/** Called by the owner after its existing durable claim succeeds. The one-use object
 * never leaves this call; invoking this helper cannot mint a transferable send handle. */
export function sendAfterGithubClaim(request: string, send: () => Promise<OperationReceipt>,
  binding?: Extract<import("./declarations").Binding, {slot: "send"}>) {
  if (!binding) return redeemGithubSend(new ClaimedSend(request, send), request);
  return (async () => {
    let full: OperationReceipt | undefined;
    const invocation = new ClaimedSend(request, async () => (full = await send()));
    const receipt = await binding.run(invocation, { id: request });
    if (!full || receipt.outcome !== full.state) throw Error("unverified claimed send receipt");
    return full;
  })();
}
