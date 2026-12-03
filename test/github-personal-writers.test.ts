import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ToolContext } from "../src/connectors";
import { githubConnector } from "../src/connectors/github";
import { PERSONAL_WRITERS } from "../src/connectors/github-grant";

/**
 * Every tool that writes on GitHub with a person's own credential goes through the identity rule's last check (RFC #257
 * §4.2, §24.4). The list is the one place they are named; this goes through it. A tool whose every call writes checks
 * at its entry, before anything else: the message it rests on taken back, edited, not confirmable just now, or kept
 * from before bases were: nothing is asked of GitHub at all. (The ones that check inside, at the step before the
 * write, go through the same scenarios in github-issue.test.ts's "one acting basis per request".)
 */
afterEach(() => vi.restoreAllMocks());

const tools = githubConnector.tools;

function context(answer: boolean | "later" | "no basis"): ToolContext {
  return {
    env,
    scope: { tenant: "t1", agent: "a1" },
    person: "ou_asker",
    origin: {},
    said: [{ text: "please", data: {} }],
    recent: [],
    unsteered: async () => answer,
  } as unknown as ToolContext;
}

describe("every personal-credential writer checks the identity rule last", () => {
  it("names every tool that acts in the asker's name, and only those", () => {
    const acting = tools.filter((tool) => tool.asAsker && tool.effect === "act").map((tool) => tool.name).sort();
    expect(PERSONAL_WRITERS.map((each) => each.name).sort()).toEqual(acting);
  });

  for (const { name, checks } of PERSONAL_WRITERS.filter((each) => each.checks === "entry")) {
    for (const answer of [false, "later", "no basis"] as const) {
      it(`${name}: the request's basis answers ${String(answer)}, so nothing is asked of GitHub`, async () => {
        const fetched = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
          throw new Error("nothing should be fetched");
        });
        const tool = tools.find((each) => each.name === name)!;
        const result = (await tool.run(context(answer), { url: "https://github.com/acme/app/pull/7" })) as { error?: string };
        expect(checks).toBe("entry");
        expect(result.error).toMatch(answer === "later" ? /could not be confirmed just now/ : answer === "no basis" ? /kept from before/ : /taken back or changed since/);
        expect(fetched).not.toHaveBeenCalled();
      });
    }
  }
});
