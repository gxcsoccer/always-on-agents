import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import type { PanelStep, Stage, WithheldReason } from "../../../src/run-panel";
import { api, ApiError } from "./api";
import { partKey, StepContent, type PartName, type Parts } from "./TraceContent";
import { useWorkFeed } from "./WorkFeed";
import { Action, Button, IconButton, StatusBar, StatusMark, StatusWord, TraceEmpty, TraceLayout, type TracePane } from "./ui";
import { WorkbenchIcon } from "./components/WorkbenchIcon";
import { runStatus, verdict, type RunPanel } from "./run-status";

type Technical = Pick<RunPanel, "turn_id" | "outcome" | "reason_code" | "started_at" | "ended_at" | "steps" | "deliveries"> & { scope: string };

const stages: Record<Stage, string> = { inbound: "接收请求", assistant: "处理请求", executor: "执行任务", receipt: "发送回复" };
export const ROOT = "round";

/** Where the technical read of a round lives, from the link its summary carries. */
export function technicalPath(ref: string) {
  return ref.replace(/^\/v1\/web\//, "");
}
export const tracePath = (agent: string, turn: string, scope: string) =>
  "/a/" + agent + "/runs/" + encodeURIComponent(turn) + "?scope=" + encodeURIComponent(scope);

const seconds = (ms: number) => (ms / 1000).toFixed(ms < 10_000 ? 2 : 1) + "s";
const clock = (at: number) => {
  const d = new Date(at);
  const two = (n: number) => String(n).padStart(2, "0");
  return two(d.getHours()) + ":" + two(d.getMinutes()) + ":" + two(d.getSeconds()) + "." + String(d.getMilliseconds()).padStart(3, "0");
};
const count = (n: number) => n.toLocaleString("zh-CN");
const han = /\p{Script=Han}/u;
function stepLabel(step: PanelStep) {
  // Older runs and unnamed operations record only an operation key.
  return han.test(step.title) ? step.title : stages[step.stage];
}

export type TraceRow = {
  id: string; label: string; sub: string; kind: PanelStep["kind"] | "round"; failed: boolean;
  start: number; end: number; open: boolean; pct: string; step?: PanelStep; ordinal?: number;
};

/** The round and its steps, placed on one time scale: the round is the whole, each step a part of it. */
export function traceRows(technical: Technical, now: number) {
  const steps = technical.steps;
  const ends = steps.map((s) => s.ended_at ?? now);
  const start = Math.min(technical.started_at, ...steps.map((s) => s.started_at));
  const end = Math.max(technical.ended_at ?? now, ...ends, start + 1);
  const total = end - start;
  // The round's own time: what no step covers.
  const spans = steps.map((s, i) => [s.started_at, ends[i]] as const).sort((a, b) => a[0] - b[0]);
  let covered = 0, reach = start;
  for (const [from, to] of spans) {
    const a = Math.max(from, reach);
    if (to > a) { covered += to - a; reach = to; }
  }
  // 占全程 shares the round's wall-clock time: each moment is split equally among the steps running then,
  // so the shares add up to the time steps cover over the whole, never more than 100%. 耗时 stays each step's own.
  const owned = steps.map(() => 0);
  const bounds = [...new Set(steps.flatMap((s, i) => [s.started_at, ends[i]]))].sort((a, b) => a - b);
  for (let k = 0; k + 1 < bounds.length; k++) {
    const [from, to] = [bounds[k], bounds[k + 1]];
    const running = steps.flatMap((s, i) => (s.started_at <= from && ends[i] >= to ? [i] : []));
    for (const i of running) owned[i] += (to - from) / running.length;
  }
  let thought = 0;
  const leaves: TraceRow[] = steps.map((step, i) => {
    const share = (owned[i] / total) * 100;
    const ordinal = step.kind === "model" ? ++thought : undefined;
    // A subline is for people: a model's name and fixed Chinese words only. Raw operation names stay in the inspector's span field.
    const words = step.summary && han.test(step.summary) ? step.summary : null;
    const sub = step.kind === "model" ? [step.detail?.model, words].filter(Boolean).join(" · ") : words ?? "";
    return {
      id: step.span_id, label: stepLabel(step), sub, kind: step.kind ?? "io", failed: step.state === "problem",
      start: step.started_at, end: ends[i], open: step.ended_at === null,
      pct: share < 1 ? "<1%" : Math.floor(share) + "%", step, ordinal,
    };
  });
  const round: TraceRow = {
    id: ROOT, label: "这一轮", kind: "round", failed: false, start, end, open: technical.ended_at === null, pct: "",
    sub: steps.length + " 步 · 自身 " + seconds(Math.max(0, total - covered)),
  };
  return { start, end, total, round, leaves, own: Math.max(0, total - covered) };
}

/** Parts read through before they are shown; a larger one is read on request. */
const AUTO_READ = 160_000;

/** A step as the round's JSON carries it: with whatever of its words this viewer has read, and none that are withheld. */
export function withContent(step: PanelStep, parts: Parts) {
  if (!step.detail || step.detail.withheld) return step;
  const content: Partial<Record<PartName, { text: string; complete: boolean }>> = {};
  for (const part of ["input", "output"] as const) {
    const state = parts[partKey(step.span_id, part)];
    if (state?.status === "withheld" || state?.status === "gone") return step;
    // Only what the newest summary still offers: a part it no longer lists is not carried, whatever was read.
    if (state?.status === "ready" && step.detail[part]) content[part] = { text: state.text, complete: state.next === null && !state.truncated };
  }
  return Object.keys(content).length ? { ...step, content } : step;
}

export function RunTrace({ agent, turn, scope, back, onExpired }: {
  agent: string; turn: string; scope: string; back: () => void; onExpired: () => void;
}) {
  const url = "agents/" + encodeURIComponent(agent) + "/runs/" + encodeURIComponent(turn) + "?scope=" + encodeURIComponent(scope);
  const { data: panel, error, status } = useWorkFeed<RunPanel>(url, onExpired);
  const ref = panel?.technical_detail?.ref;
  const { data: technical, error: technicalError, refresh: refreshTechnical } = useWorkFeed<Technical>(ref ? technicalPath(ref) : null, onExpired);
  const [selected, select] = useState<string>();
  const [folded, fold] = useState(false);
  const [pane, setPane] = useState<TracePane>("list");
  const [notice, setNotice] = useState("");
  const root = useRef<HTMLDivElement>(null);
  // Each step's input and output, read only when the step is opened, a piece at a time.
  // What was read belongs to the technical address it was read from: a new address starts empty, and a read
  // that comes back after the page has moved on, or has gone, is dropped and reads no further.
  const base = ref ? technicalPath(ref) : null;
  const [store, setStore] = useState<{ base: string | null; parts: Parts }>({ base: null, parts: {} });
  const parts = store.base === base ? store.parts : {};
  const readingFrom = useRef(base);
  readingFrom.current = base;
  const live = useRef(true);
  // Steps whose reads were refused, by address: a reply to a read sent before the refusal does not bring them back.
  const refused = useRef(new Set<string>());
  useEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);
  async function readPart(span: string, part: PartName, offset = 0) {
    const from = base;
    if (!from) return;
    const stale = () => !live.current || readingFrom.current !== from;
    const setParts = (update: (old: Parts) => Parts) =>
      setStore((old) => ({ base: from, parts: update(old.base === from ? old.parts : {}) }));
    const key = partKey(span, part);
    const gone = () => refused.current.has(from + "|" + span);
    if (gone()) return;
    setParts((old) => {
      const prev = old[key];
      return { ...old, [key]: offset && prev?.status === "ready" ? { ...prev, reading: true } : { status: "loading" } };
    });
    try {
      const piece = await api<{ text?: string; next?: number | null; total?: number; truncated?: boolean; withheld?: WithheldReason }>(
        from + "&span=" + encodeURIComponent(span) + "&part=" + part + "&offset=" + offset);
      if (stale() || gone()) return;
      const next = piece.next ?? null;
      setParts((old) => {
        if (old[key]?.status === "gone") return old;
        if (piece.withheld) return { ...old, [key]: { status: "withheld", reason: piece.withheld } };
        const prev = old[key];
        const text = (offset && prev?.status === "ready" ? prev.text : "") + (piece.text ?? "");
        return { ...old, [key]: { status: "ready", text, next, total: piece.total ?? text.length, truncated: !!piece.truncated } };
      });
      // A part small enough to show whole is read through; a larger one waits to be asked for.
      if (!piece.withheld && next !== null && (piece.total ?? 0) <= AUTO_READ) await readPart(span, part, next);
    } catch (e) {
      if (stale()) return;
      if (e instanceof ApiError && e.status === 401) return onExpired();
      // Refused, not failed: the step's words may no longer be shown here, so all of it that was read goes.
      // The summary is read again at once, so other steps and the round's JSON follow now, and the card can give the reason.
      if (e instanceof ApiError && (e.status === 403 || e.status === 404)) {
        refused.current.add(from + "|" + span);
        setParts((old) => ({ ...old, [partKey(span, "input")]: { status: "gone" }, [partKey(span, "output")]: { status: "gone" } }));
        return refreshTechnical();
      }
      if (gone()) return;
      setParts((old) => {
        const prev = old[key];
        return { ...old, [key]: offset && prev?.status === "ready" ? { ...prev, reading: false } : { status: "error" } };
      });
    }
  }
  const now = Date.now();
  const rows = useMemo(() => (technical ? traceRows(technical, now) : undefined), [technical, now]);
  const order = rows ? [rows.round, ...rows.leaves] : [];
  const firstFailed = rows?.leaves.find((row) => row.failed);
  // A round with a failed step opens on the first one; otherwise on its first model call.
  const fallback = firstFailed ?? rows?.leaves.find((row) => row.kind === "model") ?? rows?.leaves[0] ?? rows?.round;
  const current = order.find((row) => row.id === selected) ?? fallback;
  const at = current ? order.indexOf(current) : -1;
  useEffect(() => { if (technical) root.current?.focus({ preventScroll: true }); }, [!!technical]);
  // A step is always shown where it is chosen: choosing one inside the folded round opens the round.
  const choose = (id: string) => {
    if (id !== ROOT) fold(false);
    select(id);
  };
  useEffect(() => {
    if (folded && current && current.id !== ROOT) fold(false);
  }, [folded, current?.id]);
  // The chosen row is brought into view whenever it or the list changes, including when the list
  // comes back on a narrow screen after the selection moved while 这一步 was showing.
  useEffect(() => {
    document.querySelector('[data-trace-row="' + current?.id + '"]')?.scrollIntoView?.({ block: "nearest" });
  }, [current?.id, folded, pane]);

  // A part the newest summary no longer offers, or a step it now withholds, keeps nothing that was read.
  useEffect(() => {
    if (!technical || !base) return;
    const drop = Object.keys(parts).filter((key) => {
      const at = key.lastIndexOf(":"), span = key.slice(0, at), part = key.slice(at + 1) as PartName;
      const detail = technical.steps.find((s) => s.span_id === span)?.detail;
      return parts[key].status !== "gone" && (!detail || !!detail.withheld || !detail[part]);
    });
    if (drop.length) setStore((old) => old.base !== base ? old
      : { base, parts: Object.fromEntries(Object.entries(old.parts).filter(([key]) => !drop.includes(key))) });
  }, [technical, base, parts]);
  const opened = current?.step;
  useEffect(() => {
    const detail = opened?.detail;
    if (!opened || !detail || detail.withheld) return;
    for (const part of ["input", "output"] as const)
      if (detail[part] && !parts[partKey(opened.span_id, part)]) void readPart(opened.span_id, part);
  }, [opened?.span_id, !!opened?.detail, !!opened?.detail?.input, !!opened?.detail?.output, !!opened?.detail?.withheld, base]);
  const more = (part: PartName) => {
    if (!opened) return;
    const state = parts[partKey(opened.span_id, part)];
    if (state?.status === "ready" && state.next !== null) void readPart(opened.span_id, part, state.next);
    else if (state?.status !== "ready") void readPart(opened.span_id, part);
  };

  const go = (step: number) => {
    const next = order[Math.min(order.length - 1, Math.max(0, at + step))];
    if (next) choose(next.id);
  };
  const keys = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.nativeEvent.isComposing) return;
    const target = event.target as HTMLElement;
    if (target.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"], [role="dialog"], [role="alertdialog"], [role="menu"]')) return;
    if (event.key === "j" || event.key === "J") { event.preventDefault(); go(1); }
    if (event.key === "k" || event.key === "K") { event.preventDefault(); go(-1); }
  };
  async function copy(text: string, done: string) {
    try {
      await navigator.clipboard.writeText(text);
      setNotice(done);
    } catch {
      setNotice("无法自动复制，请手动选择。");
    }
  }
  const pick = (row: TraceRow) => {
    if (row.id === ROOT && current?.id === ROOT) fold((value) => !value);
    else choose(row.id);
    setPane("step");
  };

  const unavailable = status === 404 || (panel && !panel.technical_detail);
  // The full layout says what was copied beside its other copy actions; with nothing laid out, it is said in the bar.
  const bar = (empty: boolean) => <>
    <Action className="trace-back" onClick={back}><WorkbenchIcon name="back" />返回</Action>
    <span className="trace-bar-title">详情</span>
    {panel?.title && <span className="trace-bar-context">{panel.title}</span>}
    <span className="trace-bar-fill" />
    {empty && <span role="status" className="trace-notice">{notice}</span>}
    {firstFailed && <Button onClick={() => { choose(firstFailed.id); setPane("step"); }}>跳到出错的一步</Button>}
    <Button onClick={() => void copy(location.href, "链接已复制。")}>复制链接</Button>
  </>;
  if (error || unavailable || technicalError || !panel || !technical || !rows) {
    const text = unavailable ? "这一轮没有可看的技术细节。" : error || technicalError ? "暂时无法读取技术细节。" : "正在读取技术细节…";
    return <TraceEmpty bar={bar(true)} text={text} />;
  }

  const conclusion = verdict(panel);
  const level = panel.outcome === "partial" || panel.outcome === "incomplete" ? "unsure" : runStatus(panel.outcome).level;
  const usage = technical.steps.reduce((sum, s) => ({ input: sum.input + (s.detail?.input_tokens ?? 0), output: sum.output + (s.detail?.output_tokens ?? 0) }), { input: 0, output: 0 });
  const totals = ["共 " + seconds(rows.total), usage.input || usage.output ? "输入 " + count(usage.input) + " / 输出 " + count(usage.output) + " token" : ""].filter(Boolean).join(" · ");
  const place = (row: TraceRow) => ({
    left: ((row.start - rows.start) / rows.total * 100).toFixed(2) + "%",
    width: Math.max(0.6, (row.end - row.start) / rows.total * 100).toFixed(2) + "%",
  });
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => seconds(rows.total * f).replace(/\.0+s$/, "s"));
  const visible = folded ? [rows.round] : [rows.round, ...rows.leaves];
  const exportJson = () => JSON.stringify({ turn_id: panel.turn_id, trace_id: panel.root_trace_id, scope: technical.scope, outcome: technical.outcome,
    reason_code: technical.reason_code, started_at: technical.started_at, ended_at: technical.ended_at,
    steps: technical.steps.map((s) => withContent(s, parts)), deliveries: technical.deliveries }, null, 2);

  const list = <>
    <div className="trace-grid trace-head" aria-hidden="true">
      <span>步骤</span>
      <span className="trace-axis">{ticks.map((tick, i) => <span key={i}>{tick}</span>)}</span>
      <span>耗时</span><span>占全程</span>
    </div>
    <div role="listbox" aria-label="步骤" className="trace-steps">
      {visible.map((row) => (
        <Action key={row.id} role="option" data-trace-row={row.id} aria-selected={current?.id === row.id}
          className="trace-grid trace-row" data-level={row.id === ROOT ? 0 : 1} onClick={() => pick(row)}>
          <span className="trace-step-name">
            <span className="trace-title">
              {row.id === ROOT && <span className="trace-chevron" aria-hidden="true">{folded ? "▸" : "▾"}</span>}
              <span>{row.label}</span>
              {row.failed && <span role="img" aria-label="失败"><StatusMark level="fail" /></span>}
            </span>
            {row.sub && <small>{row.sub}</small>}
          </span>
          <span className="trace-lane">
            <StatusBar className="trace-fill" kind={row.kind} level={row.failed ? "fail" : undefined} style={place(row)} />
          </span>
          <span className="trace-num">{row.open ? "进行中" : seconds(row.end - row.start)}</span>
          <span className="trace-num trace-share">{row.pct}</span>
        </Action>
      ))}
    </div>
    <div className="trace-legend">
      <span><StatusBar kind="round" />整段（含下面的步骤，不计占比）</span>
      <span><StatusBar kind="model" />模型</span>
      <span><StatusBar kind="tool" />工具和收发</span>
      <span><StatusBar level="fail" />失败</span>
    </div>
  </>;

  const step = current?.step;
  const fields: [string, string][] = !current ? [] : step ? [
    ["开始", clock(step.started_at)],
    ["耗时", step.ended_at === null ? "进行中" : seconds(step.ended_at - step.started_at)],
    ...(step.detail?.model ? [["模型", step.detail.model] as [string, string]] : []),
    ...(step.detail?.input_tokens !== undefined && step.detail.output_tokens !== undefined
      ? [["token", "输入 " + count(step.detail.input_tokens) + " · 输出 " + count(step.detail.output_tokens)] as [string, string]] : []),
    ["span", (step.detail_hidden ? step.title + " · " : "") + step.span_id],
  ] : [
    ["开始", clock(rows.start)],
    ["耗时", technical.ended_at === null ? "进行中" : seconds(rows.total)],
    ["自身耗时", seconds(rows.own)],
    ["步骤", rows.leaves.length + " 步"],
    ...(panel.root_trace_id ? [["trace", panel.root_trace_id] as [string, string]] : []),
  ];
  const title = current ? current.label + (current.ordinal && rows.leaves.filter((r) => r.kind === "model").length > 1 ? " · 第 " + current.ordinal + " 次" : "") : "";
  const inspector = current && <>
    <div className="trace-inspector-head">
      <div className="trace-inspector-title">
        <h2>{title}</h2>
        {current.failed && <StatusWord level="fail">失败</StatusWord>}
        <span className="trace-bar-fill" />
        <IconButton label="上一步" shortcut="K" disabled={at <= 0} onClick={() => go(-1)}><WorkbenchIcon name="previous" /></IconButton>
        <IconButton label="下一步" shortcut="J" disabled={at >= order.length - 1} onClick={() => go(1)}><WorkbenchIcon name="next" /></IconButton>
      </div>
      {current.sub && <p>{current.sub}</p>}
    </div>
    <div className="trace-inspector-body">
      {step && !step.detail_hidden && step.summary && step.state === "problem" && (
        <section className="trace-problem"><strong>{step.summary}</strong></section>
      )}
      {step && <StepContent step={step} parts={parts} more={more} copy={(text, done) => void copy(text, done)} />}
      <section className="trace-fields" aria-label="基本信息">
        <h3>基本信息</h3>
        <dl>{fields.map(([key, value]) => <div key={key}><dt>{key}</dt><dd>{value}</dd></div>)}</dl>
      </section>
      {step && step.kind !== "io" && step.detail && <p className="trace-note">
        原文不写在 span 上，打开这一步时按你现在的权限去读。答复只发给了某一个人、用到的消息后来被撤回或改过、这一轮没有正常结束，或者原文过了保留期，这里只写原因。
      </p>}
    </div>
  </>;

  return (
    <TraceLayout rootRef={root} onKeyDown={keys} bar={bar(false)} pane={pane} onPane={setPane} listLabel="链路" inspectorLabel="这一步"
      headline={<StatusWord level={level}>{conclusion.label}</StatusWord>}
      summary={<>{conclusion.outcome}{totals && <span className="trace-totals">{totals}</span>}</>}
      meta={<div className="trace-id">
        {panel.root_trace_id && <><span>trace</span><code>{panel.root_trace_id}</code>
          <Action className="trace-copy" onClick={() => void copy(panel.root_trace_id!, "trace ID 已复制。")}>复制 ID</Action></>}
        <span className="trace-bar-fill" />
        <span role="status" className="trace-notice">{notice}</span>
        <Button onClick={() => void copy(exportJson(), "整轮 JSON 已复制。")}>复制整轮 JSON</Button>
      </div>}
      list={list} inspector={inspector} />
  );
}
