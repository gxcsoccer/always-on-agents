// Build with pnpm console:build, then run node design/verify-console-controls.mjs.
// Optional arguments: a console dist directory, screenshot directory and "baseline".
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdir, readFile } from "node:fs/promises";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const dist = resolve(process.argv[2] ?? fileURLToPath(new URL("../apps/console/dist", import.meta.url)));
const captures = process.argv[3] && resolve(process.argv[3]);
if (captures) await mkdir(captures, { recursive: true });
const start = Date.UTC(2026, 11, 6, 2);
const url = "https://example.invalid/" + "release-evidence-".repeat(13);
const sample = {
  session: { email: "review@example.invalid", agents: [{ id: "acme", name: "Acme", role: "member", chat_channels: [] }] },
  messages: { more: false, messages: [
    { id: "p:1", seq: 1, at: start, author: "person", text: "请把回归报告发给我。" },
    { id: "a:2", seq: 2, at: start + 1000, author: "agent", text: "报告见 [" + url + "](" + url + ")。" },
  ] },
  works: { works: [] }, places: { items: [], notices: [] },
};
const mime = { ".js": "text/javascript", ".css": "text/css", ".woff2": "font/woff2", ".html": "text/html", ".png": "image/png", ".svg": "image/svg+xml" };
const server = createServer(async (req, res) => {
  const path = new URL(req.url, "http://localhost").pathname;
  if (path.startsWith("/v1/web/")) {
    if (path.endsWith("/invitations/accept")) {
      await new Promise(resolve => setTimeout(resolve, 2200));
      res.writeHead(409, { "Content-Type": "application/json" }).end('{"error":"sample"}');
    } else {
      const data = sample[path.split("/").at(-1)];
      res.writeHead(data ? 200 : 404, { "Content-Type": "application/json" }).end(JSON.stringify(data ?? {error:"unavailable"}));
    }
    return;
  }
  const file = path.startsWith("/assets/") || path.startsWith("/licenses/") ? resolve(dist, "." + path) : join(dist, "index.html");
  if (!file.startsWith(dist + sep)) { res.writeHead(404).end(); return; }
  try { const bytes = await readFile(file); res.writeHead(200, {"Content-Type": mime[extname(file)] ?? "text/plain"}).end(bytes); }
  catch { res.writeHead(404).end(); }
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));

async function walk(origin, captures, baseline) {
  const task = await taskSpace(baseline ? "旧版控件对照" : "工作台控件验收"), page = task.page("p1");
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const assert = (ok, label) => { if (!baseline && !ok) throw Error(label); };
  const snapshot = async (name, w, theme) => {
    if (captures) await page.screenshot({path:captures + "/" + name + "-" + w + "-" + theme + ".png"});
  };
  async function pointer(selector, type = "mouseMoved") {
    const pt = await page.evaluate(s => {
      const el = document.querySelector(s);
      el.scrollIntoView({block:"nearest"});
      const r = el.getBoundingClientRect();
      return {x:r.left+r.width/2,y:r.top+r.height/2};
    }, selector);
    await page.cdp("Input.dispatchMouseEvent", {type,...pt,...(type==="mouseMoved"?{}:{button:"left",clickCount:1})});
    await wait(165);
  }
  const style = s => page.evaluate(s => {
    const e=document.querySelector(s), c=getComputedStyle(e),r=e.getBoundingClientRect();
    return { state:e.dataset.state, expanded:e.getAttribute("aria-expanded"), bg:c.backgroundColor, fg:c.color, radius:c.borderRadius, outline:c.outlineStyle, stroke:c.outlineWidth,
      height:r.height, width:r.width, icon:e.querySelector("svg")?.getBoundingClientRect().width,
      hit:parseFloat(getComputedStyle(e,"::after").height), disabled:e.disabled };
  }, s);
  try {
    for (const width of [1440,390]) for (const theme of ["light","dark"]) {
      const phone = width === 390;
      await page.cdp("Emulation.setDeviceMetricsOverride",{width,height:phone?844:900,deviceScaleFactor:1,mobile:false});
      await page.cdp("Emulation.setTouchEmulationEnabled",{enabled:phone});
      await page.cdp("Emulation.setEmulatedMedia",{features:[{name:"prefers-color-scheme",value:theme}]});
      await page.goto(origin + "/a/acme");
      await page.waitForSelector(".report-prose a");
      const send = 'button[aria-label="发送"]';
      await page.fill("textarea","");
      await page.waitForFunction(s=>document.querySelector(s)?.disabled,send);
      await wait(180);
      const disabled = await style(send);
      const wraps = await page.evaluate(()=>{const a=document.querySelector(".report-prose a"),parent=a.closest("article");return a.getClientRects().length>1 && a.getBoundingClientRect().right<=parent.getBoundingClientRect().right+1 && document.documentElement.scrollWidth<=innerWidth;});
      assert(wraps, "Markdown link must wrap inside its message");
      await page.fill("textarea","核对");
      await page.waitForFunction(s=>document.querySelector(s)?.disabled===false,send);
      await wait(180);
      const enabled = await style(send);
      assert(disabled.disabled && !enabled.disabled && enabled.bg!==disabled.bg && enabled.fg!==disabled.fg, "send must distinguish enabled and disabled: "+JSON.stringify({disabled,enabled}));
      assert(enabled.height===28 && enabled.icon===16, "send graphic must remain 28 with a 16 icon");
      if(phone) assert(enabled.hit>=44, "coarse pointer target must reach 44");
      await snapshot("send-link", width, theme);
      if (phone && !baseline) {
        await page.click('button[aria-label="打开导航"]');
        await page.click('[role="dialog"] button[aria-label="搜索会话和工作"]');
        const selector = '[role="dialog"] input.directory-search';
        await page.waitForSelector(selector);
        const target = await page.evaluate(s => {
          const input = document.querySelector(s);
          const label = input.closest("label");
          const field = input.getBoundingClientRect(), box = label.getBoundingClientRect();
          input.blur();
          return { graphic: field.height, hit: box.height, x: field.left + 12, y: box.top + 1 };
        }, selector);
        assert(target.graphic === 32 && target.hit >= 44, "search input must stay 32 inside a 44px label");
        await page.cdp("Input.dispatchTouchEvent", {type: "touchStart", touchPoints: [{x:target.x, y:target.y}]});
        await page.cdp("Input.dispatchTouchEvent", {type: "touchEnd", touchPoints: []});
        await page.waitForFunction(s => document.activeElement === document.querySelector(s), selector);
      }
      if(!phone) {
        const current=".aoa-nav[aria-current]", picker=".workspace-picker", toggle=".aoa-sidebar__head .sidebar-toggle";
        const resting=await style(current);
        await pointer(current); assert((await style(current)).bg===resting.bg,"selected row must keep its paint on hover");
        await snapshot("selected",width,theme);
        await pointer(toggle); await page.waitForSelector('[role="tooltip"]'); await pointer(current);
        if (!baseline) await page.waitForFunction(()=>!document.querySelector('[role="tooltip"]'));
        await page.focus(toggle); await page.keyboard.press("Tab"); await page.keyboard.press("Shift+Tab");
        const focus=await style(toggle); assert(focus.outline!=="none"&&focus.stroke!=="0px", "keyboard focus ring");
        const quiet=await style(picker);
        await pointer(picker); const hover=await style(picker); assert(quiet.bg!==hover.bg, "picker hover");
        await snapshot("picker-hover",width,theme);
        await pointer(picker,"mousePressed"); await pointer(picker,"mouseReleased"); await page.waitForSelector('[role="menu"]');
        const opened=await style(picker);
        assert(opened.bg!==hover.bg, "opened picker must keep pressed paint "+JSON.stringify({quiet,hover,opened}));
        await snapshot("picker-open",width,theme); await page.keyboard.press("Escape");
      }
      await page.goto(origin + "/a/acme?review=invite#invite=" + "f".repeat(64));
      const primary = '.single button.primary, [data-template="form"] button.aoa-btn--primary';
      await page.waitForSelector(primary); await pointer(primary); const hot=await style(primary);
      const contrast=await page.evaluate(({fg,bg})=>{
        const ctx=document.createElement("canvas").getContext("2d");
        const lum = color=>{
          ctx.fillStyle=color; ctx.fillRect(0,0,1,1);
          return Array.from(ctx.getImageData(0,0,1,1).data).slice(0,3).map(x=>x/255).map(v=>v<=.04045?v/12.92:((v+.055)/1.055)**2.4).reduce((sum,v,i)=>sum+v*[.2126,.7152,.0722][i],0);
        };
        const a=lum(fg),b=lum(bg);return (Math.max(a,b)+.05)/(Math.min(a,b)+.05);
      },hot);
      assert(contrast>=4.5,"hovered invite contrast " + contrast);await snapshot("invite-hover",width,theme);
      await page.click(primary); await page.waitForFunction(s=>document.querySelector(s)?.disabled,primary); await wait(180); const pending=await style(primary);
      assert(pending.disabled&&pending.bg===disabled.bg&&pending.fg===disabled.fg,"shared disabled paint "+JSON.stringify({disabled,pending}));
      await snapshot("invite-disabled",width,theme);
      await page.waitForSelector('[role="alert"]');
      await page.click('button:has-text("返回工作台")');
      console.log(width,theme,{contrast,linkWraps:wraps,icon:enabled.icon,hit:enabled.hit});
    }
  } finally { await task.finish({keep:[]}); }
}
try {
  const origin="http://127.0.0.1:"+server.address().port;
  const child=spawn("ego-browser",["nodejs"],{stdio:["pipe","inherit","inherit"]});
  child.stdin.end(walk.toString()+"\nawait walk("+[origin,captures??null,process.argv[4]==="baseline"].map(value=>JSON.stringify(value)).join(",")+");");
  process.exitCode=await new Promise((resolve,reject)=>{child.on("error",reject);child.on("exit",code=>resolve(code??1));});
} finally { server.closeAllConnections();server.close(); }
