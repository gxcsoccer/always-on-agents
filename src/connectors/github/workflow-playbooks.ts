import type { Text } from "../declarations";

// These files are part of the reviewed catalogue digest, including both localized Markdown texts.
export const githubWorkflowPlaybooks = [
  {
    key: "pr-review",
    playbook: "prReview" as const,
    label: { en: "PR review loop", "zh-CN": "PR 评审循环" },
    markdown: {
      en: "Read the current diff, reviews and outstanding requests. Focus on substantive changes since the last report. Explain actionable feedback together with its evidence. If two distinct eligible approvals still apply to this head and required checks pass, offer to merge. If evidence is incomplete, say what is missing. Let a quiet update pass.\n",
      "zh-CN":
        "阅读当前差异、评审和仍待答复的问题。把上次汇报后有实质变化的反馈合并说明，指出依据。当前 head 上有两份来自不同合格人员且仍然有效的批准，并且必要检查通过时，才提议合并。证据不全就说还缺什么。没有值得提醒的变化可以静默结束。\n",
    },
  },
  {
    key: "ci-follow-up",
    playbook: "ciFollowUp" as const,
    label: { en: "CI failure follow-up and repair", "zh-CN": "CI 失败跟进与修复" },
    markdown: {
      en: "Verify which failing checks belong to the current PR head. Group failures with the same cause and explain the evidence. If a small repair looks justified, prepare and test one patch. Show what changed before any push. Follow the resulting head until its expected checks settle. Report unknown or incomplete evidence honestly.\n",
      "zh-CN":
        "核实失败检查是否属于 PR 当前 head。把同一原因的失败放在一起解释，列出证据。若有合适的小修复，准备并测试一份补丁。推送前展示变更。跟进新 head，直到应有的检查出齐并结束。无法确定时说明缺了哪些证据。\n",
    },
  },
  {
    key: "issue-triage",
    playbook: "issueTriage" as const,
    label: { en: "Issue triage", "zh-CN": "议题分流" },
    markdown: {
      en: "Read the new issue and search visible open issues for duplicates. Suggest an existing label and one next question if the report is incomplete. Apply a label only when the team has enabled that action and the evidence fits. Group uncertain cases for a person. Leave closing and assignment to the team.\n",
      "zh-CN":
        "阅读新反馈，在可见的开放 issue 里找重复项。建议一个已有标签。报告不完整时，提出一个最值得补充的问题。只有团队启用了加标签且证据合适时才实际添加。不确定的放在一起交给人判断。关闭和指派由团队处理。\n",
    },
  },
  {
    key: "release-notes",
    playbook: "releaseNotes" as const,
    label: { en: "Release notes", "zh-CN": "发布说明" },
    markdown: {
      en: "Compare merged changes since the last delivered release-note boundary. Group user-visible changes, call out breaking changes and link to sources the audience can open. Explain gaps in coverage. Send one draft here. Advance the boundary only after its delivery receipt.\n",
      "zh-CN":
        "从上次成功投递的边界开始核对已合并改动，按用户能感受到的变化归类。点出不兼容项，附上受众可打开的来源。覆盖不全时说明原因。只在这里发一份草稿，收到投递回执后推进边界。\n",
    },
  },
];

export function playbookPaths(key: string): Text {
  return { en: "skills/" + key + ".md", "zh-CN": "skills/" + key + ".zh-CN.md" };
}

export const githubWorkflowFiles = Object.fromEntries(
  githubWorkflowPlaybooks.flatMap(({ key, markdown }) => {
    const paths = playbookPaths(key);
    return [
      [paths.en, markdown.en],
      [paths["zh-CN"], markdown["zh-CN"]],
    ];
  }),
);
