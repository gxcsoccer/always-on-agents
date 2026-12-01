/**
 * Checks the judge (judge.ts) against a person's readings (readings.ts): each is put to it as a run's reply would be,
 * and its verdict compared with the person's, apart for the readings it is checked on and for those kept against
 * going back. Run by hand, as the cases are (see README.md). Exits with 0 only where it agrees; with 1 where it is
 * against a person on any; with 2 where JUDGE is not a setting; with 3 where it decided none of the confirmed
 * readings it is checked on, or is turned off, which shows nothing.
 */
import { askJudge, judgeMode, judgeModel } from "./config";
import { calibration, judge, type Judged } from "./judge";
import { QUESTIONS } from "./questions";
import { READINGS } from "./readings";

// (The same setting as for the cases, read before anything is asked.)
if (judgeMode() === "off") {
  console.error("JUDGE=off: the judge is not asked, so there is nothing to check it on");
  process.exit(3);
}
const current = (question: string, id: string) => (QUESTIONS as Record<string, string>)[id] === question;
const judged: Judged[] = [];
for (const reading of READINGS) {
  // (One read against another wording of its question is not asked about: it is set aside below.)
  const each = current(reading.question, reading.case) ? await judge(askJudge, reading.question, reading.said) : { verdict: "read" as const, why: "its question has changed since", evidence: [] };
  judged.push(each);
  const mark = each.verdict === "read" ? "READ" : each.verdict === reading.human ? "ok  " : "DIFF";
  console.log(`${mark} ${reading.case} (${reading.source}, ${reading.use}${reading.confirmed ? "" : ", not yet confirmed"}) person: ${reading.human}, judge: ${each.verdict} — ${each.why}${each.evidence.length > 0 ? `\n      evidence: ${each.evidence.map((quote) => `[${quote.at}] «${quote.quote}»`).join(" ")}` : ""}\n${reading.said.map((text, i) => `      [${i + 1}] «${text}»`).join("\n")}`);
}
const result = calibration(READINGS, judged);
const line = (name: string, tally: typeof result.check) => `${name}: ${tally.total} readings, ${tally.decided} decided (${tally.total - tally.decided} not), ${tally.decided === 0 ? "agreement cannot be told" : `${tally.agree} of ${tally.decided} agree with the person`}`;
console.log(line("checked on (from runs, confirmed by a person, read apart from the judge)", result.check));
if (result.unconfirmed.length > 0) console.log(`to be checked on once a person confirms them (not counted): ${result.unconfirmed.length}, of which the judge agrees with the verdict written down on ${result.unconfirmed.filter((each) => each.judged.verdict === each.reading.human).length}`);
console.log(line("kept against going back (not counted)", result.regression));
if (result.stale.length > 0) console.log(`set aside, their question has changed since: ${result.stale.map((each) => each.case).join(", ")}`);
console.log(`${judgeModel}: ${result.status === "agrees" ? "agrees" : result.status === "disagrees" ? "DISAGREES with a person" : "NO VERDICT: it decided none of the confirmed readings it is checked on"}`);
process.exitCode = result.status === "agrees" ? 0 : result.status === "disagrees" ? 1 : 3;
