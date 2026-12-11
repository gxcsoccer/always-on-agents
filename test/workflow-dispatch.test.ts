import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { teamWorkflowDispatcher, teamWorkflowOwner, type WorkflowDefinition } from "../src/brain/team-workflows";
import { WorkflowGrantRecovery } from "../src/brain/workflow-grant-recovery";
import type { DispatchHost, WorkflowSignal } from "../src/brain/workflow-dispatch";
import type { PlaybookClass, WorkLimits, WorkPlan, WorkflowActor } from "../src/brain/workflow-definition";
import { compileCatalog } from "../src/connectors/declarations/compile";
import { githubRegistration } from "../src/connectors/github-declarations";
import { githubRead } from "../src/connectors/github-read";
import { breakingPinnedTools, formatBreakingPinSummary, workflowToolDescription } from "../src/brain/workflow-tools";
import { grantName } from "../src/connectors/github-grant";
import { GitHubOperations } from "../src/brain/github-operations";
import { BrainStore } from "../src/brain/store";
import type { OperationRequest } from "../src/connectors/github-operation";
import { WorkflowEvents, type WorkflowFact } from "../src/workflow-events";
import { WorkflowQueue } from "../src/brain/workflow-queue";
import { reserveWorkflowCall } from "../src/brain/workflow-budget";
import type { Env } from "../src/env";
import type { Item } from "../src/model/openai";

const scope = { kind: "repo", ref: "fixture/repo" } as const;
const classes: Record<string, PlaybookClass> = {
  "pr-review": "prReview",
  "ci-follow-up": "ciFollowUp",
  "issue-triage": "issueTriage",
  "release-notes": "releaseNotes",
};
afterEach(() => vi.unstubAllGlobals());

async function fixture(storage: DurableObjectStorage, state?: DurableObjectState) {
  const catalog = await compileCatalog([githubRegistration]);
  const tenant = "fixture",
    actor: WorkflowActor = {
      tenant,
      place: JSON.stringify(["fixture:chat:room", "thread"]),
      entry: { issuer: "feishu", realm: JSON.stringify(["app", "org"]), subject: "member" },
    };
  const config: Env = {
    ...env,
    TEAM_WORKFLOWS: "dispatch",
    CONNECTOR_DECLARATIONS: "github-read,github-write",
    OPENAI_BASE_URL: "https://model.test",
  };
  const pin = (key: string) => ({ key, revision: 1, connector: "github", digest: catalog.bundles[0].digest });
  const eventNames = ["watch.pr.review", "ci.check_run", "watch.issue"];
  const triggers: WorkPlan["triggers"] = eventNames.map((key) => ({
    definition: pin(key),
    args: { input: { repository: scope.ref } },
  }));
  triggers.push({
    definition: pin("schedule.recurring"),
    args: {
      input: { connector: "github", repository: scope.ref, resources: [] },
      schedule: { expression: "0 9 * * 1", timeZone: "UTC" },
    },
  });
  const plan: WorkPlan = {
    allowedTools: [pin("github_read")],
    triggers,
    destination: { channel: { ...pin("repository"), kind: "resourceThread" }, place: actor.place },
    stopWhen: "Until paused",
  };
  const signals = new Map<string, WorkflowSignal>(),
    replies = new Map<string, { message: string; at: number; ref: string; hash: string }>();
  const grants = [
    {
      entry: actor.entry,
      kind: "personalOAuth" as const,
      generation: JSON.stringify([1, "current"]),
      grant: await grantName({ tenant, chat_app_id: "app", tenant_key: "org", open_id: "member" }),
      connector: "github",
      account: "7",
      place: actor.place,
      resource: "7",
      basisRevision: "current",
    },
  ];
  let allowed = true,
    visible = true,
    remaining = 100_000,
    delivered = true,
    reads = 0;
  const requests: { input: Item[]; tools: { name: string; description: string }[]; instructions: string }[] = [],
    sent: string[] = [],
    sentTexts: string[] = [];
  const outputs: Item[][] = [];
  let onGithubFetch: ((url: URL, init?: RequestInit) => Response | undefined) | undefined;
  vi.stubGlobal("fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
    const rawUrl = url instanceof Request ? url.url : String(url);
    if (rawUrl !== config.OPENAI_BASE_URL + "/responses") {
      const parsed = new URL(rawUrl);
      const handled = onGithubFetch?.(parsed, init);
      if (handled) return handled;
      throw Error("Unexpected network in fixture: " + rawUrl);
    }
    requests.push(JSON.parse(String(init?.body)));
    return Response.json({
      status: "completed",
      output: outputs.shift() ?? [
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "draft" }] },
      ],
      usage: { input_tokens: 11, output_tokens: 2, total_tokens: 13 },
    });
  });
  const host: DispatchHost = {
    catalog,
    bundledClass: (p) => classes[p.key],
    access: async () => true,
    evidence: async () => ({ grants, estimate: { turnsPerDay: 1, basis: "fixture" } }),
    resource: () => "7",
    validProbe: () => false,
    stands: async () => allowed,
    canControl: async () => true,
    readReply: async () => "allow",
    shown: async (ref, hash) => {
      const r = replies.get(ref);
      return r?.hash === hash ? { message: r.message, place: actor.place, at: r.at } : undefined;
    },
    reply: async (event) => {
      const r = replies.get(event);
      return r && { actor, parent: r.message, text: "同意", at: r.at };
    },
    signal: async (ref) => signals.get(ref),
    matches: () => true,
    project: async (_, e) => (visible ? { text: e.evidence, boundary: "after-" + e.evidence } : undefined),
    workerCeiling: () => ({ key: "fixture-worker", tokens: remaining }),
    context: async () => undefined,
    available: async () => true,
    mayShowResult: async () => true,
    toolReceipt: async () => undefined,
    wake: async () => {},
    deliver: async (_s, key, text) => {
      sent.push(key);
      sentTexts.push(text);
      return delivered ? { state: "delivered", receipt: "receipt-" + key } : { state: "unknown" };
    },
    readDelivery: async (_s, key) => {
      reads++;
      return delivered ? { state: "delivered", receipt: "receipt-" + key } : { state: "unknown" };
    },
  };
  const owner = teamWorkflowOwner(config, storage, tenant, host),
    open = () => teamWorkflowDispatcher(config, storage, tenant, host)!;
  async function activate(key: string, limits?: Partial<WorkLimits>, tools = plan.allowedTools) {
    let candidate = (await owner.publish(actor, scope, pin(key), "en"))!;
    if (limits) candidate = (await owner.setLimits(actor, candidate, limits))!;
    const preview = (await owner.preview(actor, candidate, null, { ...plan, allowedTools: tools }))!;
    const msg = { message: "shown-" + candidate.id, at: Date.now(), ref: preview.ref, hash: preview.digest };
    replies.set(preview.ref, msg);
    replies.set(candidate.id, msg);
    expect(await owner.confirm(preview.ref, preview.digest, candidate.id)).toEqual({
      generation: 1,
      state: "active",
    });
    return candidate;
  }
  function event(id: string, kind = 0, cause?: WorkflowSignal["cause"]) {
    const key = eventNames[kind];
    const decl = catalog.bundles[0].bundle.declarations.find((d) => d.key === key);
    if (decl?.kind !== "trigger" || decl.source !== "event") throw Error("missing event");
    signals.set(id, {
      source: {
        kind: "event",
        logical: id,
        matches: [{ connector: "github", channel: "repository", resource: "7", trigger: key, event: decl.event }],
      },
      resource: "7",
      evidence: id,
      cause,
    });
    return id;
  }
  const tick = (id: string) => {
    signals.set(id, {
      resource: "7",
      evidence: id,
      source: { kind: "schedule", pin: pin("schedule.recurring"), due: 1700000000000, index: 3 },
    });
    return id;
  };
  const due = (id: string) => storage.sql.exec("UPDATE workflow_batches SET due=0 WHERE binding=?", id);
  const queue = (id: string) => new WorkflowQueue(storage, tenant, id);
  return {
    storage,
    state,
    actor,
    config,
    tenant,
    host,
    pin,
    grants,
    open,
    owner,
    activate,
    event,
    tick,
    due,
    queue,
    requests,
    sent,
    sentTexts,
    outputs,
    setGithubFetch: (fn: typeof onGithubFetch) => (onGithubFetch = fn),
    reads: () => reads,
    revoke: () => (allowed = false),
    hide: () => (visible = false),
    worker: (n: number) => (remaining = n),
    delivery: (v: boolean) => (delivered = v),
  };
}
async function within(test: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>) {
  await runInDurableObject(env.BRAIN.getByName("fixture:repo:" + crypto.randomUUID()), async (_brain, state) =>
    test(await fixture(state.storage, state)),
  );
}
describe("opt-in workflow dispatch", () => {
  it("attributes a CI commit only to its matching tenant, repository and installation", async () => {
    await runInDurableObject(env.BRAIN.getByName("fixture:repo:" + crypto.randomUUID()), async (_brain, state) => {
      const events = new WorkflowEvents(state.storage.sql);
      const now = Date.now();
      const ref = "commit:" + "a".repeat(40);
      const fact: WorkflowFact = {
        repository: "fixture/repo", repositoryId: 7, installation: "77", trigger: "ci.check_run",
        event: "check_run", key: "check-1", occurred: now, providerRef: ref,
      };
      const cause = { origin: "workflow-a", receipt: "native-call", hops: 2 };
      events.record("fixture", fact, now);
      const read = () => events.read("fixture", 7, "77", "reader", [fact.trigger], now, 0)[0];
      events.effect("other", 7, "77", ref, cause, now);
      events.effect("fixture", 8, "77", ref, cause, now);
      events.effect("fixture", 7, "88", ref, cause, now);
      expect(read().cause).toBeUndefined();
      events.effect("fixture", 7, "77", ref, cause, now);
      expect(read().cause).toEqual({ ...cause, exactEcho: false });
    });
  });
  it("off and shadow introduce no dispatch schema or model turns", () =>
    within(async (f) => {
      for (const flag of ["", "shadow", "on"])
        expect(
          teamWorkflowDispatcher({ ...f.config, TEAM_WORKFLOWS: flag }, f.storage, f.tenant, f.host),
        ).toBeUndefined();
      expect(f.storage.sql.exec("SELECT name FROM sqlite_master WHERE name='workflow_batches'").toArray()).toEqual(
        [],
      );
      expect(f.requests).toHaveLength(0);
    }));
  it("runs the four pinned playbooks on ordered event/tick fixtures with their own windows", () =>
    within(async (f) => {
      for (const [key, kind] of Object.entries(classes)) {
        const pin = await f.activate(key),
          port = f.open();
        const before = Date.now(),
          ref = kind === "releaseNotes" ? f.tick(key) : f.event(key);
        expect(await port.receive(pin.id, 1, ref)).toBe("accepted");
        const row = f.storage.sql
          .exec<{ due: number }>("SELECT due FROM workflow_batches WHERE binding=?", pin.id)
          .one();
        const window = kind === "prReview" || kind === "ciFollowUp" ? 10_000 : 1000;
        expect(row.due).toBeGreaterThanOrEqual(before + window);
        expect(row.due).toBeLessThanOrEqual(Date.now() + window);
        expect(await port.dispatch(pin.id, 1)).toBeUndefined();
        f.due(pin.id);
        expect(await port.dispatch(pin.id, 1)).toBe("delivered");
        const req = f.requests.at(-1)!;
        expect(req.instructions).toContain((await f.owner.read(f.actor, pin))!.revision.markdown);
        expect(req.tools.map((t) => t.name)).toEqual(["tool_0"]);
        expect(req.tools[0].description).toBe(githubRead.description);
        expect(req.tools[0].description).toContain("`files`");
        expect(req.tools[0].description).toContain("An empty or partial list does not establish that CI passed");
        expect(req).toHaveProperty("max_output_tokens", 4096);
        expect(f.queue(pin.id).mark("usage", new Date().toISOString().slice(0, 10))).toBe(13);
      }
      expect(f.requests).toHaveLength(4);
      expect(f.sent).toHaveLength(4);
    }));
  it("coalesces two logical events across four trigger bindings; concurrent dispatch and restart produce one send", () =>
    within(async (f) => {
      const { id } = await f.activate("pr-review", { windowMs: 30_000 }),
        p = f.open();
      const first = f.event("review"),
        second = f.event("failure", 1);
      expect(await p.receive(id, 1, first)).toBe("accepted");
      expect(await p.receive(id, 1, first)).toBe("duplicate");
      expect(await p.receive(id, 1, second)).toBe("accepted");
      const row = f.storage.sql
        .exec<{ due: number }>("SELECT due FROM workflow_batches WHERE binding=?", id)
        .one();
      expect(row.due - Date.now()).toBeGreaterThan(29_000);
      f.due(id);
      await Promise.all([p.dispatch(id, 1), f.open().dispatch(id, 1)]);
      await f.open().receive(id, 1, second);
      await f.open().dispatch(id, 1);
      expect(f.requests).toHaveLength(1);
      expect(JSON.parse(f.requests[0].input[0].content).envelopes).toEqual(["review", "failure"]);
      expect(f.sent).toHaveLength(1);
    }));
  it("seals on the 32nd arrival, bounds the queue at 256 and persists an overflow gap", () =>
    within(async (f) => {
      const { id } = await f.activate("pr-review"),
        p = f.open();
      for (let i = 0; i < 256; i++) expect(await p.receive(id, 1, f.event("e" + i))).toBe("accepted");
      expect(await p.receive(id, 1, f.event("overflow"))).toBe("gap");
      expect(f.storage.sql.exec("SELECT id FROM workflow_batches WHERE state='sealed'").toArray()).toHaveLength(8);
      await p.dispatch(id, 1);
      expect(JSON.parse(f.requests[0].input[0].content)).toMatchObject({ gap: true });
      expect(f.queue(id).mark("gap", "1")).toBeDefined();
    }));
  it("pause before dispatch or loss of authority/audience yields no model call; a fourth downstream hop pauses", () =>
    within(async (f) => {
      const first = await f.activate("pr-review"),
        p = f.open();
      await p.receive(first.id, 1, f.event("review"));
      f.due(first.id);
      await f.owner.control(f.actor, first.id, 1, "pause");
      await p.dispatch(first.id, 1);
      const second = await f.activate("issue-triage");
      await p.receive(
        second.id,
        1,
        f.event("hop", 2, { origin: "upstream", receipt: "verified", hops: 3, exactEcho: false }),
      );
      expect((await f.owner.read(f.actor, second))?.active?.state).toBe("paused");
      const third = await f.activate("issue-triage");
      await p.receive(third.id, 1, f.event("private"));
      f.due(third.id);
      f.hide();
      await p.dispatch(third.id, 1);
      f.revoke();
      await p.receive(third.id, 1, f.event("revoked"));
      expect((await f.owner.read(f.actor, third))?.active?.state).toBe("paused");
      expect(f.requests).toHaveLength(0);
    }));
  it("captures a deliberate quiet decision separately from missing output and coalescing", () =>
    within(async f => {
      f.config.RUN_OUTCOMES = "record";
      const {id} = await f.activate("pr-review");
      const port = f.open();
      await port.receive(id,1,f.event("first"));
      await port.receive(id,1,f.event("second"));
      f.outputs.push([{type:"message",role:"assistant",content:[{type:"output_text",text:JSON.stringify({decision:"nothing_to_report"})}]}]);
      f.due(id);
      expect(await port.dispatch(id,1)).toBe("quiet");
      expect(f.storage.sql.exec("SELECT outcome FROM turn_runs ORDER BY outcome").toArray()).toEqual([{outcome:"merged"},{outcome:"nothing_to_report"}]);
      await port.receive(id,1,f.event("third"));
      f.outputs.push([{type:"message",role:"assistant",content:[]}]);
      f.due(id);
      await port.dispatch(id,1);
      expect(f.storage.sql.exec("SELECT reason FROM turn_runs WHERE outcome='unknown'").one().reason).toBe("missing_evidence");
      for (const [i,decision] of [{decision:"unsupported"},{decision:"nothing_to_report",extra:true}].entries()) {
        await port.receive(id,1,f.event("invalid-"+i));
        f.outputs.push([{type:"message",role:"assistant",content:[{type:"output_text",text:JSON.stringify(decision)}]}]);
        f.due(id);
        await port.dispatch(id,1);
      }
      expect(f.storage.sql.exec("SELECT count(*) AS n FROM turn_runs WHERE outcome='unknown'").one().n).toBe(3);
      expect(f.sent).toHaveLength(0);
    }));
  it("updates the release cursor only on evidenced delivery and suppresses only a receipted echo", () =>
    within(async (f) => {
      const { id } = await f.activate("release-notes"),
        p = f.open();
      f.delivery(false);
      await p.receive(id, 1, f.tick("week"));
      f.due(id);
      expect(await p.dispatch(id, 1)).toBe("awaiting_receipt");
      expect(f.queue(id).mark("cursor", "last")).toBeUndefined();
      f.delivery(true);
      expect(await f.open().dispatch(id, 1)).toBe("delivered");
      expect(f.sent).toHaveLength(1);
      expect(f.requests).toHaveLength(1);
      expect(f.reads()).toBe(1);
      expect(f.queue(id).mark("cursor", "last")).toBe("after-week");
      const cause = { origin: id, receipt: "receipt-" + f.sent[0], hops: 0, exactEcho: true };
      expect(await p.receive(id, 1, f.event("own", 0, cause))).toBe("echo");
      expect(await p.receive(id, 1, f.event("new-head", 1, { ...cause, exactEcho: false }))).toBe("accepted");
      expect(await p.receive(id, 1, f.event("unrelated", 1, { ...cause, receipt: "unconfirmed" }))).toBe(
        "accepted",
      );
    }));
  it("parks a report that would fit the old output allowance and resumes after a quota change", () =>
    within(async (f) => {
      const { id } = await f.activate("ci-follow-up"),
        p = f.open();
      const workerBudget = 6144;
      f.worker(workerBudget);
      await p.receive(id, 1, f.event("failed", 1));
      f.due(id);
      await p.dispatch(id, 1);
      expect(f.requests).toHaveLength(0);
      f.worker(100_000);
      expect(await f.open().dispatch(id, 1)).toBe("delivered");
      // The retried dispatch has the same input as the parked one. Only the output
      // reservation takes this request over the original worker budget.
      const { instructions, input: items, tools: offered } = f.requests[0];
      const overhead = new TextEncoder().encode(JSON.stringify({ instructions, items, offered })).length + 1024;
      expect(overhead + 1024).toBeLessThanOrEqual(workerBudget);
      expect(overhead + 4096).toBeGreaterThan(workerBudget);
      const other = await f.activate("pr-review", { dailyTokens: 1 });
      await p.receive(other.id, 1, f.event("another"));
      f.due(other.id);
      await p.dispatch(other.id, 1);
      expect(f.requests).toHaveLength(1);
    }));
  it("shares scope reservations across bindings and settles the original UTC day exactly once", () =>
    within(async (f) => {
      const first = await f.activate("issue-triage");
      const shown = JSON.parse(
        f.storage.sql
          .exec<{ value: string }>("SELECT value FROM team_workflows WHERE kind='definition' AND id=?", first.id)
          .one().value,
      ).active.spec;
      let day = "2026-01-01",
        allowed = true;
      const account = {
        recordUsage: async () => ({ allowed, day, limits: { scope_daily_tokens: 100 } }),
        adjustUsage: vi.fn(async () => {}),
      };
      const q = f.queue(first.id),
        other = f.queue("other");
      const settle = await reserveWorkflowCall(q, account, shown, 75, undefined, () => true);
      expect(settle).toBeTypeOf("function");
      expect(await reserveWorkflowCall(other, account, shown, 26, undefined, () => true)).toBeUndefined();
      day = "2026-01-02";
      await settle!(10);
      await settle!(10);
      expect(q.mark("usage", "2026-01-01")).toBe(10);
      expect(q.mark("usage", day)).toBeUndefined();
      expect(account.adjustUsage.mock.calls).toEqual([
        [f.tenant, -26, "2026-01-01"],
        [f.tenant, -65, "2026-01-01"],
      ]);
      allowed = false;
      expect(await reserveWorkflowCall(q, account, shown, 1, undefined, () => true)).toBeUndefined();
    }));
  it("two model repair attempts yield one pending 2B proposal; only an eligible approval can claim it", () =>
    within(async (f) => {
      const { id } = await f.activate("ci-follow-up", undefined, [f.pin("commit.signed")]);
      const args = {
        branch: { repositoryNameWithOwner: scope.ref, branchName: "feature" },
        expectedHeadOid: "a".repeat(40),
        message: { headline: "Correct the example" },
        fileChanges: { additions: [{ path: "example.txt", contents: "b2s=" }], deletions: [] },
      };
      const failure = f.event("run-attempt", 1);
      const opid = "gh-op:" + crypto.randomUUID().replaceAll("-", "").repeat(2);
      const origin = { brain: "fixture:chat:room", session: "thread", org: "org", app: "app", person: "member" };
      const personal = { grant: f.grants[0].grant, account: 7, generation: 1, mark: "current" };
      const proofEnv = {
        ...f.config,
        BRAIN: { getByName: () => ({ githubBasisStands: async () => true }) },
        GITHUB_GRANTS: { getByName: () => ({ sees: async () => ({ ...personal, push: true }) }) },
      } as unknown as Env;
      const repo = env.BRAIN.getByName("fixture:repo:" + scope.ref);
      let offers = 0;
      const operation = (call: string): OperationRequest => ({
        id: opid,
        repo: scope.ref,
        repoId: 7,
        number: 1,
        personal,
        op: {
          kind: "signed",
          ref: "refs/heads/feature",
          head: args.expectedHeadOid,
          title: args.message.headline,
          message: "",
          files: [{ path: "example.txt", action: "modify", digest: "a".repeat(64) }],
        },
        origin: {
          ...origin,
          call,
          task: "prepared-patch",
          basis: ["feishu:message:setup"],
          target: { connector: "feishu", address: { app_id: "app", chat_id: "room" } },
        },
      });
      const toolEnv = {
        ...f.config,
        BRAIN: {
          getByName: (name: string) => {
            expect(name).toBe("fixture:repo:" + scope.ref);
            return {
              githubPrepareOperation: async (r: OperationRequest) => {
                offers++;
                return runInDurableObject(repo, async (_brain, state) =>
                  new GitHubOperations(new BrainStore(state), proofEnv).open(r),
                );
              },
            };
          },
        },
      } as unknown as Env;
      f.host.preparedRepair = async (use) => ({ failure, testedInput: args, request: operation(use.call) });
      f.host.context = async (use) => ({
        grant: f.grants[0],
        context: {
          env: toolEnv,
          scope: { tenant: f.tenant, kind: "chat", id: "room" },
          person: "member",
          origin: { app_id: "app", tenant_key: "org" },
          said: [],
          recent: [],
          sessionKey: "thread",
          callId: use.call,
        },
      });
      f.outputs.push(
        ["first", "second"].map((call_id) => ({
          type: "function_call",
          call_id,
          name: "tool_0",
          arguments: JSON.stringify(args),
        })),
      );
      const p = f.open();
      await p.receive(id, 1, failure);
      f.due(id);
      expect(await p.dispatch(id, 1)).toBe("delivered");
      expect(offers).toBe(1);
      expect(f.requests).toHaveLength(2);
      const recorded = f.requests[1].input
        .filter((i) => i.type === "function_call_output")
        .map((i) => JSON.parse(i.output));
      expect(recorded).toEqual([{ state: "pending", proposal: opid }, { error: "unavailable" }]);
      await runInDurableObject(repo, async (_brain, state) => {
        const native = new GitHubOperations(new BrainStore(state), proofEnv);
        expect(native.row(opid).phase).toBe("pending");
        expect(
          await native.chat({ ...origin, id: opid, event: "wrong", button: "approve", person: "another" }),
        ).toBe("ineligible");
        expect(await native.chat({ ...origin, id: opid, event: "eligible", button: "approve" })).toBe("approved");
        const claims = await Promise.all([
          native.claim(opid, async () => ({ ok: "fixture-ticket" })),
          native.claim(opid, async () => ({ ok: "fixture-ticket" })),
        ]);
        expect(claims.filter((c) => "ok" in c)).toHaveLength(1);
      });
      await f.open().dispatch(id, 1);
      expect(offers).toBe(1);
    }));
  it("rejects a write hidden behind a read and a forged tool before any provider call", () =>
    within(async (f) => {
      const { id } = await f.activate("issue-triage", undefined, [f.pin("github_api")]);
      const p = f.open();
      await p.receive(id, 1, f.event("issue", 2));
      f.due(id);
      f.outputs.push(
        ["tool_0", "unexpected"].map((name, i) => ({
          type: "function_call",
          name,
          call_id: String(i),
          arguments: JSON.stringify({ repo: scope.ref, method: "DELETE", path: "/unselected", body: "{}" }),
        })),
      );
      const context = vi.spyOn(f.host, "context");
      expect(await p.dispatch(id, 1)).toBe("delivered");
      expect(context).not.toHaveBeenCalled();
      expect(
        f.requests[1].input.filter((i) => i.type === "function_call_output").map((i) => JSON.parse(i.output)),
      ).toEqual(Array(2).fill({ error: "unavailable" }));
    }));
  it("defers retry without revoking on transient upstream standing errors and delivers after recovery", () =>
    within(async (f) => {
      const { id } = await f.activate("pr-review");
      const p = f.open();
      let state: "holds" | "revoked" | "unknown" = "unknown";
      f.host.standsState = async () => state;
      const ev = f.event("pr-transient", 0);
      expect(await p.receive(id, 1, ev)).toBe("unavailable");
      expect(f.requests).toHaveLength(0);
      state = "holds";
      expect(await p.receive(id, 1, ev)).toBe("accepted");
      f.due(id);
      // Simulate transient 503 during dispatch: must fail-closed, stay active, seal for retry.
      state = "unknown";
      expect(await p.dispatch(id, 1)).toBeUndefined();
      expect(f.requests).toHaveLength(0);
      expect(f.sent).toHaveLength(0);
      expect(f.storage.sql.exec("SELECT json_extract(value,'$.active.state') AS s FROM team_workflows WHERE kind='definition' AND id=?", id).one().s).toBe("active");
      // Once upstream recovers, the sealed batch dispatches and delivers cleanly.
      state = "holds";
      f.due(id);
      expect(await p.dispatch(id, 1)).toBe("delivered");
      expect(f.requests).toHaveLength(1);
      expect(f.sent).toHaveLength(1);
      // Genuine revocation still suspends immediately with grant_revoked.
      state = "revoked";
      expect(await p.receive(id, 1, f.event("pr-revoked", 0))).toBe("revoked");
      expect(f.storage.sql.exec("SELECT json_extract(value,'$.active.state') AS s, json_extract(value,'$.pauseReason') AS r FROM team_workflows WHERE kind='definition' AND id=?", id).one()).toEqual({ s: "paused", r: "grant_revoked" });
    }));
  it("re-arms wake when dispatch cannot yet claim an active lease or open batch", () =>
    within(async (f) => {
      const { id } = await f.activate("pr-review");
      const wakes: number[] = [];
      f.host.wake = async (_b, _g, at) => void wakes.push(at);
      const p = f.open();
      await p.receive(id, 1, f.event("pr-delayed", 0));
      wakes.length = 0;
      // Batch is still within its coalescing window (claim returns undefined): wake must still be re-armed.
      expect(await p.dispatch(id, 1)).toBeUndefined();
      expect(wakes).toHaveLength(1);
      // Simulate an extended running lease that has not expired yet: wake must re-arm for lease expiry.
      const leaseUntil = Date.now() + 90_000;
      f.storage.sql.exec("UPDATE workflow_batches SET state='running', until_at=? WHERE binding=?", leaseUntil, id);
      wakes.length = 0;
      expect(await p.dispatch(id, 1)).toBeUndefined();
      expect(wakes).toEqual([leaseUntil]);
    }));
  it("keeps workflows active on non-breaking connector updates and pauses only on real breaking changes", () =>
    within(async (f) => {
      const compatible = await f.activate("pr-review");
      const revBreak = await f.activate("pr-review");
      const tierBreak = await f.activate("issue-triage");
      const p = f.open();
      const originalCatalog = f.host.catalog;

      // 1. Non-breaking connector adapter digest upgrade (same key, same semantic revision, same tier):
      //    old confirmed workflow + new digest -> event -> real tool_0 (github_read) invocation -> delivered report,
      //    with zero pauses and zero user turns.
      const githubCalls: string[] = [];
      f.setGithubFetch((url) => {
        if (url.host !== "api.github.com") return undefined;
        githubCalls.push(url.pathname);
        if (url.pathname === "/repos/fixture/repo") {
          return Response.json({ id: 7, full_name: "fixture/repo", private: false });
        }
        if (url.pathname === "/repos/fixture/repo/issues/42") {
          return Response.json({
            number: 42,
            title: "Fix billing edge case",
            body: "Handles null invoice totals.",
            state: "open",
            user: { login: "alice" },
            html_url: "https://github.com/fixture/repo/pull/42",
          });
        }
        if (url.pathname === "/repos/fixture/repo/issues/42/comments") {
          return Response.json([]);
        }
        return undefined;
      });
      f.host.context = async (use) => ({
        grant: f.grants[0],
        context: {
          env: f.config,
          scope: { tenant: f.tenant, kind: "chat", id: "room" },
          person: "member",
          origin: { app_id: "app", tenant_key: "org" },
          said: [],
          recent: [],
          sessionKey: "thread",
          callId: use.call,
          delegated: {
            names: [scope.ref],
            timer: compatible.id,
            stands: () => true,
            grants: [
              {
                repo: scope.ref,
                repo_id: 7,
                setter: "member",
                place: f.actor.place,
                actions: ["read"],
                basis: { kind: "anonymous" },
              },
            ],
          },
        },
      });
      f.host.catalog = {
        ...originalCatalog,
        bundles: originalCatalog.bundles.map((b) => ({ ...b, digest: "nonbreaking-" + b.digest })),
      };
      f.outputs.push(
        [
          {
            type: "function_call",
            call_id: "compat_call_1",
            name: "tool_0",
            arguments: JSON.stringify({ repo: scope.ref, what: "issue", number: 42 }),
          },
        ],
        [
          {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "Reviewed PR #42 after non-breaking deploy." }],
          },
        ],
      );
      expect(await p.receive(compatible.id, 1, f.event("pr-nonbreaking", 0))).toBe("accepted");
      f.due(compatible.id);
      expect(await p.dispatch(compatible.id, 1)).toBe("delivered");
      expect(githubCalls).toContain("/repos/fixture/repo/issues/42");
      expect(f.requests).toHaveLength(2);
      const toolOutput = f.requests[1].input.find((i) => i.type === "function_call_output");
      expect(toolOutput?.type === "function_call_output" ? toolOutput.output : "").toContain("Fix billing edge case");
      expect(f.sent).toHaveLength(1);
      expect(f.sentTexts).toEqual(["Reviewed PR #42 after non-breaking deploy."]);
      expect(
        f.storage.sql
          .exec("SELECT json_extract(value,'$.active.state') AS s FROM team_workflows WHERE kind='definition' AND id=?", compatible.id)
          .one().s,
      ).toBe("active");
      f.setGithubFetch(undefined);
      f.host.context = async () => undefined;

      // 2. Breaking semantic revision upgrade (v1 -> v2) on github_read:
      //    queued batch in dispatch() must fail closed, suspend as connector_updated, and make zero LLM calls.
      f.host.catalog = originalCatalog;
      expect(await p.receive(revBreak.id, 1, f.event("pr-queued-before-breaking", 0))).toBe("accepted");
      f.due(revBreak.id);
      f.requests.length = 0;
      f.sent.length = 0;

      f.host.catalog = {
        ...originalCatalog,
        bundles: originalCatalog.bundles.map((b) => ({
          ...b,
          digest: "breaking-rev-" + b.digest,
          bundle: {
            ...b.bundle,
            declarations: b.bundle.declarations.map((d) =>
              d.kind === "tool" && d.key === "github_read" ? { ...d, revision: d.revision + 1 } : d,
            ),
          },
        })),
      };
      expect(await p.dispatch(revBreak.id, 1)).toBe("connector_updated");
      expect(f.requests).toHaveLength(0);
      expect(f.sent).toHaveLength(0);
      expect(
        f.storage.sql
          .exec("SELECT json_extract(value,'$.active.state') AS s, json_extract(value,'$.pauseReason') AS r FROM team_workflows WHERE kind='definition' AND id=?", revBreak.id)
          .one(),
      ).toEqual({ s: "paused", r: "connector_updated" });

      // 3. Breaking risk-tier escalation (read -> lowWrite) on github_read:
      //    fresh arrival in receive() must suspend immediately without enqueueing or spending tokens.
      f.host.catalog = {
        ...originalCatalog,
        bundles: originalCatalog.bundles.map((b) => ({
          ...b,
          digest: "breaking-tier-" + b.digest,
          bundle: {
            ...b.bundle,
            declarations: b.bundle.declarations.map((d) =>
              d.kind === "tool" && d.key === "github_read" ? { ...d, tier: "lowWrite", identities: ["installation", "personalOAuth"] } : d,
            ),
          },
        })),
      };
      expect(await p.receive(tierBreak.id, 1, f.event("issue-after-tier-escalation", 2))).toBe("connector_updated");
      expect(f.requests).toHaveLength(0);
      expect(
        f.storage.sql
          .exec("SELECT json_extract(value,'$.active.state') AS s, json_extract(value,'$.pauseReason') AS r FROM team_workflows WHERE kind='definition' AND id=?", tierBreak.id)
          .one(),
      ).toEqual({ s: "paused", r: "connector_updated" });

      // 4. Breaking tool removal & identity incompatibility produce clear human summaries,
      //    while risk de-escalation (lowWrite -> read) remains non-breaking.
      const removedCatalog = {
        ...originalCatalog,
        bundles: originalCatalog.bundles.map((b) => ({
          ...b,
          digest: "removed-" + b.digest,
          bundle: {
            ...b.bundle,
            declarations: b.bundle.declarations.filter((d) => !(d.kind === "tool" && d.key === "github_read")),
          },
        })),
      };
      const removedSpec = JSON.parse(
        String(f.storage.sql.exec("SELECT value FROM team_workflows WHERE kind='definition' AND id=?", compatible.id).one().value),
      ).active.spec;
      const removedChanges = breakingPinnedTools(removedCatalog, removedSpec);
      expect(removedChanges).toHaveLength(1);
      expect(removedChanges[0].reason).toBe("tool_removed");
      expect(formatBreakingPinSummary(removedChanges, "zh-CN")).toContain("github_read");

      const identityNarrowed = {
        ...originalCatalog,
        bundles: originalCatalog.bundles.map((b) => ({
          ...b,
          digest: "narrow-" + b.digest,
          bundle: {
            ...b.bundle,
            declarations: b.bundle.declarations.map((d) =>
              d.kind === "tool" && d.key === "github_read" ? { ...d, identities: ["localLogin"] } : d,
            ),
          },
        })),
      };
      expect(breakingPinnedTools(identityNarrowed, removedSpec)[0]?.reason).toBe("identity_incompatible");

      // Restore catalog and verify tier de-escalation (lowWrite -> read) is non-breaking,
      // and write-only workflow skips model calls when github-write flag is off.
      f.host.catalog = originalCatalog;
      const writeOnly = await f.activate("pr-review", undefined, [f.pin("github_comment")]);
      const writeSpec = JSON.parse(
        String(f.storage.sql.exec("SELECT value FROM team_workflows WHERE kind='definition' AND id=?", writeOnly.id).one().value),
      ).active.spec;
      const downgradedCatalog = {
        ...originalCatalog,
        bundles: originalCatalog.bundles.map((b) => ({
          ...b,
          digest: "safer-" + b.digest,
          bundle: {
            ...b.bundle,
            declarations: b.bundle.declarations.map((d) =>
              d.kind === "tool" && d.key === "github_comment" ? { ...d, tier: "read" } : d,
            ),
          },
        })),
      };
      expect(breakingPinnedTools(downgradedCatalog, writeSpec)).toEqual([]);

      const readOnlyEnv: Env = { ...f.config, CONNECTOR_DECLARATIONS: "github-read" };
      const pReadOnly = teamWorkflowDispatcher(readOnlyEnv, f.storage, f.tenant, f.host)!;
      expect(await pReadOnly.receive(writeOnly.id, 1, f.event("pr-write-flag-off", 0))).toBe("accepted");
      f.due(writeOnly.id);
      expect(await pReadOnly.dispatch(writeOnly.id, 1)).toBe("tools_unavailable");
      expect(f.requests).toHaveLength(0);
      expect(
        f.storage.sql
          .exec("SELECT json_extract(value,'$.active.state') AS s FROM team_workflows WHERE kind='definition' AND id=?", writeOnly.id)
          .one().s,
      ).toBe("active");
    }));

  it("recovers grant-paused workflows across non-breaking digest deploys and blocks cleanly on breaking revisions", () =>
    within(async (f) => {
      const store = new BrainStore(f.state!);
      const pin = await f.activate("pr-review");
      const originalCatalog = f.host.catalog;
      const newDigest = "nonbreaking-" + originalCatalog.bundles[0].digest;
      const notices: { idem: string; text: string }[] = [];

      const pauseForGrant = async (gen: number) => {
        expect(await f.owner.control(f.actor, pin.id, gen, "pause")).toEqual({
          generation: gen + 1,
          state: "paused",
        });
        f.storage.sql.exec(
          `UPDATE team_workflows SET value=json_set(value,'$.pauseReason','grant_revoked','$.pauseAuthorization',json(?))
           WHERE tenant=? AND id=? AND kind='definition'`,
          JSON.stringify({ entry: f.actor.entry }),
          f.tenant,
          pin.id,
        );
      };

      const readDef = () =>
        JSON.parse(
          f.storage.sql
            .exec<{ value: string }>(
              "SELECT value FROM team_workflows WHERE tenant=? AND id=? AND kind='definition'",
              f.tenant,
              pin.id,
            )
            .one().value,
        ) as WorkflowDefinition;

      let grantGeneration = 2;
      f.host.evidence = async () => ({
        grants: f.grants.map((g) => ({
          ...g,
          generation: JSON.stringify([grantGeneration, "restored"]),
        })),
        estimate: { turnsPerDay: 1, basis: "fixture" },
      });

      const recoveryEnv = {
        ...f.config,
        REGISTRY: {
          getByName: () => ({
            recordUsage: async () => ({
              allowed: true,
              day: "2026-01-01",
              limits: { scope_daily_tokens: 10_000_000 },
            }),
          }),
        },
      } as unknown as Env;

      const recovery = new WorkflowGrantRecovery(recoveryEnv, f.storage, store, {
        context: () => ({
          draft: {
            name: "PR Review",
            repository: scope.ref,
            playbook: "prReview",
            language: "en",
            instructions: "Review pull requests",
            events: ["watch.pr.review"],
            tools: ["github_read"],
            stopWhen: "Until paused",
          },
          source: {
            actor: f.actor,
            scope: { tenant: f.tenant, kind: "chat", id: "room" },
            origin: { app_id: "app", tenant_key: "org" },
            target: JSON.stringify({ connector: "feishu", address: { chat_id: "room" } }),
            session: "thread",
          },
        }),
        host: async () => f.host,
        send: (idem, _source, text) => void notices.push({ idem, text }),
        readReply: async () => "allow",
        current: () => true,
        verify: async () => true,
        shown: async () => true,
      });

      // 1. Pause for grant_revoked, then simulate a non-breaking digest-only connector deploy.
      //    Grant recovery must refresh compatible tool/trigger/channel digests and resume cleanly without throwing.
      await pauseForGrant(1);
      f.host.catalog = {
        ...originalCatalog,
        bundles: originalCatalog.bundles.map((b) => ({ ...b, digest: newDigest })),
      };
      const stillPaused = await recovery.installed(f.tenant, {
        owner: f.grants[0].grant,
        account: f.grants[0].account,
        generation: grantGeneration,
        mark: "restored",
      });
      expect(stillPaused).toBe(false);
      const resumed = readDef();
      expect(resumed.active).toMatchObject({ state: "active", generation: 3 });
      expect(resumed.pauseReason).toBeUndefined();
      expect(resumed.active!.spec.plan.allowedTools.every((t) => t.digest === newDigest)).toBe(true);
      expect(resumed.active!.spec.plan.destination.channel.digest).toBe(newDigest);
      expect(resumed.active!.spec.bindings.every((b) => b.definition.digest === newDigest)).toBe(true);
      expect(notices.some((n) => n.idem.includes('"resumed"'))).toBe(true);

      // 2. Pause again, then simulate a breaking revision bump (v1 -> v2) on github_read.
      //    Grant recovery must fail closed with a "revision" notice and keep the workflow paused.
      notices.length = 0;
      grantGeneration = 3;
      await pauseForGrant(3);
      f.host.catalog = {
        ...originalCatalog,
        bundles: originalCatalog.bundles.map((b) => ({
          ...b,
          digest: "breaking-v2-" + b.digest,
          bundle: {
            ...b.bundle,
            declarations: b.bundle.declarations.map((d) =>
              d.kind === "tool" && d.key === "github_read" ? { ...d, revision: d.revision + 1 } : d,
            ),
          },
        })),
      };
      const remainingPaused = await recovery.installed(f.tenant, {
        owner: f.grants[0].grant,
        account: f.grants[0].account,
        generation: grantGeneration,
        mark: "restored",
      });
      expect(remainingPaused).toBe(true);
      expect(readDef().active).toMatchObject({ state: "paused", generation: 4 });
      expect(notices.some((n) => n.idem.includes('"revision"'))).toBe(true);
    }));
  it("scopes workflow tool descriptions by connector and effect tier without duplicating live text", async () => {
    const catalog = await compileCatalog([githubRegistration]);
    const bundle = catalog.bundles[0];
    const readDecl = bundle.bundle.declarations.find((d) => d.kind === "tool" && d.key === "github_read")!;
    const apiDecl = bundle.bundle.declarations.find((d) => d.kind === "tool" && d.key === "github_api")!;
    if (readDecl.kind !== "tool" || apiDecl.kind !== "tool") throw Error("missing tool declarations");

    // GitHub github_read reuses the full live description (including CI safety caveats and `files`).
    expect(
      workflowToolDescription({
        pin: { connector: "github", key: "github_read", revision: 1, digest: bundle.digest },
        decl: readDecl,
        name: "tool_0",
      }),
    ).toBe(githubRead.description);

    // Another connector with a colliding key name must never inherit GitHub's description.
    expect(
      workflowToolDescription({
        pin: { connector: "other-connector", key: "github_read", revision: 1, digest: "other-digest" },
        decl: readDecl,
        name: "tool_0",
      }),
    ).toBe(readDecl.description.en);

    // Read-only github_api must not inherit the mixed read+write chat facade description.
    expect(
      workflowToolDescription({
        pin: { connector: "github", key: "github_api", revision: 1, digest: bundle.digest },
        decl: apiDecl,
        name: "tool_0",
      }),
    ).toBe(apiDecl.description.en);
  });
});
