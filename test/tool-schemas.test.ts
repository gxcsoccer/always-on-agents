import { describe, expect, it } from "vitest";
import { privateSessionKey } from "../src/events";
import { brain, installFakeModel, message, model, modelCalls, say, wake } from "./helpers";
import { strictProblems, toolTableProblems } from "./strict-tool-schemas";
import { describeTool, LIST_REPO_WATCHES, READ_HISTORY, READ_SIDE_CHAT, REPLY_SCOPE_SET, RESOLVE_REVIEW_TARGETS, TOOLS, workTools } from "../src/brain/tools";
import { REPLACES } from "../src/brain/runner";
import { connectors } from "../src/connectors";
import { workers } from "../src/workers";
import type { ToolDefinition } from "../src/model/openai";
import { WRITE_SCHEMA } from "../src/brain/repo-intent";
import { DECISION, FILTER } from "../src/brain/watch";
import { SCHEMA as REPLY_SCOPE } from "../src/brain/reply-scope";

/** Every tool a run could be offered in this deployment, as it is sent. */
function everyTool(): ToolDefinition[] {
  const handing = workTools(
    workers().map((each) => ({ name: each.name, description: each.description, acts_as: each.acts_as, options: each.options, continues: true, tells: true, attaches: true })),
    REPLACES,
    ["github_comment"],
    "",
    true,
  );
  const ofConnectors = connectors.flatMap((connector) => (connector.tools ?? []).map((each) => describeTool(each.name, each.description, { ...each.parameters, replaces: REPLACES })));
  return [...TOOLS, READ_HISTORY, READ_SIDE_CHAT, REPLY_SCOPE_SET, RESOLVE_REVIEW_TARGETS, LIST_REPO_WATCHES, ...handing, ...ofConnectors];
}

describe("every tool's parameters, as the model client sends them", () => {
  it("covers the tools of every connector, the optional ones too, and of every worker", () => {
    const names = everyTool().map((each) => each.name);
    for (const expected of ["github_api", "github_read", "github_request_reviewers", "hand_over", "send_message"]) expect(names).toContain(expected);
    expect(names.some((each) => each.startsWith("doubao_"))).toBe(connectors.some((each) => each.name === "doubao" && (each.tools ?? []).length > 0));
  });

  it("checks the configured catalog including workers not selected by a scripted run", () => {
    expect(toolTableProblems(everyTool())).toEqual([]);
  });
});

describe("provider schema contracts", () => {
  it.each([["user", privateSessionKey("console", {})], ["chat", "chat"], ["chat", "thread:omt_1"], ["repo", "pr:65"]] as const)(
    "validates every serialized tool for a %s scope in %s", async (kind, session_key) => {
      installFakeModel();
      const { stub } = brain(kind);
      model.replies([say("")]);
      await stub.ingest(message("what changed?", { session_key }));
      await wake(stub);
      const table = modelCalls.at(-1)?.tools;
      expect(toolTableProblems(table)).toEqual([]);
      const names = table.map((tool: ToolDefinition) => tool.name);
      expect(names).toContain("send_message");
      expect(names.includes("read_history")).toBe(kind !== "repo");
    });

  it("rejects an optional tool with an open body and a non-object parameter root on the wire", () => {
    const tool = { type: "function", strict: true, name: "github_api", parameters: { type: "object", properties: { body: { type: "object", additionalProperties: true } }, required: ["body"], additionalProperties: false } };
    expect(toolTableProblems([tool]).join(" ")).toContain("github_api/properties/body");
    expect(toolTableProblems([{ ...tool, parameters: { anyOf: [{ type: "string" }] } }])).toContain("github_api: root parameters must be an object");
  });

  it("holds the structured answers asked of the model apart (strict json_schema) to the same rules", () => {
    const problems = Object.entries({ writes: WRITE_SCHEMA, watch_decision: DECISION, watch_filter: FILTER, reply_scope: REPLY_SCOPE }).flatMap(([name, schema]) => strictProblems(schema, name));
    expect(problems).toEqual([]);
  });

  it("finds what strict mode turns down (the checker itself)", () => {
    expect(strictProblems({ type: "object", properties: { body: { type: ["object", "null"] } }, required: ["body"], additionalProperties: false }, "t")).not.toEqual([]);
    expect(strictProblems({ type: "object", properties: { a: { type: "string" } }, required: [], additionalProperties: false }, "t")).not.toEqual([]);
    expect(strictProblems({ type: "object", properties: { a: { type: "string" } }, required: ["a"] }, "t")).not.toEqual([]);
    expect(strictProblems({ type: "object", properties: { a: { type: ["string", "null"] } }, required: ["a"], additionalProperties: false }, "t")).toEqual([]);
  });
});
