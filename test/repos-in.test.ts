/**
 * Which repositories a text names whole (RFC #236): by address, or as owner/name standing by itself, and not what is
 * plainly something else.
 */
import { describe, expect, it } from "vitest";
import { reposIn } from "../src/connectors/repos-in";

describe("the repositories a text names", () => {
  const named: [string, string[]][] = [
    ["看下 acme/core 的 PR", ["acme/core"]],
    ["https://github.com/Acme/Core/pull/3 怎么样", ["acme/core"]],
    ["vercel/next.js 升级了", ["vercel/next.js"]],
    ["仓库是 octo-org/my_repo.", ["octo-org/my_repo"]],
    ["two: a/b and c-d/e.f", ["a/b", "c-d/e.f"]],
  ];
  const none = ["CI/CD 挂了", "PR/issue 都看看", "12/2 的会", "改了 src/index.ts", "看 docs/README.md", "a -/b", "TODO/FIXME"];
  it.each(named)("names %s", (text, repos) => expect(reposIn(text)).toEqual(repos));
  it.each(none)("names nothing in %s", (text) => expect(reposIn(text)).toEqual([]));
  // (Words that could be a repository's name are still taken as one standing by itself ("and/or"): only a candidate,
  // which the judgement made apart does not take as meant unless the person plainly means it.)
});
