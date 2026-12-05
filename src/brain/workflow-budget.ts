import type { WorkSpec } from "./workflow-definition";
import type { WorkflowQueue } from "./workflow-queue";

export interface TenantUsage {
  recordUsage(
    tenant: string,
    amount: number,
  ): Promise<{ allowed: boolean; day: string; limits: { scope_daily_tokens: number } }>;
  adjustUsage(tenant: string, delta: number, day: string): Promise<void>;
}
export type WorkerCeiling = { key: string; tokens: number };
type Hold = { day: string; amount: number; worker?: string };

// The scope's normal Brain and the workflow share its tokens:<day> counter. The registry
// reserves across all scopes. A lost response keeps the original reservation on its original day.
export async function reserveWorkflowCall(
  queue: WorkflowQueue,
  registry: TenantUsage,
  spec: WorkSpec,
  amount: number,
  worker: WorkerCeiling | undefined,
  valid: () => boolean,
  turn?: string,
) {
  const tenant = await registry.recordUsage(queue.tenant, amount);
  const day = tenant.day;
  const scopeKey = "tokens:" + day;
  const workerKey = worker && JSON.stringify([worker.key, day]);
  const used = (key: string) =>
    Number(queue.db.exec<{ value: string }>("SELECT value FROM meta WHERE key=?", key).toArray()[0]?.value ?? 0);
  const add = (key: string, delta: number) =>
    queue.db.exec("INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)", key, String(used(key) + delta));
  const adjust = (delta: number) => {
    queue.save("usage", day, (queue.mark<number>("usage", day) ?? 0) + delta);
    if (turn) queue.save("turnTokens", turn, (queue.mark<number>("turnTokens", turn) ?? 0) + delta);
    add(scopeKey, delta);
    if (workerKey) add("workflow_worker:" + workerKey, delta);
  };
  const held = queue.storage.transactionSync(() => {
    if (
      !valid() ||
      !tenant.allowed ||
      (queue.mark<number>("usage", day) ?? 0) + amount > spec.revision.limits.dailyTokens ||
      used(scopeKey) + amount > tenant.limits.scope_daily_tokens ||
      (worker &&
        (!worker.key ||
          !Number.isSafeInteger(worker.tokens) ||
          used("workflow_worker:" + workerKey) + amount > worker.tokens))
    )
      return;
    adjust(amount);
    const id = crypto.randomUUID();
    queue.save("hold", id, { day, amount, worker: workerKey } satisfies Hold);
    return id;
  });
  if (!held) {
    await registry.adjustUsage(queue.tenant, -amount, day);
    return;
  }
  return async (actual: number) => {
    // The owner settles once. Unknown usage leaves the conservative hold in place.
    if (!Number.isSafeInteger(actual) || actual < 0) return;
    const delta = actual - amount;
    const settled = queue.storage.transactionSync(() => {
      if (!queue.mark<Hold>("hold", held)) return false;
      adjust(delta);
      queue.db.exec(
        "DELETE FROM workflow_marks WHERE tenant=? AND binding=? AND kind='hold' AND key=?",
        queue.tenant,
        queue.binding,
        held,
      );
      return true;
    });
    if (settled) await registry.adjustUsage(queue.tenant, delta, day);
  };
}
