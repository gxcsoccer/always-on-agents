import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { feishuConnector } from "../src/connectors/feishu";
import { CONTROL, DATA, type Frame, decodeFrame, encodeFrame, headerOf } from "../src/connectors/feishu-frame";

const registry = () => (env as any).REGISTRY.getByName("global");
let counter = 0;

type Endpoint = { discovery?: unknown; address?: string };
const endpoints = new Map<string, { options: Endpoint; state: { discoveries: number; secrets: string[] } }>();

beforeEach(() => {
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.href === "https://open.feishu.cn/callback/ws/endpoint") {
      const { AppID, AppSecret } = JSON.parse(String(init?.body));
      const endpoint = endpoints.get(AppID);
      // A watchdog left by an earlier case can reconnect while this case is running.
      if (!endpoint) return Response.json({ code: 1000040345 });
      const { options, state } = endpoint;
      state.discoveries++;
      state.secrets.push(AppSecret);
      const address = options.address ?? `wss://msg-frontier.feishu.cn/ws/v2?device_id=${encodeURIComponent(AppID)}&service_id=7`;
      return Response.json(options.discovery ?? { code: 0, data: { URL: address, ClientConfig: { PingInterval: 120 } } });
    }
    const device = url.searchParams.get("device_id");
    if (url.origin === "https://msg-frontier.feishu.cn" && device && endpoints.has(device)) {
      return (env as any).FAKE_FEISHU.getByName(device).fetch(new Request(url, { headers: { Upgrade: "websocket" } }));
    }
    throw new Error(`unexpected fetch to ${url}`);
  });
});

function fakeFeishu(appId: string, options: Endpoint) {
  const state = { discoveries: 0, secrets: [] as string[] };
  endpoints.set(appId, { state, options });
  const peer = (env as any).FAKE_FEISHU.getByName(appId);
  const received = async (): Promise<Frame[]> => ((await peer.received()) as number[][]).map((bytes) => decodeFrame(Uint8Array.from(bytes)));
  const waitFor = async (count: number): Promise<Frame[]> => {
    for (let i = 0; i < 150; i++) {
      const frames = await received();
      if (frames.length >= count) return frames;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`timed out waiting for ${count} frames`);
  };
  const send = (bytes: Uint8Array) => peer.send([...bytes]) as Promise<void>;
  const data = (type: string, body: unknown) =>
    encodeFrame({ seqId: 5n, logId: 6n, service: 7, method: DATA, headers: [{ key: "type", value: type }, { key: "message_id", value: `m-${++counter}` }, { key: "sum", value: "1" }, { key: "seq", value: "0" }], payload: new TextEncoder().encode(JSON.stringify(body)) });
  return { state, peer, waitFor, send, data };
}

async function linkedApp(transport: "long_connection" | "webhook" = "long_connection", options: Endpoint = {}) {
  const tenant = `link${++counter}`;
  await registry().createTenant(tenant, tenant);
  const appId = `cli_${tenant}`;
  await registry().setFeishuApp(tenant, { app_id: appId, app_secret: "the-secret", encrypt_key: "k", bot_open_id: "ou_bot", transport });
  const link = (env as any).FEISHU_LINKS.getByName(appId) as any;
  return { tenant, appId, link, feishu: fakeFeishu(appId, options) };
}

const message = (appId: string, id: string, text: string) => ({
  schema: "2.0",
  header: { event_id: `ev-${id}`, event_type: "im.message.receive_v1", app_id: appId, tenant_key: "org" },
  event: { sender: { sender_type: "user", tenant_key: "org", sender_id: { open_id: "ou_frank" } }, message: { message_id: id, chat_id: "oc_dm", chat_type: "p2p", message_type: "text", content: JSON.stringify({ text }) } },
});

const cardPress = (appId: string, eventId: string) => ({
  schema: "2.0",
  header: { event_id: eventId, event_type: "card.action.trigger", app_id: appId, tenant_key: "org" },
  event: { operator: { open_id: "ou_frank", tenant_key: "org" }, action: { value: { aoa: "answer", decision: "deny", code: "K7PW", q: "ask:11111111-2222-3333-4444-555555555555:1", to: "user" } }, context: { open_chat_id: "oc_dm" } },
});

afterEach(() => {
  endpoints.clear();
  vi.unstubAllGlobals();
});

describe("the Feishu long connection", () => {
  it("keeps frames on their own socket when another app's watchdog connects", async () => {
    const previous = await linkedApp();
    const current = await linkedApp();
    for (const app of [current, previous]) {
      await app.link.ensure(app.appId, true);
      await runDurableObjectAlarm(app.link);
      await app.feishu.waitFor(1);
    }
    for (const app of [current, previous]) {
      expect((await app.feishu.waitFor(1)).map(frame => headerOf(frame, "type"))).toEqual(["ping"]);
      expect(app.feishu.state.discoveries).toBe(1);
    }
  });

  it("connects with the app's secret, pings, takes an event in and acknowledges it", async () => {
    const { tenant, appId, link, feishu } = await linkedApp();
    await link.ensure(appId, true);
    await runDurableObjectAlarm(link);
    const [ping] = await feishu.waitFor(1);
    expect(feishu.state.secrets).toEqual(["the-secret"]);
    // The first thing sent is the ping, addressed to the service Feishu named.
    expect(ping).toMatchObject({ method: CONTROL, service: 7 });
    expect(headerOf(ping, "type")).toBe("ping");
    expect(await link.status()).toMatchObject({ connected: true, connects: 1 });
    // Which version it runs is shown where the platform says, and as unknown where it does not.
    expect(await link.status()).toHaveProperty("version");

    // An event arrives as a binary frame; it reaches the person's own conversation and is acknowledged.
    await feishu.send(feishu.data("event", message(appId, "om_1", "hello over the link")));
    const ack = (await feishu.waitFor(2))[1];
    expect(ack).toMatchObject({ method: DATA, seqId: 5n, logId: 6n });
    expect(headerOf(ack, "biz_rt")).toBeDefined();
    expect(JSON.parse(new TextDecoder().decode(ack.payload))).toEqual({ code: 200 });
    const scope = await (env as any).BRAIN.getByName(`${tenant}:user:ou_frank`).inspect();
    expect(scope.recent_events[0]).toMatchObject({ kind: "message", text: "hello over the link" });
    expect(await link.status()).toMatchObject({ events: 1 });
  });

  it.each(["previous", "new"])("recycles once for a newer Worker and reconnects on the %s code", async version => {
    const { appId, link, feishu } = await linkedApp();
    const current = { id: "v2", timestamp: "2026-01-02T00:00:00Z" };
    const newer = { id: "v3", timestamp: "2026-01-03T00:00:00Z" };
    const previous = (env as any).VERSION;
    Object.assign(env, { VERSION: current });
    const alarmAt = () => runInDurableObject(link, (_instance, state) => state.storage.getAlarm());
    try {
      await link.ensure(appId, true);
      await runDurableObjectAlarm(link);
      await feishu.waitFor(1);
      const watch = await alarmAt();
      for (const hint of [current, { ...current, id: "same-time" }, { id: "v1", timestamp: "2026-01-01" }, { id: "unknown" }]) {
        await link.status(hint);
        expect(await alarmAt()).toBe(watch);
      }
      const caller = { ...env, VERSION: newer } as any;
      if (version === "new") {
        await feishuConnector.admin!({ method: "GET", path: ["feishu-links", appId], url: new URL("https://agent.test"), body: async () => ({}) }, caller);
      } else {
        // Limit this cron tick to this case's app; the link, alarm and socket are real.
        caller.REGISTRY = { getByName: () => ({ feishuLongConnectionApps: async () => [appId] }) };
        await feishuConnector.scheduled!(caller);
      }
      expect(await alarmAt()).toBeLessThan(watch!);
      await expect(runDurableObjectAlarm(link)).rejects.toThrow("Feishu link code update");
      await expect.poll(() => feishu.peer.closeCodes()).toEqual([1000]);
      if (version === "new") Object.assign(env, { VERSION: newer });
      // Rebind after abort: Cloudflare poisons stubs that have seen a disconnected RPC.
      const replacement = (env as any).FEISHU_LINKS.getByName(appId);
      const next = await runInDurableObject(replacement, (_i, state) => state.storage.getAlarm());
      expect(next).not.toBeNull();
      expect(next).toBeLessThanOrEqual(Date.now() + 500);
      expect(await replacement.status()).toMatchObject({ connected: false, connects: 1 });
      await runDurableObjectAlarm(replacement);
      await feishu.waitFor(2);
      expect(await replacement.status(newer)).toMatchObject({ connected: true, connects: 2, version: version === "new" ? newer.id : current.id });
      await replacement.status(current);
      await runDurableObjectAlarm(replacement);
      expect(feishu.state.discoveries).toBe(2);
    } finally {
      if (previous === undefined) delete (env as any).VERSION;
      else Object.assign(env, { VERSION: previous });
    }
  });

  it("does nothing on its watch while the deployment has the connector turned off, and connects again once it is on", async () => {
    const { appId, link, feishu } = await linkedApp();
    await link.ensure(appId, true);
    (env as any).CONNECTORS_OFF = "feishu";
    try {
      await runDurableObjectAlarm(link);
      expect(feishu.state.discoveries).toBe(0);
      expect(await link.status()).toMatchObject({ connected: false });
      // Still watching, so that turning it on again needs nothing more.
      expect(await runInDurableObject(link, (_i: unknown, state: DurableObjectState) => state.storage.getAlarm())).not.toBeNull();
    } finally {
      delete (env as any).CONNECTORS_OFF;
    }
    await runDurableObjectAlarm(link);
    await feishu.waitFor(1);
    expect(feishu.state.discoveries).toBe(1);
    expect(await link.status()).toMatchObject({ connected: true });
  });

  it("lets a group message that is for nobody here go before it is handled, and acknowledges it (#165)", async () => {
    const { tenant, appId, link, feishu } = await linkedApp();
    await link.ensure(appId, true);
    await runDurableObjectAlarm(link);
    await feishu.waitFor(1);
    const chatter = { ...message(appId, "om_chatter", "lunch?"), event: { ...message(appId, "om_chatter", "lunch?").event, message: { ...message(appId, "om_chatter", "lunch?").event.message, chat_id: "oc_unlistened", chat_type: "group" } } };
    await feishu.send(feishu.data("event", chatter));
    const ack = (await feishu.waitFor(2))[1];
    expect(JSON.parse(new TextDecoder().decode(ack.payload))).toEqual({ code: 200 });
    // Not handled at all: not counted as an event, and nothing reached the chat's Brain.
    expect(await link.status()).toMatchObject({ events: 0, ignored: 1 });
    expect((await (env as any).BRAIN.getByName(`${tenant}:chat:oc_unlistened`).inspect()).recent_events).toEqual([]);
  });

  it("hears a chat turned on at once once told to forget what it knew, though it let that chat's messages go just before (#172 review 1)", async () => {
    const { tenant, appId, link, feishu } = await linkedApp();
    await link.ensure(appId, true);
    await runDurableObjectAlarm(link);
    await feishu.waitFor(1);
    const said = (id: string) => ({ ...message(appId, id, "chatter"), event: { ...message(appId, id, "chatter").event, message: { ...message(appId, id, "chatter").event.message, chat_id: "oc_turned_on", chat_type: "group" } } });
    await feishu.send(feishu.data("event", said("om_before")));
    await feishu.waitFor(2);
    expect(await link.status()).toMatchObject({ ignored: 1, events: 0 });
    // Turned on meanwhile (as the connector does it, in the registry), and the link told to forget.
    await registry().setFeishuAmbient(appId, true);
    const on = await registry().enableChatAmbient(appId, "oc_turned_on", "(operator)");
    await registry().markAmbientAnnounced(appId, "oc_turned_on", on.gen);
    await registry().markAmbientReady(appId, "oc_turned_on", on.gen);
    await link.forgetAmbient();
    await feishu.send(feishu.data("event", said("om_after")));
    await feishu.waitFor(3);
    expect(await link.status()).toMatchObject({ ignored: 1, events: 1 });
    void tenant;
  });

  it("answers a card press with what Feishu should show, and only after the press is filed", async () => {
    const { tenant, appId, link, feishu } = await linkedApp();
    await link.ensure(appId, true);
    await runDurableObjectAlarm(link);
    await feishu.waitFor(1);
    const press = cardPress(appId, "press-1");
    // Sent as type "card" here; Feishu's newer callbacks come as "event". Both are taken.
    await feishu.send(feishu.data("card", press));
    const answer = JSON.parse(new TextDecoder().decode((await feishu.waitFor(2))[1].payload));
    expect(answer.code).toBe(200);
    const shown = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(answer.data), (c) => c.charCodeAt(0))));
    expect(shown.toast).toMatchObject({ type: "info" });
    expect(shown.toast.content).toContain("已收到你的选择：拒绝");
    const scope = await (env as any).BRAIN.getByName(`${tenant}:user:ou_frank`).inspect();
    expect(scope.recent_events[0]).toMatchObject({ kind: "message", text: "deny K7PW" });
  });

  it("returns failure for an unfiled card press and accepts a retry", async () => {
    const { tenant, appId, link, feishu } = await linkedApp();
    await link.ensure(appId, true);
    await runDurableObjectAlarm(link);
    await feishu.waitFor(1);
    const brain = (env as any).BRAIN.getByName(tenant + ":user:ou_frank");
    await brain.inspect();
    const sql = (query: string) => runInDurableObject(brain, (_i, state) => { state.storage.sql.exec(query); });
    const frame = feishu.data("card", cardPress(appId, "failed-press"));
    await sql("CREATE TRIGGER refuse_press BEFORE INSERT ON inbox BEGIN SELECT RAISE(ABORT, 'filing unavailable'); END");
    try {
      await feishu.send(frame);
      const retry = (await feishu.waitFor(2))[1];
      expect(JSON.parse(new TextDecoder().decode(retry.payload))).toEqual({ code: 500 });
      expect((await brain.inspect()).recent_events).toHaveLength(0);
    } finally { await sql("DROP TRIGGER refuse_press"); }
    await feishu.send(frame);
    const ack = (await feishu.waitFor(3))[2];
    expect(JSON.parse(new TextDecoder().decode(ack.payload)).code).toBe(200);
    expect((await brain.inspect()).recent_events).toHaveLength(1);
  });

  it.each(["settles", "still pending"])("gives a pending toast and drains card filing before a recycle: %s", async outcome => {
    const { tenant, appId, link, feishu } = await linkedApp();
    const previous = (env as any).VERSION;
    const newer = { id: "new", timestamp: "2026-02-02" };
    Object.assign(env, { VERSION: { id: "old", timestamp: "2026-02-01" } });
    const brain = (env as any).BRAIN.getByName(tenant + ":user:ou_frank");
    const release = Promise.withResolvers<void>();
    let held: Promise<unknown> | undefined;
    const frame = feishu.data("card", cardPress(appId, "restart-press"));
    try {
      await link.ensure(appId, true);
      await runDurableObjectAlarm(link);
      await feishu.waitFor(1);
      let entered = false;
      held = runInDurableObject(brain, (_i, state) => state.blockConcurrencyWhile(() => {
        entered = true;
        return release.promise;
      }));
      await expect.poll(() => entered).toBe(true);
      await feishu.send(frame);
      await expect.poll(async () => (await link.status()).in_flight).toBe(1);
      await link.status(newer);
      await runDurableObjectAlarm(link);
      // Filing is blocked beyond the two-second response budget. The client gets a pending toast.
      await expect.poll(async () => (await feishu.peer.received()).length, { timeout: 3_000 }).toBe(2);
      const ack = JSON.parse(new TextDecoder().decode((await feishu.waitFor(2))[1].payload));
      expect(ack.code).toBe(200);
      expect(JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(ack.data), c => c.charCodeAt(0)))).toast).toMatchObject({
        type: "warning", content: expect.stringContaining("如果对话里一直没有回应，请再点一次"),
      });
      await runDurableObjectAlarm(link);
      expect(await link.status()).toMatchObject({ connected: true, in_flight: 1 });
      if (outcome === "still pending") {
        const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 11_000);
        try { await runDurableObjectAlarm(link); } finally { clock.mockRestore(); }
        expect(await link.status(newer)).toMatchObject({ connected: true, in_flight: 1 });
      }
      release.resolve();
      await held;
      await expect.poll(async () => (await link.status()).in_flight).toBe(0);
      if (outcome === "settles") {
        await expect(runDurableObjectAlarm(link)).rejects.toThrow("Feishu link code update");
        await runDurableObjectAlarm((env as any).FEISHU_LINKS.getByName(appId));
        await feishu.waitFor(3);
      } else {
        await runDurableObjectAlarm(link);
        expect(await feishu.peer.closeCodes()).toEqual([]);
      }
      // Replaying the same event ID leaves just one approval event in the inbox.
      await feishu.send(frame);
      const frames = await feishu.waitFor(outcome === "settles" ? 4 : 3);
      expect(JSON.parse(new TextDecoder().decode(frames.at(-1)!.payload)).code).toBe(200);
      expect((await brain.inspect()).recent_events.filter((e: { text: string }) => e.text === "deny K7PW")).toHaveLength(1);
    } finally {
      release.resolve();
      await held;
      if (previous === undefined) delete (env as any).VERSION;
      else Object.assign(env, { VERSION: previous });
    }
  });

  it("waits for both pieces of an ordinary message before recycling", async () => {
    const { tenant, appId, link, feishu } = await linkedApp();
    const previous = (env as any).VERSION;
    Object.assign(env, { VERSION: { id: "old", timestamp: "2026-02-01" } });
    try {
      await link.ensure(appId, true);
      await runDurableObjectAlarm(link);
      await feishu.waitFor(1);
      const frame = decodeFrame(feishu.data("event", message(appId, "om_split", "across a deployment")));
      const half = Math.floor(frame.payload.length / 2);
      const sendPiece = (seq: number, payload: Uint8Array) => feishu.send(encodeFrame({
        ...frame, payload, headers: frame.headers.map(h => h.key === "sum" ? { ...h, value: "2" } : h.key === "seq" ? { ...h, value: String(seq) } : h),
      }));
      await sendPiece(0, frame.payload.subarray(0, half));
      await expect.poll(async () => (await link.status()).last_frame_at).toBeTypeOf("number");
      await link.status({ id: "new", timestamp: "2026-02-02" });
      await runDurableObjectAlarm(link);
      expect(await link.status()).toMatchObject({ connected: true, in_flight: 0 });
      expect(await feishu.peer.received()).toHaveLength(1);
      await sendPiece(1, frame.payload.subarray(half));
      const ack = (await feishu.waitFor(2))[1];
      expect(JSON.parse(new TextDecoder().decode(ack.payload))).toEqual({ code: 200 });
      const brain = (env as any).BRAIN.getByName(tenant + ":user:ou_frank");
      expect((await brain.inspect()).recent_events).toMatchObject([{ text: "across a deployment" }]);
      await expect(runDurableObjectAlarm(link)).rejects.toThrow("Feishu link code update");
      await expect.poll(() => feishu.peer.closeCodes()).toEqual([1000]);
    } finally {
      if (previous === undefined) delete (env as any).VERSION;
      else Object.assign(env, { VERSION: previous });
    }
  });

  it("puts a message that came in pieces back together, and tells Feishu to redeliver what it cannot handle", async () => {
    const { tenant, appId, link, feishu } = await linkedApp();
    await link.ensure(appId, true);
    await runDurableObjectAlarm(link);
    await feishu.waitFor(1);
    const whole = new TextEncoder().encode(JSON.stringify(message(appId, "om_2", "in two parts")));
    const half = Math.floor(whole.length / 2);
    const piece = (seq: number, bytes: Uint8Array) => encodeFrame({ seqId: 1n, logId: 1n, service: 7, method: DATA, headers: [{ key: "type", value: "event" }, { key: "message_id", value: "split-1" }, { key: "sum", value: "2" }, { key: "seq", value: String(seq) }], payload: bytes });
    await feishu.send(piece(1, whole.subarray(half)));
    await feishu.send(piece(0, whole.subarray(0, half)));
    expect(JSON.parse(new TextDecoder().decode((await feishu.waitFor(2))[1].payload))).toEqual({ code: 200 });
    expect((await (env as any).BRAIN.getByName(`${tenant}:user:ou_frank`).inspect()).recent_events[0]).toMatchObject({ text: "in two parts" });

    // A message for some other app, or one that is not JSON, is refused so that it comes again
    // (or is seen to fail), and nothing of it is kept in the status.
    await feishu.send(feishu.data("event", message("cli_someone_else", "om_3", "not ours")));
    expect(JSON.parse(new TextDecoder().decode((await feishu.waitFor(3))[2].payload))).toEqual({ code: 500 });
    const status = await link.status();
    expect(status.trouble).toBe("handling_failed");
    expect(JSON.stringify(status)).not.toContain("not ours");
    expect(JSON.stringify(status)).not.toContain("the-secret");
  });

  it("answers a message it will not hold with a failure, so that Feishu sends it again, and shows nothing an earlier version stored", async () => {
    const { appId, link, feishu } = await linkedApp();
    // Something a previous version left in storage.
    await runInDurableObject(link, (_instance: unknown, state: DurableObjectState) => {
      state.storage.kv.put("stats", { connects: 3, last_error: "Error: parse failed near {\"secret\":\"the-secret\"}" });
    });
    await link.ensure(appId, true);
    await runDurableObjectAlarm(link);
    await feishu.waitFor(1);
    const status = await link.status();
    expect(status.connects).toBe(4);
    expect(JSON.stringify(status)).not.toContain("the-secret");
    expect(status).not.toHaveProperty("last_error");

    // Claims more pieces than are ever accepted: refused outright, with an answer.
    await feishu.send(encodeFrame({ seqId: 9n, logId: 9n, service: 7, method: DATA, headers: [{ key: "type", value: "event" }, { key: "message_id", value: "huge" }, { key: "sum", value: "500" }, { key: "seq", value: "0" }], payload: new Uint8Array(10) }));
    const refused = (await feishu.waitFor(2))[1];
    expect(JSON.parse(new TextDecoder().decode(refused.payload))).toEqual({ code: 500 });
    expect((await link.status()).trouble).toBe("too_busy");
    // The first piece of an ordinary two-part message gets no answer yet: it is only incomplete.
    await feishu.send(encodeFrame({ seqId: 9n, logId: 9n, service: 7, method: DATA, headers: [{ key: "type", value: "event" }, { key: "message_id", value: "pending" }, { key: "sum", value: "2" }, { key: "seq", value: "0" }], payload: new Uint8Array(10) }));
    // This frame has a valid event body but an invalid piece count. Its refusal marks delivery
    // of the preceding piece on the same socket, so we can check the exact sequence of replies.
    await feishu.send(encodeFrame({ seqId: 10n, logId: 9n, service: 7, method: DATA, headers: [{ key: "type", value: "event" }, { key: "message_id", value: "odd" }, { key: "sum", value: "0" }, { key: "seq", value: "3" }], payload: new TextEncoder().encode(JSON.stringify(message(appId, "om_odd", "valid body"))) }));
    const frames = await feishu.waitFor(3);
    expect(frames.map(f => [f.method, f.seqId])).toEqual([[CONTROL, 0n], [DATA, 9n], [DATA, 10n]]);
    expect(JSON.parse(new TextDecoder().decode(frames[2].payload))).toEqual({ code: 500 });
  });

  it("only follows an encrypted address on a Feishu host, and backs off when refused", async () => {
    for (const address of ["wss://evil.example/ws?service_id=1", "ws://msg-frontier.feishu.cn/ws?service_id=1", "wss://feishu.cn.evil.example/ws"]) {
      const { appId, link, feishu } = await linkedApp("long_connection", { address });
      await link.ensure(appId, true);
      await runDurableObjectAlarm(link);
      const status = await link.status();
      expect(status).toMatchObject({ connected: false, trouble: "address_not_feishu" });
      expect(await feishu.peer.connected()).toBe(false);
    }
    // Rejected credentials: not asked again every few seconds.
    const { appId, link, feishu } = await linkedApp("long_connection", { discovery: { code: 1000040345, msg: "secret=the-secret is wrong" } });
    await link.ensure(appId, true);
    await runDurableObjectAlarm(link);
    await runDurableObjectAlarm(link);
    await runDurableObjectAlarm(link);
    expect(feishu.state.discoveries).toBe(1);
    const status = await link.status();
    expect(status).toMatchObject({ connected: false, trouble: "credentials_rejected", trouble_code: 1000040345 });
    expect(status.retry_at - Date.now()).toBeGreaterThan(10 * 60_000);
    expect(JSON.stringify(status)).not.toContain("the-secret");
  });

  it("serves an app through one way in only", async () => {
    // Set to the long connection: the webhook address refuses it.
    const linked = await linkedApp("long_connection");
    const refused = await (env as any).REGISTRY.getByName("global").feishuApp(linked.appId);
    expect(refused.transport).toBe("long_connection");
    const { default: worker } = await import("./entry");
    const viaWebhook = await (worker as any).fetch(new Request(`https://agent.test/v1/feishu/events/${linked.appId}`, { method: "POST", body: JSON.stringify({ encrypt: "AAAA" }) }), env);
    expect(viaWebhook.status).toBe(401);
    // Set to the webhook: the object does not connect, and stops watching.
    const hooked = await linkedApp("webhook");
    await hooked.link.ensure(hooked.appId, true);
    await runDurableObjectAlarm(hooked.link);
    expect(await hooked.link.status()).toMatchObject({ connected: false, app_id: null });
    expect(linked.feishu.state.discoveries).toBe(0);
    expect(hooked.feishu.state.discoveries).toBe(0);
  });
});
