/**
 * The outbox: messages to deliver, retried independently of the run that wrote them.
 *
 * A message is kept first and delivered afterwards, strictly in order. It ends as sent, as not
 * sent at all (void, withdrawn), as given up (dead), or as one that may have arrived without our
 * hearing so (unverified). The Brain builds this part on its own database; what it needs from the
 * rest of the Brain it is handed (OutboxHost).
 */
import { isCommitId } from "../git-object-id";
import { type ApprovalQuestion, type CodeReview, DeliveryDeferred, DeliveryGone, DeliveryRejected, DeliveryVoid, type OutboundMessage, type Receipt, dedupeWindow, placeKind, settled, under } from "../connectors";
import { UNVERIFIABLE_REQUEST } from "./basis";
import { type Target, isPrivateSession } from "../events";
import { type Continuation, type Requests, toldOf } from "./requests";
import { standingOfMark } from "./revisions";
import type { BrainStore, Row, Wakes } from "./store";
import { isWatchWords } from "./watch";
import { placeOf } from "./reminders";
import { releaseReviewReceipts, reviewItems } from "./pr-review";
import { hex } from "../connectors/feishu-api";

const OUTBOX_RETRY_DELAYS_MS = [2_000, 10_000, 60_000, 300_000, 900_000];
/**
 * The longest an outside system's request to wait is waited out. The queue delivers in order, so a
 * message that waits holds back those behind it; one asked to wait longer than this is given up
 * as undeliverable rather than sent early or held indefinitely.
 */
const MAX_DEFERRAL_MS = 24 * 60 * 60_000;
const DELIVERY_WITHHELD = "delivery failed; the details are not kept";
/** How long a message that must not go out yet is left before it is looked at again. */
const HELD_MS = 3_000;
/** The same, when what it waits on will not change within this wake-up. */
const HELD_LONG_MS = 60_000;
/**
 * What the system itself says to a person about a request of theirs, in fixed words. Said in the
 * language they last wrote in here, as far as that can be told without a model: Chinese if their
 * latest message has Chinese characters in it, English otherwise.
 */
export type NoticeKey = keyof typeof NOTICES;
const NOTICES = {
  workerBacklog: { en: "Some chat messages still need checking before this can be approved. Please reply directly to the original approval question to check the next batch. The worker is waiting.", zh: "还有几条群消息需要核对，工作仍在等待审批。请直接回复原审批消息，我会继续核对下一批。" },
  workerBudget: { en: "The approval is waiting for model budget. Please reply directly to the original question when the budget is available.", zh: "当前模型额度已用完，审批仍在等待。额度恢复后请直接回复原审批消息。" },
  workerWhich: { en: "Which approval do you mean? Please reply to that question.", zh: "你指的是哪一项审批？请回复对应的审批消息。" },
  workerClarify: { en: "Please reply directly to the original approval question. Should the worker proceed?", zh: "请直接回复原来的审批消息。是否同意让 worker 继续执行？" },
  withheld: { en: "I stopped before finishing: the authorisation for what I was reading has ended. Please ask again.", zh: "我在完成之前停下了：读取所依据的授权已经结束。请再问一次。" },
  retired: { en: "I stopped before finishing: this rested on an earlier answer of mine that is no longer kept. Please ask again.", zh: "我在完成之前停下了：这件事依据的是我之前的一份答复，那份答复已经不再保存。请再问一次。" },
  notSent: { en: "I did not send what I had written for you: the authorisation for what I had read has ended, or too much time had passed. Please ask again.", zh: "我写好的内容没有发给你：读取所依据的授权已经结束，或者已经过了太久。请再问一次。" },
  undelivered: { en: "An answer could not be delivered. If it is still needed, please ask again where it was asked.", zh: "有一条答复未能送达；如仍需要，请在原会话重新询问。" },
  originalUnverified: { en: UNVERIFIABLE_REQUEST, zh: "我没能核实原消息，请重新发一次请求。" },
  notAnswered: { en: "I could not finish what you asked for earlier. Please ask again.", zh: "你之前让我做的事我没能完成，请再问一次。" },
  limit: { en: "I have reached today's usage limit here and could not finish what you asked for earlier. Please ask again tomorrow.", zh: "我今天的用量已经用完，没能完成你之前让我做的事。请明天再问一次。" },
  which: { en: "More than one of your requests could be meant. Which one?", zh: "你指的可能不止一件事，是哪一件？" },
  unchecked: { en: "I did not send what I had written for you: I could not confirm that the authorisation for what I had read still stands. Please ask again.", zh: "我写好的内容没有发给你：我没能确认读取所依据的授权是否仍然有效。请再问一次。" },
  invite: { en: "I need you to authorise this before I can go on.", zh: "需要你先授权，我才能继续。" },
  operationWrongAccount: { en: "That GitHub account could not be bound to the original requester. The operation was stopped before approval.", zh: "这个 GitHub 账号无法绑定给原提问人。这次操作已停止，未进入审批。" },
  operationExpired: { en: "The approval window for your GitHub request expired. The operation did not proceed.", zh: "这次 GitHub 请求的审批已过期，操作未执行。" },
  operationAuthChanged: { en: "The original request, its target or the access it needed could no longer be verified. I stopped before asking for approval. No GitHub change was made.", zh: "原请求、目标或所需权限已经无法核实。我已停止，未提交 GitHub 操作。" },
  notAuthorised: { en: "The authorisation did not go through, so what you asked for has not been done. If you still want it, ask me again.", zh: "授权没有完成，你要我做的事还没有做。还需要的话，请再跟我说一遍。" },
  underWayRefused: { en: "The new authorisation did not go through, so I have stopped waiting for what I handed over earlier. It may still be going on over there; you can look at it there.", zh: "重新授权没有完成，我不再等之前交出去处理的那件事了。它可能还在那边继续，你可以直接去那边看。" },
  underWayOver: { en: "What I handed over earlier was not finished in time, so I have stopped waiting for it. It may still be going on over there; you can look at it there, or ask me again.", zh: "之前交出去处理的那件事没有在时限内完成，我不再等了。那边可能还在继续，你可以直接去那边看结果，或者再让我做一次。" },
  // What waited on the person (or on something to be set up) and ran out of time before it came: never begun, so not done.
  waitOver: { en: "What you just asked for was waiting for your authorisation and ran out of time, so it was not done. If you still want it, ask me again.", zh: "刚才要做的事一直在等你授权，已经超时，所以没有做。还需要的话，请再跟我说一遍。" },
  confirmOver: { en: "What you just asked for was waiting for your confirmation and ran out of time, so it was not done. If you still want it, ask me again.", zh: "刚才要做的事一直在等你确认，已经超时，所以没有做。还需要的话，请再跟我说一遍。" },
  setupOver: { en: "What you just asked for was waiting for something to be set up first and ran out of time, so it was not done. If you still want it, ask me again.", zh: "刚才要做的事一直在等相关设置完成，已经超时，所以没有做。还需要的话，请再跟我说一遍。" },
  underWayAuthOver: { en: "What I handed over earlier needed you to authorise again, and that ran out of time, so I have stopped waiting for it. It may have stopped over there; you can look at it there.", zh: "之前交出去处理的那件事需要你重新授权，但授权已经超时，我不再等了。那件事可能已经停下，你可以直接去那边看看。" },
  underWayGone: { en: "I have stopped waiting for what I handed over earlier: the authorisation it rested on, or how this is set up, has changed. It may still be going on over there. Please ask again.", zh: "之前交出去处理的那件事我不再等了：它依据的授权或配置已经变了。那边可能还在继续。需要的话请再问一次。" },
  handedQueued: { en: "This is in the queue. It will start when its turn comes; I will send you the result when it is done.", zh: "已经排上队了，轮到后会开始处理。完成后我会把结果发给你。" },
  handedUnconfirmed: { en: "I am handing this over and cannot yet confirm that it has started. No need to ask again: I will tell you the result, or that it could not start.", zh: "正在交出去处理，还没确认是否已经开始。不需要重复提交：有了结果，或者没能开始，我都会告诉你。" },
  underWay: { en: "I have handed this over. It will take a while; I will send you the result when it is done.", zh: "已经交出去处理了，需要一些时间。完成后我会把结果发给你。" },
  invitedElsewhere: { en: "I need you to authorise this before I can go on. I have sent you how in a direct message.", zh: "需要你先授权，我才能继续。授权卡片已私聊发你。" },
  inviteNotSent: { en: "I need you to authorise this before I can go on, but I could not reach you in a direct message. Message me directly and ask again.", zh: "需要你先授权，我才能继续，但授权卡片没能私聊发给你。请私聊我再问一次。" },
  inviteNotShown: { en: "I need you to authorise this before I can go on, but I could not show you how here. Message me directly with the link.", zh: "需要你先授权，我才能继续，但授权卡片没能在这里发给你。请私聊我，把链接发给我。" },
  inviteUnknownHere: { en: "I need you to authorise this before I can go on. The card for that may not have reached you; if you do not see it, ask me again.", zh: "需要你先授权，我才能继续。授权卡片可能没有发出去，没看到的话请再 @ 我问一次。" },
  inviteUnknown: { en: "I need you to authorise this before I can go on. I cannot tell whether what I sent you in a direct message arrived; please look there first.", zh: "需要你先授权，我才能继续。我无法确认授权卡片是否送达，请先看看和我的私聊。" },
  // The same lines for a way in that asks the person to confirm something, not to authorise (see `Waiting.on`).
  confirm: { en: "I need you to confirm this before I go on.", zh: "需要你先确认，我才会继续。" },
  confirmElsewhere: { en: "I need you to confirm this before I go on. I have sent you a card for that in a direct message.", zh: "需要你先确认，我才会继续。确认卡片已私聊发你。" },
  confirmNotSent: { en: "I need you to confirm this before I go on, but I could not reach you in a direct message, so nothing was done. Message me directly and ask again.", zh: "需要你先确认，我才会继续，但确认卡片没能私聊发给你，所以什么都没做。请私聊我再说一次。" },
  confirmNotShown: { en: "I need you to confirm this before I go on, but I could not show you the card for that here, so nothing was done. Message me directly and ask again.", zh: "需要你先确认，我才会继续，但确认卡片没能在这里发给你，所以什么都没做。请私聊我再说一次。" },
  confirmUnknownHere: { en: "I need you to confirm this before I go on. The card for that may not have reached you; if you do not see it, ask me again.", zh: "需要你先确认，我才会继续。确认卡片可能没有发出去，没看到的话请再 @ 我说一次。" },
  confirmUnknown: { en: "I need you to confirm this before I go on. I cannot tell whether the card I sent you in a direct message arrived; please look there first.", zh: "需要你先确认，我才会继续。我无法确认确认卡片是否送达，请先看看和我的私聊。" },
  externalChat: { en: "This chat includes people from outside the organisation, so I do not answer about documents here. Message me directly with the link.", zh: "这是外部群，文档内容不在这里回复，请私聊我发链接。" },
  chatUnknown: { en: "I cannot confirm right now whether document contents may be answered in this chat. Please try again later, or message me directly.", zh: "现在无法确认这个群能不能回复文档内容，请稍后再试，或私聊我。" },
  timerStoppedByWeb: { en: "This timer was stopped from the workbench by {actor}.", zh: "这个定时已从工作台停止，操作人：{actor}。" },
  timerAdminLabel: { en: "an administrator", zh: "管理员" },
  timerSetterLabel: { en: "the person who set it", zh: "设置者" },
  controlStopped: { en: "Stopped the selected item.", zh: "已停止这项任务或追踪。" },
  controlClarify: { en: "Which timer, task or watch should I stop? Give its name or the repository.", zh: "你要停止哪个定时器、任务或订阅？请告诉我名称或仓库。" },
  controlUnavailable: { en: "That item is no longer available to stop here.", zh: "现在无法在这里停止这项任务或追踪。" },
  tomorrow: { en: "I have reached today's usage limit here and will pick this up tomorrow.", zh: "我今天的用量已经用完，明天接着处理。" },
  failed: { en: "Something went wrong on my side and I could not finish handling that. Please try again.", zh: "我这边出了问题，没能处理完。请再试一次。" },
  // What a timer could not do as whoever set it, and why: once for each timer and reason (see delegation.ts).
  delegationGone: { en: "This time I did not use the authorisation of whoever set this reminder: they are no longer in this chat.", zh: "这次没有使用设置这个提醒的人的授权：他已经不在这个群里。" },
  delegationOutside: { en: "This time I did not use the authorisation of whoever set this reminder: this chat now has people from outside the organisation in it.", zh: "这次没有使用设置这个提醒的人的授权：这个群现在有组织外的成员。" },
  delegationWithdrawn: { en: "This time I did not use the authorisation of whoever set this reminder: what they said in setting it was taken back or changed.", zh: "这次没有使用设置这个提醒的人的授权：设置提醒时说的话已经被撤回或修改。" },
  delegationUnknown: { en: "This time I did not use the authorisation of whoever set this reminder: it could not be confirmed just now.", zh: "这次没有使用设置这个提醒的人的授权：暂时无法确认。" },
  timerSetupNote: {en:"Scheduled task: {note}",zh:"定时任务：{note}"},
  timerNewerPrompt: {en:"A newer confirmation was sent in this conversation. Please reply directly to that message to resume the read.",zh:"这个会话里已经发了新的确认消息。请直接回复那条消息，确认恢复读取。"},
  timerPendingPrompt: {en:"A new confirmation is waiting for delivery. When it appears in this conversation, reply directly to that message to resume the read.",zh:"新的确认消息正在等待送达。等它出现在这个会话里，请直接回复那条消息，确认恢复读取。"},
  timerReadPaused: {en:"Scheduled task “{note}” has paused repository reads{repos}. The person who set it can open Workflows to check its status and confirm the read when access is available.",zh:"定时任务「{note}」的仓库读取已暂停{repos}。请设置人打开工作流查看原因，等权限可用后确认恢复。"},
  workflowLinkResumed: { en: "Repository link confirmed. Generating your workflow preview now—no need to ask again.", zh: "仓库绑定已确认，正在继续生成刚才的工作流预览，不用重新发送。" },
  delegationLapsed: { en: "The GitHub authorisation of whoever set this reminder has lapsed; they can reconnect the same account and open Workflows to check any remaining paused reads.", zh: "设置这个提醒的人的 GitHub 授权已经失效，请设置人重新授权同一个账号，再打开工作流查看是否还有暂停的读取。" },
  // What a reminder reads, said where it was set as it is set; and what it could not read when it fired, and why (RFC #236).
  timerReads: { en: "Reminder set: when it fires, it reads {repos} with the GitHub authorisation of whoever set it.", zh: "提醒已设：到点用设置人的 GitHub 授权读 {repos}。" },
  timerNoScope: { en: "This reminder was set without saying which repository it reads, so it read none. To have it read one, whoever set it can set it again, writing the repository out.", zh: "这个提醒设置时没有说明要读哪个仓库，到点没有读。要读的话，请设置这个提醒的人重设一次，并写出仓库名。" },
  timerWrites: { en: "Reminder set: when it fires, it asks for reviews {scope} in {repos} with the GitHub authorisation of whoever set it.", zh: "提醒已设：到点用设置人的 GitHub 授权在 {repos} 上{scope}请求 review。" },
  reviewersSettled: { en: "The request for reviews of {url} went through after all: asked {who}. To take it back, say \"撤销 {url}\".", zh: "刚才 {url} 的 review 请求最终已生效：已请求 {who}。要撤回，说“撤销 {url}”。" },
  timerWritesUnbound: { en: "This reminder did not ask for reviews this time: it was set before reminders kept which account of whoever set it it asks as; whoever set it can set it again.", zh: "这次提醒没有请求 review：它设置得较早，没有记下用设置人的哪个账号去请求；请设置人重新设置一次。" },
  timerWritesAgain: { en: "This reminder did not ask for reviews this time: it was set before reminders kept which repository it is to ask in; whoever set it can set it again.", zh: "这次提醒没有请求 review：它设置得较早，没有记下是哪个仓库；请设置人重新设置一次。" },
  repoReplaced: { en: "This reminder did not ask for reviews this time: the repository going by that name is no longer the one it was set for.", zh: "这次提醒没有请求 review：这个名字对应的仓库已经不是设置提醒时的那一个。" },
  timerNoAccess: { en: "This reminder did not ask for reviews this time: whoever set it may no longer ask for reviews in that repository.", zh: "这次提醒没有请求 review：设置人已经不能在那个仓库请求 review。" },
  timerReviewers: { en: "Asked {who} to review {url} with the GitHub authorisation of whoever set this reminder. To take it back, whoever set it can say \"撤销 {url}\".", zh: "已用设置人的 GitHub 授权在 {url} 请求 {who} review。要撤回，请设置人说“撤销 {url}”。" },
  reminderNotRun: { en: "A reminder set here could not finish: part of it was waiting for whoever set it to confirm, and that could not reach them. It has ended; they can set it again if it is still wanted.", zh: "这里设置的一个定时提醒没能完成：其中一部分在等设置人确认，但确认通知一直没能送到。这个提醒已结束；如果还需要，设置人可以重新设置。" },
  reminderNotVerified: { en: "A reminder set here could not finish: part of it was waiting for whoever set it to confirm, and it could not be verified that the request reached them. It has ended; they can set it again if it is still wanted.", zh: "这里设置的一个定时提醒没能完成：其中一部分在等设置人确认，但无法确认请求是否送到了设置人。这个提醒已结束；如果还需要，设置人可以重新设置。" },
  reminderNeedsSetter: { en: "A reminder set here needs whoever set it to look at it again; the details are not shown here now. They can set it again where it can be shown.", zh: "这里设置的一个定时提醒需要设置人重新处理；现在不适合在这里显示细节。设置人可以在合适的地方重新设置它。" },
  timerOutOfScope: { en: "This reminder reads only the repositories confirmed when it was set, and what it was to read this time is not one of them.", zh: "这个提醒只读设置时确认过的仓库，这次要读的不在其中。" },
} as const;
/** How often a way in is tried before it is given up. */
const MAX_INVITE_ATTEMPTS = 3;
/** How often a message whose condition's owner cannot be asked is put off before it is given up. */
const MAX_UNASKED = 8;

/** What the outbox needs from the Brain it is part of. */
export interface OutboxHost {
  publicAuthorizationEnabled(): boolean;
  /** Hands a message to the channel it is addressed to. Throws as a connector's `deliver` does. */
  deliver(target: Target, message: OutboundMessage): Promise<Receipt | void>;
  /** Whether this run has been given text from outside by a connector's tool. */
  sawOutside(runId: string): boolean;
  /** Replaces a delivered question by its closed form. Never holds anything up. */
  showClosed(ask: string): void;
  /** The one person this run acted for, with their own tools, in the conversation it answered, if it did. */
  actedFor(runId: string): string | undefined;
  /** Requests that wait: whether a message may go out, and how the request it answers ended. */
  readonly requests: Pick<Requests, "stampGuards" | "gate" | "endRequest" | "sessionKeyOf" | "readsOf" | "shown" | "publicCardSent" | "publicCardFailed">;
  /** Questions' cards may have left the queue undelivered: what is owed of them is made out from what is kept (see Tasks.questionsEnded). */
  questionsEnded(): void;
  /** The system's words of a repository a chat watches (see Watch.gate): written afresh just before each attempt, or not sent. */
  githubOperationVisible?(id:string):Promise<boolean>;
  watchGate(row: Row, window: number | undefined): Promise<"send" | "void" | { hold: number | null }>;
  /** One of those reached the chat: called in the step that keeps it sent (see Watch.sent). */
  watchSent(row: Row, receipt: { subject?: string } | undefined): void;
  /** A notice of the system's was sent (see reminder-confirm.ts): as delivered, with its own name. */
  noticeSent(idem: string, subject: string | undefined, at: number): void;
  /**
   * Just before each attempt at a reminder's notice that shows details (see reminder-confirm.ts): its text where it may be
   * shown (still open, the setter still there, the chat the organisation's own); "plain" where only the
   * detail-free fixed line may go, and nothing can be confirmed by it; "void" where it is no longer to go at all.
   */
  reviewReceipt(task: string): Promise<string | null>;
  confirmGate(idem: string): Promise<{ text: string } | "plain" | "void">;
  /** Only the line without details goes for this notice (whatever the guard could find out): it confirms nothing. */
  noticeRedacted(idem: string): void;
  /**
   * Every way a notice of a reminder's item can leave the queue without being delivered, through this one function: not
   * sent ("void"), given up after failing ("dead"), or sent perhaps but never heard of ("unverified"). It can confirm
   * nothing from then, whether it arrived stays as unknown where it is, and the reminder takes it up again or ends.
   */
  noticeEnded(idem: string, how: "void" | "dead" | "unverified"): void;
  /** One of those given up on: called in the step that gives it up (see Watch.failed). */
  watchFailed(row: Row, how: "gone" | "dead" | "unverified"): void;
}

/**
 * The encoding a message is first sent with now. One whose sending began under an earlier one keeps
 * that (see `OutboundMessage.encoding`): 1 was the first a connector could choose by; 2 is where a
 * connector may put the words right as it writes them out (emphasis that would not have held); 3
 * is where it may put its mention of someone where the words name them (see `mention_names`); 4 is
 * where every mention in the words is made inert, the system's own fixed words too (they can carry
 * text from outside), before whom the Brain says to remind is put in.
 */
const WIRE = 4;

class GithubDeliveryChanged extends Error {}

export function noticeFor(which: NoticeKey, words: string) {
  return NOTICES[which][/[\u4e00-\u9fff]/.test(words) ? "zh" : "en"];
}

export class Outbox implements Wakes {
  readonly #s: BrainStore;
  readonly #b: OutboxHost;
  readonly #reviewDeliveries = new Map<number, Promise<boolean>>();
  readonly #githubDeliveries = new Map<number, Promise<boolean>>();

  constructor(store: BrainStore, host: OutboxHost) {
    this.#s = store;
    this.#b = host;
  }

  /** When the queue's oldest message is due, or a closed question is next looked for. */
  nextWakeAt(_now: number): number | null {
    const candidates: number[] = [];
    // As flush goes through the queue: a way in steps aside (its own time counts, and what is said of it waits with it);
    // the first other message holds everything after it.
    const aside = new Set<string>();
    for (const row of this.#s.rows<{ next_at: number; interaction: string | null; idem: string }>("SELECT next_at, interaction, idem FROM outbox WHERE status = 'pending' ORDER BY id")) {
      const about = row.interaction ?? toldOf(String(row.idem))?.interaction;
      if (about != null && aside.has(about)) continue;
      candidates.push(row.next_at);
      // (The system's words of a watched repository step aside too: what else is said here does not wait for them.)
      if (isWatchWords(row.idem) || /^workflow(?:-(?:preview|guidance|grant))?:/.test(row.idem)) continue;
      if (row.interaction == null) break;
      aside.add(row.interaction);
    }
    const reconciling = this.#s.rows<{ next_at: number | null }>("SELECT MIN(next_at) AS next_at FROM outbox WHERE status = 'reconciling'")[0]?.next_at;
    if (reconciling != null) candidates.push(reconciling);
    return candidates.length > 0 ? Math.min(...candidates) : null;
  }

  /**
   * Where a message of this conversation goes: the answer to a request that waited, where the
   * request came from, as it was then; otherwise where it is told; then the place of the run it
   * is of (fixed as that run began: see run_place), which is where the thing the run is about was
   * asked for. Only a run that has none (begun before places were kept, or by a timer set before
   * they were) falls back on where the conversation was last answered, and then the scope's last
   * known place. `own` says it is not that last one: that is not known to be this
   * conversation's, and nobody is reminded there.
   */
  whereTo(sessionId: string, bound?: { continuation?: Pick<Continuation, "target">; target?: string; run?: string | null }): { target: string | undefined; own: boolean } {
    const of = bound?.run ? this.#s.rows<{ target: string | null }>("SELECT target FROM run_place WHERE run_id = ?", bound.run)[0] : undefined;
    // (A run of something that has no place: said nowhere, and not where the conversation, or the scope, was last answered instead.)
    if (of && of.target === null && !bound?.target) return { target: bound?.continuation?.target ?? undefined, own: bound?.continuation?.target !== undefined };
    const own = bound?.continuation?.target ?? bound?.target ?? of?.target ?? (this.#s.rows<Row>("SELECT target FROM sessions WHERE id = ?", sessionId)[0]?.target as string | null | undefined) ?? undefined;
    return { target: own ?? this.#s.meta("default_target") ?? undefined, own: own !== undefined };
  }

  enqueue(idem: string, sessionId: string, runId: string | null, text: string, ask?: ApprovalQuestion, review?: CodeReview, bound?: { continuation?: Continuation; interaction?: string; target?: string; authored?: boolean; mention?: (target: string) => string[]; names?: () => Record<string, string>; run?: string | null; private?: boolean }): { ok: true } {
    if (this.#s.stops.fenced("run",bound?.run ?? runId) || this.#s.stops.fenced("request",bound?.continuation?.id) || this.#s.stops.fenced("outbox",idem)) return {ok:true};
    const { target, own } = this.whereTo(sessionId, { ...bound, run: bound?.run ?? runId });
    if (!target) throw new Error("there is nowhere to send a message in this conversation");
    const now = Date.now();
    const already = this.#s.rows("SELECT 1 FROM outbox WHERE idem = ?", idem).length > 0;
    if (!already && bound?.authored && runId && !ask && !review) {
      const place=placeOf(target);
      const lines=this.#s.rows<{target:string|null;text:string}>("SELECT target,text FROM setup_disclosures WHERE run_id=? AND idem LIKE 'timer-note:%' ORDER BY rowid",runId);
      for (const line of lines) if (!text.split("\n").includes(line.text) && line.target && (line.target===target || place && placeOf(line.target)===place) &&
        !this.#s.rows("SELECT 1 FROM outbox WHERE run_id=? AND target=? AND authored=1 AND instr(text,?)>0 AND status IN ('pending','sent','reconciling','draft') LIMIT 1",runId,target,line.text).length)
        text+="\n"+line.text;
    }
    this.#s.sql.exec(
      "INSERT OR IGNORE INTO outbox (idem, run_id, target, text, next_at, created_at, ask, review, continuation, interaction, reads, authored) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      idem,
      runId,
      target,
      text,
      now,
      now,
      ask ? JSON.stringify(ask) : null,
      review ? JSON.stringify(review) : null,
      bound?.continuation?.id ?? null,
      bound?.interaction ?? null,
      // What the run had read by now: what these words can have been written from.
      runId ? JSON.stringify(this.#b.requests.readsOf(runId)) : null,
      bound?.authored ? 1 : 0,
    );
    // Whom it reminds: settled now that where it goes is known, and kept with it once, for every attempt at sending it.
    // (Only where that is this conversation's own place, or the place a request came from: where the
    // scope's last known place stands in for it, it is not known to be of this conversation, and nobody is reminded there.)
    // (And only for a message kept just now: one kept before is as it was kept, whether it reminded anyone or not.)
    const mention = bound?.mention && !already && own && this.#s.rows("SELECT 1 FROM outbox_reminds WHERE idem = ?", idem).length === 0 ? bound.mention(target) : [];
    if (mention.length > 0) this.#s.sql.exec("INSERT OR IGNORE INTO outbox_reminds (idem, mention) VALUES (?, ?)", idem, JSON.stringify(mention));
    // (With the names some of them were named by, kept beside it, for a channel that puts its mention where the words name the person.)
    if (mention.length > 0) this.names(idem, mention, bound?.names?.() ?? {});
    // Private by what the words carry: what a run read from outside or did for one person, or the system's own words of
    // something not every reader of the chat's record may see (a repository's, say), however they were kept.
    if (!already && this.#s.turns && bound?.run && !runId)
      this.#s.turns.link("outbox",idem,this.#s.turns.from("run",bound.run));
    if (bound?.private || (runId && (this.#b.sawOutside(runId) || this.#s.meta(`personal:${runId}`) !== undefined))) this.#s.sql.exec("UPDATE outbox SET private = 1 WHERE idem = ?", idem);
    if (runId) this.#b.requests.stampGuards(runId);
    return { ok: true };
  }

  /** Whom a kept message reminds. */
  #reminds(idem: string): { mention?: string[]; mention_names?: Record<string, string> } {
    const kept = this.#s.rows<{ mention: string | null }>("SELECT mention FROM outbox_reminds WHERE idem = ?", idem)[0]?.mention;
    if (!kept) return {};
    const names = this.#s.rows<{ names: string }>("SELECT names FROM outbox_names WHERE idem = ?", idem)[0]?.names;
    return { mention: JSON.parse(kept) as string[], ...(names ? { mention_names: JSON.parse(names) as Record<string, string> } : {}) };
  }

  /** Keeps, beside a message, the names some of those it reminds were named by: one way for a message kept now and for an answer let go later. */
  names(idem: string, ids: string[], names: Record<string, string>): void {
    const kept = Object.fromEntries(Object.entries(names).filter(([id]) => ids.includes(id)));
    if (Object.keys(kept).length > 0) this.#s.sql.exec("INSERT OR IGNORE INTO outbox_names (idem, names) VALUES (?, ?)", idem, JSON.stringify(kept));
  }

  /** One of the system's fixed notices, in the language the person last wrote in in this conversation. */
  notice(which: keyof typeof NOTICES, sessionId: string): string {
    const last = this.#s.rows<{ text: string | null }>("SELECT text FROM inbox WHERE kind = 'message' AND text IS NOT NULL AND session_key = (SELECT session_key FROM sessions WHERE id = ?) ORDER BY id DESC LIMIT 1", sessionId)[0]?.text ?? "";
    return noticeFor(which, last);
  }

  /**
   * One of the system's fixed lines and where it would go for a run, worked out from as little as
   * can be: the place kept for the run, else the conversation's; the language as ever where that
   * can be told, English where it cannot. Nothing of what the run read, wrote or rests on is
   * looked at. Nothing where there is nowhere for it to go.
   */
  fixedLine(which: NoticeKey, sessionId: string, runId: string): { target: string; text: string } | undefined {
    const placed = this.#s.rows<{ target: string | null }>("SELECT target FROM run_place WHERE run_id = ?", runId)[0];
    const target = placed ? placed.target : this.#s.rows<{ target: string | null }>("SELECT target FROM sessions WHERE id = ?", sessionId)[0]?.target;
    if (!target) return undefined;
    let text: string = NOTICES[which].en;
    try {
      text = this.notice(which, sessionId);
    } catch {
      // Not to be told: said in English.
    }
    return { target, text };
  }

  /** Whether a text is, word for word, the given fixed notice: in whichever language it was written in then. */
  noticeIs(which: NoticeKey, text: unknown): boolean {
    return typeof text === "string" && (Object.values(NOTICES[which]) as string[]).includes(text);
  }

  /** Whether this names one of the system's fixed lines. */
  isNotice(name: unknown): name is NoticeKey {
    return typeof name === "string" && Object.hasOwn(NOTICES, name);
  }

  /** A message from the system rather than the model. Having nowhere to send it must never fail the caller. */
  /** (`where`: for one that is kept apart from its run (`runId` null), the run whose place it goes to, or the very place.) */
  notify(idem: string, sessionId: string, runId: string | null, text: string, continuation?: Continuation, where?: { run?: string; target?: string }): void {
    try {
      this.enqueue(idem, sessionId, runId, text, undefined, undefined, continuation || where ? { ...(continuation ? { continuation } : {}), ...where } : undefined);
    } catch {
      // Conversations started by automation (a CI run on a branch, say) can have no reply address.
    }
  }

  /** A setup confirmation can still be in flight after its run ends. Wait for delivery to its original audience. */
  #settleDisclosures(): void {
    const due = this.#s.rows<{ idem: string; run_id: string; session_id:string; target: string | null; text: string }>(
      "SELECT d.*,r.session_id FROM setup_disclosures d JOIN runs r ON r.id = d.run_id WHERE r.status != 'running' ORDER BY d.idem DESC",
    );
    for (const row of due) {
      if (!this.#s.rows("SELECT 1 FROM setup_disclosures WHERE idem=?",row.idem).length) continue;
      const place = placeOf(row.target);
      const note=row.idem.startsWith("timer-note:");
      const replies = this.#s.rows<{ status: string; target: string; text:string }>(
        "SELECT status, target,text FROM outbox WHERE run_id = ? AND authored = 1 AND ask IS NULL AND review IS NULL",
        row.run_id,
      ).filter(reply => (!note || reply.text.includes(row.text)) && (row.target === reply.target || (place !== undefined && placeOf(reply.target) === place)));
      const sent = replies.some(reply => reply.status === "sent");
      if (!sent && replies.some(reply => ["pending", "draft", "reconciling"].includes(reply.status))) continue;
      this.#s.transaction(() => {
        if (row.target && !sent && note) {
          this.enqueue(row.idem,row.session_id,row.run_id,row.text,undefined,undefined,{target:row.target,private:true});
        } else if (row.target && !sent) {
          const noteId=row.idem.replace(/^timer-setup:/,"timer-note:");
          const line=this.#s.rows<{text:string}>("SELECT text FROM setup_disclosures WHERE idem=? AND target=? AND run_id=?",noteId,row.target,row.run_id)[0];
          if (line) {
            this.enqueue(row.idem,row.session_id,row.run_id,row.text+"\n"+line.text,undefined,undefined,{target:row.target,private:true});
            this.#s.sql.exec("DELETE FROM setup_disclosures WHERE idem IN (?,?)",row.idem,noteId);
            return;
          }
          const now = Date.now();
          this.#s.sql.exec("INSERT OR IGNORE INTO outbox (idem, target, text, private, next_at, created_at) VALUES (?, ?, ?, 1, ?, ?)", row.idem, row.target, row.text, now, now);
        }
        this.#s.sql.exec("DELETE FROM setup_disclosures WHERE idem = ?", row.idem);
      });
    }
  }

  /** Delivers strictly in order: the oldest undelivered message goes first, even while it is backing off. */
  async flush(): Promise<void> {
    // Ways in that are still waited on and are backing off: they step aside for this flush, with whatever is said of
    // them (see below), so that what has nothing to do with them is not held behind them.
    const aside = new Set<number>();
    const asideOf = new Set<string>();
    try {
      for (;;) {
        releaseReviewReceipts(this.#s);
        this.#settleDisclosures();
        const row = this.#s.rows<Row>(`SELECT * FROM outbox WHERE status = 'pending'${aside.size > 0 ? ` AND id NOT IN (${[...aside].join(",")})` : ""} ORDER BY id LIMIT 1`)[0];
        if (!row) return;
        // Said of a way in that has stepped aside (that it went, or did not): it keeps its place behind it.
        const about = typeof row.interaction === "string" ? row.interaction : toldOf(String(row.idem))?.interaction;
        if (about !== undefined && asideOf.has(about)) {
          aside.add(Number(row.id));
          continue;
        }
        // A closed question leaves the ordered queue at once, whatever back-off it is in, so it
        // never holds up the messages behind it. If no attempt to send it was ever begun, nobody
        // has seen it and it is simply not sent. If one was begun, it may have reached people
        // although we never heard so: it is set aside to be found and shown as closed (below).
        if (row.ask && row.closed) {
          this.#s.sql.exec("UPDATE outbox SET status = ?, text = CASE WHEN private = 1 AND started = 0 THEN '' ELSE text END, error = NULL WHERE id = ? AND status = 'pending'", row.started ? "reconciling" : "withdrawn", row.id);
          continue;
        }
        // The system's words of a watched repository: looked at afresh and written just before each attempt, and never
        // holding up anything else here, whether they wait to be tried again or cannot be found out just now.
        if (isWatchWords(row.idem) || /^workflow(?:-(?:preview|guidance|grant))?:/.test(row.idem)) {
          if (row.next_at > Date.now()) {
            aside.add(Number(row.id));
            continue;
          }
          // (As any other words: one whose attempt may have arrived, past the time the channel drops a repeat, is not sent
          // again. Judged there, by the clock as it is let go: see Watch.gate.)
          const how = await this.#b.watchGate(row, dedupeWindow(JSON.parse(row.target) as Target));
          if (how === "void") this.#s.sql.exec("UPDATE outbox SET status = ?, text = '', error = NULL WHERE id = ? AND status = 'pending'", row.uncertain ? "unverified" : "void", row.id);
          else if (how !== "send") {
            this.#s.sql.exec("UPDATE outbox SET next_at = ? WHERE id = ? AND status = 'pending'", how.hold ?? Date.now() + HELD_LONG_MS, row.id);
            aside.add(Number(row.id));
          } else {
            const written = this.#s.rows<Row>("SELECT * FROM outbox WHERE id = ? AND status = 'pending'", row.id)[0];
            if (written && !(await this.#attempt(written, "pending"))) aside.add(Number(row.id));
          }
          continue;
        }
        if (row.next_at > Date.now()) {
          // Still backing off. A way in that nobody waits on any more is not waited for, though:
          // it is set aside now, so what follows is not held behind it. One that someone still
          // waits on keeps its time, and steps aside meanwhile: it is put before one person, and
          // what else is said here is not theirs alone to wait for.
          if (!row.interaction) return;
          if ((await this.#b.requests.gate(row)) !== "void") {
            aside.add(Number(row.id));
            asideOf.add(String(row.interaction));
            continue;
          }
          this.#s.sql.exec("UPDATE outbox SET status = ?, text = '', error = NULL WHERE id = ? AND status = 'pending'", row.uncertain ? "unverified" : "void", row.id);
          continue;
        }
        // A message tied to a request, or one that shows something to act on, goes out only
        // while that still stands; this is looked at before every attempt, not only the first.
        const gate = await this.#b.requests.gate(row);
        // Its condition's owner could not be asked. Put off a bounded number of times, then
        // given up as one that may not go out: later messages are not held behind it for good.
        // Counted by themselves: they are not attempts to deliver, and a message whose owner
        // could be asked again has all of its delivery attempts left.
        const unasked = gate === "unasked" && row.unasked + 1 > MAX_UNASKED;
        if (gate === "unasked" && !unasked) {
          this.#s.sql.exec("UPDATE outbox SET unasked = unasked + 1, next_at = ? WHERE id = ? AND status = 'pending'", Date.now() + HELD_LONG_MS, row.id);
          return;
        }
        if (gate !== "unasked" && row.unasked) this.#s.sql.exec("UPDATE outbox SET unasked = 0 WHERE id = ?", row.id);
        if (gate === "hold" || gate === "wait") {
          this.#s.sql.exec("UPDATE outbox SET next_at = ? WHERE id = ? AND status = 'pending'", Date.now() + (gate === "hold" ? HELD_MS : HELD_LONG_MS), row.id);
          return;
        }
        // An earlier attempt whose outcome was never heard, in a system that would no longer
        // drop a repeat: it may have arrived, and a second copy could not be told from the first.
        // A reminder's notice that shows details: who may see it, and whether it still stands, looked at again before
        // every attempt (it may wait, or be tried again). Otherwise only the fixed line without details, answering nothing.
        if (/^pr_review_(receipt|resumed):/.test(String(row.idem))) {
          const task = String(row.idem).slice(String(row.idem).indexOf(":") + 1);
          const text = (await this.#b.reviewReceipt(task).catch(() => null)) ?? "已处理";
          this.#s.sql.exec("UPDATE outbox SET text = ? WHERE id = ? AND status = 'pending'", text, row.id);
          row.text = text;
        }
        const timerStatus = String(row.idem).startsWith("timer-read-paused:");
        if (timerStatus || String(row.idem).startsWith("reminder_confirm:")) {
          const how = await this.#b.confirmGate(String(row.idem)).catch(() => timerStatus ? "void" as const : "plain" as const);
          if (how === "void") {
            // (An attempt begun and never heard of keeps that, whatever ended it: whether it arrived is not known. Decided
            // once, for the outbox's own record and the notice's alike.)
            const ended = row.started && row.uncertain ? "unverified" : "void";
            this.#s.sql.exec("UPDATE outbox SET status = ?, text = '', error = NULL WHERE id = ? AND status = 'pending'", ended, row.id);
            if (ended === "unverified") this.#s.log("message_unverified", { outbox_id: row.id });
            this.#b.noticeEnded(String(row.idem), ended);
            continue;
          }
          if (how === "plain") {
            // (Kept as such before anything is sent, whichever way this was decided: what goes now confirms nothing.)
            this.#b.noticeRedacted(String(row.idem));
          }
          const text = how === "plain" ? this.notice("reminderNeedsSetter", String(row.session_id)) : how.text;
          this.#s.sql.exec("UPDATE outbox SET text = ? WHERE id = ? AND status = 'pending'", text, row.id);
          row.text = text;
        }
        const window = row.ask ? undefined : dedupeWindow(JSON.parse(row.target) as Target);
        const stale = Boolean(row.uncertain) && window !== undefined && row.first_attempt_at != null && Date.now() - row.first_attempt_at >= window;
        if (gate === "void" || unasked || stale) {
          // Not sent (again). What it said is removed. If an attempt may have reached the person,
          // the record says so: it is not shown as never sent.
          const how = row.uncertain ? "unverified" : "void";
          this.#s.sql.exec("UPDATE outbox SET status = ?, text = '', review = NULL, error = NULL WHERE id = ? AND status = 'pending'", how, row.id);
          // Something written for the person that will now certainly not reach them, and not
          // because they called it off: they are told so, in fixed words, rather than left waiting.
          const calledOff = row.continuation ? this.#s.rows<{ status: string }>("SELECT status FROM continuations WHERE id = ?", row.continuation)[0]?.status === "cancelled" : false;
          const session = this.#s.rows<{ session_id: string }>("SELECT session_id FROM runs WHERE id = ?", row.run_id ?? "")[0]?.session_id;
          if (how === "void" && !calledOff && !row.interaction && session && (row.guard || row.continuation)) this.notify(`withheld:${row.run_id ?? row.idem}`, session, null, this.notice(unasked ? "unchecked" : "notSent", session), undefined, { target: row.target });
          if (row.continuation) this.#b.requests.endRequest(row.continuation, how, how === "void" ? "it no longer stood when its answer was to be sent" : "its answer may have been delivered; that could not be verified");
          if (how === "unverified") this.#s.log("message_unverified", { outbox_id: row.id });
          if (String(row.idem).startsWith("reminder_confirm:")) this.#b.noticeEnded(String(row.idem), how);
          // A way in whose one attempt was begun and never heard of (the process stopped in between, say): where it was to be shown is told so.
          if (stale && gate !== "void" && row.interaction) this.#b.requests.shown(row, "unknown");
          continue;
        }
        if (await this.#attempt(row, "pending")) continue;
        // Not delivered. One that is still to be tried holds the queue; one that has left it
        // (nothing to send, or given up) does not keep the messages behind it waiting.
        if (this.#s.rows<{ status: string }>("SELECT status FROM outbox WHERE id = ?", row.id)[0]?.status === "pending") {
          // (A way in put off just now steps aside, as one already backing off does.)
          if (!row.interaction) return;
          aside.add(Number(row.id));
          asideOf.add(String(row.interaction));
        }
      }
    } finally {
      // However a message ended (sent, void, given up, unverified), what tied it to something
      // read is of no further use and does not stay on its row.
      // (But for a question's: that is asked about once more should the question be sent again to find where it is, or shown as closed.)
      this.#s.sql.exec("UPDATE outbox SET source = NULL, guard = CASE WHEN ask IS NOT NULL THEN guard ELSE NULL END, reads = NULL WHERE status NOT IN ('pending', 'draft') AND (source IS NOT NULL OR (guard IS NOT NULL AND ask IS NULL) OR reads IS NOT NULL)");
      // However a question's card left the queue, what is owed of it is made out from what is kept (and again by settle,
      // should the Brain stop before this).
      this.#b.questionsEnded();
      await this.#reconcileClosed();
    }
  }

  /**
   * Closed questions whose delivery was begun but never confirmed. Each is sent again under its own
   * id, which the connector does not duplicate, to learn where it is, and is then shown as closed.
   * Outside the ordered queue: these hold nothing up, and one failing does not stop the others.
   */
  async #reconcileClosed(): Promise<void> {
    for (const row of this.#s.rows<Row>("SELECT * FROM outbox WHERE status = 'reconciling' AND next_at <= ? ORDER BY id LIMIT 20", Date.now())) {
      // One that says something of work whose words are said only under a condition is sent again (whole, as it was
      // written) only while that holds: over, it is left where it is, wherever that is; not known, another time.
      const gate = row.guard ? await this.#b.requests.gate({ ...row, continuation: null, interaction: null } as Row) : "send";
      if (gate === "void") this.#s.sql.exec("UPDATE outbox SET status = 'unverified', text = '', ask = NULL, error = NULL WHERE id = ? AND status = 'reconciling'", row.id);
      // (Where it could not be asked just now: asked again a minute on, not at once, and not ahead of the others.)
      if (gate !== "send" && gate !== "void") this.#s.sql.exec("UPDATE outbox SET next_at = ? WHERE id = ? AND status = 'reconciling'", Date.now() + 60_000, row.id);
      if (gate !== "send") continue;
      await this.#attempt(row, "reconciling");
    }
  }

  /** One attempt to deliver a row. Returns whether it was delivered. */
  async #attempt(row: Row, status: "pending" | "reconciling"): Promise<boolean> {
    const target = JSON.parse(row.target) as Target;
    if (target.connector === "feishu" && String(row.idem).startsWith("pr_review_batch:")) {
      const existing = this.#reviewDeliveries.get(row.id);
      if (existing) return existing;
      const attempt = this.#sendReviewResult(row, target).finally(() => this.#reviewDeliveries.delete(row.id));
      this.#reviewDeliveries.set(row.id, attempt);
      return attempt;
    }
    const operation=/^(gh-op:[a-f0-9]{64})(?::|$)/.exec(row.idem);
    if(operation && this.#b.githubOperationVisible && !await this.#b.githubOperationVisible(operation[1])){
      if(String(row.idem).endsWith(":result")){
        this.#s.sql.exec("UPDATE outbox SET text=? WHERE id=?","GitHub 操作已处理，当前对话无法核对详情。",row.id);
        row={...row,text:"GitHub 操作已处理，当前对话无法核对详情。"};
      }else{
        this.#s.sql.exec("UPDATE outbox SET status='void',text='',ask=NULL WHERE id=? AND status=?",row.id,status);
        return true;
      }
    }
    if (target.connector !== "github") return this.#deliver(row, status, target);
    // Concurrent flushes share the lookup, send and receipt for this row. After eviction the marker settles the outcome.
    const existing = this.#githubDeliveries.get(row.id);
    if (existing) return existing;
    const attempt = this.#deliver(row, status, target).finally(() => this.#githubDeliveries.delete(row.id));
    this.#githubDeliveries.set(row.id, attempt);
    return attempt;
  }

  async #sendReviewResult(row: Row, target: Target): Promise<boolean> {
    // Persist only the fingerprint of the actual wire text. A retry must still have authority
    // for the identical payload if Feishu may have received the previous attempt.
    const text = await this.#b.reviewReceipt(row.idem).catch(() => "已处理");
    const key = "pr_review_wire:" + String(row.run_id);
    const digest = text === null ? null : await hex(text);
    const prior = this.#s.meta(key);
    const gate = await this.#b.requests.gate(row);
    if (gate !== "send" && gate !== "void") {
      this.#s.sql.exec("UPDATE outbox SET next_at=? WHERE id=? AND status='pending'", Date.now() + HELD_LONG_MS, row.id);
      return false;
    }
    if (gate === "void" || text === null || (row.uncertain && (prior ? digest !== prior : text !== row.text))) {
      this.#s.sql.exec("UPDATE outbox SET status=?,text='',error=NULL WHERE id=? AND status='pending'", row.uncertain ? "unverified" : "void", row.id);
      return true;
    }
    // A delivered, fixed repository clarification is matched when its requester answers it.
    const items = reviewItems(this.#s, row.run_id);
    const question = items.length > 0 && items.every(i => !i.task) && items.some(i => i.question && i.reason === text);
    if (!this.#s.sql.exec("UPDATE outbox SET private=?,text=? WHERE id=? AND status='pending' AND next_at=? AND attempts=?", question ? row.private : 1, question ? text : "", row.id, row.next_at, row.attempts).rowsWritten) return true;
    this.#s.setMeta(key, digest!);
    return this.#deliver({ ...row, text }, "pending", target);
  }

  async #deliver(row: Row, status: "pending" | "reconciling", target: Target): Promise<boolean> {
    // Recorded before anything is sent: if this instance dies between the send and the receipt,
    // the row still says that an attempt was begun.
    // Likewise that its outcome is not known: it stays so unless the channel says, of this very
    // attempt, that nothing was posted. An instance that dies after the channel took the message
    // leaves a row that says "may have arrived", not one that looks untouched.
    // Its encoding is fixed now, before anything is sent: the current one for a first attempt, the
    // earlier one for a row whose sending began before there was a choice.
    const wire = typeof row.wire === "number" ? row.wire : row.started ? 0 : WIRE;
    let githubClaimed = false;
    const markStarted = () => this.#s.rows(
      `UPDATE outbox SET started=1, uncertain=1, first_attempt_at=COALESCE(first_attempt_at, ?), wire=?
        WHERE id=? AND status=? AND closed IS ? AND target=? AND text=? AND attempts=? AND next_at=?
          AND guard IS ? AND continuation IS ? AND interaction IS ? AND ask IS ? AND review IS ? RETURNING id`,
      Date.now(), wire, row.id, status, row.closed, row.target, row.text, row.attempts, row.next_at,
      row.guard, row.continuation, row.interaction, row.ask, row.review,
    ).length > 0;
    let review: CodeReview | undefined;
    const claimGithubDelivery = async () => {
      if (review?.commit != null && !isCommitId(review.commit)) throw new DeliveryVoid("the stored review commit is invalid");
      const gate = status === "reconciling"
        ? (row.guard ? await this.#b.requests.gate({ ...row, continuation: null, interaction: null } as Row) : "send")
        : await this.#b.requests.gate(row);
      if (gate === "void") throw new DeliveryVoid("the GitHub outbox request no longer stands");
      if (gate !== "send") throw new DeliveryDeferred("the GitHub outbox request is held", Date.now() + (gate === "hold" ? HELD_MS : HELD_LONG_MS), true);
      const { subject, holder, revision } = target.address;
      if (subject && standingOfMark(this.#s, { subject, holder, revision: Number(revision) }) !== "stands") throw new DeliveryVoid("the request was edited or deleted");
      if (status === "reconciling" && row.closed) throw new DeliveryVoid("the GitHub question has closed");
      if (!markStarted()) throw new GithubDeliveryChanged();
      githubClaimed = true;
    };
    if (this.#s.stops.fenced("run",row.run_id) || this.#s.stops.fenced("outbox",row.idem) || this.#s.stops.fenced("request",row.continuation)) return false;
    if (target.connector !== "github") this.#s.sql.exec("UPDATE outbox SET started = 1, uncertain = 1, first_attempt_at = COALESCE(first_attempt_at, ?), wire = ? WHERE id = ?", Date.now(), wire, row.id);
    try {
      // The time it was written goes along, so a retry looks for an earlier attempt in the same place every time.
      if (target.connector === "github" && target.address.subject && standingOfMark(this.#s, { subject: target.address.subject, holder: target.address.holder, revision: Number(target.address.revision) }) !== "stands") throw new DeliveryVoid("the request was edited or deleted");
      review = row.review ? JSON.parse(row.review) as CodeReview : undefined;
      this.#s.turns?.delivery(row,"started",Date.now());
      const receipt = await this.#b.deliver(target, { ...(target.connector === "github" ? { claimGithubDelivery } : {}), id: row.id, idem: row.idem, text: row.text, authored: row.authored === 1, ...this.#reminds(String(row.idem)), encoding: wire, created_at: row.created_at, ...(row.ask ? { ask: JSON.parse(row.ask) as ApprovalQuestion } : {}), ...(review ? { review } : {}), ...(row.interaction ? { interaction: row.interaction as string } : {}) });
      // If an earlier attempt had in fact been posted, that is when people could first answer it.
      const sentAt = receipt?.posted_at ?? Date.now();
      this.#s.transaction(() => {
        const sent = this.#s.rows<{ private: number; guard: string | null; reads: string | null; closed:string|null }>("UPDATE outbox SET status = 'sent', sent_at = ?, error = NULL, receipt = ? WHERE id = ? AND (status = ? OR (status = 'unverified' AND started=1 AND error='turn_stopped_after_claim')) RETURNING private, guard, reads, closed", sentAt, receipt ? JSON.stringify(receipt) : null, row.id, status)[0];
        // (The system's words of a watched repository: what they told is kept with the very step that keeps them sent.)
        if (sent && this.#s.turns) {
          if (row.ask && !sent.closed) {
            const turn = this.#s.turns.from("outbox",row.idem);
            this.#s.turns.decide(turn,"waiting_confirmation","question_shown",this.#s.turns.taskWaitEntry(turn,row.idem));
          }
          this.#s.turns.delivery(row,"accepted",sentAt);
        }
        if (sent && String(row.idem).startsWith("public-auth:") && receipt?.subject) this.#b.requests.publicCardSent(String(row.idem).slice(12),receipt.subject);
        if (sent && isWatchWords(row.idem)) this.#b.watchSent(row, receipt ?? undefined);
        // (A notice waiting to be answered: answerable from now, by the message as it was delivered.)
        if (sent && (String(row.idem).startsWith("reminder_confirm:") || String(row.idem).startsWith("workflow:") || String(row.idem).startsWith("workflow-grant:"))) this.#b.noticeSent(String(row.idem), receipt?.subject, sentAt);
        // Archive the actual delivery and its audience together, before the outbox can be cleared.
        if (sent && this.#isConversationMessage(row)) {
          const known = row.id > Number(this.#s.meta("legacy_delivery_through") ?? 0);
          const restricted = sent.private === 1 || Boolean(sent.guard) || (sent.reads != null && sent.reads !== "[]");
          this.#s.sql.exec(
            "INSERT OR IGNORE INTO said (outbox_id, run_id, session_id, text, sent_at, receipt_subject, reads, person, restricted, target, in_reply_to) SELECT ?, ?, session_id, ?, ?, ?, ?, ?, ?, ?, ? FROM runs WHERE id = ?",
            row.id,
            row.run_id,
            row.text,
            sentAt,
            receipt?.subject ?? null,
            sent.reads ?? "[]",
            // Whom it was written for: the person whose request it answers, or the one the run acted for.
            this.#answeredFor(row) ?? this.#b.actedFor(row.run_id) ?? null,
            known ? Number(restricted) : null,
            row.target,
            receipt?.in_reply_to ?? under(JSON.parse(row.target) as Target) ?? null,
            row.run_id,
          );
          // A proposal this message carries (design §2 R3): bound to the message as delivered, and to whom it answered.
          this.#s.sql.exec("UPDATE proposals SET said_subject = ?, person = ? WHERE outbox_id = ? AND said_subject IS NULL", receipt?.subject ?? null, this.#answeredFor(row) ?? this.#b.actedFor(row.run_id) ?? null, row.id);
        }
      });
      this.scrub("id = ?", row.id);
      if (row.continuation) {
        // From the request being taken up (its condition holding) to its answer being handed over.
        const taken = this.#s.rows<{ claimed_at: number | null }>("SELECT claimed_at FROM continuations WHERE id = ?", row.continuation)[0]?.claimed_at;
        if (taken) this.#s.log("request_answered", { claim_to_receipt_ms: Date.now() - taken });
        this.#b.requests.endRequest(row.continuation, "done", "answered");
      }
      // A way in that reached the person: where it was put somewhere else than the request was made, that place is told.
      if (row.interaction) this.#b.requests.shown(row, "reached");
      // It may have been closed while it was on its way.
      if (row.ask) this.#b.showClosed(row.idem);
      return true;
    } catch (err) {
      if (err instanceof GithubDeliveryChanged) return false;
      // The connector found nothing left to send: nothing was posted, and it is not tried again.
      // That settles this attempt, not an earlier one whose outcome was never heard.
      if (err instanceof DeliveryVoid) {
        const how = row.uncertain ? "unverified" : "void";
        this.#s.sql.exec("UPDATE outbox SET status = ?, text = '', error = NULL, uncertain = ? WHERE id = ? AND status = ?", how, row.uncertain ? 1 : 0, row.id, status);
        if (how === "unverified") this.#s.turns?.delivery(row,"unconfirmed",Date.now());
        if (row.continuation) this.#b.requests.endRequest(row.continuation, how, how === "void" ? "there was nothing left to send" : "its answer may have been delivered; that could not be verified");
        return false;
      }
      // Whether this attempt can have reached anyone. Only the outside system saying no, or
      // saying not yet, settles that it did not.
      const uncertain = Boolean(row.uncertain) || ((target.connector !== "github" || githubClaimed) && !(err instanceof DeliveryRejected || err instanceof DeliveryDeferred));
      // (A sending only put off, for something about it to be found out, is not a try that failed: not counted.)
      const attempts = err instanceof DeliveryDeferred && err.uncounted ? row.attempts : row.attempts + 1;
      // The outside system may have said not to try again before a certain time. That time is
      // kept exactly: the message is not sent sooner. One too far off to wait for, in a queue
      // that delivers in order, ends here as undeliverable instead, and is not sent again.
      const notBefore = err instanceof DeliveryDeferred && Number.isFinite(err.notBefore) ? err.notBefore : 0;
      const tooFar = notBefore > Date.now() + MAX_DEFERRAL_MS;
      // A way in is not kept at the head of the queue, where it would hold back everything else
      // said in the conversation while its own time runs out: refused, it is given up at once;
      // unanswered, after a few quick tries.
      // Where the outside system never drops a repeat, an attempt that may have arrived is the last.
      const window = row.ask ? undefined : dedupeWindow(JSON.parse(row.target) as Target);
      // (Where the place is gone, trying again cannot help: given up at once.)
      const gone = err instanceof DeliveryGone && !uncertain;
      const dead = gone || tooFar || attempts > OUTBOX_RETRY_DELAYS_MS.length || (uncertain && window === 0) || ((Boolean(row.interaction) || String(row.idem).startsWith("public-auth:")) && (err instanceof DeliveryRejected || attempts >= MAX_INVITE_ATTEMPTS));
      const nextAt = Math.max(Date.now() + (OUTBOX_RETRY_DELAYS_MS[attempts - 1] ?? 0), notBefore);
      // An error can quote what was being sent. For a message from a run that read outside text, only the fact is kept.
      const isPrivate = this.#s.rows<{ private: number }>("SELECT private FROM outbox WHERE id = ?", row.id)[0]?.private === 1;
      const why = isPrivate ? DELIVERY_WITHHELD : `${tooFar ? "asked to wait longer than a message is held for; " : ""}${String(err)}`.slice(0, 500);
      // Given up on: where the system has a horizon for repeats and an attempt may have arrived,
      // that is what is recorded, not that it failed. Approval questions keep their own reckoning.
      const gaveUp = uncertain && window !== undefined ? "unverified" : "dead";
      const publicInvitation = dead && row.interaction && this.#b.publicAuthorizationEnabled();
      this.#s.transaction(() => {
        const privateRefusal = publicInvitation && !uncertain && target.connector === "feishu" && err instanceof DeliveryRejected && !gone;
        this.#s.sql.exec("UPDATE outbox SET status = ?, attempts = ?, next_at = ?, error = ?, uncertain = ?, public_refusal = ? WHERE id = ? AND status = ?", dead ? gaveUp : status, attempts, nextAt, why, uncertain ? 1 : 0, privateRefusal ? (err.reason === "unavailable" ? "outside" : "refused") : null, row.id, status);
        // Keep the fallback decision with its delivery evidence across a restart.
        if (publicInvitation) this.#b.requests.shown(row, gaveUp === "dead" ? "failed" : "unknown");
        // (The system's words of a watched repository given up on: what they were to tell is settled in this same step.)
        if (dead && String(row.idem).startsWith("public-auth:")) this.#b.requests.publicCardFailed(String(row.idem).slice(12), !uncertain && err instanceof DeliveryRejected, err instanceof DeliveryRejected && err.reason === "unavailable");
        if (dead && isWatchWords(row.idem)) this.#b.watchFailed(row, gone ? "gone" : gaveUp);
        // (A reminder's notice given up on: never delivered, to be asked again.)
        if (dead && String(row.idem).startsWith("reminder_confirm:")) this.#b.noticeEnded(String(row.idem), gaveUp === "unverified" ? "unverified" : "dead");
      });
      if (dead) this.#s.log("message_undeliverable", { outbox_id: row.id, error: isPrivate ? DELIVERY_WITHHELD : String(err).slice(0, 300) });
      if (dead && row.continuation) this.#b.requests.endRequest(row.continuation, gaveUp === "dead" ? "failed" : "unverified", "its answer could not be delivered");
      // A way in given up on: where it was put somewhere else than the request was made, that place is told it did not get there.
      if (dead) this.#s.turns?.delivery(row,!uncertain && err instanceof DeliveryRejected ? "refused" : "unconfirmed",Date.now());
      if (dead && row.interaction && !publicInvitation) this.#b.requests.shown(row, gaveUp === "dead" ? "failed" : "unknown");
      if (gone) {
        // (Kept, with nothing of the answer: whoever may ask how the thing stands is told that an answer to it was lost.)
        if (row.run_id) this.#s.sql.exec("INSERT OR IGNORE INTO answers_lost (run_id, at) VALUES (?, ?)", row.run_id, Date.now());
        this.#undelivered(row, isPrivate);
      }
      this.scrub("id = ?", row.id);
      return false;
    }
  }

  /**
   * An answer was written, and it is certain that it reached nobody because the message it was a reply to is gone.
   * Its words are sent nowhere else: wherever else they went, others might see them than were to. One thing is said,
   * in fixed words that say nothing of what was asked or answered, to the chat itself, and only where all of this
   * holds: it was an ordinary answer in a chat's own conversation, as a reply to a message that was received
   * there as an ordinary message of the chat's (so that something was asked was plain to the whole chat already); it rested on nothing read under a condition, was
   * nobody's alone, no question and no way in, and the answer of no request that waited; and the chat is the
   * very one this scope is, as its connector shows. Once for the run it was of, however many of its messages are
   * lost so. Everything else is only noted (see the row's error, and the log).
   */
  #undelivered(row: Row, restricted: boolean): void {
    try {
      const scope = this.#s.scope();
      const target = JSON.parse(String(row.target)) as Target;
      const session = this.#s.rows<{ session_id: string; session_key: string }>("SELECT r.session_id, s.session_key FROM runs r JOIN sessions s ON s.id = r.session_id WHERE r.id = ?", row.run_id ?? "")[0];
      if (!session || scope.kind !== "chat" || restricted || row.review || row.guard || row.continuation || row.interaction || row.ask || !String(row.idem).startsWith("msg:")) return;
      if (placeKind(scope, target) !== `${target.connector}:reply`) return;
      // And the message it replied to is one that was received here as an ordinary message of the chat's own
      // conversation: that something was asked there was the whole chat's to see. (Not taken from the address alone.)
      const asked = under(target);
      const prefix = `${target.connector}:message:`;
      if (!asked?.startsWith(prefix)) return;
      const request = this.#s.rows<{ data: string | null }>("SELECT data FROM inbox WHERE source = ? AND source_id = ? AND session_key = ? AND kind = 'message' AND status IN ('done', 'claimed')", target.connector, asked.slice(prefix.length), session.session_key)[0];
      const data = request ? (JSON.parse(request.data ?? "{}") as Record<string, unknown>) : undefined;
      if (!data || data.group !== true || ["routed_from", "card", "question", "reply_only", "about_question"].some((key) => data[key] !== undefined)) return;
      const chat = settled(scope, session.session_key, target);
      if (!chat || placeKind(scope, chat) !== `${chat.connector}:chat`) return;
      this.enqueue(`undelivered:${row.run_id}`, session.session_id, null, this.notice("undelivered", session.session_id), undefined, undefined, { target: JSON.stringify(chat) });
    } catch {
      // (Nowhere to say it, or it cannot be told where: then it is not said.)
    }
  }

  /**
   * Empties messages written in a run that read outside text, once they will not be sent again:
   * delivered, or given up. Their words, any structured form of them, and any error text are
   * removed; what is needed to know they were sent, and where, stays. While a message is still to
   * be delivered or reconciled it is kept, since it cannot be sent otherwise.
   */
  /** A delivered, agent-authored answer in a conversation that keeps them. */
  #isConversationMessage(row: Row): boolean {
    // Written by the model, under one of the keys its own messages go by; never the system's fixed words.
    const own = row.authored === 1 && typeof row.idem === "string" && (row.idem.startsWith("msg:") || row.idem.startsWith("answer:"));
    return own && !row.ask && !row.review && typeof row.run_id === "string" && (this.#s.scope().kind === "chat" || isPrivateSession(this.#b.requests.sessionKeyOf(row.target, row.run_id)) || this.#b.actedFor(row.run_id) !== undefined || this.#answeredFor(row) !== undefined);
  }

  /** The person whose kept request this is the answer of, if it is one: by the time it goes out the run that wrote it is no longer carrying the request on. */
  #answeredFor(row: Row): string | undefined {
    if (typeof row.continuation !== "string") return undefined;
    return this.#s.rows<{ person: string }>("SELECT person FROM continuations WHERE id = ? AND run_id = ? AND person IS NOT NULL", row.continuation, row.run_id)[0]?.person;
  }

  scrub(which: "id = ?" | "run_id = ?", value: number | string): void {
    this.#s.sql.exec(
      `UPDATE outbox SET text = '', review = NULL, error = CASE WHEN error IS NULL THEN NULL ELSE ? END WHERE ${which} AND private = 1 AND status IN ('sent', 'dead', 'unverified') AND (text != '' OR review IS NOT NULL OR (error IS NOT NULL AND error != ?))`,
      DELIVERY_WITHHELD,
      value,
      DELIVERY_WITHHELD,
    );
  }
}
