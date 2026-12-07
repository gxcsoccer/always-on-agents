// Build with pnpm console:build, then run node design/verify-console-controls.mjs.
// Optional arguments: a console dist directory, screenshot directory and "baseline".
import { fidelitySample, detailNames } from "./console-fidelity-sample.mjs";
import { workListSample } from "./console-work-list-sample.mjs";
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
const work = { id:"00000000-0000-4000-8000-000000000009", title:"核对构建记录", state:"进行中",
  updatedAt:start, author:"你", worker:"网页", place:"网页", needsMe:false, canAdd:true, message:null, askMessage:null, replies:[],
  steps:[{id:"step",label:"结果",actor:"样本",at:start,text:"收到样本结果",changes:[{path:"one.txt",diff:"+one"},{path:"two.txt",diff:"+two"}]}] };
const works = [work, ...["待确认", "失败", "失去联系"].map((state, i) => ({
  ...work, id: work.id.slice(0, -1) + i, title: state + "的工作", state, needsMe: state === "待确认",
}))];
const sample = {
  ...Object.fromEntries(works.map(item => [item.id, item])),
  "00000000-0000-4000-8000-000000000048": { ...work, id: "00000000-0000-4000-8000-000000000048", title: detailNames.task },
  session: { email: "review@example.invalid", agents: [{ id: "acme", name: "Acme", role: "owner", chat_channels: [{id:"feishu",display_name:"飞书"}] }] },
  messages: { more: false, messages: [
    { id: "p:1", seq: 1, at: start, author: "person", text: "请把回归报告发给我。" },
    { id: "a:2", seq: 2, at: start + 1000, author: "agent", text: "报告见 [" + url + "](" + url + ")。" },
  ] },
  works: { works }, places: { items: [], notices: [] },
};
const mime = { ".js": "text/javascript", ".css": "text/css", ".woff2": "font/woff2", ".html": "text/html", ".png": "image/png", ".svg": "image/svg+xml" };
const server = createServer(async (req, res) => {
  const request = new URL(req.url, "http://localhost");
  const path = request.pathname;
  if (path.startsWith("/v1/web/")) {
    if (req.headers["x-sample-signed-out"]) {
      const status = path.endsWith("/session") ? 401 : 503;
      res.writeHead(status, { "Content-Type": "application/json" }).end('{"error":"暂时无法登录，请重试。"}');
    } else if (path.endsWith("/invitations/accept")) {
      await new Promise(resolve => setTimeout(resolve, 2200));
      res.writeHead(409, { "Content-Type": "application/json" }).end('{"error":"sample"}');
    } else {
      const data = workListSample(request) ?? fidelitySample(request) ?? sample[path.split("/").at(-1)];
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

async function walk(origin, captures, baseline, names) {
  const task = await taskSpace((baseline ? "旧版控件对照 " : "工作台控件验收 ") + origin.split(":").at(-1)), page = task.page("p1");
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const assert = (ok, label) => { if (!baseline && !ok) throw Error(label); };
  const snapshot = async (name, w, theme) => {
    if (captures) await page.screenshot({path:captures + "/" + name + "-" + w + "-" + theme + ".png"});
  };
  async function checkSigninHorizon() {
    const width = 2576, height = 1674;
    await page.cdp("Emulation.setDeviceMetricsOverride", {width, height, deviceScaleFactor: 1, mobile: false});
    await page.cdp("Emulation.setEmulatedMedia", {features: [{name: "prefers-color-scheme", value: "light"}]});
    await page.cdp("Network.enable", {});
    await page.cdp("Network.setExtraHTTPHeaders", {headers: {"X-Sample-Signed-Out": "1"}});
    await page.goto(origin);
    await page.waitForSelector('main [role="alert"] button:text-is("重试登录")');
    // Sample a vertical strip clear of the form, across both former edges of the shadow.
    const {data} = await page.cdp("Page.captureScreenshot", {format: "png",
      clip: {x: 258, y: 800, width: 1, height: 330, scale: 1}});
    const jump = await page.evaluate(async png => {
      const image = new Image();
      image.src = "data:image/png;base64," + png;
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = image.width;
      canvas.height = image.height;
      const ctx = canvas.getContext("2d");
      ctx.drawImage(image, 0, 0);
      const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      let max = 0;
      for (let i = 4; i < pixels.length; i++) max = Math.max(max, Math.abs(pixels[i] - pixels[i - 4]));
      return max;
    }, data);
    assert(jump < 10, "Sign-in glow has a hard edge: adjacent pixels differ by " + jump);
  }
  async function checkFidelity(phone) {
    const root = origin + "/a/acme";
    const title = async (name, headline = name) => {
      await page.waitForSelector('main h1:text-is("' + headline + '")');
      const headings = await page.evaluate(() => ({
        bar: document.querySelector("main #workspace-title").textContent,
        names: [...document.querySelectorAll("main h1")].map(el=>el.textContent),
      }));
      assert(headings.bar.includes(name) && headings.names.length === 1 &&
        headings.names[0] === headline, "The toolbar location and page heading are correct: " + name);
    };
    if (!baseline) {
      await page.goto(root + "/removed");
      await page.waitForSelector('main h1:text-is("找不到这个页面")');
      await page.waitForSelector('main .missing-return[href="/a/acme"]');
      if (phone) await page.click('main button[aria-label="打开导航"]');
      const nav = phone ? '[role="dialog"]' : "aside.sidebar";
      for (const channel of ["飞书", "GitHub"]) {
        await page.waitForSelector(nav + ' button[aria-label="' + channel + '"]:enabled', { state: "visible" });
      }
    }
    for (const [path, name, headline] of [
      ["works", "全部工作", "3 件事出了问题"],
      ["workflows", "工作流", "1 个定时在等你确认"],
      ["settings", "设置", "工作台概览"],
    ]) {
      await page.goto(root+"/"+path);
      await title(name, headline);
    }
    if (!baseline) {
      await page.goto(root + "/settings");
      await title("设置", "工作台概览");
      assert(!(await page.evaluate(() => !!document.querySelector('nav.aoa-sidebar button[aria-label="搜索会话和工作"]'))),
        "Settings sidebar must not render a visible search trigger");
      assert(!(await directoryRequests()).some(url => url.includes("view=recent")), "Cold Settings keeps its idle request budget");
      const mac = await page.evaluate(() => /Mac|iPhone|iPad|iPod/.test(navigator.platform));
      const shortcut = mac ? "Meta+k" : "Control+k";
      await page.keyboard.press(mac ? "Control+k" : "Meta+k");
      assert(!await page.evaluate(() => !!document.querySelector(".aoa-command")), "The other platform modifier leaves the palette closed");
      await page.keyboard.press(shortcut);
      const input = '.aoa-command input[role="combobox"]';
      await page.waitForFunction(s => document.activeElement?.matches(s), input);
      await page.waitForSelector('.aoa-command [role="option"]:has-text("发布协作")');
      await page.fill(input, "回归讨论");
      await page.waitForSelector('.aoa-command [role=option]:has-text("回归讨论")');
      await page.fill(input, "检查 PR");
      await page.waitForSelector('.aoa-command [aria-label="工作"] [role=option]:has-text("检查 PR 的测试影响")');
      await page.keyboard.press("Enter");
      await page.waitForFunction(() => new URLSearchParams(location.search).get("scope") === "repo" && !document.querySelector(".aoa-command"));
      await page.goto(root + "/settings");
      await title("设置", "工作台概览");
      await page.keyboard.press(shortcut);
      await page.fill(input, "回归讨论");
      await page.click('.aoa-command a:has-text("在全部会话中查找")');
      await page.waitForSelector('main a.template-list-row:has-text("回归讨论")');
      assert(new URLSearchParams(new URL(await page.url()).search).get("q") === "回归讨论", "Full session search preserves the query");
      await page.keyboard.press(shortcut);
      await page.fill(input, "周报");
      await page.click('.aoa-command a:has-text("在全部工作中查找")');
      await page.waitForSelector('main a.template-list-row:has-text("周报草稿")');
      assert(new URLSearchParams(new URL(await page.url()).search).get("q") === "周报", "Full work search preserves the query");
      const sidebar = phone ? '[role="dialog"]' : "aside.sidebar";
      if (phone) await page.click('main button[aria-label="打开导航"]');
      await page.click(sidebar + ' button[aria-label="全部 3 个会话 ›"]');
      await page.waitForSelector('main a.template-list-row:has-text("回归讨论")');
      assert(!new URL(await page.url()).searchParams.has("q"), "Opening the channel directory drops the work search");
      await page.goto(root + "/settings");
      await title("设置", "工作台概览");
      await page.keyboard.press(shortcut);
      await page.fill(input, "发布协作");
      await page.waitForSelector('.aoa-command [aria-label="会话"] [role=option]:has-text("发布协作")');
      await page.keyboard.press("Enter");
      await page.waitForFunction(() => location.search.includes("place=release") && !document.querySelector(".aoa-command,.drawer"));
      assert((await page.url()).includes("/a/acme?place=release"), "Search selection from Settings opens the conversation");
      await page.goto(root + "/workflows/" + "a".repeat(64));
      const instruction = 'details > summary:text-is("完整执行指令")';
      await page.waitForSelector(instruction);
      assert(!(await page.evaluate(() => document.querySelector("details.fact-disclosure").open)), "The timer instruction starts collapsed");
      await page.click(instruction);
      await page.waitForSelector('details[open] p:has-text("github_read")');
      await page.goto(root + "?place=web-regression");
      await page.waitForSelector('main #workspace-title:has-text("回归讨论")');
      if (phone) await page.click('main button[aria-label="打开导航"]');
      const nav = phone ? '[role="dialog"]' : "aside.sidebar";
      await page.waitForSelector(nav + ' button[aria-label="对话"][aria-current="page"]');
      assert(!(await page.evaluate(sel => !!document.querySelector(sel + ' button[aria-label="网页"]'), nav)),
        "Web place deep links select Chat as their only sidebar section");
      await page.click(nav + ' button[aria-label="全部 3 个会话 ›"]');
      await page.waitForSelector('main a.template-list-row:has-text("回归讨论")');
      await page.click('main a.template-list-row >> nth=2');
      await page.waitForSelector('main #workspace-title:has-text("回归讨论")');
    }
    await page.goto(root+"?place=removed");
    await page.waitForSelector('main h1:text-is("找不到这个页面")');
    const missing = await page.evaluate(() => {
      const link = document.querySelector("main .missing-return"), page = link.closest(".template-page");
      return !!document.querySelector("main .workspace-toolbar") && parseFloat(getComputedStyle(page).paddingLeft) >= 16 &&
        getComputedStyle(link).textDecorationLine === "none" && link.pathname === "/a/acme";
    });
    assert(missing, "A stale conversation link keeps workspace navigation and padded recovery content");
    await page.goto(root+"/settings/github?tab=members");
    await page.waitForSelector('main p:text-is("查看 Acme 在仓库里可以做哪些事。")');
    await page.waitForSelector('text=release-reviewer');
    const grants = await page.evaluate(() => document.querySelector("main").innerText);
    assert(grants.includes("群成员") && !grants.includes("ou_fixture"), "Member subjects must not appear in authorization rows");
    await page.click('[role="tab"]:has-text("能用什么")');
    const frame = await page.evaluate(() => !!document.querySelector("input[aria-label=仓库]")?.closest(".aoa-panel"));
    assert(!!frame, "Readiness query belongs in the shared settings frame");
    await page.goto(root+"?place=my-feishu");
    await page.waitForSelector("text=这里还没有可见的工作流。");
    const empty = await page.evaluate(() => {
      const el=[...document.querySelectorAll("main p")].find(p=>p.textContent==="这里还没有可见的工作流。");
      return { framed:!!el.closest(".aoa-panel"), inset:el.getBoundingClientRect().left-document.querySelector("main").getBoundingClientRect().left };
    });
    assert(!empty.framed && empty.inset>=12 && empty.inset<=40,"Empty binding list should be a quiet line at the content edge");
    await page.goto(root+"/workflows?place=release&groupPage=older");
    await page.waitForSelector('main p.detail-note:has-text("这里还没有可查看的工作流。")');
    await page.goto(root+"?scope=web&turn="+"b".repeat(32));
    await page.waitForSelector(".detail-records");
    assert(!(await page.evaluate(()=>document.querySelector(".detail-records").innerText)).includes("sandbox.start"),"Processing records have readable step names");
    await page.click('button:text-is("技术细节")');
    const tech=await page.evaluate(()=>{
      const el=document.querySelector(".detail-technical");
      const codes=[...el.querySelectorAll("code")].map(c=>c.textContent);
      const copy=el.cloneNode(true); copy.querySelectorAll("code").forEach(c=>c.remove());
      return {codes,copy:copy.textContent};
    });
    assert(tech.codes.includes("receive") && tech.codes.includes("send") && tech.copy.includes("接收请求") &&
      tech.copy.includes("发送回复") && !/receive|sandbox\.start/.test(tech.copy), "Use Chinese step labels and separate technical keys");
    await page.goto(root+"/works");
    if(phone) await page.click('main button[aria-label="打开导航"]');
    const side=phone?'[role="dialog"]':"aside.sidebar";
    await page.waitForSelector(side+' button:has-text("全部会话")');
    const scope=await page.evaluate(sel=>{
      const el=document.querySelector(sel);
      return {next:el.innerText.includes("下一页会话"),rows:[...el.querySelectorAll(".directory-group .aoa-nav")].map(b=>b.textContent)};
    }, side);
    assert(!scope.next && scope.rows.some(row=>row.includes("发布协作")), "Keep recent rooms and browse inside the channel");
    await page.click(side+' button:has-text("全部会话")');
    await page.waitForSelector('main a.template-list-row:has-text("发布协作")');
    assert((await page.url()).includes("channel=feishu_group"), "The browse action should filter the directory to this channel");
  }
  async function checkLongGroupRows(width, theme) {
    for (const route of ["?place=release", "/workflows?place=release", "/works?place=release"]) {
      await page.goto(origin + "/a/acme" + route);
      const selector = "main .template-list-row";
      await page.waitForSelector(selector + ':has-text("每个工作日九点检查")');
      const row = await page.evaluate(selector => {
        const el = document.querySelector(selector);
        const title = el.querySelector(".template-row-title");
        const status = el.querySelector(".status-word");
        const full = el.getBoundingClientRect();
        const name = title.getBoundingClientRect();
        const state = status.getBoundingClientRect();
        const style = getComputedStyle(title);
        return {
          width: full.width, height: full.height, titleWidth: name.width, titleHeight: name.height,
          line: parseFloat(style.lineHeight), ellipsis: style.textOverflow, status: status.textContent,
          fullName: title.title === title.textContent,
          fits: name.right <= state.left + 1 && state.right <= full.right + 1 && el.scrollWidth <= el.clientWidth + 1,
        };
      }, selector);
      assert(row.titleWidth > row.width / 2 && row.titleHeight <= row.line + 1 && row.ellipsis === "ellipsis" &&
        row.fullName && row.fits && row.height <= 80, "Group row layout at " + width + " on " + route + ": " + JSON.stringify(row));
      if (route.startsWith("?")) {
        assert(row.status === "部分状态待核实", "Keep the binding's verification status visible");
        await snapshot("group-workflow-long-title", width, theme);
      }
    }
  }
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
  async function checkCompactListTracks(theme) {
    const root = origin + "/a/acme";
    for (const route of ["/workflows?cursor=layout", "/works", "?place=release", "?place=repo"]) {
      await page.goto(root + route);
      await page.waitForSelector("main .template-list-row");
      const rows = await page.evaluate(() => [...document.querySelectorAll("main .template-list-row")].map(row => {
        const rect = selector => row.querySelector(selector)?.getBoundingClientRect();
        const main = rect(".template-row-main"), status = rect(".template-row-status"), time = rect(".template-time");
        const style = getComputedStyle(row);
        const columns = style.gridTemplateColumns.split(" ").map(parseFloat);
        const widestLabel = Math.max(status?.width ?? 0, time?.width ?? 0);
        const right = row.getBoundingClientRect().right - parseFloat(style.paddingRight);
        return {
          columns, main: main.width, status: status?.width ?? 0, time: time?.width ?? 0,
          rightAligned: [status, time].filter(el => el?.width).every(el => Math.abs(el.right - right) <= 1),
          fits: columns.length === 2 && Math.abs(columns[0] - main.width) <= 1 &&
            Math.abs(columns[1] - widestLabel) <= 1 && main.width > row.clientWidth / 2 &&
            row.scrollWidth <= row.clientWidth + 1,
          statusText: row.querySelector(".template-row-status").textContent,
        };
      }));
      assert(rows.every(row => row.fits && row.rightAligned), "Compact tracks on " + route + ": " + JSON.stringify(rows));
      if (route.startsWith("/workflows")) {
        assert(rows.length === 3 && rows.some(row => row.statusText === "部分状态待核实" && row.status > 0 && row.time > 0) &&
          rows.some(row => row.statusText === "运行中" && row.status === 0 && row.time > 0) &&
          rows.some(row => !row.statusText && row.status === 0 && row.time > 0), "Cover visible, screen-reader and absent workflow status");
        await snapshot("workflow-compact-labels", 390, theme);
      }
    }
    await page.goto(root + "?places=1&channel=github");
    await page.waitForSelector('main h1:text-is("全部 GitHub 仓库")');
    await page.waitForSelector('main a.template-list-row:has-text("acme/click")');
    assert(await page.evaluate(() => [...document.querySelectorAll("main a.template-list-row")].every(row => {
      const box = row.getBoundingClientRect();
      return box.left >= 0 && box.right <= innerWidth && row.scrollWidth <= row.clientWidth + 1;
    })), "Conversation directory rows fit the phone");
    await page.click('main a.template-list-row:has-text("acme/click")');
    await page.waitForSelector('main .template-list-row:has-text("部分状态待核实")');
    assert((await page.url()).includes("place=repo"), "Open the repository from the conversation directory");
  }
  async function checkDetailHeaders(width, theme) {
    const root = origin + "/a/acme";
    const panelTitle = ".template-detail-bar .detail-context";
    const toolbarTitle = ".workspace-toolbar #workspace-title";
    const cases = [
      ["/workflows?cursor=layout", names.task, panelTitle, "部分状态待核实"],
      ["/works?place=release", names.task, panelTitle, "送达未确认"],
      ["/works/00000000-0000-4000-8000-000000000048", names.task, toolbarTitle],
      ["?place=header-group", names.group, toolbarTitle],
      ["?place=header-repo", names.repo, toolbarTitle],
    ];
    for (const [route, expected, selector, rowStatus] of cases) {
      await page.goto(root + route);
      if (rowStatus) {
        const row = 'main .template-list-row:has-text("' + rowStatus + '")';
        await page.waitForSelector(row);
        await page.click(row);
      }
      await page.waitForFunction(({ selector, expected }) =>
        document.querySelector(selector)?.textContent === expected, { selector, expected });
      await page.evaluate(() => document.fonts.ready.then(() => true));
      const metrics = await page.evaluate(selector => {
        const label = document.querySelector(selector);
        const bar = label.closest("header, .template-detail-bar");
        const bounds = bar.getBoundingClientRect(), box = label.getBoundingClientRect();
        const range = document.createRange();
        range.selectNodeContents(label);
        const lines = [...range.getClientRects()].filter(r => r.width && r.height);
        const close = bar.querySelector('button[aria-label="关闭详情"]')?.getBoundingClientRect();
        const visible = lines.every(r => r.top >= box.top - 1 && r.bottom <= box.bottom + 1 &&
          r.left >= box.left - 1 && r.right <= box.right + 1 && (!close || r.right <= close.left + 1));
        return { lines: new Set(lines.map(r => Math.round(r.top))).size, headerHeight: bounds.height,
          fits: visible && box.top >= bounds.top - 1 && box.bottom <= bounds.bottom + 1 &&
            box.left >= bounds.left - 1 && box.right <= bounds.right + 1 && bar.scrollWidth <= bar.clientWidth + 1 };
      }, selector);
      assert(metrics.fits && metrics.lines >= (width === 390 ? 2 : 1),
        "Detail title clipped at " + width + " on " + route + ": " + JSON.stringify(metrics));
      if (route === "?place=header-group" && width >= 901) {
        const clearance = await page.evaluate(() => {
          const bar = document.querySelector(".workspace-toolbar").getBoundingClientRect();
          const first = document.querySelector(".group-column > :first-child")?.getBoundingClientRect();
          return first ? { barBottom: Math.round(bar.bottom), firstTop: Math.round(first.top) } : null;
        });
        assert(clearance && clearance.firstTop >= clearance.barBottom,
          "Group conversation top sits under the faded bar: " + JSON.stringify(clearance));
      }
      if (route.startsWith("/workflows")) await snapshot("timer-detail-full-title", width, theme);
    }
  }
  async function checkMainColors() {
    const defaultBlue = await page.evaluate(() => {
      const probe = document.createElement("a");
      probe.href = "#unused-control-color-probe";
      probe.style.color = "revert";
      document.body.append(probe);
      const defaults = new Set(["rgb(0, 0, 238)", getComputedStyle(probe).color]);
      probe.remove();
      return [...document.querySelectorAll("main, main *")]
        .filter(el => el.getClientRects().length && defaults.has(getComputedStyle(el).color))
        .slice(0, 5).map(el => el.tagName + "." + el.getAttribute("class"));
    });
    assert(!defaultBlue.length, "Browser default link colour in main: " + defaultBlue.join(", "));
  }
  async function directoryRequests() {
    return page.evaluate(() => performance.getEntriesByType("resource")
      .map(entry => new URL(entry.name))
      .filter(url => url.pathname.startsWith("/v1/web/agents/acme/") &&
        (url.searchParams.has("view") || url.pathname.endsWith("/works/badge")))
      .map(url => url.pathname.split("/").at(-1) + url.search));
  }
  async function checkWorkRows(count) {
    await page.waitForFunction(n => document.querySelectorAll("main a.template-list-row").length === n, count);
    await checkMainColors();
    const inkRows = await page.evaluate(() => [...document.querySelectorAll("main a.template-list-row")].every(el => {
      const style = getComputedStyle(el);
      return style.color === getComputedStyle(el.closest("main")).color && style.textDecorationLine === "none";
    }));
    assert(inkRows, "Work row links must use body ink without an underline");
  }
  const contrastOf = async (paint) => page.evaluate(({fg,bg}) => {
    const ctx=document.createElement("canvas").getContext("2d");
    const lum = color => {
      ctx.fillStyle=color; ctx.fillRect(0,0,1,1);
      return Array.from(ctx.getImageData(0,0,1,1).data).slice(0,3).map(x=>x/255).map(v=>v<=.04045?v/12.92:((v+.055)/1.055)**2.4).reduce((sum,v,i)=>sum+v*[.2126,.7152,.0722][i],0);
    };
    const a=lum(fg),b=lum(bg);return (Math.max(a,b)+.05)/(Math.min(a,b)+.05);
  },paint);
  async function checkEdges(selector) {
    await page.waitForFunction(s => {
      const controls = [...document.querySelectorAll(s)].filter(el => el.getBoundingClientRect().width > 0);
      return controls.length > 0 && controls.every(el => {
        el.scrollIntoView({block:"nearest"});
        const r = el.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
        return r.height >= 44 && r.width >= 44 && [[x,r.bottom-1],[x,r.top+1],[r.left+1,y],[r.right-1,y]]
          .every(([px,py]) => el.contains(document.elementFromPoint(px,py)));
      });
    }, selector);
  }
  try {
    for (const width of [1440,390]) for (const theme of ["light","dark"]) {
      const phone = width === 390;
      await page.cdp("Emulation.setDeviceMetricsOverride",{width,height:phone?844:900,deviceScaleFactor:1,mobile:false});
      await page.cdp("Emulation.setTouchEmulationEnabled",{enabled:phone});
      await page.cdp("Emulation.setEmulatedMedia",{features:[{name:"prefers-color-scheme",value:theme}]});
      if (!baseline) await checkDetailHeaders(width, theme);
      if (!baseline && phone) await checkCompactListTracks(theme);
      await page.goto(origin + "/a/acme");
      await page.waitForSelector(".report-prose a");
      if (!baseline) await checkMainColors();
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
      if(!phone&&!baseline) {
        await pointer(send);const hovered=await style(send);assert(hovered.bg!==enabled.bg&&await contrastOf(hovered)>=4.5,"send hover colour "+JSON.stringify({enabled,hovered}));
        await pointer(send,"mousePressed");const pressed=await style(send);assert(pressed.bg!==hovered.bg&&await contrastOf(pressed)>=4.5,"send pressed colour");
        // Release outside so the sample draft stays available.
        await page.cdp("Input.dispatchMouseEvent",{type:"mouseReleased",button:"left",clickCount:1,x:2,y:2});
      }
      if(phone) assert(enabled.hit>=44, "coarse pointer target must reach 44");
      await snapshot("send-link", width, theme);
      if (!baseline) {
        if (phone) {
          await page.click('button[aria-label="打开导航"]');
          await checkEdges('[role="dialog"] .aoa-nav');
        }
        const scope = phone ? '[role="dialog"]' : 'aside';
        const trigger = scope + ' button[aria-label="搜索会话和工作"]';
        const input = '.aoa-command input[role="combobox"]';
        const geometry = await page.evaluate(([s, triggerSel]) => {
          const nav = document.querySelector(s + " nav.aoa-sidebar");
          const head = nav.querySelector(".aoa-sidebar__head");
          const searchEl = document.querySelector(triggerSel);
          const sr = searchEl?.getBoundingClientRect();
          const hr = head.getBoundingClientRect();
          return {
            inlineFields: nav.querySelectorAll("input").length,
            headBottom: hr.bottom,
            buttons: [...head.querySelectorAll("button")].map(el => {
              const r = el.getBoundingClientRect();
              return { label: el.ariaLabel, mid: r.top + r.height / 2, x:r.x, end:r.right, width:r.width };
            }),
            search: sr ? { label: searchEl.ariaLabel, y: sr.y, width: sr.width, height: sr.height } : null,
          };
        }, [scope, trigger]);
        const [picker, sideControl] = geometry.buttons;
        assert(!geometry.inlineFields && geometry.search?.label === "搜索会话和工作" &&
          geometry.search.y >= geometry.headBottom - 1 && geometry.search.width >= 180 &&
          geometry.buttons.length === 2 && Math.abs(picker.mid - sideControl.mid) <= 1 && picker.end <= sideControl.x,
          "Workspace header and search bar stay clean and nonoverlapping: " + JSON.stringify(geometry));
        await page.click(trigger);
        await page.waitForFunction(s => document.activeElement?.matches(s), input);
        await page.waitForSelector('.aoa-command [role="group"][aria-label="最近会话"]');
        await page.waitForSelector('.aoa-command [role="group"][aria-label="最近工作"]');
        const bounds = await page.evaluate(() => {
          const r = document.querySelector(".aoa-command").getBoundingClientRect();
          return [r.x, r.y, r.width, innerWidth, innerHeight];
        });
        assert(phone ? bounds[0] === 0 && bounds[1] === 0 && bounds[2] === bounds[3] :
          bounds[2] === 560 && Math.abs(bounds[1] - bounds[4] / 5) < 1, "Palette geometry " + bounds);
        for (const label of ["关闭搜索", "在全部会话中查找", "在全部工作中查找"]) {
          await page.keyboard.press("Tab");
          assert(await page.evaluate(target => (document.activeElement.ariaLabel || document.activeElement.textContent) === target, label), "Tab reaches " + label);
        }
        await page.keyboard.press("Tab");
        await page.waitForFunction(s => document.activeElement?.matches(s), input);
        const active = () => page.evaluate(s => document.querySelector(s).getAttribute("aria-activedescendant"), input);
        const first = await active();
        await page.keyboard.press("ArrowDown");
        assert(await active() !== first, "Down selects the next option");
        await page.keyboard.press("ArrowUp");
        assert(await active() === first, "Up returns to the first option");
        await page.fill(input, "no-such-room-539");
        await page.waitForSelector('.aoa-command [role="status"]:text-is("没有匹配的会话或工作。")');
        await page.keyboard.press("Escape");
        await page.waitForFunction(s => document.activeElement?.matches(s), trigger);
        if (phone) await page.keyboard.press("Escape");
      }
      if(!phone) {
        const current=".aoa-nav[aria-current]", picker=".workspace-picker", toggle=".aoa-sidebar__head .sidebar-toggle", account=".account-trigger";
        const resting=await style(current);
        await pointer(current); assert((await style(current)).bg===resting.bg,"selected row must keep its paint on hover");
        if (!baseline) {
          const sidebarStructure = await page.evaluate(() => ({
            topLabels: [...document.querySelectorAll("aside.sidebar .aoa-sidebar__items .aoa-nav:not(.aoa-nav--sub)")].map(el => el.getAttribute("aria-label")),
            groupLabels: [...document.querySelectorAll("aside.sidebar .settings-group-label")].map(el => el.textContent),
            allWorksSiblingSub: !!document.querySelector('aside.sidebar button[aria-label="全部工作"]')?.nextElementSibling?.classList.contains("sidebar-subtree"),
            hasSubtree: !!document.querySelector("aside.sidebar .sidebar-subtree"),
          }));
          assert(!sidebarStructure.allWorksSiblingSub && sidebarStructure.hasSubtree &&
            sidebarStructure.topLabels.slice(0, 3).join(",") === "对话,全部工作,工作流" &&
            sidebarStructure.groupLabels.includes("渠道"),
            "Sidebar splits core nav from channels with subtree guide and clean All Works row: " + JSON.stringify(sidebarStructure));
        }
        await snapshot("selected",width,theme);
        await page.focus(toggle);
        await page.keyboard.press("Enter");
        assert(await page.evaluate(s => document.activeElement?.matches(s), toggle), "collapse must keep keyboard focus on toggle");
        await pointer(toggle); await page.waitForSelector('[role="tooltip"]'); await pointer(current);
        if (!baseline) await page.waitForFunction(()=>!document.querySelector('[role="tooltip"]'));
        await page.keyboard.press("Enter");
        assert(await page.evaluate(s => document.activeElement?.matches(s), toggle), "expand must keep keyboard focus on toggle");
        await page.keyboard.press("Tab"); await page.keyboard.press("Shift+Tab");
        const focus=await style(toggle); assert(focus.outline!=="none"&&focus.stroke!=="0px", "keyboard focus ring");
        const quiet=await style(picker);
        await pointer(picker); const hover=await style(picker); assert(quiet.bg!==hover.bg, "picker hover");
        await snapshot("picker-hover",width,theme);
        await pointer(picker,"mousePressed"); await pointer(picker,"mouseReleased"); await page.waitForSelector('[role="menu"]');
        const opened=await style(picker);
        assert(opened.bg!==hover.bg, "opened picker must keep pressed paint "+JSON.stringify({quiet,hover,opened}));
        await snapshot("picker-open",width,theme); await page.keyboard.press("Escape");
        if (!baseline) {
          await page.click(account);
          await page.waitForSelector('[role="menu"][aria-label="账号与设置"]');
          const accountItems = await page.evaluate(() =>
            [...document.querySelectorAll('[role="menu"][aria-label="账号与设置"] [role="menuitem"]')].map(el => el.textContent.trim()),
          );
          assert(JSON.stringify(accountItems) === JSON.stringify(["设置", "我的授权", "退出登录"]),
            "Footer account menu must offer Settings, My Authorizations, and Sign out: " + JSON.stringify(accountItems));
          await page.keyboard.press("Escape");
          const navGaps = await page.evaluate(() => {
            const core = [
              document.querySelector('aside.sidebar button[aria-label="对话"]'),
              document.querySelector('aside.sidebar button[aria-label="全部工作"]'),
              document.querySelector('aside.sidebar button[aria-label="工作流"]'),
            ].filter(Boolean);
            const collapsedGaps = [];
            for (let i = 0; i < core.length - 1; i++) {
              if (core[i].nextElementSibling?.classList.contains("sidebar-subtree")) continue;
              collapsedGaps.push(Math.round(core[i + 1].getBoundingClientRect().top - core[i].getBoundingClientRect().bottom));
            }
            return collapsedGaps;
          });
          assert(navGaps.length > 0 && navGaps.every(gap => gap >= 0 && gap <= 4), "Collapsed top-level nav rows must keep tight uniform spacing: " + JSON.stringify(navGaps));
        }
      }
      await page.goto(origin + "/a/acme?review=invite#invite=" + "f".repeat(64));
      const primary = '.single button.primary, [data-template="form"] button.aoa-btn--primary';
      await page.waitForSelector(primary); await pointer(primary); const hot=await style(primary);
      const contrast = await contrastOf(hot);
      if(!baseline && !phone) {
        await pointer(primary,"mousePressed"); const held=await style(primary);
        assert(await contrastOf(held)>=4.5, "pressed primary contrast");
        await page.cdp("Input.dispatchMouseEvent",{type:"mouseReleased",button:"left",clickCount:1,x:2,y:2});
        await page.keyboard.press("Tab");await page.keyboard.press("Shift+Tab");
        await page.focus(primary);
        assert((await style(primary)).outline!=="none","primary keyboard focus");
        await pointer(primary);
      }
      assert(contrast>=4.5,"hovered invite contrast " + contrast);await snapshot("invite-hover",width,theme);
      await page.click(primary); await page.waitForFunction(s=>document.querySelector(s)?.disabled,primary); await wait(180); const pending=await style(primary);
      assert(pending.disabled&&pending.bg===disabled.bg&&pending.fg===disabled.fg,"shared disabled paint "+JSON.stringify({disabled,pending}));
      await snapshot("invite-disabled",width,theme);
      await page.waitForSelector('[role="alert"]');
      await page.click('button:has-text("返回工作台")');
      if (!baseline) {
        await page.goto(origin+"/a/acme/works?status=open");
        await checkWorkRows(2);
        await page.waitForSelector('main h1:text-is("正在进行的工作")');
        assert(await page.evaluate(() => [...document.querySelectorAll(".works-results .template-row-status")].every(el => !el.textContent)),
          "Calm open work rows omit state words");
        assert(await page.evaluate(() => [...document.querySelectorAll(".works-results time")].every(el => el.title === el.textContent && !el.title.includes("/"))),
          "Work timestamp labels match the visible calendar date");
        const cold = await directoryRequests();
        assert(cold.length === 3 && cold.includes("places?view=recent&limit=2") && cold.includes("badge") &&
          cold.includes("works?view=all&status=open"), "Cold work route reads the sidebar twice and the selected list once: " + cold);
        const privateReads = () => page.evaluate(() => performance.getEntriesByType("resource")
          .filter(entry => new URL(entry.name).pathname.endsWith("/works") && !new URL(entry.name).search).length);
        const privateBeforeFocus = await privateReads();
        await page.evaluate(() => {
          for (let i = 0; i < 12; i++) {
            window.dispatchEvent(new Event("focus"));
            document.dispatchEvent(new Event("visibilitychange"));
          }
        });
        await wait(80);
        assert((await directoryRequests()).length === cold.length && (await privateReads()) === privateBeforeFocus,
          "Repeated window focus and visibility changes reuse the current work list, recent places and badge");
        await page.click('[aria-label="工作筛选"] [role="tab"]:text-is("全部")');
        await checkWorkRows(5);
        const afterAll = await directoryRequests();
        assert(afterAll.length === cold.length + 1 && afterAll.at(-1) === "works?view=all", "The all tab needs one fresh list read");
        await page.waitForSelector('main h1:text-is("3 件事出了问题")');
        assert(await page.evaluate(() => !document.querySelector("main .aoa-rows__head") && !document.querySelector("main").textContent.includes("当前网页私聊 ·")), "Work scope must follow the data");
        if (!phone) {
          await page.waitForSelector('.aoa-sidebar [data-nav-count]');
          const worksChrome = await page.evaluate(() => {
            const el = document.querySelector(".aoa-sidebar [data-nav-count]");
            const style = getComputedStyle(el);
            const tabs = document.querySelector('main [aria-label="工作筛选"]')?.getBoundingClientRect();
            const source = document.querySelector('main .aoa-tabs-bar button[aria-label="按来源筛选"]')?.getBoundingClientRect();
            return {
              text: el.textContent,
              accent: style.backgroundColor !== "rgba(0, 0, 0, 0)",
              needs: el.classList.contains("aoa-badge--needs"),
              inlineSource: Boolean(tabs && source && Math.abs((tabs.top + tabs.height / 2) - (source.top + source.height / 2)) <= 6 && source.left >= tabs.right),
              hasStackedSegment: !!document.querySelector('main .aoa-seg'),
            };
          });
          assert(worksChrome.text === "3" && worksChrome.accent && worksChrome.needs && worksChrome.inlineSource && !worksChrome.hasStackedSegment,
            "Use the viewer's verified accent waiting badge and inline source filter on the tab row: " + JSON.stringify(worksChrome));
          const row = "main a.template-list-row:first-of-type";
          const rest = await style(row);
          await pointer(row);
          assert((await style(row)).bg !== rest.bg, "Work row must highlight on hover");
          await page.focus(row); await page.keyboard.press("Shift+Tab"); await page.keyboard.press("Tab");
          const insetFocus = await page.evaluate(s => {
            const el = document.querySelector(s), paint = getComputedStyle(el);
            return el.matches(":focus-visible") && paint.outlineStyle !== "none" && parseFloat(paint.outlineOffset) < 0;
          }, row);
          assert(insetFocus, "Work row must have an inset keyboard focus ring");
        }
        await page.click('[role="tab"]:has-text("出问题的")');
        await checkWorkRows(3);
        await page.waitForSelector('main h1:text-is("3 件事出了问题")');
        const afterIssues = await directoryRequests();
        assert(afterIssues.length === afterAll.length + 1 && afterIssues.at(-1) === "works?view=all&status=issues", "The issues tab needs one fresh list read");
        assert(await page.evaluate(() => [...document.querySelectorAll("main .works-results .status-word")].every(el => el.querySelector(".status-mark") && getComputedStyle(el).color === getComputedStyle(el.closest("main")).color)), "Only the work status mark carries attention colour");
        await page.click("main .works-results a:first-of-type");
        await page.waitForSelector('[data-template="detail"]');
        assert(await page.evaluate(() => {
          const panel = document.querySelector('[data-template="detail"]');
          const box = panel.getBoundingClientRect();
          const host = panel.closest("main.workspace")?.getBoundingClientRect() ?? { top: 0, bottom: innerHeight };
          return Math.abs(box.top - host.top) <= 2 && Math.abs(box.bottom - host.bottom) <= 2 && getComputedStyle(panel).boxShadow === "none";
        }), "The work panel occupies the full height without a shadow");
        await page.click('button:text-is("技术细节")');
        await page.waitForSelector(".detail-technical");
        if (!phone) {
          await page.click("main .works-results a:nth-of-type(2)");
          await page.waitForSelector('a.template-list-row[aria-current="true"]:has-text("跑一下")');
          await page.waitForSelector('button:text-is("技术细节")');
          assert(!await page.evaluate(() => !!document.querySelector(".detail-technical")), "A different run has its own technical disclosure");
        }
        await page.keyboard.press("Escape");
        await page.waitForFunction(title => document.activeElement?.matches("a.template-list-row") &&
          document.activeElement.textContent.includes(title), phone ? "把结果" : "跑一下");
        if(phone) {
          await checkEdges('[aria-label="工作筛选"] [role="tab"]');
          await checkEdges('main .aoa-tabs-bar button[aria-label="按来源筛选"]');
          await snapshot('coarse-scope',width,theme);
        }
        if(!phone) {
          await page.goto(origin+"/a/acme/works/00000000-0000-4000-8000-000000000009");
          const row='.bench .scrubber button[aria-pressed="true"]';
          await page.waitForSelector(row);const selected=await style(row);
          await checkMainColors();
          await pointer(row);assert((await style(row)).bg===selected.bg,"pressed Action must not lighten on hover");
          await pointer(row,"mousePressed");assert((await style(row)).bg===selected.bg,"pressed Action must keep its fill while held");
          await pointer(row,"mouseReleased");
          await snapshot("pressed-action",width,theme);
          const icon=await style('.scrubber .aoa-iconbtn:disabled');assert(icon.bg==="rgba(0, 0, 0, 0)","disabled icon should remain unfilled");
        }
        await page.goto(origin+"/a/acme/works/00000000-0000-4000-8000-000000000099");
        await page.waitForSelector('main h1:has-text("找不到这件工作")');
        await checkMainColors();
        assert(await page.evaluate(() => ![...document.querySelectorAll("main button")].some(b => b.textContent === "重试")), "Missing work must not offer retry");
        await checkFidelity(phone);
      }
      if (!baseline) await checkLongGroupRows(width, theme);
      console.log(width,theme,{contrast,linkWraps:wraps,icon:enabled.icon,hit:enabled.hit});
    }
    if (!baseline) await checkSigninHorizon();
  } finally { await task.finish({keep:[]}); }
}
try {
  const origin="http://127.0.0.1:"+server.address().port;
  const child=spawn("ego-browser",["nodejs"],{stdio:["pipe","inherit","inherit"]});
  child.stdin.end(walk.toString()+"\nawait walk("+[origin,captures??null,process.argv[4]==="baseline",detailNames].map(value=>JSON.stringify(value)).join(",")+");");
  process.exitCode=await new Promise((resolve,reject)=>{child.on("error",reject);child.on("exit",code=>resolve(code??1));});
} finally { server.closeAllConnections();server.close(); }
