import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";

import { githubConnector } from "../src/connectors/github";
import type { InboundEvent } from "../src/events";
import { basisHolds, basisOf, collectBases, freeze, referThen, requireHeld } from "../src/brain/basis";
import { anchorsInUse } from "../src/brain/delegation";
import { BrainStore, type InboxRow } from "../src/brain/store";

/**
 * A request's one acting basis (RFC #257 §24.4), on a real Brain's storage: read afresh after every wait, and let go
 * of by the same rule that says what follows work is still to be done.
 */
let scopes = 0;
function on<T>(use: (store: BrainStore) => Promise<T> | T): Promise<T> {
  return runInDurableObject(env.BRAIN.getByName(`acme:user:basis-${++scopes}`), (_instance: unknown, state: DurableObjectState) => use(new BrainStore(state)));
}

const SUBJECT = "feishu:message:om_1";
function said(store: BrainStore): InboxRow {
  store.sql.exec("INSERT OR REPLACE INTO revisions (subject, revision, deleted, holder) VALUES (?, 1, 0, 'ou_asker')", SUBJECT);
  return { data: JSON.stringify({ subject: SUBJECT, revision: 1, holder: "ou_asker" }) } as unknown as InboxRow;
}

describe("a request's one acting basis", () => {
  it.each(["console", "github:comment", "github:inline"] as const)("allows an unchanged held request from %s and stops a replaced or edited original", async (origin) => {
    const consoleMessage = origin === "console";
    const stub = env.BRAIN.getByName(consoleMessage ? "acme:user:held-console" : `acme:repo:acme/held-${origin.split(":")[1]}`);
    const subject = consoleMessage ? "console:message:held" : `${origin}:7`;
    const event: InboundEvent = {
      source: consoleMessage ? "console" : "github", source_id: "held", kind: "message", session_key: "chat",
      principal: { kind: "human", id: "ann", explicit: true }, text: "original request",
      ...(consoleMessage ? {} : { data: { subject, revision: 100, holder: "body" } }),
    };
    const mutate = (fn: (store: BrainStore) => void) => runInDurableObject(stub, (_brain, state) => fn(new BrainStore(state)));
    await mutate(store => {
      store.insertEvent(event);
      const [row] = store.rows<InboxRow>("SELECT * FROM inbox WHERE source_id = 'held'");
      freeze(store, "held-call", [row]);
      requireHeld(store, "held-call");
      // The registry has acknowledged the hold. Exercise the final platform check.
      store.setMeta("holders_sync", "{}");
      store.setMeta(`held:${subject}`, "1");
      if (consoleMessage) expect(store.insertEvent({ ...event, text: "attempted replacement" })).toBe(false);
    });
    const observed = { revision: 100, holder: "body", edited: false, deleted: false };
    const reading = consoleMessage ? undefined : vi.spyOn(githubConnector.channel!, "standing").mockImplementation(async (_env, _scope, name) => {
      expect(name).toBe(subject);
      return observed;
    });
    try {
      expect(await stub.aboutToSend("held-call")).toBe("go");
      if (consoleMessage) {
        await mutate(store => {
          store.sql.exec("DELETE FROM inbox WHERE source_id = 'held'");
          store.insertEvent({ ...event, text: "reused id" });
        });
      } else {
        observed.revision++;
        observed.edited = true;
      }
      expect(await stub.aboutToSend("held-call")).toBe("withdrawn");
    } finally {
      reading?.mockRestore();
    }
  });

  it("is read afresh after the registry has answered: an edit that came meanwhile is seen", async () => {
    await on(async (store) => {
      freeze(store, "c1", [said(store)]);
      expect(basisOf(store, "c1").marks).toHaveLength(1);
      const holds = await basisHolds(store, "c1", async () => {}, async () => {
        // (While the registry is asked, the message is edited here.)
        store.sql.exec("UPDATE revisions SET revision = 2 WHERE subject = ?", SUBJECT);
        return [];
      });
      expect(holds).toBe("no");
    });
  });

  it("is read afresh after settling a hold: an edit that came meanwhile is seen", async () => {
    await on(async (store) => {
      freeze(store, "c1", [said(store)]);
      requireHeld(store, "c1");
      const holds = await basisHolds(store, "c1", async () => {
        store.sql.exec("UPDATE revisions SET revision = 2 WHERE subject = ?", SUBJECT);
      });
      expect(holds).toBe("no");
    });
  });

  it("stands while nothing changed: the registry has no recall", async () => {
    await on(async (store) => {
      freeze(store, "c1", [said(store)]);
      expect(await basisHolds(store, "c1", async () => {}, async () => [])).toBe("yes");
    });
  });

  it.each(["sent", "void", "dead", "unverified"])("holds the request for a pending expiry notice and releases it after %s", async (status) => {
    await on(async (store) => {
      freeze(store, "expiry-call", [said(store)]);
      requireHeld(store, "expiry-call");
      store.sql.exec("INSERT INTO outbox(idem,target,text,status,next_at,created_at) VALUES('operation-expired:expiry-call','{}','notice','pending',0,0)");
      collectBases(store);
      expect(basisOf(store, "expiry-call").marks).toHaveLength(1);
      expect(anchorsInUse(store)).toContain(SUBJECT);

      store.sql.exec("UPDATE outbox SET status=? WHERE idem='operation-expired:expiry-call'", status);
      expect(anchorsInUse(store)).not.toContain(SUBJECT);
      collectBases(store);
      expect(basisOf(store, "expiry-call").marks).toBeUndefined();
    });
  });

  for (const [what, age, live] of [
    ["within the time what follows it may be taken up", 30 * 60_000, true],
    ["past the time what follows it may be taken up", 3 * 60 * 60_000, false],
  ] as const) {
    it(`what follows work that succeeded ${what}: its basis and hold are ${live ? "kept" : "let go"}, by the one rule`, async () => {
      await on(async (store) => {
        freeze(store, "c1", [said(store)]);
        requireHeld(store, "c1");
        referThen(store, "r1", "c1");
        const at = Date.now() - age;
        store.sql.exec("INSERT INTO tasks (id, op_id, worker, title, brief, session_key, requested_by, status, created_at, updated_at) VALUES ('t1', 'op1', 'w', 't', 'b', 'dm', 'ou_asker', 'succeeded', ?, ?)", at, at);
        store.sql.exec("INSERT INTO task_then (task_id, request, tools, events, repository, withdrawn) VALUES ('t1', 'r1', '[]', ?, NULL, 0)", JSON.stringify([]));
        collectBases(store);
        expect(basisOf(store, "c1").marks !== undefined).toBe(live);
        expect(anchorsInUse(store).includes(SUBJECT)).toBe(live);
      });
    });
  }
});
