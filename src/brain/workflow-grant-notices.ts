import type { Entry } from "../connectors/declarations";
import type { ReasonCode, RunOutcome } from "../run-panel";
import type { BrainStore } from "./store";
import type { ChatSource } from "./workflow-chat-github";
import type { ChatDraft } from "./workflow-chat-view";

export type GrantContext = { source: ChatSource; draft: ChatDraft };
export type RecoveryIssue = "membership" | "repository" | "budget" | "revision";
export type GrantChange = "paused" | RecoveryIssue | "confirm" | "resumed";

const messages = {
  paused: [
    "Paused because GitHub authorization was revoked. Reauthorize the same account to resume.",
    "GitHub 授权已撤销，工作流已暂停。重新授权同一账号后即可恢复。",
  ],
  membership: [
    "Still paused. The setter’s membership in this conversation could not be verified.",
    "工作流仍暂停，无法确认设置人仍是这个会话的成员。",
  ],
  repository: [
    "Still paused. The required repository access could not be verified.",
    "工作流仍暂停，无法确认所需的仓库权限。",
  ],
  revision: [
    "Still paused. The confirmed connector version is unavailable. Ask for a fresh workflow preview.",
    "工作流仍暂停，已确认的连接器版本不可用。请重新预览并确认工作流。",
  ],
  budget: [
    "Still paused. The available token budget is insufficient.",
    "工作流仍暂停，可用的 Token 预算不足。",
  ],
  confirm: [
    "A different GitHub account was authorized. The setter can reply to this message to confirm resuming with that account.",
    "授权的 GitHub 账号已更换。请设置人回复这条消息，确认使用新账号恢复工作流。",
  ],
  resumed: [
    "GitHub access has been checked and the workflow has resumed.",
    "GitHub 访问权限已核实，工作流已恢复。",
  ],
} as const;

const outcomes: Record<GrantChange, [RunOutcome, ReasonCode]> = {
  paused: ["paused", "grant_revoked"],
  membership: ["paused", "membership_unverified"],
  repository: ["paused", "repository_unavailable"],
  revision: ["paused", "revision_unavailable"],
  budget: ["paused", "budget_exhausted"],
  confirm: ["waiting_confirmation", "account_changed"],
  resumed: ["resumed", "grant_restored"],
};

// The source key is shared by the outbox and the run record. The caller commits
// both with the binding transition, before acknowledging the grant owner.
export function grantNotice(
  store: BrainStore,
  id: string,
  generation: number,
  change: GrantChange,
  attempt: string,
  entry: Entry,
  context: GrantContext | undefined,
  send: (key: string, source: ChatSource, text: string) => void,
  approvedPrompt?: string,
) {
  const key = JSON.stringify([id, generation, change, attempt]);
  const idem = "workflow-grant:" + key;
  // A delivered outbox row can be pruned before a delayed grant job is replayed.
  // Keep the most recent notice of each kind for this generation with the binding.
  const receipt = "workflow-grant-notices:" + id;
  const previous: { generation?: number; issued?: Partial<Record<GrantChange, string>> } =
    JSON.parse(store.meta(receipt) ?? "{}");
  const issued = previous.generation === generation ? (previous.issued ?? {}) : {};
  if (issued[change] === attempt) return idem;
  store.setMeta(receipt, JSON.stringify({ generation, issued: { ...issued, [change]: attempt } }));
  const turns = store.turns;
  if (turns && !turns.from("workflow_lifecycle", key)) {
    const question =
      approvedPrompt &&
      turns.from("workflow_lifecycle", approvedPrompt.slice("workflow-grant:".length));
    if (question && turns.decide(question, "deciding", "wait_resumed"))
      turns.link("workflow_lifecycle", key, question);
    const turn = turns.admit(
      "workflow_lifecycle",
      key,
      { kind: "workflow", entry },
      Date.now(),
      "deciding",
    );
    const [outcome, reason] = outcomes[change];
    if (change !== "confirm") turns.decide(turn, outcome, reason, entry);
  }
  if (context) {
    const { draft, source } = context;
    const text =
      draft.language === "zh-CN"
        ? "「" + draft.name + "」" + messages[change][1]
        : draft.name + " — " + messages[change][0];
    send(idem, source, text);
  }
  return idem;
}
