import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { expect, it, vi } from "vitest";
import type { ChatMessage } from "../src/web/history";
import { call, installFakeModel, model, modelCalls, wake } from "./helpers";
import { invite, member, reg, request } from "./web-session";

// Each test file gets its own Workers isolate. Alarms from other web fixtures cannot
// consume this turn's model response or contribute a call to its exact call count.
it.runIf(env.RUN_OUTCOMES === "record")("keeps original queued turn references usable after two web inputs coalesce", async () => {
  const tenant = "web-coalescing";
  const sub = crypto.randomUUID(), email = sub + "@gmail.com";
  const invitation = await invite(tenant, email);
  const cookie = await member(sub, email);
  expect((await request("web/invitations/accept", { invite: invitation }, cookie)).status).toBe(200);
  const root = "web/agents/" + tenant;
  const post = async (body: { id: string; text: string }) => {
    const response = await request(root + "/messages", body, cookie);
    expect(response.status).toBe(202);
    const { run } = await response.json() as { run: { scope: string; turn_id: string } };
    return run;
  };
  const person = (await reg().webViewer(cookie.split("=")[1]))!.person;
  const scope = tenant + ":user:" + person;
  const brain = env.BRAIN.getByName(scope);
  const marker = "Coalescing fixture " + crypto.randomUUID();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.now() + 60_000);
  const previousFetch = globalThis.fetch;
  installFakeModel();
  model.replies([call("send_message", { text: "Received both items." })]);
  const modelFetch = globalThis.fetch;
  let release!: () => void, started!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const entering = new Promise<void>(resolve => { started = resolve; });
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) !== env.OPENAI_BASE_URL + "/responses" || !String(init?.body).includes(marker)) return previousFetch(input, init);
    started();
    await held;
    return modelFetch(input, init);
  });
  let alarm: ReturnType<typeof wake> | undefined;
  try {
    // Native alarms are scheduled on the application clock, one minute ahead of real time.
    // The fixture wakes this object explicitly after both POST receipts have arrived.
    const inputs = ["First", "Second"].map(order => ({ id: crypto.randomUUID(), text: order + " " + marker }));
    const first = await post(inputs[0]);
    const second = await post(inputs[1]);
    expect(first.scope).toBe(scope);
    expect(second.scope).toBe(scope);
    expect(second.turn_id).not.toBe(first.turn_id);
    alarm = wake(brain);
    const query = "?" + new URLSearchParams({ scope });
    const path = root + "/runs/" + second.turn_id;
    await Promise.race([entering, alarm.then(() => { throw new Error("model request was not reached"); })]);
    const inFlight = await request(root + "/messages", undefined, cookie);
    const { messages: pending } = (await inFlight.json()) as { messages: ChatMessage[] };
    expect(pending.map(row => row.author)).toEqual(["person", "person"]);
    for (const message of pending) expect(message.run).toMatchObject({ ...first, outcome: "deciding" });
    const merged = await request(path + query, undefined, cookie);
    expect(merged.status).toBe(200);
    const row = (await merged.json()) as { revision: number };
    expect(row).toMatchObject({ turn_id: second.turn_id, outcome: "merged", merged_into: first.turn_id });
    const oldStop = await request(path + "/stop" + query, { expected_revision: row.revision }, cookie);
    expect(oldStop.status).toBe(200);
    expect(await oldStop.json()).toMatchObject({ outcome: "merged", merged_into: first.turn_id });
    const main = root + "/runs/" + first.turn_id;
    const current = await request(main + query, undefined, cookie);
    const live = (await current.json()) as { revision: number };
    expect(live).toMatchObject({ turn_id: first.turn_id, outcome: "deciding", can: { stop: true } });
    const stopped = await request(main + "/stop" + query, { expected_revision: live.revision }, cookie);
    expect(stopped.status).toBe(200);
    expect(await stopped.json()).toMatchObject({ turn_id: first.turn_id, outcome: "stopped" });
    release();
    await alarm;
    const history = await request(root + "/messages", undefined, cookie);
    const { messages } = (await history.json()) as { messages: ChatMessage[] };
    expect(messages.map(row => row.author)).toEqual(["person", "person"]);
    for (const message of messages) expect(message.run).toMatchObject({ ...first, outcome: "stopped" });
    expect(await post(inputs[1])).toEqual(first);

    expect(modelCalls).toHaveLength(1);
  } finally {
    release();
    try {
      await alarm;
    } finally {
      vi.stubGlobal("fetch", previousFetch);
      vi.useRealTimers();
      await runInDurableObject(env.BRAIN.getByName(scope), async (_, state) => {
        await state.storage.deleteAlarm();
        expect(await state.storage.getAlarm()).toBeNull();
      });
    }
  }
});
