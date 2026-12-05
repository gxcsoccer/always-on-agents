export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
export class WorkerEntrypoint {}
export const env = {};
export const tracing = {
  enterSpan(_name, action) {
    return action({ isTraced: false, setAttributes() {} });
  },
};
