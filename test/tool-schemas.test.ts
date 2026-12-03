/**
 * Every tool's parameters as the model client sends them (strict function schemas), assembled the way a run assembles
 * them: the Brain's own tools, the tools for handing work to every worker, and every connector's tools (optional and
 * offered ones too) wrapped as the Runner wraps them. A schema the model provider turns down in strict mode fails here,
 * before any run does (a free-form object, an object whose keys are not all required, a union with an object in it).
 */
import { describe, expect, it } from "vitest";
import { describeTool, LIST_REPO_WATCHES, READ_HISTORY, READ_SIDE_CHAT, REPLY_SCOPE_SET, TOOLS, workTools } from "../src/brain/tools";
import { REPLACES } from "../src/brain/runner";
import { connectors } from "../src/connectors";
import { workers } from "../src/workers";
import type { ToolDefinition } from "../src/model/openai";
import { WRITE_SCHEMA } from "../src/brain/repo-intent";
import { DECISION, FILTER } from "../src/brain/watch";
import { SCHEMA as REPLY_SCOPE } from "../src/brain/reply-scope";

const PRIMITIVE = new Set(["string", "number", "integer", "boolean", "null"]);

/** Every place a schema breaks the strict-mode rules, by its path. */
function strictProblems(schema: unknown, path: string): string[] {
  if (typeof schema !== "object" || schema === null) return [`${path}: not a schema`];
  const s = schema as Record<string, unknown>;
  const problems: string[] = [];
  if (Array.isArray(s.anyOf)) {
    s.anyOf.forEach((each, at) => problems.push(...strictProblems(each, `${path}/anyOf/${at}`)));
    return problems;
  }
  const types = Array.isArray(s.type) ? (s.type as unknown[]) : s.type === undefined ? [] : [s.type];
  if (types.length === 0 && s.enum === undefined && s.const === undefined) problems.push(`${path}: no type`);
  if (types.length > 1) {
    for (const each of types) if (!PRIMITIVE.has(String(each)) && each !== "array") problems.push(`${path}/type: a union may hold only primitive types, null or an array of items, not ${String(each)}`);
  }
  if (types.includes("object")) {
    const properties = s.properties as Record<string, unknown> | undefined;
    if (typeof properties !== "object" || properties === null) problems.push(`${path}: a free-form object (no properties)`);
    else {
      if (s.additionalProperties !== false) problems.push(`${path}: additionalProperties must be false`);
      const required = Array.isArray(s.required) ? (s.required as string[]) : [];
      const keys = Object.keys(properties);
      if (required.length !== keys.length || keys.some((key) => !required.includes(key))) problems.push(`${path}: every property must be required`);
      for (const [key, each] of Object.entries(properties)) problems.push(...strictProblems(each, `${path}/properties/${key}`));
    }
  }
  if (types.includes("array")) {
    if (s.items === undefined) problems.push(`${path}: an array without items`);
    else problems.push(...strictProblems(s.items, `${path}/items`));
  }
  return problems;
}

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
  return [...TOOLS, READ_HISTORY, READ_SIDE_CHAT, REPLY_SCOPE_SET, LIST_REPO_WATCHES, ...handing, ...ofConnectors];
}

describe("every tool's parameters, as the model client sends them", () => {
  it("covers the tools of every connector, the optional ones too, and of every worker", () => {
    const names = everyTool().map((each) => each.name);
    for (const expected of ["github_api", "github_read", "github_request_reviewers", "hand_over", "send_message"]) expect(names).toContain(expected);
    expect(names.some((each) => each.startsWith("doubao_"))).toBe(connectors.some((each) => each.name === "doubao" && (each.tools ?? []).length > 0));
  });

  it("keeps to the strict-mode rules: every object closed, every key required, no free-form object, no object in a union", () => {
    const problems = everyTool().flatMap((each) => {
      expect(each.strict).toBe(true);
      return strictProblems(each.parameters, each.name);
    });
    expect(problems).toEqual([]);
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
