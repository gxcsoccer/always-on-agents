import { env, exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import { BrainStore } from "../src/brain/store";
import { mayStopTurn } from "../src/brain/turn-stops";
import { registry } from "../src/registry";
import type { Env } from "../src/env";

const asker = {issuer:"fixture",realm:"org",subject:"asker"};
const other = {...asker,subject:"other"};
const chat = {kind:"chat",entry:asker} as const;

it("requires authority for all inputs and the workflow owner's independent control check", () => {
  expect(mayStopTurn(asker,[chat],true,false,false)).toBe(true);
  expect(mayStopTurn(asker,[chat,{...chat,entry:other}],true,false,false)).toBe(false);
  expect(mayStopTurn(other,[chat],true,false,false)).toBe(false);
  expect(mayStopTurn(other,[chat],false,true,false)).toBe(true);
  const workflow = {kind:"workflow",entry:asker} as const;
  expect(mayStopTurn(other,[workflow],false,true,false)).toBe(false);
  expect(mayStopTurn(other,[workflow],true,false,true)).toBe(true);
  expect(mayStopTurn(asker,[{kind:"timer",entry:asker}],true,false,false)).toBe(true);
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
    expect(store.stops.stop(id,3,asker,()=>{})).toBe("stale");
    expect(store.stops.stop(id,1,asker,()=>{})).toBe("stopped");
    expect(store.stops.stop(id,1,other,()=>{})).toBe("stopped");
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
