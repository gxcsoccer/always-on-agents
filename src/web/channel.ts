import type { Connector } from "../connectors/types";
import { workSpan } from "../work-trace";
import { handleWeb } from "./http";

export const webConnector: Connector = {
  name: "web",
  http: handleWeb,
  channel: {
    async deliver(_env, _scope, _target, message) {
      // The browser reads the sent row from its own Brain. Its immutable receipt also anchors quoted replies.
      return workSpan("outbox.web.deliver", { "aoa.outbox.id": message.id }, async () => ({
        subject: `web:reply:${message.id}`,
        holder: message.idem,
      }));
    },
  },
};
