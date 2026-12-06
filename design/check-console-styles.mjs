import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import postcss from "postcss";
import ts from "typescript";

// Checks color, typography, corner radius and z-index in console CSS and inline literals.
// Spacing and motion are reviewed in the gallery.
// Each exception identifies one existing declaration, including its selector.
// A duplicate occurrence, new selector, or obsolete exception fails the check.
const root = fileURLToPath(new URL("../apps/console/src/", import.meta.url));
const tokenCSS = readFileSync(new URL("../brand/spec/moon.css", import.meta.url), "utf8");
const tokens = new Set(Array.from(tokenCSS.matchAll(/(--aoa-[\w-]+):/g), (match) => match[1]));
const colorFunctions =
  /#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})\b|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color|device-cmyk)\(/i;
const namedColors = new Set(
  `aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet brown burlywood cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan darkgoldenrod darkgray darkgreen darkgrey darkkhaki darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon darkseagreen darkslateblue darkslategray darkslategrey darkturquoise darkviolet deeppink deepskyblue dimgray dimgrey dodgerblue firebrick floralwhite forestgreen fuchsia gainsboro ghostwhite gold goldenrod gray green greenyellow grey honeydew hotpink indianred indigo ivory khaki lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan lightgoldenrodyellow lightgray lightgreen lightgrey lightpink lightsalmon lightseagreen lightskyblue lightslategray lightslategrey lightsteelblue lightyellow lime limegreen linen magenta maroon mediumaquamarine mediumblue mediumorchid mediumpurple mediumseagreen mediumslateblue mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream mistyrose moccasin navajowhite navy oldlace olive olivedrab orange orangered orchid palegoldenrod palegreen paleturquoise palevioletred papayawhip peachpuff peru pink plum powderblue purple rebeccapurple red rosybrown royalblue saddlebrown salmon sandybrown seagreen seashell sienna silver skyblue slateblue slategray slategrey snow springgreen steelblue tan teal thistle tomato turquoise violet wheat white whitesmoke yellow yellowgreen`.split(
    " ",
  ),
);

function inspect(report, file, context, property, value, line) {
  // Ignore URLs, quoted content and variable identifiers when looking for color literals.
  const visible = value.replace(/url\([^)]*\)|"[^"]*"|'[^']*'/gi, "");
  const names = visible.toLowerCase().match(/[a-z_-][a-z0-9_-]*/g) ?? [];
  const statusPaint = names.some((name) =>
    /^--aoa-(?:accent(?:-dot|-soft)?|dot|warn(?:-soft)?|diff-del(?:-bg)?)$/.test(name),
  );
  // Code-diff deletion samples and focus outlines have independent semantics in D49.
  const diff =
    context.split(",").every((selector) => /\.diff-del\b/.test(selector)) &&
    !names.some((name) => /^--aoa-(?:accent|dot|warn)/.test(name));
  if (statusPaint && relative(root, file) !== "ui/status.css" && !diff)
    report(relative(root, file) + " | " + context + " | use the shared status component", line);
  const unknown = names.some((name) => name.startsWith("--aoa-") && !tokens.has(name));
  const literal = colorFunctions.test(visible) || names.some((name) => namedColors.has(name));
  const scaled = /^(?:font|font-size|font-weight|border(?:-[\w-]+)?-radius|z-index)$/.test(
    property,
  );
  const reset = /^(?:0|auto|inherit|initial|unset|revert)$/.test(value);
  const tokenValue = /^(?:var\(--aoa-[\w-]+\)(?:\s+|$))+$/.test(value);
  if (!property.startsWith("--aoa-") && !unknown && !literal && !(scaled && !reset && !tokenValue))
    return;
  const entry = [relative(root, file), context.replace(/\s+/g, " "), property + ": " + value].join(
    " | ",
  );
  report(entry, line);
}

function inspectScript(report, file, source) {
  const tree = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  function visit(node) {
    const text =
      ts.isStringLiteralLike(node) || ts.isJsxText(node) || ts.isTemplateLiteralToken(node);
    if (text && node.text.includes("助手")) {
      report(
        relative(root, file) + " | console copy | use the workspace agent name",
        tree.getLineAndCharacterOfPosition(node.getStart()).line + 1,
      );
    }
    if (ts.isPropertyAssignment(node) || ts.isJsxAttribute(node)) {
      const name = node.name.getText(tree).replace(/^["']|["']$/g, "");
      const property = name.replace(/[A-Z]/g, (letter) => "-" + letter.toLowerCase());
      // CSS properties in style objects (including separately declared objects) and SVG paints.
      const style =
        /^(?:--|color$|background|border|outline|box-shadow|text-shadow|fill$|stroke$|font(?:$|-)|z-index$)/.test(
          property,
        );
      let value = node.initializer;
      if (value && ts.isJsxExpression(value)) value = value.expression;
      if (style && value) {
        const check = (text) =>
          inspect(
            report,
            file,
            "inline",
            property,
            text,
            tree.getLineAndCharacterOfPosition(node.getStart()).line + 1,
          );
        function readValue(expr) {
          if (ts.isConditionalExpression(expr)) {
            readValue(expr.whenTrue);
            readValue(expr.whenFalse);
          } else if (ts.isStringLiteralLike(expr)) {
            check(expr.text);
          } else if (ts.isNumericLiteral(expr) || ts.isPrefixUnaryExpression(expr)) {
            check(expr.getText(tree));
          } else if (ts.isParenthesizedExpression(expr) || ts.isAsExpression(expr)) {
            readValue(expr.expression);
          } else if (ts.isTemplateExpression(expr) || ts.isBinaryExpression(expr)) {
            // Check the fixed fragments of a computed paint and refuse computed type/shape/layers.
            check(expr.getText(tree).replace(/[`"']/g, ""));
          }
        }
        readValue(value);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
}

// Comma-separated selectors count separately, including inside media/container rules.
export function selectorCount(sheet) {
  let count = 0;
  sheet.walkRules((rule) => {
    if (rule.parent?.type === "atrule" && rule.parent.name.endsWith("keyframes")) return;
    count += rule.selectors.length;
  });
  return count;
}

const templates = new Set(["ListPage", "FormPage", "DetailPanel", "ConversationPage"]);
function checkRoutes(tree, report) {
  const app = tree.statements.find(
    (node) => ts.isFunctionDeclaration(node) && node.name?.text === "App",
  );
  if (!app?.body) return report("main.tsx | missing App route root", 1);
  const issue = (node) =>
    report(
      "main.tsx | route must start with a shared page template",
      tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1,
    );
  function branches(node, accept) {
    if (ts.isParenthesizedExpression(node)) return branches(node.expression, accept);
    if (ts.isConditionalExpression(node)) {
      branches(node.whenTrue, accept);
      branches(node.whenFalse, accept);
    } else if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
    ) {
      branches(node.right, accept);
    } else if (node.kind !== ts.SyntaxKind.NullKeyword && node.kind !== ts.SyntaxKind.FalseKeyword)
      accept(node);
  }
  const tag = (node) => (node.openingElement ?? node).tagName?.getText(tree);
  const attr = (node, name) =>
    (node.openingElement ?? node).attributes?.properties.find((p) => p.name?.text === name)
      ?.initializer?.text;
  function route(node) {
    if (!templates.has(tag(node))) issue(node);
  }
  function shell(node) {
    if (tag(node) === "main" && attr(node, "className") === "workspace") {
      for (const child of node.children) {
        if (ts.isJsxText(child) && !child.text.trim()) continue;
        const expr = ts.isJsxExpression(child) ? child.expression : child;
        if (expr)
          branches(expr, (leaf) => {
            if (["Dialog.Portal", "WorkspaceToolbar"].includes(tag(leaf))) return;
            if (tag(leaf) === "p" && attr(leaf, "role") === "alert") return;
            route(leaf);
          });
      }
      return true;
    }
    return ts.forEachChild(node, shell);
  }
  function visit(node) {
    if (ts.isFunctionLike(node)) return;
    if (ts.isReturnStatement(node) && node.expression)
      branches(node.expression, (leaf) => {
        if (tag(leaf) === "Dialog.Root" && shell(leaf)) return;
        route(leaf);
      });
    else ts.forEachChild(node, visit);
  }
  visit(app.body);
}

export function checkSource(file, source, report, budgets = {}) {
  if (file.endsWith(".css")) {
    const sheet = postcss.parse(source, { from: file });
    const name = relative(root, file);
    if (Object.hasOwn(budgets, name)) {
      const count = selectorCount(sheet);
      if (count !== budgets[name])
        report(
          name +
            " | " +
            count +
            " selectors, recorded " +
            budgets[name] +
            (count < budgets[name] ? " (lower the recorded count)" : " (selector count increased)"),
          1,
        );
    }
    sheet.walkDecls((d) =>
      inspect(
        report,
        file,
        d.parent.selector ?? d.parent.params ?? ":root",
        d.prop,
        d.value,
        d.source.start.line,
      ),
    );
  } else {
    inspectScript(report, file, source);
    if (relative(root, file) === "main.tsx")
      checkRoutes(
        ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX),
        report,
      );
  }
}

function walk(folder, report, budgets) {
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    const file = join(folder, entry.name);
    if (entry.isDirectory()) {
      walk(file, report, budgets);
      continue;
    }
    if (!/\.(css|[jt]sx?)$/.test(entry.name)) continue;
    checkSource(
      file,
      readFileSync(file, "utf8"),
      (entry, line) => report(file, entry, line),
      budgets,
    );
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { exceptions, selectorCounts } = JSON.parse(
    readFileSync(new URL("console-style-exceptions.json", import.meta.url), "utf8"),
  );
  const allowed = new Set(exceptions);
  const problems = [];
  for (const path of ["style.css", "components/components.css"]) {
    if (!Number.isInteger(selectorCounts?.[path]) || selectorCounts[path] < 0) {
      problems.push("Missing selector budget for " + path);
    }
  }
  walk(
    root,
    (file, entry, line) => {
      if (!allowed.delete(entry)) problems.push(file + ":" + line + " " + entry);
    },
    selectorCounts,
  );
  for (const unused of allowed) problems.push("Remove obsolete exception: " + unused);
  if (problems.length) {
    console.error(problems.join("\n"));
    process.exitCode = 1;
  } else console.log("Console styles use Moon tokens.");
}
