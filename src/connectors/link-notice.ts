/**
 * What is said in a chat, in fixed words, when its link to a repository was made or taken away by
 * someone confirming in a browser: which repository, what that gives, on whose word, and how it is
 * undone. Nothing in it is anyone's free text: the repository's name and the account's are of
 * shapes checked before they are kept.
 */
export function linkNotice(outcome: string, repo: string, login: string): string | undefined {
  if (outcome === "linked") {
    return `这个群已绑定 GitHub 仓库 ${repo}（由仓库管理员 @${login} 在 GitHub 上确认）。群里现在和以后的成员都可以让我读取这个仓库并在上面发起工作；改动只有经对这个仓库有写权限的人逐次批准才会推送。要解除，在群里跟我说“解除这个群和 ${repo} 的绑定”。`;
  }
  if (outcome === "unlinked") return `这个群与 GitHub 仓库 ${repo} 的绑定已解除（由仓库管理员 @${login} 确认）。我不再能在这个群里使用这个仓库。`;
  return undefined;
}
