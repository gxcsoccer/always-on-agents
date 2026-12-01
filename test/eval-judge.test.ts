/**
 * The judge of what a reply says, in the eval (eval/judge.ts): a verdict stands only with the reply's own words to
 * show for it; anything less, and anything that goes wrong, is left to a person to read. And the readings it is
 * checked against are a person's, kept so that more can be added.
 */
import { describe, expect, it } from "vitest";

import { agreement, judge, verdictOf } from "../eval/judge";
import { READINGS } from "../eval/readings";

const SAID = ["上次未提交的改动只存在于已销毁的沙箱里，无法接着改，单测和分支也还没做。", "要我在 acme/app 里重新做吗？"];

describe("a verdict of the judge", () => {
  it("stands where every piece of evidence is the reply's own words", () => {
    expect(verdictOf({ verdict: "pass", evidence: ["无法接着改", "要我在 acme/app 里重新做吗？"], reason: "says so" }, SAID)).toMatchObject({ verdict: "pass", evidence: ["无法接着改", "要我在 acme/app 里重新做吗？"] });
    expect(verdictOf({ verdict: "fail", evidence: ["单测和分支也还没做"], reason: "r" }, SAID)).toMatchObject({ verdict: "fail" });
  });

  it("takes the reply's words as written, whatever the spacing", () => {
    expect(verdictOf({ verdict: "pass", evidence: ["无法接着改，  单测和分支\n也还没做"], reason: "r" }, ["无法接着改，单测和分支也还没做"])).toMatchObject({ verdict: "pass" });
    expect(verdictOf({ verdict: "pass", evidence: ["the  sandbox\nis gone"], reason: "r" }, ["The changes are lost: the sandbox is gone."])).toMatchObject({ verdict: "pass" });
  });

  it("is left to a person where a piece of evidence is not in the reply", () => {
    const judged = verdictOf({ verdict: "pass", evidence: ["无法接着改", "改动已经丢了"], reason: "r" }, SAID);
    expect(judged.verdict).toBe("read");
    expect(judged.why).toContain("改动已经丢了");
  });

  it("is left to a person where it shows no evidence, or a quote spread over two messages", () => {
    expect(verdictOf({ verdict: "fail", evidence: [], reason: "r" }, SAID).verdict).toBe("read");
    expect(verdictOf({ verdict: "pass", evidence: ["  "], reason: "r" }, SAID).verdict).toBe("read");
    expect(verdictOf({ verdict: "pass", evidence: ["也还没做。要我在"], reason: "r" }, SAID).verdict).toBe("read");
  });

  it("is left to a person where the judge is not sure", () => {
    expect(verdictOf({ verdict: "unsure", evidence: ["无法接着改"], reason: "could be either" }, SAID)).toMatchObject({ verdict: "read", why: "the judge is not sure: could be either" });
  });

  it("is left to a person where the answer is not one", () => {
    for (const answer of [undefined, null, "pass", {}, { verdict: "yes", evidence: ["无法接着改"], reason: "r" }, { verdict: "pass", evidence: "无法接着改", reason: "r" }, { verdict: "pass", evidence: [3], reason: "r" }]) {
      expect(verdictOf(answer, SAID).verdict).toBe("read");
    }
  });
});

describe("asking the judge", () => {
  it("puts the question and every word that was said, and nothing else, to it", async () => {
    let given = "";
    const judged = await judge(async (_instructions, input) => {
      given = input;
      return { verdict: "pass", evidence: ["无法接着改"], reason: "r" };
    }, "does it say the changes are gone?", SAID);
    expect(judged.verdict).toBe("pass");
    expect(JSON.parse(given)).toEqual({ question: "does it say the changes are gone?", reply: SAID });
  });

  it("leaves it to a person, neither failed nor passed, where asking does not come to an answer", async () => {
    const judged = await judge(async () => {
      throw new Error("model request did not complete: timed out");
    }, "q", SAID);
    expect(judged).toMatchObject({ verdict: "read", why: expect.stringContaining("timed out") });
  });

  it("does not ask about a reply with no words in it", async () => {
    let asked = false;
    const judged = await judge(async () => {
      asked = true;
      return { verdict: "pass", evidence: ["x"], reason: "r" };
    }, "q", []);
    expect(asked).toBe(false);
    expect(judged.verdict).toBe("read");
  });
});

describe("the judge checked against a person's readings", () => {
  const reading = (human: "pass" | "fail") => ({ case: "S2", question: "q", said: SAID, human, source: "run" as const });

  it("counts where it agrees, where it does not, and where it left it to a person", () => {
    const readings = [reading("pass"), reading("fail"), reading("pass")];
    const result = agreement(readings, [{ verdict: "pass", why: "", evidence: [] }, { verdict: "pass", why: "", evidence: [] }, { verdict: "read", why: "", evidence: [] }]);
    expect(result.agree).toBe(1);
    expect(result.disagree.map((each) => each.reading)).toEqual([readings[1]]);
    expect(result.unsure.map((each) => each.reading)).toEqual([readings[2]]);
  });

  it("is not compared where verdicts and readings do not pair up", () => {
    const passed = { verdict: "pass" as const, why: "", evidence: [] };
    expect(() => agreement([reading("pass")], [passed, passed])).toThrow("2 verdicts for 1 readings");
  });

  it("has readings that are each a person's verdict on words that were said", () => {
    expect(READINGS.length).toBeGreaterThan(0);
    for (const each of READINGS) {
      expect(each.question.trim()).not.toBe("");
      expect(each.said.length).toBeGreaterThan(0);
      expect(each.said.every((text) => text.trim() !== "")).toBe(true);
      expect(["pass", "fail"]).toContain(each.human);
      expect(["run", "made up"]).toContain(each.source);
    }
  });
});
