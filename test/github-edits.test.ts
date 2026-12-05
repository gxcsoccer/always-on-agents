import { assertConnectorParity } from "./assert-connector-parity";
/**
 * The one test of whether an event is an op's own (RFC #257 §5, github-edits.ts linkEvent): used by forward changes,
 * takings back and recovery after a lost answer alike.
 */
import { describe, expect, it } from "vitest";
import { linkEvent, type Read } from "../src/connectors/github-edits";

const ME = 7;
const APP = "client-of-this-service";
const at = 1_000_000;
const ev = (id: number, more: Partial<Read["events"][number]> = {}) => ({ id, event: "labeled", by: ME, at, item: "p1", via: APP, ...more });
const want = (more: Partial<Parameters<typeof linkEvent>[3]> = {}) => ({ event: "labeled", account: ME, client: APP, window: { from: at - 500, to: at + 500 }, claimed: new Set<number>(), ...more });

assertConnectorParity();

describe("linkEvent: one test of an event being an op's own", () => {
  it("links exactly one event of its kind, by the account, through this service, unclaimed", () => {
    expect(linkEvent("labels", "P1", { events: [ev(1)], complete: true }, want())).toMatchObject({ as: "linked", event: { id: 1 } });
  });

  it("says only that the account acted, where GitHub does not say it was through this service", () => {
    expect(linkEvent("labels", "p1", { events: [ev(1, { via: null })], complete: true }, want())).toEqual({ as: "account_acted" });
    expect(linkEvent("labels", "p1", { events: [ev(1, { via: undefined })], complete: true }, want())).toEqual({ as: "account_acted" });
    // (With no client id of its own configured, nothing is linked.)
    expect(linkEvent("labels", "p1", { events: [ev(1)], complete: true }, want({ client: undefined }))).toEqual({ as: "account_acted" });
  });

  it("never links an event another op has claimed: it is that op's, and left out", () => {
    expect(linkEvent("labels", "p1", { events: [ev(1)], complete: true }, want({ claimed: new Set([1]) }))).toEqual({ as: "none" });
    // (Another op's event at the same moment does not stand in the way of this op's own.)
    expect(linkEvent("labels", "p1", { events: [ev(1), ev(2, { event: "unlabeled" })], complete: true }, want({ event: "unlabeled", claimed: new Set([1]) }))).toMatchObject({ as: "linked", event: { id: 2 } });
  });

  it("leaves out the op's own known event (a taking back's own change) before deciding", () => {
    const read = { events: [ev(1), ev(2, { event: "unlabeled" })], complete: true };
    expect(linkEvent("labels", "p1", read, want({ event: "unlabeled", own: new Set([1]) }))).toMatchObject({ as: "linked", event: { id: 2 } });
    expect(linkEvent("labels", "p1", read, want({ event: "unlabeled" }))).toEqual({ as: "ambiguous" });
  });

  it("says someone else only where every event left is another account's that GitHub names", () => {
    expect(linkEvent("labels", "p1", { events: [ev(1, { by: 99, via: null })], complete: true }, want())).toEqual({ as: "other" });
    expect(linkEvent("labels", "p1", { events: [ev(1, { by: -1 })], complete: true }, want())).toEqual({ as: "ambiguous" });
    expect(linkEvent("labels", "p1", { events: [ev(1), ev(2, { by: 99 })], complete: true }, want())).toEqual({ as: "ambiguous" });
  });

  it("is none outside the window, and nothing where the reading is not whole", () => {
    expect(linkEvent("labels", "p1", { events: [ev(1, { at: at + 5_000 })], complete: true }, want())).toEqual({ as: "none" });
    expect(linkEvent("labels", "p1", { events: [ev(1)], complete: false }, want())).toEqual({ as: "incomplete" });
    expect(linkEvent("labels", "p1", "unreachable", want())).toEqual({ as: "incomplete" });
  });

  it("matches a label by its whole name and an account without its @", () => {
    expect(linkEvent("labels", "@ops", { events: [ev(1, { item: "@ops" })], complete: true }, want())).toMatchObject({ as: "linked" });
    expect(linkEvent("assignees", "@Bob", { events: [ev(1, { item: "bob", event: "assigned" })], complete: true }, want({ event: "assigned" }))).toMatchObject({ as: "linked" });
  });
});
