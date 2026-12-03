import { Check, ChevronRight, CircleAlert, Activity } from "lucide-react";
import { EmptyState } from "./EmptyState";
import { traceTimeline } from "./traceTimeline";
import type { TraceSpan } from "../work";

const labels: Record<string, string> = {
  "brain.web.receive": "接收网页消息",
  "brain.work.report": "处理工作回报",
  "web.message": "提交网页消息",
  "outbox.web.deliver": "发送网页回复",
  "sandbox.start": "启动沙盒",
};
const clock = new Intl.DateTimeFormat("zh-CN", {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});
const durationLabel = (ms: number) =>
  ms < 1000 ? ms + " ms" : (ms / 1000).toLocaleString("zh-CN", { maximumFractionDigits: 2 }) + " s";

export function TraceView({ spans }: { spans: TraceSpan[] }) {
  const timeline = traceTimeline(spans);
  if (!timeline)
    return (
      <EmptyState
        icon={<Activity size={20} />}
        title="暂无链路记录"
        description="这件工作还没有记录到执行时间。"
      />
    );
  const { start, end, rows } = timeline;
  return (
    <section className="trace-view" aria-label="执行链路">
      <header className="trace-heading">
        <h2>执行链路</h2>
        <span>{rows.length} 条记录</span>
      </header>
      <div className="trace-scale" aria-hidden="true">
        <span>操作</span>
        <span className="scale-range">
          <span>{clock.format(start)}</span>
          <span>{clock.format(end)}</span>
        </span>
        <span>耗时</span>
        <span>状态</span>
      </div>
      <div className="trace-rows">
        {rows.map(({ span: row, left, width }) => {
          const state = row.state === "ok" ? "成功" : row.state === "error" ? "失败" : row.state;
          return (
            <details key={row.id} className="trace-entry" data-state={row.state}>
              <summary>
                <span className="trace-name">
                  <ChevronRight size={14} aria-hidden="true" />
                  <span>{labels[row.name] ?? row.name}</span>
                </span>
                <span className="trace-track" aria-hidden="true">
                  <i style={{ left: "min(" + left + "%, calc(100% - 3px))", width: width + "%" }} />
                </span>
                <span className="trace-duration">{durationLabel(row.duration)}</span>
                <span className="trace-state">
                  {row.state === "ok" && <Check size={12} aria-hidden="true" />}
                  {row.state === "error" && <CircleAlert size={12} aria-hidden="true" />}
                  {state}
                </span>
              </summary>
              <dl>
                <dt>操作名</dt>
                <dd>{row.name}</dd>
                <dt>开始时间</dt>
                <dd>
                  <time dateTime={new Date(row.start).toISOString()}>
                    {new Date(row.start).toLocaleDateString("zh-CN")} {clock.format(row.start)}.
                    {String(new Date(row.start).getMilliseconds()).padStart(3, "0")}
                  </time>
                </dd>
                <dt>耗时</dt>
                <dd>{row.duration} ms</dd>
                {row.traceId && (
                  <>
                    <dt>Trace ID</dt>
                    <dd>{row.traceId}</dd>
                  </>
                )}
                <dt>Span ID</dt>
                <dd>{row.id}</dd>
              </dl>
            </details>
          );
        })}
      </div>
    </section>
  );
}
