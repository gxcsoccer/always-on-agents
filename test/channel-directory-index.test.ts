import { env, exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import { BrainStore } from "../src/brain/store";
import { BrainChannelDirectory } from "../src/brain/channel-directory";
import {
  ChannelDirectoryIndex,
  type DirectoryChange,
} from "../src/channel-directory-index";
import { directoryPilots } from "../src/channel-directory-config";
import { privateSessionKey } from "../src/events";
import { chatEvent } from "../src/connectors/feishu-ambient";
import type { FeishuApp } from "../src/registry";
import type { Env } from "../src/env";

const tenant = "directory-pilot",
  realm = JSON.stringify(["cli_test", "org"]);
const member = { issuer: "feishu", realm, subject: "ou_pilot" };
const site = { issuer: "web", realm: tenant, subject: "web-pilot" };
const reg = env.REGISTRY.getByName("global");
const group = tenant + ":chat:oc_group";
const direct = privateSessionKey("feishu", {
  app_id: "cli_test",
  tenant_key: "org",
});

it("admits only explicitly configured pilots with at most two seats", () => {
  for (const value of [
    "",
    "off",
    "read",
    "{}",
    JSON.stringify({ pilot: { mode: "read", viewers: [site, member, site] } }),
    JSON.stringify({ pilot: { mode: "read", viewers: [{}] } }),
  ])
    expect(directoryPilots({ CONSOLE_CHANNEL_DIRECTORY: value }).size).toBe(0);
  expect(
    directoryPilots({
      CONSOLE_CHANNEL_DIRECTORY: JSON.stringify({
        [tenant]: { mode: "read", viewers: [site, member] },
      }),
    }).size,
  ).toBe(1);
});

it("keeps both URL families byte-for-byte on the native path in shadow and off", async () => {
  for (const prefix of ["/v1/agents/", "/v1/web/agents/"])
    for (const name of ["bindings", "places"]) {
      const contract = async (agent: string, route: string) => {
        const response = await exports.default.fetch(
          "https://agent.test" + prefix + agent + "/" + route,
        );
        return [response.status, [...response.headers], await response.text()];
      };
      expect(await contract(tenant, name)).toEqual(
        await contract(tenant, "missing"),
      );
      expect(await contract("outside", name)).toEqual(
        await contract("outside", "missing"),
      );
    }
  expect(
    await env.BRAIN.getByName("outside:user:alice").directoryPrepare(),
  ).toBeNull();
});

it("uses native owner transactions, rejects delayed replay and acknowledges only the published timer revision", async () => {
  const owner = tenant + ":user:alice",
    stub = env.BRAIN.getByName(owner);
  const change = async (status: string) => {
    await runInDurableObject(stub, (_i, state) => {
      const db = state.storage.sql;
      if (status === "create") {
        state.storage.transactionSync(() => {
          db.exec(
            "INSERT INTO timers(id,due_at,session_key,note,created_at) VALUES('timer',100,?,'PRIVATE INPUT',0)",
            privateSessionKey("web", {}),
          );
          db.exec(
            "INSERT INTO timer_where(timer_id,target) VALUES('timer',?)",
            JSON.stringify({
              connector: "web",
              address: { session: privateSessionKey("web", {}) },
            }),
          );
        });
      } else if (status === "delete")
        db.exec("DELETE FROM timers WHERE id='timer'");
      else if (status === "reschedule")
        db.exec("UPDATE timers SET due_at=200 WHERE id='timer'");
      else db.exec("UPDATE timers SET status=? WHERE id='timer'", status);
    });
    const snapshot = await stub.directoryPrepare();
    return snapshot!.changes.find((c) => c.kind === "timer")!;
  };
  let previous = await change("create");
  expect(previous.origin).toEqual({
    channel: "web",
    entry: { ...site, subject: "alice" },
  });
  for (const status of [
    "reschedule",
    "paused",
    "active",
    "cancelled",
    "delete",
  ]) {
    const current = await change(status);
    expect(current.rev).toBeGreaterThan(previous.rev);
    await reg.publishDirectory(owner, [current], 10);
    await reg.publishDirectory(owner, [previous], 10);
    expect(await stub.directoryAck([previous])).toBe(false);
    previous = current;
  }
  expect(previous.origin).toBeNull();
  expect(await stub.directoryAck([previous])).toBe(true);
  await runInDurableObject(reg, (_i, state) => {
    expect(
      state.storage.sql
        .exec("SELECT place,rev FROM directory_bindings WHERE owner=?", owner)
        .one(),
    ).toEqual({ place: null, rev: previous.rev });
  });
});

it("reads only the primary private place and linked groups; signed leaves suppress replayed observations", async () => {
  const room = { channel: "feishu_group", realm } as const;
  const presence: DirectoryChange = {
    kind: "presence",
    rev: 1,
    id: "edge",
    origin: room,
    person: member,
    at: 1000,
  };
  const dm = tenant + ":user:" + member.subject;
  await reg.publishDirectory(group, [presence], 0);
  await reg.publishDirectory(
    dm,
    [{ ...presence, origin: { channel: "feishu_dm", entry: member } }],
    0,
  );
  await reg.publishDirectory(
    tenant + ":user:" + site.subject,
    [{ ...presence, person: site, origin: { channel: "web", entry: site } }],
    0,
  );
  const audiences = (admin = false) =>
    runInDurableObject(reg, (_i, state) =>
      new ChannelDirectoryIndex(state.storage)
        .audiences(tenant, site, member, admin, "", 32)
        .map((a) => a.channel)
        .sort(),
    );
  expect(await audiences()).toEqual(["feishu_group", "web"]);
  expect(await audiences(true)).toEqual(["feishu_group", "web"]);
  const body = {
    header: {
      app_id: "cli_test",
      tenant_key: "org",
      create_time: "2000",
      event_type: "im.chat.member.user.deleted_v1",
    },
    event: {
      chat_id: "oc_group",
      users: [{ user_id: { open_id: member.subject } }],
    },
  };
  await chatEvent(
    env as Env,
    { app_id: "cli_test", tenant } as FeishuApp,
    body,
  );
  await reg.publishDirectory(group, [presence], 0);
  expect(await audiences()).toEqual(["web"]);
  expect(await audiences(true)).toEqual(["feishu_group", "web"]);
});

it("registers only verified native destinations, rejects mismatched realms and backfills retained activity", async () => {
  await runInDurableObject(
    env.BRAIN.getByName(tenant + ":user:" + member.subject),
    (_i, state) => {
      const s = new BrainStore(state);
      const c = new BrainChannelDirectory(s);
      const target = {
        connector: "feishu",
        address: { app_id: "cli_test", chat_id: "oc_dm" },
      };
      const event = {
        source: "feishu",
        source_id: "native",
        kind: "message",
        session_key: direct,
        principal: {
          kind: "human",
          id: member.subject,
          explicit: true,
        } as const,
        data: {
          direct: true,
          origin: { app_id: "cli_test", tenant_key: "org" },
          written_at: 1000,
        },
        reply_to: target,
      };
      s.insertEvent(event);
      s.insertEvent({
        ...event,
        source_id: "other",
        principal: { ...event.principal, id: "different" },
      });
      s.insertEvent({
        ...event,
        source_id: "other-app",
        data: {
          ...event.data,
          origin: { app_id: "another", tenant_key: "org" },
        },
      });
      const changes = c.prepare();
      expect(
        changes
          .filter((row) => row.kind === "presence")
          .map((row) => row.person),
      ).toEqual([member]);
      expect(c.ack(changes)).toBe(true);
      expect(s.rows("SELECT * FROM directory_destinations")).toEqual([
        { app: "cli_test", chat: "oc_dm", realm },
      ]);
    },
  );
});

it("backfills no more than twelve owners in one registry alarm, then finishes the remaining owners", async () => {
  for (let i = 0; i < 15; i++)
    await reg.noteScope(tenant + ":user:backfill-" + i);
  expect((await reg.directoryProgress(tenant))?.remaining).toBe(15);
  await runInDurableObject(reg, (instance) => instance.alarm());
  expect((await reg.directoryProgress(tenant))?.remaining).toBe(3);
  await runInDurableObject(reg, (instance) => instance.alarm());
  expect(await reg.directoryProgress(tenant)).toMatchObject({
    remaining: 0,
    oldestUnscannedAt: null,
  });
});
it("keeps workflow edits and deletion in the owner outbox, including deletion during rollback", async () => {
  await runInDurableObject(env.BRAIN.getByName(group), (_i, state) => {
    const s = new BrainStore(state),
      directory = new BrainChannelDirectory(s);
    const spec = {
      setter: { tenant, entry: member, place: JSON.stringify([group, "chat"]) },
    };
    const save = (generation: number, status: string) =>
      s.sql.exec(
        "INSERT OR REPLACE INTO team_workflows VALUES(?,'definition','wf',?)",
        tenant,
        JSON.stringify({ active: { spec, generation, state: status } }),
      );
    save(1, "active");
    const first = directory.prepare();
    expect(first).toContainEqual(
      expect.objectContaining({
        kind: "workflow",
        id: "wf",
        origin: { channel: "feishu_group", realm },
      }),
    );
    directory.ack(first);
    save(2, "paused");
    const paused = directory.prepare();
    save(3, "active");
    expect(directory.ack(paused)).toBe(false);
    const resumed = directory.prepare();
    expect(resumed[0].rev).toBeGreaterThan(paused[0].rev);
    directory.ack(resumed);
    BrainChannelDirectory.disable(s);
    s.sql.exec("DELETE FROM team_workflows WHERE kind='definition'");
    expect(s.rows("SELECT * FROM directory_outbox")).toEqual([]);
    const reopened = new BrainChannelDirectory(s).prepare();
    expect(reopened).toContainEqual(
      expect.objectContaining({ kind: "workflow", id: "wf", origin: null }),
    );
  });
});

it("keeps GitHub placements separate and removes a source on unlink or installation transfer", async () => {
  await runInDurableObject(reg, (_i, state) => {
    const db = new ChannelDirectoryIndex(state.storage);
    const add = (chat: string, version: string, org: string) =>
      db.sql.exec(
        `INSERT INTO chat_repo_links
      (tenant,chat,repo,version,linked_at,repo_id,installation,app_id,tenant_key,repo_id_source)
      VALUES(?,?,'owner/name',?,0,1,'9','cli_test',?,'verified')`,
        tenant,
        chat,
        version,
        org,
      );
    db.sql.exec("INSERT INTO github_installations VALUES('9',?)", tenant);
    add("oc_one", "one", "org");
    add("oc_two", "two", "org");
    add("oc_foreign", "third", "other");
    expect(db.sources(tenant, "oc_one", realm)).toEqual([
      { version: "one", repo: "owner/name" },
    ]);
    expect(db.sources(tenant, "oc_two", realm)).toEqual([
      { version: "two", repo: "owner/name" },
    ]);
    expect(db.sources(tenant, "oc_foreign", realm)).toEqual([]);
    db.sql.exec("DELETE FROM chat_repo_links WHERE version='one'");
    expect(db.sources(tenant, "oc_one", realm)).toEqual([]);
    db.sql.exec(
      "UPDATE github_installations SET tenant='outside' WHERE installation_id='9'",
    );
    expect(db.sources(tenant, "oc_two", realm)).toEqual([]);
  });
});
