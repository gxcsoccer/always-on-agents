import { describe, expect, it } from "vitest";
import { buildInstructions } from "../src/brain/prompt";
import { shows } from "../src/connectors";
import { githubApi } from "../src/connectors/github-read";

const parts = (over: Record<string, unknown> = {}) => ({ scope: { tenant: "t", kind: "chat" as const, id: "oc_1" }, situation: "conversation" as const, now: 0, work: [], ...over });

describe("what the model is told of the place its messages are shown in", () => {
  it("is one of a few fixed sentences for each of the connector's answers, with the words on where it is", () => {
    const told = (answers?: { markdown: boolean; reminds: boolean }) => /Where you are\n[^\n]*\n?([^\n]*)/.exec(buildInstructions(parts({ shows: answers })))![1];
    expect(told({ markdown: true, reminds: true })).toBe("Your messages here are shown as Markdown. A message here can remind people: name them in notify. An @name or an id written in the text is only text, and reminds nobody.");
    expect(told({ markdown: true, reminds: false })).toBe("Your messages here are shown as Markdown. The notify parameter has no effect here.");
    expect(told({ markdown: false, reminds: false })).toBe("Your messages here are shown as plain text, marks and all: write them without Markdown. The notify parameter has no effect here.");
    expect(told({ markdown: false, reminds: true })).toBe("Your messages here are shown as plain text, marks and all: write them without Markdown. A message here can remind people: name them in notify. An @name or an id written in the text is only text, and reminds nobody.");
    // Where the words on the place run to several paragraphs, it is a paragraph of its own after them.
    expect(buildInstructions(parts({ scope: { tenant: "t", kind: "repo", id: "o/r" }, shows: { markdown: true, reminds: false } }))).toMatch(/[^\n]\n\nYour messages here are shown as Markdown\. The notify parameter has no effect here\.\n\n/);
    // No answers: nothing is said.
    expect(told(undefined)).toBe("");
    // It stands with the stable text, before anything a conversation wrote.
    const whole = buildInstructions(parts({ shows: { markdown: true, reminds: true }, instructions: "be brief" }));
    expect(whole.indexOf("Your messages here")).toBeLessThan(whole.indexOf("be brief"));
  });

  it("is answered by each connector for the place a message goes to", () => {
    const chat = { tenant: "t", kind: "chat" as const, id: "oc_1" };
    const user = { tenant: "t", kind: "user" as const, id: "ou_1" };
    const at = (address: Record<string, string>, connector = "feishu") => ({ connector, address });
    // Where several people talk, by a message all of them see: people can be reminded. Alone with one person, or for one person's eyes: not.
    expect(shows(chat, at({ app_id: "cli_1", chat_id: "oc_1" }))).toEqual({ markdown: true, reminds: true });
    expect(shows(chat, at({ app_id: "cli_1", chat_id: "oc_1", visible_to: "ou_1" }))).toEqual({ markdown: true, reminds: false });
    expect(shows(user, at({ app_id: "cli_1", chat_id: "oc_2" }))).toEqual({ markdown: true, reminds: false });
    expect(shows({ tenant: "t", kind: "repo", id: "o/r" }, at({ repo: "o/r", issue: "1" }, "github"))).toEqual({ markdown: true, reminds: false });
    // A connector that says nothing, or none: nothing.
    expect(shows(chat, at({}, "no-such"))).toBeUndefined();
  });
});

describe("a request only part of which can be done", () => {
  it("is told to do that part and say what was left, both in the guidance and in a tool's own words", async () => {
    const { githubWatchRepo } = await import("../src/connectors/github-watch");
    // The guidance for someone waiting: the part that can be done is done, and what was not is said, with why.
    const waiting = buildInstructions(parts());
    expect(waiting).toMatch(/only part of what they ask can be done[^\n]*do that part/);
    expect(waiting).toMatch(/what you did not do and why/);
    // Asking first only where the part alone would go against what they want.
    expect(waiting).toMatch(/Ask first instead only where doing that part alone would go against what they want/);
    // Whatever the tool: a condition they set that the part would break, past taking back, is asked first too.
    expect(waiting).toMatch(/would break a condition they set[^\n]*stopping it afterwards does not take back/);
    // A tool's description does not keep it to requests that are exactly what it does.
    expect(githubWatchRepo.description).not.toMatch(/exactly that/);
    expect(githubWatchRepo.description).toMatch(/part of a larger request/);
    // And keeps the exception: a condition the part alone cannot keep, where a notice once sent cannot be taken back, is asked first.
    expect(githubWatchRepo.description).toMatch(/condition they set[^"]*ask first, saying that limit/);
    // And says what it leaves undone now that updates are told: a newly opened one at any hour, even where already raised.
    expect(githubWatchRepo.description).toMatch(/A newly opened one is told as it is opened, at any hour[^"]*already raised it/);
    // And promises no more than it does: what was talked about here is not surely left out of updates.
    expect(githubWatchRepo.description).toMatch(/cannot be sure to know everything already talked about here/);
    expect(githubWatchRepo.description).not.toMatch(/leaves out what this chat was already told or said/);
  });
});

it("tells the model it can propose a close, merge or personal review for approval", () => {
  const { description } = githubApi;
  expect(description).toMatch(/propose closing an issue or PR/i);
  expect(description).toContain("PUT /pulls/N/merge");
  expect(description).toMatch(/formal review in the requester.s own name.*POST \/pulls\/N\/reviews.*APPROVE or REQUEST_CHANGES/);
  expect(description).toMatch(/card or reply.*only after approval/);
  expect(description).toMatch(/signed commits.*sandbox.*createCommitOnBranch/i);
  expect(description).not.toContain("Merging, approving, closing and the like are not done here yet");
});

it("tells group runs never to ask users to quote or forward hidden restricted replies", () => {
  const chatPrompt = buildInstructions(parts({ scope: { tenant: "t", kind: "chat", id: "oc_1" } }));
  expect(chatPrompt).toContain("delivery notices");
  expect(chatPrompt).toMatch(/never ask people to quote or forward/i);
  expect(chatPrompt).toMatch(/re-read it directly under the current speaker's access/i);
  expect(chatPrompt).toMatch(/do not guess another source or mutate anything blindly/i);
});
