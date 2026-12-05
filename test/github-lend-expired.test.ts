import { assertConnectorParity } from "./assert-connector-parity";
import { beforeEach, describe, expect, it } from "vitest";
import { model, say } from "./helpers";
import { PRIVATE, rowsOf, someone, linkOn, consent, toolOutputs, setupGithubWorld } from "./github-world";
import { useGithubLending, usePersonalHandoff } from "./github-issue-fixtures";

beforeEach(setupGithubWorld);

assertConnectorParity();

describe("lending a person's own GitHub authorisation to sandbox work they asked for", () => {
  useGithubLending();

  describe("from their own conversation", () => {
    const { handed } = usePersonalHandoff();

    it("starts nothing where the wait runs out", async () => {
      const eve = someone();
      const hers = eve.at();
      // Asked, and the time runs out with nothing done: nothing is started, then or after.
      model.replies([handed()], [say("")]);
      await hers.says(`看下 ${PRIVATE} 的测试为什么挂了`);
      const waited = toolOutputs()[0];
      expect(waited).toMatchObject({ waiting: true });
      await rowsOf(hers.stub, "UPDATE continuations SET until = 1 WHERE id = ?", waited.request);
      await hers.later();
      expect((await rowsOf(hers.stub, "SELECT status FROM continuations WHERE id = ?", waited.request))[0].status).toBe("expired");
      model.replies([say("")], [say("")]);
      expect((await consent(linkOn(hers.cards()[0]), eve.account)).status).toBeGreaterThanOrEqual(200);
      await hers.settle().catch(() => undefined);
      expect(await rowsOf(hers.stub, "SELECT id FROM tasks")).toEqual([]);
    });
  });
});
