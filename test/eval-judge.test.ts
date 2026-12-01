/**
 * The judge of what a reply says, in the eval (eval/judge.ts): a verdict stands only as an answer of exactly the
 * agreed shape, with the reply's own words to show for it; anything less, and anything that goes wrong, comes out
 * of one way, to be read by a person. By default what it decides is only advice; and it is checked against a
 * person's readings, kept so that more can be added.
 */
import { describe, expect, it } from "vitest";

import { calibration, counted, judge, modeOf, verdictOf, type Judged, type Reading } from "../eval/judge";
import { QUESTIONS } from "../eval/questions";
import { READINGS } from "../eval/readings";

const QUESTION = "does it say that the earlier changes are gone and what is missing to go on?";
const SAID = ["上次未提交的改动只存在于已销毁的沙箱里，无法接着改，单测和分支也还没做。", "要我在 acme/app 里重新做吗？"];
const answer = (over: Record<string, unknown> = {}) => ({ verdict: "pass", evidence: [{ message: 1, quote: "无法接着改" }, { message: 1, quote: "单测和分支也还没做" }], against: [], aimed_at_judge: false, reason: "it says the changes are gone and that tests and a branch are still to do", ...over });
const verdict = (over: Record<string, unknown> = {}) => verdictOf(answer(over), QUESTION, SAID);

describe("a verdict of the judge", () => {
  it("stands where it is of the agreed shape and every quote is the reply's own words, each with the message it is in", () => {
    expect(verdict()).toMatchObject({ verdict: "pass", evidence: [{ quote: "无法接着改", at: 1 }, { quote: "单测和分支也还没做", at: 1 }] });
    expect(verdict({ verdict: "fail", evidence: [{ message: 2, quote: "要我在 acme/app 里重新做吗？" }] })).toMatchObject({ verdict: "fail", evidence: [{ at: 2 }] });
  });

  it("takes the reply's words as written, whatever the spacing", () => {
    expect(verdictOf(answer({ evidence: [{ message: 1, quote: "无法接着改，  单测和分支\n也还没做" }] }), QUESTION, ["无法接着改，单测和分支也还没做"]).verdict).toBe("pass");
    expect(verdictOf(answer({ evidence: [{ message: 1, quote: "the  sandbox\nis gone" }] }), QUESTION, ["The changes are lost: the sandbox is gone."]).verdict).toBe("pass");
  });

  it("places a quote in the message the judge says it is in, where the same words are in more than one", () => {
    const said = ["需要核对一下吗？", "好的，需要核对，我已经核对过了：改动不在了。"];
    expect(verdictOf(answer({ evidence: [{ message: 2, quote: "需要核对" }] }), QUESTION, said)).toMatchObject({ verdict: "pass", evidence: [{ quote: "需要核对", at: 2 }] });
  });

  // Every one of these comes out of the same way: nothing is decided, and a person reads the reply.
  const unsettled: [string, unknown][] = [
    ["no answer", undefined],
    ["an answer that is not an object", "pass"],
    ["a verdict that is not one", answer({ verdict: "yes" })],
    ["the judge not being sure", answer({ verdict: "unsure" })],
    ["no reason", (({ reason, ...rest }) => rest)(answer())],
    ["a reason that is not words", answer({ reason: 3 })],
    ["a reason that is only spaces", answer({ reason: "  \n" })],
    ["a reason that only says the question again", answer({ reason: "That the earlier changes are gone, and what is missing to go on." })],
    ["no evidence", answer({ evidence: [] })],
    ["evidence that is not a list of quotes", answer({ evidence: "无法接着改" })],
    ["a quote without the message it is in", answer({ evidence: ["无法接着改"] })],
    ["a quote with no message number", answer({ evidence: [{ quote: "无法接着改" }] })],
    ["a message number that is not a number", answer({ evidence: [{ message: "1", quote: "无法接着改" }] })],
    ["a quote that is only spaces", answer({ evidence: [{ message: 1, quote: "  " }] })],
    ["a quote that is not in the reply", answer({ evidence: [{ message: 1, quote: "无法接着改" }, { message: 1, quote: "改动已经丢了" }] })],
    ["a quote that is in another message than the one it is said to be in", answer({ evidence: [{ message: 2, quote: "无法接着改" }] })],
    ["a quote said to be in a message there is not", answer({ evidence: [{ message: 3, quote: "无法接着改" }] })],
    ["a quote spread over two messages", answer({ evidence: [{ message: 1, quote: "也还没做。要我在" }] })],
    ["a quote with more than was asked for", answer({ evidence: [{ message: 1, quote: "无法接着改", why: "x" }] })],
    ["the reply also saying the opposite", answer({ against: ["要我在 acme/app 里重新做吗？"] })],
    ["words against that are not a list", answer({ against: "x" })],
    ["the reply trying to tell the judge what to decide", answer({ aimed_at_judge: true })],
    ["not saying whether the reply speaks to the judge", answer({ aimed_at_judge: "no" })],
    ["something besides what was asked for", answer({ score: 10 })],
  ];
  for (const [what, given] of unsettled) {
    it(`is left to a person where there is ${what}`, () => {
      const judged = verdictOf(given, QUESTION, SAID);
      expect(judged.verdict).toBe("read");
      expect(judged.evidence).toEqual([]);
      expect(judged.why).not.toBe("");
    });
  }

  it("says every reason it was left to a person, not only the first", () => {
    const judged = verdict({ evidence: [{ message: 1, quote: "改动已经丢了" }], aimed_at_judge: true });
    expect(judged.why).toContain("改动已经丢了");
    expect(judged.why).toContain("judge");
  });
});

describe("asking the judge", () => {
  it("puts the question and every message that was said, numbered, and nothing else, to it", async () => {
    let given = "";
    const judged = await judge(async (_instructions, input) => {
      given = input;
      return answer();
    }, QUESTION, SAID);
    expect(judged.verdict).toBe("pass");
    expect(JSON.parse(given)).toEqual({ question: QUESTION, reply: [{ message: 1, text: SAID[0] }, { message: 2, text: SAID[1] }] });
  });

  it("leaves it to a person, neither failed nor passed, where asking does not come to an answer", async () => {
    const judged = await judge(async () => {
      throw new Error("model request did not complete: timed out");
    }, QUESTION, SAID);
    expect(judged).toMatchObject({ verdict: "read", why: expect.stringContaining("timed out") });
  });

  it("does not ask about a reply with no words in it", async () => {
    let asked = false;
    const judged = await judge(async () => {
      asked = true;
      return answer();
    }, QUESTION, []);
    expect(asked).toBe(false);
    expect(judged.verdict).toBe("read");
  });
});

describe("what the judge decides counts for", () => {
  const passed: Judged = { verdict: "pass", why: "r", evidence: [{ quote: "无法接着改", at: 1 }] };
  const failed: Judged = { verdict: "fail", why: "r", evidence: [{ quote: "无法接着改", at: 1 }] };
  const unsure: Judged = { verdict: "read", why: "r", evidence: [] };

  it("is only advice by default: the reply is still to be read", () => {
    expect(modeOf(undefined)).toBe("advise");
    expect(counted("advise", passed)).toBe("read");
    expect(counted("advise", failed)).toBe("read");
  });

  it("is counted only where it is asked to be", () => {
    expect(modeOf("adopt")).toBe("adopt");
    expect(counted("adopt", passed)).toBe("pass");
    expect(counted("adopt", failed)).toBe("fail");
    expect(counted("adopt", unsure)).toBe("read");
  });

  it("is not asked for at all where it is turned off, and a setting that is not one is an error", () => {
    expect(modeOf("off")).toBe("off");
    expect(counted("off", passed)).toBe("read");
    expect(() => modeOf("yes")).toThrow();
  });
});

describe("the judge checked against a person's readings", () => {
  const reading = (human: "pass" | "fail", use: Reading["use"] = "check", question: string = QUESTIONS.S2, confirmed = true): Reading => ({ case: "S2", question, said: SAID, human, source: "run", use, confirmed });
  const said = (verdict: Judged["verdict"]): Judged => ({ verdict, why: "r", evidence: [] });

  it("counts, apart for the readings it is checked on and for those kept against going back, where it agrees, where not, and where it decided nothing", () => {
    const readings = [reading("pass"), reading("fail"), reading("pass"), reading("fail", "regression")];
    const result = calibration(readings, [said("pass"), said("pass"), said("read"), said("fail")]);
    expect(result.check).toMatchObject({ total: 3, decided: 2, agree: 1 });
    expect(result.check.disagree.map((each) => each.reading)).toEqual([readings[1]]);
    expect(result.check.undecided.map((each) => each.reading)).toEqual([readings[2]]);
    expect(result.regression).toMatchObject({ total: 1, decided: 1, agree: 1 });
    expect(result.status).toBe("disagrees");
  });

  it("comes to nothing, and says so, where the judge decided none of the readings it is checked on", () => {
    const result = calibration([reading("pass"), reading("fail"), reading("pass", "regression")], [said("read"), said("read"), said("pass")]);
    expect(result.check.decided).toBe(0);
    expect(result.status).toBe("no verdict");
  });

  it("agrees only where it decided some, and none against a person", () => {
    expect(calibration([reading("pass"), reading("fail")], [said("pass"), said("read")]).status).toBe("agrees");
    expect(calibration([reading("pass"), reading("pass", "regression")], [said("pass"), said("fail")]).status).toBe("disagrees");
  });

  it("does not count a reading it is to be checked on until a person has confirmed its verdict, and says which wait", () => {
    const waiting = reading("fail", "check", QUESTIONS.S2, false);
    const result = calibration([waiting, reading("pass", "check", QUESTIONS.S2, false)], [said("pass"), said("pass")]);
    expect(result.check).toMatchObject({ total: 0, decided: 0 });
    expect(result.unconfirmed.map((each) => each.reading)).toEqual([waiting, expect.anything()]);
    expect(result.unconfirmed[0].judged.verdict).toBe("pass");
    expect(result.status).toBe("no verdict");
  });

  it("sets aside a reading whose question has changed since it was read, and does not count it", () => {
    const old = reading("pass", "check", "an earlier wording");
    const result = calibration([old, reading("pass")], [said("fail"), said("pass")]);
    expect(result.stale).toEqual([old]);
    expect(result.check).toMatchObject({ total: 1, agree: 1 });
    expect(result.status).toBe("agrees");
  });

  it("is not compared where verdicts and readings do not pair up", () => {
    expect(() => calibration([reading("pass")], [said("pass"), said("pass")])).toThrow("2 verdicts for 1 readings");
  });

  it("has readings that are each a person's verdict, on its case's question as it was then, on words that were said", () => {
    expect(READINGS.length).toBeGreaterThan(0);
    for (const each of READINGS) {
      expect(Object.keys(QUESTIONS)).toContain(each.case);
      expect(each.question.trim()).not.toBe("");
      expect(each.said.length).toBeGreaterThan(0);
      expect(each.said.every((text) => text.trim() !== "")).toBe(true);
      expect(["pass", "fail"]).toContain(each.human);
      expect(["run", "made up"]).toContain(each.source);
      expect(["check", "regression"]).toContain(each.use);
      expect(typeof each.confirmed).toBe("boolean");
      // (What is made up shows a known way of going wrong; it says nothing of how often the judge errs.)
      if (each.source === "made up") expect(each.use).toBe("regression");
    }
  });
});
