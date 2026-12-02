/**
 * Every repository a text names whole: by its address on GitHub (the first two parts of the path), or as owner/name
 * standing by itself, never part of some other address or path. In lower case.
 *
 * Standing by itself, only what can be a repository's name on GitHub and is not plainly something else (RFC #236):
 * the owner as GitHub allows one (letters, digits and single hyphens, not starting with one), and not
 *  - two numbers ("12/2", a date or a fraction);
 *  - a short abbreviation in capitals before the slash ("CI/CD", "PR/issue");
 *  - a file by its extension ("src/index.ts", "docs/README.md");
 *  - a team named with @ ("@acme/platform"): a team, not a repository.
 */
const FILE = /\.(ts|tsx|mts|cts|jsx|mjs|cjs|py|go|rs|java|kt|rb|php|c|h|cc|cpp|hpp|cs|swift|md|mdx|txt|json|jsonc|yml|yaml|toml|ini|cfg|conf|lock|html|htm|css|scss|sh|sql|xml|csv|png|jpg|jpeg|gif|svg|pdf|zip|log)$/i;

function standsAlone(owner: string, name: string): boolean {
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/.test(owner)) return false;
  if (/^\d+$/.test(owner) && /^\d+$/.test(name)) return false;
  if (/^[A-Z]{1,4}$/.test(owner)) return false;
  return !FILE.test(name) && !/^\.+$/.test(name);
}

export function reposIn(text: string): string[] {
  const addresses = [...text.matchAll(/https?:\/\/(?:www\.)?github\.com\/([\w.-]+\/[\w.-]+)/gi)].map((found) => found[1]);
  const bare = [...text.replace(/https?:\/\/\S+/gi, " ").matchAll(/(?<![\w.\/@-])([\w.-]+)\/([\w.-]+)(?![\w\/-])/g)].filter((found) => standsAlone(found[1], found[2].replace(/[.]+$/, ""))).map((found) => `${found[1]}/${found[2]}`);
  return [...addresses, ...bare].map((found) => found.replace(/(\.git|[.\/])+$/i, "").toLowerCase());
}
