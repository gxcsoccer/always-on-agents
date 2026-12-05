import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { offered, PUBLIC, rowsOf, setupGithubWorld, someone, useGithubInstallation, world } from "./github-world";
import { call, model, modelCalls, say } from "./helpers";

describe("Feishu workflow conversations", () => {
  beforeEach(setupGithubWorld);
  useGithubInstallation("77");
  afterEach(() => vi.unstubAllGlobals());

  it("offers the configured tool and binds a natural reply to the delivered preview", async () => {
    const chat = someone().at();
    const enabled = ["shadow", "dispatch"].includes(env.TEAM_WORKFLOWS ?? "");
    if (!enabled) {
      model.replies([say("")]);
      await chat.saysViaFeishu("Create a release notes workflow.");
      expect(offered(modelCalls[0])).not.toContain("team_workflow");
      expect(await rowsOf(chat.stub, "SELECT name FROM sqlite_master WHERE name LIKE 'workflow_chat_%'")).toEqual([]);
      return;
    }
    const mark = "Summarize the release changes.";
    const repository = world.repos.get(PUBLIC)!;
    world.readHook = path => path === "/repos/" + PUBLIC ? Response.json({id:repository.id,full_name:PUBLIC,private:false,visibility:"public"}) : undefined;
    model.replies([call("team_workflow", {operation:"create",workflowName:"Monday notes",playbook:"releaseNotes",
      repository:PUBLIC,markdown:mark,events:[],schedule:"0 9 * * 1",timeZone:"Asia/Shanghai",stopWhen:"after release",tools:["github_read"],language:"en"})], [say("")]);
    await chat.saysViaFeishu("Create Monday notes for this repository and show me the preview.");
    expect(offered(modelCalls[0])).toContain("team_workflow");
    expect(chat.heard().filter(s=>s.includes(mark))).toHaveLength(1);
    const [delivery] = await rowsOf(chat.stub, "SELECT status,json_extract(receipt,'$.subject') AS subject FROM outbox WHERE idem LIKE 'workflow-preview:%'");
    expect(delivery.status).toBe("sent");
    expect(delivery.subject).toMatch(/^feishu:message:/);
    model.replies([call("team_workflow", {operation:"answer"})], [say("")]);
    await chat.saysViaFeishu("ok", delivery.subject.slice("feishu:message:".length));
    const definitions = await rowsOf(chat.stub, "SELECT json_extract(value,'$.active.generation') AS generation FROM team_workflows WHERE kind='definition'");
    expect(definitions).toEqual([{generation:1}]);
    expect(chat.cards()).toEqual([]);
  });
});

