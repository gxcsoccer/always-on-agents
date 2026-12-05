import type { Bundle } from "../declarations";

const label = { en: "Current conversation", "zh-CN": "当前对话" };
// The verified Feishu ingress and the Brain outbox own this channel. A workflow
// can bind a destination here without receiving a credential or provider tools.
export const workflowChannel: Bundle = {
  schemaVersion: 1,
  connector: "feishu",
  declarations: [
    {
      kind: "connection",
      key: "chat",
      revision: 1,
      label,
      identities: [],
      requirements: [],
      observe: "capabilities",
      fixLink: "help",
    },
    {
      kind: "channel",
      key: "conversation",
      revision: 1,
      label,
      connection: "chat",
      places: ["direct", "group"],
      verify: "verified",
      dedupe: "receipt",
      normalize: "message",
      routeReply: "here",
      standing: "standing",
      deliver: "outbox",
    },
  ],
};
