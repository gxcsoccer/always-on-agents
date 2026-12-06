import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { matchConsoleRoute, workspacePageAgent } from "../../../src/web/console-routes";
import { MissingPage } from "../src/MissingPage";

it("returns members to their own workspace and other visitors to a neutral entry", () => {
  const agent = workspacePageAgent("/a/acme/removed");
  expect(matchConsoleRoute("/a/acme/removed")).toBeUndefined();
  expect(agent).toBe("acme");
  expect(workspacePageAgent("/a/acme/missing.js")).toBeUndefined();
  expect(renderToStaticMarkup(<MissingPage workspace={agent} />)).toContain('href="/a/acme"');
  const anonymous = renderToStaticMarkup(<MissingPage />);
  expect(anonymous).toContain('href="/"');
  expect(anonymous).not.toContain("acme");
});
