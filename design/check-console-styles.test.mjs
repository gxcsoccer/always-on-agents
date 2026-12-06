import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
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
  assert.equal(issues("sample.tsx", source).length, 5);
  assert.match(issues("sample.tsx", source).join("\n"), /shared icon/);
});

test("blocks native-control aliases, fake controls, alternate icons and unreadable type", () => {
  for (const example of [
    'const Tag="button"; const el=<Tag/>', 'const el=<div role="button"/>', 'const el=<span onClick={go}/>',
    'createElement("svg")', 'createElement("button")', 'const el=<textarea/>', 'const el=<select/>', 'const el=<summary/>',
    'import("@tabler/icons-react/dist/icons")', 'import { Circle } from "lucide-react"',
    'const props={title:"重复"}; const el=<Tabs.Trigger {...props}/>', 'const el=<Glyph stroke={2}/>',
  ]) assert.ok(issues("route.tsx", example).length, example);
  for (const decl of ["font-family:Arial", "line-height:17px", "font-size:var(--aoa-space-4)",
    "opacity:50%", "opacity:var(--muted)", "filter:opacity(50%)", "color:color-mix(in srgb,var(--aoa-ink) 50%,transparent)"])
    assert.ok(issues("route.css", ".record{" + decl + "}").length, decl);
  for (const css of ["html button:hover{color:inherit}",":where(button):active{color:inherit}",
    "button:not(.quiet){border-radius:var(--aoa-radius-row)}","a:hover{color:inherit}","input{}"])
    assert.ok(issues("route.css",css).length,css);
  assert.ok(issues("route.tsx", 'const s={opacity:0.5}').length);
});

test("keeps button states, icon tooltips, and form controls in shared components", () => {
  for (const sample of ["button{border-radius:var(--aoa-radius-row)}", ".aoa button:hover{background:var(--aoa-hover)}"])
    assert.match(issues("sample.css", sample).join("\n"), /button reset/);
  for (const tag of ["button", "input", "a"])
    assert.match(issues("sample.tsx", "const x = <" + tag + " />").join("\n"), /shared control/);
  assert.match(issues("sample.tsx", 'const x = <IconButton title="Search"/>').join("\n"), /tooltip/);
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
    budget = { [file]: 4 };
  const sheet = "@media print { .a,.b { display:none } } .c:is(.x,.y) {}";
  assert.deepEqual(projectIssues(file, sheet, budget), []);
  assert.match(projectIssues(file, sheet + ".d{}", budget)[0], /increased/);
  assert.match(projectIssues(file, ".a{}", budget)[0], /lower/);
});
test("reserves status colors for the shared status stylesheet, including inside conditional JSX", () => {
  assert.equal(
    projectIssues("sample.ts", 'el.style.setProperty("--alias","var(--aoa-accent)")').length,
    1,
  );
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
  for (const declaration of [
    ".diff-del-other{color:var(--aoa-diff-del)}",
    ".new{color:var(--aoa-focus)}",
    ".new{--other:var(--aoa-accent)}",
  ])
    assert.equal(projectIssues("sample.css", declaration).length, 1);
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
    'function App(){ if(busy) return <FormPage headline="加载"/>; return <Dialog.Root><main className="workspace">{' +
    route +
    "}</main></Dialog.Root>; }";
  assert.deepEqual(
    projectIssues(
      "main.tsx",
      shell(
        'open ? <DetailPanel headline="详情" onClose={close}/> : (chat && <ConversationPage><Chat/></ConversationPage>)',
      ),
    ),
    [],
  );
  assert.equal(
    projectIssues(
      "main.tsx",
      shell('open ? <DetailPanel headline="详情" onClose={close}/> : <Bare/>'),
    ).length,
    1,
  );
  assert.equal(
    projectIssues("main.tsx", shell('<><ListPage headline="工作"/><Bare/></>')).length,
    1,
  );
  for (const bypass of [
    "<FormPage standalone><Bare/></FormPage>",
    '<DetailPanel headline="详情"><Bare/></DetailPanel>',
    "<ListPage><Bare/></ListPage>",
    '<FormPage headline="  "/>',
    '<ListPage headline={""}/>',
    "<ConversationPage><Settings/></ConversationPage>",
    'route?.page === "settings" && <ConversationPage><Chat/></ConversationPage>',
    'route?.page === "github" && <ListPage headline="GitHub"/>',
    'route?.page === "unregistered" && <FormPage headline="设置"/>',
    'route?.page?.includes("settings") && <FormPage headline="设置"/>',
  ])
    assert.equal(projectIssues("main.tsx", shell(bypass)).length, 1);
  assert.equal(projectIssues("main.tsx", "function App(){return <Bare/>;}").length, 1);
});

test("CLI compares budgets and unmigrated routes with git, including when the recorded count is edited", () => {
  const project = fileURLToPath(new URL("../", import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), "aoa-styles-"));
  const write = (path, content) => writeFileSync(join(dir, path), content);
  try {
    for (const folder of ["apps/console/src/ui", "design", "brand/spec", "src/web"])
      mkdirSync(join(dir, folder), { recursive: true });
    symlinkSync(join(project, "node_modules"), join(dir, "node_modules"), "dir");
    cpSync(
      join(project, "design/check-console-styles.mjs"),
      join(dir, "design/check-console-styles.mjs"),
    );
    cpSync(join(project, "src/web/console-routes.ts"), join(dir, "src/web/console-routes.ts"));
    cpSync(join(project, "brand/spec/moon.css"), join(dir, "brand/spec/moon.css"));
    const config = JSON.parse(
      readFileSync(join(project, "design/console-style-exceptions.json"), "utf8"),
    );
    config.exceptions = [];
    config.sharedControls = {};
    config.selectorCounts = { "style.css": 1 };
    const save = () => write("design/console-style-exceptions.json", JSON.stringify(config));
    const app = "apps/console/src/main.tsx",
      css = "apps/console/src/style.css";
    write(app, "function App(){return <Legacy/>;}");
    write(css, ".one{}");
    save();
    const git = (...args) => execFileSync("git", args, { cwd: dir, stdio: "pipe" });
    git("init", "-q");
    git("add", "apps", "design", "brand");
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-qm",
      "base",
    );
    const run = (base = "HEAD") =>
      spawnSync(process.execPath, ["design/check-console-styles.mjs"], {
        cwd: dir,
        encoding: "utf8",
        env: { ...process.env, AOA_STYLE_BASE: base },
      });
    assert.equal(run().status, 0);
    assert.match(run("missing-remote-ref").stderr, /^Console styles: no merge base[^\n]+\n$/);
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    assert.equal(run("").status, 0);
    write(css, ".one:is(.a,.b){}");
    config.selectorCounts["style.css"] = 2;
    save();
    assert.match(run().stderr, /exceeds merge-base/);
    write(css, ".one{}");
    config.selectorCounts["style.css"] = 1;
    write("apps/console/src/route.css", ".new{}");
    config.selectorCounts["route.css"] = 1;
    save();
    assert.match(run().stderr, /unapproved shared stylesheet/);
    rmSync(join(dir, "apps/console/src/route.css"));
    delete config.selectorCounts["route.css"];
    write("apps/console/src/ui/new.css", ".new{}");
    save();
    assert.match(run().stderr, /missing stylesheet budget/);
    config.selectorCounts["ui/new.css"] = 1;
    save();
    assert.match(run().stderr, /unapproved shared stylesheet/);
    rmSync(join(dir, "apps/console/src/ui/new.css"));
    delete config.selectorCounts["ui/new.css"];
    write("apps/console/src/ui/templates.css", ".one{}");
    config.selectorCounts["ui/templates.css"] = 1;
    save();
    assert.equal(run().status, 0);
    write(app, "function App(){return <FormPage standalone><Legacy/></FormPage>;}");
    assert.match(run().stderr, /route must start/);
    write(app, "function App(){return <FormPage headline='账号'>内容</FormPage>;}");
    assert.equal(run().status, 0);
    git("add", "apps", "design");
    git("-c","user.name=Test","-c","user.email=test@example.invalid","-c","commit.gpgsign=false","commit","-qm","approved template sheet");
    write("apps/console/src/ui/templates.css", ".one{} .two{}");
    config.selectorCounts["ui/templates.css"] = 2;
    config.sharedControls["ui/templates.css"] = [{ component: "Input", gallery: "controls" }];
    save();
    assert.match(run().stderr, /named shared component/);
    mkdirSync(join(dir, "apps/console/src/preview"));
    write("apps/console/src/preview/MoonGallery.tsx", 'const demo = <Input data-control-case="controls" />;');
    assert.match(run().stderr, /demonstrated shared control/);
    write("apps/console/src/ui/templates.css", ".one{} .aoa-field:focus-visible{}");
    assert.equal(run().status, 0);
    git("add", "apps", "design");
    git("-c","user.name=Test","-c","user.email=test@example.invalid","-c","commit.gpgsign=false","commit","-qm","reviewed component");
    write("apps/console/src/ui/templates.css", ".one{} .aoa-field:focus-visible{} .aoa-field .three{}");
    config.selectorCounts["ui/templates.css"] = 3;
    save();
    assert.match(run().stderr, /exceeds merge-base/);
    config.sharedControls["ui/templates.css"] = [{ component: "DetailPanel", gallery: "detail-panel" }];
    write("apps/console/src/preview/MoonGallery.tsx", 'const demo = <DetailPanel data-control-case="detail-panel" truncateContext />;');
    write("apps/console/src/ui/templates.css", ".one{} .aoa-field:focus-visible{} .template-detail-bar[data-truncate-context] > span{}");
    save();
    assert.equal(run().status, 0);
    write("apps/console/src/ui/templates.css", ".one{} .aoa-field:focus-visible{} .template-detail-bar .unrelated{}");
    assert.match(run().stderr, /exceeds merge-base/);
    delete config.routeChrome["p[role=alert]"];
    save();
    assert.match(run().stderr, /shell exemption/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
