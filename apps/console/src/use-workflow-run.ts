import { useRef } from "react";
import { sameRun, type RunTarget } from "./run-status";

/** Both the origin and any server-confirmed merge belong to the currently open workflow. */
export function useWorkflowRun(params: URLSearchParams, recent: ReadonlyArray<{ run?: RunTarget | null }>) {
  const merged = useRef<{ origin: RunTarget; next: RunTarget } | undefined>(undefined);
  const turn = params.get("turn"), scope = params.get("scope");
  const requested = turn && scope ? { turn_id: turn, scope } : undefined;
  const direct = recent.find(entry => sameRun(entry.run, requested))?.run;
  const mergedFrom = sameRun(requested, merged.current?.next) ? merged.current?.origin : undefined;
  const origin = direct ?? recent.find(entry => sameRun(entry.run, mergedFrom))?.run;
  return {
    target: origin ? requested : undefined,
    rememberMerge(next: RunTarget) {
      if (origin) merged.current = { origin, next };
    },
  };
}
