/**
 * How the judge is set for this run, the same for the cases and for checking the judge: what it is for (JUDGE), and
 * how it is asked (JUDGE_MODEL, by default the model the cases run against).
 */
import { structured } from "../src/model/openai";
import { JUDGE_SCHEMA, modeOf, type Ask, type Mode } from "./judge";

/** What the judge is for in this run. A setting that is not one stops the run here, before anything is asked. */
export function judgeMode(): Mode {
  try {
    return modeOf(process.env.JUDGE);
  } catch (err) {
    console.error((err as Error).message);
    process.exit(2);
  }
}

export const judgeModel = process.env.JUDGE_MODEL || process.env.BRAIN_MODEL || "gpt-6.2-sol";

export const askJudge: Ask = async (instructions, input) =>
  (await structured({ baseUrl: process.env.OPENAI_BASE_URL || "https://api.openai.com/v1", apiKey: process.env.OPENAI_API_KEY!, model: judgeModel, instructions, input, name: "verdict", schema: JUDGE_SCHEMA, timeoutMs: 60_000 })).value;
