import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = fileURLToPath(new URL("../../", import.meta.url));
const connectors = path.join(root, "src/connectors");
const sdk = path.join(connectors, "declarations/index.ts");
const fixtures = path.join(root, "test/fixtures/connector-adapters");
const options = { moduleResolution: ts.ModuleResolutionKind.Bundler };

function importsOf(filename, source) {
  const ast = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true);
  const refs = [];
  if (ast.referencedFiles.length || ast.typeReferenceDirectives.length || ast.libReferenceDirectives.length)
    throw Error(filename + ": triple-slash references are outside the adapter SDK");
  function add(node) {
    if (!node || !ts.isStringLiteralLike(node)) throw Error(filename + ": expected a static module path");
    refs.push(node.text);
  }
  function visit(node) {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) add(node.moduleSpecifier);
    if (ts.isImportTypeNode(node)) add(node.argument.literal);
    if (ts.isExternalModuleReference(node)) add(node.expression);
    if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) add(node.arguments[0]);
      if (ts.isIdentifier(node.expression) && node.expression.text === "require") add(node.arguments[0]);
    }
    if (ts.isMetaProperty(node) && node.keywordToken === ts.SyntaxKind.ImportKeyword)
      throw Error(filename + ": adapter modules use static imports");
    ts.forEachChild(node, visit);
  }
  visit(ast);
  return refs;
}

function check(filename, source, bundleDir) {
  for (const spec of importsOf(filename, source)) {
    const resolved = spec.startsWith(".") && ts.resolveModuleName(spec, filename, options, ts.sys).resolvedModule;
    const asset = spec.startsWith(".") && spec.endsWith(".md") && path.resolve(path.dirname(filename), spec);
    const file = resolved ? realpathSync(resolved.resolvedFileName) : asset && existsSync(asset) && realpathSync(asset);
    if (file !== sdk && !(file && file.startsWith(bundleDir + path.sep)))
      throw Error(filename + ": import outside the adapter SDK: " + spec);
  }
}

function walk(dir, bundleDir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const filename = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) throw Error("symlink outside reviewed bundle contents: " + filename);
    if (entry.isDirectory()) walk(filename, bundleDir);
    else if (/\.[cm]?[jt]sx?$/.test(filename)) check(filename, readFileSync(filename, "utf8"), bundleDir);
  }
}

test("each connector package can import its own modules and the public declaration SDK", () => {
  for (const parent of [connectors, fixtures]) {
    for (const entry of readdirSync(parent, { withFileTypes: true })) {
      if (parent === connectors && entry.name === "declarations") continue;
      if (entry.isSymbolicLink()) throw Error("unexpected linked package " + entry.name);
      if (entry.isDirectory()) {
        const dir = path.join(parent, entry.name);
        walk(dir, dir);
      }
    }
  }
});

test("the boundary also covers re-exports, type imports and dynamic imports", () => {
  const dir = path.join(fixtures, "sample");
  const file = path.join(dir, "adapter.ts");
  assert.ok(existsSync(file));
  for (const source of [
    'export * from "../../../../src/agent.config"',
    'type Hidden = import("../../../../src/connectors/declarations/compile").Catalog',
    'import("node:fs")', 'import(name)', 'require("external")', 'import.meta.glob("../**/*")',
    '/// <reference path="../../../../src/env.ts" />',
  ]) assert.throws(() => check(file, source, dir), /SDK|static module path|static imports/);
});
