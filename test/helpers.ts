/**
 * Shared test helpers: a scripted stand-in for the model (it replaces global fetch), builders for
 * events and model outputs, and handles on the objects under test.
 */
import { alarmRPC } from "./do-timing";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { afterEach, expect, vi } from "vitest";
import { toolTableProblems } from "./strict-tool-schemas";

import type { InboundEvent } from "../src/events";
import { notes } from "./notes";

type Output = Record<string, unknown>;

/** What the fake model will return, one entry per call, in order. */
const script: (Output[] | { status: number; body: string })[] = [];
/** The request bodies the Brain sent to the model. */
export const modelCalls: any[] = [];
let workerDecision: string | undefined;
const workerReadings = new Map<string, string>();

// Check every serialized variant, even in runs where the Brain catches provider errors.
const validTables = new Set<string>();
const invalidTools: string[] = [];
afterEach(() => { expect(invalidTools.splice(0)).toEqual([]); });

/** The outputs of tool calls, as the model saw them in its most recent request. */
export function toolOutputs(): any[] {
  return modelCalls
    .at(-1)
    .input.filter((item: any) => item.type === "function_call_output")
    .map((item: any) => JSON.parse(item.output));
}

export function installFakeModel() {
  script.length = 0;
  workerDecision = undefined;
  workerReadings.clear();
  modelCalls.length = 0;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (!url.startsWith("https://model.test/")) throw new Error(`unexpected fetch to ${url}`);
    const body = JSON.parse(String(init?.body));
    if ("tools" in body) {
      const key = JSON.stringify(body.tools);
      if (!validTables.has(key)) {
        const problems = toolTableProblems(body.tools);
        if (problems.length) invalidTools.push(...problems);
        else {
          validTables.add(key);
          if (import.meta.env.MODE === "live-tool-contract") console.log("AOA_TOOL_TABLE " + key);
        }
      }
    }
    modelCalls.push(body);
    if (body.text?.format?.name === "worker_approval_reply") {
      const parts = JSON.parse(body.input[0].content).member_reply as { line: string }[];
      const result = workerReadings.get(parts.map(part => part.line).join("\n")) ?? workerDecision;
      if (result === "unavailable") return new Response("unavailable", { status: 400 });
      return Response.json({ status: "completed", output: [say(JSON.stringify({ decision: result ?? "uncertain" }))], usage: { input_tokens: 7, output_tokens: 2, total_tokens: 9 } });
    }
    const next = script.shift();
    if (!next) throw new Error("the fake model was called more often than the test scripted");
    if (!Array.isArray(next)) return new Response(next.body, { status: next.status });
    return Response.json({ status: "completed", output: next, usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } });
  });
}

export const model = {
  workerReply(decision: "approve" | "veto" | "uncertain" | "unavailable", words?: string) {
    if (words === undefined) workerDecision = decision;
    else workerReadings.set(words, decision);
  },
  replies(...outputs: Output[][]) {
    script.push(...outputs);
  },
  fails(status: number, body = "boom") {
    script.push({ status, body });
  },
  remaining: () => script.length,
  /** What the next call of the model will be answered with, if anything is scripted. */
  next: () => script[0],
  /** Takes back what was scripted beyond the first so many: for a reply offered to a run that never came. */
  keep: (count: number) => void (script.length = Math.min(script.length, count)),
};

let callCounter = 0;
export const call = (name: string, args: Record<string, unknown>, id = `call_${++callCounter}`): Output => ({
  type: "function_call",
  id: `fc_${id}`,
  call_id: id,
  name,
  arguments: JSON.stringify(args),
  status: "completed",
});
export const say = (text: string): Output => ({ type: "message", role: "assistant", content: [{ type: "output_text", text }] });

let eventCounter = 0;
export function pendingWorkerCode(stub: ReturnType<typeof brain>["stub"], id: string): Promise<string> {
  return runInDurableObject(stub, (_instance, state) =>
    state.storage.sql.exec<{code: string}>("SELECT json_extract(pending,'$.code') AS code FROM tasks WHERE id=?", id).one().code);
}

export function message(text: string, overrides: Partial<InboundEvent> & { user?: string } = {}): InboundEvent {
  const { user = "alice", ...rest } = overrides;
  // A message that names a subject is one that can be edited where it was written. It comes from
  // the test connector that can be asked about it again, which is told what the message says.
  const said = rest.data as { subject?: string; revision?: number; holder?: string } | undefined;
  if (said?.subject && rest.source === undefined && (notes.get(said.subject)?.revision ?? -1) <= (said.revision ?? 0)) {
    notes.set(said.subject, { revision: said.revision ?? 0, holder: said.holder ?? "", deleted: false, edited: false });
  }
  return {
    source: said?.subject ? "notes" : "console",
    source_id: `e${++eventCounter}`,
    kind: "message",
    session_key: "dm",
    principal: { kind: "human", id: user, explicit: true },
    text,
    reply_to: { connector: "console", address: {} },
    ...rest,
  };
}

let scopeCounter = 0;
/** A fresh scope per test, so tests cannot see each other's state. */
export function brain(kind: "user" | "chat" | "repo" = "user") {
  const name = `t${++scopeCounter}:${kind}:${kind === "repo" ? "acme/demo" : "x"}`;
  return { name, stub: (env as any).BRAIN.getByName(name) as any };
}

/** Runs the Brain's wake-up now instead of waiting for the alarm. Returns false if none was due. */
export const wake = alarmRPC;

export const task = (id: string) => (env as any).TASKS.getByName(id) as any;

/** Anonymous GitHub reads used by sandbox startup: discovery and the repository's stable public identity. */
export function openGit() {
  const fallback = globalThis.fetch;
  const ids = new Map<string, number>();
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    if (method === "GET") {
      if (url.origin === "https://github.com" && /^\/[^/]+\/[^/]+\.git\/info\/refs$/.test(url.pathname) && url.searchParams.get("service") === "git-upload-pack") {
        return new Response(null, { status: 200 });
      }
      const repo = url.origin === "https://api.github.com" && /^\/repos\/([^/]+\/[^/]+)$/.exec(url.pathname)?.[1]?.toLowerCase();
      if (repo) {
        if (!ids.has(repo)) ids.set(repo, ids.size + 1);
        return Response.json({ id: ids.get(repo), full_name: repo, private: false });
      }
    }
    return fallback(input, init);
  });
}
