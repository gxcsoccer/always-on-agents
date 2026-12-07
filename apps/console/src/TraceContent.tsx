import { useState, type ReactNode } from "react";
import type { PanelStep, WithheldReason } from "../../../src/run-panel";
import { Action, Button, Disclosure } from "./ui";

export type PartName = "input" | "output";
/** One step's input or output as far as it has been read: the server hands it out a piece at a time. */
export type PartState =
  | { status: "loading" }
  | { status: "ready"; text: string; next: number | null; total: number; truncated: boolean; reading?: boolean }
  | { status: "withheld"; reason: WithheldReason }
  // The server refused a later read (403 or 404): what had been read is dropped, not kept on show.
  | { status: "gone" }
  | { status: "error" };
export type Parts = Record<string, PartState>;
export const partKey = (span: string, part: PartName) => span + ":" + part;

/** One sentence for each reason a step's words are not shown, as the trace's spec words them. */
export const withheldText: Record<WithheldReason, string> = {
  outside: "这一步用到了按授权读到的文件或仓库内容，这些内容不留在 trace 里。有权限的人请到原文件查看。",
  history: "这一步读回了这里的聊天记录，记录里的原文不在 trace 里再显示一遍。",
  personal: "这一步是以某一个人的名义做的，这里有好几个人，原文不在这里显示。",
  recalled: "用到的消息后来被撤回或改过，原文不再显示。",
  private: "答复只发给了某一个人，原文不在这里显示。",
  unsettled: "这一轮没有正常结束，原文不显示。",
};

/** When a part can no longer be read from here, though the summary did not say why. */
export const goneText = "这一步的原文现在读不到了：可能是查看权限变了，或者内容已经撤回。";

const count = (n: number) => n.toLocaleString("zh-CN");
const PROMPT_STEP = 2000;
const ITEM_LIMIT = 1200;

type Line = { who: string; text: string; dim?: boolean; now?: boolean };
type Call = { kind: string; name: string; rows: { k: string; v: string; code?: boolean }[] };

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
function parse(text: string): unknown {
  try { return JSON.parse(text); } catch { return undefined; }
}
/** Text of a message's content, whether a plain string or a list of text parts. */
function words(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => {
    const p = record(part);
    return typeof p?.text === "string" ? p.text : p?.type ? "[" + String(p.type) + "]" : "";
  }).filter(Boolean).join("\n");
}
const pretty = (text: string) => {
  const value = parse(text);
  return value === undefined ? text : typeof value === "string" ? value : JSON.stringify(value, null, 2);
};
function argumentRows(raw: unknown): Call["rows"] {
  const value = typeof raw === "string" ? parse(raw) ?? raw : raw;
  const args = record(value);
  if (!args) return typeof value === "string" && value && value !== "{}" ? [{ k: "参数", v: value, code: true }] : [];
  return Object.entries(args).map(([k, v]) => typeof v === "string" ? { k, v } : { k, v: JSON.stringify(v, null, 2), code: true });
}

/** One event the model heard, as its line reads: "[time] message from … (…): words", then "(ref m1)". Shown as who and
 * when, then the words; any other line is shown as it is. */
const envelope = /^\[(\d{4}-\d\d-\d\dT[\d:.]+Z)\] [^\n]*?\): ([\s\S]*?)(?:\n\s*\(ref [^)\n]+\))?$/;
function heard(text: string): Line {
  const match = envelope.exec(text);
  // Several events heard at once stay as they are; a bracket in someone's own words does not count.
  if (!match || /\n\[\d{4}-\d\d-\d\dT/.test(text)) return { who: "用户", text };
  const at = new Date(match[1]);
  const two = (n: number) => String(n).padStart(2, "0");
  return { who: "用户 " + two(at.getHours()) + ":" + two(at.getMinutes()), text: match[2] };
}

/** What a model call was given, read from the request the step kept. */
export function modelInput(text: string) {
  const request = record(parse(text));
  if (!request) return null;
  const input = typeof request.input === "string" ? [{ role: "user", content: request.input }] : Array.isArray(request.input) ? request.input : [];
  const lines: Line[] = [];
  for (const item of input) {
    const it = record(item);
    if (!it) continue;
    const type = typeof it.type === "string" ? it.type : "message";
    if (type === "function_call") lines.push({ who: "调用工具", text: String(it.name ?? "") + " " + String(it.arguments ?? ""), dim: true });
    else if (type === "function_call_output") lines.push({ who: "工具结果", text: words(it.output) || String(it.output ?? ""), dim: true });
    else if (type === "message") {
      const text = words(it.content);
      if (!text) continue;
      if (it.role === "user") lines.push(heard(text));
      else lines.push({ who: it.role === "assistant" ? "答复" : "系统", text });
    } else if (type !== "reasoning") lines.push({ who: type, text: JSON.stringify(it), dim: true });
  }
  const last = lines.map((line) => line.who.startsWith("用户")).lastIndexOf(true);
  if (last >= 0) lines[last] = { ...lines[last], now: true };
  const tools = (Array.isArray(request.tools) ? request.tools : []).map((tool) => {
    const t = record(tool);
    return String(t?.name ?? record(t?.function)?.name ?? t?.type ?? "");
  }).filter(Boolean);
  return { instructions: typeof request.instructions === "string" ? request.instructions : "", tools, lines };
}

/** What a model call decided: each tool it called, with its arguments, or what it answered. */
export function modelOutput(text: string): Call[] | null {
  const value = parse(text);
  const items = Array.isArray(value) ? value : record(value) && Array.isArray(record(value)!.output) ? record(value)!.output as unknown[] : null;
  if (!items) return null;
  const calls: Call[] = [];
  for (const item of items) {
    const it = record(item);
    if (!it || it.type === "reasoning") continue;
    if (it.type === "function_call") calls.push({ kind: "调用工具", name: String(it.name ?? ""), rows: argumentRows(it.arguments) });
    else if (it.type === "message") {
      const said = words(it.content);
      if (said) calls.push({ kind: "回答", name: "", rows: [{ k: "内容", v: said }] });
    } else calls.push({ kind: String(it.type ?? "输出"), name: "", rows: [{ k: "内容", v: JSON.stringify(it, null, 2), code: true }] });
  }
  return calls.length ? calls : [{ kind: "回答", name: "（空）", rows: [{ k: "结果", v: "没有输出内容。" }] }];
}

/** A tool call's arguments and what came back. */
export function toolCall(input: string | null, output: string | null): Call {
  const request = input === null ? null : record(parse(input));
  const rows = request ? argumentRows(request.arguments) : input ? [{ k: "参数", v: input, code: true }] : [];
  if (output !== null) rows.push({ k: "结果", v: pretty(output), code: parse(output) !== undefined && typeof parse(output) !== "string" });
  return { kind: "调用工具", name: request ? String(request.tool ?? "") : "", rows };
}

const clip = (text: string, limit = ITEM_LIMIT) => text.length > limit ? text.slice(0, limit) + "…" : text;

function CallCard({ calls }: { calls: Call[] }) {
  return <div className="trace-card">
    {calls.map((call, i) => <div key={i} className="trace-call">
      <div className="trace-call-head"><span>{call.kind}</span>{call.name && <code>{call.name}</code>}</div>
      {call.rows.length > 0 && <dl className="trace-pairs">
        {call.rows.map((row, j) => <div key={j}><dt>{row.k}</dt><dd data-code={row.code || undefined}>{clip(row.v, 4000)}</dd></div>)}
      </dl>}
    </div>)}
  </div>;
}

/** Text as it was kept, scrolling within its own frame; inside a card it takes the card's frame. */
function Raw({ text, framed = true }: { text: string; framed?: boolean }) {
  const pre = <pre className="trace-raw">{text}</pre>;
  return framed ? <div className="trace-card">{pre}</div> : pre;
}

/** A part still being read, or read only in part: what has come so far, and how to read on. */
function Progress({ state, more }: { state: PartState; more: () => void }) {
  if (state.status === "loading") return <p className="trace-note">正在读取…</p>;
  if (state.status === "error") return <p className="trace-note">暂时无法读取这部分内容。<Action className="trace-more" onClick={more}>重试</Action></p>;
  if (state.status !== "ready") return null;
  return <>
    <Raw text={state.text} />
    {state.next !== null && <p className="trace-note">已读 {count(state.text.length)} / {count(state.total)} 字。
      <Action className="trace-more" disabled={state.reading} onClick={more}>{state.reading ? "正在读取…" : "继续读取"}</Action></p>}
  </>;
}

function Prompt({ text }: { text: string }) {
  const [shown, setShown] = useState(PROMPT_STEP);
  return <div className="trace-fold"><Disclosure label={<>系统提示<small>{count(text.length)} 字</small></>}>
    <div className="trace-fold-body">
      <Raw framed={false} text={text.slice(0, shown) + (shown < text.length ? "…" : "")} />
      {shown < text.length && <Action className="trace-more" onClick={() => setShown(shown + PROMPT_STEP)}>
        再读 {count(Math.min(PROMPT_STEP, text.length - shown))} 字
      </Action>}
    </div>
  </Disclosure></div>;
}

function Section({ title, note, children }: { title: string; note?: string; children: ReactNode }) {
  return <section className="trace-section">
    <h3>{title}{note && <small>{note}</small>}</h3>
    {children}
  </section>;
}

/** The content cards for one step: the placeholder when its words are withheld, otherwise what went in and came out. */
export function StepContent({ step, parts, more, copy }: {
  step: PanelStep; parts: Parts; more: (part: PartName) => void; copy: (text: string, done: string) => void;
}) {
  const detail = step.detail;
  if (step.kind === "io" || !detail) return null;
  const input = parts[partKey(step.span_id, "input")], output = parts[partKey(step.span_id, "output")];
  const reason = detail.withheld ?? (input?.status === "withheld" ? input.reason : output?.status === "withheld" ? output.reason : undefined);
  const gone = input?.status === "gone" || output?.status === "gone";
  const label = step.kind === "model" ? "发给模型的内容 · 模型的决定" : "参数和结果";
  if (reason || gone) return <Section title={label}>
    <div className="trace-withheld" role="note">
      <strong>原文不可见</strong>
      <p>{reason ? withheldText[reason] : goneText}</p>
      <small>{step.kind === "model" ? "下面的开始时间、耗时、模型和 token 仍然照常显示。" : "下面的开始时间和耗时仍然照常显示。"}</small>
    </div>
  </Section>;
  if (!detail.input && !detail.output) return <Section title={label}>
    <p className="trace-note">这一步的原文没有留下来，或已过保留期。</p>
  </Section>;

  const done = (state?: PartState) => state?.status === "ready" && state.next === null ? state.text : null;
  // Read to its end but cut where it was kept: what is shown, and what is copied, is only the part that was kept.
  const cut = (state?: PartState) => state?.status === "ready" && state.next === null && state.truncated;
  const inText = detail.input ? done(input) : null, outText = detail.output ? done(output) : null;
  const kept = <p className="trace-note">原文超出保留上限，后面的部分没有留下。</p>;
  const copies = (inText !== null || outText !== null) && <div className="trace-copies">
    {inText !== null && <Button onClick={() => copy(inText, "输入已复制。")}>{cut(input) ? "复制已保留输入（JSON）" : "复制完整输入（JSON）"}</Button>}
    {outText !== null && <Button onClick={() => copy(outText, "输出已复制。")}>{cut(output) ? "复制已保留输出（JSON）" : "复制完整输出（JSON）"}</Button>}
  </div>;

  if (step.kind === "tool") return <>
    <Section title={label}>
      {/* What has been read shows at once; a part still being read shows its progress below it. */}
      {(inText !== null || outText !== null) && <CallCard calls={[toolCall(inText, outText)]} />}
      {detail.input && inText === null && input && <Progress state={input} more={() => more("input")} />}
      {detail.output && outText === null && output && <Progress state={output} more={() => more("output")} />}
      {(cut(input) || cut(output)) && kept}
    </Section>
    {copies}
  </>;

  const decided = outText === null ? null : modelOutput(outText);
  const given = inText === null ? null : modelInput(inText);
  const size = detail.input_tokens !== undefined
    ? "输入 " + count(detail.input_tokens) + " token" + (detail.cached_input_tokens ? " · 命中缓存 " + count(detail.cached_input_tokens) : "")
    : detail.input ? count(detail.input.chars) + " 字" : undefined;
  return <>
    {detail.output && <Section title="模型的决定">
      {decided ? <CallCard calls={decided} /> : outText !== null ? <Raw text={outText} /> : output && <Progress state={output} more={() => more("output")} />}
      {cut(output) && kept}
    </Section>}
    {detail.input && <Section title="发给模型的内容" note={size}>
      {given ? <div className="trace-card">
        {given.instructions && <Prompt text={given.instructions} />}
        {given.tools.length > 0 && <div className="trace-fold"><Disclosure label={<>可用工具<small>{given.tools.length} 个</small></>}>
          <div className="trace-fold-body"><code className="trace-tools">{given.tools.join(" · ")}</code></div>
        </Disclosure></div>}
        <div className="trace-conversation">
          <div className="trace-conversation-head"><span>对话</span><small>{given.lines.length} 条</small></div>
          <dl className="trace-pairs">
            {given.lines.map((line, i) => <div key={i} data-dim={line.dim || undefined} data-now={line.now || undefined}>
              <dt>{line.who}</dt>
              <dd>{clip(line.text)}{line.now && <p className="trace-note">这一次的请求</p>}</dd>
            </div>)}
          </dl>
        </div>
      </div> : inText !== null ? <Raw text={inText} /> : input && <Progress state={input} more={() => more("input")} />}
      {cut(input) && kept}
    </Section>}
    {copies}
  </>;
}
