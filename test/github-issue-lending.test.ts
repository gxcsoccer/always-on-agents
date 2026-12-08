/**
 * Lending a person's own GitHub authorisation to sandbox work they asked for.
 */
import { useGithubLending, usePersonalHandoff, useDraftPull, usePullUndo } from "./github-issue-fixtures";
import { assertConnectorParity } from "./assert-connector-parity";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { lendsTo, standsUnder } from "../src/connectors/github-app";
import { githubConnector } from "../src/connectors/github";
import { PERSONAL_WRITERS, githubUndo, grantName } from "../src/connectors/github-grant";
import { lendForStart, lendHolds, lentHolds, lentRepos, lentToken, linkHolds, type PersonLend } from "../src/connectors/github-lend";
import { sandboxWorker } from "../src/workers/sandbox/worker";
import { privateSessionKey, scopeName } from "../src/events";
import { call, model, modelCalls, say } from "./helpers";
import { TENANT, CHAT_APP, ORG, PUBLIC, PRIVATE, world, rowsOf, registry, rest, someone, linkOn, consent, confirm, toolOutputs, opens, STANDS, reported, done, begun, authorised, setupGithubWorld } from "./github-world";

beforeEach(setupGithubWorld);

assertConnectorParity();

describe("lending a person's own GitHub authorisation to sandbox work they asked for", () => {
  const { SESSION, INSTALLED, SECRET, about, lent } = useGithubLending();
  it("holds a chat's link made for a repository known by its number to that repository and its installation: when lending, and when what the work came to is taken in", async () => {
    const chat = "oc_numbered";
    const scope = scopeName({ tenant: TENANT, kind: "chat", id: chat });
    const made = await registry().linkChatRepo(TENANT, chat, PRIVATE, { repo_id: 102, installation: INSTALLED, app_id: CHAT_APP, tenant_key: ORG });
    const under = `link:${made.version}`;
    expect(await lendsTo(env as any, { scope }, PRIVATE, "read")).toBe(true);
    expect(await standsUnder(env as any, scope, PRIVATE, under)).toBe("holds");
    // Another link's name, or the link taken away: gone. (The repository's own conversation stands by itself.)
    expect(await standsUnder(env as any, scope, PRIVATE, "link:another")).toBe("gone");
    expect(await standsUnder(env as any, scopeName({ tenant: TENANT, kind: "repo", id: PRIVATE }), PRIVATE, "repo")).toBe("holds");
    expect(await standsUnder(env as any, scope, PRIVATE, "repo")).toBe("gone");
    // GitHub gives no answer about the installation: not known, which is neither. Nothing is lent meanwhile.
    world.appDown = true;
    await expect(standsUnder(env as any, scope, PRIVATE, under)).rejects.toThrow(/could not be found out/);
    // (What waits on the link is not told "never" for that, which would end it: it is asked again.)
    await expect(linkHolds(env as any, { tenant: TENANT, kind: "chat", id: chat }, "link", PRIVATE)).rejects.toThrow(/could not be found out/);
    vi.useFakeTimers({ now: Date.now() + 31_000, toFake: ["Date"] });
    try {
      expect(await lendsTo(env as any, { scope }, PRIVATE, "read")).toBe(false);
      world.appDown = false;
      expect(await lendsTo(env as any, { scope }, PRIVATE, "read")).toBe(true);
      // The name comes to mean another repository: said outright, and it is gone.
      world.repos.set(PRIVATE, { ...world.repos.get(PRIVATE)!, id: 9102 });
      expect(await standsUnder(env as any, scope, PRIVATE, under)).toBe("gone");
      vi.setSystemTime(Date.now() + 31_000);
      expect(await lendsTo(env as any, { scope }, PRIVATE, "read")).toBe(false);
      world.repos.set(PRIVATE, { ...world.repos.get(PRIVATE)!, id: 102 });
      // The chat takes in someone from outside: gone. The chat service gives no answer: not known.
      world.external.add(chat);
      expect(await standsUnder(env as any, scope, PRIVATE, under)).toBe("gone");
      world.external.delete(chat);
      world.chatsDown = true;
      await expect(standsUnder(env as any, scope, PRIVATE, under)).rejects.toThrow(/could not be found out/);
      world.chatsDown = false;
      // The installation is given to another tenant: gone.
      await registry().createTenant("elsewhere-i", "elsewhere");
      await registry().linkGithubInstallation(INSTALLED, "elsewhere-i");
      expect(await standsUnder(env as any, scope, PRIVATE, under)).toBe("gone");
      await registry().linkGithubInstallation(INSTALLED, TENANT);
    } finally {
      vi.useRealTimers();
    }
    // What a request that waits on a link is told: it holds once the chat is linked and lent to; not yet while an
    // invitation is open; never where there is neither.
    const waiting = { tenant: TENANT, kind: "chat" as const, id: "oc_waits" };
    expect(await linkHolds(env as any, waiting, "link", PRIVATE)).toEqual({ state: "gone" });
    await registry().inviteChatLink("w".repeat(43), "link", TENANT, waiting.id, PRIVATE, { app_id: CHAT_APP, tenant_key: ORG, chat_name: "team" });
    expect(await linkHolds(env as any, waiting, "link", PRIVATE)).toEqual({ state: "not_yet" });
    expect(await linkHolds(env as any, { tenant: TENANT, kind: "chat", id: chat }, "link", PRIVATE)).toEqual({ state: "holds", since: expect.any(Number) });
    expect(await linkHolds(env as any, { tenant: TENANT, kind: "user", id: "ou_x" }, "link", PRIVATE)).toEqual({ state: "gone" });
  });


  it("hands no work over on a name that means another repository now than the request pinned (RFC #257 §2.2, §24)", async () => {
    const ann = someone();
    world.repos.set(PRIVATE, { ...world.repos.get(PRIVATE)!, members: [ann.account] });
    await authorised(ann);
    const id = world.repos.get(PRIVATE)!.id;
    expect(await lendForStart(env as any, about(ann, PRIVATE, {}, { pins: { [PRIVATE]: id + 1 } }))).toMatchObject({ kind: "refused", reason: expect.stringContaining("now means a different repository") });
    expect((await lendForStart(env as any, about(ann, PRIVATE, {}, { pins: { [PRIVATE]: id } }))).kind).toBe("bound");
  });

  it("checks every name the request pinned, from one table of what was found: a public one too, and one not to be found just now waits (RFC #257 §24.4)", async () => {
    const ann = someone();
    await authorised(ann);
    const id = world.repos.get(PUBLIC)!.id;
    const same = await lendForStart(env as any, about(ann, PUBLIC, {}, { pins: { [PUBLIC.toLowerCase()]: id } }));
    expect(same).toMatchObject({ kind: "ordinary", pins: { [PUBLIC.toLowerCase()]: id } });
    expect(await lendForStart(env as any, about(ann, PUBLIC, {}, { pins: { [PUBLIC.toLowerCase()]: id + 1 } }))).toMatchObject({ kind: "refused", reason: expect.stringContaining("now means a different repository") });
    world.readHook = (path) => (path.toLowerCase() === `/repos/${PUBLIC}`.toLowerCase() ? Response.json({ message: "Server Error" }, { status: 502 }) : undefined);
    try {
      expect((await lendForStart(env as any, about(ann, PUBLIC, {}, { pins: { [PUBLIC.toLowerCase()]: id } }))).kind).toBe("refused");
    } finally {
      world.readHook = undefined;
    }
  });

  const task = (person: ReturnType<typeof someone>, id = `task-${Math.random().toString(36).slice(2)}`) => ({ id, brain: scopeName({ tenant: TENANT, kind: "user", id: person.openId }), repo: PRIVATE });
  const revokedAt = async (id: string) => ((await (env as any).TASKS.getByName(id).calls()) as { method: string }[]).filter((each) => each.method === "revoked").length;
  /** They authorise again (asked to, for an issue), as the same account. */
  const again = async (person: ReturnType<typeof someone>, alone: Awaited<ReturnType<typeof authorised>>) => {
    model.replies([opens(PUBLIC)], [say("")]);
    await alone.says(`在 ${PUBLIC} 再提个 issue：重连后消息重复`);
    model.replies(...done("建好了"));
    expect((await consent(linkOn(alone.cards().at(-1)), person.account)).status).toBe(200);
    await alone.settle();
  };

  describe("a draft pull request opened in their name from the work (docs/design/draft-prs.zh-CN.md)", () => {
    const { BRANCH, A, B, M, working, ready } = useDraftPull(lent);
    it.each(["ready", "expired", "transferred"])("guided publication keeps the original work and credential: %s", async variant => {
      const { ann, record, work } = await ready();
      const previous = fetch;
      (env as any).GITHUB_CAPABILITY_GUIDANCE = "1";
      vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
        const { host, pathname } = new URL(input instanceof Request ? input.url : String(input));
        if (host === "api.github.com" && (pathname === "/app" || pathname === "/app/installations/" + INSTALLED))
          return Response.json({ slug: "test-app", events: [], permissions: { contents: "write", pull_requests: "write" }, owner: { login: "acme", type: "Organization" } });
        return previous(input, init);
      });
      try {
        const active = variant === "expired" ? await working(ann, record, { created_at: Date.now() - 30 * 86_400_000 }) : work;
        const setup = await active.stub.awaitPublishSetup(PRIVATE, "push");
        if (variant === "transferred") {
          expect(setup.ready).toBe(true);
          await registry().createTenant(TENANT + "-new", "New tenant");
          await registry().linkGithubInstallation(INSTALLED, TENANT + "-new");
          expect(await active.stub.pushToken(PRIVATE, setup.target)).toBeFalsy();
        } else {
          expect(setup.ready).toBe(variant === "ready");
          expect(await active.open()).toMatchObject({ status: variant === "expired" ? 409 : 201 });
        }
        expect(world.pullWrites.map(w => world.tokens.get(w.bearer)?.account)).toEqual(variant === "ready" ? [ann.account] : []);
      } finally { delete (env as any).GITHUB_CAPABILITY_GUIDANCE; vi.stubGlobal("fetch", previous); }
    });

    const undo = (url: string) => call("github_undo", { url });

    it.each(["open", "edit"].flatMap(act => ["task", "lease", "head"].map(lapse => [act, lapse])))("checks a planned draft %s after its %s changes", async (act, lapse) => {
      const { ann, work } = await ready();
      if (act === "edit") expect((await work.open()).status).toBe(201);
      const taskObject = work.stub.id.toString();
      let invalidated = false;
      world.duringBranchRead = async () => {
        const planned = await runInDurableObject(await ann.grant(), async (_, state) =>
          [...(await state.storage.list<{ kind: string; log: string }>({ prefix: "op:" })).values()]
            .some(row => row.kind === (act === "open" ? "pull" : "pull_edit") && row.log === "planned"));
        if (!planned) return;
        world.duringBranchRead = undefined;
        invalidated = true;
        if (lapse === "head") world.branches.set(`${PRIVATE}:${BRANCH}`, M);
        if (lapse === "lease") world.repos.get(PRIVATE)!.members = [];
        if (lapse === "task") await runInDurableObject((env as any).GATE_TASKS.get((env as any).GATE_TASKS.idFromString(taskObject)), (_, state) => {
          state.storage.kv.put("state", { ...state.storage.kv.get<any>("state"), phase: "cancelled" });
        });
      };
      const before = world.pullWrites.length;
      const answer = act === "open" ? await work.open() : await work.edit(500, { title: "New title", body: "Updated body" });
      expect(invalidated, lapse).toBe(true);
      expect(answer.status, lapse).toBeGreaterThanOrEqual(400);
      expect(world.pullWrites.length, lapse).toBe(before);
    });

    it("opens it as a draft, in their name, from the work's branch at the commit it pushed; once; and keeps it with the work", async () => {
      const { ann, work } = await ready();
      const answer = await work.open({ draft: false, head: `acme:${BRANCH}` });
      expect(answer).toMatchObject({ status: 201, body: { number: 500, html_url: "https://github.com/acme/core/pull/500", draft: true, note: expect.stringContaining("in the name of the person who asked") } });
      const [pull] = world.pulls;
      expect(pull).toMatchObject({ user: ann.account, draft: true, base: "main", head: { ref: BRANCH, sha: A }, title: "Fix the flaky test" });
      // Its text: what was asked, then where it came from, and its mark; nothing of what made it.
      expect(pull.body).toMatch(/^The test waited on a timer\.\n\n---\nOpened as a draft from a conversation, at its author's request\.\n<!-- ref:[0-9a-f]{32} -->$/);
      expect(pull.body).not.toMatch(/cli_|ou_|oc_|test-app|always-on|agent/i);
      // With their own token, and no approval asked for it.
      expect(world.pullWrites.map((each) => [each.method, world.tokens.get(each.bearer)?.account])).toEqual([["POST", ann.account]]);
      expect((await work.state()).pulls).toEqual({ [PRIVATE]: { number: 500, url: "https://github.com/acme/core/pull/500", call: `pull:${PRIVATE}:${BRANCH}` } });
      // Asked again: not another.
      expect(await work.open()).toMatchObject({ status: 422, body: { message: expect.stringContaining("already opened https://github.com/acme/core/pull/500") } });
      expect(world.pulls).toHaveLength(1);
    });

    it("where its answer never came back, is found again by its mark as the one opened, and never opened twice", async () => {
      const { work } = await ready();
      world.dropPullAnswers = 1;
      expect(await work.open()).toMatchObject({ status: 503 });
      expect(await work.open()).toMatchObject({ status: 200, body: { number: 500, note: expect.stringContaining("opened before") } });
      expect(world.pulls).toHaveLength(1);
      expect((await work.state()).pulls?.[PRIVATE]?.number).toBe(500);
    });

    it("is not opened from anything but the work's branch at a commit it pushed, nor on a repository not asked to be changed, nor where they cannot write", async () => {
      const { ann, record, work } = await ready();
      expect(await work.open({ head: "main" })).toMatchObject({ status: 422, body: { message: expect.stringContaining(BRANCH) } });
      expect(await work.open({ maintainer_can_modify: true, labels: ["x"] })).toMatchObject({ status: 422 });
      // Someone else pushed to the branch since.
      world.branches.set(`${PRIVATE}:${BRANCH}`, M);
      expect(await work.open()).toMatchObject({ status: 409, body: { message: expect.stringContaining("did not push") } });
      // A push whose answer never came back, found there now: taken as the work's.
      const unsure = await working(ann, record, { published: { [PRIVATE]: { branch: BRANCH, sha: A, sure: true, unsettled: [B] } } });
      world.branches.set(`${PRIVATE}:${BRANCH}`, B);
      expect(await unsure.open()).toMatchObject({ status: 201 });
      expect((await unsure.state()).published[PRIVATE]).toMatchObject({ sha: B, sure: true });
      // Read with theirs, but not asked to be changed.
      const readOnly = await working(ann, record, { plan: { repos: { [PRIVATE]: { by: "person" } } } });
      expect(await readOnly.open()).toMatchObject({ status: 403 });
      // They may no longer write there.
      world.pulls = [];
      world.repos.get(PRIVATE)!.members = [];
      const other = await working(ann, record);
      expect(await other.open()).toMatchObject({ status: 403, body: { message: expect.stringContaining("cannot write") } });
      expect(world.pulls).toEqual([]);
    });

    it("changes its title and text, only that one's; then, at their word, marks it ready; and each step is taken back in turn, latest first", async () => {
      const { alone, work } = await ready();
      await work.open();
      const url = "https://github.com/acme/core/pull/500";
      expect(await work.edit(501, { title: "x", body: "y" })).toMatchObject({ status: 403 });
      expect(await work.edit(500, { title: "Fix the flaky test (v2)" })).toMatchObject({ status: 422 });
      expect(await work.edit(500, { title: "Fix the flaky test (v2)", body: "Also the retry.", state: "closed" })).toMatchObject({ status: 422 });
      expect(await work.edit(500, { title: "Fix the flaky test (v2)", body: "Also the retry." })).toMatchObject({ status: 200, body: { number: 500 } });
      expect(world.pulls[0]).toMatchObject({ title: "Fix the flaky test (v2)", body: expect.stringMatching(/^Also the retry\.\n\n---\nOpened as a draft/) });
      // Ready, at their word in the conversation.
      model.replies([call("github_ready_pr", { url })], ...done("已转为可 review"));
      await alone.says("可以 review 了");
      expect(world.pulls[0].draft).toBe(false);
      expect(toolOutputs(modelCalls.at(-2))).toEqual([expect.objectContaining({ ready: true, url })]);
      // Taken back one at a time: ready, then the change, then the opening.
      model.replies([undo(url)], ...done("撤回了"));
      await alone.says("撤回");
      expect(world.pulls[0].draft).toBe(true);
      model.replies([undo(url)], ...done("撤回了"));
      await alone.says("再撤回");
      expect(world.pulls[0]).toMatchObject({ title: "Fix the flaky test", state: "open" });
      model.replies([undo(url)], ...done("撤回了"));
      await alone.says("关掉它");
      expect(world.pulls[0].state).toBe("closed");
      expect(toolOutputs(modelCalls.at(-2))).toEqual([expect.objectContaining({ undone: true, note: expect.stringContaining("its opening") })]);
    });

    it("leaves it as it is where someone else changed it since: a maintainer's own commit keeps it open, their title is not written over", async () => {
      const { alone, work } = await ready();
      await work.open();
      const url = "https://github.com/acme/core/pull/500";
      // A maintainer pushes only a commit of their own, and leaves the title and text alone: taking back its opening leaves it open.
      world.pulls[0].head.sha = M;
      model.replies([undo(url)], ...done("没能撤回"));
      await alone.says("撤回那个 PR");
      expect(world.pulls[0].state).toBe("open");
      expect(toolOutputs(modelCalls.at(-2))).toEqual([{ error: expect.stringContaining("someone else has pushed") }]);
      // Nor is it marked ready, nor changed from the work.
      model.replies([call("github_ready_pr", { url })], ...done("没能转"));
      await alone.says("可以 review 了");
      expect(world.pulls[0].draft).toBe(true);
      expect(await work.edit(500, { title: "t", body: "b" })).toMatchObject({ status: 409 });
      // Pushed again by the work (taken): the pull request at that commit is the work's again.
      world.pulls[0].head.sha = B;
      world.branches.set(`${PRIVATE}:${BRANCH}`, B);
      await runInDurableObject(work.stub, (_i: unknown, kept: DurableObjectState) => {
        const state = kept.storage.kv.get<any>("state");
        state.published[PRIVATE].tries = { t1: B };
        kept.storage.kv.put("state", state);
      });
      await work.stub.pushed(PRIVATE, "t1", "ok");
      expect(await work.edit(500, { title: "Fix (v3)", body: "b" })).toMatchObject({ status: 200 });
      // A title a maintainer wrote since: the change is not taken back over it.
      world.pulls[0].title = "A maintainer's title";
      model.replies([undo(url)], ...done("没能撤回"));
      await alone.says("撤回刚才的修改");
      expect(world.pulls[0].title).toBe("A maintainer's title");
      expect(toolOutputs(modelCalls.at(-2))).toEqual([{ error: expect.stringContaining("someone else has changed that pull request's title") }]);
    });


    describe("the steps of it, by the invariants of their record (review of 655e5ce)", () => {
      const URL_ = "https://github.com/acme/core/pull/500";
      const brainOf = (person: ReturnType<typeof someone>) => scopeName({ tenant: TENANT, kind: "user", id: person.openId });
      const undoBy = async (person: ReturnType<typeof someone>, callId: string) => (await person.grant()).undo(URL_, brainOf(person), SESSION, true, callId, STANDS);

      it("takes back, asked again by the same call, the same step it chose, and nothing more (1)", async () => {
        const { ann, work } = await ready();
        await work.open();
        await work.edit(500, { title: "Fix (v2)", body: "More." });
        expect(await undoBy(ann, "call_same")).toMatchObject({ state: "undone", op: { kind: "pull_edit" } });
        expect(world.pulls[0]).toMatchObject({ title: "Fix the flaky test", state: "open" });
        // The same call again (a retry, a replay): that one step, as it came out; the pull request stays open.
        expect(await undoBy(ann, "call_same")).toMatchObject({ state: "undone", op: { kind: "pull_edit" } });
        expect(world.pulls[0].state).toBe("open");
        // Another asking: the step before.
        expect(await undoBy(ann, "call_next")).toMatchObject({ state: "undone", op: { kind: "pull" } });
        expect(world.pulls[0].state).toBe("closed");
        expect(await undoBy(ann, "call_more")).toMatchObject({ state: "nothing_left" });
      });

      it("once its opening may have been sent, never sends another, whatever becomes of the one there (2)", async () => {
        const { work } = await ready();
        world.dropPullAnswers = 1;
        expect(await work.open()).toMatchObject({ status: 503 });
        // Its author closes it, then rewrites its text (the mark goes with it): it is not found as ours any more.
        world.pulls[0].state = "closed";
        expect(await work.open()).toMatchObject({ status: 409, body: { message: expect.stringContaining("closed") } });
        // Known by its number now: still that one, still closed; never another.
        world.pulls[0].body = "rewritten by hand";
        expect(await work.open()).toMatchObject({ status: 409 });
        expect(world.pullWrites.filter((each) => each.method === "POST")).toHaveLength(1);
        expect(world.pulls).toHaveLength(1);
      });

      it("keeps for taking back only steps that changed something (3): the same text again, or a ready someone else made, is not one", async () => {
        const { ann, alone, work } = await ready();
        await work.open();
        await work.edit(500, { title: "Fix (v2)", body: "More." });
        // The same again: nothing written, and nothing to take back of it.
        expect(await work.edit(500, { title: "Fix (v2)", body: "More." })).toMatchObject({ status: 200, body: { note: expect.stringContaining("already so") } });
        // A maintainer marks it ready; asked to, it is "already", and nothing of that is taken back.
        world.pulls[0].draft = false;
        model.replies([call("github_ready_pr", { url: URL_ })], ...done("已经是可 review 的了"));
        await alone.says("可以 review 了");
        expect(toolOutputs(modelCalls.at(-2))).toEqual([expect.objectContaining({ ready: true, already: true })]);
        // Taken back: the change of title (the latest that changed something), not the ready, nor a no-op.
        expect(await undoBy(ann, "call_u1")).toMatchObject({ state: "undone", op: { kind: "pull_edit", after: { title: "Fix (v2)" } } });
        expect(world.pulls[0]).toMatchObject({ title: "Fix the flaky test", draft: false });
      });

      it("takes each asking to change it as that one asking, not as its words: A, B, then A again leaves A (4)", async () => {
        const { work } = await ready();
        await work.open();
        for (const title of ["Title A", "Title B", "Title A"]) expect(await work.edit(500, { title, body: "Same text." })).toMatchObject({ status: 200 });
        expect(world.pulls[0].title).toBe("Title A");
      });

      it("checks the authorisation just before writing, after reading what it is (5): given up meanwhile, nothing is written", async () => {
        const { ann, alone, work } = await ready();
        await work.open();
        const writes = world.pullWrites.length;
        world.duringPullRead = async () => {
          world.duringPullRead = undefined;
          await (await ann.grant()).drop();
        };
        expect(await work.edit(500, { title: "Fix (v2)", body: "More." })).toMatchObject({ status: 403 });
        expect(world.pullWrites).toHaveLength(writes);
        expect(world.pulls[0].title).toBe("Fix the flaky test");
        void alone;
      });

      it("checks it just before marking it ready and before taking back, too (5)", async () => {
        const { ann, alone, work } = await ready();
        await work.open();
        const writes = world.pullWrites.length;
        world.duringPullRead = async () => {
          world.duringPullRead = undefined;
          await (await ann.grant()).drop();
        };
        model.replies([call("github_ready_pr", { url: URL_ })], ...done("没能转"));
        await alone.says("可以 review 了");
        expect(world.pulls[0].draft).toBe(true);
        expect(world.pullWrites).toHaveLength(writes);
      });

      it("does not say a step done where it could not be read back; settled by reading before anything else, it is then what is taken back (6)", async () => {
        const { ann, alone, work } = await ready();
        await work.open();
        world.readsDownAfterWrite = 1;
        model.replies([call("github_ready_pr", { url: URL_ })], ...done("不确定"));
        await alone.says("可以 review 了");
        expect(toolOutputs(modelCalls.at(-2))).toEqual([{ error: expect.stringContaining("could not be read back") }]);
        // While it cannot be read, nothing else on the line is done: no step is passed over to take back the one before.
        world.readsDownAfterWrite = 0;
        // Readable again: found done, and so it is the step taken back (a draft again), not the opening.
        expect(await undoBy(ann, "call_u")).toMatchObject({ state: "undone", op: { kind: "pull_ready" } });
        expect(world.pulls[0]).toMatchObject({ draft: true, state: "open" });
      });

      it("does nothing else on the line while a step not known yet cannot be read (6)", async () => {
        const { ann, alone, work } = await ready();
        await work.open();
        world.readsDownAfterWrite = 3;
        model.replies([call("github_ready_pr", { url: URL_ })], ...done("不确定"));
        await alone.says("可以 review 了");
        // GitHub still cannot be read: the taking back waits, and the pull request is not closed past the step not known.
        expect(await undoBy(ann, "call_wait")).toMatchObject({ state: "unknown" });
        expect(world.pulls[0].state).toBe("open");
        expect(await work.edit(500, { title: "t", body: "b" })).toMatchObject({ status: 503 });
      });

      it("a taking back asked again after what it waited on can be read is gone on with, not answered as it stood (review of a1155d4)", async () => {
        const { ann, alone, work } = await ready();
        await work.open();
        model.replies([call("github_ready_pr", { url: URL_ })], ...done("好"));
        await alone.says("可以 review 了");
        // The taking back is sent, and reading it back after fails: not known yet.
        world.readsDownAfterWrite = 3;
        const first = await undoBy(ann, "call_wait_again");
        expect(first.state).toMatch(/unknown|unconfirmed/);
        world.readsDownAfterWrite = 0;
        world.pullReadsDown = 0;
        // Asked again: settled now, by reading, and answered as it is.
        expect(await undoBy(ann, "call_wait_again")).toMatchObject({ state: "undone" });
      });

      it("does not count a taking back done where reading it back shows otherwise: the step stays, to be looked at again (6)", async () => {
        const { ann, work } = await ready();
        await work.open();
        await work.edit(500, { title: "Fix (v2)", body: "More." });
        world.afterPullWrite = (pull) => {
          world.afterPullWrite = undefined;
          pull.title = "A maintainer's, just then";
        };
        expect(await undoBy(ann, "call_u1")).toMatchObject({ state: "unconfirmed", check: "differs", op: { kind: "pull_edit" } });
        // Asked again (another asking): the same step is still the one, not taken as done; and it is not written over.
        expect(await undoBy(ann, "call_u2")).toMatchObject({ state: "refused", why: "changed", op: { kind: "pull_edit" } });
        expect(world.pulls[0].title).toBe("A maintainer's, just then");
      });

      it("notes the work's own push with the opening, again until it is noted, so it is never taken for someone else's (6)", async () => {
        const { work } = await ready();
        await work.open();
        // The work pushed B, GitHub took it, and noting it with the opening failed (left owed).
        world.pulls[0].head.sha = B;
        world.branches.set(`${PRIVATE}:${BRANCH}`, B);
        await runInDurableObject(work.stub, (_i: unknown, kept: DurableObjectState) => {
          const state = kept.storage.kv.get<any>("state");
          state.published[PRIVATE] = { branch: BRANCH, sha: B, sure: true };
          state.pulls[PRIVATE].unnoted = [B];
          kept.storage.kv.put("state", state);
        });
        expect(await work.edit(500, { title: "Fix (v2)", body: "More." })).toMatchObject({ status: 200 });
        expect((await work.state()).pulls[PRIVATE].unnoted).toBeUndefined();
      });
    });

    describe("a step whose outcome is not known yet is settled, by reading only, before anything else on its line (review of 6500fdc)", () => {
      const URL_ = "https://github.com/acme/core/pull/500";
      const undoBy = async (person: ReturnType<typeof someone>, callId: string) => (await person.grant()).undo(URL_, scopeName({ tenant: TENANT, kind: "user", id: person.openId }), SESSION, true, callId, STANDS);

      it("an opening taken whose reading back failed is known by its number, and the work goes on with it (1)", async () => {
        const { work } = await ready();
        world.readsDownAfterWrite = 1;
        expect((await work.open()).status).toBe(201);
        world.readsDownAfterWrite = 0;
        expect(await work.open()).toMatchObject({ status: 422, body: { message: expect.stringContaining("already opened") } });
        expect(await work.edit(500, { title: "Recovered", body: "Updated" })).toMatchObject({ status: 200 });
        expect(world.pulls).toHaveLength(1);
        expect(world.pulls[0].title).toBe("Recovered");
      });

      it("a change taken whose answer was lost is found done before the same change is asked again, and is what is taken back (2)", async () => {
        const { ann, work } = await ready();
        await work.open();
        world.dropPullAnswers = 1;
        const change = { title: "Updated", body: "Updated body" };
        expect((await work.edit(500, change)).status).toBe(503);
        expect(world.pulls[0].title).toBe("Updated");
        expect((await work.edit(500, change)).status).toBe(200);
        expect(await undoBy(ann, "call_lost")).toMatchObject({ state: "undone", op: { kind: "pull_edit" } });
        expect({ state: world.pulls[0].state, title: world.pulls[0].title }).toEqual({ state: "open", title: "Fix the flaky test" });
      });

      it("keeps what never lets a line open twice apart from the room kept for steps: old openings do not use it up (3)", async () => {
        const { ann, work } = await ready();
        await work.open();
        await runInDurableObject(await ann.grant(), async (_i: unknown, state: DurableObjectState) => {
          const records = await state.storage.list<any>({ prefix: "op:" });
          const [current, op] = [...records].find(([, each]) => each.kind === "pull")!;
          for (const key of records.keys()) if (key !== current) await state.storage.delete(key);
          for (let i = 0; i < 40; i++) {
            const line = `pull:example:history${i}`;
            await state.storage.put(`op:${line}#1`, { ...op, line, branch: `history${i}`, created_at: 1, deadline: 1, undone: { at: 2 }, pull: { number: 10 + i, url: `https://github.com/acme/core/pull/${10 + i}` } });
          }
        });
        expect(await work.edit(500, { title: "Fresh", body: "Current" })).toMatchObject({ status: 200 });
        expect(await undoBy(ann, "call_room")).toMatchObject({ state: "undone", op: { kind: "pull_edit" } });
        // (Still never opened twice: those openings are all kept.)
        expect((await (await ann.grant()).status()).issues.posted).toBeGreaterThanOrEqual(40);
      });

      it("after GitHub refused an opening outright, a new one goes by what is asked now (5)", async () => {
        const { work } = await ready();
        expect((await work.open({ base: "missing-base" })).status).toBe(422);
        expect(await work.open({ base: "main" })).toMatchObject({ status: 201 });
        expect(world.pullWrites.filter((each) => each.method === "POST").map((each) => each.body.base)).toEqual(["missing-base", "main"]);
      });

      it("keeps a push taken, owed to be noted with the opening, in the very write that says it was taken (4)", async () => {
        const { work } = await ready();
        await work.open();
        const seen = await runInDurableObject(work.stub, async (inst: any, state: DurableObjectState) => {
          const before = state.storage.kv.get<any>("state");
          before.published[PRIVATE].tries = { push1: B };
          state.storage.kv.put("state", before);
          let observed: any = null;
          const substitute = new inst.constructor(state, { ...env, GITHUB_GRANTS: { getByName: () => ({ pullPushed: async () => ((observed = state.storage.kv.get<any>("state")), false) }) } });
          await substitute.pushed(PRIVATE, "push1", "ok");
          return { settled: observed.published[PRIVATE].sha === B, owed: observed.pulls[PRIVATE].unnoted ?? [], after: state.storage.kv.get<any>("state").pulls[PRIVATE].unnoted ?? [] };
        });
        expect(seen).toEqual({ settled: true, owed: [B], after: [B] });
      });
    });

    describe("one step at a time on a line, by one state machine (review of b587b0c)", () => {
      const { URL_, undoBy, rows, logOf, aged } = usePullUndo(SESSION);

      it("a change that never reached GitHub is not known while it may still land; after, seen as it was, it was not written (1)", async () => {
        const { ann, work } = await ready();
        await work.open();
        world.beforeTitleWrite = async () => {
          throw new Error("connection reset before it is applied");
        };
        expect((await work.edit(500, { title: "First", body: "First body" })).status).toBe(503);
        expect(world.pulls[0].title).toBe("Fix the flaky test");
        // (GitHub gives a write no id to ask about: while it may still land, nothing else is done on the line.)
        expect((await work.edit(500, { title: "Second", body: "Second body" })).status).toBe(503);
        expect(await logOf(ann, (row) => row.kind === "pull_edit" && row.title === "First")).toBe("unconfirmed");
        await aged(ann, (row) => row.kind === "pull_edit" && row.title === "First");
        expect((await work.edit(500, { title: "Second", body: "Second body" })).status).toBe(200);
        expect(await logOf(ann, (row) => row.kind === "pull_edit" && row.title === "First")).toBe("presumed_unwritten");
        expect(world.pulls[0].title).toBe("Second");
      });

      it("an opening found again by its mark is judged as any other: a title a maintainer changed is differs, and it is not closed (2)", async () => {
        const { ann, work } = await ready();
        world.dropPullAnswers = 1;
        expect((await work.open()).status).toBe(503);
        world.pulls[0].title = "Maintainer's changed title";
        await work.open();
        expect(await undoBy(ann, "call_found")).toMatchObject({ state: "nothing_left" });
        expect({ log: await logOf(ann, (row) => row.kind === "pull"), actual: world.pulls[0].state }).toEqual({ log: "differs", actual: "open" });
      });

      it("is answered, asked again, by what is written of it now: a ready settled later is ready (5)", async () => {
        const { ann, work } = await ready();
        await work.open();
        world.dropPullAnswers = 1;
        expect(await (await ann.grant()).pullReady(URL_, scopeName({ tenant: TENANT, kind: "user", id: ann.openId }), SESSION, true, "call_ready", STANDS)).toMatchObject({ state: "unknown" });
        expect(world.pulls[0].draft).toBe(false);
        expect((await work.edit(500, { title: "new", body: "text" })).status).toBe(200);
        expect(await logOf(ann, (row) => row.kind === "pull_ready")).toBe("confirmed");
        const writes = world.pullWrites.length;
        expect(await (await ann.grant()).pullReady(URL_, scopeName({ tenant: TENANT, kind: "user", id: ann.openId }), SESSION, true, "call_ready", STANDS)).toMatchObject({ state: "done", check: "confirmed" });
        // (Asked again, never written again.)
        expect(world.pullWrites).toHaveLength(writes);
      });

      it("marks it ready, and takes that back, only once its last check stands: not confirmable just now, nothing is claimed, and the same call asked again sends it once (RFC #257 §4.3)", async () => {
        const { ann, work } = await ready();
        await work.open();
        const brain = scopeName({ tenant: TENANT, kind: "user", id: ann.openId });
        const LATER = async () => "later" as const;
        // Ready: every read done, then the last check cannot be confirmed: nothing sent, the step left planned.
        let before = world.mutations.length;
        expect(await (await ann.grant()).pullReady(URL_, brain, SESSION, true, "call_ready_later", LATER)).toEqual({ state: "not_yet" });
        expect(await logOf(ann, (row) => row.kind === "pull_ready")).toBe("planned");
        expect(world.mutations.length - before).toBe(0);
        expect(world.pulls[0].draft).toBe(true);
        // Recovered: the same call is gone on with, and sent exactly once; asked again, never again.
        expect(await (await ann.grant()).pullReady(URL_, brain, SESSION, true, "call_ready_later", STANDS)).toMatchObject({ state: "done", check: "confirmed" });
        expect(await (await ann.grant()).pullReady(URL_, brain, SESSION, true, "call_ready_later", STANDS)).toMatchObject({ state: "done" });
        expect(world.mutations.length - before).toBe(1);
        expect(world.pulls[0].draft).toBe(false);
        // Taking that step back, the same way.
        before = world.mutations.length;
        expect(await (await ann.grant()).undo(URL_, brain, SESSION, true, "call_undo_later", LATER)).toMatchObject({ state: "not_yet" });
        expect(world.mutations.length - before).toBe(0);
        expect(world.pulls[0].draft).toBe(false);
        expect(await (await ann.grant()).undo(URL_, brain, SESSION, true, "call_undo_later", STANDS)).toMatchObject({ state: "undone" });
        expect(await (await ann.grant()).undo(URL_, brain, SESSION, true, "call_undo_later", STANDS)).toMatchObject({ state: "undone" });
        expect(world.mutations.length - before).toBe(1);
        expect(world.pulls[0].draft).toBe(true);
        // Withdrawn at the last check: that is its end, said as such, and nothing is sent.
        before = world.mutations.length;
        expect(await (await ann.grant()).pullReady(URL_, brain, SESSION, true, "call_ready_gone", async () => "no" as const)).toEqual({ state: "withdrawn" });
        expect(world.mutations.length - before).toBe(0);
      });

      it("never lets go of a step not settled, nor of what it needs, to make room (3)", async () => {
        const { ann, work } = await ready();
        await work.open();
        world.dropPullAnswers = 1;
        expect((await work.edit(500, { title: "Awaiting receipt", body: "Text" })).status).toBe(503);
        const grant = await ann.grant();
        await runInDurableObject(grant, async (_i: unknown, state: DurableObjectState) => {
          for (const [key, each] of await state.storage.list<any>({ prefix: "op:" })) {
            if (each.kind === "pull_edit") {
              await state.storage.put(key, { ...each, created_at: 1, deadline: 1 });
              for (let i = 0; i < 29; i++) await state.storage.put(`op:other-${i}`, { ...each, line: `another${i}`, title: `unrelated${i}`, log: "confirmed", changed: undefined, stage: "posted", created_at: 2, deadline: 1 });
            }
          }
        });
        await grant.begin(ann.who, "call_issue", { repo: PRIVATE, repo_id: 102, private: true, title: "A new issue", body: "Separate" }, scopeName({ tenant: TENANT, kind: "user", id: ann.openId }));
        expect(await logOf(ann, (row) => row.kind === "pull_edit" && row.title === "Awaiting receipt")).toBe("unconfirmed");
        expect(await undoBy(ann, "call_aged")).toMatchObject({ state: "undone", op: { kind: "pull_edit" } });
        expect({ title: world.pulls[0].title, state: world.pulls[0].state }).toEqual({ title: "Fix the flaky test", state: "open" });
      });

      describe("taking back, held to what that step changed (review of 8fa26e2)", () => {
        it("puts back only what the step changed, and sends only that: a text a maintainer added just then stays", async () => {
          const { ann, work } = await ready();
          await work.open();
          await work.edit(500, { title: "Title only", body: "The test waited on a timer." });
          const replacement = world.pulls[0].body.replace("The test waited on a timer.", "A maintainer added details.");
          world.beforeTitleWrite = async () => void (world.pulls[0].body = replacement);
          await undoBy(ann, "call_title");
          expect(Object.keys(world.pullWrites.at(-1)!.body)).toEqual(["title"]);
          expect(world.pulls[0]).toMatchObject({ title: "Fix the flaky test", body: replacement });
        });

        for (const condition of ["closed", "retargeted"]) {
          it(`does not write to one that was ${condition} since`, async () => {
            const { ann, work } = await ready();
            await work.open();
            await work.edit(500, { title: "New title", body: "New text" });
            if (condition === "closed") world.pulls[0].state = "closed";
            else world.pulls[0].base = "next-release";
            const writes = world.pullWrites.length;
            const answer = await undoBy(ann, "call_pre");
            expect({ result: answer.state, writes: world.pullWrites.length - writes, title: world.pulls[0].title }).toEqual({ result: "refused", writes: 0, title: "New title" });
          });
        }

        it("keeps a taking back that found nothing to take back as that answer: asked again, it takes back nothing done since", async () => {
          const { ann, work } = await ready();
          world.afterPullWrite = (pull) => {
            world.afterPullWrite = undefined;
            pull.title = "Maintainer correction";
          };
          await work.open();
          expect((await undoBy(ann, "call_empty")).state).toBe("nothing_left");
          expect((await work.edit(500, { title: "Next title", body: "Next description" })).status).toBe(200);
          const writes = world.pullWrites.length;
          const replay = await undoBy(ann, "call_empty");
          expect({ result: replay.state, writes: world.pullWrites.length - writes, title: world.pulls[0].title }).toEqual({ result: "nothing_left", writes: 0, title: "Next title" });
        });

        it("can always begin taking back, though steps to take back fill all the room: each taken back makes room again", async () => {
          const { ann, work } = await ready();
          await work.open();
          await runInDurableObject(await ann.grant(), async (_i: unknown, state: DurableObjectState) => {
            for (const [key, each] of await state.storage.list<any>({ prefix: "op:" })) if (each.kind !== "pull") await state.storage.delete(key);
          });
          for (let i = 1; i <= 30; i++) expect((await work.edit(500, { title: `Edit ${i}`, body: `Text ${i}` })).status).toBe(200);
          expect((await work.edit(500, { title: "Next edit", body: "Next" })).status).toBe(429);
          expect({ undo: (await undoBy(ann, "call_full")).state, title: world.pulls[0].title }).toEqual({ undo: "undone", title: "Edit 29" });
          // (The step taken back no longer holds room once its time is past: then a new one can be begun.)
        });

        it("waits for a line held by a step that went away under way, and goes on once that can no longer land", async () => {
          const { ann, work } = await ready();
          await work.open();
          const hold = async (until: number) =>
            runInDurableObject(await ann.grant(), async (_i: unknown, state: DurableObjectState) => {
              const opening = [...(await state.storage.list<any>({ prefix: "op:" })).values()].find((each) => each.kind === "pull");
              await state.storage.put(`lease:${opening.line}`, { until });
            });
          const writes = world.pullWrites.length;
          await hold(Date.now() + 60_000);
          expect((await work.edit(500, { title: "After restart", body: "x" })).status).toBe(503);
          expect(world.pullWrites).toHaveLength(writes);
          await hold(Date.now() - 1);
          expect((await work.edit(500, { title: "After restart", body: "x" })).status).toBe(200);
        });

        it("presumes, past LAND_MS, a step seen as it was not written: its own state, never GitHub's refusal; a landing later still could (the accepted risk)", async () => {
          const { ann, work } = await ready();
          await work.open();
          let late: () => void = () => {
            throw new Error("nothing held");
          };
          world.beforeTitleWrite = async () => {
            const held = world.pullWrites.at(-1)!.body;
            late = () => {
              world.pulls[0].title = held.title;
            };
            throw new Error("the answer timed out after GitHub queued it");
          };
          expect((await work.edit(500, { title: "Delayed edit", body: "Delayed" })).status).toBe(503);
          expect((await work.edit(500, { title: "Next edit", body: "Current" })).status).toBe(503);
          await aged(ann, (row) => row.kind === "pull_edit");
          expect((await work.edit(500, { title: "Next edit", body: "Current" })).status).toBe(200);
          expect(await logOf(ann, (row) => row.kind === "pull_edit" && row.title === "Delayed edit")).toBe("presumed_unwritten");
          late();
          expect(world.pulls[0].title).toBe("Delayed edit");
        });
      });

      describe("asked again after its record was let go (review of 316174e)", () => {
        /** Its time long past: the next step begun lets its record go. */
        const expire = async (person: ReturnType<typeof someone>, find: (row: any) => boolean) =>
          runInDurableObject(await person.grant(), async (_i: unknown, state: DurableObjectState) => {
            for (const [key, each] of await state.storage.list<any>({ prefix: "op:" })) if (find(each)) await state.storage.put(key, { ...each, created_at: 1, deadline: 1 });
          });
        const gone = async (person: ReturnType<typeof someone>, call: string) => runInDurableObject(await person.grant(), async (_i: unknown, state: DurableObjectState) => (await state.storage.get(`op:${call}`)) === undefined);

        it("a taking back that found nothing is that answer still: nothing written, nothing done since taken back", async () => {
          const { ann, work } = await ready();
          world.afterPullWrite = (pull) => {
            world.afterPullWrite = undefined;
            pull.title = "Maintainer correction";
          };
          await work.open();
          expect((await undoBy(ann, "call_old_empty")).state).toBe("nothing_left");
          await expire(ann, (row) => row.kind === "pull_undo");
          expect((await work.edit(500, { title: "Next title", body: "Next description" })).status).toBe(200);
          expect(await gone(ann, "call_old_empty")).toBe(true);
          const writes = world.pullWrites.length;
          expect((await undoBy(ann, "call_old_empty")).state).toBe("nothing_left");
          expect({ writes: world.pullWrites.length - writes, title: world.pulls[0].title }).toEqual({ writes: 0, title: "Next title" });
        });

        it("a taking back that was done is that answer still: the change made since is not taken back", async () => {
          const { ann, work } = await ready();
          await work.open();
          await work.edit(500, { title: "A", body: "a" });
          expect((await undoBy(ann, "call_old_done")).state).toBe("undone");
          await expire(ann, (row) => row.kind === "pull_undo" || row.kind === "pull_edit");
          expect((await work.edit(500, { title: "B", body: "b" })).status).toBe(200);
          expect(await gone(ann, "call_old_done")).toBe(true);
          const writes = world.pullWrites.length;
          expect((await undoBy(ann, "call_old_done")).state).toBe("undone");
          expect({ writes: world.pullWrites.length - writes, title: world.pulls[0].title }).toEqual({ writes: 0, title: "B" });
        });

        it("a marking ready is that answer still: not marked ready again after it was taken back", async () => {
          const { ann, work } = await ready();
          await work.open();
          const brain = scopeName({ tenant: TENANT, kind: "user", id: ann.openId });
          expect(await (await ann.grant()).pullReady(URL_, brain, SESSION, true, "call_old_ready", STANDS)).toMatchObject({ state: "done", check: "confirmed" });
          expect((await undoBy(ann, "call_undo_ready")).state).toBe("undone");
          await expire(ann, (row) => row.kind === "pull_ready" || row.kind === "pull_undo");
          expect((await work.edit(500, { title: "C", body: "c" })).status).toBe(200);
          expect(await gone(ann, "call_old_ready")).toBe(true);
          const writes = world.pullWrites.length;
          expect(await (await ann.grant()).pullReady(URL_, brain, SESSION, true, "call_old_ready", STANDS)).toMatchObject({ state: "done" });
          expect({ writes: world.pullWrites.length - writes, draft: world.pulls[0].draft }).toEqual({ writes: 0, draft: true });
        });
      });

      describe("a receipt is the answer as it was given, frozen (review of 0b23915)", () => {
        const toolAs = (person: ReturnType<typeof someone>, callId: string) => ({ env, scope: { tenant: TENANT, kind: "user", id: person.openId }, origin: { app_id: person.who.chat_app_id, tenant_key: person.who.tenant_key }, person: person.openId, sessionKey: SESSION, callId }) as any;
        const expire = async (person: ReturnType<typeof someone>, find: (row: any) => boolean) =>
          runInDurableObject(await person.grant(), async (_i: unknown, state: DurableObjectState) => {
            for (const [key, each] of await state.storage.list<any>({ prefix: "op:" })) if (find(each)) await state.storage.put(key, { ...each, created_at: 1, deadline: 1 });
          });
        const receiptOf = async (person: ReturnType<typeof someone>, call: string) => runInDurableObject(await person.grant(), async (_i: unknown, state: DurableObjectState) => state.storage.get<any>(`receipt:${call}`));

        for (const order of ["the step taken back let go first", "both let go together"]) {
          it(`says a taking back the same way after it was let go (${order})`, async () => {
            const { ann, work } = await ready();
            await work.open();
            await work.edit(500, { title: "A", body: "a" });
            const { githubUndo } = await import("../src/connectors/github-grant");
            const before = await githubUndo.run(toolAs(ann, "call_said"), { url: URL_ });
            expect(before).toMatchObject({ undone: true, note: expect.stringContaining("title and text") });
            if (order === "the step taken back let go first") {
              await expire(ann, (row) => row.kind === "pull_edit");
              expect((await work.edit(500, { title: "B", body: "b" })).status).toBe(200);
              await expire(ann, (row) => row.kind === "pull_undo");
              expect((await work.edit(500, { title: "C", body: "c" })).status).toBe(200);
            } else {
              await expire(ann, (row) => row.kind === "pull_undo" || row.kind === "pull_edit");
              expect((await work.edit(500, { title: "C", body: "c" })).status).toBe(200);
            }
            expect(await receiptOf(ann, "call_said")).toBeDefined();
            const writes = world.pullWrites.length;
            expect(await githubUndo.run(toolAs(ann, "call_said"), { url: URL_ })).toEqual(before);
            expect({ writes: world.pullWrites.length - writes, title: world.pulls[0].title }).toEqual({ writes: 0, title: "C" });
          });
        }

        it("leaves no receipt of a step not settled: one never sent is settled as never done first, and said so", async () => {
          const { ann, work } = await ready();
          await work.open();
          const brain = scopeName({ tenant: TENANT, kind: "user", id: ann.openId });
          world.pullReadsDown = 1;
          expect(await (await ann.grant()).pullReady(URL_, brain, SESSION, true, "call_ready_down", STANDS)).toMatchObject({ state: "unknown" });
          await expire(ann, (row) => row.kind === "pull_ready");
          // (Other work of the person makes room: the line is not held then.)
          await (await ann.grant()).begin(ann.who, "call_issue_room", { repo: PRIVATE, repo_id: 102, private: true, title: "Separate", body: "x" }, brain);
          expect(await receiptOf(ann, "call_ready_down")).toMatchObject({ answer: { state: "abandoned" } });
          const writes = world.pullWrites.length;
          expect(await (await ann.grant()).pullReady(URL_, brain, SESSION, true, "call_ready_down", STANDS)).toEqual({ state: "abandoned" });
          expect(world.pullWrites).toHaveLength(writes);
          expect(world.pulls[0].draft).toBe(true);
        });

        it("answers from a receipt even while its line is held after a restart", async () => {
          const { ann, work } = await ready();
          world.afterPullWrite = (pull) => {
            world.afterPullWrite = undefined;
            pull.title = "Maintainer correction";
          };
          await work.open();
          expect((await undoBy(ann, "call_held_empty")).state).toBe("nothing_left");
          await expire(ann, (row) => row.kind === "pull_undo");
          await work.edit(500, { title: "D", body: "d" });
          expect(await receiptOf(ann, "call_held_empty")).toBeDefined();
          await runInDurableObject(await ann.grant(), async (_i: unknown, state: DurableObjectState) => {
            const opening = [...(await state.storage.list<any>({ prefix: "op:" })).values()].find((each) => each.kind === "pull");
            await state.storage.put(`lease:${opening.line}`, { until: Date.now() + 60_000 });
          });
          expect((await undoBy(ann, "call_held_empty")).state).toBe("nothing_left");
        });
      });

      describe("sent only by the call that claims it, never past its cleaning (review of 6005376)", () => {
        const expire = async (person: ReturnType<typeof someone>, find: (row: any) => boolean) =>
          runInDurableObject(await person.grant(), async (_i: unknown, state: DurableObjectState) => {
            for (const [key, each] of await state.storage.list<any>({ prefix: "op:" })) if (find(each)) await state.storage.put(key, { ...each, created_at: 1, deadline: 1 });
          });
        const brainOf = (person: ReturnType<typeof someone>) => scopeName({ tenant: TENANT, kind: "user", id: person.openId });

        it("a step gone on with while other work makes room: its line is held, so it is kept, and said as it came to: its time up, never sent, but late (RFC #257 §4.3: every claim keeps its deadline)", async () => {
          const { ann, work } = await ready();
          await work.open();
          world.pullReadsDown = 1;
          expect(await (await ann.grant()).pullReady(URL_, brainOf(ann), SESSION, true, "call_overlap", STANDS)).toMatchObject({ state: "unknown" });
          await expire(ann, (row) => row.kind === "pull_ready");
          // Gone on with; meanwhile, other work of the same person begins (an issue), and makes room.
          world.duringPullRead = async () => {
            world.duringPullRead = undefined;
            await (await ann.grant()).begin(ann.who, "call_other_work", { repo: PRIVATE, repo_id: 102, private: true, title: "Separate", body: "x" }, brainOf(ann));
          };
          const writes = world.mutations.length;
          const answer = await (await ann.grant()).pullReady(URL_, brainOf(ann), SESSION, true, "call_overlap", STANDS);
          expect(answer).toEqual({ state: "late" });
          expect(await logOf(ann, (row) => row.kind === "pull_ready")).toBe("refused");
          expect(world.mutations.length).toBe(writes);
          expect(world.pulls[0].draft).toBe(true);
          expect(await (await ann.grant()).pullReady(URL_, brainOf(ann), SESSION, true, "call_overlap", STANDS)).toEqual(answer);
        });

        it("a step of the work itself is never dropped as late: a change of its draft's text left planned, its record past its time, asked again by the work, is sent once (RFC #257 §4.3, §24.4)", async () => {
          // (Each asking of the work writes its step's record afresh: an opening rewrites its planned record, a change of
          // text has a call of its own. Its claim declares no time limit besides: a long run never drops it.)
          const { ann, work } = await ready();
          await work.open();
          world.pullReadsDown = 1;
          expect((await work.edit(500, { title: "Later title", body: "Later body" })).status).not.toBe(200);
          expect(await logOf(ann, (row) => row.kind === "pull_edit")).toBe("planned");
          await expire(ann, (row) => row.kind === "pull_edit");
          // The work asks again (a long run, a pause): the same step, gone on with, and sent once.
          const writes = world.mutations.length;
          expect((await work.edit(500, { title: "Later title", body: "Later body" })).status).toBe(200);
          expect(world.pulls[0].title).toBe("Later title");
          expect(world.mutations.length - writes).toBe(1);
        });

        it("guards the work's exemption: its current planned change of text, its time running out while its pull request is read (after its record exists, before the claim), is still claimed and sent once (RFC #257 §4.3, §24.4)", async () => {
          const { ann, work } = await ready();
          await work.open();
          world.duringPullRead = async () => {
            world.duringPullRead = undefined;
            await runInDurableObject(await ann.grant(), async (_i: unknown, state: DurableObjectState) => {
              for (const [key, each] of await state.storage.list<any>({ prefix: "op:" })) if (each.kind === "pull_edit" && each.log === "planned") await state.storage.put(key, { ...each, deadline: 1 });
            });
          };
          const writes = world.mutations.length;
          expect((await work.edit(500, { title: "Guarded title", body: "Guarded body" })).status).toBe(200);
          expect(await logOf(ann, (row) => row.kind === "pull_edit")).toBe("confirmed");
          expect(world.mutations.length - writes).toBe(1);
          expect(world.pulls[0].title).toBe("Guarded title");
        });

        it("says a ready that ran out of time as that: nothing sent, still a draft, and asking again marks it ready (RFC #257 §4.3)", async () => {
          const { ann, alone, work } = await ready();
          await work.open();
          const url = "https://github.com/acme/core/pull/500";
          // Its time runs out while its pull request is read for it (after its record exists, before the claim).
          world.duringPullRead = async () => {
            world.duringPullRead = undefined;
            await runInDurableObject(await ann.grant(), async (_i: unknown, state: DurableObjectState) => {
              for (const [key, each] of await state.storage.list<any>({ prefix: "op:" })) if (each.kind === "pull_ready" && each.log === "planned") await state.storage.put(key, { ...each, deadline: 1 });
            });
          };
          const writes = world.mutations.length;
          model.replies([call("github_ready_pr", { url }, "call_ready_a")], ...done("过期了"));
          await alone.says("可以 review 了");
          expect(await logOf(ann, (row) => row.kind === "pull_ready")).toBe("refused");
          expect(world.mutations.length - writes).toBe(0);
          expect(world.pulls[0].draft).toBe(true);
          const LATE = "This request expired before it sent a change to GitHub. If you still want the PR marked ready for review, you can ask again.";
          expect(toolOutputs(modelCalls.at(-2))).toEqual([{ error: LATE }]);
          // Asked again (B): marked ready.
          model.replies([call("github_ready_pr", { url }, "call_ready_b")], ...done("已转为可 review"));
          await alone.says("再试一次");
          expect(world.pulls[0].draft).toBe(false);
          expect(world.mutations.length - writes).toBe(1);
          // The first request (A) made again: said of itself, still true now that it is ready (nothing about it being a draft); nothing more sent.
          model.replies([call("github_ready_pr", { url }, "call_ready_a")], ...done("那次过期了"));
          await alone.says("刚才那次呢");
          expect(toolOutputs(modelCalls.at(-2))).toEqual([{ error: LATE }]);
          expect(world.mutations.length - writes).toBe(1);
          // Taking that back, the same way: the first asking (C) runs out of time while it is read; the next (D) takes it back.
          world.duringPullRead = async () => {
            world.duringPullRead = undefined;
            await runInDurableObject(await ann.grant(), async (_i: unknown, state: DurableObjectState) => {
              for (const [key, each] of await state.storage.list<any>({ prefix: "op:" })) if (each.kind === "pull_undo" && each.log === "planned") await state.storage.put(key, { ...each, deadline: 1 });
            });
          };
          const UNDO_LATE = "This request expired before it sent a change to GitHub. If you still want it taken back, you can ask again.";
          model.replies([call("github_undo", { url }, "call_undo_c")], ...done("过期了"));
          await alone.says("撤回");
          expect(toolOutputs(modelCalls.at(-2))).toEqual([{ error: UNDO_LATE }]);
          expect(world.pulls[0].draft).toBe(false);
          model.replies([call("github_undo", { url }, "call_undo_d")], ...done("撤回了"));
          await alone.says("再撤回");
          expect(world.pulls[0].draft).toBe(true);
          expect(world.mutations.length - writes).toBe(2);
          model.replies([call("github_undo", { url }, "call_undo_c")], ...done("那次过期了"));
          await alone.says("刚才那次撤回呢");
          expect(toolOutputs(modelCalls.at(-2))).toEqual([{ error: UNDO_LATE }]);
          expect(world.mutations.length - writes).toBe(2);
        });

        it("a step whose record was let go before it was claimed is never sent: it and every asking again say it was never done", async () => {
          const { ann, work } = await ready();
          await work.open();
          world.pullReadsDown = 1;
          expect(await (await ann.grant()).pullReady(URL_, brainOf(ann), SESSION, true, "call_lost_claim", STANDS)).toMatchObject({ state: "unknown" });
          // Let go just before it would be sent (as cleaning does: settled as never done, and its receipt left).
          world.duringPullRead = async () => {
            world.duringPullRead = undefined;
            await runInDurableObject(await ann.grant(), async (_i: unknown, state: DurableObjectState) => {
              const row = await state.storage.get<any>("op:call_lost_claim");
              await state.storage.put("receipt:call_lost_claim", { kind: "pull_ready", answer: { state: "abandoned" }, brain: row.brain, session: row.session });
              await state.storage.delete("op:call_lost_claim");
            });
          };
          const writes = world.pullWrites.length;
          expect(await (await ann.grant()).pullReady(URL_, brainOf(ann), SESSION, true, "call_lost_claim", STANDS)).toEqual({ state: "abandoned" });
          expect(await (await ann.grant()).pullReady(URL_, brainOf(ann), SESSION, true, "call_lost_claim", STANDS)).toEqual({ state: "abandoned" });
          expect({ writes: world.pullWrites.length - writes, draft: world.pulls[0].draft }).toEqual({ writes: 0, draft: true });
        });

        it("reads a receipt only for the call's own conversation", async () => {
          const { ann, work } = await ready();
          await work.open();
          await runInDurableObject(await ann.grant(), async (_i: unknown, state: DurableObjectState) => {
            await state.storage.put("receipt:call_elsewhere", { kind: "pull_undo", answer: { state: "undone", kind: "pull_edit" }, brain: "another:conversation", session: "s" });
          });
          // Asked from another conversation (not their own chat): not this one's receipt.
          expect(await (await ann.grant()).undo(URL_, "t:chat:oc_other", "s2", false, "call_elsewhere", STANDS)).toMatchObject({ state: "none" });
        });
      });

      describe("room counted by what was let go, not by what was looked at (review of 263c6e6)", () => {
        for (const lease of ["still held", "run out"]) {
          it(`with 29 steps to take back and an expired step never sent, its line's lease ${lease}`, async () => {
            const { ann, work } = await ready();
            await work.open();
            const brain = scopeName({ tenant: TENANT, kind: "user", id: ann.openId });
            await runInDurableObject(await ann.grant(), async (_i: unknown, state: DurableObjectState) => {
              for (const [key, each] of await state.storage.list<any>({ prefix: "op:" })) if (each.kind !== "pull") await state.storage.delete(key);
            });
            for (let i = 1; i <= 29; i++) expect((await work.edit(500, { title: `Edit ${i}`, body: `Text ${i}` })).status).toBe(200);
            world.pullReadsDown = 1;
            expect(await (await ann.grant()).pullReady(URL_, brain, SESSION, true, "call_planned", STANDS)).toMatchObject({ state: "unknown" });
            const counted = async () =>
              runInDurableObject(await ann.grant(), async (_i: unknown, state: DurableObjectState) => {
                const rows = [...(await state.storage.list<any>({ prefix: "op:" })).values()];
                for (const [key, each] of await state.storage.list<any>({ prefix: "op:" })) if (each.kind === "pull_ready") await state.storage.put(key, { ...each, created_at: 1, deadline: 1 });
                return rows.filter((each) => !(each.kind === "pull" && each.log !== "planned" && each.log !== "refused")).length;
              });
            expect(await counted()).toBe(30);
            await runInDurableObject(await ann.grant(), async (_i: unknown, state: DurableObjectState) => {
              const opening = [...(await state.storage.list<any>({ prefix: "op:" })).values()].find((each) => each.kind === "pull");
              await state.storage.put(`lease:${opening.line}`, { until: lease === "still held" ? Date.now() + 60_000 : Date.now() - 1 });
            });
            const begun = await (await ann.grant()).begin(ann.who, "call_draft", { repo: PRIVATE, repo_id: 102, private: true, title: "A new issue", body: "x" }, brain);
            const after = await runInDurableObject(await ann.grant(), async (_i: unknown, state: DurableObjectState) => ({
              rows: [...(await state.storage.list<any>({ prefix: "op:" })).values()].filter((each) => !(each.kind === "pull" && each.log !== "planned" && each.log !== "refused")).length,
              planned: (await state.storage.get("op:call_planned")) !== undefined,
              receipt: (await state.storage.get("receipt:call_planned")) !== undefined,
            }));
            if (lease === "still held") {
              expect(begun).toBe("full");
              expect(after).toEqual({ rows: 30, planned: true, receipt: false });
            } else {
              expect(begun).toMatchObject({ stage: "asked" });
              expect(after).toEqual({ rows: 30, planned: false, receipt: true });
            }
          });
        }
      });

      describe("each move of the table, as it is made", () => {
        const editLog = (ann: ReturnType<typeof someone>, title: string) => logOf(ann, (row) => row.kind === "pull_edit" && row.title === title);

        it("planned → maybe_sent → confirmed: sent, taken, read back as planned", async () => {
          const { ann, work } = await ready();
          await work.open();
          await work.edit(500, { title: "One", body: "b" });
          expect(await editLog(ann, "One")).toBe("confirmed");
        });

        it("planned → confirmed: already as planned, nothing sent, nothing to take back", async () => {
          const { ann, work } = await ready();
          await work.open();
          const writes = world.pullWrites.length;
          await work.edit(500, { title: "Fix the flaky test", body: "The test waited on a timer." });
          expect(await editLog(ann, "Fix the flaky test")).toBe("confirmed");
          expect((await rows(ann)).find((row) => row.kind === "pull_edit")!.changed).toBeUndefined();
          expect(world.pullWrites).toHaveLength(writes);
        });

        it("planned → refused: the check just before writing fails; nothing sent", async () => {
          const { ann, work } = await ready();
          await work.open();
          world.duringPullRead = async () => {
            world.duringPullRead = undefined;
            await (await ann.grant()).drop();
          };
          await work.edit(500, { title: "Two", body: "b" });
          expect(await editLog(ann, "Two")).toBe("refused");
        });

        it("maybe_sent → differs: taken, and read back otherwise (someone changed it just then)", async () => {
          const { ann, work } = await ready();
          await work.open();
          world.afterPullWrite = (pull) => {
            world.afterPullWrite = undefined;
            pull.title = "Someone's, just then";
          };
          expect(await work.edit(500, { title: "Three", body: "b" })).toMatchObject({ status: 200, body: { note: expect.stringContaining("not as written") } });
          expect(await editLog(ann, "Three")).toBe("differs");
        });

        it("maybe_sent → unconfirmed: nothing says whether it was taken", async () => {
          const { ann, work } = await ready();
          await work.open();
          world.dropPullAnswers = 1;
          await work.edit(500, { title: "Four", body: "b" });
          expect(await editLog(ann, "Four")).toBe("unconfirmed");
        });

        it("maybe_sent → refused: GitHub turns it away outright", async () => {
          const { ann, work } = await ready();
          await work.open();
          world.refuseNextPullWrite = 422;
          await work.edit(500, { title: "Five", body: "b" });
          expect(await editLog(ann, "Five")).toBe("refused");
        });

        it("unconfirmed → confirmed, and unconfirmed → differs: settled by reading, before anything else on the line", async () => {
          const { ann, work } = await ready();
          await work.open();
          world.dropPullAnswers = 1;
          await work.edit(500, { title: "Six", body: "b" });
          await work.edit(500, { title: "Seven", body: "b" });
          expect(await editLog(ann, "Six")).toBe("confirmed");
          world.dropPullAnswers = 1;
          await work.edit(500, { title: "Eight", body: "b" });
          world.pulls[0].title = "A maintainer's";
          await work.edit(500, { title: "Nine", body: "b" });
          expect(await editLog(ann, "Eight")).toBe("differs");
        });

        it("unconfirmed → presumed_unwritten: seen as it was before, past LAND_MS", async () => {
          const { ann, work } = await ready();
          await work.open();
          world.beforeTitleWrite = async () => {
            throw new Error("reset");
          };
          await work.edit(500, { title: "Ten", body: "b" });
          await aged(ann, (row) => row.title === "Ten");
          await work.edit(500, { title: "Eleven", body: "b" });
          expect(await editLog(ann, "Ten")).toBe("presumed_unwritten");
        });
      });
    });

    it("goes on from earlier work with the same pull request: pushed to, changed, never another opened", async () => {
      const { ann, record, work } = await ready();
      await work.open();
      const later = await working(ann, record, { pulls: (await work.state()).pulls });
      expect(await later.open()).toMatchObject({ status: 422, body: { message: expect.stringContaining("already opened") } });
      expect(await later.edit(500, { title: "Fix (later)", body: "From the later work." })).toMatchObject({ status: 200 });
      expect(world.pulls).toHaveLength(1);
      expect(world.pulls[0].title).toBe("Fix (later)");
    });

    it("does nothing more once they give up their authorisation, or authorise as someone else", async () => {
      const { ann, alone, work } = await ready();
      await work.open();
      const url = "https://github.com/acme/core/pull/500";
      model.replies([call("github_disconnect", {})], ...done("已断开"));
      await alone.says("断开 GitHub");
      expect(await work.edit(500, { title: "t", body: "b" })).toMatchObject({ status: 403 });
      model.replies([call("github_ready_pr", { url })], ...done("没能转"));
      await alone.says("可以 review 了");
      expect(world.pulls[0].draft).toBe(true);
      expect(JSON.stringify(toolOutputs(modelCalls.at(-2)))).toMatch(/authorisation is not the one it was opened under|not a pull request opened for this person/);
      void ann;
    });

    /**
     * Every tool that writes with the person's own credential (PERSONAL_WRITERS), driven the same way (RFC #257 §4.2,
     * §4.3, §24.4): the identity rule's answers, in the order the tool asks them (its first check, then the executor's
     * send boundary). Withdrawn, not confirmable, or kept from before bases were, at its first check or only just
     * before the send: nothing that changes anything is asked of GitHub, and why is said. Otherwise exactly one write.
     * A writer added to the list is driven here by itself; its fixture below is what it needs to be asked.
     */
    describe("every personal-credential writer, through the same scenarios", () => {
      type Answer = boolean | "later" | "no basis";
      type Outcome = "done" | "withdrawn" | "not_yet" | "pre_basis";
      const SCENARIOS: { name: string; answers: Answer[]; outcome: Outcome }[] = [
        { name: "normal", answers: [true], outcome: "done" },
        { name: "withdrawn at its first check", answers: [false], outcome: "withdrawn" },
        { name: "not confirmable at its first check", answers: ["later"], outcome: "not_yet" },
        { name: "kept from before bases were", answers: ["no basis"], outcome: "pre_basis" },
        { name: "valid at its first check, withdrawn before the send", answers: [true, false], outcome: "withdrawn" },
        { name: "valid at its first check, not confirmable before the send", answers: [true, "later"], outcome: "not_yet" },
      ];
      /** What a tool's answer says it came to: one kind, told apart exactly (never one taken for another). */
      const outcomeOf = (result: Record<string, unknown>): Outcome | "other" => {
        const error = typeof result.error === "string" ? result.error : undefined;
        if (!error) return "done";
        const kinds: [Outcome, RegExp][] = [
          ["not_yet", /could not be confirmed just now that the person's request still stands as they wrote it/],
          ["withdrawn", /taken back or changed since/],
          ["pre_basis", /kept from before what it rests on was kept with it/],
        ];
        const found = kinds.filter(([, re]) => re.test(error));
        return found.length === 1 ? found[0]![0] : "other";
      };
      /** How the executor keeps the step, where it keeps one under the call: never claimed where it was not sent. */
      const STATE: Record<Outcome, (op: any) => boolean> = {
        done: (op) => op === undefined || op.stage === "posted" || op.log === "confirmed",
        // (Not confirmable just now: left as asked, nothing claimed, to be gone on with once asked again.)
        not_yet: (op) => op === undefined || op.stage === "asked" || op.log === "planned",
        // (Withdrawn: its end, as such.)
        withdrawn: (op) => op === undefined || (op.stage === "failed" && op.why === "withdrawn") || (op.log === "refused" && op.ended === "withdrawn"),
        pre_basis: (op) => op === undefined,
      };
      type Fixture = (ann: ReturnType<typeof someone>, work: Awaited<ReturnType<typeof ready>>["work"], as: (answers: Answer[]) => any) => Promise<Record<string, unknown>>;
      const FIXTURES: Record<string, Fixture> = {
        github_create_issue: async () => ({ repo: PUBLIC, title: "每个写入都走同一条路", body: "正文" }),
        github_comment: async () => (reported(PUBLIC, 7, "评论的目标"), { repo: PUBLIC, number: 7, body: "跟一条评论" }),
        github_api: async () => (reported(PUBLIC, 5, "加标签的目标"), { method: "POST", repo: PUBLIC, path: `/repos/${PUBLIC}/issues/5/labels`, body: { labels: ["p1"] } }),
        github_request_reviewers: async (ann) => {
          world.repos.set(PRIVATE, { ...world.repos.get(PRIVATE)!, members: [...world.repos.get(PRIVATE)!.members, ann.account] });
          world.rpulls.set(`${PRIVATE}#5`, { author: 4242, state: "open", merged: false, users: [], teams: [], reviewed: [], events: [] });
          world.assignable.add(`${PRIVATE}:bob`);
          return { repo: PRIVATE, number: 5, reviewers: ["bob"], team_reviewers: [], condition: "none" };
        },
        github_undo: async (_ann, _work, as) => {
          // (Something of theirs to take back first: an issue opened in their name, with nothing in the way.)
          const made = (await tool("github_create_issue").run(as([true]), { repo: PUBLIC, title: "要撤回的", body: "正文" })) as { url?: string };
          expect(made.url).toBeTruthy();
          return { url: made.url };
        },
        github_ready_pr: async (_ann, work) => (await work.open(), { url: "https://github.com/acme/core/pull/500" }),
      };
      const tool = (name: string) => githubConnector.tools.find((each) => each.name === name)!;

      it("has a fixture for every writer listed, and lists every tool that acts in the asker's name", () => {
        expect(Object.keys(FIXTURES).sort()).toEqual(PERSONAL_WRITERS.map((each) => each.name).sort());
        expect(githubConnector.tools.filter((each) => each.asAsker && each.effect === "act").map((each) => each.name).sort()).toEqual(PERSONAL_WRITERS.map((each) => each.name).sort());
      });

      it.each(["github_create_issue", "github_comment"])("%s rechecks the frozen target after the final basis check", async name => {
        const { ann } = await ready();
        reported(PUBLIC, 7, "target");
        let checks = 0;
        const callId = "target-before-claim-" + name;
        const context = {
          env, scope: { tenant: TENANT, kind: "user", id: ann.openId }, person: ann.openId,
          origin: { app_id: CHAT_APP, tenant_key: ORG }, said: [{ text: "照我说的做", data: {} }], recent: [],
          callId, sessionKey: SESSION, run: "run-" + callId, outcome: () => {}, pin: () => "ok",
          unsteered: async () => {
            if (++checks === 2) world.repos.get(PUBLIC)!.id++;
            return true;
          },
        };
        const args = name === "github_comment" ? { repo: PUBLIC, number: 7, body: "comment" } : { repo: PUBLIC, title: "title", body: "issue" };
        const before = world.mutations.length;
        expect(await tool(name).run(context as any, args)).toHaveProperty("error");
        expect(checks).toBeGreaterThanOrEqual(2);
        expect(await (await ann.grant()).op(callId)).toMatchObject({ stage: "failed", why: "moved" });
        expect(world.mutations).toHaveLength(before);
      });

      for (const { name } of PERSONAL_WRITERS) {
        for (const scenario of SCENARIOS) {
          it(`${name}: ${scenario.name}`, async () => {
            const { ann, work } = await ready();
            let calls = 0;
            const as = (answers: Answer[]) =>
              ({
                env,
                scope: { tenant: TENANT, kind: "user", id: ann.openId },
                person: ann.openId,
                origin: { app_id: CHAT_APP, tenant_key: ORG },
                said: [{ text: "照我说的做", data: {} }],
                recent: [],
                callId: `writer-${crypto.randomUUID()}`,
                sessionKey: SESSION,
                run: `run-${crypto.randomUUID()}`,
                writeTuples: async () => [{ action: "request_reviewers", repo: PRIVATE, prs: [5], condition: "none", people: null, per_pr_max: 2 }],
                outcome: () => undefined,
                pin: () => "ok",
                unsteered: async () => answers[Math.min(calls++, answers.length - 1)],
              }) as any;
            const args = await FIXTURES[name]!(ann, work, as);
            calls = 0;
            const before = world.mutations.length;
            const context = as(scenario.answers);
            const result = (await tool(name).run(context, args)) as Record<string, unknown>;
            const sent = world.mutations.slice(before);
            expect(outcomeOf(result), JSON.stringify(result)).toBe(scenario.outcome);
            const op = await (await ann.grant()).op(context.callId);
            expect(STATE[scenario.outcome](op), JSON.stringify(op)).toBe(true);
            if (scenario.outcome === "done") {
              expect(sent, JSON.stringify(result)).toHaveLength(1);
              // (Both checks were reached: the first, and the one at the send boundary.)
              expect(calls).toBeGreaterThanOrEqual(2);
              return;
            }
            expect(sent, JSON.stringify(result)).toEqual([]);
          });
        }
      }
    });
  });

  it("prepares work going on from earlier work over every repository it had and those added: as ever where those added are public; lent the asker's, to start anew, where one is private or the earlier read with theirs", async () => {
    const ann = someone();
    await authorised(ann);
    world.repos.set("acme/docs", { id: 104, private: false, full_name: "acme/docs", members: [] });
    const url = (repo: string) => `https://github.com/${repo}`;
    const earlier = `task-${Math.random().toString(36).slice(2)}`;
    await (env as any).TASKS.getByName(earlier).start({ id: earlier, repository: url(PUBLIC) });
    const handedEarlier = { handed: { on: [{ repo: PUBLIC }] } };
    // A public one added: as any going on, the worker's to look at (and what was left goes with it).
    expect(await lendForStart(env as any, about(ann, PUBLIC, { continueFrom: earlier, earlier: handedEarlier, options: { repository: url(PUBLIC), repositories: [url("acme/docs")] } }))).toMatchObject({ kind: "ordinary" });
    // A private one added: theirs lent over every one, and the model told it starts anew.
    const added = await lendForStart(env as any, about(ann, PRIVATE, { continueFrom: earlier, earlier: handedEarlier, options: { repository: url(PUBLIC), repositories: [url(PRIVATE)] } }));
    expect(added).toMatchObject({ kind: "bound", note: expect.stringContaining("started as new work") });
    expect(lentRepos((added as { record: PersonLend }).record).map((each) => each.repo)).toEqual([PRIVATE]);
    // Someone who has not authorised: asked to, as for any new work.
    expect(await lendForStart(env as any, { ...about(someone(), PRIVATE, { continueFrom: earlier, earlier: handedEarlier, options: { repository: url(PUBLIC), repositories: [url(PRIVATE)] } }), call: "call_go_on" })).toMatchObject({ kind: "waiting", waiting: { on: "authorisation" } });
    // Earlier work that read with theirs: prepared anew over what it was on, whatever list is given (none, here).
    const lentEarlier = `task-${Math.random().toString(36).slice(2)}`;
    await (env as any).TASKS.getByName(lentEarlier).start({ id: lentEarlier, repository: url(PRIVATE), lend: { v: 1, kind: "github-person" } });
    const handedLent = { handed: { on: [{ repo: PRIVATE }] }, lend: await lent(ann) };
    const again = await lendForStart(env as any, about(ann, PRIVATE, { continueFrom: lentEarlier, earlier: handedLent, options: {} }));
    expect(again).toMatchObject({ kind: "bound", note: expect.stringContaining("started as new work") });
    expect((again as { record: PersonLend }).record.repo).toBe(PRIVATE);
  });

  it("prepares going on from work still under way as it would once it has ended: a private one added is lent the asker's (review of 4714843, 1)", async () => {
    const ann = someone();
    await authorised(ann);
    const url = (repo: string) => `https://github.com/${repo}`;
    const earlier = `task-${Math.random().toString(36).slice(2)}`;
    const stub = (env as any).TASKS.getByName(earlier);
    await stub.start({ id: earlier, repository: url(PUBLIC) });
    const handedEarlier = { handed: { on: [{ repo: PUBLIC }] } };
    await stub.configure({ running: true });
    const prepared = await lendForStart(env as any, about(ann, PRIVATE, { continueFrom: earlier, earlier: handedEarlier, options: { repository: url(PUBLIC), repositories: [url(PRIVATE)] } }, { said: [{ ref: 7, text: `接着看，加上 ${PRIVATE}，还有 ${PUBLIC}` }] }));
    expect(prepared).toMatchObject({ kind: "bound", note: expect.stringContaining("started as new work") });
  });

  it("lends theirs going on from earlier work on the request's own message, or the one it was lent on before (review of 4714843, 2; RFC #257 §24.2)", async () => {
    const ann = someone();
    await authorised(ann);
    const url = (repo: string) => `https://github.com/${repo}`;
    const earlier = `task-${Math.random().toString(36).slice(2)}`;
    await (env as any).TASKS.getByName(earlier).start({ id: earlier, repository: url(PRIVATE), lend: { v: 1, kind: "github-person" } });
    const handedEarlier = { handed: { on: [{ repo: PRIVATE }] }, lend: await lent(ann) };
    // Going on with nothing of theirs writing it out: which repository is the model's to resolve (RFC #257 §24.2), and it
    // is lent theirs on the request's own message, as GitHub says they can read it.
    const unnamed = await lendForStart(env as any, about(ann, PRIVATE, { continueFrom: earlier, earlier: handedEarlier, options: {} }, { said: [{ ref: 9, text: "接着弄" }], recent: [] }));
    expect(unnamed).toMatchObject({ kind: "bound", record: { repo: PRIVATE, ref: 9 } });
    // Named in their own words of the last day (or the message they replied to): as ever.
    const named = await lendForStart(env as any, about(ann, PRIVATE, { continueFrom: earlier, earlier: handedEarlier, options: {} }, { said: [{ ref: 9, text: "接着弄" }], recent: [], anchors: [{ repo: PRIVATE, ref: 4 }] }));
    expect(named).toMatchObject({ kind: "bound" });
    // Lent theirs before on a message of theirs naming it (kept with the earlier work, by its reference): that message
    // names it still, and it is lent on that one (review of 9ac9218, 2).
    const inherited = await lendForStart(env as any, about(ann, PRIVATE, { continueFrom: earlier, earlier: { ...handedEarlier, handed: { on: [{ repo: PRIVATE, ref: 3 }] } }, options: {} }, { said: [{ ref: 9, text: "接着弄" }], recent: [] }));
    expect(inherited).toMatchObject({ kind: "bound", record: { repo: PRIVATE, ref: 3 } });
    // Whether it may be read with theirs is asked of GitHub as them at every use: once they can no longer see it (whatever
    // the name now means), nothing is lent for it.
    const work = { id: `task-${Math.random().toString(36).slice(2)}`, brain: scopeName({ tenant: TENANT, kind: "user", id: ann.openId }), repo: PRIVATE };
    const record = (inherited as { record: PersonLend }).record;
    expect(await lentToken(env as any, record, work)).toMatch(/^ghu_/);
    world.hiddenFrom.add(`${PRIVATE}:${ann.account}`);
    expect(await lentToken(env as any, record, work)).toBeUndefined();
    world.hiddenFrom.clear();
  });

  it("prepares going on from work handed over before what it is on was kept by what it was lent: as lent; and refuses where that cannot be told (review of b3738f3, 2)", async () => {
    const ann = someone();
    await authorised(ann);
    const record = await lent(ann);
    // Lent theirs, kept as it was then (no record of what it is on): lent again, anew, on the message it was lent on.
    const before = await lendForStart(env as any, about(ann, PRIVATE, { continueFrom: "old-work", earlier: { lend: record }, options: {} }, { said: [{ ref: 9, text: "接着弄" }], recent: [] }));
    expect(before).toMatchObject({ kind: "bound", note: expect.stringContaining("started as new work"), record: { repo: PRIVATE, ref: record.ref } });
    // Bound to something that cannot be read as either: not taken for work anyone may read; refused, to be handed over anew.
    const unreadable = await lendForStart(env as any, about(ann, PRIVATE, { continueFrom: "old-work", earlier: { lend: { v: 1, kind: "github-person" } }, options: {} }, { said: [{ ref: 9, text: "接着弄" }], recent: [] }));
    expect(unreadable).toMatchObject({ kind: "refused", reason: expect.stringMatching(/hand it over anew/i) });
  });

  it("gives every repository lent the asker's authorisation, in going on from earlier work, a message of theirs that names it (review of 174ed29, 2)", async () => {
    const ann = someone();
    await authorised(ann);
    const url = (repo: string) => `https://github.com/${repo}`;
    const earlier = `task-${Math.random().toString(36).slice(2)}`;
    await (env as any).TASKS.getByName(earlier).start({ id: earlier, repository: url(PUBLIC) });
    const handedEarlier = { handed: { on: [{ repo: PUBLIC }] } };
    // A public one not named: needs no naming. A private one named in their words of the last day: lent with that message.
    const prepared = await lendForStart(env as any, { ...about(ann, PRIVATE, { continueFrom: earlier, earlier: handedEarlier, options: { repository: url(PUBLIC), repositories: [url(PRIVATE)] } }, { said: [{ ref: 9, text: "接着弄" }], recent: [], anchors: [{ repo: PRIVATE, ref: 4 }] }), earlier: { handed: { on: [{ repo: PUBLIC }] } } } as never);
    expect((prepared as { record: PersonLend }).record).toMatchObject({ repo: PRIVATE, ref: 4 });
    expect((prepared as { record: PersonLend }).record.others).toBeUndefined();
    // Where the public look at one says it is open, and the look of the organisation's own says it is not (two looks that
    // disagree): it is not lent without a message of theirs naming it.
    world.gitDown = true;
    const unsure = await lendForStart(env as any, { ...about(ann, PRIVATE, { continueFrom: earlier, earlier: handedEarlier, options: { repository: url(PUBLIC), repositories: [url(PRIVATE)] } }, { said: [{ ref: 9, text: "接着弄" }], recent: [], anchors: [{ repo: PRIVATE, ref: 4 }] }), earlier: { handed: { on: [{ repo: PUBLIC }] } } } as never);
    world.gitDown = false;
    const kept = (unsure as { record?: PersonLend }).record;
    if (kept) expect([kept.ref, ...(kept.others ?? []).map((each) => each.ref)]).not.toContain(0);
  });

  it("goes on anonymously, anew, from work that read with the asker's authorisation where every repository is now public (review of 4714843, 4)", async () => {
    const ann = someone();
    await authorised(ann);
    const url = (repo: string) => `https://github.com/${repo}`;
    const earlier = `task-${Math.random().toString(36).slice(2)}`;
    await (env as any).TASKS.getByName(earlier).start({ id: earlier, repository: url(PUBLIC), lend: { v: 1, kind: "github-person" } });
    const handedEarlier = { handed: { on: [{ repo: PUBLIC }] }, lend: await lent(ann) };
    const prepared = await lendForStart(env as any, about(ann, PUBLIC, { continueFrom: earlier, earlier: handedEarlier, options: {} }));
    expect(prepared).toMatchObject({ kind: "ordinary", note: expect.stringContaining("started as new work") });
  });

  describe("in a group chat of the organisation's own (RFC #170)", () => {
    const OTHER = "acme/infra";
    const CHAT = "oc_lend_group";
    beforeEach(() => void world.repos.set(OTHER, { id: 103, private: true, full_name: OTHER, members: [], installation: INSTALLED }));
    /** The same work, asked in a group chat, naming the repositories given. */
    const inGroup = (person: ReturnType<typeof someone>, repos: string[], chat = CHAT, extra: Record<string, unknown> = {}) =>
      about(person, repos[0], { scope: { tenant: TENANT, kind: "chat", id: chat }, sessionKey: `chat:${chat}`, options: { repository: `https://github.com/${repos[0]}`, ...(repos.length > 1 ? { repositories: repos.slice(1).map((each) => `https://github.com/${each}`) } : {}), ...extra } }, { shared: true, said: [{ ref: 7, text: `确定运作的 Loop，给 ${repos.join(" 和 ")} 提 issue` }] });

    it("lends the asker's own authorisation for the repositories they named, with no link and no card, one record for all of them", async () => {
      const ann = someone();
      await authorised(ann);
      const prepared = await lendForStart(env as any, { ...inGroup(ann, [PRIVATE, OTHER]), call: "call_g1" });
      expect(prepared.kind).toBe("bound");
      const record = (prepared as { record: PersonLend; shared?: true }).record;
      expect((prepared as { shared?: true }).shared).toBeUndefined();
      expect(record).toMatchObject({ v: 2, kind: "github-person", person: ann.openId, repo: PRIVATE, repo_id: 102, brain: scopeName({ tenant: TENANT, kind: "chat", id: CHAT }), chat: CHAT, others: [{ repo: OTHER, repo_id: 103, installation: INSTALLED, ref: 7 }] });
      // Nothing was asked of the chat (no link invitation).
      expect(await registry().chatLinkInvited(TENANT, CHAT, PRIVATE, "link")).toBeFalsy();
      // One anyone may read among them is read as ever, and needs nothing lent.
      const mixed = await lendForStart(env as any, inGroup(ann, [PRIVATE, PUBLIC]));
      expect((mixed as { record: PersonLend }).record.others).toBeUndefined();
    });

    it("asks the asker alone to authorise where they have not, and the work waits; never a link card unless a lasting one was asked for", async () => {
      const ann = someone();
      const prepared = await lendForStart(env as any, { ...inGroup(ann, [PRIVATE]), call: "call_g2" });
      expect(prepared).toMatchObject({ kind: "waiting", waiting: { on: "authorisation", privately: true } });
      expect(await registry().chatLinkInvited(TENANT, CHAT, PRIVATE, "link")).toBeFalsy();
      // Asked for lastingly: the way to a link, as before.
      const linking = await lendForStart(env as any, { ...inGroup(ann, [PRIVATE], CHAT, { link_chat: true }), call: "call_g3" });
      expect(linking).toMatchObject({ kind: "waiting", waiting: { on: "link" } });
    });

    it("lends nothing in a chat with people from outside, and does not mix a chat's link into work on several repositories", async () => {
      const ann = someone();
      await authorised(ann);
      world.external.add("oc_lend_outside");
      const outside = await lendForStart(env as any, inGroup(ann, [PRIVATE], "oc_lend_outside"));
      expect(outside.kind).toBe("refused");
      // Linked to one of them: one alone is worked on under the link; the two together are not started (no identity in
      // place of the link's: RFC #257 §24.3, condition 1).
      await registry().linkChatRepo(TENANT, "oc_lend_linked", PRIVATE);
      expect(await lendForStart(env as any, inGroup(ann, [PRIVATE], "oc_lend_linked"))).toMatchObject({ kind: "bound", shared: true, record: { kind: "github-chat" } });
      expect(await lendForStart(env as any, inGroup(ann, [PRIVATE, OTHER], "oc_lend_linked"))).toMatchObject({ kind: "refused", repo: PRIVATE });
    });

    it("holds what was lent only while each repository is still the organisation's and still hers to see", async () => {
      const ann = someone();
      await authorised(ann);
      world.repos.set(OTHER, { ...world.repos.get(OTHER)!, members: [ann.account] });
      const record = (await lendForStart(env as any, inGroup(ann, [PRIVATE, OTHER])) as { record: PersonLend }).record;
      expect(await lendHolds(env as any, record)).toBe("holds");
      // She loses one of them.
      world.strangers.add(ann.account);
      expect(await lendHolds(env as any, record)).toBe("gone");
      world.strangers.delete(ann.account);
      // One leaves the tenant's installation.
      world.repos.set(OTHER, { ...world.repos.get(OTHER)!, installation: "99" });
      expect(await lendHolds(env as any, record)).toBe("gone");
      const guard = await sandboxWorker.guard!(env as any, record, { id: "w" });
      expect(await lentHolds(env as any, { tenant: TENANT, kind: "chat", id: CHAT }, guard!.condition)).toEqual({ state: "gone" });
      // And a condition answered for another tenant's chat is gone.
      world.repos.set(OTHER, { ...world.repos.get(OTHER)!, installation: INSTALLED });
      expect(await lentHolds(env as any, { tenant: "another", kind: "chat", id: CHAT }, guard!.condition)).toEqual({ state: "gone" });
    });

    it("takes each repository once whatever case or ending it is written with, and takes link_chat only for one repository in a group", () => {
      const group = { tenant: TENANT, kind: "chat" as const, id: CHAT };
      const alone = { tenant: TENANT, kind: "user" as const, id: "ou_x" };
      const repo = `https://github.com/${PRIVATE}`;
      expect(() => sandboxWorker.accepts!({ repository: repo, repositories: [`https://github.com/${OTHER}`], link_chat: true }, group)).toThrow();
      expect(() => sandboxWorker.accepts!({ repository: repo, link_chat: true }, alone)).toThrow();
      expect(() => sandboxWorker.accepts!({ repository: null, link_chat: true }, group)).toThrow();
      expect(() => sandboxWorker.accepts!({ repository: "https://github.com/acme/.." }, group)).toThrow();
      expect(() => sandboxWorker.accepts!({ repository: repo, repositories: ["https://github.com/./core"] }, group)).toThrow();
      expect(() => sandboxWorker.accepts!({ repository: repo, link_chat: true }, group)).not.toThrow();
    });

    it("hands no token for any of the repositories once the asker can no longer see one of them", async () => {
      const ann = someone();
      await authorised(ann);
      const record = (await lendForStart(env as any, inGroup(ann, [PRIVATE, OTHER])) as { record: PersonLend }).record;
      const work = { id: `task-${Math.random().toString(36).slice(2)}`, brain: scopeName({ tenant: TENANT, kind: "chat", id: CHAT }) };
      expect(await lentToken(env as any, record, { ...work, repo: PRIVATE })).toMatch(/^ghu_/);
      world.hiddenFrom.add(`${OTHER}:${ann.account}`);
      expect(await lentToken(env as any, record, { ...work, repo: PRIVATE })).toBeUndefined();
    });

    it("turns away a chat with people from outside before asking anything of the organisation's repositories", async () => {
      const ann = someone();
      await authorised(ann);
      world.external.add("oc_lend_outside_first");
      world.reposDown = true;
      const prepared = await lendForStart(env as any, inGroup(ann, [PRIVATE], "oc_lend_outside_first"));
      world.reposDown = false;
      expect(prepared.kind).toBe("refused");
      expect((prepared as { reason: string }).reason).toContain("group chat of the organisation's own");
    });

    it("hands no token for a repository she can no longer see, however her authorisation stands", async () => {
      const ann = someone();
      await authorised(ann);
      world.repos.set(OTHER, { ...world.repos.get(OTHER)!, members: [ann.account] });
      const record = (await lendForStart(env as any, inGroup(ann, [PRIVATE, OTHER])) as { record: PersonLend }).record;
      const work = { id: `task-${Math.random().toString(36).slice(2)}`, brain: scopeName({ tenant: TENANT, kind: "chat", id: CHAT }) };
      expect(await lentToken(env as any, record, { ...work, repo: OTHER })).toMatch(/^ghu_/);
      // She loses that one alone (the organisation still has it): nothing for it; the other still.
      world.strangers.add(ann.account);
      expect(await lentToken(env as any, record, { ...work, repo: OTHER })).toBeUndefined();
    });

    it("reads a public repository as anyone would in a chat with people from outside, and lends nothing of a person's there", async () => {
      const ann = someone();
      await authorised(ann);
      world.external.add("oc_lend_outside_public");
      expect(await lendForStart(env as any, inGroup(ann, [PUBLIC], "oc_lend_outside_public"))).toMatchObject({ kind: "ordinary" });
      expect((await lendForStart(env as any, inGroup(ann, [PRIVATE], "oc_lend_outside_public"))).kind).toBe("refused");
    });

    it("asks for, and looks at, nobody's authorisation in a group they have left; and goes on from earlier work under the chat's set-up never as theirs", async () => {
      const ann = someone();
      // Not authorised, and gone from the chat: refused, before anything of her authorisation is asked for.
      world.gone.add(`${CHAT}:${ann.openId}`);
      const left = await lendForStart(env as any, { ...inGroup(ann, [PRIVATE]), call: "call_left" });
      world.gone.delete(`${CHAT}:${ann.openId}`);
      expect(left).toMatchObject({ kind: "refused", reason: expect.stringContaining("no longer in this chat") });
      // Going on from earlier work, on one repository the chat is set up for now: not as hers.
      await authorised(ann);
      await registry().linkChatRepo(TENANT, "oc_lend_then_linked", PRIVATE);
      const earlier = `task-${Math.random().toString(36).slice(2)}`;
      await (env as any).TASKS.getByName(earlier).start({ id: earlier, repository: `https://github.com/${PRIVATE}`, lend: { v: 1, kind: "github-person" } });
      const going = await lendForStart(env as any, { ...inGroup(ann, [PRIVATE], "oc_lend_then_linked"), continueFrom: earlier, earlier: { handed: { on: [{ repo: PRIVATE, ref: 3 }] }, lend: await lent(ann) } });
      expect(going).toMatchObject({ kind: "refused", repo: PRIVATE, reason: expect.stringContaining("set up for that repository") });
    });

    it("starts nothing on several repositories in a chat set up for one of them: that one goes by the set-up alone (RFC #257 §24.3, condition 1)", async () => {
      const ann = someone();
      await authorised(ann);
      await registry().linkChatRepo(TENANT, "oc_lend_half", PRIVATE);
      const prepared = await lendForStart(env as any, about(ann, PRIVATE, { scope: { tenant: TENANT, kind: "chat", id: "oc_lend_half" }, sessionKey: "chat:oc_lend_half", options: { repository: `https://github.com/${PRIVATE}`, repositories: [`https://github.com/${OTHER}`] } }, { shared: true, said: [{ ref: 7, text: `看下 ${PRIVATE}` }] }));
      expect(prepared).toMatchObject({ kind: "refused", reason: expect.stringContaining("set up for one of those repositories") });
    });

    it("lends a token that writes only where GitHub says, now, that she may write; and lends hers for a public repository she asked to have changed (docs/design/draft-prs.zh-CN.md)", async () => {
      const ann = someone();
      await authorised(ann);
      // She may push to PRIVATE; she may read OTHER (it is the organisation's, and hers to see) but not push to it.
      world.repos.get(PRIVATE)!.members.push(ann.account);
      const record = (await lendForStart(env as any, inGroup(ann, [PRIVATE, OTHER])) as { record: PersonLend }).record;
      const work = { id: `task-${Math.random().toString(36).slice(2)}`, brain: scopeName({ tenant: TENANT, kind: "chat", id: CHAT }) };
      expect(await lentToken(env as any, record, { ...work, repo: PRIVATE, write: true })).toMatch(/^ghu_/);
      expect(await lentToken(env as any, record, { ...work, repo: OTHER })).toMatch(/^ghu_/);
      expect(await lentToken(env as any, record, { ...work, repo: OTHER, write: true })).toBeUndefined();
      // A public repository she asked to have changed is lent hers (pushed with her token), not read as anyone would.
      const published = await lendForStart(env as any, { ...inGroup(ann, [PUBLIC]), options: { repository: `https://github.com/${PUBLIC}`, publish: [`https://github.com/${PUBLIC}`] } });
      expect(published).toMatchObject({ kind: "bound", record: { repo: PUBLIC } });
    });

    it("hands each repository its own token, only in that chat while it is the organisation's own with her in it, and says what the work came to only while all of that stands", async () => {
      const ann = someone();
      await authorised(ann);
      const record = (await lendForStart(env as any, inGroup(ann, [PRIVATE, OTHER])) as { record: PersonLend }).record;
      const brain = scopeName({ tenant: TENANT, kind: "chat", id: CHAT });
      const work = { id: `task-${Math.random().toString(36).slice(2)}`, brain };
      expect(await lentToken(env as any, record, { ...work, repo: PRIVATE })).toMatch(/^ghu_/);
      expect(await lentToken(env as any, record, { ...work, repo: OTHER })).toMatch(/^ghu_/);
      // Not for a repository it was not lent for, nor in another conversation.
      expect(await lentToken(env as any, record, { ...work, repo: SECRET })).toBeUndefined();
      expect(await lentToken(env as any, record, { ...work, brain: scopeName({ tenant: TENANT, kind: "user", id: ann.openId }), repo: PRIVATE })).toBeUndefined();
      // What the work comes to is said under a condition the connector answers for.
      const guard = await sandboxWorker.guard!(env as any, record, { id: work.id });
      expect(guard).toEqual({ connector: "github", condition: expect.stringMatching(/^github\|lent\|/) });
      const scope = { tenant: TENANT, kind: "chat" as const, id: CHAT };
      expect(await lentHolds(env as any, scope, guard!.condition)).toEqual({ state: "holds", since: 0 });
      // She can no longer see one of them: gone. Back: holds.
      world.strangers.add(ann.account);
      expect(await lentHolds(env as any, scope, guard!.condition)).toEqual({ state: "gone" });
      world.strangers.delete(ann.account);
      // She leaves the chat: no token, and gone.
      world.gone.add(`${CHAT}:${ann.openId}`);
      expect(await lentToken(env as any, record, { ...work, repo: PRIVATE })).toBeUndefined();
      expect(await lentHolds(env as any, scope, guard!.condition)).toEqual({ state: "gone" });
      world.gone.delete(`${CHAT}:${ann.openId}`);
      // Someone from outside joins: the same.
      world.external.add(CHAT);
      expect(await lentToken(env as any, record, { ...work, repo: PRIVATE })).toBeUndefined();
      expect(await lentHolds(env as any, scope, guard!.condition)).toEqual({ state: "gone" });
      world.external.delete(CHAT);
      // Her authorisation is given up: gone.
      await (await ann.grant()).drop();
      expect(await lentHolds(env as any, scope, guard!.condition)).toEqual({ state: "gone" });
      expect(await lentToken(env as any, record, { ...work, repo: PRIVATE })).toBeUndefined();
    });
  });

  it("binds the work to their authorisation where they named a repository of the tenant's that is not public and can read it, and says on the strength of what", async () => {
    const ann = someone();
    await authorised(ann);
    const record = await lent(ann);
    const mark = (await ann.stored()).grant.mark;
    expect(mark).toEqual(expect.stringMatching(/\S{8,}/));
    expect(record).toEqual({ v: 1, kind: "github-person", grant: await grantName(ann.who), tenant: TENANT, person: ann.openId, connector: "feishu", origin: { app_id: CHAT_APP, tenant_key: ORG }, session: SESSION, ref: 7, repo: PRIVATE, repo_id: 102, installation: INSTALLED, account: ann.account, generation: 1, mark });
    // Nothing of a token is in it.
    expect(JSON.stringify(record)).not.toMatch(/gh[usr]_/);
    // Named a little before, and given as its address: the same.
    expect((await lendForStart(env as any, about(ann, PRIVATE, {}, { said: [{ ref: 9, text: "看下测试" }], recent: [], anchors: [{ repo: PRIVATE, ref: 4 }] })) as any).record.ref).toBe(4);
    // An authorisation given before each giving had a mark gets one the first time it is lent on, and keeps it.
    await runInDurableObject(await ann.grant(), async (_i: unknown, state: DurableObjectState) => {
      const stored = (await state.storage.get<any>("grant"))!;
      delete stored.grant.mark;
      await state.storage.put("grant", stored);
    });
    const late = await lent(ann);
    expect(late.mark).not.toBe(mark);
    expect((await lent(ann)).mark).toBe(late.mark);
  });

  it("leaves the work as ever where it is not one person alone with the agent who named that repository, or anyone may read it", async () => {
    const ann = someone();
    await authorised(ann);
    const ordinary = async (over: Record<string, unknown>, actor: Record<string, unknown> = {}, repo = PRIVATE) => expect(await lendForStart(env as any, about(ann, repo, over, actor)), JSON.stringify([over, actor, repo])).toMatchObject({ kind: "ordinary" });
    // Where several people talk, however it is told, in their own scope. (A group chat of the organisation's own lends it:
    // see "in a group chat of the organisation's own".)
    await ordinary({}, { shared: true });
    await ordinary({ sessionKey: "chat:oc_team" });
    // A private conversation, but not the one of the origin they were verified through.
    await ordinary({ sessionKey: "private:own" });
    await ordinary({ sessionKey: privateSessionKey("feishu", { app_id: CHAT_APP, tenant_key: "org_other" }) });
    // In the repository's own conversation.
    await ordinary({ scope: { tenant: TENANT, kind: "repo", id: PRIVATE } });
    // Nobody established to have asked, or someone else, or another person's conversation.
    await ordinary({ by: null });
    await ordinary({ by: "ou_other" });
    await ordinary({ scope: { tenant: TENANT, kind: "user", id: "ou_other" } });
    await ordinary({ actor: undefined });
    // (A repository the model named and they did not write out is lent theirs all the same, every check above holding:
    // RFC #257 §24.2; see "lends theirs where they did not write it out".)
    // Going on from earlier work, with no repository asked for (one asked for is prepared as for new work: see "prepares work going on").
    await ordinary({ continueFrom: "earlier", options: {} });
    await ordinary({ options: { repository: null } });
    // Verified through another connector, whose origin happens to carry the same names: other people.
    await ordinary({ sessionKey: privateSessionKey("other", { app_id: CHAT_APP, tenant_key: ORG }) }, { connector: "other" });
    // Through a chat app that is not this tenant's.
    await ordinary({}, { origin: { app_id: "cli_unknown", tenant_key: ORG } });
    // One anyone may read: the tenant's own, and somebody else's.
    await ordinary({}, {}, PUBLIC);
    await ordinary({}, {}, "other/thing");
  });

  it("lends theirs where they did not write it out: the model resolves which repository, and every other check holds (RFC #257 §24.2)", async () => {
    const ann = someone();
    await authorised(ann);
    // Alone with the agent: lent on the request's own message.
    expect(await lendForStart(env as any, about(ann, PRIVATE, {}, { said: [{ ref: 7, text: "看下核心仓库的测试" }] }))).toMatchObject({ kind: "bound", record: { repo: PRIVATE, ref: 7 } });
    // In a group of the organisation's own with her in it: the same.
    expect(await lendForStart(env as any, about(ann, PRIVATE, { scope: { tenant: TENANT, kind: "chat", id: "oc_lend_unwritten" }, sessionKey: "chat:oc_lend_unwritten" }, { shared: true, said: [{ ref: 8, text: "看下核心仓库的测试" }] }))).toMatchObject({ kind: "bound", record: { repo: PRIVATE, ref: 8 } });
    // Not one she cannot read, nor one outside the organisation's installation: as for any other that cannot be read.
    world.hiddenFrom.add(`${PRIVATE}:${ann.account}`);
    expect(await lendForStart(env as any, about(ann, PRIVATE, {}, { said: [{ ref: 7, text: "看下核心仓库的测试" }] }))).toMatchObject({ kind: "refused" });
    world.hiddenFrom.clear();
    expect(await lendForStart(env as any, about(ann, "elsewhere/private", {}, { said: [{ ref: 7, text: "看下另一个仓库" }] }))).toMatchObject({ kind: "refused" });
    // Nor where people from outside are in the chat.
    world.external.add("oc_lend_unwritten_out");
    expect((await lendForStart(env as any, about(ann, PRIVATE, { scope: { tenant: TENANT, kind: "chat", id: "oc_lend_unwritten_out" }, sessionKey: "chat:oc_lend_unwritten_out" }, { shared: true, said: [{ ref: 8, text: "看下核心仓库" }] }))).kind).toBe("refused");
  });

  it("does not start work that could read nothing, and says the same of every repository that cannot be read here, whatever the reason", async () => {
    const ann = someone();
    const said = async (person: ReturnType<typeof someone>, repo = PRIVATE) => {
      const prepared = await lendForStart(env as any, about(person, repo));
      expect(prepared.kind).toBe("refused");
      expect((prepared as { reason: string }).reason).toContain("nothing was started");
      return (prepared as { reason: string }).reason;
    };
    // Never authorised: nothing of what the tenant's own credential saw of the repository is said.
    const unreadable = await said(ann);
    expect(unreadable).not.toMatch(/again in a little while/);
    // The same words for one that is not there at all, and for one that is not this tenant's here.
    expect(await said(ann, "acme/no-such-thing")).toBe(unreadable);
    expect(await said(ann, SECRET)).toBe(unreadable);
    await authorised(ann);
    expect(await said(ann, SECRET)).toBe(unreadable);
    // Their account cannot see it; or the name has come to mean another repository between the two looks.
    world.strangers.add(ann.account);
    expect(await said(ann)).toBe(unreadable);
    world.strangers.delete(ann.account);
    expect(await (await ann.grant()).sees(PRIVATE, 999)).toBe("no_access");
    // The tenant has no installation that covers it.
    world.repos.get(PRIVATE)!.installation = undefined;
    expect(await said(ann)).toBe(unreadable);
    world.repos.get(PRIVATE)!.installation = INSTALLED;
    // GitHub cannot be asked just now, about the repository or as a stranger: to be asked again, and that is all that is said.
    world.reposDown = true;
    expect(await said(ann)).toMatch(/again in a little while/);
    world.reposDown = false;
    // Git cannot be asked as a stranger would: the same words for all three kinds of name, for someone who cannot read
    // the tenant's own; and someone who can read it is not held up by that.
    world.gitDown = true;
    world.strangers.add(ann.account);
    const down = [await said(ann), await said(ann, SECRET), await said(ann, "acme/no-such-thing")];
    expect(new Set(down).size).toBe(1);
    expect(down[0]).toMatch(/again in a little while/);
    world.strangers.delete(ann.account);
    expect((await lendForStart(env as any, about(ann))).kind).toBe("bound");
    expect(await lendForStart(env as any, about(ann, PUBLIC))).toMatchObject({ kind: "ordinary" });
    world.gitDown = false;
    // How their authorisation stands cannot be found out just now (their token has run out and cannot be renewed at the
    // moment; or the object that holds it cannot be asked): to be asked again, and that in the same words whichever
    // repository was named, the tenant's own, somebody else's, or none at all.
    const everywhere = async () => {
      const each = [await said(ann), await said(ann, SECRET), await said(ann, "acme/no-such-thing")];
      expect(new Set(each).size).toBe(1);
      expect(each[0]).toMatch(/again in a little while/);
    };
    await runInDurableObject(await ann.grant(), async (_i: unknown, state: DurableObjectState) => {
      const stored = (await state.storage.get<any>("grant"))!;
      stored.grant.expires_at = Date.now() - 1;
      await state.storage.put("grant", stored);
    });
    world.renewalsDown = true;
    await everywhere();
    // (A repository anyone may read is not held up by that.)
    expect(await lendForStart(env as any, about(ann, PUBLIC))).toMatchObject({ kind: "ordinary" });
    expect(await lendForStart(env as any, about(ann, "other/thing"))).toMatchObject({ kind: "ordinary" });
    world.renewalsDown = false;
    const real = (env as any).GITHUB_GRANTS;
    (env as any).GITHUB_GRANTS = { getByName: () => ({ standing: async () => Promise.reject(new Error("unreachable")) }) };
    await everywhere();
    // Their authorisation stands, and it is only the look at this repository that fails: said as of any that cannot be read.
    (env as any).GITHUB_GRANTS = { getByName: () => ({ standing: async () => ({ generation: 1, authorised: true }), sees: async () => Promise.reject(new Error("unreachable")) }) };
    expect(await said(ann)).toBe(unreadable);
    (env as any).GITHUB_GRANTS = real;
    expect((await lendForStart(env as any, about(ann))).kind).toBe("bound");
    // GitHub no longer takes their token.
    for (const [token, each] of world.tokens) world.tokens.set(token, { ...each, good: false });
    expect(await said(ann)).toBe(unreadable);
    expect((await ann.stored()).grant).toBeUndefined();
  });

  it("hands their token out one request at a time, to that work on that repository while it is still the one meant and still the tenant's", async () => {
    const ann = someone();
    await authorised(ann);
    const record = await lent(ann);
    const mine = task(ann);
    const token = await lentToken(env as any, record, mine);
    expect(world.tokens.get(token!)).toMatchObject({ account: ann.account, good: true });
    // Run out and renewed meanwhile: still that authorisation, and it is the new token that is handed out.
    await runInDurableObject(await ann.grant(), async (_i: unknown, state: DurableObjectState) => {
      const stored = (await state.storage.get<any>("grant"))!;
      stored.grant.expires_at = Date.now() - 1;
      await state.storage.put("grant", stored);
    });
    const renewed = await lentToken(env as any, record, mine);
    expect(renewed).not.toBe(token);
    expect(world.tokens.get(renewed!)).toMatchObject({ account: ann.account, good: true });
    const none = async (lend: PersonLend, work = mine) => expect(await lentToken(env as any, lend, work)).toBeUndefined();
    // Not for another conversation's work, nor for another repository.
    await none(record, { ...mine, brain: scopeName({ tenant: TENANT, kind: "chat", id: "oc_team" }) });
    await none(record, { ...mine, brain: scopeName({ tenant: "other", kind: "user", id: ann.openId }) });
    await none(record, { ...mine, repo: PUBLIC });
    // Nor under a record that says another account, or another giving of the authorisation.
    await none({ ...record, account: record.account + 1 });
    await none({ ...record, mark: `${record.mark}x` });
    await none({ ...record, generation: record.generation + 1 });
    // The name comes to mean another repository; the repository is taken out of the installation; GitHub cannot be asked.
    const repo = world.repos.get(PRIVATE)!;
    repo.id = 999;
    await none(record);
    repo.id = 102;
    repo.installation = "88";
    await none(record);
    repo.installation = INSTALLED;
    world.appDown = true;
    await none(record);
    world.appDown = false;
    // The installation is given to another tenant: from then on, nothing.
    await registry().createTenant("other", "other");
    await registry().linkGithubInstallation(INSTALLED, "other");
    await none(record);
    await registry().linkGithubInstallation(INSTALLED, TENANT);
    expect(await lentToken(env as any, record, mine)).toBeDefined();
  });

  it("stops the work that was lent it when they give the authorisation up, and lends that work nothing after, also once they have authorised anew", async () => {
    const ann = someone();
    const alone = await authorised(ann);
    const record = await lent(ann);
    const [one, two, never] = [task(ann), task(ann), task(ann)];
    expect(await lentToken(env as any, record, one)).toBeDefined();
    expect(await lentToken(env as any, record, two)).toBeDefined();
    expect(await (await ann.grant()).holds(record)).toBe(true);
    // One of them cannot be told at first: it is told again until it has been, however long that takes.
    await (env as any).TASKS.getByName(two.id).configure({ revokedUnheard: true });
    await (await ann.grant()).drop();
    expect(await (await ann.grant()).holds(record)).toBe(false);
    await runDurableObjectAlarm(await ann.grant());
    expect([await revokedAt(one.id), await revokedAt(two.id)]).toEqual([1, 1]);
    await (env as any).TASKS.getByName(two.id).configure({});
    await runDurableObjectAlarm(await ann.grant());
    expect([await revokedAt(one.id), await revokedAt(two.id)]).toEqual([1, 2]);
    expect(await runDurableObjectAlarm(await ann.grant())).toBe(false);
    // Work that never asked for it was never lent it: there is nothing of it to stop.
    expect(await revokedAt(never.id)).toBe(0);
    for (const each of [one, two, never]) expect(await lentToken(env as any, record, each)).toBeUndefined();
    // They authorise again, as the same account: work bound before is still lent nothing; work bound now is.
    await again(ann, alone);
    expect(await lentToken(env as any, record, one)).toBeUndefined();
    expect(await lentToken(env as any, await lent(ann), task(ann))).toBeDefined();
  });

  it("stops the work when GitHub no longer takes their token, and an authorisation given after that is not the one the work was lent", async () => {
    const ann = someone();
    const alone = await authorised(ann);
    const record = await lent(ann);
    const mine = task(ann);
    expect(await lentToken(env as any, record, mine)).toBeDefined();
    // Revoked on GitHub: found out the next time it is used there.
    for (const [token, each] of world.tokens) world.tokens.set(token, { ...each, good: false });
    expect(await (await ann.grant()).sees(PRIVATE, 102)).toBe("unauthorised");
    await runDurableObjectAlarm(await ann.grant());
    expect(await revokedAt(mine.id)).toBe(1);
    expect(await lentToken(env as any, record, mine)).toBeUndefined();
    // Nothing was given up here, so it is the same generation: and still not the same giving.
    await again(ann, alone);
    expect((await ann.stored()).generation).toBe(record.generation);
    expect((await ann.stored()).grant.account).toBe(record.account);
    expect(await (await ann.grant()).holds(record)).toBe(false);
    expect(await lentToken(env as any, record, mine)).toBeUndefined();
  });

  it("stops what was lent under an earlier giving of the authorisation when it is given anew over that one", async () => {
    const ann = someone();
    await authorised(ann);
    const record = await lent(ann);
    const mine = task(ann);
    expect(await lentToken(env as any, record, mine)).toBeDefined();
    // Someone comes back through an invitation and confirms, while the earlier giving is still held.
    await runInDurableObject(await ann.grant(), async (_i: unknown, state: DurableObjectState) => {
      const stored = (await state.storage.get<any>("grant"))!;
      const { since: _since, mark: _mark, ...held } = stored.grant;
      stored.pending.push({ nonce: "n-again", verifier: "v", redirect: "https://agent.test/v1/github/oauth/callback", expires_at: Date.now() + 600_000, state: "taken", held: { ...held, confirm: "word", until: Date.now() + 60_000 } });
      await state.storage.put("grant", stored);
    });
    expect(await (await ann.grant()).install("n-again", "word")).toBe("done");
    expect((await ann.stored()).grant.mark).not.toBe(record.mark);
    await runDurableObjectAlarm(await ann.grant());
    expect(await revokedAt(mine.id)).toBe(1);
    expect(await lentToken(env as any, record, mine)).toBeUndefined();
    expect(await lentToken(env as any, await lent(ann), task(ann))).toBeDefined();
  });

  it("keeps work that is still under way on the list of what it was lent to, however many more ask", async () => {
    const ann = someone();
    await authorised(ann);
    const record = await lent(ann);
    const works = Array.from({ length: 50 }, () => task(ann));
    for (const each of works) expect(await lentToken(env as any, record, each)).toBeDefined();
    // Full, and all of them at work: one more is lent nothing, and none of those is forgotten.
    const more = task(ann);
    expect(await lentToken(env as any, record, more)).toBeUndefined();
    // One of them is over: once it has answered that what it read is discarded, its place is the newcomer's.
    await (env as any).TASKS.getByName(works[3].id).configure({ ended: true, revokedUnheard: true });
    expect(await lentToken(env as any, record, more)).toBeUndefined();
    await (env as any).TASKS.getByName(works[3].id).configure({ ended: true });
    expect(await lentToken(env as any, record, more)).toBeDefined();
    expect(await revokedAt(works[3].id)).toBe(2);
    await (await ann.grant()).drop();
    await runDurableObjectAlarm(await ann.grant());
    expect(await revokedAt(works[0].id)).toBe(1);
    expect(await revokedAt(works[49].id)).toBe(1);
    expect(await revokedAt(more.id)).toBe(1);
    expect(await revokedAt(works[3].id)).toBe(2);
  });

  it("no longer stands once it has run out with nothing to renew it by: what was lent it is stopped, and nothing is taken for standing", async () => {
    const ann = someone();
    await authorised(ann);
    const record = await lent(ann);
    const mine = task(ann);
    expect(await lentToken(env as any, record, mine)).toBeDefined();
    await runInDurableObject(await ann.grant(), async (_i: unknown, state: DurableObjectState) => {
      const stored = (await state.storage.get<any>("grant"))!;
      stored.grant.expires_at = Date.now() - 1;
      stored.grant.refresh_expires_at = Date.now() - 1;
      await state.storage.put("grant", stored);
    });
    // Something asked under another giving of it changes nothing for what is lent under this one.
    expect(await (await ann.grant()).holds({ ...record, mark: `${record.mark}x` })).toBe(false);
    expect(await runDurableObjectAlarm(await ann.grant())).toBe(false);
    // Seen by the work's own next asking (nobody else has to ask anything): it is told to stop.
    expect(await lentToken(env as any, record, mine)).toBeUndefined();
    await runDurableObjectAlarm(await ann.grant());
    expect(await revokedAt(mine.id)).toBe(1);

    // And seen where the good end of the work is about to be taken in: the same.
    const bea = someone();
    await authorised(bea);
    const hers = await lent(bea);
    const work = task(bea);
    expect(await lentToken(env as any, hers, work)).toBeDefined();
    await runInDurableObject(await bea.grant(), async (_i: unknown, state: DurableObjectState) => {
      const stored = (await state.storage.get<any>("grant"))!;
      stored.grant.expires_at = Date.now() - 1;
      stored.grant.refresh_expires_at = Date.now() - 1;
      await state.storage.put("grant", stored);
    });
    expect(await (await bea.grant()).holds(hers)).toBe(false);
    await runDurableObjectAlarm(await bea.grant());
    expect(await revokedAt(work.id)).toBe(1);
  });

  describe("from their own conversation", () => {
    const { handed, startsOf } = usePersonalHandoff();

    it("is what the sandbox is started with, and nothing is started without it", async () => {
      const ann = someone();
      const alone = await authorised(ann);
      model.replies([handed()], [say("")]);
      await alone.says(`看下 ${PRIVATE} 的测试为什么挂了`);
      const id = toolOutputs()[0].work_id as string;
      expect(id).toEqual(expect.any(String));
      const started = await startsOf(id);
      expect(started).toHaveLength(1);
      expect(started[0].args.lend).toMatchObject({ kind: "github-person", person: ann.openId, repo: PRIVATE, repo_id: 102, account: ann.account, installation: INSTALLED });
      model.replies([say("")]);
      await alone.stub.taskEvent(id, 99, "failed", { error: "the test is over" });
      await rest(alone.stub);

    });

    it("asks someone who has given no authorisation for one, starts nothing meanwhile, and starts the work they asked for, once, when they have given it", async () => {
      const bob = someone();
      const his = bob.at();
      model.replies([handed()], [say("")]);
      await his.says(`看下 ${PRIVATE} 的测试为什么挂了`);
      // Told to wait; nothing written or started; the way in is put before him, saying what it is for.
      const waited = toolOutputs()[0];
      expect(waited).toMatchObject({ waiting: true, request: expect.any(String) });
      expect(await rowsOf(his.stub, "SELECT id FROM tasks")).toEqual([]);
      expect(his.cards()).toHaveLength(1);
      expect(JSON.stringify(his.cards()[0])).toContain(`读取仓库 ${PRIVATE}`);
      // He authorises: the same hand-over is made again by itself, and the work starts with his authorisation lent to it.
      model.replies(...done("开始看了"));
      expect((await consent(linkOn(his.cards()[0]), bob.account)).status).toBe(200);
      await his.settle();
      const tasks = await rowsOf(his.stub, "SELECT id, op_id, requested_by, title, brief FROM tasks");
      expect(tasks).toEqual([{ id: expect.any(String), op_id: waited.request, requested_by: bob.openId, title: "看测试", brief: "看看测试为什么挂了。" }]);
      const started = await startsOf(tasks[0].id);
      expect(started).toHaveLength(1);
      expect(started[0].args).toMatchObject({ repository: `https://github.com/${PRIVATE}`, requested_by: bob.openId, lend: { kind: "github-person", person: bob.openId, repo: PRIVATE, account: bob.account } });
      expect(his.heard().join("\n")).toContain("开始看了");
      // Brought round again (the word that he authorised arrives twice): still that one piece of work, started once.
      await his.settle();
      await his.later();
      expect(await rowsOf(his.stub, "SELECT id FROM tasks")).toHaveLength(1);
      expect(await startsOf(tasks[0].id)).toHaveLength(1);
      model.replies([say("")], [say("")]);
      await his.stub.taskEvent(tasks[0].id, 99, "failed", { error: "the test is over" });
      await rest(his.stub);
    });

    it("asks for it whichever repository was named, and says the same afterwards of one that cannot be read", async () => {
      const cal = someone();
      const hers = cal.at();
      const of = (repo: string) => call("hand_over", { worker: "sandbox", title: "看", brief: "看看。", continue_from: null, repository: `https://github.com/${repo}`, then: null });
      // One that is not there at all: asked just the same.
      model.replies([of("acme/no-such-thing")], [say("")]);
      await hers.says("看下 acme/no-such-thing");
      expect(toolOutputs()[0]).toMatchObject({ waiting: true });
      expect(hers.cards()).toHaveLength(1);
      // Authorised: now it is said that it cannot be read, and nothing is started.
      model.replies(...done("读不到这个仓库"));
      expect((await consent(linkOn(hers.cards()[0]), cal.account)).status).toBe(200);
      await hers.settle();
      expect(await rowsOf(hers.stub, "SELECT id FROM tasks")).toEqual([]);
      expect(JSON.stringify(modelCalls.map((each: any) => each.input))).toContain("cannot be read from here");
      // One anyone may read is started at once, with nobody asked for anything.
      const dee = someone();
      const open = dee.at();
      model.replies([of(PUBLIC)], [say("")]);
      await open.says(`看下 ${PUBLIC}`);
      expect(toolOutputs()[0]).toMatchObject({ work_id: expect.any(String) });
      expect(open.cards()).toEqual([]);
      model.replies([say("")], [say("")]);
      await open.stub.taskEvent(toolOutputs()[0].work_id, 99, "failed", { error: "the test is over" });
      await rest(open.stub);
    });

    it("can be asked about and called off while it waits, and then starts nothing; of two that wait, each is its own", async () => {
      const fay = someone();
      const hers = fay.at();
      const asks = async (title: string) => {
        model.replies([call("hand_over", { worker: "sandbox", title, brief: `${title}。`, continue_from: null, repository: `https://github.com/${PRIVATE}`, then: null })], [say("")]);
        await hers.says(`看下 ${PRIVATE}：${title}`);
        const waited = toolOutputs()[0];
        expect(waited).toMatchObject({ waiting: true, request: expect.any(String) });
        return waited.request as string;
      };
      const one = await asks("看测试");
      // Asked about: it waits for her. Called off as a piece of work, by the id she was told.
      model.replies([call("work_status", { work_id: one })], [say("")]);
      await hers.says("刚才那个怎么样了");
      expect(toolOutputs()[0]).toMatchObject({ work_id: one, worker: "sandbox" });
      model.replies([call("cancel_work", { work_id: one, only_what_follows: false })], [say("")]);
      await hers.says("刚才那个不用了");
      expect(toolOutputs()[0]).toMatchObject({ cancelled: one, how: "stopped" });
      expect((await rowsOf(hers.stub, "SELECT status FROM continuations WHERE id = ?", one))[0].status).toBe("cancelled");
      // Another thing she asks for waits as its own.
      const two = await asks("看构建");
      expect(two).not.toBe(one);
      // She authorises: the one called off starts nothing; the other is started, once.
      model.replies(...done("开始看构建了"));
      expect((await consent(linkOn(hers.cards().at(-1)), fay.account)).status).toBe(200);
      await hers.settle();
      await hers.later();
      const tasks = await rowsOf(hers.stub, "SELECT id, op_id, title FROM tasks");
      expect(tasks).toEqual([{ id: expect.any(String), op_id: two, title: "看构建" }]);
      expect(await startsOf(tasks[0].id)).toHaveLength(1);
      // Asked about under the id she was told while it waited: it is the work that was started.
      model.replies([call("work_status", { work_id: two })], [say("")]);
      await hers.says("第二个怎么样了");
      expect(JSON.stringify(toolOutputs()[0])).toContain(tasks[0].id);
      // And it is listed for the model once, as the work that runs: not a second time under the id it waited as.
      const listed = String(modelCalls.at(-1)!.instructions);
      expect(listed).toContain(tasks[0].id);
      expect(listed).not.toContain(two);
      model.replies([say("")], [say("")]);
      await hers.stub.taskEvent(tasks[0].id, 99, "failed", { error: "the test is over" });
      await rest(hers.stub);
    });

    it("does not take in what the work came to once the authorisation it was lent is gone, though the work was not yet told to stop", async () => {
      const ann = someone();
      const alone = await authorised(ann);
      model.replies([handed()], [say("")]);
      await alone.says(`看下 ${PRIVATE} 的测试为什么挂了`);
      const id = toolOutputs()[0].work_id as string;
      // While it cannot be asked whether the authorisation stands, the report is not taken: it comes again.
      const real = (env as any).GITHUB_GRANTS;
      (env as any).GITHUB_GRANTS = { getByName: () => { throw new Error("unreachable"); } };
      expect(await alone.stub.taskEvent(id, 1, "result", { text: "测试挂在时区上。" }).then(() => "taken", () => "not taken")).toBe("not taken");
      (env as any).GITHUB_GRANTS = real;
      expect((await rowsOf(alone.stub, "SELECT status FROM tasks WHERE id = ?", id))[0].status).toBe("running");
      // Given up; the word to stop has not reached the work, and its good end arrives.
      await (await ann.grant()).drop();
      model.replies([say("")], [say("")]);
      await alone.stub.taskEvent(id, 1, "result", { text: "测试挂在时区上。", usage: { total_tokens: 10 } });
      await rest(alone.stub);
      const kept = (await rowsOf(alone.stub, "SELECT status, result FROM tasks WHERE id = ?", id))[0];
      expect(kept.status).toBe("failed");
      expect(kept.result).not.toContain("时区");
      expect(JSON.stringify(await rowsOf(alone.stub, "SELECT text FROM inbox WHERE source = 'worker'"))).not.toContain("时区");
    });

    it("reads a private one the asker named with their authorisation in work at the end of a line of three, each put behind the one before (review of 174ed29, 1)", async () => {
      const ann = someone();
      const alone = await authorised(ann);
      model.replies([call("hand_over", { worker: "sandbox", title: "一", brief: "看看。", continue_from: null, repository: `https://github.com/${PUBLIC}`, then: null })], [say("")]);
      await alone.says(`看下 ${PUBLIC}`);
      const first = toolOutputs().at(-1).work_id as string;
      await (env as any).TASKS.getByName(first).configure({ running: true });
      model.replies([call("hand_over", { worker: "sandbox", title: "二", brief: "接着看。", continue_from: first, repository: null, then: null })], [say("")]);
      await alone.says("接着看");
      const second = toolOutputs().at(-1);
      expect(second).toMatchObject({ status: "queued" });
      model.replies([call("hand_over", { worker: "sandbox", title: "三", brief: "再加上私有的。", continue_from: second.work_id, repository: `https://github.com/${PUBLIC}`, repositories: [`https://github.com/${PRIVATE}`], then: null })], [say("")]);
      await alone.says(`然后接着第二个，把 ${PRIVATE} 也加上`);
      const third = toolOutputs().at(-1);
      expect(third).toMatchObject({ status: "queued", note: expect.stringContaining("started as new work") });
      // The first ends; the second is started and ends; the third is started, lent theirs for the private one, anew.
      await (env as any).TASKS.getByName(first).configure({});
      model.replies([say("")], [say("")], [say("")], [say("")], [say("")], [say("")]);
      await alone.stub.taskEvent(first, 1, "result", { text: "一好了。" });
      await rest(alone.stub);
      expect(await startsOf(second.work_id)).toHaveLength(1);
      await alone.stub.taskEvent(second.work_id, 1, "result", { text: "二好了。" });
      await rest(alone.stub);
      const start = (await startsOf(third.work_id))[0]?.args;
      expect(start).toMatchObject({ lend: expect.objectContaining({ kind: "github-person", repo: PRIVATE }), plan: { repos: { [PRIVATE]: { by: "person" } } } });
      expect(start.seed).toBeUndefined();
    });

    it("keeps a private repository the asker named at the start read with their authorisation down a line of more than fifty pieces of work (review of 9ac9218, 2)", async () => {
      const ann = someone();
      const alone = await authorised(ann);
      model.replies([call("hand_over", { worker: "sandbox", title: "0", brief: "看看。", continue_from: null, repository: `https://github.com/${PRIVATE}`, then: null })], [say("")]);
      await alone.says(`看下 ${PRIVATE}`);
      let last = toolOutputs().at(-1).work_id as string;
      expect((await startsOf(last))[0].args.plan.repos[PRIVATE]).toEqual({ by: "person" });
      // Each next one goes on from the one before, naming nothing: the repository was named only at the start.
      for (let at = 1; at <= 52; at++) {
        model.replies([say("")]);
        await alone.stub.taskEvent(last, 1, "result", { text: `${at - 1} 好了。` });
        // The result is already recorded. Drain its notification together with the next request.
        model.replies([call("hand_over", { worker: "sandbox", title: String(at), brief: "接着看。", continue_from: last, repository: null, then: null })], [say("")]);
        await alone.says("接着看");
        last = toolOutputs().at(-1).work_id as string;
      }
      const start = (await startsOf(last))[0]?.args;
      expect(start).toMatchObject({ lend: expect.objectContaining({ kind: "github-person", repo: PRIVATE }), plan: { repos: { [PRIVATE]: { by: "person" } } } });
    }, 120_000);

    it("starts work going on from earlier work, with a private one added, once the asker has authorised: the request made again is still theirs (found on the local run)", async () => {
      const ann = someone();
      const alone = ann.at();
      model.replies([call("hand_over", { worker: "sandbox", title: "看公开的", brief: "看看它的构建。", continue_from: null, repository: `https://github.com/${PUBLIC}`, then: null })], [say("")]);
      await alone.says(`看下 ${PUBLIC} 的构建`);
      const first = toolOutputs().at(-1).work_id as string;
      model.replies([say("")]);
      await alone.stub.taskEvent(first, 1, "result", { text: "构建正常。" });
      await rest(alone.stub);
      // Going on with a private one added: they are asked to authorise, and it waits.
      model.replies([call("hand_over", { worker: "sandbox", title: "一起看", brief: "再加上私有的一起看。", continue_from: first, repository: `https://github.com/${PUBLIC}`, repositories: [`https://github.com/${PRIVATE}`], then: null })], [say("")]);
      const cards = alone.cards().length;
      await alone.says(`接着看，把 ${PRIVATE} 也加上`);
      expect(alone.cards().length).toBe(cards + 1);
      expect(await startsOf(first)).toHaveLength(1);
      // They authorise: the request is made again, for them, and the work is started anew, lent theirs.
      model.replies([say("")], [say("")], [say("")]);
      expect((await consent(linkOn(alone.cards().at(-1)), ann.account)).status).toBe(200);
      await alone.settle();
      const next = toolOutputs().at(-1);
      expect(next).toMatchObject({ status: "running", note: expect.stringContaining("started as new work") });
      const start = (await startsOf(next.work_id))[0]?.args;
      expect(start).toMatchObject({ repositories: [`https://github.com/${PRIVATE}`], lend: expect.objectContaining({ kind: "github-person", repo: PRIVATE }) });
      expect(start.seed).toBeUndefined();
    });

    it("puts work going on from work still under way, with a private one added, after it lent the asker's: started anew once that ends (review of 4714843, 1)", async () => {
      const ann = someone();
      const alone = await authorised(ann);
      model.replies([call("hand_over", { worker: "sandbox", title: "看公开的", brief: "看看它的构建。", continue_from: null, repository: `https://github.com/${PUBLIC}`, then: null })], [say("")]);
      await alone.says(`看下 ${PUBLIC} 的构建`);
      const first = toolOutputs().at(-1).work_id as string;
      // (Still under way, as the real task is: nothing left yet to go on from.)
      await (env as any).TASKS.getByName(first).configure({ running: true });
      model.replies([call("hand_over", { worker: "sandbox", title: "一起看", brief: "再加上私有的一起看。", continue_from: first, repository: `https://github.com/${PUBLIC}`, repositories: [`https://github.com/${PRIVATE}`], then: null })], [say("")]);
      await alone.says(`接着看，把 ${PRIVATE} 也加上`);
      const next = toolOutputs().at(-1);
      expect(next).toMatchObject({ status: "queued", note: expect.stringContaining("started as new work") });
      expect(await startsOf(next.work_id)).toEqual([]);
      // The one before it ends well: this one is started, lent theirs, on both, with nothing of what was left.
      await (env as any).TASKS.getByName(first).configure({});
      model.replies([say("")], [say("")], [say("")]);
      await alone.stub.taskEvent(first, 1, "result", { text: "构建正常。" });
      await rest(alone.stub);
      const [start] = await startsOf(next.work_id);
      expect(start?.args).toMatchObject({ repository: `https://github.com/${PUBLIC}`, repositories: [`https://github.com/${PRIVATE}`], lend: expect.objectContaining({ kind: "github-person", repo: PRIVATE }) });
      expect(start.args.seed).toBeUndefined();
    });

    it("takes in what the work came to while the authorisation stands", async () => {
      const ann = someone();
      const alone = await authorised(ann);
      model.replies([handed()], [say("")]);
      await alone.says(`看下 ${PRIVATE} 的测试为什么挂了`);
      const id = toolOutputs()[0].work_id as string;
      model.replies([say("")]);
      await alone.stub.taskEvent(id, 1, "result", { text: "测试挂在时区上。" });
      await rest(alone.stub);
      expect((await rowsOf(alone.stub, "SELECT status, result FROM tasks WHERE id = ?", id))[0]).toMatchObject({ status: "succeeded", result: expect.stringContaining("时区") });
      // Going on from it starts anew (work read with their own authorisation keeps no files), lent theirs again over the
      // same repository, with nothing of what was left; the model is told so. (It was refused before plans.)
      model.replies([call("hand_over", { worker: "sandbox", title: "接着修", brief: "接着把它修好。", continue_from: id, repository: null, then: null })], [say("")]);
      await alone.says("接着把它修好");
      const next = toolOutputs().at(-1);
      expect(next).toMatchObject({ status: "running", note: expect.stringContaining("started as new work") });
      const start = (await startsOf(next.work_id))[0].args;
      expect(start).toMatchObject({ repository: expect.stringContaining(PRIVATE), lend: expect.objectContaining({ kind: "github-person" }) });
      expect(start.seed).toBeUndefined();
    });

    it("goes on through the hand-over naming what to change without listing the repositories again: pushed to only where the earlier work could be (review of d14f3f7, 3)", async () => {
      // (Places for sandboxes are the tenant's: work other tests here left running is not this test's to wait behind.)
      await registry().setLimits(TENANT, { tenant_sandboxes: 50 });
      const ann = someone();
      const alone = await authorised(ann);
      world.repos.get(PRIVATE)!.members.push(ann.account);
      const url = `https://github.com/${PRIVATE}`;
      // First, asked to change it.
      model.replies([call("hand_over", { worker: "sandbox", title: "修", brief: "修好它。", continue_from: null, repository: url, publish: [url], then: null })], [say("")]);
      await alone.says(`把 ${PRIVATE} 的测试修好`);
      const first = toolOutputs().at(-1).work_id as string;
      expect((await startsOf(first))[0].args.plan.repos[PRIVATE]).toEqual({ by: "person", publish: true });
      model.replies([say("")]);
      await alone.stub.taskEvent(first, 1, "result", { text: "修好了。" });
      await rest(alone.stub);
      // Going on, naming what to change and nothing else: taken, anew, and still pushed to.
      model.replies([call("hand_over", { worker: "sandbox", title: "接着修", brief: "接着修。", continue_from: first, repository: null, publish: [url], then: null })], [say("")]);
      await alone.says(`接着修 ${PRIVATE}`);
      const next = toolOutputs().at(-1);
      expect(next).toMatchObject({ status: "running" });
      expect((await startsOf(next.work_id))[0].args.plan.repos[PRIVATE]).toEqual({ by: "person", publish: true });
      // Naming one the work is not on: refused, and said.
      model.replies([say("")]);
      await alone.stub.taskEvent(next.work_id, 1, "result", { text: "好了。" });
      await rest(alone.stub);
      model.replies([call("hand_over", { worker: "sandbox", title: "别的", brief: "别的。", continue_from: next.work_id, repository: null, publish: ["https://github.com/acme/elsewhere"], then: null })], [say("")]);
      await alone.says(`接着修 ${PRIVATE}`);
      expect(toolOutputs().at(-1).error).toMatch(/publish/);
    });

    it("pushes to nothing, going on, that the earlier work could only read, however it is asked (review of d14f3f7, 3)", async () => {
      // (Places for sandboxes are the tenant's: work other tests here left running is not this test's to wait behind.)
      await registry().setLimits(TENANT, { tenant_sandboxes: 50 });
      const ann = someone();
      const alone = await authorised(ann);
      model.replies([handed()], [say("")]);
      await alone.says(`看下 ${PRIVATE} 的测试为什么挂了`);
      const first = toolOutputs()[0].work_id as string;
      model.replies([say("")]);
      await alone.stub.taskEvent(first, 1, "result", { text: "看完了。" });
      await rest(alone.stub);
      model.replies([call("hand_over", { worker: "sandbox", title: "接着修", brief: "接着修。", continue_from: first, repository: null, publish: [`https://github.com/${PRIVATE}`], then: null })], [say("")]);
      await alone.says(`接着修 ${PRIVATE}`);
      const next = toolOutputs().at(-1);
      expect(next).toMatchObject({ status: "running" });
      expect((await startsOf(next.work_id))[0].args.plan.repos[PRIVATE].publish).toBeUndefined();
    });
  });
});
