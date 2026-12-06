import { execFileSync } from "node:child_process";
import { consoleRouteTemplates } from "../src/web/console-routes.ts";
import selectorParser from "postcss-selector-parser";
import { existsSync, readdirSync, readFileSync } from "node:fs";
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
    const name = relative(root, file);
    const ui = name.startsWith("ui/");
    const production = !name.startsWith("preview/");
    const problem = (message) => report(name + " | " + message, tree.getLineAndCharacterOfPosition(node.getStart()).line + 1);
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
        node.moduleSpecifier?.text === "@tabler/icons-react" && name !== "ui/icons.tsx") problem("use the shared icon registry");
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = node.tagName.getText(tree);
      if (tag === "svg" && !ui) problem("use the shared icon component");
      if (["IconButton", "Button", "Action", "TextLink", "button"].includes(tag) &&
          node.attributes.properties.some(prop => prop.name?.text === "title"))
        problem("use the shared icon tooltip or the full visible label");
      if (production && !ui && ["button", "input", "a"].includes(tag) &&
          !node.attributes.properties.some(p => p.name?.text === "type" && p.initializer?.text === "radio"))
        problem("use a shared control");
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
    const list = selectorParser().astSync(rule.selector);
    count += list.nodes.length;
    list.walkPseudos((pseudo) => {
      // Count each additional alternative, including nested :is(), :not(), :has() and :where().
      if (pseudo.nodes?.length > 1) count += pseudo.nodes.length - 1;
    });
  });
  return count;
}

const templates = new Set(["ListPage", "FormPage", "DetailPanel", "ConversationPage"]);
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
      if (
        wrongRoute ||
        wrongChat ||
        attrs.some((prop) => prop.name?.text === "standalone") ||
        (name !== "ConversationPage" && !has("headline")) ||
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
              const signature = "chrome:" + nativeControlMarkup(leaf);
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
      if (rule.selectors.some(selector => /^(?:\.aoa\s+)?button(?::(?:hover|active))?$/.test(selector)) &&
          rule.nodes.some(d => d.type === "decl" && (d.prop === "border-radius" || /:(?:hover|active)/.test(rule.selector))))
        report(name + " | keep interaction paint and radius out of the button reset", rule.source.start.line);
    });
    sheet.walkDecls((d) => {
      // Variable font descriptors declare the available axes, not the weight of UI text.
      if (d.parent.type === "atrule" && d.parent.name === "font-face" && d.prop === "font-weight") return;
      if (d.prop === "opacity" && Number(d.value) > 0 && Number(d.value) < 1 &&
          !d.parent.selector?.includes(":before") && !d.parent.selector?.includes("::before"))
        report(name + " | use the secondary text color instead of opacity", d.source.start.line);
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
  const baseControls = JSON.parse(git("show", base + ":design/console-style-exceptions.json")).sharedControls ?? {};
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
      const changes = config.sharedControls?.[name] ?? [];
      let growth = 0;
      for (const change of changes) {
        const { component, gallery, selectors } = change;
        const example = join(root, "preview/MoonGallery.tsx");
        if (!sharedSheets.has(name) || !/^[A-Z][A-Za-z0-9]+$/.test(component) ||
            !Number.isInteger(selectors) || selectors <= 0 ||
            !existsSync(example) || !readFileSync(example, "utf8").includes('id: "' + gallery + '"') ||
            !readFileSync(example, "utf8").includes("<" + component))
          problems.push(name + " | selector growth needs a named shared component and gallery example");
        else {
          const old = baseControls[name]?.find(entry => entry.component === component && entry.gallery === gallery);
          growth += Math.max(0, selectors - (old?.selectors ?? 0));
        }
      }
      const issue = budgetProblem(name, budget, prior, growth);
      if (issue) problems.push(issue);
    }
    checkSource(
      file,
      readFileSync(file, "utf8"),
      (entry, line) => {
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
