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
