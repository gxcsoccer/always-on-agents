import { expect, it } from "vitest";
import { resultLead } from "../src/web/work-result";

it("keeps the delivered outcome together and leaves command output in evidence", () => {
  const outcome = "测试未能启动：实际收集 **0 项**、执行 **0 项**。";
  expect(resultLead(outcome + "\n\n执行命令及退出码")).toBe(outcome);
  expect(resultLead("~~~sh\ncommand\n~~~")).toBe("");
  expect(resultLead("")).toBe("");
  expect(resultLead("## 结论\n\n" + outcome)).toBe(outcome);
  expect(resultLead(outcome + "更多依据。".repeat(100))).toMatch(/。$/);
  expect(Array.from(resultLead("🟣".repeat(300)))).toHaveLength(220);
});
