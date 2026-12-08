import { useContext, useEffect, useRef, useState } from "react";
import type { AttemptReceipt, PanelStep, Stage } from "../../../src/run-panel";
import { api, ApiError } from "./api";
import { useWorkDetail, useWorkFeed } from "./WorkFeed";
import { Action, Button, DetailPanel, Dialog, Disclosure, RecordRow, StatusWord, TextLink } from "./ui";
import { tracePath } from "./RunTrace";
import { TraceView } from "./components/TraceView";
import { dateTime, displayName, duration, elapsed, runStatus, verdict, type RunPanel, type RunTarget } from "./run-status";
import { WorkspaceChannels } from "./workspace";
import { attentionFor } from "./work";
import type { WorkSummary } from "./work";

const stages: Record<Stage, string> = {
  inbound: "接收请求",
  assistant: "处理请求",
  executor: "执行任务",
  receipt: "发送回复",
};
function stepLabel(step: PanelStep) {
  // Some providers record a display label, while older runs contain only an operation key.
  return /\p{Script=Han}/u.test(step.title) ? step.title : stages[step.stage];
}
const builtInChannels: Record<string, string> = { web: "网页", github: "GitHub", webhook: "Webhook" };
function revealTechnical(section: HTMLElement | null) {
  section?.scrollIntoView?.({ block: "nearest" });
}
type FocusProps = {
  returnTarget?: () => HTMLElement | null;
  escapeScope?: () => HTMLElement | null;
};
const receiptWords = { accepted: "渠道已接收", refused: "渠道拒绝接收", unconfirmed: "送达未确认" };

function receiptText(receipt: AttemptReceipt | null, channels: Record<string, string>) {
  if (!receipt) return "尚无回执";
  const channel =
    receipt.channel === "unknown" ? null : channels[receipt.channel];
  return [channel, receiptWords[receipt.state], dateTime(receipt.at)].filter(Boolean).join(" · ");
}
export function RunDetails({
  agent,
  target,
  works,
  context,
  askedHere,
  verifyingMerge,
  returnTarget,
  escapeScope,
  openWork,
  openRepository,
  openMerged,
  close,
  onExpired,
  onRead,
  now,
}: {
  context?: string;
  askedHere?: boolean;
  verifyingMerge?: boolean;
  openWork?: (id: string) => void;
  openRepository?: (repository: string) => void;
  agent: string;
  target: RunTarget;
  works: WorkSummary[];
  openMerged?: (target: RunTarget) => void;
  close: () => void;
  onExpired: () => void;
  onRead?: (scope: string, panel: RunPanel) => void;
  now: number;
} & FocusProps) {
  const configured = useContext(WorkspaceChannels);
  const channels = { ...builtInChannels, ...Object.fromEntries(configured.map(c => [c.id, c.display_name])) };
  const url = "agents/" + encodeURIComponent(agent) + "/runs/" + encodeURIComponent(target.turn_id);
  const scope = "?scope=" + encodeURIComponent(target.scope);
  const { data: panel, error, refresh } = useWorkFeed<RunPanel>(url + scope, onExpired);
  const [technical, setTechnical] = useState(false);
  const [copiedTrace, setCopiedTrace] = useState(false);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(copyTimer.current), []);
  async function copyTrace(traceId: string) {
    try {
      await navigator.clipboard.writeText(traceId);
      setCopiedTrace(true);
      clearTimeout(copyTimer.current);
      copyTimer.current = setTimeout(() => setCopiedTrace(false), 2000);
    } catch {
      setNotice("无法自动复制，请手动选择 Trace ID。");
    }
  }
  const [stopping, setStopping] = useState(false);
  const [submitted, setSubmitted] = useState<RunPanel>();
  const [notice, setNotice] = useState("");
  useEffect(() => {
    if (panel && !error) onRead?.(target.scope, panel);
  }, [panel, error, target.scope, onRead]);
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
        onRead?.(target.scope, next);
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
  const visible = error || verifyingMerge ? undefined : panel;
  const conclusion = visible && verdict(visible);
  const wait = visible?.wait?.on ?? visible?.subject;
  const who = displayName(wait ?? null);
  const waiting = visible?.outcome === "waiting_confirmation" || visible?.outcome === "waiting_grant";
  const title = waiting && who ? "等" + who + (visible?.outcome === "waiting_grant" ? "授权" : "确认") : conclusion?.label;
  const attention = waiting ? (wait?.ref === "self" ? "wait" : undefined) :
    visible?.outcome === "partial" || visible?.outcome === "incomplete" ? "unsure" : conclusion?.level;
  const steps = visible?.steps.filter(
    step =>
      step.title !== "receive" &&
      ((step.stage !== "receipt" && step.title !== "send") ||
        (step.state === "problem" && !step.detail_hidden && Boolean(step.summary))) &&
      (step.title !== "process work" ||
        step.state !== "done" ||
        (step.duration_ms !== null && step.duration_ms > 0) ||
        (!step.detail_hidden && Boolean(step.summary))),
  );
  const deliveries = visible?.deliveries.filter(
    delivery => delivery.receipt && delivery.receipt.state !== "refused",
  ) ?? [];
  const directAnswer = Boolean(
    visible &&
      !steps?.length &&
      deliveries.length &&
      visible.ended_at !== null &&
      visible.ended_at > visible.started_at,
  );
  const footerMeta = visible
    ? [
        visible.repository,
        visible.ended_at !== null && visible.ended_at > visible.started_at
          ? "耗时 " + duration(visible.ended_at - visible.started_at)
          : undefined,
      ]
        .filter(Boolean)
        .join(" · ")
    : "";
  const actor = displayName(visible?.requested_by ?? null);
  const origin = visible?.origin?.kind;
  const requester = actor ?? (askedHere && origin === "chat" ? "你" : undefined);
  const first = requester ? requester + "发起请求" : origin === "workflow" ? "工作流触发" : origin === "timer" ? "定时任务触发" : undefined;
  const refused = visible?.deliveries.find(delivery => delivery.receipt?.state === "refused")?.receipt;
  const failedSend = visible?.outcome === "send_failed" && !steps?.some(step => step.state === "problem");
  const failedChannel = refused && channels[refused.channel];
  return (
    <DetailPanel onClose={close} context={context} returnTarget={returnTarget} escapeScope={escapeScope}
      headline={error ? "暂时无法读取详情" : visible ? <StatusWord level={attention}>{title}</StatusWord> : "正在读取详情…"}
      summary={failedSend && visible?.reason_code === "channel_refused" ? "这一轮结束时，回复仍未送达。" : visible && conclusion?.outcome}
      footer={visible && <>
        {footerMeta && <span>{footerMeta}</span>}
        {visible.technical_detail ? (
          <TextLink href={tracePath(agent, target.turn_id, target.scope)} onClick={(event) => {
            if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
            // The console follows history: open the trace page in place, and come back here with Back.
            event.preventDefault();
            history.pushState({ trace: true }, "", event.currentTarget.getAttribute("href")!);
            dispatchEvent(new PopStateEvent("popstate"));
          }}>技术细节 ↗</TextLink>
        ) : (
          <Action aria-expanded={technical} onClick={() => setTechnical(value => !value)}>
            {technical ? "收起技术细节" : "技术细节"}
          </Action>
        )}
      </>}
    >
      {error && <Button onClick={refresh}>重试</Button>}
      {notice && <p role="status">{notice}</p>}
      {visible && <>
        {conclusion?.advice && <p className="detail-note">{conclusion.advice}</p>}
        <div className="detail-actions">
          {openWork && works.filter(work => work.needsMe).map(work =>
            <Button key={work.id} onClick={() => openWork(work.id)}>
              {works.length > 1 ? work.title + " · " : ""}去确认
            </Button>)}
          {visible.can.stop && <Dialog title="停止这次处理？" description="已完成的步骤和投递回执会保留。"
            confirm="确认停止" irreversible onConfirm={stop} trigger={
              <Button disabled={stopping || submitted === visible} onClick={() => { confirmedRevision.current = visible.revision; }}>
                {stopping ? "正在停止…" : "停止"}
              </Button>} />}
          {openRepository && visible.repository && ["waiting_grant","paused","ineligible"].includes(visible.outcome) &&
            <Button onClick={() => openRepository(visible.repository!)}>查看仓库能用什么</Button>}
          {openMerged && visible.outcome === "merged" && visible.merged_into &&
            <Button onClick={() => openMerged({turn_id:visible.merged_into!, scope:target.scope})}>查看合并后的处理</Button>}
        </div>
        <div className="detail-records">
          {first && <RecordRow fitTime time={dateTime(visible.started_at)}>{first}</RecordRow>}
          {steps?.map(step => <RecordRow fitTime key={step.trace_id + "/" + step.span_id}
            level={step.state === "problem" ? "fail" : step.state === "active" && waiting && wait?.ref === "self" ? "wait" : undefined}
            time={step.duration_ms !== null && step.duration_ms > 0 ? duration(step.duration_ms) : undefined}>
            {stepLabel(step)}
            {!step.detail_hidden && step.summary && step.summary !== step.title && <small className="detail-reason">{step.summary}</small>}
            {!step.detail_hidden && step.evidence.map((e, index) =>
              <small key={index} className="detail-evidence">{e.kind === "repository" ? <code>{e.label}</code> : e.label}{e.kind === "count" && " " + e.value + (e.total === undefined ? "" : "/" + e.total)}</small>)}
          </RecordRow>)}
          {directAnswer && visible.ended_at !== null && (
            <RecordRow fitTime time={duration(visible.ended_at - visible.started_at)}>处理请求</RecordRow>
          )}
          {deliveries.map((delivery, index) => {
            const receipt = delivery.receipt!;
            const channel = receipt.channel === "unknown" ? null : channels[receipt.channel];
            return (
              <RecordRow
                fitTime
                key={delivery.outbound_ref}
                level={receipt.state === "unconfirmed" ? "unsure" : undefined}
                time={dateTime(receipt.at)}
              >
                {deliveries.length > 1 ? "发出回复 " + (index + 1) : "发出回复"}
                <small className="detail-reason">
                  {[channel, receiptWords[receipt.state]].filter(Boolean).join(" · ")}
                </small>
              </RecordRow>
            );
          })}
          {failedSend && <RecordRow level="fail">{failedChannel ? "向" + failedChannel + "发送回复" : "发送本轮回复"}
            {visible.reason_code === "channel_refused" && <small className="detail-reason">渠道拒绝接收</small>}
          </RecordRow>}
          {!!visible.not_reached.length && <p className="detail-note">还没到：{visible.not_reached.map(s => stages[s]).join("、")}</p>}
        </div>
        {technical && <section ref={revealTechnical} className="detail-technical" aria-label="技术细节">
          <RecordRow time={visible.ended_at === visible.started_at ? undefined : elapsed(visible, now)}>处理记录</RecordRow>
          {visible.repository && <RecordRow><code>{visible.repository}</code></RecordRow>}
          {visible.root_trace_id && (
            <RecordRow
              fitTime
              time={
                <Action
                  type="button"
                  aria-label="复制 Trace ID"
                  onClick={() => void copyTrace(visible.root_trace_id!)}
                >
                  {copiedTrace ? "已复制" : "复制"}
                </Action>
              }
            >
              Trace ID · <code>{visible.root_trace_id}</code>
            </RecordRow>
          )}
          {visible.steps.map(step => <RecordRow key={step.trace_id + "/" + step.span_id}
            time={step.duration_ms !== null && step.duration_ms > 0 ? duration(step.duration_ms) : undefined}>
            {stepLabel(step)} {step.title !== stepLabel(step) && <code>{step.title}</code>} · <code>{step.span_id}</code>
          </RecordRow>)}
          {visible.deliveries.map((d, i) => <div key={d.outbound_ref}>
            <RecordRow>{visible.deliveries.length > 1 && "发出回复 " + (i + 1) + " · "}{receiptText(d.receipt, channels)}</RecordRow>
            {d.attempts.length > 1 && <Disclosure label={d.attempts.length + " 次投递"}>
              {d.attempts.map((a, j) => <p key={a.attempt_ref}>第 {j + 1} 次 · {receiptText(a.receipt, channels)}</p>)}
            </Disclosure>}
          </div>)}
          {works.map(work => <WorkTrace key={work.id} agent={agent} work={work} onExpired={onExpired} />)}
        </section>}
      </>}
    </DetailPanel>
  );
}

function WorkTrace({ agent, work, onExpired }: { agent: string; work: WorkSummary; onExpired: () => void }) {
  const {data, error, status, refresh} = useWorkDetail(workPath(agent, work.id), onExpired);
  return <section aria-label={work.title}>
    <h3>{work.title}</h3>
    {status === 404 ? <p role="status">找不到这件工作</p> : error ? <Button onClick={refresh}>重新读取链路</Button> :
      data ? <TraceView spans={data.trace ?? []} /> : <p role="status">正在读取链路…</p>}
  </section>;
}

const workPath = (agent: string, id: string) => "agents/" + encodeURIComponent(agent) + "/works/" + encodeURIComponent(id);

export function WorkReceipt({ agent, id, close, openWork, onExpired, returnTarget, escapeScope }: {
  agent: string; id: string; close: () => void; openWork: (id:string) => void; onExpired: () => void;
} & FocusProps) {
  const [technical, setTechnical] = useState(false);
  const {data, error, status, refresh} = useWorkDetail(workPath(agent, id), onExpired);
  const work = error ? undefined : data;
  return <DetailPanel returnTarget={returnTarget} escapeScope={escapeScope} context={work?.title} onClose={close}
    headline={status === 404 ? "找不到这件工作" : error ? "暂时无法读取详情" : work ? <StatusWord level={attentionFor(work)}>{work.state}</StatusWord> : "正在读取详情…"}
    summary={work?.decision?.question}
    footer={work && (
      <Action aria-expanded={technical} onClick={() => setTechnical(value => !value)}>
        {technical ? "收起技术细节" : "技术细节"}
      </Action>
    )}>
    {error && status !== 404 && <Button onClick={refresh}>重试</Button>}
    {work && <>
      {work.needsMe && <Button onClick={() => openWork(id)}>去确认</Button>}
      <div className="detail-records">
        {work.request && <RecordRow fitTime time={work.createdAt === undefined ? undefined : dateTime(work.createdAt)}>
          {work.author && work.author + " · "}{work.request}
        </RecordRow>}
        {work.steps.map(step => <RecordRow fitTime key={step.id} time={dateTime(step.at)}>{step.summary || step.text || step.label}</RecordRow>)}
      </div>
      {technical && <section ref={revealTechnical} className="detail-technical" aria-label="技术细节"><TraceView spans={work.trace ?? []} /></section>}
    </>}
  </DetailPanel>;
}
