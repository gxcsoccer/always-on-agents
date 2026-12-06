import { useEffect, useRef, useState } from "react";
import type { AttemptReceipt, Stage } from "../../../src/run-panel";
import { api, ApiError } from "./api";
import { useWorkFeed } from "./WorkFeed";
import { Button, Dialog, Disclosure, Facts, Steps, type Step } from "./ui";
import { WorkbenchIcon } from "./components/WorkbenchIcon";
import {
  dateTime,
  displayName,
  duration,
  elapsed,
  runStatus,
  verdict,
  type RunPanel,
  type RunTarget,
} from "./run-status";
import type { WorkSummary } from "./work";

const origins = { chat: "对话", workflow: "工作流", timer: "定时任务", event: "渠道事件" };
const stages: Record<Stage, string> = {
  inbound: "接收请求",
  assistant: "处理请求",
  executor: "执行任务",
  receipt: "发送回复",
};
const operations: Record<string, string> = {
  receive: "收到请求",
  "look up public repositories": "查找公开仓库",
  "read public repository": "读取公开仓库",
  "process work": "处理交办的工作",
  send: "发出回复",
};
const channels: Record<string, string> = {
  web: "网页",
  feishu: "飞书",
  github: "GitHub",
  webhook: "Webhook",
};
const receiptWords = { accepted: "渠道已接收", refused: "渠道拒绝接收", unconfirmed: "送达未确认" };

function receiptText(receipt: AttemptReceipt | null) {
  if (!receipt) return "尚无回执";
  const channel =
    receipt.channel === "unknown" ? null : (channels[receipt.channel] ?? receipt.channel);
  return [channel, receiptWords[receipt.state], dateTime(receipt.at)].filter(Boolean).join(" · ");
}
function panelSteps(panel: RunPanel): Step[] {
  const items: Step[] = panel.steps.map((step) => ({
    id: step.trace_id + "/" + step.span_id,
    title: operations[step.title] ?? step.title,
    time: step.duration_ms === null ? undefined : duration(step.duration_ms),
    state: step.state === "active" ? "now" : "done",
    level: step.state === "problem" ? "fail" : undefined,
    reason: step.detail_hidden ? undefined : (step.summary ?? undefined),
    evidence: step.detail_hidden
      ? undefined
      : step.evidence.map((e) => ({
          label:
            e.kind === "count"
              ? e.label + " " + e.value + (e.total === undefined ? "" : " / " + e.total)
              : e.label,
        })),
  }));
  if (panel.not_reached.length)
    items.push({
      id: "not-reached",
      state: "off",
      title: "尚未到达 · " + panel.not_reached.map((s) => stages[s]).join("、"),
    });
  return items;
}

export function RunDetails({
  agent,
  target,
  works,
  openTechnical,
  openWork,
  openRepository,
  openMerged,
  close,
  onExpired,
  onRead,
  now,
}: {
  openTechnical: (id: string) => void;
  openWork?: (id: string) => void;
  openRepository: (repository: string) => void;
  agent: string;
  target: RunTarget;
  works: WorkSummary[];
  openMerged: (target: RunTarget) => void;
  close: () => void;
  onExpired: () => void;
  onRead: (scope: string, panel: RunPanel) => void;
  now: number;
}) {
  const url = "agents/" + encodeURIComponent(agent) + "/runs/" + encodeURIComponent(target.turn_id);
  const scope = "?scope=" + encodeURIComponent(target.scope);
  const { data: panel, error, refresh } = useWorkFeed<RunPanel>(url + scope, onExpired);
  const [stopping, setStopping] = useState(false);
  const [submitted, setSubmitted] = useState<RunPanel>();
  const [notice, setNotice] = useState("");
  const closeButton = useRef<HTMLButtonElement>(null);
  const frame = useRef<HTMLElement>(null);
  const [available, setAvailable] = useState(1200);
  const storageKey = "aoa.details-width." + agent;
  const [preferred, setPreferred] = useState(() => Number(localStorage.getItem(storageKey)) || 560);
  const max = Math.max(400, Math.min(820, available - 380));
  const width = Math.max(400, Math.min(max, preferred));
  const resize = (next: number) => {
    const value = Math.max(400, Math.min(max, Math.round(next)));
    setPreferred(value);
    localStorage.setItem(storageKey, String(value));
  };
  useEffect(() => {
    closeButton.current?.focus({ preventScroll: true });
    const parent = frame.current?.parentElement;
    if (!parent) return;
    const observer = new ResizeObserver(([entry]) => setAvailable(entry.contentRect.width));
    observer.observe(parent);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    function escape(e: KeyboardEvent) {
      if (e.key === "Escape" && !e.defaultPrevented) {
        e.preventDefault();
        close();
      }
    }
    document.addEventListener("keydown", escape);
    return () => document.removeEventListener("keydown", escape);
  }, [close]);
  useEffect(() => {
    if (panel) onRead(target.scope, panel);
  }, [panel, target.scope, onRead]);
  const stopController = useRef<AbortController | null>(null);
  useEffect(() => () => stopController.current?.abort(), []);
  const confirmedRevision = useRef<number>(0);
  async function stop() {
    if (!panel?.can.stop || stopping || stopController.current) return;
    const controller = new AbortController();
    stopController.current = controller;
    setStopping(true);
    setSubmitted(panel);
    setNotice("");
    try {
      const next = await api<RunPanel>(
        url + "/stop" + scope,
        { expected_revision: confirmedRevision.current },
        controller.signal,
      );
      if (!controller.signal.aborted) {
        onRead(target.scope, next);
        setNotice(runStatus(next.outcome).label);
      }
    } catch (e) {
      if (controller.signal.aborted) return;
      if (e instanceof ApiError && e.status === 401) onExpired();
      else
        setNotice(
          e instanceof ApiError && e.status === 409
            ? "状态已变化，请按最新状态决定是否停止。"
            : "停止请求未确认，请查看最新状态。",
        );
    } finally {
      if (!controller.signal.aborted) {
        refresh();
        setStopping(false);
        stopController.current = null;
      }
    }
  }
  const items = panel ? panelSteps(panel) : [];
  return (
    <aside className="aoa run-panel" ref={frame} aria-label="回复详情" style={{ width }}>
      <div
        role="separator"
        className="run-resize"
        aria-orientation="vertical"
        aria-label="调整详情宽度"
        tabIndex={0}
        aria-valuemin={400}
        aria-valuemax={max}
        aria-valuenow={width}
        onDoubleClick={() => resize(560)}
        onPointerDown={(e) => {
          if (e.button === 0) {
            e.preventDefault();
            e.currentTarget.focus();
            e.currentTarget.setPointerCapture(e.pointerId);
          }
        }}
        onPointerMove={(e) => {
          if (e.currentTarget.hasPointerCapture(e.pointerId) && frame.current)
            resize(frame.current.getBoundingClientRect().right - e.clientX);
        }}
        onKeyDown={(e) => {
          const values: Record<string, number> = {
            ArrowLeft: width + 24,
            ArrowRight: width - 24,
            Home: 400,
            End: max,
          };
          if (e.key in values) {
            e.preventDefault();
            resize(values[e.key]);
          }
        }}
      />
      <header className="run-panel-bar">
        <b>详情</b>
        <button ref={closeButton} type="button" aria-label="关闭详情" onClick={close}>
          <WorkbenchIcon name="close" />
        </button>
      </header>
      <div className="run-panel-body">
        {error && (
          <p role="alert">
            暂时无法读取这次处理的详情。 <Button onClick={refresh}>重试</Button>
          </p>
        )}
        {!error && !panel && <p role="status">正在读取详情…</p>}
        {!!notice && <p role="status">{notice}</p>}
        {panel && (
          <>
            {panel.title && <p className="run-subject">{panel.title}</p>}
            <Steps
              items={[]}
              conclusion={{
                ...verdict(panel),
                actions: (
                  <>
                    {openWork &&
                      works
                        .filter((work) => work.needsMe)
                        .map((work) => (
                          <Button key={work.id} onClick={() => openWork(work.id)}>
                            {works.length > 1 ? work.title + " · " : ""}去确认
                          </Button>
                        ))}
                    {panel.can.stop && (
                      <Dialog
                        title="停止这次处理？"
                        description="已完成的步骤和投递回执会保留。"
                        confirm="确认停止"
                        irreversible
                        onConfirm={stop}
                        trigger={
                          <Button
                            disabled={stopping || submitted === panel}
                            onClick={() => {
                              confirmedRevision.current = panel.revision;
                            }}
                          >
                            {stopping ? "正在停止…" : "停止"}
                          </Button>
                        }
                      />
                    )}
                    {panel.repository &&
                      ["waiting_grant", "paused", "ineligible"].includes(panel.outcome) && (
                        <Button onClick={() => openRepository(panel.repository!)}>
                          查看仓库能用什么
                        </Button>
                      )}
                    {panel.outcome === "merged" && panel.merged_into && (
                      <Button
                        onClick={() =>
                          openMerged({ turn_id: panel.merged_into!, scope: target.scope })
                        }
                      >
                        查看合并后的处理
                      </Button>
                    )}
                  </>
                ),
              }}
            />
            <Facts
              values={{
                来源: panel.origin.label || origins[panel.origin.kind],
                发起人: displayName(panel.requested_by),
                仓库: panel.repository,
                开始: dateTime(panel.started_at),
                全程用时: elapsed(panel, now),
              }}
            />
            {!!items.length && (
              <section>
                <h3>步骤</h3>
                <Steps items={items} />
              </section>
            )}
            {!!panel.deliveries.length && (
              <section>
                <h3>送达回执</h3>
                {panel.deliveries.map((delivery, i) => (
                  <div className="run-delivery" key={delivery.outbound_ref}>
                    <div>
                      <b>{panel.deliveries.length > 1 ? "回复 " + (i + 1) : "回复"}</b>
                      <span>{receiptText(delivery.receipt)}</span>
                    </div>
                    {delivery.attempts.length > 1 && (
                      <Disclosure label={delivery.attempts.length + " 次投递"}>
                        {delivery.attempts.map((a, j) => (
                          <p key={a.attempt_ref}>
                            第 {j + 1} 次 · {receiptText(a.receipt)}
                          </p>
                        ))}
                      </Disclosure>
                    )}
                  </div>
                ))}
              </section>
            )}
          </>
        )}
      </div>
      {panel && works.length > 0 && (
        <footer>
          {works.map((work) => (
            <a
              key={work.id}
              onClick={(e) => {
                if (e.button === 0 && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey) {
                  e.preventDefault();
                  openTechnical(work.id);
                }
              }}
              href={
                "/a/" +
                encodeURIComponent(agent) +
                "/works/" +
                encodeURIComponent(work.id) +
                "?view=trace"
              }
            >
              {works.length > 1 ? work.title + " · " : ""}技术细节{" "}
              <WorkbenchIcon name="next" size={14} />
            </a>
          ))}
        </footer>
      )}
    </aside>
  );
}
