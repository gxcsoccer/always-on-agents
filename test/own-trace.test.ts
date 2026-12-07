import { env, exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import { TurnRuns } from "../src/brain/turn-runs";

// A tenant with no channel-directory pilot at all: the group technical view is off here.
const tenant = "own-trace";
const reg = env.REGISTRY.getByName("global");
const owner = { issuer: "web", realm: tenant, subject: "web/owner" };
const other = { issuer: "web", realm: tenant, subject: "web/other" };

async function setup() {
  const { api_key } = await reg.createTenant(tenant, "Own trace");
  await runInDurableObject(reg, (_i, s) => {
    for (const [sub, person] of [["s-owner", owner.subject], ["s-other", other.subject]]) {
      s.storage.sql.exec("INSERT OR REPLACE INTO web_accounts VALUES(?,?,?)", sub, person, sub + "@example.test");
      s.storage.sql.exec("INSERT OR REPLACE INTO web_members(tenant,sub,role) VALUES(?,?,'member')", tenant, sub);
    }
  });
  // The other member is also an agent admin: admin rights do not open someone else's private content.
  await reg.setConnectorAdmins(tenant, [other]);
  return (path: string, entry: typeof owner, role: "member" | "agentAdmin" = "member") =>
    exports.default.fetch(new Request("https://agent.test/v1/agents/" + tenant + "/" + path, {
      headers: { Authorization: "Bearer " + api_key, "X-Aoa-Viewer": JSON.stringify({ entry, viewerRole: role }) },
    }));
}

/** One finished turn with one model step and what went into and came out of it. */
async function turn(scope: string, entry: typeof owner | null) {
  return runInDurableObject(env.BRAIN.getByName(scope), (_i, s) => {
    const turns = new TurnRuns(s.storage.sql), now = Date.now(), run = "run-" + crypto.randomUUID();
    const id = turns.admit("test", crypto.randomUUID(), { kind: "chat", entry }, now, "deciding");
    turns.start(id, "accepted", "inbound", "receive", now);
    turns.end(id, "accepted", now);
    turns.link("run", run, id);
    const key = "model:" + run + ":0:1";
    turns.begin(run, key, { name: "chat m", operation: "chat", kind: "client", started: now, attributes: { "gen_ai.request.model": "m" } });
    turns.keep(run, key, "input", { input: [{ role: "user", content: "my own words" }] });
    turns.keep(run, key, "output", [{ type: "function_call", name: "send_message" }]);
    turns.close(run, key, now + 5, { attributes: { "gen_ai.usage.input_tokens": 3, "gen_ai.usage.output_tokens": 2, "aoa.disposition": "done" } });
    turns.clear(run);
    return id;
  });
}

it.runIf(env.RUN_OUTCOMES === "record")("offers a person's own private turn its technical view without the group pilot, to that person only", async () => {
  const request = await setup();
  const scope = tenant + ":user:" + owner.subject;
  const id = await turn(scope, owner);
  const path = "runs/" + id + "?scope=" + encodeURIComponent(scope);
  const panel = await (await request(path, owner)).json<{ technical_detail?: { ref: string } }>();
  expect(panel.technical_detail).toBeDefined();
  const ref = panel.technical_detail!.ref.split("/agents/" + tenant + "/")[1];
  const detail = await request(ref, owner);
  expect(detail.status).toBe(200);
  const steps = (await detail.json<{ steps: { span_id: string; title: string }[] }>()).steps;
  const thought = steps.find((step) => step.title === "思考")!;
  const part = (who: typeof owner, role: "member" | "agentAdmin" = "member") =>
    request(ref + "&" + new URLSearchParams({ span: thought.span_id, part: "input", offset: "0" }), who, role);
  const piece = await part(owner);
  expect(piece.status).toBe(200);
  expect((await piece.json<{ text: string }>()).text).toContain("my own words");
  // Another member, or an admin, is not offered it, and the technical reads miss for them.
  expect((await request(ref, other)).status).toBe(404);
  expect((await part(other)).status).toBe(404);
  expect((await request(ref, other, "agentAdmin")).status).toBe(404);
  expect((await part(other, "agentAdmin")).status).toBe(404);
  const adminPanel = await request(path, other, "agentAdmin");
  expect(adminPanel.status).toBe(200);
  expect(await adminPanel.json()).not.toHaveProperty("technical_detail");
  // What the step rests on still decides: kept to one person, the content is no longer shown.
  await runInDurableObject(env.BRAIN.getByName(scope), (_i, s) =>
    s.storage.sql.exec("INSERT INTO outbox(idem,run_id,target,text,private,next_at,created_at) SELECT 'msg:kept',value,'{}','',1,0,0 FROM (SELECT source AS value FROM turn_origins WHERE kind='run' AND turn=?)", id));
  expect(await (await part(owner)).json()).toEqual({ withheld: "private" });
});

it.runIf(env.RUN_OUTCOMES === "record")("keeps a group turn's technical view behind the group pilot", async () => {
  const request = await setup();
  const scope = tenant + ":chat:oc_own_trace";
  const id = await turn(scope, owner);
  const path = "runs/" + id + "?scope=" + encodeURIComponent(scope);
  const panel = await request(path, owner);
  if (panel.status === 200) expect(await panel.json()).not.toHaveProperty("technical_detail");
  expect((await request("runs/" + id + "/technical?scope=" + encodeURIComponent(scope), owner)).status).toBe(404);
});

it.runIf(env.RUN_OUTCOMES === "record")("gives a removed former owner no technical view of their old private turn", async () => {
  const request = await setup();
  const scope = tenant + ":user:" + owner.subject;
  const id = await turn(scope, owner);
  const ref = "runs/" + id + "/technical?scope=" + encodeURIComponent(scope);
  const detail = await (await request(ref, owner)).json<{ steps: { span_id: string; title: string }[] }>();
  const span = detail.steps.find((step) => step.title === "思考")!.span_id;
  const part = () => request(ref + "&" + new URLSearchParams({ span, part: "input", offset: "0" }), owner);
  expect((await part()).status).toBe(200);
  // Removed from the tenant: the conversation is still theirs by name, but they are no longer a member here.
  await runInDurableObject(reg, (_i, s) => s.storage.sql.exec("DELETE FROM web_members WHERE tenant=? AND sub='s-owner'", tenant));
  expect((await request(ref, owner)).status).toBe(404);
  expect((await part()).status).toBe(404);
});

it.runIf(env.RUN_OUTCOMES === "record")("does not open a Feishu private turn to a web viewer through a linked Feishu identity", async () => {
  // Through the route, a server credential's viewer carries no link; a web session's can. So this is asked of the Brain directly,
  // with the link a web session would carry. In a private conversation the Brain does not take a link as ownership at all
  // (links extend group views only), so neither the DM's own person nor anyone else reaches its technical view from the web.
  const realm = JSON.stringify(["cli_own_trace", "org"]);
  const person = { issuer: "feishu", realm, subject: "ou_dm_person" };
  const stranger = { issuer: "feishu", realm, subject: "ou_someone_else" };
  const scope = tenant + ":user:" + person.subject;
  const id = await turn(scope, person);
  const brain = env.BRAIN.getByName(scope);
  const ref = "/v1/agents/" + tenant + "/runs/" + id + "/technical?scope=" + encodeURIComponent(scope);
  const span = await runInDurableObject(brain, (_i, s) =>
    s.storage.sql.exec<{ id: string }>("SELECT span_id AS id FROM spans WHERE turn_id=? AND operation='chat' LIMIT 1", id).one().id);
  // The step and its kept input are there to be read.
  expect(await runInDurableObject(brain, (_i, s) => new TurnRuns(s.storage.sql).part(id, span, "input", 0))).toMatchObject({ text: expect.stringContaining("my own words") });
  for (const linked of [person, stranger]) {
    const viewer = { tenant, entry: owner, linked: { entry: linked, generation: 1 }, role: "member" as const };
    const panel = await brain.readTurnPanel(id, viewer, ref, true);
    expect(panel?.technical_detail).toBeUndefined();
    expect(await brain.readStepPart(id, viewer, ref, span, "input", 0)).toBeNull();
  }
});
