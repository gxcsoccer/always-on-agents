import { execFileSync } from "node:child_process";
import { consoleRouteTemplates } from "../src/web/console-routes.ts";
import selectorParser from "postcss-selector-parser";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import postcss from "postcss";
import ts from "typescript";

// Checks color, typography, corner radius and z-index in console CSS and inline literals.
// Literal JSX, local tag aliases, inline objects and named icon imports are checked here.
// Runtime component factories, classes assembled from application data and custom wrappers
// need the gallery walk. A class on Action may position it, so check its computed states there.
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
  // A literal diff deletion and the focus treatment have their own semantics.
  const diff =
    context.split(",").every((selector) => selector.trim() === ".diff-del") &&
    !names.some((name) => /^--aoa-(?:accent|dot|warn)/.test(name));
  const misplacedFocus =
    names.includes("--aoa-focus") &&
    !(
      selectorParser().astSync(context).nodes.every(selector =>
        selector.nodes.some(node => node.type === "pseudo" && [":focus", ":focus-visible", ":focus-within"].includes(node.value))) &&
      /^(?:outline(?:-color)?|box-shadow|border-color)$/.test(property)
    );
  if (misplacedFocus || (statusPaint && relative(root, file) !== "ui/status.css" && !diff))
    report(
      [relative(root, file), context, property + ": " + value, "reserved paint"].join(" | "),
      line,
    );
  const unknown = names.some((name) => name.startsWith("--aoa-") && !tokens.has(name));
  const literal = colorFunctions.test(visible) || names.some((name) => namedColors.has(name));
  const scaled = /^(?:font|font-size|font-weight|border(?:-[\w-]+)?-radius|z-index)$/.test(
    property,
  );
  const invalidFont = property === "font-size" && /var\(--aoa-(?!font-size|text-size)/.test(value) ||
    property === "font-family" && !/^(?:inherit|var\(--aoa-(?:ui|mono)\))$/.test(value) ||
    property === "line-height" && !/^(?:normal|inherit|1|var\(--aoa-[\w-]+\))$/.test(value);
  const faded = (property === "opacity" && !/^(?:0|1|100%|inherit)$/.test(value.trim()) && !context.includes("::before")) ||
    property === "filter" && /opacity\(/i.test(value) ||
    property === "color" && /color-mix\([^;]*transparent/i.test(value);
  if (invalidFont || faded) {
    report([relative(root, file), context, property + ": " + value, "readable type"].join(" | "), line);
    return;
  }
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
  const bindings = new Map();
  function collect(node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer)
      bindings.set(node.name.text, node.initializer);
    ts.forEachChild(node, collect);
  }
  collect(tree);
  const resolve = node => node && ts.isIdentifier(node) ? bindings.get(node.text) ?? node : node;
  const literal = node => {
    const expr = resolve(node && ts.isJsxExpression(node) ? node.expression : node);
    return expr && ts.isStringLiteralLike(expr) ? expr.text : undefined;
  };
  const iconLibrary = /^(?:@tabler\/icons(?:-react)?|lucide(?:-react)?|react-icons|@heroicons\/react|@phosphor-icons\/react)(?:\/|$)/;
  const native = new Set(["button", "input", "a", "textarea", "select", "summary"]);
  function visit(node) {
    const name = relative(root, file);
    const ui = name.startsWith("ui/");
    const production = !name.startsWith("preview/");
    const problem = (message) => report(name + " | " + message, tree.getLineAndCharacterOfPosition(node.getStart()).line + 1);
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
        iconLibrary.test(node.moduleSpecifier?.text ?? "") && name !== "ui/icons.tsx") problem("use the shared icon registry");
    if (ts.isCallExpression(node)) {
      const callee = node.expression.getText(tree);
      const arg = literal(node.arguments[0]);
      if (name !== "ui/icons.tsx" && ["import", "require"].includes(callee) && iconLibrary.test(arg ?? ""))
        problem("use the shared icon registry");
      if (!ui && /(?:^|\.)createElement$/.test(callee) && (arg === "svg" || native.has(arg)))
        problem("use a shared control or shared icon component");
    }
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = literal(node.tagName) ?? node.tagName.getText(tree);
      const props = node.attributes.properties.flatMap(prop => {
        if (!ts.isJsxSpreadAttribute(prop)) return [prop];
        const obj = resolve(prop.expression);
        return obj && ts.isObjectLiteralExpression(obj) ? [...obj.properties] : [];
      });
      if (tag === "svg" && !ui) problem("use the shared icon component");
      if (!ui && /^(?:span|div|section|li|p)$/.test(tag) && props.some(p =>
        p.name?.text === "onClick" || (p.name?.text === "role" && ["button", "link", "tab"].includes(literal(p.initializer)))))
        problem("use a shared control");
      if (["Glyph", "WorkbenchIcon"].includes(tag) && props.some(p =>
        ["stroke", "strokeWidth", "width", "height"].includes(p.name?.text) ||
        p.name?.text === "size" && !/^\{?(?:14|16)\}?$/.test(p.initializer?.getText(tree))))
        problem("use a registered icon size and stroke");
      if ((["IconButton", "Button", "Action", "TextLink", "button"].includes(tag) || tag.endsWith(".Trigger")) &&
          props.some(prop => prop.name?.text === "title"))
        problem("use the shared icon tooltip or the full visible label");
      if (production && !ui && native.has(tag) &&
          !node.attributes.properties.some(p => p.name?.text === "type" && p.initializer?.text === "radio"))
        problem(["textarea", "summary"].includes(tag) ? "use a shared control (" + tag + ")" : "use a shared control");
    }
    const text =
      ts.isStringLiteralLike(node) || ts.isJsxText(node) || ts.isTemplateLiteralToken(node);
    if (text && node.text.includes("助手")) {
      report(
        relative(root, file) + " | console copy | use the workspace agent name",
        tree.getLineAndCharacterOfPosition(node.getStart()).line + 1,
      );
    }
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "setProperty"
    ) {
      const [property, value] = node.arguments;
      if (property && value && ts.isStringLiteralLike(property) && ts.isStringLiteralLike(value))
        inspect(
          report,
          file,
          "setProperty",
          property.text,
          value.text,
          tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1,
        );
    }
    if (ts.isPropertyAssignment(node) || ts.isJsxAttribute(node)) {
      const name = node.name.getText(tree).replace(/^["']|["']$/g, "");
      const property = name.replace(/[A-Z]/g, (letter) => "-" + letter.toLowerCase());
      // CSS properties in style objects (including separately declared objects) and SVG paints.
      const style =
        /^(?:--|color$|background|border|outline|box-shadow|text-shadow|fill$|stroke$|opacity$|filter$|line-height$|font(?:$|-)|z-index$)/.test(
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
    const list = selectorParser().astSync(rule.selector);
    count += list.nodes.length;
    list.walkPseudos((pseudo) => {
      // Count each additional alternative, including nested :is(), :not(), :has() and :where().
      if (pseudo.nodes?.length > 1) count += pseudo.nodes.length - 1;
    });
  });
  return count;
}

const templates = new Set(["ListPage", "FormPage", "DetailPanel", "ConversationPage", "TracePage"]);
function checkRoutes(tree, report, { legacy = new Map(), capture = false, routeChrome = {} } = {}) {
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
    if (ts.isJsxFragment(node)) {
      for (const child of node.children) {
        if (ts.isJsxText(child) && !child.text.trim()) continue;
        const expr = ts.isJsxExpression(child) ? child.expression : child;
        if (expr) branches(expr, accept);
      }
      return;
    }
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
  const bindings = new Map();
  for (const statement of app.body.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const decl of statement.declarationList.declarations) {
      if (ts.isIdentifier(decl.name) && decl.initializer)
        bindings.set(decl.name.text, decl.initializer);
    }
  }
  // Resolve the route predicates used in App, including aliases such as githubSettings.
  function pageKinds(expr, seen = new Set()) {
    if (ts.isParenthesizedExpression(expr)) return pageKinds(expr.expression, seen);
    if (ts.isIdentifier(expr) && bindings.has(expr.text) && !seen.has(expr.text)) {
      return pageKinds(bindings.get(expr.text), new Set([...seen, expr.text]));
    }
    const unresolved = () => /\broute\??\.page\b/.test(expr.getText(tree)) ? ["<unknown route>"] : [];
    if (!ts.isBinaryExpression(expr)) return unresolved();
    if (expr.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken) {
      for (const [field, value] of [
        [expr.left, expr.right],
        [expr.right, expr.left],
      ]) {
        if (
          ts.isPropertyAccessExpression(field) &&
          field.name.text === "page" &&
          field.expression.getText(tree) === "route" &&
          ts.isStringLiteralLike(value)
        )
          return [value.text];
      }
    }
    if (
      [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken].includes(
        expr.operatorToken.kind,
      )
    )
      return [...pageKinds(expr.left, seen), ...pageKinds(expr.right, seen)];
    return unresolved();
  }
  function guardedPages(node) {
    for (
      let child = node, parent = node.parent;
      parent && parent !== app;
      child = parent, parent = parent.parent
    ) {
      if (ts.isConditionalExpression(parent) && parent.whenTrue === child) {
        const kinds = pageKinds(parent.condition);
        if (kinds.length) return kinds;
      }
      if (
        ts.isBinaryExpression(parent) &&
        parent.right === child &&
        parent.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
      ) {
        const kinds = pageKinds(parent.left);
        if (kinds.length) return kinds;
      }
    }
    return [];
  }
  function hasValue(prop) {
    const value = prop?.initializer;
    if (!value) return false;
    const expr = ts.isJsxExpression(value) ? value.expression : value;
    if (!expr || [ts.SyntaxKind.NullKeyword, ts.SyntaxKind.FalseKeyword].includes(expr.kind))
      return false;
    if (ts.isStringLiteralLike(expr)) return Boolean(expr.text.trim());
    return !(ts.isIdentifier(expr) && expr.text === "undefined");
  }
  // Preserve the exact legacy subtree when its native tag was replaced by our forwarding control.
  function nativeControlMarkup(node) {
    return node.getText(tree).replace(/<(\/?)(Action|TextLink|Input)(?=[\s/>])/g,
      (_, closing, tag) => "<" + closing + ({ Action: "button", TextLink: "a", Input: "input" })[tag]);
  }
  function route(node) {
    const name = tag(node);
    if (templates.has(name)) {
      const attrs = (node.openingElement ?? node).attributes.properties;
      const has = (key) => hasValue(attrs.find((prop) => prop.name?.text === key));
      const wrongRoute = guardedPages(node).some(
        (page) => !consoleRouteTemplates[page]?.includes(name),
      );
      const children = (node.children ?? []).filter((n) => !ts.isJsxText(n) || n.text.trim());
      // Conversation is a persistent pane even when another route is active.
      const wrongChat =
        name === "ConversationPage" &&
        (children.length !== 1 ||
          !["Conversation", "PlaceView", "Chat"].includes(tag(children[0])));
      // A round's trace is laid out by its one page component, through TraceLayout.
      const wrongTrace = name === "TracePage" && (children.length !== 1 || tag(children[0]) !== "RunTrace");
      if (
        wrongRoute ||
        wrongChat ||
        wrongTrace ||
        attrs.some((prop) => prop.name?.text === "standalone") ||
        (!["ConversationPage", "TracePage"].includes(name) && !has("headline") &&
          !(["ListPage", "FormPage"].includes(name) && attr(node, "aria-labelledby") === "workspace-title")) ||
        (name === "DetailPanel" && !has("onClose"))
      )
        issue(node);
      return;
    }
    // Preserve an existing unmigrated leaf exactly. A new or changed leaf must use the template.
    const key = nativeControlMarkup(node);
    if (capture) legacy.set(key, (legacy.get(key) ?? 0) + 1);
    else if (legacy.get(key) > 0) legacy.set(key, legacy.get(key) - 1);
    else issue(node);
  }
  function shell(node) {
    if (tag(node) === "main" && attr(node, "className") === "workspace") {
      for (const child of node.children) {
        if (ts.isJsxText(child) && !child.text.trim()) continue;
        const expr = ts.isJsxExpression(child) ? child.expression : child;
        if (expr)
          branches(expr, (leaf) => {
            const chrome =
              tag(leaf) === "p" && attr(leaf, "role") === "alert" ? "p[role=alert]" : tag(leaf);
            if (Object.hasOwn(routeChrome, chrome)) {
              // Keep the drawer, toolbar and error announcement limited to their existing
              // subtree. A screen inserted under an exempt tag still needs a template.
              // This boolean changes the toolbar title's heading level on pages with their own h1.
              // Keep every other attribute and any rendered children in the frozen chrome signature.
              let markup = nativeControlMarkup(leaf);
              if (chrome === "WorkspaceToolbar" && ts.isJsxSelfClosingElement(leaf)) {
                const heading = leaf.attributes.properties.find(prop => prop.name?.text === "locationOnly");
                if (heading?.initializer && ts.isJsxExpression(heading.initializer) &&
                    heading.initializer.expression && ts.isIdentifier(heading.initializer.expression)) {
                  markup = markup.replace(heading.getFullText(tree), "");
                }
              }
              const signature = "chrome:" + markup;
              if (capture) legacy.set(signature, (legacy.get(signature) ?? 0) + 1);
              else if (legacy.get(signature) > 0) legacy.set(signature, legacy.get(signature) - 1);
              else issue(leaf);
              return;
            }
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

export function checkSource(file, source, report, budgets, routes) {
  if (file.endsWith(".css")) {
    const sheet = postcss.parse(source, { from: file });
    const name = relative(root, file);
    if (budgets && !Object.hasOwn(budgets, name)) report(name + " | missing stylesheet budget", 1);
    if (budgets && Object.hasOwn(budgets, name)) {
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
    sheet.walkRules(rule => {
      const broad = rule.selectors.some(selector => {
        const ast = selectorParser().astSync(selector);
        let control, scoped = false;
        ast.walkTags(node => { if (["button", "a", "input", "select", "textarea"].includes(node.value)) control = node.value; });
        ast.walkClasses(node => {
          if (node.value !== "aoa" && !node.parent?.parent?.value?.includes(":not")) scoped = true;
        });
        return control && !scoped && (control === "input" || /:(?:hover|active)\b/.test(selector) ||
          rule.nodes.some(d => d.type === "decl" && d.prop === "border-radius"));
      });
      if (broad)
        report(name + " | keep interaction paint and radius out of the button reset", rule.source.start.line);
    });
    sheet.walkDecls((d) => {
      // Variable font descriptors declare the available axes, not the weight of UI text.
      if (d.parent.type === "atrule" && d.parent.name === "font-face" && ["font-weight", "font-family"].includes(d.prop)) return;
      inspect(
        report,
        file,
        d.parent.selector ?? d.parent.params ?? ":root",
        d.prop,
        d.value,
        d.source.start.line,
      );
    });
  } else {
    inspectScript(report, file, source);
    if (relative(root, file) === "main.tsx")
      checkRoutes(
        ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX),
        report,
        routes,
      );
  }
}

function* sources(folder) {
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    const file = join(folder, entry.name);
    if (entry.isDirectory()) yield* sources(file);
    else if (/\.(css|[jt]sx?)$/.test(entry.name)) yield file;
  }
}
function git(...args) {
  return execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 8 * 1024 * 1024,
  }).trimEnd();
}
const prefix = "apps/console/src/";
function previousBudgetFiles(base) {
  const paths = git(
    "ls-tree",
    "-r",
    "--full-tree",
    "--name-only",
    base,
    "--",
    ":(top)apps/console/src",
  ).split("\n");
  return paths.filter((path) => path.endsWith(".css")).map((path) => path.slice(prefix.length));
}
const sharedSheets = new Set([
  "ui/templates.css",
  "ui/status.css",
  "ui/moon-ui.css",
]);
export function budgetProblem(name, count, previous, documentedGrowth = 0) {
  if (previous === undefined)
    return sharedSheets.has(name) ? null : name + " | unapproved shared stylesheet";
  const allowance = sharedSheets.has(name) ? documentedGrowth : 0;
  return count > previous + allowance ? name + " | exceeds merge-base selector count " + previous : null;
}
// A selector may grow only on a demonstrated control. Enumerate every class in the
// selector so an unrelated descendant cannot consume a control's allowance.
const controlRoots = {
  CommandPalette: ["aoa-command", "aoa-command-overlay", "aoa-command-field", "aoa-command-list", "aoa-command-empty"],
  Input: ["aoa-field", "aoa-field-target", "aoa-input"], Button: ["aoa-btn", "aoa-btn--primary"],
  Action: ["aoa-action"], IconButton: ["aoa-iconbtn", "aoa-send", "shortcut-tooltip"],
  TextLink: ["aoa-link", "aoa-link--standalone"], Segment: ["aoa-segment", "aoa-seg"],
  SidebarRow: ["aoa-nav"], WorkRows: ["aoa-row"], ListRow: ["template-list-row"],
  DetailPanel: ["template-detail-bar"],
  StatusBar: ["status-bar"],
  TraceLayout: ["trace-axis", "trace-back", "trace-bar-context", "trace-bar-fill", "trace-bar-title", "trace-bar-top", "trace-chevron", "trace-copy", "trace-empty", "trace-fields", "trace-fill", "trace-grid", "trace-head", "trace-id", "trace-inspector", "trace-inspector-body", "trace-inspector-head", "trace-inspector-title", "trace-layout", "trace-legend", "trace-list-pane", "trace-step-name", "trace-notice", "trace-num", "trace-page", "trace-pane", "trace-panes", "trace-problem", "trace-row", "trace-share", "trace-status", "trace-steps", "trace-tabs", "trace-title", "trace-totals", "trace-lane", "trace-section", "trace-card", "trace-withheld", "trace-call", "trace-call-head", "trace-tools", "trace-pairs", "trace-raw", "trace-fold", "trace-fold-body", "trace-conversation", "trace-conversation-head", "trace-more", "trace-note", "trace-copies"],
  WorkflowHeader: ["wf-shell", "wf-crumb", "wf-head", "wf-head-main", "wf-head-actions", "wf-ver-badge"],
  WorkflowComposer: ["wf-composer", "wf-composer-input", "wf-composer-foot", "wf-composer-meta", "wf-starter-kicker", "wf-starter-grid", "wf-starter-card", "wf-starter-head", "wf-starter-title", "wf-starter-tag", "wf-starter-desc"],
  WorkflowDecisionBox: ["wf-decision", "wf-decision-meta", "wf-decision-title", "wf-decision-body", "wf-prop-grid", "wf-prop-row", "wf-diff-block", "wf-diff-line", "wf-diff-line--del", "wf-diff-line--add", "wf-diff-line--ctx", "wf-decision-actions", "wf-decision-hint"],
  WorkflowMandate: ["wf-mandate", "wf-mandate-row", "wf-mandate-label", "wf-mandate-body", "wf-mandate-primary", "wf-mandate-prose", "wf-mandate-sub", "wf-mandate-controls", "wf-textarea", "wf-chips", "wf-chip", "wf-preset-chip", "wf-tool-list", "wf-tool-row", "wf-tool-main", "wf-tool-head", "wf-tool-name", "wf-tool-desc", "wf-tool-aside", "wf-accountability", "wf-accountability-text", "wf-accountability-actions"],
  WorkflowSpine: ["wf-spine-wrap", "wf-spine-meta", "wf-spine-meta-left", "wf-spine-meta-right", "wf-spine", "wf-ms-row", "wf-ms-num-col", "wf-ms-num", "wf-ms-main", "wf-ms-head", "wf-ms-title", "wf-ms-tag", "wf-ms-desc", "wf-ms-right", "wf-ms-toggle", "wf-ms-detail", "wf-ms-receipt", "wf-ms-receipt--gate", "wf-ms-receipt--warn", "wf-check-strip", "wf-check-strip-head", "wf-check-steps", "wf-check-step", "wf-spec-box", "wf-spec-copy", "wf-spec-pre"],
  WorkflowRefiner: ["wf-refiner", "wf-refiner-bar", "wf-refiner-icon", "wf-refiner-input", "wf-refiner-hints", "wf-refiner-hint", "wf-refiner-pending", "wf-refiner-pending-text", "wf-refiner-pending-actions"],
  WorkflowRecordList: ["wf-records", "wf-skipped-fold", "wf-record-row", "wf-record-summary", "wf-record-meta", "wf-record-time", "wf-drawer-timeline", "wf-drawer-item", "wf-drawer-dot"],
  HoldConfirmDialog: ["wf-hold-btn", "wf-hold-label"],
};
function selectorInventory(sheet) {
  const entries = new Map();
  sheet.walkRules(rule => {
    const context = [];
    for (let n = rule.parent; n?.type === "atrule"; n = n.parent) context.push(n.name + " " + n.params);
    for (const selector of selectorParser().astSync(rule.selector).nodes) {
      const key = context.join("/") + "|" + selector.toString().trim();
      const prior = entries.get(key);
      if (prior) { prior.count++; continue; }
      const classes = [];
      selector.walkClasses(n => { if (n.value !== "aoa") classes.push(n.value); });
      entries.set(key, { count: 1, classes });
    }
  });
  return entries;
}
function validateGrowth(before, after, examples, gallery) {
  const issues = [];
  const demonstrated = new Set();
  for (const example of examples) {
    const roots = controlRoots[example.component];
    const tag = "<" + example.component + ' data-control-case="' + example.gallery + '"';
    if (!roots || !gallery.includes(tag) || Object.hasOwn(example, "selectors")) {
      issues.push("selector growth needs a named shared component and gallery example");
    } else for (const root of roots) demonstrated.add(root);
  }
  for (const [key, entry] of after) {
    if (entry.count <= (before.get(key)?.count ?? 0)) continue;
    // The low-specificity button reset only inherits native typography and layout.
    if (key === "|:where(.aoa) :where(button)") continue;
    if (!entry.classes.length || entry.classes.some(name => !demonstrated.has(name)))
      issues.push("selector exceeds merge-base without a demonstrated shared control: " + key);
  }
  return issues;
}
function resolveBase() {
  // Prefer the integration branch locally. Clones with a different default use their remote HEAD.
  const refs = process.env.AOA_STYLE_BASE
    ? [process.env.AOA_STYLE_BASE]
    : ["origin/github-integration", "origin/HEAD"];
  for (const ref of refs) {
    try {
      return git("merge-base", "HEAD", ref);
    } catch {
      /* Try the next known upstream. */
    }
  }
  console.error(
    "Console styles: no merge base for " +
      refs.join(" or ") +
      ". Fetch the upstream branch or set AOA_STYLE_BASE.",
  );
  process.exit(1);
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const config = JSON.parse(
    readFileSync(new URL("console-style-exceptions.json", import.meta.url), "utf8"),
  );
  const { exceptions, selectorCounts, routeChrome } = config;
  const base = resolveBase();
  const previous = new Set(previousBudgetFiles(base));

  const legacy = new Map(),
    problems = [],
    allowed = new Set(exceptions);
  const routeTree = ts.createSourceFile(
    "main.tsx",
    git("show", base + ":" + prefix + "main.tsx"),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  const chrome = ["Dialog.Portal", "WorkspaceToolbar", "p[role=alert]"];
  if (
    !routeChrome ||
    Object.keys(routeChrome).length !== chrome.length ||
    !chrome.every((key) => typeof routeChrome[key] === "string" && routeChrome[key].trim())
  )
    throw Error("Document each shell exemption and its reason in routeChrome.");
  checkRoutes(routeTree, () => {}, { capture: true, legacy, routeChrome });
  const seen = new Set();
  for (const file of sources(root)) {
    const name = relative(root, file);
    const priorPaint = new Set();
    const existingRules = new Map();
    if (previous.has(name) || /\.tsx?$/.test(name)) {
      let source;
      try { source = git("show", base + ":" + prefix + name); } catch { /* New source. */ }
      if (source) checkSource(file, source, entry => existingRules.set(entry, (existingRules.get(entry) ?? 0) + 1));
    }
    if (name.endsWith(".css")) {
      seen.add(name);
      const budget = selectorCounts?.[name];
      if (!Number.isInteger(budget) || budget < 0)
        problems.push("Missing selector budget for " + name);
      let prior;
      if (previous.has(name)) {
        const source = git("show", base + ":" + prefix + name);
        prior = selectorCount(postcss.parse(source));
        checkSource(file, source, (entry) => priorPaint.add(entry));
      }
      const examples = config.sharedControls?.[name] ?? [];
      const growth = prior !== undefined && budget > prior;
      if (growth && sharedSheets.has(name)) {
        const demo = join(root, "preview/MoonGallery.tsx");
        const issues = validateGrowth(
          selectorInventory(postcss.parse(git("show", base + ":" + prefix + name))),
          selectorInventory(postcss.parse(readFileSync(file, "utf8"))),
          examples, existsSync(demo) ? readFileSync(demo, "utf8") : ""
        );
        problems.push(...issues.map(issue => name + " | " + issue));
      }
      const issue = budgetProblem(name, budget, prior, growth && sharedSheets.has(name) ? budget - prior : 0);
      if (issue) problems.push(issue);
    }
    checkSource(
      file,
      readFileSync(file, "utf8"),
      (entry, line) => {
        if ((entry.endsWith(" | readable type") || / \| use a shared control \((?:textarea|summary)\)$/.test(entry) || entry.includes("keep interaction paint and radius out of the button reset")) && existingRules.get(entry) > 0) {
          existingRules.set(entry, existingRules.get(entry) - 1);
          return;
        }
        if (
          !entry.endsWith(" | reserved paint") ||
          !priorPaint.has(entry) ||
          !allowed.delete(entry)
        )
          problems.push(file + ":" + line + " " + entry);
      },
      selectorCounts,
      { legacy, routeChrome },
    );
  }
  for (const name of Object.keys(selectorCounts))
    if (!seen.has(name)) problems.push("Remove stale selector budget for " + name);
  for (const unused of allowed) problems.push("Remove obsolete exception: " + unused);
  if (problems.length) {
    console.error(problems.join("\n"));
    process.exitCode = 1;
  } else console.log("Console styles and route changes agree with the merge base.");
}
