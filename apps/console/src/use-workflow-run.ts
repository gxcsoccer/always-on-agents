import { useCallback, useState } from "react";
import { sameRun, type RunPanel, type RunTarget } from "./run-status";

export function workflowRunQuery(params: URLSearchParams, run?: RunTarget, via: string[] = []) {
  const query = new URLSearchParams(params);
  for (const key of ["turn", "scope", "via"]) query.delete(key);
  if (run) {
    query.set("turn", run.turn_id);
    query.set("scope", run.scope);
    for (const ancestor of via) query.append("via", ancestor);
  }
  return query;
}

/** Start from the current workflow's visible history and verify each URL hop with its run response. */
export function useWorkflowRun(params: URLSearchParams, recent: ReadonlyArray<{ run?: RunTarget | null }>) {
  const [edges, setEdges] = useState<ReadonlyMap<string, string | null>>(() => new Map());
  const onRead = useCallback((scope: string, panel: RunPanel) => {
    const key = JSON.stringify([scope, panel.turn_id]);
    const next = panel.outcome === "merged" ? panel.merged_into : null;
    setEdges(old => old.has(key) && old.get(key) === next ? old : new Map(old).set(key, next));
  }, []);
  const turn = params.get("turn"), scope = params.get("scope"), via = params.getAll("via");
  const chain = turn ? [...via, turn] : [];
  const origin = scope && chain.length ? recent.find(entry => sameRun(entry.run, { turn_id: chain[0], scope }))?.run : undefined;
  let target = origin ?? undefined;
  if (new Set(chain).size !== chain.length) target = undefined;
  for (const next of chain.slice(1)) {
    if (!target) break;
    const key = JSON.stringify([target.scope, target.turn_id]);
    if (!edges.has(key)) break;
    target = edges.get(key) === next ? { scope: target.scope, turn_id: next } : undefined;
  }
  return { target, verifying: !!target && target.turn_id !== turn, via, onRead };
}
