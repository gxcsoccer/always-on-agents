import { AlertDialog as RadixDialog } from "radix-ui";
import { useEffect, useRef, useState, type ReactElement, type ReactNode } from "react";
import { Action, Button, Glyph, type Attention } from "./controls";
import { IconCheck, IconChevronRight, IconCopy, IconPencil, IconPlayerPlay, WorkbenchIcon } from "./icons";
import { Disclosure } from "./lists";
import { StatusWord } from "./status";
import { OverlaySurface } from "./Surface";

// ---------------------------------------------------------------------------
// 1. WorkflowHeader & Breadcrumb (Plan 2 symmetric 960px split header)
// ---------------------------------------------------------------------------

export function WorkflowCrumb({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <Action type="button" className="wf-crumb" onClick={onClick}>
      <WorkbenchIcon name="previous" size={14} />
      <span>{label}</span>
    </Action>
  );
}

export function WorkflowHeader({
  headingId,
  title,
  badge,
  summary,
  actions,
  "data-control-case": controlCase,
}: {
  headingId?: string;
  title: ReactNode;
  badge?: string;
  summary?: ReactNode;
  actions?: ReactNode;
  "data-control-case"?: string;
}) {
  return (
    <header className="template-head wf-head" data-control-case={controlCase}>
      <div className="wf-head-main">
        <h1 id={headingId}>
          {title}
          {badge && <span className="wf-ver-badge">{badge}</span>}
        </h1>
        {summary && <p>{summary}</p>}
      </div>
      {actions && <div className="wf-head-actions">{actions}</div>}
    </header>
  );
}

// ---------------------------------------------------------------------------
// 2. WorkflowComposer (Elevated multiline composer + 2x2 starter card grid)
// ---------------------------------------------------------------------------

export interface WorkflowStarterCardItem {
  id: string;
  title: string;
  tag: string;
  prompt: string;
}

export function WorkflowComposer({
  label,
  placeholder,
  value,
  disabled,
  meta,
  actions,
  startersTitle,
  starters,
  onChange,
  onSubmit,
  onPickStarter,
  "data-control-case": controlCase,
}: {
  label: string;
  placeholder: string;
  value: string;
  disabled?: boolean;
  meta?: ReactNode;
  actions: ReactNode;
  startersTitle?: string;
  starters?: WorkflowStarterCardItem[];
  onChange: (next: string) => void;
  onSubmit: () => void;
  onPickStarter?: (prompt: string) => void;
  "data-control-case"?: string;
}) {
  return (
    <div data-control-case={controlCase}>
      <div className="wf-composer">
        <textarea
          className="wf-composer-input"
          rows={3}
          aria-label={label}
          placeholder={placeholder}
          value={value}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              onSubmit();
            }
          }}
        />
        <div className="wf-composer-foot">
          <div className="wf-composer-meta">{meta}</div>
          <div className="wf-head-actions">{actions}</div>
        </div>
      </div>

      {starters && starters.length > 0 && (
        <>
          {startersTitle && <div className="wf-starter-kicker">{startersTitle}</div>}
          <div className="wf-starter-grid">
            {starters.map((item) => (
              <button
                key={item.id}
                type="button"
                className="wf-starter-card"
                disabled={disabled}
                onClick={() => onPickStarter?.(item.prompt)}
              >
                <span className="wf-starter-head">
                  <span className="wf-starter-title">{item.title}</span>
                  <span className="wf-starter-tag">{item.tag}</span>
                </span>
                <span className="wf-starter-desc">{item.prompt}</span>
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// 3. WorkflowDecisionBox (Sole elevated shadow card + red/green diff block)
// ---------------------------------------------------------------------------

export interface WorkflowDiffLine {
  kind: "del" | "add" | "ctx";
  text: string;
}

export function WorkflowDiffBlock({ lines }: { lines: WorkflowDiffLine[] }) {
  if (!lines.length) return null;
  return (
    <div className="wf-diff-block">
      {lines.map((line, i) => (
        <div key={i} className={`wf-diff-line wf-diff-line--${line.kind}`}>
          {line.kind === "del" ? `- ${line.text}` : line.kind === "add" ? `+ ${line.text}` : line.text}
        </div>
      ))}
    </div>
  );
}

export function WorkflowDecisionBox({
  statusLabel,
  statusLevel,
  metaRight,
  title,
  consequence,
  facts,
  diffLines,
  actions,
  hint,
  "data-control-case": controlCase,
}: {
  statusLabel: string;
  statusLevel?: Attention;
  metaRight?: ReactNode;
  title: ReactNode;
  consequence?: ReactNode;
  facts?: Record<string, ReactNode>;
  diffLines?: WorkflowDiffLine[];
  actions?: ReactNode;
  hint?: ReactNode;
  "data-control-case"?: string;
}) {
  const entries = facts ? Object.entries(facts).filter(([, v]) => v !== undefined && v !== null && v !== "") : [];
  return (
    <section className="wf-decision" data-control-case={controlCase}>
      <div className="wf-decision-meta">
        <StatusWord level={statusLevel}>{statusLabel}</StatusWord>
        {metaRight && <span>{metaRight}</span>}
      </div>
      <h2 className="wf-decision-title">{title}</h2>
      {consequence && <p className="wf-decision-body">{consequence}</p>}
      {entries.length > 0 && (
        <dl className="wf-prop-grid">
          {entries.map(([k, v]) => (
            <div key={k} className="wf-prop-row">
              <dt>{k}</dt>
              <dd>{v}</dd>
            </div>
          ))}
        </dl>
      )}
      {diffLines && diffLines.length > 0 && <WorkflowDiffBlock lines={diffLines} />}
      {(actions || hint) && (
        <div className="wf-decision-actions">
          {actions}
          {hint && <span className="wf-decision-hint">{hint}</span>}
        </div>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// 4. WorkflowMandate (Frameless L1 Swiss grid + chips + hairline tools + footer)
// ---------------------------------------------------------------------------

export interface WorkflowMandateSectionItem {
  id: string;
  label: string;
  body: ReactNode;
  aside?: ReactNode;
}

export function WorkflowMandate({
  sections,
  "data-control-case": controlCase,
}: {
  sections: WorkflowMandateSectionItem[];
  "data-control-case"?: string;
}) {
  return (
    <div className="wf-mandate" data-control-case={controlCase}>
      {sections.map((section) => (
        <section key={section.id} className="wf-mandate-row">
          <div className="wf-mandate-label">{section.label}</div>
          <div className="wf-mandate-body">{section.body}</div>
          {section.aside && <div className="wf-tool-aside">{section.aside}</div>}
        </section>
      ))}
    </div>
  );
}

export function WorkflowTextarea({
  label,
  value,
  placeholder,
  disabled,
  onChange,
}: {
  label: string;
  value: string;
  placeholder?: string;
  disabled?: boolean;
  onChange: (next: string) => void;
}) {
  return (
    <textarea
      className="wf-textarea"
      rows={3}
      aria-label={label}
      value={value}
      placeholder={placeholder}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value)}
    />
  );
}

export function WorkflowChipBar({
  chips,
  presets,
}: {
  chips?: string[];
  presets?: { key: string; label: string; active: boolean; onToggle: () => void }[];
}) {
  return (
    <div className="wf-chips">
      {chips?.map((label, i) => (
        <span key={i} className="wf-chip">
          {label}
        </span>
      ))}
      {presets?.map((p) => (
        <button
          key={p.key}
          type="button"
          className={p.active ? "wf-chip" : "wf-preset-chip"}
          aria-pressed={p.active}
          onClick={p.onToggle}
        >
          {p.active ? `✓ ${p.label}` : `+ ${p.label}`}
        </button>
      ))}
    </div>
  );
}

export interface WorkflowToolRowItem {
  id: string;
  title: string;
  description?: string;
  note?: string;
  riskLabel: string;
  riskLevel?: Attention;
}

export function WorkflowToolList({ items }: { items: WorkflowToolRowItem[] }) {
  return (
    <div className="wf-tool-list">
      {items.map((item) => (
        <div key={item.id} className="wf-tool-row">
          <div className="wf-tool-main">
            <div className="wf-tool-head">
              <span className="wf-tool-name">{item.title}</span>
            </div>
            {item.description && <span className="wf-tool-desc">{item.description}</span>}
            {item.note && <span className="wf-mandate-sub">{item.note}</span>}
          </div>
          <div className="wf-tool-aside">
            <StatusWord level={item.riskLevel}>{item.riskLabel}</StatusWord>
          </div>
        </div>
      ))}
    </div>
  );
}

export function WorkflowAccountability({
  text,
  actions,
}: {
  text: string;
  actions?: ReactNode;
}) {
  return (
    <footer className="wf-accountability">
      <p className="wf-accountability-text">{text}</p>
      {actions && <div className="wf-accountability-actions">{actions}</div>}
    </footer>
  );
}

// ---------------------------------------------------------------------------
// 5. WorkflowSpine (L2 Vertical Connected Milestone Spine + On-Spine Check)
// ---------------------------------------------------------------------------

export interface WorkflowSpineStage {
  step: string;
  title: string;
  tag?: string;
  description: string;
  detail?: ReactNode;
  checkState?: "ok" | "gate" | "warn";
  checkReceipt?: string;
}

export function WorkflowSpine({
  metaLeft,
  metaRight,
  stages,
  checkActionLabel,
  checking,
  onRunCheck,
  onClearCheck,
  specLabel,
  specJson,
  onCopySpec,
  "data-control-case": controlCase,
}: {
  metaLeft: ReactNode;
  metaRight?: ReactNode;
  stages: WorkflowSpineStage[];
  checkActionLabel?: string;
  checking?: boolean;
  onRunCheck?: () => void;
  onClearCheck?: () => void;
  specLabel?: string;
  specJson?: string;
  onCopySpec?: () => void;
  "data-control-case"?: string;
}) {
  const [expanded, setExpanded] = useState<string | null>(null);
  const hasCheck = stages.some((s) => s.checkState !== undefined);

  return (
    <div className="wf-spine-wrap" data-control-case={controlCase}>
      <div className="wf-spine-meta">
        <div className="wf-spine-meta-left">{metaLeft}</div>
        <div className="wf-spine-meta-right">
          {metaRight}
          {onRunCheck && (
            <Button variant="quiet" disabled={checking} onClick={onRunCheck}>
              <Glyph icon={IconPlayerPlay} inline />
              <span>{checking ? "正在检查…" : checkActionLabel ?? "检查配置"}</span>
            </Button>
          )}
          {hasCheck && onClearCheck && (
            <Button variant="quiet" onClick={onClearCheck}>
              关闭结果
            </Button>
          )}
        </div>
      </div>

      <div className="wf-spine">
        {stages.map((stage) => {
          const isOpen = expanded === stage.step;
          return (
            <div
              key={stage.step}
              className="wf-ms-row"
              data-selected={isOpen || undefined}
              data-check={stage.checkState}
            >
              <div className="wf-ms-num-col">
                <span className="wf-ms-num">
                  {stage.checkState === "ok" ? <Glyph icon={IconCheck} inline /> : stage.step}
                </span>
              </div>
              <div className="wf-ms-main">
                <div className="wf-ms-head">
                  <span className="wf-ms-title">{stage.title}</span>
                  {stage.tag && <span className="wf-ms-tag">{stage.tag}</span>}
                </div>
                <p className="wf-ms-desc">{stage.description}</p>
                {stage.checkReceipt && (
                  <div
                    className={
                      stage.checkState === "gate"
                        ? "wf-ms-receipt wf-ms-receipt--gate"
                        : stage.checkState === "warn"
                          ? "wf-ms-receipt wf-ms-receipt--warn"
                          : "wf-ms-receipt"
                    }
                  >
                    <span>
                      {stage.checkState === "gate"
                        ? "需要审批 · "
                        : stage.checkState === "warn"
                          ? "需关注 · "
                          : "正常 · "}
                      {stage.checkReceipt}
                    </span>
                  </div>
                )}
              </div>
              {stage.detail && (
                <div className="wf-ms-right">
                  <button
                    type="button"
                    className="wf-ms-toggle"
                    aria-expanded={isOpen}
                    onClick={() => setExpanded(isOpen ? null : stage.step)}
                  >
                    <span>{isOpen ? "收起" : "细节"}</span>
                    <Glyph icon={IconChevronRight} inline />
                  </button>
                </div>
              )}
              {isOpen && stage.detail && <div className="wf-ms-detail">{stage.detail}</div>}
            </div>
          );
        })}
      </div>

      {specJson && (
        <div className="wf-spec-box">
          <Disclosure label={specLabel ?? "查看配置详情（JSON）"}>
            <div className="wf-spec-copy">
              {onCopySpec && (
                <Button variant="quiet" onClick={onCopySpec}>
                  <Glyph icon={IconCopy} inline />
                  <span>复制 JSON</span>
                </Button>
              )}
            </div>
            <pre className="wf-spec-pre">{specJson}</pre>
          </Disclosure>
        </div>
      )}
    </div>
  );
}

export function WorkflowCheckStrip({
  summary,
  steps,
  onClose,
}: {
  summary: string;
  steps: { step: string; title: string; kind: "ok" | "gate" | "warn"; detail: string }[];
  onClose: () => void;
}) {
  return (
    <section className="wf-check-strip" aria-label="配置检查结果">
      <div className="wf-check-strip-head">
        <span className="wf-mandate-primary">{summary}</span>
        <Button variant="quiet" onClick={onClose}>
          关闭结果
        </Button>
      </div>
      <div className="wf-check-steps">
        {steps.map((s) => (
          <div key={s.step} className="wf-check-step">
            <span>
              <strong>
                {s.step} · {s.title}
              </strong>
              ：{s.detail}
            </span>
            <StatusWord level={s.kind === "gate" ? "wait" : s.kind === "warn" ? "unsure" : undefined}>
              {s.kind === "gate" ? "需要审批" : s.kind === "warn" ? "需关注" : "正常"}
            </StatusWord>
          </div>
        ))}
      </div>
    </section>
  );
}

// ---------------------------------------------------------------------------
// 6. WorkflowRefiner (Quiet bottom hairline refiner + red/green diff)
// ---------------------------------------------------------------------------

export function WorkflowRefiner({
  value,
  placeholder,
  busy,
  hints,
  pendingSummary,
  pendingDiff,
  applyLabel,
  applyVariant = "primary",
  onChange,
  onPreview,
  onDiscard,
  onApply,
  "data-control-case": controlCase,
}: {
  value: string;
  placeholder: string;
  busy?: boolean;
  hints?: string[];
  pendingSummary?: string;
  pendingDiff?: WorkflowDiffLine[];
  applyLabel?: string;
  applyVariant?: "primary" | "secondary";
  onChange: (next: string) => void;
  onPreview: (text?: string) => void;
  onDiscard?: () => void;
  onApply?: () => void;
  "data-control-case"?: string;
}) {
  return (
    <section className="wf-refiner" aria-label="一句话微调规则" data-control-case={controlCase}>
      {pendingSummary && pendingDiff ? (
        <>
          <div className="wf-refiner-pending">
            <span className="wf-refiner-pending-text">{pendingSummary}</span>
            <div className="wf-refiner-pending-actions">
              {onDiscard && (
                <Button variant="quiet" disabled={busy} onClick={onDiscard}>
                  放弃
                </Button>
              )}
              {onApply && (
                <Button variant={applyVariant} disabled={busy} onClick={onApply}>
                  {busy ? "正在应用…" : applyLabel ?? "应用变更"}
                </Button>
              )}
            </div>
          </div>
          <WorkflowDiffBlock lines={pendingDiff} />
        </>
      ) : (
        <>
          <div className="wf-refiner-bar">
            <span className="wf-refiner-icon">
              <Glyph icon={IconPencil} inline />
            </span>
            <input
              type="text"
              className="wf-refiner-input"
              aria-label="用一句话微调规则"
              placeholder={placeholder}
              value={value}
              disabled={busy}
              onChange={(e) => onChange(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  onPreview();
                }
              }}
            />
            <Button variant="quiet" disabled={busy || !value.trim()} onClick={() => onPreview()}>
              {busy ? "正在生成…" : "预览变更"}
            </Button>
          </div>
          {hints && hints.length > 0 && (
            <div className="wf-refiner-hints">
              <span>快捷微调：</span>
              {hints.map((hint) => (
                <button
                  key={hint}
                  type="button"
                  className="wf-refiner-hint"
                  disabled={busy}
                  onClick={() => onPreview(hint)}
                >
                  {hint}
                </button>
              ))}
            </div>
          )}
        </>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// 7. WorkflowRecordList (Frameless run records + skipped fold + drawer timeline)
// ---------------------------------------------------------------------------

export interface WorkflowRecordItem {
  id: string;
  summary: string;
  statusLabel: string;
  statusLevel?: Attention;
  meta?: string;
  time: string;
}

export function WorkflowRecordList({
  skippedCount,
  records,
  selectedId,
  emptyText,
  onSelect,
  "data-control-case": controlCase,
}: {
  skippedCount?: number;
  records: WorkflowRecordItem[];
  selectedId?: string | null;
  emptyText: string;
  onSelect: (id: string) => void;
  "data-control-case"?: string;
}) {
  return (
    <div className="wf-records" data-control-case={controlCase}>
      {skippedCount != null && skippedCount > 0 && (
        <div className="wf-skipped-fold">
          <span>已自动跳过 {skippedCount} 次不满足筛选条件的变更（未触发模型处理）</span>
        </div>
      )}
      {records.length > 0 ? (
        records.map((rec) => (
          <button
            key={rec.id}
            type="button"
            className="wf-record-row"
            aria-current={selectedId === rec.id ? "true" : undefined}
            onClick={() => onSelect(rec.id)}
          >
            <StatusWord level={rec.statusLevel}>{rec.statusLabel}</StatusWord>
            <span className="wf-record-summary">{rec.summary}</span>
            <span className="wf-record-meta">{rec.meta ?? ""}</span>
            <span className="wf-record-time">{rec.time}</span>
          </button>
        ))
      ) : (
        <p className="wf-mandate-sub">{emptyText}</p>
      )}
    </div>
  );
}

export function WorkflowDrawerTimeline({
  steps,
}: {
  steps: { id: string; title: string; detail?: string; time?: string; level?: Attention }[];
}) {
  return (
    <ol className="wf-drawer-timeline">
      {steps.map((step) => (
        <li key={step.id} className="wf-drawer-item">
          <span className="wf-drawer-dot" data-level={step.level} aria-hidden="true" />
          <div>
            <div className="wf-tool-name">{step.title}</div>
            {step.detail && <div className="wf-tool-desc">{step.detail}</div>}
          </div>
          {step.time && <span className="wf-record-time">{step.time}</span>}
        </li>
      ))}
    </ol>
  );
}

// ---------------------------------------------------------------------------
// 8. HoldConfirmDialog (0.8s physical hold-to-confirm for irreversible actions)
// ---------------------------------------------------------------------------

export function HoldConfirmDialog({
  open,
  onOpenChange,
  trigger,
  title,
  description,
  holdLabel = "按住 0.8 秒确认永久停止",
  holdMs = 800,
  onConfirm,
  "data-control-case": controlCase,
}: {
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  trigger?: ReactElement;
  title: string;
  description: string;
  holdLabel?: string;
  holdMs?: number;
  onConfirm: () => void;
  "data-control-case"?: string;
}) {
  const [holding, setHolding] = useState(false);
  const timerRef = useRef<number | null>(null);

  const clearHold = () => {
    setHolding(false);
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };

  useEffect(() => clearHold, []);

  const startHold = () => {
    if (timerRef.current !== null) return;
    setHolding(true);
    timerRef.current = window.setTimeout(() => {
      clearHold();
      onConfirm();
      onOpenChange?.(false);
    }, holdMs);
  };

  return (
    <RadixDialog.Root open={open} onOpenChange={(next) => { if (!next) clearHold(); onOpenChange?.(next); }}>
      {trigger && <RadixDialog.Trigger asChild>{trigger}</RadixDialog.Trigger>}
      <RadixDialog.Portal>
        <OverlaySurface>
          <RadixDialog.Overlay className="aoa-scrim" />
          <RadixDialog.Content className="aoa-dialog" data-control-case={controlCase}>
            <RadixDialog.Title>{title}</RadixDialog.Title>
            <RadixDialog.Description>{description}</RadixDialog.Description>
            <div className="aoa-dialog__foot">
              <RadixDialog.Cancel asChild>
                <Button onClick={clearHold}>取消</Button>
              </RadixDialog.Cancel>
              <button
                type="button"
                className="aoa-btn aoa-btn--danger wf-hold-btn"
                data-holding={holding || undefined}
                onPointerDown={startHold}
                onPointerUp={clearHold}
                onPointerLeave={clearHold}
                onPointerCancel={clearHold}
                onKeyDown={(e) => {
                  if ((e.key === " " || e.key === "Enter") && !e.repeat) {
                    e.preventDefault();
                    startHold();
                  }
                }}
                onKeyUp={(e) => {
                  if (e.key === " " || e.key === "Enter") clearHold();
                }}
                onBlur={clearHold}
              >
                <span className="wf-hold-label">{holding ? "保持按住…" : holdLabel}</span>
              </button>
            </div>
          </RadixDialog.Content>
        </OverlaySurface>
      </RadixDialog.Portal>
    </RadixDialog.Root>
  );
}
