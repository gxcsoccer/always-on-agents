/**
 * What is said in a chat, in fixed words, when its link to a repository was made or taken away by
 * someone confirming, in a browser or by a press on the card: which repository, what that gives, on whose word, and how it is
 * undone. It says what happened, and what holds while that stands: it may reach the chat after
 * the link has changed again, and must not then say of now what is no longer so. Nothing in it is
 * anyone's free text: the repository's name and the account's are of
 * shapes checked before they are kept.
 */
export function linkNotice(outcome: string, repo: string, login: string): string | undefined {
  if (outcome === "linked") {
    return `这个群绑定了 GitHub 仓库 ${repo}（由仓库管理员 @${login} 确认）。绑定有效期间，群里的成员（包括以后加入的）都可以让我读取这个仓库并在上面发起工作；改动只有经对这个仓库有写权限的人逐次批准才会推送。要解除，在群里跟我说“解除这个群和 ${repo} 的绑定”。`;
  }
  if (outcome === "unlinked") return `这个群与 GitHub 仓库 ${repo} 的绑定被解除了（由仓库管理员 @${login} 确认）。没有新的绑定时，我不能在这个群里使用这个仓库。`;
  return undefined;
}
