import type { Item } from "../model/openai";
import type { ToolCall } from "./tools";

/** Persisted outputs decide where both ordinary Brain runs and pinned workflow turns resume. */
export function danglingCalls(items: Item[]): ToolCall[] {
  const answered = new Set(items.filter((i) => i.type === "function_call_output").map((i) => i.call_id));
  return items
    .filter((i) => i.type === "function_call" && !answered.has(i.call_id))
    .map((i) => ({ call_id: i.call_id, name: i.name, arguments: i.arguments ?? "{}" }));
}

type Progress = "next" | "done" | void;
export async function driveBrainRun<S extends { items: Item[] }>(
  load: () => Promise<S | "done" | undefined>,
  tools: (state: S, pending: ToolCall[]) => Promise<Progress>,
  model: (state: S) => Promise<Progress>,
): Promise<"done" | undefined> {
  for (;;) {
    const state = await load();
    if (!state || state === "done") return state;
    const pending = danglingCalls(state.items);
    const last = state.items.at(-1);
    const result = pending.length
      ? await tools(state, pending)
      : last?.role === "user" || last?.type === "function_call_output"
        ? await model(state)
        : "done";
    if (result !== "next") return result || undefined;
  }
}
