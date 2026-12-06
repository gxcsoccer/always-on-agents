import assert from "node:assert/strict";
import test from "node:test";
import { checkSource } from "./check-console-styles.mjs";

function issues(file, source) {
  const entries = [];
  checkSource(file, source, (entry) => entries.push(entry));
  return entries;
}

test("requires tokens for paint, typography, corners and layers", () => {
  const source = `.sample { color: #ddd; background: linear-gradient(red, transparent);
     border-radius: 5px; z-index: 7; font: bold 1rem sans-serif; font-size: 14px; font-weight: 500; }`;
  assert.equal(issues("sample.css", source).length, 7);
  assert.equal(issues("sample.css", ".row { color: var(--aoa-missing); }").length, 1);
  assert.equal(issues("sample.css", ".row { --aoa-radius-row: 3px; }").length, 1);
});

test("permits tokenized shorthands, dynamic geometry and accessible system colors", () => {
  assert.deepEqual(
    issues(
      "sample.css",
      `.sample { border-radius: var(--aoa-radius-tag) var(--aoa-radius-panel);
    color: currentColor; outline-color: Highlight; background: color-mix(in srgb, var(--aoa-ink) 25%, transparent);
    z-index: var(--aoa-z-overlay); font: var(--aoa-type-count); }`,
    ),
    [],
  );
  assert.deepEqual(
    issues(
      "sample.tsx",
      'const mark = <i style={{ width: progress + "%", color: "var(--aoa-secondary)" }} />',
    ),
    [],
  );
});

test("checks both branches of inline styles and paint attributes", () => {
  const source =
    'const row = <svg fill="blue" style={{ borderRadius: 3, color: ok ? "#ddd" : "var(--aoa-ink)", zIndex: -1 }} />';
  assert.equal(issues("sample.tsx", source).length, 4);
});

test("agent instructions use the workspace name in text and labels", () => {
  assert.equal(
    issues("sample.tsx", 'const content = <span aria-label="找助手">发给助手</span>').length,
    2,
  );
  assert.equal(issues("sample.ts", "const text = `发送给${name}助手`").length, 1);
  assert.deepEqual(issues("sample.tsx", "const content = <span>发给{name}</span>"), []);
});

function projectIssues(file, source, budgets) {
  const entries = [];
  checkSource(
    new URL("../apps/console/src/" + file, import.meta.url).pathname,
    source,
    (entry) => entries.push(entry),
    budgets,
  );
  return entries;
}
test("counts individual selectors across media rules and lowers the ceiling when one is removed", () => {
  const file = "components/components.css",
    budget = { [file]: 3 };
  const sheet = "@media print { .a,.b { display:none } } .c:is(.x,.y) {}";
  assert.deepEqual(projectIssues(file, sheet, budget), []);
  assert.match(projectIssues(file, sheet + ".d{}", budget)[0], /increased/);
  assert.match(projectIssues(file, ".a{}", budget)[0], /lower/);
});
test("reserves status colors for the shared status stylesheet, including inside conditional JSX", () => {
  assert.deepEqual(
    projectIssues("ui/status.css", ".status-mark { background:var(--aoa-warn) }"),
    [],
  );
  assert.equal(
    projectIssues("anything/status.css", ".status-mark { color:var(--aoa-accent) }").length,
    1,
  );
  assert.equal(
    projectIssues("sample.tsx", 'const a = <b style={{color:on?"var(--aoa-accent)":"inherit"}}/>')
      .length,
    1,
  );
  assert.deepEqual(
    projectIssues(
      "sample.css",
      ".diff-del {background:var(--aoa-diff-del-bg)} :focus-visible{outline:2px solid var(--aoa-focus)}",
    ),
    [],
  );
});
test("checks every rendered branch of the workspace and top-level entry routes", () => {
  const shell = (route) =>
    'function App(){ if(busy) return <FormPage standalone/>; return <Dialog.Root><main className="workspace"><WorkspaceToolbar/>{' +
    route +
    "}</main></Dialog.Root>; }";
  assert.deepEqual(
    projectIssues("main.tsx", shell("open ? <DetailPanel/> : (chat && <ConversationPage/>)")),
    [],
  );
  assert.equal(projectIssues("main.tsx", shell("open ? <DetailPanel/> : <Bare/>")).length, 1);
  assert.equal(projectIssues("main.tsx", shell("<><ListPage/><Bare/></>")).length, 1);
  assert.equal(projectIssues("main.tsx", "function App(){return <Bare/>;}").length, 1);
});
