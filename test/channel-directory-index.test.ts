import { env, exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import { BrainAgent } from "../src/brain/agent";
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
  const background: Promise<unknown>[] = [];
  await chatEvent(
    env as Env,
    { app_id: "cli_test", tenant } as FeishuApp,
    body,
    (work) => background.push(work),
  );
  await Promise.all(background);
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
      const observeAt = (at: number) =>
        c.observe({
          id: at,
          kind: event.kind,
          source: event.source,
          session_key: direct,
          principal: JSON.stringify(event.principal),
          reply_to: JSON.stringify(target),
          data: JSON.stringify({ ...event.data, written_at: at }),
          received_at: at,
        });
      observeAt(250_000);
      expect(c.prepare()).toEqual([]);
      observeAt(301_000);
      expect(c.prepare().map((change) => change.at)).toEqual([301_000]);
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
it("republishes the waiting turn when its continuation card is delivered or closed",async()=>{
  await runInDurableObject(env.BRAIN.getByName(tenant+":user:card-index"),(_i,state)=>{
    const s = new BrainStore(state, "record");
    new BrainChannelDirectory(s,true);
    const turn = s.turns!.admit("request","req", {kind:"chat", entry:{issuer:"web",realm:tenant,subject:"viewer"}}, 1);
    s.sql.exec("INSERT INTO continuations(id,session_id,events,connector,tool,args,target,subject,condition,generation,interaction,until,status,created_at) VALUES('req','s','[]','web','tool','{}','{}','viewer','condition',1,'card',100,'waiting',1)");
    s.sql.exec("INSERT INTO outbox(idem,target,text,status,next_at,created_at,interaction) VALUES('notice','{}','','pending',0,1,'card')");
    for (const change of ["status='sent'", "closed='{}'"]) {
      s.sql.exec("DELETE FROM directory_outbox");
      s.sql.exec("UPDATE outbox SET "+change+" WHERE idem='notice'");
      expect(s.rows("SELECT id FROM directory_outbox WHERE kind='turn'")).toEqual([{id:turn}]);
    }
  });
});

it("replays old work on resuming work capture without re-enabling it on a directory-only restart",async()=>{
  await runInDurableObject(env.BRAIN.getByName(tenant+":user:replay-seat"),(_i,state)=>{
    const s=new BrainStore(state);
    new BrainChannelDirectory(s,true);
    s.sql.exec("INSERT INTO directory_published VALUES('task','removed-during-rollback')");
    BrainChannelDirectory.disable(s);
    const directoryOnly=new BrainChannelDirectory(s,false);
    expect(directoryOnly.prepare().some(c=>c.kind==="task" || c.kind==="turn")).toBe(false);
    expect(s.rows("SELECT name FROM sqlite_master WHERE type='trigger' AND name GLOB 'work_directory_*'")).toHaveLength(0);
    const resumed=new BrainChannelDirectory(s,true);
    expect(resumed.prepare()).toContainEqual(expect.objectContaining({kind:"task",id:"removed-during-rollback",origin:null,fields:null}));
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
it("continues native member handling when the shadow registry is blocked or rejects", async () => {
  let fail!: () => void;
  const native: string[][] = [],
    background: Promise<unknown>[] = [];
  const blocked = new Promise<void>((_resolve, reject) => {
    fail = () => reject(Error("registry unavailable"));
  });
  const e = {
    CONSOLE_CHANNEL_DIRECTORY: JSON.stringify({
      [tenant]: { mode: "shadow", viewers: [] },
    }),
    REGISTRY: {
      getByName: () => ({
        directoryMembership: () => blocked,
        chatAmbient: async () => ({ on: 1, tenant }),
      }),
    },
    BRAIN: {
      getByName: () => ({
        heardMembers: async ({ joined }: { joined: string[] }) => {
          native.push(joined);
        },
      }),
    },
  } as unknown as Env;
  const app = { tenant, app_id: "cli_test" } as FeishuApp;
  const body = {
    header: {
      event_type: "im.chat.member.user.added_v1",
      app_id: app.app_id,
      tenant_key: "org",
      create_time: "2000",
    },
    event: {
      chat_id: "oc_ambient",
      users: [{ user_id: { open_id: "ou_new" } }],
    },
  };
  expect(await chatEvent(e, app, body, (p) => background.push(p))).toEqual({
    ok: true,
  });
  expect(native).toEqual([["ou_new"]]);
  expect(background).toHaveLength(1);
  fail();
  await expect(Promise.all(background)).resolves.toEqual([undefined]);
});

it("keeps a native timer's earlier wake and retries an unavailable directory independently", async () => {
  await runInDurableObject(
    env.BRAIN.getByName(tenant + ":user:retry"),
    async (_i, state) => {
      const e = {
        ...env,
        REGISTRY: {
          getByName: () => ({
            noteScope: async () => {},
            publishDirectory: async () => {
              throw Error("fixture outage");
            },
          }),
        },
      } as unknown as Env;
      const instance = new BrainAgent(state, e),
        s = new BrainStore(state);
      const due = Date.now() + 15_000;
      s.sql.exec(
        "INSERT INTO timers(id,due_at,session_key,note,created_at) VALUES('pending',?,'dm','fixture',1)",
        due,
      );
      await instance.alarm();
      expect(Number(s.meta("directory_retry_at"))).toBeGreaterThan(due);
      expect(s.meta("wake_failures")).toBeUndefined();
      expect((await state.storage.getAlarm())!).toBeLessThanOrEqual(due);
      expect(
        s.rows("SELECT 1 FROM directory_outbox WHERE id='pending'"),
      ).toHaveLength(1);
    },
  );
});

it("publishes the self-serve placement on settlement and retires a link-only group at unlink", async () => {
  const chat = "oc_invite",
    repo = "owner/directory",
    owner = tenant + ":chat:" + chat;
  await reg.createTenant(tenant, "pilot");
  await reg.setFeishuApp(tenant, {
    app_id: "cli_test",
    app_secret: "fixture",
    transport: "long_connection",
  });
  await reg.linkGithubInstallation("42", tenant);
  const origin = {
    app_id: "cli_test",
    tenant_key: "org",
    chat_name: "Fixture",
    repo_id: 77,
  };
  const id = "k".repeat(42),
    seen = { repo_id: 77, installation: "42", login: "operator" };
  expect(
    await reg.inviteChatLink(id, "link", tenant, chat, repo, origin),
  ).toMatchObject({ made: true });
  expect((await reg.settleChatLinkPressed(id, seen))?.outcome).toBe("linked");
  const current = () =>
    runInDurableObject(reg, (_i, s) => {
      const index = new ChannelDirectoryIndex(s.storage);
      const row = index
        .audiences(tenant, site, null, true, "", 100)
        .find((a) => a.owner === owner);
      return {
        eligible: !!row,
        ...s.storage.sql
          .exec(
            "SELECT revision,active FROM directory_places WHERE owner=?",
            owner,
          )
          .one(),
      };
    });
  const first = await current();
  expect(first.eligible).toBe(true);
  const remove = "v".repeat(42);
  await reg.inviteChatLink(remove, "unlink", tenant, chat, repo, origin);
  expect((await reg.settleChatLinkPressed(remove, seen))?.outcome).toBe(
    "unlinked",
  );
  const gone = await current();
  expect(gone.eligible).toBe(false);
  expect(gone.revision).toBeGreaterThan(first.revision);
  await reg.linkChatRepo(tenant, chat, repo, {
    ...seen,
    app_id: "cli_test",
    tenant_key: "org",
  });
  const relinked = await current();
  expect(relinked.eligible).toBe(true);
  await reg.linkGithubInstallation("42", tenant);
  expect((await current()).revision).toEqual(relinked.revision);
  await reg.createTenant("directory-transfer", "other");
  await reg.linkGithubInstallation("42", "directory-transfer");
  expect((await current()).eligible).toBe(false);
  expect((await current()).revision).toBeGreaterThan(relinked.revision);
  await reg.linkGithubInstallation("42", tenant);
  // A verified conversation remains a place when only the repository is removed.
  await reg.publishDirectory(
    owner,
    [
      {
        kind: "presence",
        rev: 1,
        id: "p",
        origin: { channel: "feishu_group", realm },
        person: member,
        at: Date.now(),
      },
    ],
    0,
  );
  await reg.unlinkChatRepo(tenant, chat, repo);
  expect((await current()).eligible).toBe(true);
});
