import { assertConnectorParity } from "./assert-connector-parity";
import { beforeEach, describe, expect, it } from "vitest";
import { world, setupGithubWorld } from "./github-world";
import { useGithubLending, useDraftPull, usePullUndo } from "./github-issue-fixtures";

beforeEach(setupGithubWorld);

assertConnectorParity();

describe("lending a person's own GitHub authorisation to sandbox work they asked for", () => {
  const { SESSION, lent } = useGithubLending();

  describe("a draft pull request opened in their name from the work (docs/design/draft-prs.zh-CN.md)", () => {
    const { ready } = useDraftPull(lent);

    describe("one step at a time on a line, by one state machine (review of b587b0c)", () => {
      const { undoBy } = usePullUndo(SESSION);

      it("lets nothing pass a write still under way on its line: a taking back waits for it (4)", async () => {
        const { ann, work } = await ready();
        await work.open();
        let entered!: () => void;
        let release!: () => void;
        const inside = new Promise<void>((resolve) => (entered = resolve));
        const gate = new Promise<void>((resolve) => (release = resolve));
        world.beforeTitleWrite = async () => {
          entered();
          await gate;
        };
        const first = work.edit(500, { title: "In flight", body: "In flight body" });
        await inside;
        const undo = undoBy(ann, "call_inflight");
        await Promise.race([undo, new Promise((resolve) => setTimeout(resolve, 300))]);
        expect(world.pulls[0].state).toBe("open");
        release();
        expect((await first).status).toBe(200);
        // Then it goes on: the change, now done, is what is taken back; the pull request stays open.
        expect(await undo).toMatchObject({ state: "undone", op: { kind: "pull_edit" } });
        expect(world.pulls[0]).toMatchObject({ state: "open", title: "Fix the flaky test" });
      });
    });
  });
});
