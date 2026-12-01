/**
 * Checks the judge (judge.ts) against a person's readings (readings.ts): each reading is put to it as a run's reply
 * would be, and its verdict compared with the person's. Run by hand, as the cases are (see README.md).
 */
import { structured } from "../src/model/openai";
import { JUDGE_SCHEMA, agreement, judge } from "./judge";
import { READINGS } from "./readings";

const baseUrl = process.env.OPENAI_BASE_URL || "https://api.openai.com/v1";
const judgeModel = process.env.JUDGE_MODEL || process.env.BRAIN_MODEL || "gpt-6.2-sol";
const ask = async (instructions: string, input: string) => (await structured({ baseUrl, apiKey: process.env.OPENAI_API_KEY!, model: judgeModel, instructions, input, name: "verdict", schema: JUDGE_SCHEMA, timeoutMs: 60_000 })).value;

const judged = [];
for (const reading of READINGS) {
  const each = await judge(ask, reading.question, reading.said);
  judged.push(each);
  const mark = each.verdict === "read" ? "READ" : each.verdict === reading.human ? "ok  " : "DIFF";
  console.log(`${mark} ${reading.case} (${reading.source}) person: ${reading.human}, judge: ${each.verdict} — ${each.why}${each.evidence.length > 0 ? `\n      evidence: ${each.evidence.map((quote) => `«${quote}»`).join(" ")}` : ""}${mark === "ok  " ? "" : `\n      reply: ${reading.said.map((text) => `«${text}»`).join(" ")}`}`);
}
const result = agreement(READINGS, judged);
const made = READINGS.filter((each) => each.source === "made up").length;
console.log(`${READINGS.length} readings (${READINGS.length - made} from runs, ${made} made up) against ${judgeModel}: ${result.agree} agree, ${result.disagree.length} disagree, ${result.unsure.length} left to a person`);
if (result.disagree.length > 0) process.exitCode = 1;
