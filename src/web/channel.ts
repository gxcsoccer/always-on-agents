import type { Connector } from "../connectors/types";
import { handleWeb } from "./http";

export const webConnector: Connector = {
  name: "web",
  http: handleWeb,
  channel: {
    async deliver(_env, _scope, _target, message) {
      // The browser reads the sent row from its own Brain. Its immutable receipt also anchors quoted replies.
      return { subject: `web:reply:${message.id}`, holder: message.idem };
    },
  },
};
