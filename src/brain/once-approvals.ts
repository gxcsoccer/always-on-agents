import type { OnceApproval, Route } from "../connector-policy";
import type { Ctx, Frozen } from "../connectors/declarations";
import type { BrainStore } from "./store";

export interface ApprovalScope {
  ctx: Ctx;
  conversation: string;
  tool: string;
  revision: number;
  executor: Frozen;
}

// Bind only after the owner has resolved the current entry and grant. Never key a receipt by a linked person,
// a display name or an event supplied by the model. Changing any frozen coordinate produces a different key.
export function bindOnceApproval(store: BrainStore, scope: ApprovalScope): (OnceApproval & { scopeKey: string }) | undefined {
  const { ctx, conversation, tool, revision, executor } = scope;
  if (executor.kind === "anonymous" || ctx.place !== executor.place || ctx.resource !== executor.resource ||
      ctx.entry.issuer !== executor.entry.issuer || ctx.entry.realm !== executor.entry.realm ||
      ctx.entry.subject !== executor.entry.subject || !Number.isSafeInteger(revision) || revision < 1) return;
  const coordinates = [ctx.tenant, ctx.agent, ctx.entry.issuer, ctx.entry.realm, ctx.entry.subject, ctx.place,
    conversation, executor.connector, tool, ctx.definitionDigest, ctx.resource,
    executor.kind, executor.account, executor.grant, executor.generation];
  if (!ctx.event || coordinates.some(value => typeof value !== "string" || !value)) return;
  const key = JSON.stringify([...coordinates, revision]);
  const call = ctx.event, identity = executor.kind;
  const gate = (layer: string, version: string, route: Route) => JSON.stringify([layer, version, route.via, route.as]);
  return {
    scopeKey: key,
    holds(at, layer, version, route) {
      return at === call && route.as === identity && store.rows(
        "SELECT 1 FROM connector_once_approvals WHERE scope=? AND gate=?", key, gate(layer, version, route),
      ).length > 0;
    },
    remember(at, layer, version, route, evidence) {
      if (at !== call || route.as !== identity || !evidence) return;
      store.sql.exec("INSERT OR IGNORE INTO connector_once_approvals(scope,gate,approval_call,evidence) VALUES(?,?,?,?)",
        key, gate(layer, version, route), call, evidence);
    },
  };
}
