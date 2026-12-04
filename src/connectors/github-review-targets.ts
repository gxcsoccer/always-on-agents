import { reposIn } from "./repos-in";

/** Shared hand-over fields for adapters that accept a frozen GitHub PR. */
export const githubReviewOptions = {
  review_pr: { type: ["integer", "null"], description: "When a person in Feishu explicitly asks for a review to be posted on a specific PR, give that PR number to freeze its commits and post one GitHub App COMMENT. A Feishu request such as review 下 asks to post a review. Resolve targets from their words, exact reply or the recent PRs they refer to. Hand over once per selected PR. For ambiguous targets ask which ones before starting. Use null for private feedback or other non-publishing work. Use only repository with it. The requester’s own message refs are redundant. Other people’s attachments, follow-up and publishing branches are incompatible. If posting is refused, explain why. Never silently retry with review_pr null." },
  repository: { type: ["string", "null"], description: "An https://github.com/... repository URL for the work, or null." },
} as const;

/** Identifiers alone may come from conversation context. Only the requester's message asks to publish. */
export type PullMention = { repo?: string; number: number };
export type ReviewSelection = { targets: PullMention[]; clarify?: string; needsRepo?: boolean; answered?: number; linkedId?: number };

/** A repository supplied as the answer to a question, with no new operation or PR in it. */
export function repositoryAnswer(words: string): string | undefined {
  const match = /^(?:(?:仓库是|仓库为|就是|repo(?:sitory)?(?: is)?)\s*[:：]?\s*)?(?:https:\/\/github\.com\/)?([\w.-]+\/[\w.-]+)\/?[。.!！]?$/i.exec(words.trim());
  const repo = match?.[1]?.replace(/\.+$/, "").toLowerCase();
  return repo && validReviewRepo(repo) && reposIn(words).includes(repo) ? repo : undefined;
}

/** Authored wording may vary, but a declarative mention of a repository is not a question. */
export function asksForReviewRepository(text: string): boolean {
  const subject = /仓库|库名|完整.{0,4}(?:PR|链接)|\brepo(?:sitory)?\b|\bPR\s+(?:link|URL)\b/i;
  const ask = /哪(?:个|一|家)|[?？]|请(?:问|.{0,6}(?:发|给|提供|说明|指明|告诉|确认))|\b(?:which|what|please (?:send|share|provide|specify)|could you|can you)\b/i;
  return subject.test(text) && ask.test(text);
}

const url = /https?:\/\/[^\s<>"'，。！？、）)\]]+/gi;
const pullUrl = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/([1-9]\d*)\/?(?:[?#][^\s]*)?$/i;
const reference = /(?<![\w./@-])(?:([\w.-]+\/[\w.-]+)#|\bPR\s*#?\s*|#)([1-9]\d*)(?![\w-]|\.\d)|^\s*([1-9]\d*)\s*$/gi;

export function validReviewRepo(repo: string) {
  return /^[a-z\d](?:[a-z\d-]*[a-z\d])?\/[\w.-]+$/i.test(repo) && !/^\.+$/.test(repo.split("/")[1]!);
}

function unique(targets: PullMention[]) {
  return [...new Map(targets.map(t => [(t.repo ?? "") + "#" + t.number, t])).values()];
}

export function pullMentions(text: string): PullMention[] {
  const found: PullMention[] = [];
  const words = text.replace(url, value => {
    const m = pullUrl.exec(value.replace(/[.,!:;]+$/, ""));
    if (m) found.push({ repo: m[1]!.toLowerCase(), number: Number(m[2]) });
    return " ";
  });
  const named = [...new Set([...found.map(t => t.repo!), ...reposIn(words)])];
  for (const m of words.replace(/(\d)\/(?=#\d)/g, "$1 ").matchAll(reference)) {
    const repo = m[1]?.toLowerCase() ?? (named.length === 1 ? named[0] : undefined);
    found.push({ ...(repo ? { repo } : {}), number: Number(m[2] ?? m[3]) });
  }
  return unique(found.filter(t => Number.isSafeInteger(t.number) && (!t.repo || validReviewRepo(t.repo))));
}

/** Only item identifiers from a restricted delivery may reach another tool or a worker. */
export function githubReplyIdentifiers(text: string, pulls: PullMention[]): string {
  const identifiers = new Set(pulls.map(labelPull));
  for (const [value] of text.matchAll(url)) {
    const issue = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/([1-9]\d*)\/?(?:[?#].*)?$/i.exec(value.replace(/[.,!:;]+$/, ""));
    if (issue && validReviewRepo(issue[1]!) && Number.isSafeInteger(Number(issue[2])))
      identifiers.add("https://github.com/" + issue[1]!.toLowerCase() + "/issues/" + issue[2]);
  }
  for (const repo of reposIn(text)) if (validReviewRepo(repo)) identifiers.add(repo);
  return [...identifiers].join(" ");
}

export function withoutPullReferences(text: string) {
  return text.replace(url, " ").replace(reference, " ").trim();
}

export function labelPull(t: PullMention) {
  return (t.repo ?? "") + "#" + t.number;
}

/** Recent human references are newest first. A direct reply narrows the conversation to its exact parent. */
export function selectReviewTargets(words: string, parent: PullMention[] | undefined, recentMessages: PullMention[][], nearest?: number): ReviewSelection {
  const recent = unique(recentMessages.flat());
  const own = pullMentions(words);
  const mentioned = own.length ? own : parent;
  if (mentioned !== undefined) {
    const direct = own.length ? parent ?? [] : [];
    const targets = unique(mentioned.flatMap(t => {
      if (t.repo) return [t];
      const replied = direct.filter(c => c.repo && c.number === t.number);
      const matching = unique(replied.length ? replied : recent.filter(c => c.repo && c.number === t.number));
      return matching.length ? matching : [t];
    }));
    if (mentioned.some(t => !t.repo && targets.filter(c => c.number === t.number).length > 1))
      return { targets, clarify: "同一编号对应多个仓库，请发来要审阅的完整 PR 链接。" };
    return { targets };
  }
  // The model resolves references such as “the two above”. A single message naming several PRs does not order them by recency.
  if (nearest !== undefined) {
    let batch: PullMention[] = [];
    for (const message of recentMessages) {
      batch = unique([...batch, ...message]);
      if (batch.length === nearest) return { targets: batch };
      if (batch.length > nearest) break;
    }
    if (batch.length < nearest) return { targets: batch, clarify: "对话里可核实的 PR 数量不足，请发来要审阅的 PR 链接。" };
  }
  if (recent.length > 1) return { targets: recent, clarify: "你要审阅哪个 PR？" + recent.map(labelPull).join("、") + "，请指明编号或回复对应消息。" };
  return { targets: recent };
}
