import { describe, expect, it } from "vitest";
import { registry, recorded } from "./proactive-config-fixtures";

describe("proactive replies, as set from the admin side", () => {
  it("are on by default where recording is, with the built-in scope, from when recording was turned on", async () => {
    const { app, chat, on } = await recorded();
    expect(await registry().ambientConfig(app, chat)).toMatchObject({ on: true, gen: on.gen, speak: true, goal: null, since: on.at });
  });
});
