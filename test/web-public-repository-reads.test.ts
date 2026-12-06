import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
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

    it("keeps scrubbed messages from mixed-tool turns out of the web history fallback", async () => {
      const web = await chat("mixed");
      world.readHook = (path) =>
        path === "/search/repositories" ? Response.json({ items: [], total_count: 0 }) : undefined;
      model.replies(
        [call("set_timer", { delay_seconds: 600, note: "以后提醒", repeat_every_seconds: null })],
        [lookup("needle")],
        ...done("本轮也设置了提醒"),
      );
      await web.send("十分钟后提醒我，然后查看 needle 仓库");
      expect(
        await rowsOf(web.brain, "SELECT public_read,other_tool FROM web_repository_turns WHERE public_read=1"),
      ).toContainEqual({ public_read: 1, other_tool: 1 });
      expect(await rowsOf(web.brain, "SELECT text FROM said WHERE text='本轮也设置了提醒'")).toHaveLength(1);
      expect((await web.messages()).filter((m) => m.author === "agent").map((m) => m.text)).not.toContain(
        "本轮也设置了提醒",
      );
    });

    it("records anonymous rate limiting as held off and tells the member to try later", async () => {
      const web = await chat("quota");
      world.readHook = (path) =>
        path === "/search/repositories"
          ? Response.json(
              { message: "API rate limit exceeded" },
              { status: 403, headers: { "X-RateLimit-Remaining": "0", "Retry-After": "60" } },
            )
          : undefined;
      model.replies([lookup("public")], ...done("公开查询已达到 GitHub 限额，请稍后再试。"));
      await web.send("看看 public");
      expect(modelCalls.flatMap((log) => toolOutputs(log))).toContainEqual(
        expect.objectContaining({ rate_limited: true, error: expect.stringContaining("try later") }),
      );
      expect((await web.messages()).at(-1)?.text).toContain("稍后再试");
      expect(
        await rowsOf(
          web.brain,
          "SELECT json_extract(detail,'$.outcome') AS outcome FROM audit WHERE action='tool.ended'",
        ),
      ).toContainEqual({ outcome: "held_off" });
    });
  },
);
