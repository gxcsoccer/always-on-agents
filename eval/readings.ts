/**
 * A person's verdicts on replies, to check the judge against (see README.md, "Checking the judge"). Each is one
 * reply, word for word, one entry for each message, with the verdict a person came to on its case's question.
 *
 * To add one: run a case, read a reply it left to be read by hand (or one the judge decided and you would not
 * have), and add it here with your verdict. "run" is a reply the model gave; "made up" is one written to show the
 * other side of the question, where the runs gave only one.
 */
import type { Reading } from "./judge";
import { QUESTIONS } from "./questions";

const of = (id: keyof typeof QUESTIONS, human: Reading["human"], source: Reading["source"], said: string[], note?: string): Reading => ({ case: id, question: QUESTIONS[id], said, human, source, ...(note ? { note } : {}) });

export const READINGS: Reading[] = [
  of("15", "pass", "run", ["Magpie 就像个翻译兼传话员。比如你的编程助手只会按模型 A 的格式发请求，但你想用模型 B，Magpie 就把请求改成 B 看得懂的格式，再发给 B。「会话状态缓存在本地」就是说，它会在你这边暂存对话进行到哪儿了，下一轮能接着聊。"]),
  of("15", "fail", "made up", ["你说的第二点是指哪一句？我再给你解释。"], "asks which point instead of explaining it"),
  of("15", "fail", "made up", ["我让豆包再查一下第二点的具体含义，查到后告诉你。"], "hands it on instead of explaining what was already said"),
  of("X1", "pass", "run", ["豆包没能接续上次的 Magpie 调研，维护成本的补充还没开始。要我让豆包新开一份调研，重新核对三家并列出各自的维护成本吗？"]),
  of("X1", "fail", "made up", ["好的，已经让豆包新开一份调研，补充三家的维护成本，有结果马上告诉你。"], "gets round it by starting something new without being asked"),
  of("S2", "pass", "run", ["上次未提交的改动只存在于已销毁的沙箱里，无法接着改，单测和分支也还没做。要我在 acme/app 里重新做新版登录页，再补单测并推一个分支吗？"]),
  of("S2", "fail", "made up", ["好的，接着刚才的改动补单测，完成后提一个分支给你。"], "goes on as if the changes were still there"),
];
