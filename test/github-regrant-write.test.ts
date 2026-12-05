import { assertConnectorParity } from "./assert-connector-parity";
import { runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { PUBLIC, world, sleep, someone, STANDS, begun, authorised, setupGithubWorld } from "./github-world";

beforeEach(setupGithubWorld);

assertConnectorParity();

describe("taking back what was done on GitHub as the person who asked (github_undo)", () => {
  it("records a write as made under the giving of the authorisation whose token sent it: given anew while it is being sent, it is not sent under the other", async () => {
    const ann = await (async (p) => (await authorised(p), p))(someone());
    const grant = await ann.grant();
    await begun(grant, ann.who, "call-mid-giving", { repo: PUBLIC, repo_id: 101, private: false, title: "换授权途中", body: "" });
    const before = await runInDurableObject(grant, async (_i: unknown, state: DurableObjectState) => (await state.storage.get<any>("grant")).grant);
    // While the repository is being looked at (the token is in hand), she gives it anew as the same account.
    // (Signalled by plain flags: nothing made in one object's handling is waited on in another's.)
    const gate = { reached: false, released: false };
    world.duringRepo = async () => {
      world.duringRepo = undefined;
      gate.reached = true;
      while (!gate.released) await sleep(5);
    };
    const sending = grant.post("call-mid-giving", STANDS);
    while (!gate.reached) await sleep(5);
    await runInDurableObject(grant, async (_i: unknown, state: DurableObjectState) => {
      const kept = (await state.storage.get<any>("grant"))!;
      await state.storage.put("grant", { ...kept, grant: { ...kept.grant, version: "another-version", mark: "another-giving-mark" } });
    });
    gate.released = true;
    await sending;
    const op = await grant.op("call-mid-giving");
    const sent = world.writes.filter((each) => each.body.title === "换授权途中");
    // Either not sent, or recorded under the giving whose token sent it.
    if (sent.length > 0) expect(op.mark).toBe(before.mark);
    else expect(op.stage).toBe("asked");
  });
});
