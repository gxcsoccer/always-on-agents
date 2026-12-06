import { expect, it } from "vitest";
import { sessionViewer } from "../src/workspace";

it("loads workspaces from old and new session responses together", () => {
  const agent = { id: "one", name: "One", role: "member" as const };
  const channels = [{id: "feishu", display_name: "飞书"}];
  const { agents } = sessionViewer({email:"member@example.test", agents:[agent, {...agent, id:"two", chat_channels:channels}]});
  expect(agents.map(row => row.chat_channels)).toEqual([[], channels]);
});
