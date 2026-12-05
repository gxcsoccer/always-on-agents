import type { WorkSummary } from "./work";

const resultLabels: Record<string, string> = {
  已完成: "查看工作结果",
  失败: "查看失败详情",
  失去联系: "查看工作详情",
};

/** Link a work once in the loaded conversation, using delivery order for the fallback. */
export function chatWorkLinks(messages: { id: string; seq: number }[], works: WorkSummary[]) {
  const delivered = new Map(messages.map(({ id, seq }) => [id, seq]));
  const links = new Map<string, { work: WorkSummary; label: string }[]>();
  for (const work of works) {
    let anchor: string | undefined;
    let label = "查看工作";
    if (work.needsMe && work.askMessage && delivered.has(work.askMessage)) {
      anchor = work.askMessage;
      label = "去确认";
    } else if (
      work.resultMessage &&
      resultLabels[work.state] &&
      delivered.has(work.resultMessage)
    ) {
      anchor = work.resultMessage;
      label = resultLabels[work.state];
    } else {
      let latest = -1;
      for (const id of [work.message, ...work.replies, work.askMessage]) {
        const seq = id ? delivered.get(id) : undefined;
        if (id && seq !== undefined && seq > latest) {
          latest = seq;
          anchor = id;
        }
      }
      if (work.needsMe) label = "待确认 · 查看工作";
      else if (work.state === "进行中") label = "查看进展";
    }
    if (anchor) links.set(anchor, [...(links.get(anchor) ?? []), { work, label }]);
  }
  return links;
}
