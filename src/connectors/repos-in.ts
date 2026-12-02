/** Every repository a text names whole: by its address on GitHub (the first two parts of the path), or as owner/name standing by itself, never part of some other address or path. In lower case. */
export function reposIn(text: string): string[] {
  const addresses = [...text.matchAll(/https?:\/\/(?:www\.)?github\.com\/([\w.-]+\/[\w.-]+)/gi)].map((found) => found[1]);
  const bare = [...text.replace(/https?:\/\/\S+/gi, " ").matchAll(/(?<![\w.\/-])([\w.-]+\/[\w.-]+)(?![\w\/-])/g)].map((found) => found[1]);
  return [...addresses, ...bare].map((found) => found.replace(/(\.git|[.\/])+$/i, "").toLowerCase());
}
