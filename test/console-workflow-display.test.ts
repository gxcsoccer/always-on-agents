import { expect, it } from "vitest";
import type { WorkflowItem } from "../src/workflow-types";
import { pauseNotice, state, trigger, usage, why } from "../apps/console/src/workflow-display";

const workflow: WorkflowItem = {
  id: "0".repeat(64),
  name: "发布检查",
  playbook: "reviews",
  status: "active",
  generation: 1,
  scope: { kind: "chat", id: "release", name: "发布协作" },
  createdBy: { memberId: "owner" },
  limits: { dailyTokens: 30000, hopLimit: 4, windowMs: 86400000 },
  usageToday: { tokens: 4200, turns: 3 },
  trigger: { kind: "event", events: ["watch.pr.review"], repository: { fullName: "acme/click" } },
  runsAs: { kind: "installation" },
  can: { stop: false },
};
it("keeps workflow configuration independent of its latest recorded run", () => {
  const item: WorkflowItem = {
    ...workflow,
    status: "paused",
    pauseReason: { code: "grant_revoked" },
    lastTurn: { at: 0, outcome: "delivered", workId: null },
  };
  expect(state(workflow)).toBe("已启用");
  expect(state(item)).toBe("已暂停");
  expect(why(item)).toBe("所用授权已撤销");
  expect(pauseNotice({...item, pauseReason:{code:"grant_revoked",notice:"original_place_unavailable"}}))
    .toBe("原会话不可用，暂停通知未送达");
  expect(pauseNotice(item)).toBeUndefined();
  expect(why({ ...item, status: "stopped" })).toBeUndefined();
});
it("names the event and its visible source without exposing an opaque trigger key", () => {
  expect(trigger(workflow, { groupChannel: "飞书" })).toBe("事件 · Pull Request 评审更新 · acme/click · 飞书群 发布协作");
  expect(trigger(workflow)).toBe("Pull Request 评审更新 · acme/click");
  expect(
    trigger(
      {
        ...workflow,
        trigger: { kind: "unknown", events: ["internal-key"], repositoryHidden: true },
      },
      { groupChannel: "飞书" },
    ),
  ).toBe("触发方式未记录 · 飞书群 发布协作");
});
it("does not round an almost exhausted allowance up to full usage or divide by zero", () => {
  expect(usage(workflow)).toEqual({
    label: "今天已用 14%",
    detail: "4,200 / 30,000 · 3 次运行",
    atLimit: false,
  });
  expect(usage({ ...workflow, usageToday: { tokens: 29999, turns: 4 } })).toMatchObject({
    label: "今天已用 99%",
    atLimit: false,
  });
  expect(usage({ ...workflow, usageToday: { tokens: 30000, turns: 4 } }).atLimit).toBe(true);
  expect(usage({ ...workflow, limits: { ...workflow.limits, dailyTokens: 0 } }).label).toBe(
    "今日用量",
  );
});
