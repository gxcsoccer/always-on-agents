import { describe, expect, it } from "vitest";
import { runOutcomes, outcomeReasons, type RunPanel } from "../src/run-panel";
import {
  awaitingHistory,
  elapsed,
  runStatus,
  sameRun,
  verdict,
} from "../apps/console/src/run-status";

describe("reply details", () => {
  it("gives every recorded outcome and reason a visible conclusion", () => {
    for (const outcome of runOutcomes) {
      for (const reason_code of outcomeReasons[outcome]) {
        const panel = {
          outcome,
          reason_code,
          wait: null,
          subject: null,
          stopped_by: null,
        } as RunPanel;
        expect(verdict(panel).label).toBe(runStatus(outcome).label);
        expect(verdict(panel).outcome.length).toBeGreaterThan(0);
      }
    }
    const restored = verdict({outcome:"resumed",reason_code:"grant_restored"} as RunPanel);
    expect(restored).toMatchObject({label:"已恢复",outcome:"GitHub 授权已恢复，工作流已继续运行。"});
    expect(restored.level).toBeUndefined();
    expect(runStatus("delivered").level).toBeUndefined();
    expect(runStatus("delivery_unconfirmed").level).toBe("unsure");
    expect(runStatus("send_failed").level).toBe("fail");
  });
  it("matches the exact turn in its scope and never joins missing references", () => {
    expect(sameRun({ scope: "a", turn_id: "1" }, { scope: "b", turn_id: "1" })).toBe(false);
    expect(sameRun(null, null)).toBe(false);
    expect(sameRun({ scope: "a", turn_id: "1" }, { scope: "a", turn_id: "1" })).toBe(true);
  });
  it("reconciles accepted messages only with their own history row or exact scoped turn", () => {
    const one = { id: "p:1", text: "one", run: { turn_id: "t", scope: "a" } };
    const two = { id: "p:2", text: "two", run: { turn_id: "t", scope: "b" } };
    expect(awaitingHistory([one, two], [])).toEqual([one, two]);
    expect(awaitingHistory([one, two], [{ id: "p:1", run: null }])).toEqual([two]);
    expect(awaitingHistory([one, two], [{ id: "a:9", run: two.run }])).toEqual([one]);
  });
  it("uses the whole interval and leaves missing terminal duration absent", () => {
    expect(elapsed({ started_at: 1000, ended_at: 3200, outcome: "delivered" }, 9999)).toBe("2 秒");
    expect(elapsed({ started_at: 1000, ended_at: null, outcome: "executing" }, 49000)).toBe(
      "已 48 秒",
    );
    expect(
      elapsed({ started_at: 1000, ended_at: null, outcome: "unknown" }, 49000),
    ).toBeUndefined();
  });
  it("names the person only when the panel supplies one", () => {
    const panel = {
      outcome: "waiting_grant",
      reason_code: "grant_requested",
      wait: { on: { label: "小林" }, deadline_at: 1796510000000 },
    } as RunPanel;
    expect(verdict(panel).outcome).toContain("等小林授权");
    expect(verdict(panel).outcome).toContain("截止");
    const untimed = verdict({ ...panel, wait: { on: { label: "小林" }, deadline_at: null } });
    expect(untimed.outcome).toContain("等小林授权");
    expect(untimed.outcome).not.toContain("截止");
    expect(verdict({ ...panel, wait: null }).outcome).not.toContain("小林");
  });
});
