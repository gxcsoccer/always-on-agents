import { env, exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { expect, it, vi } from "vitest";
import { call, message } from "./helpers";
import { BrainStore } from "../src/brain/store";
import { mayStopTurn } from "../src/brain/turn-stops";
import { registry } from "../src/registry";
import type { Env } from "../src/env";

const asker = {issuer:"fixture",realm:"org",subject:"asker"};
const other = {...asker,subject:"other"};
const chat = {kind:"chat",entry:asker} as const;

it("requires authority for all inputs and the workflow owner's independent control check", () => {
  expect(mayStopTurn({entry:asker},[chat],true,false,false)).toBe(true);
  expect(mayStopTurn({entry:asker},[chat,{...chat,entry:other}],true,false,false)).toBe(false);
  expect(mayStopTurn({entry:other},[chat],true,false,false)).toBe(false);
  expect(mayStopTurn({entry:other},[chat],false,true,false)).toBe(true);
  const workflow = {kind:"workflow",entry:asker} as const;
  expect(mayStopTurn({entry:other},[workflow],false,true,false)).toBe(true);
  expect(mayStopTurn({entry:asker},[workflow],true,false,false)).toBe(false);
  expect(mayStopTurn({entry:other},[],false,true,false)).toBe(false);
  const event = {kind:"event",entry:asker} as const;
  expect(mayStopTurn({entry:asker},[chat,event],true,false,true)).toBe(false);
  expect(mayStopTurn({entry:other},[chat,event,workflow],false,true,false)).toBe(true);
  expect(mayStopTurn({entry:other},[workflow],true,false,true)).toBe(true);
  expect(mayStopTurn({entry:asker},[{kind:"timer",entry:asker}],true,false,false)).toBe(true);
});

it("atomically fences only this turn and resumes outstanding cancellations across disable and restart", async () => {
  const brain = env.BRAIN.getByName("fixture:user:"+crypto.randomUUID());
  await runInDurableObject(brain,async (_brain,state) => {
    const store = new BrainStore(state,"record");
    const db = store.sql;
    const turns = store.turns!;
    const id = turns.admit("fixture","source",chat,10,"deciding");
    for (const run of ["owned","independent"]) db.exec("INSERT INTO runs(id,session_id,status,started_at) VALUES(?,'session','running',0)",run);
    turns.link("run","owned",id);
    store.setMeta("active_run","owned");
    db.exec("INSERT INTO tasks(id,op_id,worker,title,brief,session_key,status,created_at,updated_at) VALUES('worker','call','fixture','title','brief','chat','running',0,0)");
    turns.link("task","worker",id);
    for (const [key,run,started] of [["not sent","owned",0],["on wire","owned",1],["outside","independent",0]] as const)
      db.exec("INSERT INTO outbox(idem,run_id,target,text,next_at,created_at,started,uncertain) VALUES(?,?,'{}','message',0,0,?,?)",key,run,started,started);
    expect(store.stops.stop(id,3,{actor:asker},()=>{},()=>{})).toBe("stale");
    expect(store.stops.stop(id,1,{actor:asker},()=>{},()=>{})).toBe("stopped");
    expect(store.stops.stop(id,1,{actor:other},()=>{},()=>{})).toBe("stopped");
    expect(turns.get(id)).toMatchObject({revision:2,outcome:"stopped",subject:JSON.stringify(asker)});
    expect(store.meta("active_run")).toBeUndefined();
    expect(store.rows("SELECT id,status FROM runs ORDER BY id")).toEqual([{id:"independent",status:"running"},{id:"owned",status:"done"}]);
    expect(store.rows("SELECT idem,status FROM outbox ORDER BY id")).toEqual([{idem:"not sent",status:"withdrawn"},{idem:"on wire",status:"unverified"},{idem:"outside",status:"pending"}]);
    const restored = new BrainStore(state,"off");
    expect(restored.stops.fenced("task","worker")).toBe(true);
    expect(restored.stops.fenced("run","independent")).toBe(false);
    await restored.stops.settle(async () => { throw Error("lost acknowledgement"); });
    expect(restored.stops.nextWakeAt()).toBeGreaterThan(Date.now());
    db.exec("UPDATE turn_stop_tasks SET next_at=0");
    const cancelled: string[] = [];
    await restored.stops.settle(async (_session,task)=>{cancelled.push(task);});
    await restored.stops.settle(async ()=>{throw Error("already settled");});
    expect(cancelled).toEqual(["worker"]);
    expect(restored.stops.nextWakeAt()).toBeNull();
  });
});

it.runIf(env.RUN_OUTCOMES === "record")("discards a model result arriving after the stop without claiming its send", async () => {
  const tenant = "race-" + crypto.randomUUID().slice(0,8);
  const db = registry(env as unknown as Env);
  await db.createTenant(tenant,"Fixture");
  await db.setConnectorAdmins(tenant,[other]);
  const stub = env.BRAIN.getByName(tenant+":user:asker");
  await stub.ingest(message("Please reply"));
  await runInDurableObject(stub,async (brain,state) => {
    const id = state.storage.sql.exec<{id:string}>("SELECT id FROM turn_runs").one().id;
    let calls = 0;
    vi.stubGlobal("fetch",async () => {
      calls++;
      const viewer = {tenant,entry:other,role:"agentAdmin" as const};
      const current = await brain.readTurnPanel(id,viewer);
      expect(current?.outcome).toBe("deciding");
      expect((await brain.stopTurn(id,viewer,current!.revision))?.panel.outcome).toBe("stopped");
      return Response.json({status:"completed",output:[call("send_message",{text:"late send"})],usage:{total_tokens:1}});
    });
    try { await brain.alarm(); } finally { vi.unstubAllGlobals(); }
    expect(calls).toBe(1);
    expect(state.storage.sql.exec("SELECT idem FROM outbox").toArray()).toEqual([]);
    expect(state.storage.sql.exec("SELECT outcome FROM turn_runs WHERE id=?",id).one().outcome).toBe("stopped");
  });
});

it.runIf(env.RUN_OUTCOMES === "record")("revalidates the actual allowlisted actor on stop and on replay", async () => {
  const tenant = "stop-" + crypto.randomUUID().slice(0,8);
  const db = registry(env as unknown as Env);
  const {api_key} = await db.createTenant(tenant,"Fixture");
  const scope = tenant+":chat:place";
  const id = await runInDurableObject(env.BRAIN.getByName(scope),(_brain,state) => new BrainStore(state,"record").turns!.admit("fixture","source",chat,Date.now()));
  const request = (entry:typeof asker, rev:number, admin=false) => exports.default.fetch(new Request(
    "https://example.test/v1/agents/"+tenant+"/runs/"+id+"/stop?scope="+encodeURIComponent(scope),
    {method:"POST",headers:{authorization:"Bearer "+api_key,"content-type":"application/json","X-Aoa-Viewer":JSON.stringify({entry,viewerRole:admin?"agentAdmin":"member"})},body:JSON.stringify({expected_revision:rev})}));
  expect((await request(other,1)).status).toBe(404);
  await db.setConnectorAdmins(tenant,[other]);
  expect((await request(other,9,true)).status).toBe(409);
  const first = await request(other,1,true);
  expect(first.status).toBe(200);
  expect(await first.json()).toMatchObject({outcome:"stopped",revision:2,stopped_by:{ref:"self"}});
  expect((await request(other,1,true)).status).toBe(200);
  await db.setConnectorAdmins(tenant,[]);
  expect((await request(other,1,true)).status).toBe(403);
});

it.runIf(env.RUN_OUTCOMES === "record")("withdraws the worker operation in its repository before taking a late card or text decision", async () => {
  const tenant = "op-stop-" + crypto.randomUUID().slice(0,8);
  const db = registry(env as unknown as Env);
  await db.createTenant(tenant,"Fixture");
  await db.setConnectorAdmins(tenant,[asker]);
  const scope = tenant+":user:asker";
  const home = env.BRAIN.getByName(scope);
  const repoName = "fixture/project";
  const repo = env.BRAIN.getByName(tenant+":repo:"+repoName);
  const operation = crypto.randomUUID();
  const work = crypto.randomUUID();
  const proposal = JSON.stringify({repo:repoName,origin:{brain:scope,task:work,run:"fixture-run"}});
  const expires = Date.now()+60_000;
  const turn = await runInDurableObject(home, (_brain,state) => {
    const store = new BrainStore(state,"record");
    const turns = store.turns!;
    const turn = turns.admit("run","fixture-run",chat,Date.now(),"executing");
    turns.link("task",work,turn);
    store.sql.exec("INSERT INTO tasks(id,op_id,worker,title,brief,session_key,status,created_at,updated_at) VALUES(?,'fixture','sandbox','test','test','here','running',0,0)",work);
    store.sql.exec("INSERT INTO github_operation_origins VALUES(?,?,?)",operation,proposal,expires);
    return turn;
  });
  await runInDurableObject(repo,(_brain,state) => {
    state.storage.sql.exec("INSERT INTO github_operations(id,repo_id,number,proposal,phase,created,expires) VALUES(?,1,1,?,'pending',0,?)",operation,proposal,expires);
  });
  expect(await repo.githubOperationPhase(operation)).toBe("pending");
  const stopped = await home.stopTurn(turn,{tenant,entry:asker,role:"agentAdmin"},1);
  expect(stopped?.panel.outcome).toBe("stopped");
  const input = {id:operation,brain:scope,session:"here",org:"fixture",app:"app",person:"asker",event:"card"};
  expect(await repo.githubOperationDecision({...input,button:"approve"})).toBe("closed");
  expect(await repo.githubOperationDecision({...input,event:"words",words:"同意"})).toBe("closed");
  expect(await repo.githubOperationPhase(operation)).toBe("withdrawn");
  await runInDurableObject(repo,(_brain,state) => {
    expect(state.storage.sql.exec("SELECT * FROM github_operation_inputs").toArray()).toEqual([]);
  });
});

it.runIf(env.RUN_OUTCOMES === "record")("reports the recorded receipt once when a claimed worker operation finishes after a stop", async () => {
  const tenant = "receipt-stop-" + crypto.randomUUID().slice(0,8);
  const db = registry(env as unknown as Env);
  await db.createTenant(tenant,"Fixture");
  await db.setConnectorAdmins(tenant,[asker]);
  const app = "cli_" + tenant.replaceAll("-","_");
  await db.setFeishuApp(tenant,{app_id:app,app_secret:"fixture",bot_open_id:"ou_bot",transport:"long_connection"});
  const scope = tenant + ":user:asker";
  const home = env.BRAIN.getByName(scope);
  const repoName = "fixture/project";
  const repo = env.BRAIN.getByName(tenant + ":repo:" + repoName);
  const id = crypto.randomUUID(), work = crypto.randomUUID();
  const expires = Date.now() + 60_000;
  const request = {id, repo:repoName, repoId:1, number:1, op:{kind:"merge",id:1},
    origin:{brain:scope, task:work, run:"run", session:"here", person:"asker", app, org:"fixture", call:"merge", basis:[], target:{connector:"console",address:{}}}};
  const turn = await runInDurableObject(home, (_brain,state) => {
    const store = new BrainStore(state,"record");
    const turn = store.turns!.admit("run","run",chat,Date.now(),"executing");
    store.turns!.link("task",work,turn);
    store.sql.exec("INSERT INTO github_operation_origins VALUES(?,?,?)",id,JSON.stringify(request),expires);
    return turn;
  });
  await runInDurableObject(repo, (_brain,state) => {
    state.storage.sql.exec("INSERT INTO github_operations(id,repo_id,number,proposal,phase,created,expires) VALUES(?,1,1,?,'claimed',0,?)",id,JSON.stringify(request),expires);
    state.storage.sql.exec("INSERT INTO github_operation_jobs(id,nonce,ticket,due) VALUES(?,'claim',?,?)",id,JSON.stringify({until:expires}),expires);
  });
  expect((await home.stopTurn(turn,{tenant,entry:asker,role:"agentAdmin"},1))?.panel.outcome).toBe("stopped");
  expect(await repo.githubOperationPhase(id)).toBe("claimed");
  await runInDurableObject(repo,async (brain,state) => {
    const receipt = {state:"done", why:"fixture provider accepted", oid:"1".repeat(40)};
    state.storage.sql.exec("UPDATE github_operation_jobs SET result=?,due=0 WHERE id=?",JSON.stringify(receipt),id);
    vi.stubGlobal("fetch", async (url: string | URL | Request) => {
      if (String(url).endsWith("/repos/" + repoName)) return Response.json({id:1,private:false});
      throw Error("unexpected fixture request");
    });
    try {
      await brain.alarm();
      expect(state.storage.sql.exec("SELECT delivered FROM github_operation_jobs WHERE id=?",id).one().delivered).toBe(1);
      // Redelivery of the same persisted receipt is idempotent at the origin.
      state.storage.sql.exec("UPDATE github_operation_jobs SET delivered=0,due=0 WHERE id=?",id);
      await brain.alarm();
    } finally { vi.unstubAllGlobals(); }
  });
  await runInDurableObject(home, (_brain,state) => {
    const rows = state.storage.sql.exec("SELECT target,text FROM outbox WHERE idem=?",id+":result").toArray();
    expect(rows).toEqual([{target:JSON.stringify(request.origin.target),text:repoName + " #1 · 操作已完成 · 合并无法撤销。 · " + "1".repeat(40)}]);
    expect(state.storage.sql.exec("SELECT outcome FROM turn_runs WHERE id=?",turn).one().outcome).toBe("stopped");
  });
});
