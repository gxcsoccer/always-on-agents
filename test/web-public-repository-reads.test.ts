import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import type { RunPanel } from "../src/run-panel";
import { githubDispatchModes } from "../src/connectors/github-dispatch-modes";
import { readPublicGithub } from "../src/connectors/github-web-read";
import { webSessionKey, type ChatMessage } from "../src/web/history";
import { call, model, modelCalls, say } from "./helpers";
import { PUBLIC, done, rest, rowsOf, setupGithubWorld, toolOutputs, world } from "./github-world";
import { invite, member, reg, request } from "./web-session";

const config = env as unknown as Env;
const lookup = (name: string) =>
  call("github_api", { repo: "", method: "GET", path: "/search/repositories?q=" + name, body: null });
const clarification = "请提供仓库的完整名称，例如 owner/name。";
async function chat(suffix: string) {
  const tenant = "web-public-" + suffix,
    sub = crypto.randomUUID(),
    email = sub + "@gmail.com";
  const invitation = await invite(tenant, email),
    cookie = await member(sub, email);
  expect((await request("web/invitations/accept", { invite: invitation }, cookie)).status).toBe(200);
  const who = (await reg().webViewer(cookie.split("=")[1]))!;
  const brain = config.BRAIN.getByName(tenant + ":user:" + who.person);
  const path = "web/agents/" + tenant + "/messages";
  const send = async (text: string) => {
    expect((await request(path, { id: crypto.randomUUID(), text }, cookie)).status).toBe(202);
    await rest(brain);
  };
  const messages = async () =>
    (await (await request(path, undefined, cookie)).json<{ messages: ChatMessage[] }>()).messages;
  return { brain, cookie, who, path, send, messages };
}
beforeEach(setupGithubWorld);
afterEach(() => vi.unstubAllGlobals());

describe.runIf(githubDispatchModes(config.CONNECTOR_DECLARATIONS).webPublicRead)(
  "public GitHub in signed-in web chat",
  () => {
    it("requires accepted membership in the target tenant before a repository question enters the Brain", async () => {
      const email = "pending-public-member@gmail.com";
      await invite("web-public-pending", email);
      const pending = await member("pending-public-member", email);
      const other = await chat("other-tenant");
      const question = { id: crypto.randomUUID(), text: "看看 needle 仓库" };
      const target = "web/agents/web-public-pending/messages";
      expect((await request(target, question, pending)).status).toBe(404);
      expect((await request(target, question, other.cookie)).status).toBe(404);
      expect(modelCalls).toHaveLength(0);
    });

    it("asks once with the same result for a private-only match and an absent repository", async () => {
      const web = await chat("missing");
      const outputs: unknown[] = [];
      for (const hidden of [true, false]) {
        world.readHook = (path) =>
          path === "/search/repositories"
            ? Response.json({
                items: hidden ? [{ id: 123, full_name: "private-owner/needle", private: true }] : [],
                total_count: hidden ? 1 : 0,
              })
            : undefined;
        const start = modelCalls.length;
        model.replies([lookup("needle")], ...done(clarification));
        await web.send("查看 needle 的 issue");
        outputs.push(
          modelCalls
            .slice(start)
            .flatMap((log) => toolOutputs(log))
            .find((row) => row.note),
        );
      }
      expect(outputs[0]).toMatchObject({ candidates: [] });
      expect(outputs[0]).toEqual(outputs[1]);
      expect(JSON.stringify(outputs)).not.toContain("private-owner");
      expect((await web.messages()).filter((row) => row.author === "agent").map((row) => row.text)).toEqual([
        clarification,
        clarification,
      ]);
    });

    it("offers only the two GitHub readers and checks a requested write again in the executor", async () => {
      const web = await chat("tools");
      model.replies(
        [call("github_api", { repo: "example/repo", method: "POST", path: "/repos/example/repo/issues", body: "{}" })],
        ...done("这个对话可以读取公开仓库。"),
      );
      await web.send("在这个仓库里创建一个 issue");
      const first = modelCalls.find((log) => log.tools.some((tool: any) => tool.name === "github_api"));
      expect(
        first.tools
          .filter((tool: any) => tool.name.startsWith("github_"))
          .map((tool: any) => tool.name)
          .sort(),
      ).toEqual(["github_api", "github_read"]);
      expect(first.tools.find((tool: any) => tool.name === "github_api").parameters.properties.method.enum).toEqual([
        "GET",
      ]);
      expect(modelCalls.flatMap((log) => toolOutputs(log))).toContainEqual(
        expect.objectContaining({ error: expect.stringContaining("only read public") }),
      );
      expect(
        await readPublicGithub(
          "github_comment",
          { repo: "example/repo" },
          () => true,
          async () => true,
        ),
      ).toMatchObject({ outcome: "invalid" });
      expect(
        await readPublicGithub(
          "github_api",
          { repo: "", path: "/user/repos", method: "GET" },
          () => true,
          async () => true,
        ),
      ).toMatchObject({ outcome: "invalid" });
    });

    it("does not offer lookup to the timer firing or to direct-shaped input outside the signed-in member route", async () => {
      const web = await chat("timer");
      expect((await request(web.path, { id: crypto.randomUUID(), text: "查看仓库" })).status).toBe(401);
      model.replies(
        [call("set_timer", { delay_seconds: 600, note: "查看状态", repeat_every_seconds: null })],
        [say("")],
      );
      await web.send("十分钟后提醒我查看状态");
      await rowsOf(web.brain, "UPDATE timers SET due_at=1");
      const start = modelCalls.length;
      model.replies(...done("该检查状态了。"));
      await rest(web.brain);
      const timer = modelCalls.slice(start);
      expect(timer.length).toBeGreaterThan(0);
      expect(timer[0].tools.some((t: any) => t.name.startsWith("github_"))).toBe(false);
      const before = modelCalls.length;
      model.replies(...done("收到。"));
      await web.brain.ingest({
        source: "web",
        source_id: "fixture",
        session_key: webSessionKey,
        kind: "message",
        text: "看看仓库",
        principal: { id: web.who.person, kind: "human", explicit: true },
        data: { direct: true },
        reply_to: { connector: "web", address: { session: webSessionKey } },
      });
      await rest(web.brain);
      expect(modelCalls.slice(before)[0].tools.some((t: any) => t.name.startsWith("github_"))).toBe(false);
    });

    it("reads fresh file contents anonymously and withholds data if the repository identity changes", async () => {
      const provider = globalThis.fetch;
      const requests: Request[] = [];
      vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        if (new URL(request.url).host === "api.github.com") requests.push(request);
        return provider(input, init);
      });
      let revision = 1,
        changed = false;
      world.readHook = (path) => {
        if (path === "/repos/" + PUBLIC)
          return Response.json({ full_name: PUBLIC, id: changed ? 22 : 11, private: false });
        if (path === "/repos/" + PUBLIC + "/contents") {
          if (revision === 3) changed = true;
          return Response.json([{ name: "entry-" + revision, type: "file" }]);
        }
      };
      const read = () =>
        readPublicGithub(
          "github_read",
          { repo: PUBLIC, what: "file", path: "" },
          () => true,
          async () => true,
        );
      expect(JSON.stringify(await read())).toContain("entry-1");
      revision = 2;
      expect(JSON.stringify(await read())).toContain("entry-2");
      revision = 3;
      expect(await read()).toMatchObject({ outcome: "unavailable", result: { error: expect.any(String) } });
      expect(requests.length).toBe(9);
      for (const request of requests) {
        expect(request.method).toBe("GET");
        expect(request.headers.has("authorization")).toBe(false);
        expect(request.redirect).toBe("manual");
      }
    });

    it("returns ambiguous public names to the model without choosing a repository or exposing hidden names", async () => {
      const names = ["one/needle", "two/needle"];
      world.readHook = (path) =>
        path === "/search/repositories"
          ? Response.json({
              items: [...names, "hidden/needle"].map((full_name, i) => ({ full_name, id: i + 1, private: i === 2 })),
              total_count: 3,
            })
          : undefined;
      const result = await readPublicGithub(
        "github_api",
        { repo: "", method: "GET", path: "/search/repositories?q=needle" },
        () => true,
        async () => true,
      );
      expect(result).toMatchObject({ outcome: "read", result: { candidates: names } });
    });

    it.each(["timer", "missing memory"] as const)(
      "keeps the scrubbed answer private after an executed %s tool",
      async (mode) => {
        const web = await chat(mode === "timer" ? "mixed-timer" : "mixed-error");
        world.readHook = (path) =>
          path === "/search/repositories" ? Response.json({ items: [], total_count: 0 }) : undefined;
        const other =
          mode === "timer"
            ? call("set_timer", { delay_seconds: 600, note: "以后提醒", repeat_every_seconds: null })
            : call("memory_read", { path: "missing-note" });
        const answer = "仓库查询已完成。";
        model.replies([other], [lookup("needle")], ...done(answer));
        await web.send(
          mode === "timer" ? "十分钟后提醒我，然后查看 needle 仓库" : "读一下 missing-note，然后查看 needle 仓库",
        );
        if (mode === "missing memory") {
          expect(modelCalls.flatMap((log) => toolOutputs(log))).toContainEqual({
            error: "no memory file at missing-note",
          });
        }
        expect(
          await rowsOf(web.brain, "SELECT public_read,other_tool FROM web_repository_turns WHERE public_read=1"),
        ).toEqual([{ public_read: 1, other_tool: 1 }]);
        expect(await rowsOf(web.brain, "SELECT text FROM said WHERE text=?", answer)).toHaveLength(1);
        expect((await web.messages()).filter((m) => m.author === "agent").map((m) => m.text)).not.toContain(answer);
      },
    );

    it("drops an in-flight anonymous result when a non-member event joins the run", async () => {
      const web = await chat("changed-basis"),
        provider = globalThis.fetch;
      let changed = 0;
      vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (url.host !== "api.github.com") return provider(input, init);
        expect(url.pathname).toBe("/search/repositories");
        const inserted = await rowsOf(
          config.BRAIN.getByName("web-public-changed-basis:user:" + web.who.person),
          `INSERT INTO inbox(source,source_id,kind,session_key,principal,text,status,run_id,received_at)
          SELECT 'worker','concurrent-result','worker.result',session_key,'{}','result','claimed',run_id,received_at
          FROM inbox WHERE source='web' AND run_id IS NOT NULL LIMIT 1 RETURNING id`,
        );
        changed += inserted.length;
        return Response.json({ items: [{ id: 91, full_name: "withheld/needle", private: false }], total_count: 1 });
      });
      model.replies([lookup("needle")], ...done("本轮查询已停止。"));
      await web.send("去看看 needle");
      expect(changed).toBe(1);
      const following = modelCalls.slice(1);
      expect(following.length).toBeGreaterThan(0);
      expect(
        following.every((log) => !log.tools.some((tool: { name: string }) => tool.name.startsWith("github_"))),
      ).toBe(true);
      expect(JSON.stringify(following.map((log) => log.input))).not.toContain("withheld/needle");
      expect(await rowsOf(web.brain, "SELECT run FROM web_repository_turns WHERE public_read=1")).toHaveLength(0);
      expect(
        await rowsOf(
          web.brain,
          "SELECT 1 FROM audit WHERE action='tool.ended' AND json_extract(detail,'$.outcome')='read'",
        ),
      ).toHaveLength(0);
    });

    it("asks once after the search cap, and reports a provider failure separately", async () => {
      const web = await chat("page-cap");
      let pages = 0;
      world.readHook = (path) => {
        if (path !== "/search/repositories") return;
        const items = Array.from({ length: 8 }, (_, i) => ({
          id: pages * 8 + i + 1,
          full_name: "acme/needle-part-" + i,
          private: false,
        }));
        pages++;
        return Response.json(
          { items, total_count: 80 },
          { headers: { link: '<https://api.github.com/search/repositories?page=2>; rel="next"' } },
        );
      };
      model.replies([lookup("needle")], ...done(clarification));
      await web.send("查看 needle");
      expect(pages).toBe(3);
      expect(modelCalls.flatMap((log) => toolOutputs(log))).toContainEqual(
        expect.objectContaining({ candidates: [], note: expect.stringContaining("owner/name") }),
      );
      expect((await web.messages()).filter((row) => row.author === "agent").map((row) => row.text)).toEqual([
        clarification,
      ]);
      const discover = () =>
        readPublicGithub(
          "github_api",
          { repo: "", method: "GET", path: "/search/repositories?q=needle" },
          () => true,
          async () => true,
        );
      world.readHook = () => new Response(null, { status: 503 });
      expect((await discover()).outcome).toBe("unavailable");
      world.readHook = () => {
        throw Error("offline");
      };
      expect((await discover()).outcome).toBe("unavailable");
    });

    it("keeps the public reply visible when a later timer call is denied", async () => {
      const web = await chat("denied-timer");
      world.readHook = () =>
        Response.json({ items: [{ id: 5, private: false, full_name: "acme/needle" }], total_count: 1 });
      model.replies(
        [lookup("needle")],
        [call("set_timer", { delay_seconds: 600, note: "Check", repeat_every_seconds: null })],
        ...done("找到了 acme/needle。"),
      );
      await web.send("看看 needle");
      expect(await rowsOf(web.brain, "SELECT id FROM timers")).toHaveLength(0);
      expect(await rowsOf(web.brain, "SELECT public_read,other_tool FROM web_repository_turns")).toEqual([
        { public_read: 1, other_tool: 0 },
      ]);
      expect((await web.messages()).at(-1)?.text).toBe("找到了 acme/needle。");
    });

    it("does not follow a renamed repository or send a credential to its new address", async () => {
      const sent: Request[] = [];
      vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
        sent.push(new Request(input, init));
        return new Response(null, { status: 301, headers: { location: "https://api.github.com/repos/other/renamed" } });
      });
      const answer = await readPublicGithub(
        "github_read",
        { what: "issue", repo: PUBLIC, number: 1 },
        () => true,
        async () => true,
      );
      expect(answer).toMatchObject({ outcome: "no_public_match", result: { candidates: [] } });
      expect(sent).toHaveLength(1);
      expect(sent[0].url).toBe("https://api.github.com/repos/" + PUBLIC);
      expect(sent[0].redirect).toBe("manual");
      expect(sent[0].headers.has("authorization")).toBe(false);
    });

    it("records anonymous rate limiting as held off and tells the member to try later", async () => {
      const web = await chat("quota");
      const reset = Math.floor(Date.now() / 1000) + 120;
      const retryAt = new Date(reset * 1000).toISOString();
      world.readHook = (path) =>
        path === "/search/repositories"
          ? Response.json(
              { message: "API rate limit exceeded" },
              { status: 403, headers: { "X-RateLimit-Remaining": "0", "X-RateLimit-Reset": String(reset) } },
            )
          : undefined;
      model.replies([lookup("public")], ...done("公开查询已达到 GitHub 限额，请在 " + retryAt + " 后再试。"));
      await web.send("看看 public");
      expect(modelCalls.flatMap((log) => toolOutputs(log))).toContainEqual(
        expect.objectContaining({ rate_limited: true, retry_at: retryAt, error: expect.stringContaining(retryAt) }),
      );
      const reply = (await web.messages()).at(-1);
      expect(reply?.text).toContain(retryAt);
      if (config.RUN_OUTCOMES === "record") {
        const ref = reply!.run!;
        const path =
          web.path.replace(/messages$/, "runs/" + ref.turn_id) + "?" + new URLSearchParams({ scope: ref.scope });
        const response = await request(path, undefined, web.cookie);
        expect(response.status).toBe(200);
        const panel = await response.json<RunPanel>();
        expect(panel.steps.filter((step) => step.stage === "executor")).toEqual([
          expect.objectContaining({ state: "done", duration_ms: expect.any(Number) }),
        ]);
      }
      expect(
        await rowsOf(
          web.brain,
          "SELECT json_extract(detail,'$.outcome') AS outcome FROM audit WHERE action='tool.ended'",
        ),
      ).toContainEqual({ outcome: "held_off" });
    });
  },
);
