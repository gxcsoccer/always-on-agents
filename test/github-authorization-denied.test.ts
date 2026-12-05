import { exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { assertConnectorParity } from "./assert-connector-parity";
import { linkOn, rest, setupGithubWorld, someone } from "./github-world";
import { useAuthorizationWait } from "./github-issue-fixtures";

beforeEach(setupGithubWorld);
assertConnectorParity();

describe("a request that waits, asked again as things are now", () => {
  let rooms = 0;
  const { keptOnAuthorisation, statusOf, tasksOf } = useAuthorizationWait(() => `oc_again_${++rooms}`);

  it("ends where the person turned the authorisation down, and sends no second card (review of 2de133e, 1)", async () => {
    const ann = someone();
    const { room, hers, request, subject } = await keptOnAuthorisation(ann);
    expect(ann.onlyIn(room)).toHaveLength(1);
    const authorize = linkOn(ann.onlyIn(room)[0]);
    const back = new URL(authorize.searchParams.get("redirect_uri")!);
    back.searchParams.set("state", authorize.searchParams.get("state")!);
    back.searchParams.set("error", "access_denied");
    await (exports as any).default.fetch(new Request(back));
    await rest(hers.stub);
    await hers.stub.conditionReported("feishu", subject, "after-denied");
    await rest(hers.stub);
    expect((await statusOf(hers.stub, request)).status).not.toBe("waiting");
    expect(ann.onlyIn(room)).toHaveLength(1);
    expect(await tasksOf(hers.stub)).toEqual([]);
  });
});
