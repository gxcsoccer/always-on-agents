import type { AdapterPorts, Binding, Ctx, Json } from "./declarations";
import type { Registration } from "./declarations/compile";
import { feishuAdapterDigest } from "./feishu-adapter-digest";
import { workflowChannel } from "./feishu/bundle";

type Delivery = { message: string; place: string };
function envelope(value: Json): Delivery | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return;
  if (typeof value.message === "string" && typeof value.place === "string")
    return { message: value.message, place: value.place };
}

const standing = {
  name: "standing",
  slot: "standing",
  async run(ports, ctx, destination, sources) {
    if (ctx.place !== destination || sources.some((s) => !s.audiences.includes(destination))) return false;
    const result = await ports.provider("workflow.standing", { destination, event: ctx.event });
    return result.data === true && result.evidence === ctx.event;
  },
} satisfies Binding;

// The outbox owner supplies this port only after a claim, for its frozen target and contents.
// The response carries the native provider receipt, including during retries.
const delivery = {
  name: "outbox",
  slot: "deliver",
  async run(ports, ctx, destination, payload, call) {
    if (ctx.place !== destination || !call) return { outcome: "refused", evidence: [] };
    const receipt = await ports.provider("workflow.deliver", { destination, payload, call });
    return receipt.evidence ? { outcome: "done", evidence: [receipt.evidence] } : { outcome: "unknown", evidence: [] };
  },
} satisfies Binding;

export const feishuWorkflowChannel: Registration = {
  bundle: workflowChannel,
  adapterDigest: feishuAdapterDigest,
  files: {},
  bindings: [
    {
      name: "capabilities",
      slot: "observe",
      async run() {
        return null;
      },
    },
    {
      name: "help",
      slot: "fixLink",
      async run() {
        return null;
      },
    },
    {
      name: "verified",
      slot: "channel.verify",
      async run(ports, _payload, source) {
        const result = await ports.provider("workflow.verified", source);
        return result.evidence === source ? (envelope(result.data) ?? null) : null;
      },
    },
    {
      name: "receipt",
      slot: "dedupe",
      async run(_ports, data) {
        const item = envelope(data);
        if (!item) throw Error("Missing Feishu message receipt");
        return item.message;
      },
    },
    {
      name: "message",
      slot: "normalize",
      async run(_ports, data) {
        const item = envelope(data);
        return item ? [item] : [];
      },
    },
    {
      name: "here",
      slot: "routeReply",
      async run(_ports, data, place) {
        return envelope(data)?.place === place ? place : null;
      },
    },
    standing,
    delivery,
  ],
};

export async function workflowStanding(ctx: Ctx, check: () => Promise<boolean>) {
  const ports: AdapterPorts = {
    async provider(op) {
      if (op !== "workflow.standing") throw Error("Unexpected Feishu standing operation");
      return { data: await check(), evidence: ctx.event };
    },
  };
  return standing.run(ports, ctx, ctx.place, []);
}

export async function workflowDelivery<T extends { subject: string } | void>(
  ctx: Ctx,
  call: string,
  text: string,
  send: () => Promise<T>,
) {
  let native: T | undefined;
  const ports: AdapterPorts = {
    async provider(op) {
      if (op !== "workflow.deliver") throw Error("Unexpected Feishu delivery operation");
      native = await send();
      return { data: null, evidence: native?.subject ?? "" };
    },
  };
  await delivery.run(ports, ctx, ctx.place, text, call);
  return native;
}
