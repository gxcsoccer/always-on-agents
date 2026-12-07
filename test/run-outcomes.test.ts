import { env, exports } from "cloudflare:workers";
import { registry } from "../src/registry";
import type { Env } from "../src/env";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { WorkflowQueue } from "../src/brain/workflow-queue";
import { BrainStore } from "../src/brain/store";
import { PART_LIMIT, TurnRuns, purgeTurnRecords } from "../src/brain/turn-runs";
import { canTransition, outcomeReasons, runOutcomes, type RunOutcome } from "../src/run-panel";
import { runPanelRoute } from "../src/run-panel-route";

const workflow = {kind:"workflow",entry:null} as const;
function withStorage(test: (state: DurableObjectState) => void | Promise<void>) {
  return runInDurableObject(env.BRAIN.getByName("fixture:user:"+crypto.randomUUID()),async (_brain,state) => test(state));
}

describe("persisted turn outcomes", () => {
  it("permits exactly the documented transitions and restores only a proved checkpoint", () => {
    const active = ["queued","deciding","executing","paused","waiting_confirmation","waiting_grant"];
    const settle = ["delivered","delivery_unconfirmed","partial","execution_error","send_failed","no_reply","incomplete","ineligible","no_change","nothing_to_report"];
    const allowed: Partial<Record<RunOutcome,string[]>> = {
      queued:["deciding","merged","paused"], deciding:["executing","waiting_grant","waiting_confirmation","paused",...settle,"resumed"],
      executing:["deciding","waiting_grant","waiting_confirmation","paused",...settle,"resumed"],
      waiting_grant:["deciding","paused","expired"], waiting_confirmation:["deciding","paused","expired"],
      delivered:["answered"], delivery_unconfirmed:["delivered","send_failed"],
      unknown:[...settle,"merged","expired"],
    };
    for (const from of runOutcomes) for (const to of runOutcomes) {
      const expected = from !== to && (allowed[from]?.includes(to) || active.includes(from) && ["unknown","stopped"].includes(to));
      expect(canTransition(from,to),from+" → "+to).toBe(!!expected);
    }
    expect(canTransition("paused","executing","executing")).toBe(true);
    expect(canTransition("paused","deciding","executing")).toBe(false);
    expect(canTransition("unknown","deciding")).toBe(false);
    expect(canTransition("unknown","deciding","deciding")).toBe(true);
    expect(Object.keys(outcomeReasons).sort()).toEqual([...runOutcomes].sort());
  });

  it("replays input and merge decisions and returns a panel without captured steps", () => withStorage(state => {
    const turns = new TurnRuns(state.storage.sql);
    const now = Date.now();
    const a = turns.admit("inbound","a",workflow,now);
    const b = turns.admit("inbound","b",workflow,now+1);
    expect(turns.admit("inbound","a",workflow,now+2)).toBe(a);
    turns.merge(b,a);
    turns.merge(b,a);
    expect(turns.get(b)).toMatchObject({outcome:"merged",merged_into:a,revision:2});
    expect(turns.decide(a,"deciding","input_admitted")).toBe(true);
    expect(turns.decide(a,"delivered","question_shown")).toBe(false);
    expect(turns.decide(a,"delivery_unconfirmed","receipt_missing")).toBe(true);
    expect(turns.decide(a,"delivered","channel_accepted")).toBe(true);
    expect(turns.decide(a,"executing","task_accepted")).toBe(false);
    const persisted = new TurnRuns(state.storage.sql);
    const panel = persisted.panel(persisted.get(a)!,true,false,{entry:null});
    expect(panel).toMatchObject({outcome:"delivered",reason_code:"channel_accepted",steps:[],deliveries:[],subject:null,root_trace_id:null,can:{stop:false}});
  }));

  it("keeps a step's content without picture bytes, shows it only once its run is clear, and reads it by characters", () => withStorage(state => {
    const db = state.storage.sql, turns = new TurnRuns(db), now = Date.now();
    const id = turns.admit("run","r1",workflow,now);
    turns.begin("r1","model:r1:0:1",{name:"chat m",operation:"chat",kind:"client",started:now,attributes:{}});
    // Each 🙂 is one character to the database and two to JavaScript; a piece never ends in half of one.
    turns.keep("r1","model:r1:0:1","input",{input:[{role:"user",content:[{type:"input_image",image_url:"data:image/png;base64,AAAA"},{type:"input_text",text:"🙂".repeat(PART_LIMIT + 10)}]}]});
    turns.keep("r1","model:r1:0:1","output","done");
    const span = db.exec<{span_id:string}>("SELECT span_id FROM spans WHERE attempt_key='model:r1:0:1'").one().span_id;
    // Under way: nothing is shown yet.
    expect(turns.part(id,span,"input",0)).toBeUndefined();
    expect(turns.details(id).get(span)).toEqual({withheld:"unsettled"});
    turns.clear("r1");
    const first = turns.part(id,span,"input",0)!;
    expect(first.text).not.toContain("base64");
    expect(first.text).toContain("not kept");
    expect(first).toMatchObject({offset:0,next:PART_LIMIT,truncated:false});
    expect([...first.text]).toHaveLength(PART_LIMIT);
    expect(first.text.at(-1)).not.toMatch(/[\uD800-\uDBFF]/);
    const rest = turns.part(id,span,"input",first.next!)!;
    expect(rest).toMatchObject({offset:PART_LIMIT,next:null,total:first.total});
    expect(first.text + rest.text).toBe(db.exec<{body:string}>("SELECT body FROM span_content WHERE part='input'").one().body);
    expect(turns.details(id).get(span)).toEqual({input:{chars:first.total,truncated:false},output:{chars:4,truncated:false}});
    expect(turns.part(id,span,"input",1e9)).toMatchObject({text:"",next:null});
    // Withheld is final: a call coming back late keeps nothing, and clearing again does not undo it.
    turns.withhold("r1","outside");
    turns.keep("r1","model:r1:0:1","output","late");
    turns.clear("r1");
    expect(turns.part(id,span,"output",0)).toBeUndefined();
    expect(turns.details(id).get(span)).toEqual({withheld:"outside"});
    expect(db.exec("SELECT 1 FROM span_content").toArray()).toEqual([]);
  }));

  it("removes expired outcomes and spans using the native owners of live work", () => withStorage(state => {
    const db = state.storage.sql, turns = new TurnRuns(db);
    const now = Date.now(), old = now - 31 * 86_400_000, cutoff = now - 30 * 86_400_000;
    const stale = ["executing","waiting_confirmation","waiting_grant","paused"] as const;
    for (const outcome of stale) {
      const id = turns.admit("fixture",outcome,workflow,old);
      db.exec("UPDATE turn_runs SET outcome=? WHERE id=?",outcome,id);
      turns.start(id,"old","executor","work",old);
      turns.start(id,"late","receipt","send",now);
    }
    const live = turns.admit("run","active",workflow,old);
    const orphan = turns.admit("run","orphan",workflow,old);
    for (const key of ["active","orphan"])
      db.exec("INSERT INTO runs(id,session_id,status,started_at) VALUES(?,'s','running',?)",key,old);
    db.exec("INSERT OR REPLACE INTO meta(key,value) VALUES('active_run','active')");
    const task = turns.admit("task","child",workflow,old);
    db.exec(`INSERT INTO tasks(id,op_id,worker,title,brief,session_key,status,created_at,updated_at)
      VALUES('child','op','worker','task','brief','s','running',?,?)`,old,old);
    turns.start(live,"old","executor","work",old);
    turns.start(live,"recent","executor","work",now);
    const fresh = turns.admit("fixture","recent",workflow,now);
    turns.start(fresh,"retained","receipt","send",old);
    purgeTurnRecords(db,cutoff,now);
    for (const outcome of stale) expect(turns.from("fixture",outcome)).toBeUndefined();
    expect(turns.get(orphan)).toBeUndefined();
    for (const id of [live,task,fresh]) expect(turns.get(id)).toBeDefined();
    expect(db.exec("SELECT attempt_key FROM spans ORDER BY attempt_key").toArray()).toEqual([
      {attempt_key:"old"},{attempt_key:"recent"},{attempt_key:"retained"},
    ]);
    db.exec("UPDATE runs SET status='done' WHERE id='active'");
    db.exec("UPDATE tasks SET status='succeeded' WHERE id='child'");
    purgeTurnRecords(db,cutoff,now);
    expect(turns.get(live)).toBeUndefined();
    expect(turns.get(task)).toBeUndefined();
    expect(db.exec("SELECT attempt_key FROM spans").toArray()).toEqual([{attempt_key:"retained"}]);
  }));

  it("keeps unfinished deliveries, grant questions and merged inputs with an active batch", () => withStorage(state => {
    const db = state.storage.sql, turns = new TurnRuns(db);
    const now = Date.now(), old = now - 31 * 86_400_000, cutoff = now - 30 * 86_400_000;
    const noticeKey = JSON.stringify(["binding",1,"paused",""]);
    const questionKey = JSON.stringify(["binding",1,"confirm","attempt"]);
    const notice = turns.admit("workflow_lifecycle",noticeKey,workflow,old);
    const question = turns.admit("workflow_lifecycle",questionKey,workflow,old);
    const draft = turns.admit("outbox","draft",workflow,old);
    for (const idem of ["workflow-grant:"+noticeKey,"draft"])
      db.exec("INSERT INTO outbox(idem,target,text,status,next_at,created_at) VALUES(?,'{}','','draft',?,?)",idem,old,old);
    db.exec("INSERT INTO meta(key,value) VALUES('workflow-grant-prompt:binding',?)",
      JSON.stringify({idem:"workflow-grant:"+questionKey,expires:now+1000}));
    new WorkflowQueue(state.storage,"fixture","binding");
    db.exec("CREATE TABLE IF NOT EXISTS workflow_jobs(id TEXT PRIMARY KEY,generation INTEGER,source TEXT,config TEXT,started INTEGER)");
    db.exec("INSERT INTO workflow_jobs(id,generation,source,config,started) VALUES('binding',1,'{}','{}',?)",old);
    db.exec("INSERT INTO workflow_batches(id,binding,generation,state) VALUES('batch','binding',1,'sealed')");
    const parent = turns.admit("workflow","batch",workflow,old);
    const input = turns.admit("workflow_input",JSON.stringify(["binding","input"]),workflow,old);
    turns.merge(input,parent);
    db.exec("UPDATE turn_runs SET decided=? WHERE id=?",old,input);
    purgeTurnRecords(db,cutoff,now);
    for (const id of [draft,notice,question,parent,input]) expect(turns.get(id)).toBeDefined();
    db.exec("UPDATE workflow_batches SET state='done'");
    db.exec("UPDATE outbox SET status='sent'");
    purgeTurnRecords(db,cutoff,now+1001);
    for (const id of [draft,notice,question,parent,input]) expect(turns.get(id)).toBeUndefined();
  }));

  it("schedules a full 500-turn batch again in two minutes and keeps daily housekeeping separate", async () => {
    const stub = env.BRAIN.getByName("fixture:user:"+crypto.randomUUID());
    await runInDurableObject(stub, async (brain,state) => {
      const db = state.storage.sql;
      new TurnRuns(db);
      db.exec(`WITH RECURSIVE sequence(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM sequence WHERE i<502)
        INSERT INTO turn_runs(id,outcome,reason,started,decided,authority)
        SELECT 'old-'||i,'queued','input_queued',1,1,'{}' FROM sequence`);
      const start = Date.now();
      await brain.alarm();
      const daily = db.exec("SELECT value FROM meta WHERE key='housekeeping_at'").one().value;
      const followup = Number(db.exec("SELECT value FROM meta WHERE key='turn_purge_at'").one().value);
      expect(db.exec("SELECT count(*) AS n FROM turn_runs").one().n).toBe(2);
      expect(followup).toBeGreaterThanOrEqual(start + 120_000);
      expect(followup).toBeLessThanOrEqual(Date.now() + 120_000);
      expect(await state.storage.getAlarm()).toBe(followup);
      db.exec("UPDATE meta SET value='1' WHERE key='turn_purge_at'");
      await brain.alarm();
      expect(db.exec("SELECT count(*) AS n FROM turn_runs").one().n).toBe(0);
      expect(db.exec("SELECT value FROM meta WHERE key='turn_purge_at'").toArray()).toEqual([]);
      expect(db.exec("SELECT value FROM meta WHERE key='housekeeping_at'").one().value).toBe(daily);
    });
  });

  it.runIf(env.RUN_OUTCOMES !== "record")("purges existing records on a rollback alarm and leaves untouched scopes without capture tables", async () => {
    for (const recorded of [false,true]) {
      const stub = env.BRAIN.getByName("fixture:user:"+crypto.randomUUID());
      const old = Date.now()-31*86_400_000;
      await runInDurableObject(stub, async (brain,state) => {
        const store = new BrainStore(state,"off");
        expect(store.turns).toBeUndefined();
        if (recorded) {
          const turns = new TurnRuns(state.storage.sql);
          const id = turns.admit("fixture","old",workflow,old);
          turns.start(id,"old","executor","work",old);
        }
        await brain.alarm();
        const names = store.rows("SELECT name FROM sqlite_master WHERE name IN ('turn_runs','spans')");
        expect(names).toHaveLength(recorded ? 2 : 0);
        if (recorded) {
          expect(store.rows("SELECT id FROM turn_runs")).toEqual([]);
          expect(store.rows("SELECT span_id FROM spans")).toEqual([]);
        }
      });
    }
  });

  it("keeps a shown wait, timeout and native receipt independent from the selected viewer", () => withStorage(state => {
    const turns = new TurnRuns(state.storage.sql), now = Date.now();
    const member = {issuer:"example",realm:"scope",subject:"member"};
    const id = turns.admit("request","request",workflow,now,"deciding");
    turns.decide(id,"waiting_confirmation","question_shown",member,now+1000);
    turns.start(id,"question","receipt","send",now,"question");
    turns.end(id,"question",now+20,false,"accepted");
    const personal = turns.panel(turns.get(id)!,true,false,{entry:member});
    const trimmed = turns.panel(turns.get(id)!,false,false,{entry:null});
    expect(personal).toMatchObject({outcome:"waiting_confirmation",wait:{deadline_at:now+1000},subject:{kind:"person"},steps:[{duration_ms:20}],deliveries:[{receipt:{state:"accepted"}}]});
    expect(trimmed).toMatchObject({outcome:personal.outcome,revision:personal.revision,subject:null,steps:[],deliveries:[]});
    turns.decide(id,"expired","wait_deadline");
    expect(turns.decide(id,"deciding","wait_resumed")).toBe(false);
  }));

  it("recognizes the scoped linked owner in the requester, waiting and stopped person references", () => withStorage(state => {
    const turns = new TurnRuns(state.storage.sql);
    const member = {issuer:"feishu",realm:"tenant",subject:"member"};
    const web = {issuer:"web",realm:"tenant",subject:"account"};
    const audience = {entry:web,linked:{entry:member,generation:1}};
    const self = {label:"你",ref:"self"};
    const id = turns.admit("request","owner",{kind:"chat",entry:member},Date.now(),"deciding");
    turns.decide(id,"waiting_confirmation","question_shown",member);
    expect(turns.panel(turns.get(id)!,true,true,audience)).toMatchObject({
      requested_by:self,subject:{kind:"person",...self},wait:{on:self},
    });
    turns.decide(id,"stopped","authorized_stop",member);
    expect(turns.panel(turns.get(id)!,true,false,audience)).toMatchObject({stopped_by:self});
    expect(turns.panel(turns.get(id)!,false,false,{entry:web})).toMatchObject({requested_by:null,subject:null,stopped_by:null});
  }));

  it("closes a finished silent chat only when its remaining work has settled", () => withStorage(state => {
    const store = new BrainStore(state,"record"), turns = store.turns!;
    const id = turns.admit("run","chat",workflow,1,"deciding");
    store.sql.exec("INSERT INTO runs(id,session_id,status,started_at) VALUES ('chat','session','done',0)");
    store.sql.exec("INSERT INTO tasks(id,op_id,worker,title,brief,session_key,status,created_at,updated_at) VALUES('work','op','fixture','','','s','running',0,0)");
    turns.link("task","work",id);
    turns.settleChat("chat");
    expect(turns.get(id)?.outcome).toBe("deciding");
    store.sql.exec("UPDATE tasks SET status='succeeded' WHERE id='work'");
    turns.settleChat("chat");
    const final = turns.get(id)!;
    expect(final).toMatchObject({ outcome:"unknown",reason:"missing_evidence",ended:expect.any(Number) });
    expect(turns.panel(final,true,true,{entry:null}).can.stop).toBe(false);
    turns.settleChat("chat");
    expect(turns.get(id)?.revision).toBe(final.revision);
  }));

  it("refreshes a verified wait without counting a replay or choosing between ambiguous identities", () => withStorage(state => {
    const turns = new TurnRuns(state.storage.sql);
    const actor = {issuer:"fixture",realm:"a",subject:"member"};
    const turn = turns.admit("inbound","first",{kind:"chat",entry:actor},10);
    const other = turns.admit("inbound","second",{kind:"chat",entry:{...actor,realm:"b"}},11);
    turns.merge(other,turn);
    turns.decide(turn,"deciding","input_admitted");
    expect(turns.waitEntry(turn,actor.subject)).toBeNull();
    turns.decide(turn,"waiting_confirmation","question_shown",null,null);
    const initialRevision = turns.get(turn)!.revision;
    expect(turns.decide(turn,"waiting_confirmation","question_shown",actor,100)).toBe(true);
    expect(turns.get(turn)!.revision).toBe(initialRevision + 1);
    const revision = turns.get(turn)!.revision;
    expect(turns.decide(turn,"waiting_confirmation","question_shown",actor,100)).toBe(false);
    expect(turns.get(turn)!.revision).toBe(revision);
  }));

  it("retires a superseded pending input without merging it into the replacement", () => withStorage(state => {
    const store = new BrainStore(state,"record"), turns = store.turns!;
    const input = {source:"feed",source_id:"first",kind:"message",session_key:"s",principal:{kind:"human",id:"member",explicit:true},text:"old",supersedes:{key:"item",at:1,void:false}} as const;
    store.insertEvent(input);
    const first = turns.from("inbound",String(store.rows<{ id:number }>("SELECT id FROM inbox")[0].id))!;
    store.insertEvent({...input,source_id:"replacement",text:"current",supersedes:{...input.supersedes,at:2}});
    const final = turns.get(first)!;
    expect(final).toMatchObject({outcome:"unknown",reason:"missing_evidence",merged_into:null});
    expect(turns.panel(final,true,true,{entry:null}).can.stop).toBe(false);
    expect(store.rows("SELECT status FROM inbox ORDER BY id")).toEqual([{status:"dropped"},{status:"pending"}]);
  }));

  it.runIf(env.RUN_OUTCOMES === "record")("reads one authorized representation and rechecks access before a 304", async () => {
    const db = registry(env as unknown as Env);
    const tenant = "panel-" + crypto.randomUUID().slice(0,8);
    const {api_key} = await db.createTenant(tenant,"Fixture");
    const principal = {issuer:"fixture",realm:"realm",subject:"member"};
    await db.setConnectorAdmins(tenant,[principal]);
    const scope = tenant+":user:person";
    const id = await runInDurableObject(env.BRAIN.getByName(scope),(_brain,state) => {
      const turns = new TurnRuns(state.storage.sql);
      const id = turns.admit("fixture","receipt",workflow,Date.now(),"deciding");
      turns.decide(id,"delivered","channel_accepted");
      return id;
    });
    const url = "https://console.test/v1/agents/"+tenant+"/runs/"+id+"?scope="+encodeURIComponent(scope);
    const headers = {authorization:"Bearer "+api_key,"X-Aoa-Viewer":JSON.stringify({entry:principal,viewerRole:"agentAdmin"})};
    const request = (extra: Record<string,string> = {}) => exports.default.fetch(new Request(url,{headers:{...headers,...extra}}));
    const response = await request();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({outcome:"delivered",steps:[],subject:null});
    const etag = response.headers.get("etag")!;
    expect((await request({"If-None-Match":etag})).status).toBe(304);
    await db.setConnectorAdmins(tenant,[]);
    expect((await request({"If-None-Match":etag})).status).toBe(403);
  });

  it("keeps capture and the public read route inert when disabled", async () => {
    const reply = await runPanelRoute(new Request("https://example.invalid/"),{...env,RUN_OUTCOMES:"off"},"fixture","missing");
    expect(reply.status).toBe(404);
    await withStorage(state => {
      const store = new BrainStore(state,"off");
      const before = state.storage.sql.exec("SELECT name FROM sqlite_master ORDER BY name").toArray();
      const incoming = {source:"timer",source_id:"occurrence",kind:"timer",session_key:"test",principal:{kind:"timer" as const,id:"rule",explicit:false}};
      expect(store.insertEvent(incoming)).toBe(true);
      expect(store.insertEvent(incoming)).toBe(false);
      expect(store.rows("SELECT status FROM inbox WHERE source_id='occurrence'")).toEqual([{status:"pending"}]);
      expect(store.rows("SELECT COUNT(*) AS n FROM outbox")).toEqual([{n:0}]);
      expect(store.turns).toBeUndefined();
      expect(state.storage.sql.exec("SELECT name FROM sqlite_master ORDER BY name").toArray()).toEqual(before);
    });
  });
});
