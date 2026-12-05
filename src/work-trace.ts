// Only opaque correlation IDs and timings leave the workbench as span attributes.
import { tracing } from "cloudflare:workers";
export interface WorkSpan {
  id: string;
  traceId: string;
  name: string;
  start: number;
  duration: number;
  state: string;
}
export function workSpan<T>(
  name: string,
  attributes: Record<string, string | number>,
  action: () => Promise<T>,
  record?: (span: WorkSpan) => void,
) {
  return tracing.enterSpan(name, async (span) => {
    span.setAttributes(attributes);
    const start = Date.now();
    let state = "ok";
    try {
      return await action();
    } catch (error) {
      state = "error";
      throw error;
    } finally {
      if (record && span.isTraced) {
        const { traceId, spanId } = span.spanContext();
        try {
          record({ id: spanId, traceId, name, start, duration: Date.now() - start, state });
        } catch {
          console.warn("Unable to retain work trace", name);
        }
      }
    }
  });
}
