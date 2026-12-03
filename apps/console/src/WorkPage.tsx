import { useEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  MessageSquare,
  FileText,
  UserRound,
} from "lucide-react";
import { Prose } from "./Prose";
import { EmptyState } from "./components/EmptyState";
import { WorkStatus } from "./components/WorkStatus";
import { IconButton } from "./components/IconButton";
import { SectionTabs } from "./components/SectionTabs";
import { TraceView } from "./components/TraceView";
import { WorkTimeline } from "./WorkTimeline";
import { Slider, Tabs } from "radix-ui";
import {
  updatedLabel,
  timeOf,
  WORK_PAGE_SIZE,
  type WorkSummary,
  type Step,
  type WorkDetail,
} from "./work";

const evidenceTabs = [
  { value: "步骤" },
  { value: "改动", field: "changes", unavailable: "此步骤没有文件改动" },
  { value: "计划", field: "plan", unavailable: "此步骤没有计划记录" },
  { value: "产出", field: "outputs", unavailable: "此步骤没有产出记录" },
] as const;

function evidenceFor(step?: Step) {
  return evidenceTabs.map((item) => ({
    value: item.value,
    unavailable: "field" in item && !step?.[item.field]?.length ? item.unavailable : undefined,
  }));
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
  const tabs = evidenceFor(steps[position]);
  const current = tabs.some((item) => item.value === tab && !item.unavailable) ? tab : "步骤";
  return (
    <aside className="bench" aria-label="工作台">
      <Tabs.Root className="bench-tabs" value={current} onValueChange={setTab}>
        <SectionTabs label="工作台" items={tabs} />
        {tabs.map(({ value: name }) => (
          <Tabs.Content className="bench-body" value={name} key={name}>
            <Evidence key={steps[position]?.id} tab={name} step={steps[position]} />
          </Tabs.Content>
        ))}
      </Tabs.Root>
      {steps.length > 0 && (
        <footer className="scrubber">
          <IconButton label="上一步" disabled={position === 0} onClick={() => seek(position - 1)}>
            <ChevronLeft size={15} aria-hidden="true" />
          </IconButton>
          <span>
            {position + 1} / {steps.length}
          </span>
          <IconButton
            label="下一步"
            disabled={position >= steps.length - 1}
            onClick={() => seek(position + 1)}
          >
            <ChevronRight size={15} aria-hidden="true" />
          </IconButton>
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
          e.currentTarget.focus();
        }
        if (e.key === "Enter" && e.target === e.currentTarget) {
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
  pane,
  selectPane,
}: {
  pane: string;
  selectPane: (value: string) => void;
  work: WorkDetail;
  all: () => void;
  chat: () => void;
  submit: (id: string, option: string) => Promise<void>;
  composer?: React.ReactNode;
}) {
  const [evidenceTab, setEvidenceTab] = useState("步骤");
  const [compact, setCompact] = useState(() => matchMedia("(max-width:1100px)").matches);
  useEffect(() => {
    const width = matchMedia("(max-width:1100px)");
    const update = () => setCompact(width.matches);
    width.addEventListener("change", update);
    update();
    return () => width.removeEventListener("change", update);
  }, []);
  const view = !compact && pane === "工作台" ? "过程" : pane;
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
      selectPane("工作台");
      requestAnimationFrame(() => {
        split.current
          ?.querySelector<HTMLElement>('.bench [role="tab"][aria-selected="true"]')
          ?.focus({ preventScroll: true });
      });
    }
  }
  return (
    <Tabs.Root className="work-page" value={view} onValueChange={selectPane}>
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
          <WorkStatus work={work} variant="badge" />
          <button className="to-chat" onClick={chat} aria-label="回到对话" title="回到对话">
            <MessageSquare size={14} aria-hidden="true" />
            <span>回到对话</span>
          </button>
        </div>
        <div className="meta-row">
          <SectionTabs
            label="工作详情"
            items={(compact ? ["过程", "工作台", "链路"] : ["过程", "链路"]).map((value) => ({
              value,
            }))}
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
        <TraceView spans={work.trace ?? []} />
      </Tabs.Content>
    </Tabs.Root>
  );
}

export function WorkList({
  rows,
  page,
  changePage,
  open,
  chat,
}: {
  rows: WorkSummary[];
  chat: () => void;
  page: number;
  changePage: (page: number) => void;
  open: (id: string) => void;
}) {
  const pages = Math.ceil(rows.length / WORK_PAGE_SIZE);
  const current = Math.min(page, Math.max(0, pages - 1));
  const start = current * WORK_PAGE_SIZE;
  return (
    <section className="work-list">
      <h1>全部工作</h1>
      <p className="list-scope">
        与我有关 <span>{rows.length}</span>
      </p>
      {rows.length ? (
        <div className="table-wrap">
          <table aria-label="与我有关的工作">
            <thead>
              <tr>
                {["工作", "状态", "发起人", "来源", "最近更新"].map((h) => (
                  <th key={h} scope="col">
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.slice(start, start + WORK_PAGE_SIZE).map((w) => (
                <tr key={w.id}>
                  <td className="work-name">
                    <a
                      href={location.pathname.replace(/\/$/, "") + "/" + w.id}
                      onClick={(e) => {
                        if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
                        e.preventDefault();
                        open(w.id);
                      }}
                    >
                      {w.title}
                    </a>
                    <small className="work-worker">{w.worker}</small>
                  </td>
                  <td className="work-status">
                    <WorkStatus work={w} />
                  </td>
                  <td className="work-author">{w.author}</td>
                  <td className="work-place">{w.place}</td>
                  <td className="work-updated">
                    <time
                      dateTime={new Date(w.updatedAt).toISOString()}
                      title={new Date(w.updatedAt).toLocaleString("zh-CN")}
                    >
                      {updatedLabel(w.updatedAt)}
                    </time>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <EmptyState
          icon={<MessageSquare size={20} />}
          title="还没有工作"
          description="在对话里，把第一件事交给它。"
          action={
            <button className="secondary" onClick={chat}>
              去对话
            </button>
          }
        />
      )}
      {pages > 1 && (
        <nav className="list-pager" aria-label="工作分页">
          <IconButton disabled={!current} onClick={() => changePage(current - 1)} label="上一页">
            <ChevronLeft size={16} />
          </IconButton>
          <span>
            {current + 1} / {pages}
          </span>
          <IconButton
            disabled={current + 1 >= pages}
            onClick={() => changePage(current + 1)}
            label="下一页"
          >
            <ChevronRight size={16} />
          </IconButton>
        </nav>
      )}
    </section>
  );
}
