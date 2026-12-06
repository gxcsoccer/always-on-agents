import { RpcTarget } from "cloudflare:workers";
import { getWith } from "./connectors/github-reviewers";
import type { PageCallBudget } from "./channel-directory-budget";

/** The owning Brain can request only a public visibility proof for an immutable resource.
 * No setter credentials cross the read boundary. Repeated posts share a proof for this page. */
export class GroupReportAccess extends RpcTarget {
  private proofs = new Map<number, Promise<boolean>>();
  constructor(
    private budget: PageCallBudget,
    private confirmedMember: () => Promise<boolean>,
  ) {
    super();
  }

  publicRepository(id: number): Promise<boolean> {
    if (!Number.isSafeInteger(id) || id <= 0) return Promise.resolve(false);
    const found = this.proofs.get(id);
    if (found) return found;
    const checked = this.check(id);
    this.proofs.set(id, checked);
    return checked;
  }

  private async check(id: number) {
    if (!(await this.confirmedMember())) return false;
    const allowance = this.budget.group();
    await allowance.reserve("read");
    const response = await getWith(undefined)("/repositories/" + id);
    if (response === "unreachable") return false;
    if (response.status === 429) allowance.throttled?.();
    if (response.status !== 200 || !response.body || typeof response.body !== "object")
      return false;
    const repo = response.body as { id?: unknown; private?: unknown };
    return repo.id === id && repo.private === false;
  }
}
