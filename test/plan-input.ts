import { handedOver, planFor } from "../src/workers/sandbox/plan";

/**
 * A task's start as the sandbox worker makes it: with the plan of how each repository is read. Tests that start a task
 * directly, with no plan of their own, get the one the worker would have given: by what it was handed over with, or,
 * going on from earlier work, the plan that work would have left (its right, where it came under one).
 */
export function withPlan<T extends { repository?: string; repositories?: string[]; lend?: unknown; brain?: string; plan?: unknown; seed?: { repository?: string; others?: string[]; under?: string } }>(input: T): T {
  if (input.plan !== undefined || !input.brain) return input;
  if (input.seed) return { ...input, plan: planFor([input.seed.repository, ...(input.seed.others ?? []), ...(input.repositories ?? [])].filter((each): each is string => typeof each === "string"), [], input.seed.under && input.seed.under !== "unknown" ? input.seed.under : undefined) };
  return { ...input, plan: handedOver({ repositories: [input.repository, ...(input.repositories ?? [])].filter((each): each is string => typeof each === "string"), lend: input.lend, brain: input.brain }) };
}
