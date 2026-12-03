import { useEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  Check,
  ChevronLeft,
  ChevronRight,
  MessageSquare,
  FileText,
  UserRound,
} from "lucide-react";
import { Prose } from "./Prose";
import { WorkTimeline } from "./WorkTimeline";
import { Slider, Tabs } from "radix-ui";
import { timeOf, workOrder, type WorkSummary, type Step, type WorkDetail } from "./work";

function Sections({ label, items }: { label: string; items: string[] }) {
  return (
    <Tabs.List className="tabs" aria-label={label}>
      {items.map((item) => (
        <Tabs.Trigger key={item} value={item}>
          {item}
        </Tabs.Trigger>
      ))}
    </Tabs.List>
  );
}

function Evidence({ step, tab }: { step?: Step; tab: string }) {
  const [file, chooseFile] = useState(0);
  if (!step) return <p className="empty">还没有步骤记录。</p>;
  if (tab === "步骤")
    return (
      <section className="evidence">
        <div className="evidence-heading">
          <FileText size={15} aria-hidden="true" />
          <h3>{step.label}</h3>
          <small>
            {step.actor} · {timeOf(step.at)}
          </small>
        </div>
        <div className="evidence-paper">
          {step.actor === "你" ? (
            <p className="preserve">{step.text}</p>
          ) : (
            <Prose text={step.text || "这一步没有详细记录。"} />
          )}
        </div>
      </section>
    );
  if (tab === "改动") {
    const files = step.changes ?? [];
    if (!files.length) return <p className="empty">这一步没有可查看的文件改动。</p>;
    const selected = files[file] ?? files[0];
    return (
      <section className="evidence">
        <h3>{files.length} 个文件</h3>
        <div className="file-list">
          {files.map((f, i) => (
            <button key={f.path} aria-pressed={f === selected} onClick={() => chooseFile(i)}>
              {f.path}
            </button>
          ))}
        </div>
        <pre className="diff" aria-label={selected.path}>
          {selected.diff.split("\n").map((line, i) => (
            <span
              key={i}
              className={line.startsWith("+") ? "add" : line.startsWith("-") ? "remove" : undefined}
            >
              {line || " "}
              {"\n"}
            </span>
          ))}
        </pre>
      </section>
    );
  }
  const rows = tab === "计划" ? step.plan : step.outputs;
  return rows?.length ? (
    <ul className="evidence">
      {rows.map((row, i) => (
        <li key={i}>{row}</li>
      ))}
    </ul>
  ) : (
    <p className="empty">这一步还没有{tab}记录。</p>
  );
}

function Bench({
  tab,
  setTab,
  steps,
  position,
  seek,
  live,
  following,
  follow,
}: {
  steps: Step[];
  tab: string;
  setTab: (tab: string) => void;
  position: number;
  seek: (i: number) => void;
  live: boolean;
  following: boolean;
  follow: () => void;
}) {
  const dragStart = useRef(0);
  const tabs = ["步骤", "改动", "计划", "产出"];
  return (
    <aside className="bench" aria-label="工作台">
      <Tabs.Root className="bench-tabs" value={tab} onValueChange={setTab}>
        <Sections label="工作台" items={tabs} />
        {tabs.map((name) => (
          <Tabs.Content className="bench-body" value={name} key={name}>
            <Evidence key={steps[position]?.id} tab={name} step={steps[position]} />
          </Tabs.Content>
        ))}
      </Tabs.Root>
      {steps.length > 0 && (
        <footer className="scrubber">
          <button aria-label="上一步" disabled={position === 0} onClick={() => seek(position - 1)}>
            <ChevronLeft size={15} aria-hidden="true" />
          </button>
          <span>
            {position + 1} / {steps.length}
          </span>
          <button
            aria-label="下一步"
            disabled={position >= steps.length - 1}
            onClick={() => seek(position + 1)}
          >
            <ChevronRight size={15} aria-hidden="true" />
          </button>
          {steps.length > 1 && (
            <Slider.Root
              className="slider"
              min={0}
              max={steps.length - 1}
              value={[position]}
              onValueChange={([i]) => seek(i)}
              onPointerDownCapture={() => {
                dragStart.current = position;
              }}
              onPointerCancel={() => seek(dragStart.current)}
            >
              <Slider.Track className="step-segments" aria-hidden="true">
                {steps.map((step, i) => (
                  <span key={step.id} data-selected={position === i} />
                ))}
              </Slider.Track>
              <Slider.Thumb
                aria-label="查看步骤"
                aria-valuetext={`第 ${position + 1} 步，共 ${steps.length} 步，${steps[position]?.label}`}
              />
            </Slider.Root>
          )}
          {live && (
            <button aria-pressed={following} onClick={follow}>
              跟随最新
            </button>
          )}
        </footer>
      )}
    </aside>
  );
}

function Decision({
  decision,
  submit,
}: {
  decision: NonNullable<WorkDetail["decision"]>;
  submit: (id: string, option: string) => Promise<void>;
}) {
  const [choice, setChoice] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef(false);
  async function confirm() {
    if (!choice || pending.current) return;
    pending.current = true;
    setSending(true);
    setError("");
    try {
      await submit(decision.id, choice);
    } catch (e) {
      setError(e instanceof Error ? e.message : "提交失败，请重试。");
    } finally {
      pending.current = false;
      setSending(false);
    }
  }
  return (
    <section
      className="decision"
      aria-label="需要你决定"
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing || e.altKey || e.ctrlKey || e.metaKey || e.repeat || sending)
          return;
        const opt = decision.options.find((o) => o.key.toLowerCase() === e.key.toLowerCase());
        if (opt) {
          e.preventDefault();
          setChoice(opt.id);
        }
        if (e.key === "Enter") {
          e.preventDefault();
          void confirm();
        }
      }}
    >
      <span className="badge">需要你决定</span>
      <h3 className="preserve">{decision.question}</h3>
      <div>
        {decision.options.map((o) => (
          <button
            key={o.id}
            disabled={sending}
            aria-pressed={choice === o.id}
            onClick={() => setChoice(o.id)}
          >
            <kbd>{o.key}</kbd>
            <span>
              <strong>{o.label}</strong>
              <small>{o.consequence}</small>
            </span>
          </button>
        ))}
      </div>
      <footer>
        <small>按字母选中，Enter 确认</small>
        <button className="primary" disabled={!choice || sending} onClick={() => void confirm()}>
          {sending ? "提交中…" : "确认"}
        </button>
      </footer>
      {error && <p role="alert">{error}</p>}
    </section>
  );
}

export function WorkPage({
  work,
  all,
  chat,
  submit,
  composer,
}: {
  work: WorkDetail;
  all: () => void;
  chat: () => void;
  submit: (id: string, option: string) => Promise<void>;
  composer?: React.ReactNode;
}) {
  const [tab, setTab] = useState("过程");
  const [evidenceTab, setEvidenceTab] = useState("步骤");
  const [compact, setCompact] = useState(() => matchMedia("(max-width:1100px)").matches);
  useEffect(() => {
    const width = matchMedia("(max-width:1100px)");
    const update = () => setCompact(width.matches);
    width.addEventListener("change", update);
    update();
    return () => width.removeEventListener("change", update);
  }, []);
  const view = !compact && tab === "工作台" ? "过程" : tab;
  const [picked, pick] = useState<string | null>(null);
  const last = Math.max(0, work.steps.length - 1);
  const exact = work.steps.findIndex((s) => s.id === picked);
  const pos = exact < 0 ? last : exact;
  const timeline = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const split = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = timeline.current;
    if (el && work.canAdd && !picked && pinned.current) el.scrollTop = el.scrollHeight;
  }, [work.steps.at(-1)?.id, work.canAdd, picked]);
  const seek = (i: number) => pick(work.steps[i]?.id ?? null);
  function inspect(i: number) {
    seek(i);
    setEvidenceTab("步骤");
    if (compact) {
      setTab("工作台");
      requestAnimationFrame(() => {
        split.current
          ?.querySelector<HTMLElement>('.bench [role="tab"][aria-selected="true"]')
          ?.focus({ preventScroll: true });
      });
    }
  }
  return (
    <Tabs.Root className="work-page" value={view} onValueChange={setTab}>
      <header className="work-head">
        <div className="title-row">
          <button className="work-crumb" onClick={all} aria-label="全部工作">
            <ArrowLeft size={16} />
            <span>工作</span>
          </button>
          <span className="crumb-divider" aria-hidden="true">
            /
          </span>
          <h1 title={work.title}>{work.title}</h1>
          <span className="badge work-state" data-state={work.state}>
            {work.state === "已完成" && <Check size={12} aria-hidden="true" />}
            {work.state}
          </span>
          <button className="to-chat" onClick={chat} aria-label="回到对话" title="回到对话">
            <MessageSquare size={14} aria-hidden="true" />
            <span>回到对话</span>
          </button>
        </div>
        <div className="meta-row">
          <Sections
            label="工作详情"
            items={compact ? ["过程", "工作台", "链路"] : ["过程", "链路"]}
          />
          <small className="work-meta">
            <UserRound size={13} aria-hidden="true" />
            {[work.author, work.place, work.worker, work.repository]
              .filter(Boolean)
              .join(" · ")}{" "}
            <span title={work.id}>#{work.id.slice(0, 8)}</span>
          </small>
        </div>
      </header>
      <Tabs.Content
        forceMount
        hidden={view === "链路"}
        className="work-content"
        value={view === "工作台" ? "工作台" : "过程"}
      >
        <div className="work-split" ref={split} data-pane={view}>
          <section className="process" aria-label="过程">
            <div
              className="timeline"
              ref={timeline}
              onScroll={(e) => {
                const el = e.currentTarget;
                pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 64;
              }}
            >
              <div className="request">
                <small>
                  {work.author}在{work.place}交代{" "}
                  {work.createdAt && <time>· {timeOf(work.createdAt)}</time>}
                </small>
                <p>{work.request}</p>
              </div>
              <WorkTimeline compact={compact} steps={work.steps} active={pos} select={inspect} />
            </div>
            {work.decision && (
              <Decision key={work.decision.id} decision={work.decision} submit={submit} />
            )}
            {composer}
            {work.state === "已完成" && (
              <footer className="work-ended">
                做完了。要接着做，<button onClick={chat}>回到对话</button>。
              </footer>
            )}
          </section>
          <Bench
            tab={evidenceTab}
            setTab={setEvidenceTab}
            steps={work.steps}
            position={pos}
            seek={seek}
            live={work.canAdd}
            following={picked === null}
            follow={() => (picked === null ? seek(pos) : pick(null))}
          />
        </div>
      </Tabs.Content>
      <Tabs.Content value="链路" className="trace">
        <h2>链路</h2>
        {!work.trace?.length ? (
          <p className="empty">这件工作没有可查看的链路记录。</p>
        ) : (
          <ol>
            {work.trace.map((span) => (
              <li key={span.id}>
                <strong>{span.name}</strong>
                <small>
                  {span.duration} ms · {span.state}
                </small>
              </li>
            ))}
          </ol>
        )}
      </Tabs.Content>
    </Tabs.Root>
  );
}

export function WorkList({
  rows,
  user,
  allowAll,
  open,
}: {
  rows: WorkSummary[];
  user: string;
  allowAll: boolean;
  open: (id: string) => void;
}) {
  const [mine, setMine] = useState(true);
  const [source, setSource] = useState("");
  const [author, setAuthor] = useState("");
  const eligible = workOrder(rows).filter((w) => !mine || w.author === user || w.needsMe);
  const visible = eligible.filter(
    (w) => (!source || w.place === source) && (!author || w.author === author),
  );
  return (
    <section className="work-list">
      <h1>全部工作</h1>
      <div className="filters">
        <div className="seg" role="group" aria-label="工作范围">
          <button
            aria-pressed={mine}
            onClick={() => {
              setMine(true);
              setSource("");
              setAuthor("");
            }}
          >
            与我有关
          </button>
          {allowAll && (
            <button aria-pressed={!mine} onClick={() => setMine(false)}>
              全部
            </button>
          )}
        </div>
        {[
          { label: "来源", value: source, change: setSource, values: eligible.map((w) => w.place) },
          {
            label: "发起人",
            value: author,
            change: setAuthor,
            values: eligible.map((w) => w.author),
          },
        ].map((f) => (
          <label key={f.label}>
            {f.label}{" "}
            <select value={f.value} onChange={(e) => f.change(e.target.value)}>
              <option value="">全部</option>
              {[...new Set(f.values)].map((v) => (
                <option key={v}>{v}</option>
              ))}
            </select>
          </label>
        ))}
      </div>
      {visible.length ? (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                {["工作", "状态", "发起人", "来源", "最近更新"].map((h) => (
                  <th key={h}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {visible.map((w) => (
                <tr key={w.id}>
                  <td>
                    <button onClick={() => open(w.id)}>{w.title}</button>
                  </td>
                  <td className={w.needsMe ? "attention" : ""}>{w.state}</td>
                  <td>{w.author}</td>
                  <td>{w.place}</td>
                  <td>{timeOf(w.updatedAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="empty">
          {rows.length ? "没有符合条件的工作。" : "还没有工作。在对话里交给它第一件事。"}
        </p>
      )}
    </section>
  );
}
