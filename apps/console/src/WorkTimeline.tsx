import { useEffect, useRef } from "react";
import { WorkbenchIcon, type WorkbenchIconName } from "./components/WorkbenchIcon";
import { Prose } from "./Prose";
import { timeOf, type Step } from "./work";

const eventIcons: Record<string, WorkbenchIconName> = {
  结果: "report",
  请求确认: "approval",
  失败: "failed",
  失去联系: "disconnected",
  请求已撤回: "cancelled",
  已恢复: "running",
};

function Progress({
  steps,
  start,
  active,
  select,
}: {
  steps: Step[];
  start: number;
  active: number;
  select: (index: number) => void;
}) {
  const details = useRef<HTMLDetailsElement>(null);
  const selected = active >= start && active < start + steps.length;
  useEffect(() => {
    if (selected && details.current) details.current.open = true;
  }, [active, selected]);
  return (
    <article className="event">
      <span className="event-icon">
        <WorkbenchIcon name="worker" />
      </span>
      <div>
        <div className="event-by">
          <strong>{steps[0].actor}</strong>
          <small>{timeOf(steps[0].at)}</small>
        </div>
        <details className="progress-group" ref={details}>
          <summary>
            <WorkbenchIcon name="disclosure" />
            {steps.length} 条进展
          </summary>
          <div className="progress-rows">
            {steps.map((step, i) => (
              <button
                key={step.id}
                aria-pressed={active === start + i}
                onClick={() => select(start + i)}
              >
                <WorkbenchIcon name="step" />
                <span>{step.text || step.label}</span>
                <small>{timeOf(step.at)}</small>
              </button>
            ))}
          </div>
        </details>
      </div>
    </article>
  );
}

export function WorkTimeline({
  compact,
  steps,
  active,
  select,
}: {
  compact: boolean;
  steps: Step[];
  active: number;
  select: (index: number) => void;
}) {
  const groups: { start: number; steps: Step[] }[] = [];
  for (const [index, step] of steps.entries()) {
    const last = groups.at(-1);
    if (
      step.label === "进展" &&
      last?.steps[0].label === "进展" &&
      last.steps[0].actor === step.actor
    )
      last.steps.push(step);
    else groups.push({ start: index, steps: [step] });
  }
  return (
    <>
      {groups.map(({ start, steps: group }) => {
        const step = group[0];
        if (step.label === "进展")
          return (
            <Progress key={step.id} steps={group} start={start} active={active} select={select} />
          );
        if (step.label === "补充")
          return (
            <div className="request" key={step.id}>
              <button
                className="event-meta"
                onClick={() => select(start)}
                aria-label={"查看补充 · " + timeOf(step.at)}
              >
                {step.actor} · 补充 <time>{timeOf(step.at)}</time>
                <WorkbenchIcon name="disclosure" />
              </button>
              <p>{step.text}</p>
            </div>
          );
        if (step.label === "确认回执" || step.label === "决定已提交")
          return (
            <button key={step.id} className="receipt-line" onClick={() => select(start)}>
              <WorkbenchIcon name="done" />
              {step.text}
              <time>{timeOf(step.at)}</time>
            </button>
          );
        const result = step.label === "结果";
        const firstParagraph = step.text.split(/\n\s*\n/, 1)[0];
        const preview =
          result &&
          !compact &&
          step.text.length > 300 &&
          firstParagraph.length < step.text.length &&
          !firstParagraph.startsWith("```") &&
          !firstParagraph.startsWith("~~~");
        return (
          <article className="event" key={step.id}>
            <span className="event-icon">
              <WorkbenchIcon name={eventIcons[step.label] ?? "event"} size={16} />
            </span>
            <div className={result ? "work-result" : undefined}>
              <div className="event-by">
                <strong>{result ? step.label : step.actor}</strong>
                <small>{timeOf(step.at)}</small>
              </div>
              <Prose text={preview ? firstParagraph : step.text || step.label} />
              <button
                className="step-link"
                aria-pressed={active === start}
                onClick={() => select(start)}
              >
                {preview ? "查看完整结果" : "查看步骤"}
                <WorkbenchIcon name="disclosure" />
              </button>
            </div>
          </article>
        );
      })}
    </>
  );
}
