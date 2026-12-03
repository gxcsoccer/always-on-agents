/**
 * What the person is told of a taking back of labels or assignees (RFC #257 §22, the one table): a pure function of each
 * name's state, the redaction (names or not) and why the rest stopped. Every combination of two and three names.
 */
import { describe, expect, it } from "vitest";
import { heldOff, type UndoStep, undoReply, undoStopped } from "../src/connectors/github-grant";

const STATES: Record<string, UndoStep> = {
  done: { state: "done" },
  changed_since: { state: "kept", why: "changed_since" },
  unattributed: { state: "kept", why: "unattributed" },
  unverifiable_auth: { state: "kept", why: "unverifiable", cause: "authorisation" },
  unverifiable_evidence: { state: "kept", why: "unverifiable", cause: "evidence" },
  retry: { state: "retry", why: "github_503" },
  unknown: { state: "unknown" },
};
const NAMES = ["alpha", "beta", "gamma"];
const combos = (n: number): string[][] => (n === 0 ? [[]] : combos(n - 1).flatMap((rest) => Object.keys(STATES).map((key) => [...rest, key])));

describe("undoReply: one table, every combination", () => {
  for (const size of [2, 3]) {
    for (const keys of combos(size)) {
      for (const redacted of [false, true]) {
        for (const stopped of [undefined, "the person cannot see or change that repository any more"]) {
          it(`${keys.join("+")}${redacted ? " (redacted)" : ""}${stopped ? " (stopped)" : ""}`, () => {
            const steps = keys.map((key, at) => ({ ...(redacted ? {} : { name: NAMES[at] }), step: STATES[key]! }));
            const reply = undoReply(steps, { verb: "add", ...(stopped ? { stopped } : {}) }) as Record<string, any>;
            const note = String(reply.note);
            const has = (key: string) => keys.includes(key);
            // What is confirmed taken back, and only that.
            expect(reply.undone).toBe(has("done"));
            if (has("done")) expect(note).toContain("Taken back as the person");
            else expect(note).not.toContain("Taken back as the person");
            // Never a negative claim beside anything done, not known or not to be verified.
            if (has("done") || has("unknown") || has("unverifiable_auth") || has("unverifiable_evidence")) expect(note).not.toMatch(/Nothing of this change was taken back|nothing was taken back yet|nothing was done/i);
            // What is not confirmed, said so; causes only as known.
            expect(note.includes("Not confirmed yet")).toBe(has("unknown"));
            expect(note.includes("cannot be confirmed")).toBe(has("unverifiable_auth") || has("unverifiable_evidence"));
            expect(note.includes("no longer the one in place")).toBe(has("unverifiable_auth"));
            expect(note.includes("could not be read to find out")).toBe(has("unverifiable_evidence"));
            // Asking again only where something may still be done.
            expect(reply.may_ask_again === true).toBe(has("retry"));
            expect(note.includes("They can ask again")).toBe(has("retry"));
            // Why the rest stopped, apart from what was done.
            expect(note.includes("The rest stopped")).toBe(stopped !== undefined);
            // Never what it does not know, never a suggestion to close or delete anything.
            expect(note).not.toMatch(/close|delete/i);
            // Names only where they may be said.
            for (const name of NAMES) if (redacted) expect(JSON.stringify(reply)).not.toContain(name);
            if (!redacted) keys.forEach((key, at) => key === "done" && expect(reply.taken_back).toContain(NAMES[at]));
          });
        }
      }
    }
  }
});

describe("undoReply: the review's five cases", () => {
  it("done + the repository no longer found: says what was taken back, and why the rest stopped", () => {
    const reply = undoReply([{ name: "p1", step: { state: "done" } }, { name: "p2", step: { state: "planned" } }], { verb: "add", stopped: "the person cannot see or change that repository any more" }) as any;
    expect(reply).toMatchObject({ undone: true, taken_back: ["p1"] });
    expect(reply.note).toContain("The rest stopped");
  });

  it("done + to try again, after the authorisation changed: the part done, never a suggestion to close or delete", () => {
    const reply = undoReply([{ step: { state: "done" } }, { step: { state: "retry", why: "github_503" } }], { verb: "add", stopped: "the person's GitHub authorisation is not the one the change was made under any more" }) as any;
    expect(reply).toMatchObject({ undone: true, taken_back_count: 1, may_ask_again: true });
    expect(reply.note).not.toMatch(/close|delete|nothing was done/i);
  });

  it("two sent and not known: not known yet, never 'nothing was taken back'", () => {
    const reply = undoReply([{ name: "p1", step: { state: "unknown" } }, { name: "p2", step: { state: "unknown" } }], { verb: "add" }) as any;
    expect(reply).toMatchObject({ undone: false, not_confirmed: ["p1", "p2"] });
    expect(reply.note).toContain("Not confirmed yet");
    expect(reply.note).not.toMatch(/nothing was taken back/i);
  });

  it("not to be verified + to try again: says both, the unconfirmed one not as a negative", () => {
    const reply = undoReply([{ name: "p1", step: { state: "kept", why: "unverifiable", cause: "evidence" } }, { name: "p2", step: { state: "retry", why: "github_503" } }], { verb: "add" }) as any;
    expect(reply.note).toContain("cannot be confirmed: p1");
    expect(reply.note).toContain("Not taken back yet: p2");
    expect(reply.note).not.toMatch(/nothing was taken back/i);
  });

  it("done + not to be verified for want of evidence: names that cause, never the authorisation", () => {
    const reply = undoReply([{ name: "p1", step: { state: "done" } }, { name: "p2", step: { state: "kept", why: "unverifiable", cause: "evidence" } }], { verb: "add" }) as any;
    expect(reply.note).toContain("could not be read to find out in time");
    expect(reply.note).not.toContain("authorisation");
  });
});

describe("why the rest stopped, and the one classifier of GitHub holding off", () => {
  it.each([
    ["paused", "could not be asked just now", false],
    ["unverified", "could not be verified just now", false],
    ["changed", "authorisation", true],
    ["no_access", "cannot see or change", true],
    ["moved", "no longer means", true],
  ])("%s", (code, words, permanent) => {
    const said = undoStopped(code)!;
    expect(said).toContain(words);
    // Only a stop that is for good is said as one; a pause says it can be asked again.
    expect(said.includes("asked again")).toBe(!permanent);
  });

  it.each([
    ["429", new Response("", { status: 429 }), undefined, true],
    ["403 Retry-After", new Response("", { status: 403, headers: { "retry-after": "30" } }), undefined, true],
    ["403 nothing left", new Response("", { status: 403, headers: { "x-ratelimit-remaining": "0" } }), undefined, true],
    ["403 secondary limit message", new Response("", { status: 403, headers: { "x-ratelimit-remaining": "4000" } }), { message: "You have exceeded a secondary rate limit." }, true],
    ["403 refusal", new Response("", { status: 403 }), { message: "Resource not accessible by integration" }, false],
    ["404", new Response("", { status: 404 }), undefined, false],
  ])("%s", (_name, response, body, held) => expect(heldOff(response, body)).toBe(held));
});
