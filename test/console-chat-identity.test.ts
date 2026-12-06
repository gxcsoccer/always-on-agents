import { describe, expect, it } from "vitest";
import type { WebIdentityResponse } from "../src/person-identity";
import type { LinkChallenge } from "../src/person-links/web-contract";
import {
  challengeView,
  identityView,
  remainingTime,
  retryDelay,
  type IdentityView,
} from "../apps/console/src/chat-identity";

const waiting = { state: "waiting", attempt: "a", expires_at: 15000 } satisfies LinkChallenge;
const issued = {
  state: "waiting",
  attempt: "a",
  expires: 15000,
  code: "TEST-CODE-HERE",
} satisfies IdentityView;
const linked = {
  linking: "available",
  link: { state: "linked", display_name: "林澈", linked_at: 1000 },
  linked_entry_kinds: ["feishu"],
} satisfies WebIdentityResponse;
describe("personal chat identity in settings", () => {
  it("distinguishes unavailable, none, pending and linked; unlink needs a quoted positive generation", () => {
    expect(
      identityView(
        { linking: "unavailable", link: { state: "none" }, linked_entry_kinds: [] },
        null,
      ),
    ).toEqual({ state: "unavailable" });
    expect(
      identityView({ linking: "available", link: { state: "none" }, linked_entry_kinds: [] }, null),
    ).toEqual({ state: "none" });
    expect(
      identityView(
        {
          linking: "available",
          link: { state: "pending", expires_at: 15000 },
          linked_entry_kinds: [],
        },
        null,
      ),
    ).toBe("resume");
    expect(identityView(linked, '"4"')).toEqual({ state: "linked", name: "林澈", generation: 4 });
    for (const tag of [null, "4", 'W/"4"', '"0"', '"999999999999999999"']) {
      expect(identityView(linked, tag)).toEqual({
        state: "linked",
        name: "林澈",
        generation: undefined,
      });
    }
  });
  it("keeps a displayed code only for the same pending attempt in the same page", () => {
    expect(challengeView(waiting, issued)).toEqual(issued);
    expect(challengeView(waiting)).toMatchObject({ state: "waiting", code: undefined });
    expect(challengeView({ ...waiting, attempt: "b" }, issued)).toMatchObject({
      attempt: "b",
      code: undefined,
    });
    expect(
      challengeView({ ...waiting, state: "awaiting_browser", display_name: "林澈" }, issued),
    ).toEqual({
      state: "awaiting_browser",
      attempt: "a",
      name: "林澈",
      expires: 15000,
    });
    for (const state of ["refused", "cancelled"] as const) {
      expect(challengeView({ ...waiting, state }, issued)).toEqual({ state });
    }
    expect(challengeView({ state: "expired" }, issued)).toEqual({ state: "expired" });
    expect(challengeView({ state: "linked" }, issued)).toBe("refresh");
  });
  it("shows a rounded-up retry duration until the retry becomes available", () => {
    expect(retryDelay(481001, 1000)).toBe("约 9 分钟后可再试。");
    expect(retryDelay(61000, 1000)).toBe("约 1 分钟后可再试。");
    expect(retryDelay(1000, 1000)).toBe("现在可以再试。");
  });
  it("counts down to the shared deadline without becoming negative", () => {
    expect(remainingTime(61001, 1000)).toBe("1:01");
    expect(remainingTime(1001, 1000)).toBe("0:01");
    expect(remainingTime(1000, 1001)).toBe("0:00");
  });
});
