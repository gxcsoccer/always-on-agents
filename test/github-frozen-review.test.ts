/** Feishu PR review scenarios in their own Workers isolate and Durable Object storage. */
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as adapters from "../src/workers";
import type { ReviewEvidence, Work, Worker } from "../src/workers/types";
import { reviewMessageRefusal } from "../src/brain/pr-review";
import { BrainStore } from "../src/brain/store";
import { toolTableProblems } from "./strict-tool-schemas";
import { githubReviewOptions, pullMentions } from "../src/connectors/github-review-targets";
import { currentRevisionFeishu, quotedBy, receiveFeishu } from "../src/connectors/feishu";
import { githubApi } from "../src/connectors/github-read";
import { restrictedSource } from "../src/connectors/github-review-source";
import { call, model, modelCalls, say } from "./helpers";
import {
  TENANT, CHAT_APP, ORG, APP, PUBLIC, PRIVATE, world, rowsOf, registry,
  rest, someone, toolOutputs, authorised, setupGithubWorld,
  useGithubInstallation,
} from "./github-world";

beforeEach(() => fixtureStep("setting up GitHub and Feishu", setupGithubWorld));

declare const __RYSTIC_REVIEW__: null | {
  bridge: string; merged: boolean; repo: string; repoId: number; number: number; head: string; base: string;
  comments: { path: string; line: number; side: "RIGHT"; body: string }[];
};
const networkFetch = globalThis.fetch.bind(globalThis);

// An attempt limit in rest() cannot help when the alarm RPC itself stays pending.
async function fixtureStep<T>(phase: string, action: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("GitHub fixture timed out after 3s while " + phase)), 3000);
  });
  try {
    return await Promise.race([timeout, action()]);
  } finally {
    clearTimeout(timer);
  }
}

describe("a Feishu request to review a frozen PR", () => {
  const installation = "88";
  const head = "2".repeat(40);
  useGithubInstallation(installation);
  beforeEach(() => Object.assign(env, { GITHUB_FEISHU_PR_REVIEWS: "1", GITHUB_BOT_HANDLE: "test-app" }));
  const fixtureTasks = new Set<string>();
  afterEach(async () => {
    try {
      // Some scenarios end with an open sandbox job.
      for (const id of fixtureTasks) await fixtureStep("releasing the review task slot", () => registry().releaseTaskSlot(id));
    } finally {
      fixtureTasks.clear();
      delete (env as any).GITHUB_FEISHU_PR_REVIEWS;
      delete (env as any).GITHUB_BOT_HANDLE;
    }
  });

  async function scenario(repo = PRIVATE, options: { worker?: string; objectIdWidth?: 40 | 64; linked?: boolean; dm?: boolean; personal?: boolean; instruction?: string; repeat?: boolean; restricted?: boolean; number?: number; attach?: string[]; fallback?: boolean; otherFirst?: boolean; readOnlyInstallation?: boolean; pinFirst?: boolean; replaceAfterPin?: boolean; selections?: number[]; states?: Record<number, "open" | "merged" | "closed">; readStatus?: number | Record<number, number>; reviewPostStatus?: number; authored?: string | string[]; resolveNearest?: number | null; beforeRequest?: (group: ReturnType<ReturnType<typeof someone>["at"]>, ann: ReturnType<typeof someone>, chat: string) => Promise<string | void> } = {}) {
    const existing = globalThis.fetch;
    const ann = someone();
    const chat = "oc_review_" + ann.openId;
    const group = ann.at(options.dm ? undefined : chat);
    const id = world.repos.get(repo)!.id;
    if (options.personal) {
      await authorised(ann);
      world.repos.get(repo)!.members.push(ann.account);
    }
    if (options.linked !== false && !options.dm) await registry().linkChatRepo(TENANT, chat, repo, { repo_id: id, installation, app_id: CHAT_APP, tenant_key: ORG });
    const width = options.objectIdWidth ?? 40;
    const head = "2".repeat(width), base = "1".repeat(width);
    const number = options.number ?? 7;
    const pulls = "/repos/" + repo + "/pulls/";
    const flags = { head, readOnly:options.readOnlyInstallation, closed: false, moveAtFiles: false, loseResponse: false, hideReview: false, denyWrite: false, editDuringUndo: false, loseDelete: false };
    const writes: { method: string; path: string; body: any; token: string | null }[] = [];
    const reads: { path: string; token: string | null }[] = [];
    const issuance: any[] = [];
    const reviews = new Map<number, any>();
    const allComments = new Map<number, any[]>();
    const pinCall = options.pinFirst && call("hand_over", { worker: "sandbox", title: "Inspect repository", brief: "Inspect this repository locally.", repository: "https://github.com/" + repo });
    let inlineReads = 0;
    const user = { login: "test-app[bot]", type: "Bot" };
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = new URL(input instanceof Request ? input.url : String(input));
      const path = u.pathname;
      const token = new Headers(init?.headers).get("authorization");
      if (options.replaceAfterPin && pinCall && u.host === "model.test" &&
          JSON.parse(String(init?.body)).input?.some((item: any) => item.type === "function_call_output" && item.call_id === pinCall.call_id)) {
        world.repos.get(repo)!.id = id + 1;
      }
      if (u.host !== "api.github.com") return existing(input, init);
      if (path.endsWith("/access_tokens")) {
        const asked = JSON.parse(String(init?.body));
        issuance.push(asked);
        if (flags.denyWrite && asked.permissions?.pull_requests === "write") return Response.json({}, { status: 422 });
      }
      if (path === "/app" && (env as any).GITHUB_CAPABILITY_GUIDANCE === "1") return Response.json({events:["pull_request"],permissions:{pull_requests:"write"},slug:"test-app",owner:{login:"acme",type:"Organization"}});
      if (path === "/app/installations/" + installation) return Response.json({ events: ["pull_request"], permissions: { pull_requests: flags.readOnly ? "read" : "write" } });
      if (path.startsWith("/repos/" + repo)) reads.push({ path, token });
      const selected = path.startsWith(pulls) ? Number(path.slice(pulls.length).split("/")[0]) : NaN;
      const pull = pulls + selected;
      const reviewId = selected === number ? 600 : 600 + selected;
      const commentId = selected === number ? 610 : 1000 + selected * 10;
      if (path === pull) {
        if (!token && repo === PUBLIC) return Response.json({}, { status: 429 });
        const revision = (sha: string) => ({ sha, repo: { id, full_name: repo } });
        const readStatus = typeof options.readStatus === "number" ? options.readStatus : options.readStatus?.[selected];
        if (readStatus) return Response.json({}, { status: readStatus });
        const state = flags.closed ? "closed" : options.states?.[selected] ?? "open";
        return Response.json({ id: 900 + selected, number: selected, state: state === "open" ? "open" : "closed", merged: state === "merged", base: revision(base), head: revision(flags.head) });
      }
      if (path === pull + "/files") {
        if (flags.moveAtFiles) flags.head = "3".repeat(width);
        return Response.json([{ filename: "a.ts", patch: "@@ -1,2 +1,2 @@\n-old\n+new\n same" }, { filename: "logo.png" }]);
      }
      if (path === pull + "/reviews" && init?.method === "POST") {
        const body = JSON.parse(String(init.body));
        writes.push({ method: "POST", path, body, token });
        if (options.reviewPostStatus) return Response.json({}, { status: options.reviewPostStatus });
        const review = { id: reviewId, state: "COMMENTED", commit_id: body.commit_id, user, body: body.body, pull_request_url: "https://api.github.com" + pull };
        reviews.set(selected, review);
        allComments.set(selected, body.comments.map((c: any, i: number) => ({ id: commentId + i, original_commit_id: head, original_line: c.line, ...c, pull_request_review_id: reviewId, user })));
        if (flags.loseResponse) throw new Error("response lost after commit");
        return Response.json(review, { status: 201 });
      }
      const review = reviews.get(selected);
      if (path === pull + "/reviews") return Response.json(flags.hideReview || !review ? [] : [review]);
      if (path === pull + "/reviews/" + reviewId) return Response.json(review);
      if (path === pull + "/reviews/" + reviewId + "/comments") return Response.json(allComments.get(selected) ?? []);
      if (path.startsWith("/repos/" + repo + "/pulls/comments/")) {
        const cid = Number(path.split("/").at(-1));
        const comments = allComments.get(number) ?? [];
        const found = comments.find((c) => c.id === cid);
        if (!found) return Response.json({}, { status: 404 });
        if (init?.method === "DELETE") {
          writes.push({ method: "DELETE", path, body: null, token });
          allComments.set(number, comments.filter((c) => c.id !== cid));
          if (flags.loseDelete) throw new Error("response lost after deletion");
          return new Response(null, { status: 204 });
        }
        if (++inlineReads === 2 && flags.editDuringUndo) found.body += " (edited during undo)";
        return Response.json(found);
      }
      return existing(input, init);
    });
    if (options.otherFirst) {
      model.replies([say("")]);
      await someone().at(chat).saysViaFeishu("帮我看看这个问题");
    }
    const parent = await options.beforeRequest?.(group, ann, chat);
    const handOver = (publish = true, selected = number) => call("hand_over", { worker: options.worker ?? "sandbox", title: "审阅", brief: "review", continue_from: null, repository: "https://github.com/" + repo, review_pr: publish ? selected : null, attach: publish ? options.attach ?? null : null, then: null });
    model.replies(...(pinCall ? [[pinCall]] : []), ...(options.resolveNearest === undefined ? [] : [[call("resolve_review_targets", { nearest: options.resolveNearest })]]), ...(options.selections ?? [number]).map(n => [handOver(true, n)]), ...(options.repeat ? [[handOver()]] : []), ...(options.fallback ? [[handOver(false)]] : []), ...[options.authored ?? []].flat().map(text => [call("send_message", { text, notify: null })]), [say("")]);
    const msg = await group.saysViaFeishu(options.instruction ?? ("请审阅 https://github.com/" + repo + "/pull/7"), parent || undefined);
    const started = await rowsOf(group.stub, "SELECT id, op_id FROM tasks ORDER BY created_at DESC");
    for (const row of started) fixtureTasks.add(row.id);
    const task = started.find(row => row.op_id !== (pinCall ? pinCall.call_id : null))?.id;
    const text = JSON.stringify({ commit: head, summary: "Review of the diff.", comments: [
      { path: "a.ts", line: 1, side: "RIGHT", body: "added" }, { path: "a.ts", line: 1, side: "LEFT", body: "removed" }, { path: "logo.png", line: 1, side: "RIGHT", body: "check contrast" }] });
    async function finish(proof = true, taskId = task, report = { head, base, text }) {
      expect(taskId, JSON.stringify(modelCalls.slice(-1).flatMap((v: any) => toolOutputs(v)))).toBeTruthy();
      if (proof) await runInDurableObject((env as any).TASKS.getByName(taskId), (_, state) => { state.storage.kv.put("checked_review", { task: taskId, ...report, restricted: options.restricted === true }); });
      await group.stub.taskEvent(taskId, 1, "result", { text: report.text });
      await rest(group.stub);
      return group.heard();
    }
    return { ann, chat, group, task, flags, reads, writes, issuance, msg, finish, handOver, comments: () => allComments.get(number) ?? [] };
  }

  it.each(["verified", "expires after drafting", "guest only", "restricted", "unpinned", "unconfined", "capability withdrawn", "needs input"] as const)("uses a second review adapter's host record: %s", async mode => {
    const starts: Work[] = [];
    const records = new Map<string, ReviewEvidence>();
    const cancelled: string[] = [];
    const alternate: Worker = {
      name: "pinned-reader", description: "A read-only revision reviewer", acts_as: "agent",
      options: githubReviewOptions,
      cancel: async (_env, id) => { cancelled.push(id); return "stopped"; },
      prepareStart: async () => ({ kind: "ordinary" }),
      start: async (_env, work) => { starts.push(work); return { state: "started" }; },
      revisionReview: {
        pinsRevisions: mode !== "unpinned", confinesMaterial: mode !== "unconfined",
        readEvidence: async (_env, id) => records.get(id) ?? null,
      },
    };
    const offered = adapters.workers();
    const named = adapters.workerNamed;
    const known = adapters.workerKnown;
    const spies = [
      vi.spyOn(adapters, "workers").mockImplementation(() => mode === "guest only" ? [...offered, alternate] : [alternate]),
      vi.spyOn(adapters, "workerNamed").mockImplementation(name => name === alternate.name ? alternate : named(name)),
      vi.spyOn(adapters, "workerKnown").mockImplementation(name => name === alternate.name ? alternate : known(name)),
    ];
    try {
      const s = await scenario(PRIVATE, { worker: alternate.name });
      const tools = modelCalls.find(req => req.tools)?.tools ?? [];
      const capable = mode !== "unpinned" && mode !== "unconfined";
      expect(tools.some((t: { name: string }) => t.name === "resolve_review_targets")).toBe(capable);
      const hand = tools.find((t: { name: string }) => t.name === "hand_over");
      expect(Boolean(hand?.parameters?.properties?.review_pr)).toBe(capable);
      if (!capable) {
        expect(s.task).toBeUndefined();
        expect(starts).toHaveLength(0);
        expect(s.writes).toHaveLength(0);
        return;
      }
      expect(starts, JSON.stringify(modelCalls.slice(-2).flatMap((v: any) => toolOutputs(v)))).toHaveLength(1);
      const work = starts[0]!;
      expect(work.id).toBe(s.task);
      expect(work.review?.target).toMatchObject({ repo: PRIVATE, base: { sha: "1".repeat(40) }, head: { sha: head } });
      expect(work.review).not.toHaveProperty("basis");
      if (mode === "needs input") {
        await s.group.stub.taskEvent(work.id, 1, "needs_input", { text: "need more" });
        expect(cancelled).toEqual([work.id]);
        expect(s.writes).toHaveLength(0);
        return;
      }
      if (mode === "capability withdrawn") alternate.revisionReview!.confinesMaterial = false;
      const text = JSON.stringify({ commit: head, complete: true, summary: "Read this change", comments: [] });
      if (mode !== "guest only") records.set(work.id, { task: work.id, base: work.review!.target.base.sha, head, text, restricted: mode === "restricted" });
      const published = mode === "verified" || mode === "expires after drafting";
      const inputs = resultModel({ findings: [0] }, () => { if (mode === "expires after drafting") records.delete(work.id); });
      // For successful alternate workers there is no sandbox evidence to read. Conversely a
      // matching sandbox record cannot certify a task assigned to a different adapter.
      await s.finish(!published, work.id, { base: "1".repeat(40), head, text });
      expect(s.writes.filter(w => w.method === "POST")).toHaveLength(published ? 1 : 0);
      expect(inputs).toHaveLength(published ? 1 : 0);
      if (published) {
        expect(s.group.heard()).toHaveLength(1);
        expect(s.group.heard()[0]).toContain("#pullrequestreview-600");
        expect(s.group.heard()[0]!.includes("Read this change")).toBe(mode === "verified");
      }
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
  function resultModel(answer: unknown, during?: () => void | Promise<void>) {
    const previous = globalThis.fetch;
    const inputs: string[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if (new URL(input instanceof Request ? input.url : String(input)).host === "model.test") {
        const request = JSON.parse(String(init?.body));
        if (request.text?.format?.name === "review_result") {
          expect(request.store).toBe(false);
          expect(request.tools).toBeUndefined();
          inputs.push(request.input[0].content);
          await during?.();
          return Response.json({ status: "completed", output: [say(JSON.stringify(answer))] });
        }
      }
      return previous(input, init);
    });
    return inputs;
  }

  describe.each(["DM", "group"] as const)("live Responses tool table in a Feishu %s", place => {
    it.each([
      [true, true, true], [true, true, false], [false, true, true], [false, true, false],
      [true, false, true], [true, false, false], [false, false, true], [false, false, false],
    ])("validates the live Responses tool table (reviews=%s, GitHub=%s, CI follow-up=%s)", async (review, github, follow) => {
      const ann = someone();
      const here = ann.at(place === "DM" ? undefined : "oc_tools_" + ann.openId);
      const flags = { GITHUB_FEISHU_PR_REVIEWS: review ? "1" : "0", CONNECTORS_OFF: github ? "" : "github", GITHUB_CI_FOLLOWUP: follow ? "1" : "" };
      const saved = Object.entries(flags).map(([key]) => [key, (env as any)[key]] as const);
      try {
        Object.assign(env, flags);
        model.replies([say("")]);
        await here.saysViaFeishu("review 下 https://github.com/acme/site/pull/65");
        const tables = modelCalls.filter(req => req.tools).map(req => req.tools);
        expect(tables.length).toBeGreaterThan(0);
        for (const table of tables) {
          expect(toolTableProblems(table)).toEqual([]);
          const names = table.map((tool: any) => tool.name);
          expect(names).toContain("hand_over");
          expect(names.includes("resolve_review_targets")).toBe(review && (place === "DM" || github));
          expect(names.includes("github_read")).toBe(github);
          expect(names.includes("github_api")).toBe(github);
          expect(names.includes("github_ci_follow")).toBe(github && follow);
          expect(names.includes("list_repo_watches")).toBe(place === "group" && github);
        }
      } finally {
        for (const [key, value] of saved) {
          if (value === undefined) delete (env as any)[key];
          else (env as any)[key] = value;
        }
      }
    });
  });

  it.each(["ambiguous", "tied order", "above", "bot reply", "restricted bot reply", "updated bot reply", "unmentioned"] as const)("resolves Feishu review targets in an unbound group: %s", async mode => {
    const repo = "acme/two-pulls";
    world.repos.set(repo, { id: 65001, full_name: repo, installation, private: false, members: [] });
    const reply = mode.endsWith("bot reply");
    const ambiguous = mode === "ambiguous" || mode === "tied order";
    const wrong = mode === "unmentioned";
    const s = await scenario(repo, {
      linked: false, number: 65, resolveNearest: mode === "above" ? 2 : null, selections: ambiguous || wrong ? [61] : [65, 64, 65],
      instruction: ambiguous ? "review 下" : reply ? "仔细 review，并在 github pr 里面 comment" : wrong ? "请 review #65" : "上面两个",
      beforeRequest: async (group, ann, chat) => {
        if (mode === "above") {
          // Simulate a first target created under the old per-message key before the second hand-over runs.
          await rowsOf(group.stub, `CREATE TRIGGER legacy_first_review AFTER INSERT ON meta
            WHEN NEW.key GLOB 'pr_review_request:*:65001:965' BEGIN
              UPDATE meta SET key = substr(NEW.key, 1, length(NEW.key) - length(':65001:965')) WHERE key = NEW.key;
            END`);
        }
        const teammate = someone();
        model.replies([say("")]);
        const stale = await teammate.at(chat).saysViaFeishu("先看 https://github.com/" + repo + "/pull/61");
        await rowsOf(group.stub, "UPDATE inbox SET received_at = received_at - 3600000 WHERE source_id = ?", stale);
        await registry().setFeishuAmbient(CHAT_APP, true);
        const on = await registry().enableChatAmbient(CHAT_APP, chat, "(operator)");
        await group.stub.ambient({ on: true, gen: on.gen, retention_ms: 86_400_000 }, [ann.openId, teammate.openId]);
        const hear = (n: number, session = "chat") => group.stub.hear({ source: "feishu", source_id: "om_shared_" + n, kind: "message", session_key: session,
          principal: { kind: "human", id: teammate.openId, explicit: false }, text: "https://github.com/" + repo + "/pull/" + n,
          data: { ambient: true, ambient_gen: on.gen, group: true, written_at: Date.now() } });
        await hear(65);
        if (mode === "tied order") {
          model.replies([say("")]);
          await teammate.at(chat).saysViaFeishu("再看 https://github.com/" + repo + "/pull/66");
        }
        await hear(64);
        await hear(62, "thread:another-topic");
        if (ambiguous) {
          // The second link was already heard when the request arrived, but their receipt times tie.
          await rowsOf(group.stub, `CREATE TRIGGER tie_second_link AFTER INSERT ON inbox WHEN NEW.text = 'review 下' BEGIN
            UPDATE side_chat SET written_at = json_extract(NEW.data, '$.written_at') WHERE source_id IN ('om_shared_64', 'om_shared_65');
            UPDATE side_chat SET received_at = NEW.received_at WHERE source_id = 'om_shared_64';
            UPDATE inbox SET data = json_set(data, '$.written_at', json_extract(NEW.data, '$.written_at')) WHERE text LIKE '%/pull/66';
          END`);
        }
        if (reply) {
          model.replies([call("send_message", { text: `刚才提到的是 [aoa #65](https://github.com/${repo}/pull/65) 和 [aoa #64](https://github.com/${repo}/pull/64)。`, notify: null })], [say("")]);
          await ann.at(chat).saysViaFeishu("上面两个是哪两个？");
          const row = (await rowsOf(group.stub, "SELECT outbox_id, receipt_subject FROM group_answers WHERE text LIKE '%#65%' ORDER BY outbox_id DESC LIMIT 1"))[0]!;
          if (mode === "restricted bot reply") await rowsOf(group.stub, "UPDATE said SET restricted = 1, text = text || ' secret #63' WHERE outbox_id = ?", row.outbox_id);
          const id = String(row.receipt_subject).replace("feishu:message:", "");
          expect(group.heard().some(text => text.includes(`[aoa #65](https://github.com/${repo}/pull/65)`))).toBe(true);
          // messages.get renders the bot's Markdown links as rich nodes. It is still the
          // receipt for this delivered answer that binds the reply to the approved targets.
          const updated = mode === "updated bot reply";
          const richAnswer = { message_id: id, chat_id: chat, msg_type: "post", create_time: "1000", update_time: updated ? "5000" : "1000", updated, mentions: [],
            sender: { sender_type: "app", id_type: "app_id", id: CHAT_APP, tenant_key: ORG },
            body: { content: JSON.stringify({ zh_cn: { title: "", content: [[65, 64].map(n => ({ tag: "a", text: "aoa #" + n, href: `https://github.com/${repo}/pull/${n}` }))] } }) } };
          world.received.set(id, richAnswer);
          return id;
        }
      },
    });
    const instructions = modelCalls.at(-1)?.instructions ?? "";
    expect(instructions).toContain("Use hand_over");
    const looked = modelCalls.flatMap(req => toolOutputs(req)).find(value => Array.isArray(value.targets));
    if (mode === "updated bot reply") {
      expect(looked?.targets).toEqual([]);
      expect(s.task).toBeUndefined();
      expect(s.writes).toEqual([]);
      return;
    }
    expect(looked?.targets).toContain(repo + "#65");
    expect(looked?.targets).not.toContain(repo + "#61");
    expect(looked?.targets).not.toContain(repo + "#62");
    expect(JSON.stringify(looked)).not.toContain("secret");
    expect(looked?.targets).not.toContain(repo + "#63");
    expect(s.reads.some(read => read.path.includes("/pulls/61"))).toBe(false);
    const tasks = await rowsOf(s.group.stub, "SELECT id FROM tasks");
    if (ambiguous || wrong) {
      expect(tasks).toHaveLength(0);
      expect(s.group.heard().join(" ")).toContain(ambiguous ? "你要审阅哪个 PR" : "无法从你的消息");
      if (ambiguous) {
        const order = mode === "tied order" ? [64, 66, 65] : [64, 65];
        expect(looked?.targets).toEqual(order.map(n => repo + "#" + n));
      }
      expect(s.writes).toEqual([]);
      return;
    }
    expect(tasks, JSON.stringify(modelCalls.slice(-4).flatMap(req => toolOutputs(req)))).toHaveLength(2);
    for (const task of tasks) await s.finish(true, task.id);
    expect(s.writes.map(w => [w.path, w.body.event]).sort(), JSON.stringify(s.group.heard())).toEqual([64,65].map(n => [`/repos/${repo}/pulls/${n}/reviews`, "COMMENT"]));
    for (const n of [64, 65]) expect(s.group.heard().filter(m => m.includes("已审阅 " + repo + "#" + n))).toHaveLength(1);
  });

  it.each(["restricted answer", "system watch", "other chat", "other topic", "recalled", "removed on Feishu", "ambiguous number"] as const)(
    "takes only PR identifiers from a directly replied-to watch update: %s", async mode => {
      const repo = "acme/watch-target";
      world.repos.set(repo, { id: 76001, full_name: repo, installation, private: false, members: [] });
      const words = `private-watch-detail [aoa #76](https://github.com/${repo}/pull/76) is still open`;
      const s = await scenario(repo, { linked: false, number: 76, resolveNearest: null, instruction: mode === "ambiguous number" ? "你来 review #76" : "你来review",
        beforeRequest: async (group, ann, chat) => {
          let id = "om_watch_parent";
          if (mode === "restricted answer") {
            model.replies([call("send_message", { text: words, notify: null })], [say("")]);
            await ann.at(chat).saysViaFeishu("跟进一下");
            const [delivery] = await rowsOf(group.stub, "SELECT outbox_id, receipt_subject FROM said ORDER BY outbox_id DESC LIMIT 1");
            await rowsOf(group.stub, "UPDATE said SET restricted=1 WHERE outbox_id=?", delivery.outbox_id);
            id = delivery.receipt_subject.slice("feishu:message:".length);
          } else {
            const target = { connector: "feishu", address: { app_id: CHAT_APP, chat_id: mode === "other chat" ? "oc_elsewhere" : chat,
              ...(mode === "other topic" ? { thread: "1", thread_id: "another-topic" } : {}) } };
            await rowsOf(group.stub, `INSERT INTO outbox(idem, target, text, private, status, created_at, next_at, sent_at, receipt)
              VALUES (?1, ?2, '', 1, 'sent', ?3, ?3, ?3, ?4)`, "watch-update:" + chat + ":76001:76:test", JSON.stringify(target), Date.now(), JSON.stringify({ subject: "feishu:message:" + id }));
          }
          if (mode === "recalled") await rowsOf(group.stub, "INSERT INTO revisions(subject, revision, deleted, holder) VALUES (?, 1001, 1, '')", "feishu:message:" + id);
          const message = { message_id: id, chat_id: chat, msg_type: "post", create_time: "1000", update_time: "1000", updated: false,
            mentions: [], deleted: mode === "removed on Feishu",
            sender: { sender_type: "app", id_type: "app_id", id: CHAT_APP, tenant_key: ORG },
            body: { content: JSON.stringify({ zh_cn: { content: [[{ tag: "md", text: words + (mode === "ambiguous number" ? " https://github.com/other/project/pull/76" : "") }]] } }) } };
          world.received.set(id, message);
          return id;
        } });
      const resolution = modelCalls.flatMap(req => toolOutputs(req)).find(value => Array.isArray(value.targets));
      expect(resolution).toBeDefined();
      expect(JSON.stringify(resolution)).not.toContain("private-watch-detail");
      if (mode === "system watch") expect(JSON.stringify(modelCalls)).not.toContain("private-watch-detail");
      if (mode === "restricted answer" || mode === "system watch") {
        expect(resolution!.targets).toEqual([repo + "#76"]);
        expect(resolution!.clarify).toBeFalsy();
        await s.finish();
        expect(s.writes.map(w => w.path)).toEqual([`/repos/${repo}/pulls/76/reviews`]);
      } else {
        if (mode === "ambiguous number") {
          expect(resolution!.targets).toEqual(expect.arrayContaining([repo + "#76", "other/project#76"]));
          expect(resolution!.clarify).toContain("多个仓库");
        }
        else expect(resolution!.targets).toEqual([]);
        expect(s.task).toBeUndefined();
        expect(s.writes).toEqual([]);
      }
    });

  it.each(["PR #47 review 一下", "请审阅 PR 47", "47"])("publishes a number in an independently pinned repository: %s", async instruction => {
    const s = await scenario(PRIVATE, { number: 47, instruction, pinFirst: true });
    await s.finish();
    expect(s.writes.map(w => [w.path, w.body.event])).toEqual([[`/repos/${PRIVATE}/pulls/47/reviews`, "COMMENT"]]);
  });

  it("rejects a replaced repository before reading its PR by number", async () => {
    const s = await scenario(PRIVATE, { number: 47, instruction: "PR #47 review 一下", pinFirst: true, replaceAfterPin: true });
    expect(s.task).toBeUndefined();
    expect(s.reads.some(r => r.path === `/repos/${PRIVATE}/pulls/47`)).toBe(false);
    expect(s.writes).toEqual([]);
    expect(s.group.heard().join(" ")).toContain("仓库编号");
  });

  it("asks when an unrecorded group's only known candidate is an earlier addressed PR", async () => {
    const s = await scenario(PRIVATE, { number: 61, instruction: "review 下", beforeRequest: async (_, __, chat) => {
      model.replies([say("")]);
      await someone().at(chat).saysViaFeishu("上一次讨论的是 https://github.com/" + PRIVATE + "/pull/61");
    } });
    expect(s.task).toBeUndefined();
    expect(s.reads.some(r => r.path.endsWith("/pulls/61"))).toBe(false);
    expect(s.group.heard().join(" ")).toContain("请回复那条消息");
  });

  it.each([["merged", "merged", "merged"], ["open", "merged", "closed"]] as const)("reviews %s, %s and %s with one combined receipt", async (a, b, c) => {
    const ns = [67, 68, 57];
    const s = await scenario(PRIVATE, { instruction: "好好 review 下", selections: ns, resolveNearest: null, states: { 67: a, 68: b, 57: c },
      authored: "我收到了。",
      beforeRequest: async (_, __, chat) => {
        const id = "om_three_pull_links";
        world.messages.set(id, { chat, by: someone().openId, text: ns.map(n => "https://github.com/" + PRIVATE + "/pull/" + n).join(" ") });
        return id;
      } });
    const tasks = await rowsOf(s.group.stub, "SELECT id FROM tasks ORDER BY created_at");
    expect(tasks).toHaveLength(3);
    expect(s.group.heard()).toEqual(["我收到了。"]);
    for (const t of tasks) await s.finish(true, t.id);
    const [acknowledgement, receipt] = s.group.heard();
    expect(acknowledgement).toBe("我收到了。");
    expect(s.group.heard()).toHaveLength(2);
    for (const [n, state] of [[67, a], [68, b], [57, c]] as const) {
      const line = receipt!.split("\n").find(l => l.includes(PRIVATE + "#" + n));
      expect(line).toContain(head.slice(0, 12));
      if (state !== "open") expect(line).toContain(state === "merged" ? "已合并" : "已关闭未合并");
      expect(s.writes.filter(w => w.path.endsWith("/pulls/" + n + "/reviews") && w.body.event === "COMMENT" && w.body.commit_id === head)).toHaveLength(1);
    }
  });

  it("acknowledges a dispatched review once in the DM, before the separate result receipt", async () => {
    const ack = "好，开始 review #66，完成后在这里回你。";
    let before = 0;
    const s = await scenario(PRIVATE, { dm: true, personal: true, number: 66, beforeRequest: async group => { before = group.heard().length; },
      instruction: "review 下 https://github.com/" + PRIVATE + "/pull/66", authored: [ack, "重复确认"] });
    expect(s.group.heard().slice(before)).toEqual([ack]);
    expect(s.writes).toHaveLength(0);
    const outputs = modelCalls.flatMap(req => toolOutputs(req));
    expect(outputs).toContainEqual(expect.objectContaining({ work_id: s.task, note: expect.stringContaining("acknowledgement") }));
    expect(outputs).toContainEqual({ ok: false, note: expect.stringContaining("already") });
    await s.finish();
    await s.finish();
    expect(s.group.heard().slice(before)).toEqual([ack, expect.stringContaining("已审阅 " + PRIVATE + "#66")]);
    const afterReceipt = await runInDurableObject(s.group.stub, (_, state) => {
      const store = new BrainStore(state);
      const [{ run_id }] = store.rows<{ run_id: string }>("SELECT run_id FROM outbox WHERE idem GLOB 'pr_review_batch:*'");
      return reviewMessageRefusal(store, run_id, "迟到的确认");
    });
    expect(afterReceipt).toContain("receipt has already been released");
    expect(s.writes).toHaveLength(1);
  });

  it.each(["linked", "personal"] as const)("returns a body finding from the verified private review with zero inlines: %s", async identity => {
    const s = await scenario(PRIVATE, { authored: "开始审阅。", linked: identity === "linked", personal: identity === "personal" });
    const quote = "重试可能重复提交，尚未复现。";
    const inputs = resultModel({ findings: [0] }, () => { s.flags.head = "4".repeat(40); });
    const report = { head, base: "1".repeat(40), text: JSON.stringify({ commit: head, summary: quote, comments: [] }) };
    await s.finish(true, s.task, report);
    await s.finish(true, s.task, report);
    expect(inputs).toHaveLength(1);
    expect(inputs[0]).toContain(quote);
    expect(s.group.heard()).toEqual(["开始审阅。", expect.stringContaining(quote)]);
    const text = s.group.heard()[1]!;
    expect(text).toContain("0 条行内意见");
    expect(text).toContain("只覆盖该提交");
    expect(text).toContain(head.slice(0, 12));
    expect(text).toContain("https://github.com/" + PRIVATE + "/pull/7#pullrequestreview-600");
    expect(s.writes).toHaveLength(1);
    expect(JSON.stringify(await rowsOf(s.group.stub, "SELECT text,error FROM outbox"))).not.toContain(quote);
  });

  it.each(["verbatim", "table", "preference"] as const)("respects the original request before the local preference: %s", async mode => {
    const words = mode === "verbatim" ? "，原样发我" : mode === "table" ? "，按影响、建议列表格" : "";
    const s = await scenario(PRIVATE, { instruction: "请审阅 https://github.com/" + PRIVATE + "/pull/7" + words });
    await rowsOf(s.group.stub, "INSERT OR REPLACE INTO memory VALUES ('instructions.md',?,?)",
      mode === "preference" ? "本群审阅结果按影响、建议列表格" : mode === "verbatim" ? "本群审阅结果用表格" : "本群审阅结果用原文", Date.now());
    const quote = mode === "verbatim" ? "  尚未复现。\r\n\n  两处空格。  " : "影响：可能重复发送\n建议：先验证重试";
    const inputs = resultModel({ findings: [0] });
    await s.finish(true, s.task, { head, base: "1".repeat(40), text: JSON.stringify({ commit: head, summary: quote, comments: [] }) });
    expect(s.group.heard()[0]?.split("\n\n已审阅")[0]).toBe(quote);
    expect(inputs).toHaveLength(mode === "verbatim" ? 0 : 1);
  });

  it.each(["forged", "silent", "timeout", "invalid ref", "interrupted"] as const)("uses the same fixed slot for a %s draft", async mode => {
    const s = await scenario(PRIVATE, { authored: "开始。" });
    if (mode === "interrupted") await rowsOf(s.group.stub, "INSERT INTO meta(key,value) SELECT 'pr_review_result:'||run_id,'null' FROM outbox WHERE idem GLOB 'pr_review_batch:*'");
    const inputs = resultModel(mode === "forged" ? { findings: [0], link: "https://forged.invalid", count: 37 } : mode === "invalid ref" ? { findings: [99] } : {},
      mode === "timeout" ? () => { throw new DOMException("timeout", "TimeoutError"); } : undefined);
    await s.finish();
    expect(inputs.length).toBe(mode === "interrupted" ? 0 : 1);
    expect(s.group.heard()).toEqual(["开始。", expect.stringContaining("#pullrequestreview-600")]);
    expect(s.group.heard()[1]).not.toMatch(/Review of the diff|forged.invalid|37 条/);
  });

  it.each(["external", "left", "unknown", "revoked", "restricted", "during read", "after draft"] as const)("withholds protected findings on %s", async mode => {
    const s = await scenario(PRIVATE, { restricted: mode === "restricted", authored: "开始。" });
    const canary = "HIDDEN_REVIEW_7129";
    const report = { head, base: "1".repeat(40), text: JSON.stringify({ commit: head, summary: canary, comments: [] }) };
    const inputs = resultModel({ findings: [0] }, mode === "after draft" ? () => { world.external.add(s.chat); } : undefined);
    // Keep the already-published result behind the start acknowledgement until its audience changes.
    if (mode !== "restricted" && mode !== "after draft") {
      await rowsOf(s.group.stub, "UPDATE outbox SET status='pending',next_at=? WHERE authored=1", Date.now()+60000);
      await s.finish(true, s.task, report);
      if (mode === "external") world.external.add(s.chat);
      if (mode === "left") world.gone.add(s.chat + ":" + s.ann.openId);
      if (mode === "unknown") world.chatsDown = true;
      if (mode === "revoked") await registry().unlinkChatRepo(TENANT, s.chat, PRIVATE);
      if (mode === "during read") {
        const previous = globalThis.fetch;
        vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
          if (new URL(input instanceof Request ? input.url : String(input)).pathname.endsWith("/reviews/600/comments")) world.external.add(s.chat);
          return previous(input, init);
        });
      }
      await rowsOf(s.group.stub, "UPDATE outbox SET status='sent' WHERE authored=1");
      await rest(s.group.stub);
    } else await s.finish(true, s.task, report);
    expect(inputs).toHaveLength(mode === "after draft" ? 1 : 0);
    expect(s.group.heard()[1]).toEqual(mode === "restricted" ? expect.stringContaining("本次未发表") : "已处理");
    for (const sql of ["SELECT text FROM inbox", "SELECT text,error FROM outbox", "SELECT * FROM task_events", "SELECT * FROM said", "SELECT * FROM items", "SELECT * FROM meta"])
      expect(JSON.stringify(await rowsOf(s.group.stub, sql))).not.toContain(canary);
  });

  it("composes one answer using only independently visible batch items", async () => {
    const s = await scenario(PRIVATE, { authored: "开始。", instruction: "请审阅 " + PRIVATE + "#7 和 #8", selections: [7,8] });
    const tasks = await rowsOf(s.group.stub, "SELECT json_extract(value,'$.target.number') AS number,substr(key,11) AS task FROM meta WHERE key GLOB 'pr_review:*'");
    expect(tasks).toHaveLength(2);
    const inputs = resultModel({ findings: [0] });
    await rowsOf(s.group.stub, "UPDATE outbox SET status='pending',next_at=? WHERE authored=1", Date.now()+60000);
    for (const t of tasks) await s.finish(true, t.task, { head, base: "1".repeat(40), text: JSON.stringify({
      commit: head, summary: t.number === 7 ? "可见发现。" : "HIDDEN_BATCH_71", comments: [],
    }) });
    const previous = globalThis.fetch;
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
      new URL(input instanceof Request ? input.url : String(input)).pathname.endsWith("/pulls/8")
        ? Promise.resolve(Response.json({}, { status: 404 })) : previous(input, init));
    await rowsOf(s.group.stub, "UPDATE outbox SET status='sent' WHERE authored=1");
    await rest(s.group.stub);
    expect(inputs).toHaveLength(1);
    expect(inputs[0]).not.toContain("HIDDEN_BATCH");
    expect(s.group.heard()).toEqual(["开始。", expect.stringContaining("可见发现。")]);
    expect(s.group.heard()[1]).not.toMatch(/HIDDEN_BATCH|#8\b|已处理|pull\/8/);
    expect(s.writes).toHaveLength(2);
  });

  it.each(["accepted", "rejected"] as const)("rechecks disclosure after an %s send without replaying protected text", async delivery => {
    const s = await scenario(PRIVATE, { authored: "开始。" });
    const inputs = resultModel({ findings: [0] });
    const previous = globalThis.fetch;
    let interrupted = false;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = String(init?.body ?? "");
      if (!interrupted && request.includes("#pullrequestreview-600") && init?.method === "POST") {
        interrupted = true;
        if (delivery === "rejected") return Response.json({ code: 99991400, msg: "busy" }, { status: 429 });
        await previous(input, init);
        throw new Error("connection closed after acceptance");
      }
      return previous(input, init);
    });
    await s.finish();
    expect(interrupted).toBe(true);
    expect(await rowsOf(s.group.stub, "SELECT text,status,uncertain FROM outbox WHERE idem GLOB 'pr_review_batch:*'")).toEqual([
      { text: "", status: "pending", uncertain: Number(delivery === "accepted") },
    ]);
    world.external.add(s.chat);
    await rowsOf(s.group.stub, "UPDATE outbox SET next_at=0 WHERE idem GLOB 'pr_review_batch:*'");
    await rest(s.group.stub);
    expect(inputs).toHaveLength(1);
    expect(s.group.heard()).toEqual(["开始。", delivery === "accepted" ? expect.stringContaining("Review of the diff.") : "已处理"]);
    expect((await rowsOf(s.group.stub, "SELECT status FROM outbox WHERE idem GLOB 'pr_review_batch:*'"))[0].status).toBe(delivery === "accepted" ? "unverified" : "sent");
  });

  it("keeps the result behind an acknowledgement awaiting delivery", async () => {
    const ack = "开始审阅，完成后回这里。";
    const s = await scenario(PRIVATE, { authored: ack, beforeRequest: async () => { world.messagesHeld = true; } });
    await s.finish();
    expect(s.group.heard()).toEqual([]);
    expect((await rowsOf(s.group.stub, "SELECT status FROM outbox WHERE idem GLOB 'pr_review_batch:*'"))[0].status).toBe("draft");
    world.messagesHeld = false;
    await rowsOf(s.group.stub, "UPDATE outbox SET next_at=0 WHERE authored=1 AND status='pending'");
    await rest(s.group.stub);
    expect(s.group.heard()).toEqual([ack, expect.stringContaining("已审阅")]);
  });

  it("withholds an unverifiable refused PR and acknowledges the dispatched PR once", async () => {
    const reason = "读取 " + PRIVATE + "#8 失败，暂时无法确认 PR 状态和提交，请稍后重试。";
    const ack = "开始审阅 #7，稍后汇总。";
    const s = await scenario(PRIVATE, { instruction: "review " + PRIVATE + "#7 和 #8", selections: [7, 8],
      readStatus: { 8: 503 }, authored: [reason, ack] });
    expect(s.group.heard()).toEqual([ack]);
    expect(modelCalls.flatMap(req => toolOutputs(req))).toContainEqual({ ok: false, note: expect.stringContaining("combined receipt will include that refusal") });
    await s.finish();
    expect(s.group.heard()).toEqual([ack, expect.not.stringContaining("#8")]);
    expect(s.group.heard()[1]).toContain("已审阅 " + PRIVATE + "#7");
    expect(s.writes).toHaveLength(1);
  });

  it.each([undefined, "刚才读取 acme/core#7 失败，请稍后再试。"])("delivers exactly one response for a read failure (authored=%s)", async authored => {
    const s = await scenario(PRIVATE, { readStatus: 503, fallback: true, authored: authored && [authored, "重复说明"] });
    expect(s.writes).toEqual([]);
    const heard = s.group.heard();
    expect(heard).toHaveLength(1);
    expect(heard[0]).toContain(authored ?? "读取 acme/core#7 失败");
  });

  it.each(["pull/65", "issues/61", ""])("resolves a new bare number from recent repository evidence: %s", async path => {
    const repo = "acme/context";
    world.repos.set(repo, { id: 63001, full_name: repo, installation, private: false, members: [] });
    const s = await scenario(repo, { linked: false, number: 63, instruction: "review 下 #63", resolveNearest: null,
      beforeRequest: async (_, __, chat) => {
        model.replies([say("")]);
        await someone().at(chat).saysViaFeishu(path ? "https://github.com/" + repo + "/" + path : "仓库是 " + repo);
      } });
    await s.finish();
    expect(s.writes.map(w => w.path)).toEqual(["/repos/" + repo + "/pulls/63/reviews"]);
  });

  it.each(["requester", "teammate", "yesterday"] as const)("uses only recent visible evidence from the requester beyond the nearby window: %s", async mode => {
    const repo = "acme/previous";
    world.repos.set(repo, { id: 63003, full_name: repo, installation, private: false, members: [] });
    const s = await scenario(repo, { linked: false, number: 63, instruction: "review 下 #63", resolveNearest: null,
      beforeRequest: async (group, _, chat) => {
        model.replies([say("")]);
        const id = await (mode === "teammate" ? someone().at(chat) : group).saysViaFeishu("之前看的是 https://github.com/" + repo + "/issues/44");
        const at = Date.now() - (mode === "yesterday" ? 25 : 2) * 3600_000;
        await rowsOf(group.stub, "UPDATE inbox SET received_at=?, data=json_set(data,'$.written_at',?) WHERE source_id=?", at, at, id);
      } });
    if (mode === "requester") {
      await s.finish();
      expect(s.writes).toHaveLength(1);
    } else {
      expect(s.task).toBeUndefined();
      expect(s.group.heard()).toHaveLength(1);
      expect(s.writes).toEqual([]);
    }
  });

  it.each(["next", "reply", "silent", "declarative", "expired", "wrong person", "intervening", "edit", "recall answer"] as const)("holds the original request and repository clarification together: %s", async variant => {
    const repo = "acme/clarified";
    world.repos.set(repo, { id: 63002, full_name: repo, installation, private: false, members: [] });
    const s = await scenario(repo, { linked: false, number: 63, instruction: "review 下 #63", resolveNearest: null, fallback: true,
      authored: variant === "silent" ? undefined : variant === "declarative" ? "这个仓库当前无法访问。" : "请问 #63 是哪个仓库的？",
      beforeRequest: async (_, __, chat) => {
        model.replies([say("")]);
        await someone().at(chat).saysViaFeishu("候选 acme/one 或 acme/two");
      } });
    expect(s.task).toBeUndefined();
    expect(s.group.heard()).toHaveLength(1);
    expect(s.group.heard()[0]).toContain(variant === "silent" ? "所属的 GitHub 仓库" : variant === "declarative" ? "无法访问" : "哪个仓库");
    if (variant === "expired") await rowsOf(s.group.stub,
      "UPDATE inbox SET data=json_set(data,'$.written_at',received_at-660000) WHERE source_id=?", s.msg);
    const receipt = (await rowsOf(s.group.stub, "SELECT json_extract(receipt,'$.subject') subject FROM outbox WHERE status='sent' AND receipt IS NOT NULL ORDER BY id DESC LIMIT 1"))[0]!.subject.replace("feishu:message:", "");
    if (variant === "intervening" || variant === "reply") {
      model.replies([say("")]);
      await someone().at(s.chat).saysViaFeishu("另一个话题");
    }
    model.replies([call("resolve_review_targets", { nearest: null })], ...(variant === "next" ? [[s.handOver(false)]] : []), [s.handOver()], [say("")]);
    const author = variant === "wrong person" ? someone().at(s.chat) : s.group;
    const answer = await author.saysViaFeishu(repo, variant === "reply" || variant === "wrong person" ? receipt : undefined);
    const tasks = await rowsOf(s.group.stub, "SELECT id, op_id FROM tasks");
    if (["wrong person", "intervening", "declarative", "expired"].includes(variant)) {
      expect(tasks).toEqual([]);
      return;
    }
    expect(tasks, JSON.stringify(modelCalls.slice(-1).flatMap(req => toolOutputs(req)))).toHaveLength(1);
    const bases = await rowsOf(s.group.stub, "SELECT value FROM meta WHERE key LIKE 'basis:%'");
    expect(bases.some(row => row.value.includes(s.msg) && row.value.includes(answer))).toBe(true);
    if (variant === "edit") world.received.get(s.msg)!.body.content = JSON.stringify({ text: "只查状态" });
    if (variant === "recall answer") await receiveFeishu(env as any, APP, { schema: "2.0", header: { event_type: "im.message.recalled_v1", tenant_key: ORG, app_id: CHAT_APP, create_time: String(Date.now()) }, event: { message_id: answer, chat_id: s.chat, recall_time: String(Date.now()), recall_type: "message_owner" } });
    await s.finish(true, tasks[0]!.id);
    expect(s.writes).toHaveLength(variant === "edit" || variant === "recall answer" ? 0 : 1);
  });

  it.skipIf(!__RYSTIC_REVIEW__)("publishes one Rystic inline review from a Feishu reply", async () => {
    const fixture = __RYSTIC_REVIEW__!;
    const { repo, repoId, number, head, base, comments, bridge } = fixture;
    world.repos.set(repo, { id: repoId, full_name: repo, installation, private: false, members: [] });
    const ack = "开始审阅这个 PR，完成后回这里。";
    const s = await scenario(repo, { number, instruction: "review 下", resolveNearest: null, repeat: true, authored: [ack, "重复确认"],
      beforeRequest: async (_, __, chat) => {
        const fallback = globalThis.fetch;
        vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
          const url = new URL(input instanceof Request ? input.url : String(input));
          if (url.host === "api.github.com" && url.pathname.includes("/pulls/")) {
            expect(init?.redirect).toBe("manual");
            return networkFetch(bridge + url.pathname + url.search, init).catch(error => {
              console.error("Rystic bridge", url.pathname, String(error));
              throw error;
            });
          }
          return fallback(input, init);
        });
        const id = "om_rystic_quoted_link";
        world.messages.set(id, { chat, by: someone().openId, text: `https://github.com/${repo}/pull/${number}`, updated: true });
        return id;
      } });
    const outcome = () => JSON.stringify({ messages: s.group.heard(), toolOutputs: modelCalls.flatMap(req => toolOutputs(req)) });
    expect(await rowsOf(s.group.stub, "SELECT id FROM tasks"), outcome()).toHaveLength(1);
    expect(s.group.heard()).toEqual([ack]);
    const report = { head, base, text: JSON.stringify({ commit: head, summary: "Review of the Rystic fixture diff.", comments,
      ...(fixture.merged ? { complete: false, coverage_reason: "A generated hunk was unreadable." } : { complete: true }),
    }) };
    const resultInputs = resultModel({ findings: [0] });
    await s.finish(true, s.task, report);
    await s.finish(true, s.task, report);
    expect(resultInputs).toHaveLength(1);
    const receipts = s.group.heard().filter(text => text.includes(`已审阅 ${repo}#${number}`));
    expect(receipts, outcome()).toHaveLength(1);
    expect(s.group.heard(), outcome()).toEqual([ack, receipts[0]]);
    expect(receipts[0]).toContain("Review of the Rystic fixture diff.");
    expect(receipts[0]).toContain("https://github.com/" + repo + "/pull/" + number + "#pullrequestreview-");
    if (fixture.merged) {
      expect(receipts[0]).toContain("已合并");
      expect(receipts[0]).toContain("部分覆盖");
    }
  });

  it.each(["Feishu enrichment", "human edit"] as const)("checks the digest and PR target of a quoted rich post after %s", async variant => {
    const repo = PRIVATE;
    const original = "https://github.com/" + repo + "/pull/65";
    const changed = "https://github.com/" + repo + "/pull/66";
    const id = "om_contract_parent";
    const parentPost = (href: string, user: string) => ({ title: "", content: [[{ tag: "at", user_id: user }, { tag: "text", text: " 看下 " }, { tag: "a", text: "PR", href }]] });
    const s = await scenario(repo, { number: 65, instruction: "review 下", beforeRequest: async (group, ann, chat) => {
      const author = someone();
      const time = String(Date.now());
      const stored = {
        message_id: id, chat_id: chat, msg_type: "post", create_time: time, update_time: String(Number(time) + 4000), updated: true,
        sender: { sender_type: "user", id: author.openId, id_type: "open_id", tenant_key: ORG },
        body: { content: JSON.stringify({ zh_cn: parentPost(original, "@_user_8") }) },
        mentions: [{ key: "@_user_8", id: CHAT_APP, id_type: "app_id", name: "Agent" }],
      };
      world.received.set(id, stored);
      const envelope = { schema: "2.0", header: { event_type: "im.message.receive_v1", app_id: CHAT_APP, tenant_key: ORG },
        event: { sender: { sender_type: "user", tenant_key: ORG, sender_id: { open_id: author.openId } },
          message: { message_id: id, chat_id: chat, chat_type: "group", create_time: time, message_type: "post",
            content: JSON.stringify(parentPost(original, "@_user_1")), mentions: [{ key: "@_user_1", id: { open_id: "ou_bot" }, name: "Agent", mentioned_type: "bot" }] } } };
      model.replies([say("")]);
      await receiveFeishu(env as any, APP, envelope);
      await rest(group.stub);
      const [parent] = await rowsOf(group.stub, "SELECT data, text FROM inbox WHERE source_id = ?", id);
      const data = JSON.parse(parent.data);
      expect(data.content_digest).toMatch(/^[0-9a-f]{64}$/);
      expect(pullMentions(parent.text)).toEqual([{ repo, number: 65 }]);
      const scope = { tenant: TENANT, kind: "chat" as const, id: chat };
      const check = () => currentRevisionFeishu(env as any, scope, { data }, "feishu:message:" + id);
      expect(await check()).toEqual({ edited: false, revision: Number(stored.update_time) });
      if (variant === "human edit") {
        stored.body.content = JSON.stringify({ zh_cn: parentPost(changed, "@_user_8") });
        expect(await check()).toEqual({ edited: true, revision: Number(stored.update_time) });
      }
      const quoted = await quotedBy("t-app", APP, chat, id, { open_id: ann.openId, tenant_key: ORG }, undefined, true);
      const ancestor = await quotedBy("t-app", APP, chat, id, { open_id: author.openId, tenant_key: ORG }, undefined, "ancestor");
      expect(ancestor).toMatchObject({ text: (quoted as { text: string }).text, snapshot: (quoted as { snapshot: unknown }).snapshot });
      expect(quoted).toHaveProperty("snapshot.content_digest");
      if (quoted === "lapsed") throw new Error("Feishu rejected the fixture credential");
      expect(quoted.snapshot!.content_digest === data.content_digest).toBe(variant !== "human edit");
      expect(pullMentions(quoted.text!)).toEqual([{ repo, number: variant === "human edit" ? 66 : 65 }]);
      return id;
    } });
    if (variant === "human edit") {
      expect(s.task).toBeUndefined();
      expect(s.writes).toEqual([]);
    } else {
      await s.finish();
      expect(s.writes.map(w => [w.path, w.body.event])).toEqual([[`/repos/${repo}/pulls/65/reviews`, "COMMENT"]]);
    }
  });

  it("uses the exact human message replied to even when its PR is outside the recent window", async () => {
    const s = await scenario(PRIVATE, { number: 65, instruction: "仔细 review", beforeRequest: async (group, _, chat) => {
      model.replies([say("")]);
      const source = await someone().at(chat).saysViaFeishu("https://github.com/" + PRIVATE + "/pull/65");
      await rowsOf(group.stub, "UPDATE inbox SET received_at = received_at - 3600000 WHERE source_id = ?", source);
      return source;
    } });
    await s.finish();
    expect(s.writes.map(w => [w.path, w.body.event])).toEqual([[`/repos/${PRIVATE}/pulls/65/reviews`, "COMMENT"]]);
  });

  it.each([
    ["unbound with a grant", false, false, true, "personal"],
    ["unbound without a grant", false, false, false, "anonymous"],
    ["bound group", true, false, true, "installation"],
    ["installed in DM", false, true, true, "installation"],
  ] as const)("reads the same public PR with the same identity for the tool and review: %s", async (_place, linked, dm, personal, expected) => {
    const repo = "acme/public-pull";
    const path = "/repos/" + repo + "/pulls/7";
    world.repos.set(repo, { id: 177, full_name: repo, installation, private: false, members: [] });
    const s = await scenario(repo, { linked, dm, personal });
    const requests = () => s.reads.filter(r => r.path === path).map(({ token }) => {
      if (!token) return "anonymous";
      if (token === "Bearer ghs_" + installation) return "installation";
      return world.tokens.get(token.replace(/^Bearer /, ""))?.account === s.ann.account ? "personal" : "unexpected";
    });
    expect(requests()).toEqual([expected]);
    expect(s.task).toBeTruthy();
    const binding = JSON.parse((await rowsOf(s.group.stub, "SELECT value FROM meta WHERE key=?", "pr_review:" + s.task))[0]!.value);
    expect(binding.visibility.installationRead).toBe(expected === "installation");
    expect(binding.visibility.personal?.account).toBe(expected === "personal" ? s.ann.account : undefined);
    s.reads.length = 0;
    const ctx = { env, scope: dm ? { tenant: TENANT, kind: "user", id: s.ann.openId } : { tenant: TENANT, kind: "chat", id: s.chat },
      origin: { app_id: CHAT_APP, tenant_key: ORG }, person: s.ann.openId, said: [{ text: repo, data: {} }],
      callId: "read-public-pull", recent: [], identified: vi.fn(), outcome: vi.fn(), unsteered: vi.fn(async () => true) };
    expect(await githubApi.run(ctx as any, { method: "GET", repo, path })).toMatchObject({ by: expected === "personal" ? "person" : expected });
    expect(requests()).toEqual([expected]);
    await s.finish();
    expect(s.writes.map(w => w.body.event)).toEqual(["COMMENT"]);
  });

  it.each(["unchanged", "repository replaced", "binding removed"])("guided review resumes each original numbered PR on its pinned repository: %s", async variant => {
    (env as any).GITHUB_CAPABILITY_GUIDANCE = "1";
    try {
      const s = await scenario(PRIVATE, {
        number: 47, selections: [47, 48], repeat: true, pinFirst: true, readOnlyInstallation: true,
        instruction: "请审阅 PR #47 和 PR #48，并把审阅意见发到 GitHub",
      });
      const tasks = await rowsOf(s.group.stub, "SELECT t.id FROM tasks t JOIN meta m ON m.key = 'pr_review:' || t.id");
      expect(tasks).toHaveLength(2);
      for (const task of tasks) await s.finish(true, task.id);
      expect(await rowsOf(s.group.stub, "SELECT task_id FROM review_setup_waits")).toHaveLength(2);
      expect(s.writes).toEqual([]);
      s.flags.readOnly = false;
      if (variant === "repository replaced") world.repos.get(PRIVATE)!.id++;
      if (variant === "binding removed") await registry().unlinkChatRepo(TENANT, s.chat, PRIVATE);
      for (let pass = 0; pass < 2; pass++) {
        await rowsOf(s.group.stub, "UPDATE review_setup_waits SET next_at=0");
        await runDurableObjectAlarm(s.group.stub);
      }
      const paths = variant === "unchanged" ? [47, 48].map(n => `/repos/${PRIVATE}/pulls/${n}/reviews`) : [];
      expect(s.writes.map(w => w.path).sort()).toEqual(paths);
      expect(await rowsOf(s.group.stub, "SELECT task_id FROM review_setup_waits")).toEqual([]);
    } finally { delete (env as any).GITHUB_CAPABILITY_GUIDANCE; }
  });

  it.each(["post", "notify", "head moved", "expired", "lost response"])("guided review completes locally and resumes the frozen request: %s", async variant => {
    (env as any).GITHUB_CAPABILITY_GUIDANCE = "1";
    try {
      const instruction = (variant === "notify" ? "请审阅" : "请审阅并发表到 PR") + " https://github.com/acme/core/pull/7";
      const s = await fixtureStep("starting the review", () => scenario(PRIVATE, { readOnlyInstallation: true, instruction }));
      await fixtureStep("delivering the local review", () => s.finish());
      expect(s.writes).toHaveLength(0);
      expect(s.group.heard().some(m => m.includes("发表权限待开通"))).toBe(false);
      expect(await rowsOf(s.group.stub, "SELECT status FROM outbox WHERE idem GLOB 'pr_review_batch:*'")).toEqual([{ status: "draft" }]);
      s.flags.readOnly = false;
      if (variant === "head moved") s.flags.head = "3".repeat(40);
      if (variant === "lost response") s.flags.loseResponse = true;
      // A lost POST response leaves one reconciliation due later. Drive that deadline without sleeping.
      async function advance(first: boolean) {
        const due = await rowsOf(s.group.stub,
          "UPDATE review_setup_waits SET next_at = 0, expires = CASE WHEN ? THEN 0 ELSE expires END WHERE task_id = ? RETURNING task_id",
          variant === "expired" ? 1 : 0, s.task);
        if (first) expect(due).toEqual([{ task_id: s.task }]);
        await rest(s.group.stub);
      }
      await fixtureStep("resuming the original request", () => advance(true));
      await fixtureStep("checking for duplicate delivery", () => advance(false));
      const posted = variant === "post" || variant === "lost response";
      expect(s.writes).toHaveLength(posted ? 1 : 0);
      expect(s.group.heard().filter(m => m.includes(posted ? "条行内意见" : variant === "expired" ? "等待已到期" : variant === "notify" ? "现在可以" : "PR 已变化"))).toHaveLength(1);
    } finally { delete (env as any).GITHUB_CAPABILITY_GUIDANCE; }
  }, 20_000);

  it("posts one COMMENT for review 下 in an unbound group with a Feishu link preview and the requester’s attachment", async () => {
    const repo = "gxcsoccer/always-on-agents";
    world.repos.set(repo, { id: 27501, full_name: repo, installation, private: false, members: [] });
    const instruction = `review 下 https://github.com/${repo}/pull/275`;
    const s = await scenario(repo, { linked: false, number: 275, instruction, attach: ["m1"] });
    await s.finish();
    expect(world.received.get(s.msg)).toMatchObject({ updated: true, msg_type: "text" });
    expect(await rowsOf(s.group.stub, "SELECT id FROM tasks")).toHaveLength(1);
    expect(await rowsOf(s.group.stub, "SELECT task_id FROM task_material")).toEqual([]);
    expect(s.reads).toContainEqual({ path: `/repos/${repo}/pulls/275`, token: null });
    expect(s.writes).toHaveLength(1);
    expect(s.writes[0]).toMatchObject({ path: `/repos/${repo}/pulls/275/reviews`, body: { event: "COMMENT" } });
  });

  it.each(["private feedback", "hidden PR", "another person’s attachment", "read-only installation"])("explains %s to the person and blocks silent unpublished redispatch", async (reason) => {
    const privateFeedback = reason === "private feedback";
    const other = reason === "another person’s attachment";
    const readOnly = reason === "read-only installation";
    const s = await scenario(PRIVATE, {
      linked: privateFeedback || other || readOnly,
      instruction: (privateFeedback ? "只给我看 " : "review 下 ") + "https://github.com/acme/core/pull/7",
      attach: ["m1"], fallback: true, otherFirst: other, readOnlyInstallation: readOnly,
    });
    const why = privateFeedback ? "只给你看" : other ? "其他人的消息" : readOnly ? "没有 PR 写权限" : "没有查看权限";
    expect(s.group.heard().filter(line => line.includes(why))).toHaveLength(1);
    const outputs = modelCalls.flatMap(req => toolOutputs(req)).filter(value => value.error);
    expect(outputs.some(value => value.error.includes(why))).toBe(true);
    expect(outputs.some(value => value.error.includes("review_pr: null"))).toBe(true);
    expect(await rowsOf(s.group.stub, "SELECT id FROM tasks")).toEqual([]);
    expect(s.writes).toEqual([]);
  });

  it("reviews a merged PR in a SHA-256 repository at its complete frozen head", async () => {
    const s = await scenario(PRIVATE, { objectIdWidth: 64, states: { 7: "merged" }, repeat: true });
    const rows = await rowsOf(s.group.stub, "SELECT value FROM meta WHERE key=?", "pr_review:" + s.task);
    const { target } = JSON.parse(rows[0]!.value);
    expect(target).toMatchObject({ state: "merged", base: { sha: "1".repeat(64) }, head: { sha: "2".repeat(64) } });
    await s.finish();
    await s.finish();
    expect(s.writes).toHaveLength(1);
    expect(s.writes[0]).toMatchObject({ method: "POST", body: { event: "COMMENT", commit_id: target.head.sha } });
    expect(s.writes[0]!.body.comments).toHaveLength(2);
    expect(s.group.heard()).toEqual([expect.stringContaining("已合并")]);
  });

  it.each([40, 64] as const)("posts one App COMMENT on a %i-digit commit with two actual inline IDs and one receipt", async width => {
    const s = await scenario(PRIVATE, { objectIdWidth: width });
    const heard = await s.finish();
    expect(s.writes).toHaveLength(1);
    expect(s.writes[0]).toMatchObject({ method: "POST", token: "Bearer ghs_88", body: { event: "COMMENT", commit_id: "2".repeat(width), body: expect.stringContaining("no textual patch") } });
    expect(s.writes[0]!.body.comments).toHaveLength(2);
    expect(heard.filter((m) => m.includes("2 条行内意见"))).toHaveLength(1);
    expect(s.issuance).toContainEqual({ repositories: ["core"], permissions: { pull_requests: "write" } });
    await s.finish();
    expect(s.writes).toHaveLength(1);
    async function remove(id: number, words: string) {
      model.replies([call("send_review", { work_id: s.task, undo_inline: id, commit: null, summary: "", comments: [] })], [say("")]);
      await s.group.saysViaFeishu(words);
    }
    await remove(610, "删除评论 611");
    s.comments()[1]!.body += " (edited)";
    await remove(611, "删除评论 611");
    expect(s.writes).toHaveLength(1);
    await remove(610, "删除评论 610");
    await remove(610, "删除评论 610");
    expect(s.writes.map((w) => [w.method, w.path])).toEqual([["POST", "/repos/acme/core/pulls/7/reviews"], ["DELETE", "/repos/acme/core/pulls/comments/610"]]);
  });

  it("reconciles a lost deletion response without deleting twice", async () => {
    const s = await scenario();
    await s.finish();
    s.flags.loseDelete = true;
    for (let i = 0; i < 2; i++) {
      model.replies([call("send_review", { work_id: s.task, undo_inline: 610, commit: null, summary: "", comments: [] })], [say("")]);
      await s.group.saysViaFeishu("删除评论 610");
      expect(modelCalls.slice(-1).flatMap((r: any) => toolOutputs(r))).toContainEqual({ state: "gone" });
    }
    expect(s.writes.map((r) => r.method)).toEqual(["POST", "DELETE"]);
  });

  it("rechecks the inline body at the final delete claim", async () => {
    const s = await scenario();
    await s.finish();
    s.flags.editDuringUndo = true;
    model.replies([call("send_review", { work_id: s.task, undo_inline: 610, commit: null, summary: "", comments: [] })], [say("")]);
    await s.group.saysViaFeishu("删除评论 610");
    expect(s.writes.map((r) => r.method)).toEqual(["POST"]);
  });

  it("retains GitHub's refusal status for the receipt after a repeated result", async () => {
    const s = await scenario(PRIVATE, { reviewPostStatus: 422 });
    await s.finish();
    await s.finish();
    expect(s.writes).toHaveLength(1);
    expect(s.group.heard()).toEqual([expect.stringContaining("GitHub 拒绝发表这次审阅（HTTP 422）")]);
  });

  it.each(["explicit reason", "older summary"] as const)("publishes a partial review once and quotes the reviewer's %s", async mode => {
    const s = await scenario(PRIVATE, { objectIdWidth: 64 });
    const reason = "Could not read the generated diff.\nAsked @maintainer for the text.";
    const sha = "2".repeat(64);
    const report = { head: sha, base: "1".repeat(64), text: JSON.stringify({
      commit: sha, complete: false, summary: mode === "older summary" ? reason : "Reviewed the remaining files.",
      ...(mode === "explicit reason" ? { coverage_reason: reason } : {}),
      comments: [{ path: "a.ts", line: 1, side: "RIGHT", body: "Check the new value." }],
    }) };
    s.flags.loseResponse = true;
    await s.finish(true, s.task, report);
    await s.finish(true, s.task, report);
    expect(s.writes).toHaveLength(1);
    expect(s.writes[0]!.body).toMatchObject({ event: "COMMENT", commit_id: sha, comments: [expect.objectContaining({ path: "a.ts", line: 1 })] });
    expect(s.writes[0]!.body.body.startsWith("**Partial coverage**\n\n> Could not read the generated diff.\n> Asked `@maintainer`")).toBe(true);
    expect(s.group.heard()).toEqual([expect.stringContaining("部分覆盖")]);
    expect(s.group.heard()[0]).not.toContain("generated diff");
  });

  it.each([
    ["missing", "没有提供该任务的审阅记录"], ["task", "属于另一个任务"], ["head", "与冻结的提交不符"],
    ["report head", "与冻结的 head 不符"], ["text", "保存的审阅内容不一致"],
    ["malformed", "JSON 格式或字段无效"], ["restricted", "无法核实可向该 PR 读者披露"],
    ["advisory", "安全公告"], ["draft_release", "草稿"], ["other_repo", "另一个仓库"],
  ])("gives a specific refusal for %s review evidence", async (kind, why) => {
    const s = await scenario();
    const report = { base: "1".repeat(40), head, text: kind === "malformed" ? "not JSON" : JSON.stringify({
      commit: kind === "report head" ? "4".repeat(40) : head, complete: false, summary: "Private reason", comments: [],
    }) };
    if (kind !== "missing") {
      const proof = { ...report, task: kind === "task" ? "other-task" : s.task, head: kind === "head" ? "3".repeat(40) : head,
        text: kind === "text" ? "old report" : report.text, restricted: ["restricted","advisory","draft_release","other_repo"].includes(kind), source: kind === "restricted" ? "Private reason" : kind };
      await runInDurableObject((env as any).TASKS.getByName(s.task), (_, state) => { state.storage.kv.put("checked_review", proof); });
    }
    const messages = await s.finish(false, s.task, report);
    expect(s.writes).toEqual([]);
    expect(messages).toEqual([expect.stringContaining(why)]);
    expect(messages[0]).not.toContain("Private reason");
  });

  it.each(["issues/68", "pulls/10", "commits/main/check-runs", "actions/jobs/7/logs", "public dependency"])("posts the checked review after a reader-visible source: %s", async route => {
    const s = await scenario();
    const repo = route === "public dependency" ? "public/code" : PRIVATE;
    const path = "/repos/" + repo + "/" + (route === "public dependency" ? "contents/README" : route);
    const source = restrictedSource(PRIVATE, path, { repo, anonymous: repo !== PRIVATE });
    const report = { head, base: "1".repeat(40), text: JSON.stringify({ commit: head, summary: "A review based on shared evidence.", comments: [] }) };
    await runInDurableObject((env as any).TASKS.getByName(s.task), (_, state) => {
      state.storage.kv.put("checked_review", { task: s.task, ...report, restricted: !!source, source });
    });
    expect(await s.finish(false, s.task, report)).toEqual([expect.stringContaining("0 条行内意见")]);
    expect(s.writes).toHaveLength(1);
  });

  it("preserves the requester's focus and the hand-over brief ahead of the structured report format", async () => {
    const instruction = "帮我从重复提交的角度看看 https://github.com/acme/core/pull/7，重点检查并发重试";
    const s = await scenario(PRIVATE, { instruction });
    expect(s.task).toBeTruthy();
    const calls = await (env as any).TASKS.getByName(s.task).calls();
    const started = calls.find((entry: any) => entry.method === "start").args;
    expect(started.prompt).toContain(instruction);
    expect(started.prompt).toContain("review");
    expect(started.prompt).toContain("run appropriate local checks");
    expect(started.prompt).toContain("complete: true when you have read every changed file and hunk");
    expect(started.prompt).toContain("If tests, builds or integration checks could not run, describe that limitation in the summary; keep complete: true");
    expect(started.prompt).toContain("complete: false only when some changed files or hunks were not read");
  });

  it("two distinct model hand-overs for one human request share one worker and one GitHub review", async () => {
    const s = await scenario(PRIVATE, { repeat: true });
    expect(await rowsOf(s.group.stub, "SELECT id FROM tasks")).toHaveLength(1);
    await s.finish();
    expect(s.writes).toHaveLength(1);
  });

  it.each(["dm", "linked"])("uses an eligible public installation without anonymous reads (%s)", async (place) => {
    const s = await scenario(PUBLIC, { dm: place === "dm" });
    await s.finish();
    expect(s.writes).toHaveLength(1);
    expect(s.reads.filter((r) => !r.token)).toEqual([]);
  });

  it.each(["no installation write", "moved while mapping", "member left", "unlink", "relink", "private now", "request edited", "request withdrawn", "no checkout", "closed", "asking again"])("sends no review after %s", async (reason) => {
    const repo = reason === "private now" ? PUBLIC : PRIVATE;
    const s = await scenario(repo);
    switch (reason) {
      case "no installation write": s.flags.denyWrite = true; break;
      case "moved while mapping": s.flags.moveAtFiles = true; break;
      case "member left": world.gone.add(s.chat + ":" + s.ann.openId); break;
      case "unlink":
      case "relink":
        await registry().unlinkChatRepo(TENANT, s.chat, repo);
        if (reason === "relink") await registry().linkChatRepo(TENANT, s.chat, repo, { repo_id: 102, installation, app_id: CHAT_APP, tenant_key: ORG });
        break;
      case "private now": world.repos.get(repo)!.private = true; break;
      case "request withdrawn":
        await receiveFeishu(env as any, APP, { schema: "2.0", header: { event_type: "im.message.recalled_v1", tenant_key: ORG, app_id: CHAT_APP, create_time: String(Date.now()) }, event: { message_id: s.msg, chat_id: s.chat, recall_time: String(Date.now()), recall_type: "message_owner" } });
        break;
      case "request edited": world.received.get(s.msg)!.body.content = JSON.stringify({ text: "请先等等" }); break;
      case "closed": s.flags.closed = true; break;
      case "asking again":
        model.replies([say("")]);
        await s.group.saysViaFeishu("请先等等，不要发");
        break;
    }
    const heard = await s.finish(reason !== "no checkout");
    expect(s.writes).toEqual([]);
    if (reason === "no installation write") expect(heard.join(" ")).toContain("未能取得这个仓库的 PR 写入凭证");
    if (reason === "member left" || reason === "unlink" || reason === "private now") expect(heard.join(" ")).not.toContain(head.slice(0, 12));
  });

  it.each(["dm", "group"])("requires a current personal grant to review a private PR outside its linked group (%s)", async (place) => {
    const no = await scenario(PRIVATE, { linked: false, dm: place === "dm" });
    expect(no.task).toBeUndefined();
    const yes = await scenario(PRIVATE, { linked: false, dm: place === "dm", personal: true });
    await yes.finish();
    expect(yes.reads.some((r) => r.path.endsWith("/pulls/7") && r.token?.includes("ghu_"))).toBe(true);
    expect(yes.writes.map((r) => r.method)).toEqual(["POST"]);
  });

  it("checks task liveness after the App's last target read", async () => {
    const s = await scenario();
    const brainId = s.group.stub.id.toString();
    const original = globalThis.fetch;
    let planning = false, checked = 0;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(input instanceof Request ? input.url : String(input)).pathname;
      if (path.endsWith("/pulls/7/files")) planning = true;
      if (planning && path.endsWith("/pulls/7") && ++checked === 2)
        await rowsOf((env as any).BRAIN.get((env as any).BRAIN.idFromString(brainId)), "UPDATE tasks SET status='cancelled' WHERE id=?", s.task);
      return original(input, init);
    });
    try {
      await s.finish();
      expect(checked).toBeGreaterThanOrEqual(2);
      expect(s.writes).toEqual([]);
    } finally {
      vi.stubGlobal("fetch", original);
    }
  });

  it("retries the same report when the Brain was unreachable before the claim", async () => {
    const s = await scenario();
    await runInDurableObject(s.group.stub, (brain: any) => {
      vi.spyOn(Object.getPrototypeOf(brain), "aboutToSend").mockRejectedValueOnce(new Error("temporarily unreachable"));
    });
    try {
      await expect(s.finish()).rejects.toThrow("Retry this report");
    } finally {
      await runInDurableObject(s.group.stub, (brain: any) => { vi.mocked(Object.getPrototypeOf(brain).aboutToSend).mockRestore(); });
    }
    expect(s.writes).toHaveLength(0);
    expect(await rowsOf(s.group.stub, "SELECT 1 FROM task_events WHERE task_id=? AND seq=1", s.task)).toEqual([]);
    expect((await s.finish()).join(" ")).toContain("2 条行内意见");
    await s.finish();
    expect(s.writes.map((r) => r.method)).toEqual(["POST"]);
  });

  it("reconciles a lost GitHub response using only reads; another result cannot cause another POST", async () => {
    const s = await scenario();
    s.flags.loseResponse = true;
    expect((await s.finish()).join(" ")).toContain("2 条行内意见");
    await s.finish();
    expect(s.writes).toHaveLength(1);
  });

  it("retries a failed Feishu receipt without sending the GitHub review again", async () => {
    const s = await scenario();
    world.messagesHeld = true;
    await s.finish();
    expect(s.writes).toHaveLength(1);
    expect(s.group.heard().join(" ")).not.toContain("2 条行内意见");
    world.messagesHeld = false;
    await rowsOf(s.group.stub, "UPDATE outbox SET next_at = 0 WHERE idem = 'pr_review_batch:' || (SELECT run_id FROM task_run WHERE task_id=?)", s.task);
    await rest(s.group.stub);
    expect(s.group.heard().filter((m) => m.includes("2 条行内意见"))).toHaveLength(1);
    expect(s.writes).toHaveLength(1);
  });

  it("asks only for a receipt after an ambiguous send, even after publication is switched off", async () => {
    const s = await scenario();
    s.flags.loseResponse = s.flags.hideReview = true;
    expect((await s.finish()).join(" ")).toContain("待核实");
    s.flags.hideReview = false;
    delete (env as any).GITHUB_FEISHU_PR_REVIEWS;
    model.replies([call("send_review", { work_id: s.task, undo_inline: null, commit: null, summary: "", comments: [] })], [say("")]);
    await s.group.saysViaFeishu("查一下审阅回执");
    expect(modelCalls.slice(-1).flatMap((r: any) => toolOutputs(r))).toContainEqual({ state: "posted", receipt: { review: 600, inline: [610, 611] } });
    expect(s.writes.map((r) => r.method)).toEqual(["POST"]);
  });

  it("losing the personal credential before posting stops a private DM review", async () => {
    const s = await scenario(PRIVATE, { linked: false, dm: true, personal: true });
    for (const token of world.tokens.values()) if (token.account === s.ann.account) token.good = false;
    await s.finish();
    expect(s.writes).toEqual([]);
  });

  it("checks the run for interjections again even if they arrive after dispatch", async () => {
    const s = await scenario();
    const other = someone();
    model.replies([say("")]);
    await other.at(s.chat).saysViaFeishu("也帮我看下另外一个 PR");
    // A different run elsewhere in this group is irrelevant. A message injected into the
    // original run is steering, including one from another user.
    await rowsOf(s.group.stub, "UPDATE inbox SET run_id = (SELECT run_id FROM task_run WHERE task_id = ?) WHERE json_extract(principal,'$.id') = ?", s.task, other.openId);
    await s.finish();
    expect(s.writes).toEqual([]);
  });

  it.each(["只给我看", "查下状态", "批准", "要求修改"])("an ordinary hand-over cannot add publication to %s", async (request) => {
    const s = await scenario(PRIVATE, { instruction: request + " https://github.com/acme/core/pull/7" });
    expect(s.task).toBeUndefined();
    expect(s.writes).toEqual([]);
  });
});
