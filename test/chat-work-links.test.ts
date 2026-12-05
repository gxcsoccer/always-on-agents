import { expect, it } from "vitest";
import { chatWorkLinks } from "../apps/console/src/chat-work";
import type { WorkSummary } from "../apps/console/src/work";

const work: WorkSummary = {
  id: "first",
  title: "一",
  state: "已完成",
  author: "你",
  place: "网页私聊",
  worker: "沙盒",
  updatedAt: 0,
  needsMe: false,
  message: "request",
  replies: ["newer", "ack", "report", "ack"],
  askMessage: "closed",
  resultMessage: "report",
};
const history = ["request", "ack", "closed", "report", "newer"].map((id, seq) => ({ id, seq }));

it("links a terminal work once, on its delivered report even when a later reply exists", () => {
  expect([...chatWorkLinks(history, [work])]).toEqual([
    ["report", [{ work, label: "查看工作结果" }]],
  ]);
});
it("uses delivery order for a partial page or older server and promotes the link when the report arrives", () => {
  expect([...chatWorkLinks(history.slice(0, 2), [work])]).toEqual([
    ["ack", [{ work, label: "查看工作" }]],
  ]);
  const legacy = { ...work, resultMessage: undefined };
  expect([...chatWorkLinks([...history].reverse(), [legacy]).keys()]).toEqual(["newer"]);
  expect(chatWorkLinks([], [work]).size).toBe(0);
});
it("prioritizes only the open approval and retains two distinct works on a shared reply", () => {
  const approval = { ...work, id: "second", state: "待确认", needsMe: true, askMessage: "report" };
  expect([...chatWorkLinks(history, [work, approval])]).toEqual([
    [
      "report",
      [
        { work, label: "查看工作结果" },
        { work: approval, label: "去确认" },
      ],
    ],
  ]);
  const closed = { ...approval, needsMe: false, state: "进行中" };
  expect([...chatWorkLinks(history, [closed])]).toEqual([
    ["newer", [{ work: closed, label: "查看进展" }]],
  ]);
});
