/** Searching GitHub's issues and pull requests of one repository only: shared by the sandbox's way out and github_read. */

/**
 * A search held to one repository: wherever the query says to look, it is that repository. What it names (repo:,
 * org:, user:) is taken out and that one put in, over the whole of what is left (in brackets where that has "or",
 * "not" or brackets of its own). What is in quotes is the text being looked for, kept as it is. Undefined where what
 * is left is no longer a query. (Asked with advanced_search, for brackets and "or" to mean what they say.)
 */
export function searchOf(query: string, repo: string): string | undefined {
  const parts = query.split(/("[^"]*")/);
  const asked = parts
    // (Spaces are tidied outside the quotes only: inside, two spaces are part of a name.)
    .map((part, at) => (at % 2 === 1 ? part : part.replace(/-?\b(?:repo|org|user):[^\s()]*/gi, " ").replace(/\s+/g, " ")))
    .join("")
    .trim();
  // Its shape, with each quoted text as one plain word.
  const shape = asked.replace(/"[^"]*"/g, "w");
  // What is left may no longer be a query: an "or" with nothing on one side of it, empty brackets.
  if (/^(?:OR|AND)\b|\b(?:OR|AND|NOT)$|\(\s*(?:OR|AND)\b|\b(?:OR|AND|NOT)\s*\)|\b(?:OR|AND|NOT)\s+(?:OR|AND)\b|\(\s*\)/.test(shape) || !balanced(shape)) return undefined;
  // Already in brackets as a whole (a next page of a search made here): not wrapped again.
  const whole = /\b(?:OR|AND|NOT)\b|[()]/.test(shape) && !enclosed(shape) ? `(${asked})` : asked;
  return `repo:${repo} ${whole}`.trim();
}

function balanced(query: string): boolean {
  let depth = 0;
  for (const each of query) {
    if (each === "(") depth += 1;
    else if (each === ")" && --depth < 0) return false;
  }
  return depth === 0;
}

/** Whether a query is one pair of brackets around everything in it. */
function enclosed(query: string): boolean {
  if (!query.startsWith("(") || !query.endsWith(")")) return false;
  let depth = 0;
  for (let at = 0; at < query.length; at += 1) {
    if (query[at] === "(") depth += 1;
    else if (query[at] === ")" && --depth === 0) return at === query.length - 1;
  }
  return false;
}

