import { expect, it } from "vitest";
import { timerTitle } from "../src/brain/timer-title";

it("prefers a stored summary and derives an uncluttered heading from the first instruction when needed", () => {
  expect(timerTitle("m62 调用 github_read 搜索消息", "发布进展")).toBe("发布进展");
  expect(timerTitle("m62 调用 github_read 搜索消息", " ")).toBe("搜索消息…");
  expect(timerTitle("提醒开会")).toBe("提醒开会");
  expect(timerTitle("Check release progress\nUse github_read on the repository.")).toBe("Check release progress…");
  expect(timerTitle("ou_example（oc_group） m33")).toBe("定时任务");
  expect(timerTitle("一次性请求（m62）：提醒我回复测试群")).toBe("一次性请求：提醒我回复测试群…");
  expect(timerTitle("提醒开会\n：明天上午九点")).toBe("提醒开会…");
});

it("finishes long headings at a word or grapheme boundary", () => {
  const title = timerTitle("Review the release checklist with everyone before publishing the final package");
  expect(title).toBe("Review the release checklist with everyone…");
  const emoji = "👩‍💻";
  const long = timerTitle(emoji.repeat(40));
  expect(long).toMatch(/^(?:👩‍💻)+…$/u);
});
