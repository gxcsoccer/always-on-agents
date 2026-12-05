import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  offered,
  PUBLIC,
  TENANT,
  registry,
  rowsOf,
  setupGithubWorld,
  someone,
  useGithubInstallation,
  world,
} from "./github-world";
import { handleGithubWebhook } from "../src/connectors/github";
import { call, model, modelCalls, say, wake } from "./helpers";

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
    world.readHook = (path) =>
      path === "/app/installations/77"
        ? Response.json({ events: ["issues"], permissions: { issues: "read" } })
        : path === "/repos/" + PUBLIC
          ? Response.json({ id: repository.id, full_name: PUBLIC, private: false, visibility: "public" })
          : undefined;
    model.replies(
      [
        call("team_workflow", {
          operation: "create",
          workflowName: "Monday notes",
          playbook: "releaseNotes",
          repository: PUBLIC,
          markdown: mark,
          events: ["watch.issue"],
          schedule: "0 9 * * 1",
          timeZone: "Asia/Shanghai",
          stopWhen: "after release",
          tools: ["github_read"],
          language: "en",
        }),
      ],
      [say("")],
    );
    await chat.saysViaFeishu("Create Monday notes for this repository and show me the preview.");
    expect(offered(modelCalls[0])).toContain("team_workflow");
    expect(chat.heard().filter((s) => s.includes(mark))).toHaveLength(1);
    const [delivery] = await rowsOf(
      chat.stub,
      "SELECT status,json_extract(receipt,'$.subject') AS subject FROM outbox WHERE idem LIKE 'workflow-preview:%'",
    );
    expect(delivery.status).toBe("sent");
    expect(delivery.subject).toMatch(/^feishu:message:/);
    model.replies([call("team_workflow", { operation: "answer" })], [say(JSON.stringify({decision:"approve"}))], [say("")]);
    await chat.saysViaFeishu("ok", delivery.subject.slice("feishu:message:".length));
    const definitions = await rowsOf(
      chat.stub,
      "SELECT json_extract(value,'$.active.generation') AS generation FROM team_workflows WHERE kind='definition'",
    );
    expect(definitions).toEqual([{ generation: 1 }]);
    expect(chat.cards()).toEqual([]);
    if (env.TEAM_WORKFLOWS !== "dispatch") {
      expect(await rowsOf(chat.stub, "SELECT name FROM sqlite_master WHERE name='workflow_jobs'")).toEqual([]);
      return;
    }
    const secret = "workflow-fixture",
      now = new Date().toISOString();
    const body = JSON.stringify({
      action: "opened",
      installation: { id: 77 },
      repository: { id: repository.id, full_name: PUBLIC },
      issue: { id: 1707, number: 7, created_at: now, body: "Webhook text must stay outside the workflow model input." },
    });
    const enc = new TextEncoder(),
      key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
        "sign",
      ]);
    const signature =
      "sha256=" +
      Array.from(new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(body))), (b) =>
        b.toString(16).padStart(2, "0"),
      ).join("");
    const send = (sig: string) =>
      handleGithubWebhook(
        new Request("https://agent.test/github/webhook", {
          method: "POST",
          headers: { "x-github-event": "issues", "x-hub-signature-256": sig },
          body,
        }),
        { ...env, GITHUB_WEBHOOK_SECRET: secret },
      );
    expect((await send("invalid")).ok).toBe(false);
    const title = "Verified release change from the repository";
    world.issues.push({
      repo: PUBLIC,
      number: 7,
      html_url: "https://github.com/" + PUBLIC + "/issues/7",
      title,
      body: "Details",
      user: { id: 11 },
      state: "open",
    });
    const count = modelCalls.length;
    model.replies([call("tool_0", { repo: PUBLIC, what: "issue", number: 7 })], [say("Issue seven was received.")]);
    expect((await send(signature)).ok).toBe(true);
    expect((await send(signature)).ok).toBe(true);
    await vi.waitFor(
      async () => {
        await wake(chat.stub);
        expect(chat.heard().filter((s) => s === "Issue seven was received.")).toHaveLength(1);
      },
      { interval: 120, timeout: 7500 },
    );
    expect(modelCalls.slice(count)).toHaveLength(2);
    expect(JSON.stringify(modelCalls.slice(count))).not.toContain("Webhook text must stay outside");
    expect(modelCalls[count].instructions).toContain(mark);
    expect(
      modelCalls[count + 1].input.some((i: any) => i.type === "function_call_output" && i.output.includes(title)),
    ).toBe(true);
    // Advance just the persisted clock deadline; the production alarm creates the tick and runs the same dispatcher.
    await rowsOf(chat.stub, "UPDATE workflow_jobs SET tick=?", Date.now() - 1);
    model.replies([say("Scheduled draft is ready.")]);
    await vi.waitFor(
      async () => {
        await wake(chat.stub);
        expect(chat.heard()).toContain("Scheduled draft is ready.");
      },
      { interval: 120, timeout: 8500 },
    );
    expect((await rowsOf(chat.stub, "SELECT tick FROM workflow_jobs"))[0].tick).toBeGreaterThan(Date.now());

    await registry().setLimits(TENANT, { scope_daily_tokens: 0, scope_control_daily_tokens: 0 });
    const beforeStop = modelCalls.length;
    await chat.saysViaFeishu("stop workflow Monday notes");
    expect(modelCalls).toHaveLength(beforeStop);
    expect(
      await rowsOf(
        chat.stub,
        "SELECT json_extract(value,'$.active.state') AS state FROM team_workflows WHERE kind='definition'",
      ),
    ).toEqual([{ state: "stopped" }]);
    expect(await rowsOf(chat.stub, "SELECT id FROM workflow_jobs")).toEqual([]);
  }, 20000);
});
