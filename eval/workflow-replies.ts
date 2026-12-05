import type { Env } from "../src/env";
import { interpretReply } from "../src/connectors/github-ci-approval";

const env = {
  OPENAI_API_KEY: process.env.OPENAI_API_KEY,
  OPENAI_BASE_URL: process.env.OPENAI_BASE_URL || "https://api.openai.com/v1",
  BRAIN_MODEL: process.env.BRAIN_MODEL || "gpt-6.2-sol",
  INTENT_MODEL: process.env.INTENT_MODEL,
} as Env;
const question = "工作流预览：把本仓库的新评审汇总到本群。现在启用吗？";
for (const [reply, expected] of [
  ["启用。", "approve"],
  ["对。", "approve"],
  ["好的就这样", "approve"],
  ["先不要", "veto"],
  ["每天几点？", "uncertain"],
]) {
  const actual = await interpretReply(env, question, [], reply, "workflow");
  console.log(
    `${actual === expected ? "ok" : "FAIL"}  ${reply}  expected ${expected}, got ${actual}`,
  );
  if (actual !== expected) process.exitCode = 1;
}
