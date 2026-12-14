import { useCallback, useState, type ReactNode } from "react";
import {
  IconBrandGithub,
  IconChevronDown,
  IconFileText,
  IconChecklist,
  IconDots,
  IconMessages,
  IconWebhook,
  IconSearch,
} from "../ui/icons";
import agentAvatar from "../../../../brand/avatars-blob/png/manbo.png";
import type { PanelStep } from "../../../../src/run-panel";
import { partKey, StepContent } from "../TraceContent";
import {
  Action,
  Badge,
  Banner,
  Button,
  Composer,
  CommandPalette,
  DetailPanel,
  Dialog,
  EmptyState,
  Filters,
  Glyph,
  IconButton,
  ListRow,
  TextLink,
  Menu,
  Message,
  PageHeader,
  Panel,
  PanelRow,
  PanelValue,
  SearchField,
  Input,
  Segment,
  Sidebar,
  SidebarRow,
  Steps,
  Surface,
  Tabs,
  Toast,
  Toolbar,
  WorkRows,
  type Step,
  type WorkRow,
  StatusBar,
  TraceEmpty,
  TraceLayout,
  StatusMark,
  StatusWord,
  WorkflowHeader,
  WorkflowComposer,
  WorkflowDecisionBox,
  WorkflowMandate,
  WorkflowSpine,
  WorkflowRefiner,
  WorkflowRecordList,
  HoldConfirmDialog,
} from "../ui";
import "./gallery.css";

const work: WorkRow[] = [
  {
    id: "summary",
    time: "09:26",
    title: "发送回归摘要",
    note: "摘要草稿已准备好。",
    source: "发布协作",
    result: "等你确认",
    level: "wait",
  },
  {
    id: "receipt",
    time: "09:21",
    title: "发送部署通知",
    note: "发布系统尚未返回回执。",
    source: "Webhook",
    result: "送达未确认",
    level: "unsure",
  },
  {
    id: "tests",
    time: "09:18",
    title: "运行回归测试",
    note: "测试环境缺少运行时。",
    source: "GitHub",
    result: "没有完成",
    level: "fail",
  },
  { id: "report", time: "09:12", title: "回复巡检时间", source: "飞书私聊", result: "已送达" },
];
const receiptSteps: Step[] = [
  {
    id: "receive",
    title: "收到了部署完成通知",
    time: "09:21",
    evidence: [{ label: "发布系统" }],
  },
  { id: "send", title: "把摘要发到预发群", time: "1 秒" },
  {
    id: "receipt",
    title: "回执超时，送达未确认",
    time: "2 秒",
    level: "unsure",
    reason: "发布系统没有在时限内返回收件结果。",
  },
];
const setting = "设置 / 渠道和工具 / Webhook";
function WebhookSettings() {
  return (
    <Panel title={setting}>
      <PanelValue label="渠道" value="发布系统" />
      <PanelValue label="回执地址" value="尚待核对" />
    </Panel>
  );
}
function SettingsSample() {
  const [destination, go] = useState<"home" | "account" | "webhook">("home");
  if (destination === "home")
    return (
      <Panel title="设置">
        <PanelRow
          title="我的账号"
          description="管理自己的授权和设备。"
          action={
            <Button variant="quiet" onClick={() => go("account")}>
              查看账号
            </Button>
          }
        />
        <PanelRow
          title="渠道和工具"
          description="发布系统使用 Webhook 回传通知。"
          action={
            <Button variant="quiet" onClick={() => go("webhook")}>
              管理 Webhook
            </Button>
          }
        />
      </Panel>
    );
  return (
    <div className="gallery-stack">
      <Button variant="quiet" onClick={() => go("home")}>
        返回设置
      </Button>
      {destination === "webhook" ? (
        <WebhookSettings />
      ) : (
        <Panel title="我的账号">
          <PanelValue label="我的授权" value="暂无个人授权" />
          <PanelValue label="设备" value="当前浏览器" />
        </Panel>
      )}
    </div>
  );
}
function SidebarExample() {
  const [compact, setCompact] = useState(false);
  const [page, setPage] = useState("全部工作");
  const [channelsOpen, setChannelsOpen] = useState(false);
  const [search, setSearch] = useState(false);
  const [query, setQuery] = useState("");
  const items = [
    { label: "对话", icon: IconMessages },
    { label: "全部工作", icon: IconChecklist },
    { label: "Webhook", icon: IconWebhook },
    { label: "GitHub", icon: IconBrandGithub },
  ];
  return (
    <>
      <Sidebar
        name="工作空间"
        compact={compact}
        onToggle={() => setCompact(!compact)}
        onSearch={() => {
          setSearch(!search);
          setCompact(false);
        }}
        onSettings={() => setPage("设置")}
        settingsCurrent={page === "设置"}
      >
        {search && <SearchField label="搜索渠道或工作" value={query} onChange={setQuery} />}
        {items
          .filter((item) => !search || item.label.toLowerCase().includes(query.toLowerCase()))
          .map((item) => (
            <SidebarRow
              {...item}
              key={item.label}
              compact={compact}
              current={page === item.label}
              end={
                item.label === "全部工作" && <Badge needsAttention count={1} label="1 件待确认" />
              }
              onClick={() => setPage(item.label)}
            />
          ))}
        {(!search || "飞书 发布协作".includes(query)) && (
          <>
            <SidebarRow
              label="飞书"
              icon={IconMessages}
              compact={compact}
              expanded={channelsOpen && !compact}
              onClick={() => {
                setCompact(false);
                setChannelsOpen(!channelsOpen || compact);
              }}
            />
            {channelsOpen && (
              <SidebarRow
                label="发布协作"
                sub
                compact={compact}
                current={page === "发布协作"}
                onClick={() => setPage("发布协作")}
              />
            )}
          </>
        )}
      </Sidebar>
      {page === "设置" ? (
        <SettingsSample />
      ) : (
        <p role="status" className="gallery-caption">
          当前页面 · {page}
        </p>
      )}
    </>
  );
}
function MessageExample() {
  const [details, setDetails] = useState(false);
  return (
    <div className="gallery-stack">
      <Message speaker="mine" name="你" time="09:21">
        部署结果发到预发群了吗？
      </Message>
      <Message
        speaker="agent"
        name="安溥"
        avatar={agentAvatar}
        time="09:21"
        status={{ label: "已送达", duration: "2 秒", onDetails: () => setDetails(!details) }}
      >
        <p>部署摘要已发出。发布系统还没有返回回执。</p>
        <ul>
          <li>接收方：预发群</li>
          <li>发送时间：09:21</li>
        </ul>
      </Message>
      {details && (
        <Steps
          items={[
            { id: "question", title: "收到了关于部署结果的提问" },
            { id: "read", title: "读取了发布系统的回执记录" },
            { id: "reply", title: "回复已送达当前会话", time: "2 秒" },
          ]}
        />
      )}
    </div>
  );
}
function ComposerExample() {
  const [sent, setSent] = useState("");
  return (
    <div className="gallery-stack">
      {sent && (
        <Message speaker="mine" name="你">
          {sent}
        </Message>
      )}
      <Composer name="安溥" send={async (text) => setSent(text)} />
    </div>
  );
}
function WorkExample({ filter = false }: { filter?: boolean }) {
  const [scope, setScope] = useState("all");
  const [source, setSource] = useState("");
  const [query, setQuery] = useState("");
  const [selected, select] = useState<WorkRow>();
  const [settings, showSettings] = useState(false);
  if (settings)
    return (
      <div className="gallery-stack">
        <Button variant="quiet" onClick={() => showSettings(false)}>
          返回通知详情
        </Button>
        <WebhookSettings />
      </div>
    );
  if (selected)
    return (
      <div className="gallery-stack">
        <Button variant="quiet" onClick={() => select(undefined)}>
          返回工作列表
        </Button>
        <Panel title="详情">
          <PanelValue label="工作" value={selected.title} />
          <PanelValue
            label="结果"
            value={<span data-level={selected.level}>{selected.result}</span>}
          />
        </Panel>
        {selected.id === "receipt" && (
          <>
            <Steps items={receiptSteps} />
            <Button onClick={() => showSettings(true)}>前往 Webhook 设置</Button>
          </>
        )}
      </div>
    );
  const rows = work.filter(
    (row) =>
      (scope === "all" || row.level) &&
      (!source || row.source === source) &&
      row.title.includes(query),
  );
  return (
    <div className="gallery-stack">
      {filter && (
        <Filters
          label="工作范围"
          options={[
            { value: "all", label: "全部" },
            { value: "attention", label: "需处理" },
          ]}
          value={scope}
          onChange={setScope}
        >
          <Menu
            trigger={
              <Button className="aoa-select" aria-label={"来源，" + (source || "全部来源")}>
                {source || "全部来源"} <Glyph icon={IconChevronDown} inline />
              </Button>
            }
            selected={source || "全部来源"}
            items={["", ...new Set(work.map((row) => row.source))].map((value) => ({
              label: value || "全部来源",
              onSelect: () => setSource(value),
            }))}
          />
          <SearchField label="搜索标题" value={query} onChange={setQuery} />
        </Filters>
      )}
      <WorkRows
        rows={rows}
        onOpen={select}
        empty={
          <EmptyState
            title="没有匹配的工作"
            reason="试试其他标题或来源。"
            action={
              <Button
                onClick={() => {
                  setQuery("");
                  setSource("");
                  setScope("all");
                }}
              >
                清除筛选
              </Button>
            }
          />
        }
      />
    </div>
  );
}
function FeedbackExample() {
  const [saved, save] = useState(false);
  const [notice, setNotice] = useState("");
  const dismiss = useCallback(() => setNotice(""), []);
  return (
    <div className="gallery-stack">
      {saved ? (
        <p>草稿已保留。</p>
      ) : (
        <Banner
          action={
            <Button
              onClick={() => {
                save(true);
                setNotice("已保留草稿");
              }}
            >
              保留草稿
            </Button>
          }
        >
          摘要尚未发送。
        </Banner>
      )}
      <Menu
        trigger={<Button variant="quiet">草稿操作</Button>}
        items={[{ label: "重新编辑", onSelect: () => save(false) }]}
      />
      {notice && <Toast message={notice} onDismiss={dismiss} />}
    </div>
  );
}
function DialogExample() {
  const [deleted, setDeleted] = useState(false);
  return deleted ? (
    <div className="gallery-stack">
      <p>巡检草稿已删除。</p>
      <Button onClick={() => setDeleted(false)}>新建巡检草稿</Button>
    </div>
  ) : (
    <Dialog
      irreversible
      title="删除巡检草稿？"
      description="这份尚未发送的巡检摘要会被永久删除。"
      trigger={<Button>删除草稿</Button>}
      confirm="删除草稿"
      onConfirm={() => setDeleted(true)}
    />
  );
}
function ButtonsExample() {
  const [draft, setDraft] = useState(true);
  return (
    <>
      <div className="gallery-actions">
        <Button variant="primary" disabled={!draft} onClick={() => setDraft(false)}>
          发送摘要
        </Button>
        <Button onClick={() => setDraft(true)}>恢复草稿</Button>
        <Button variant="quiet" onClick={() => setDraft(false)}>
          收起草稿
        </Button>
      </div>
      <p role="status" className="gallery-caption">
        {draft ? "草稿可编辑" : "当前没有待发送的草稿"}
      </p>
    </>
  );
}
function ToolbarExample() {
  const [context, setContext] = useState("我的会话");
  return (
    <Toolbar
      title="飞书"
      context={context}
      action={
        <Menu
          trigger={<IconButton label="切换会话" icon={IconDots} />}
          items={["我的会话", "发布协作"].map((label) => ({
            label,
            onSelect: () => setContext(label),
          }))}
        />
      }
    />
  );
}
function StepsExample() {
  const [verified, setVerified] = useState(false);
  const [subpage, setSubpage] = useState<"settings" | "evidence">();
  if (subpage)
    return (
      <div className="gallery-stack">
        <Button variant="quiet" onClick={() => setSubpage(undefined)}>
          返回通知详情
        </Button>
        {subpage === "settings" ? (
          <WebhookSettings />
        ) : (
          <Panel title="回执记录">
            <PanelValue label="来源" value="发布系统" />
            <PanelValue label="最后结果" value={verified ? "已收到回执" : "等待回执超时"} />
          </Panel>
        )}
      </div>
    );
  return (
    <Tabs
      label="执行示例"
      defaultValue="receipt"
      items={[
        {
          value: "receipt",
          label: "送达未确认",
          content: (
            <Steps
              conclusion={{
                label: verified ? "已送达" : "送达未确认",
                level: verified ? undefined : "unsure",
                outcome: verified
                  ? "发布系统已回报预发群收到部署摘要。"
                  : "部署摘要已发出，发布系统尚未返回回执。",
                advice: verified ? undefined : "可重新查询这次发送的结果，或核对回执地址。",
                actions: (
                  <>
                    {!verified && (
                      <Button variant="primary" onClick={() => setVerified(true)}>
                        查询回执
                      </Button>
                    )}
                    <Button onClick={() => setSubpage("settings")}>打开渠道设置</Button>
                    <IconButton
                      icon={IconFileText}
                      label="查看回执记录"
                      onClick={() => setSubpage("evidence")}
                    />
                  </>
                ),
              }}
              items={
                verified
                  ? [...receiptSteps, { id: "verify", title: "查到预发群的送达回执", time: "1 秒" }]
                  : [
                      ...receiptSteps,
                      { id: "unreached", title: "还没到：确认预发群收到摘要", state: "off" },
                    ]
              }
            />
          ),
        },
        {
          value: "wait",
          label: "等你确认",
          content: (
            <Steps
              conclusion={{
                label: "等你确认",
                level: "wait",
                outcome: "回归摘要草稿已整理。",
                advice: "请核对摘要，再决定是否发给发布群。",
              }}
              items={[
                { id: "write", title: "整理了回归摘要", time: "09:26" },
                {
                  id: "ask",
                  title: "等你确认摘要",
                  time: "已 6 分",
                  level: "wait",
                  reason: "确认后发送给发布群成员。",
                },
              ]}
            />
          ),
        },
        {
          value: "fail",
          label: "没有完成",
          content: (
            <Steps
              conclusion={{
                label: "没有完成",
                level: "fail",
                outcome: "沙箱缺少运行时，测试未启动。",
                advice: "请环境管理员补齐运行时，再重新运行测试。",
              }}
              items={[
                {
                  id: "run",
                  title: "启动测试时没有找到运行时",
                  time: "09:18",
                  level: "fail",
                  evidence: [{ label: "退出码 127" }],
                },
                { id: "skip", title: "没有走到：生成用例报告", state: "off" },
              ]}
            />
          ),
        },
      ]}
    />
  );
}
const traceStep: PanelStep = {
  trace_id: "4bf92f3577b34da6a3ce929d0e0e4736", span_id: "7d1c0e52", stage: "assistant", state: "problem", duration_ms: 1100,
  detail_hidden: false, evidence: [], title: "查 PR 评审", summary: null, started_at: 0, ended_at: 1100, kind: "tool",
  detail: { input: { chars: 70, truncated: false }, output: { chars: 44, truncated: false } },
};
function TraceExample() {
  const [pane, setPane] = useState<"list" | "step">("list");
  const rows = [
    { name: "这一轮", sub: "3 步 · 自身 0.20s", kind: "round", left: "0%", width: "100%", dur: "7.60s", pct: "" },
    { name: "思考", sub: "模型 · 决定发出回复", kind: "model", left: "2%", width: "70%", dur: "5.30s", pct: "69%" },
    { name: "发出回复", sub: "渠道已接收", kind: "tool", left: "74%", width: "8%", dur: "0.60s", pct: "8%" },
    { name: "查 PR 评审", sub: "没有成功", kind: "tool", left: "84%", width: "14%", dur: "1.10s", pct: "14%", failed: true },
  ];
  return (
    <div style={{ display: "flex", height: 420 }}>
      <TraceLayout data-control-case="trace-page" pane={pane} onPane={setPane} listLabel="链路" inspectorLabel="这一步"
        bar={<><span className="trace-bar-title">详情</span><span className="trace-bar-fill" /><Button>复制链接</Button></>}
        headline={<StatusWord level="unsure">部分完成</StatusWord>}
        summary={<>一步没有成功，其余照常完成。<span className="trace-totals">共 7.60s</span></>}
        meta={<div className="trace-id"><span>trace</span><code>4bf92f3577b34da6a3ce929d0e0e4736</code></div>}
        list={<div role="listbox" aria-label="步骤" className="trace-steps">
          {rows.map((row, i) => (
            <Action key={row.name + i} role="option" aria-selected={i === 3} className="trace-grid trace-row" data-level={i ? 1 : 0} onClick={() => setPane("step")}>
              <span className="trace-step-name"><span className="trace-title"><span>{row.name}</span>{row.failed && <StatusMark level="fail" />}</span><small>{row.sub}</small></span>
              <span className="trace-lane"><StatusBar data-control-case="trace-page" className="trace-fill" kind={row.kind} level={row.failed ? "fail" : undefined} style={{ left: row.left, width: row.width }} /></span>
              <span className="trace-num">{row.dur}</span><span className="trace-num trace-share">{row.pct}</span>
            </Action>
          ))}
        </div>}
        inspector={<>
          <div className="trace-inspector-head"><div className="trace-inspector-title"><h2>查 PR 评审</h2><StatusWord level="fail">失败</StatusWord></div></div>
          <div className="trace-inspector-body">
            <StepContent step={traceStep} copy={() => undefined} more={() => undefined} parts={{
              [partKey(traceStep.span_id, "input")]: { status: "ready", text: '{"tool":"github_pr_reviews","arguments":"{\\"repo\\":\\"acme-org/release\\",\\"pr\\":482}"}', next: null, total: 70, truncated: false },
              [partKey(traceStep.span_id, "output")]: { status: "ready", text: '"403 Resource not accessible by integration"', next: null, total: 44, truncated: false },
            }} />
            <StepContent step={{ ...traceStep, span_id: "withheld", detail: { ...traceStep.detail, withheld: "outside" } }} copy={() => undefined} more={() => undefined} parts={{}} />
          </div>
        </>} />
    </div>
  );
}
function TraceEmptyExample() {
  return (
    <div style={{ display: "flex", height: 200 }}>
      <TraceEmpty bar={<><span className="trace-bar-title">详情</span><span className="trace-bar-fill" /><Button>复制链接</Button></>} text="这一轮没有可看的技术细节。" />
    </div>
  );
}
function DetailPanelExample() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button onClick={() => setOpen(true)}>查看定时工作流详情</Button>
      {open && (
        <DetailPanel data-control-case="detail-panel"
          context="每周核对 always-on-agents、release-tooling 和 client-integration 的发布候选版本，检查默认分支的合并队列、各端回归测试与预发环境的部署回执，再按服务列出生产环境灰度结果、待处理的回滚和未关闭的问题，将报告发回发布协作群并提醒对应仓库的维护者复核"
          focusTitle
          headline="正在运行"
          onClose={() => setOpen(false)}
        >
          <p>每周五 11:00 检查发布结果。</p>
        </DetailPanel>
      )}
    </>
  );
}
function ControlsSample() {
  const [scope, setScope] = useState("mine");
  return (
    <div className="gallery-controls">
      <Input data-control-case="controls" aria-label="搜索工作" placeholder="搜索工作" />
      <Input disabled aria-label="不可编辑的搜索" placeholder="暂不可用" />
      <Segment data-control-case="controls" label="工作范围" value={scope} onChange={setScope}
        options={[{ value: "mine", label: "与我有关" }, { value: "all", label: "全部" }]} />
      <CommandPalette data-control-case="controls" label="搜索会话和工作"
        trigger={<IconButton data-control-case="controls" label="搜索会话和工作" icon={IconSearch} />}
        groups={[{ label: "工作", recentLabel: "最近工作", items: [{ id: "all", title: "汇总发布结果", detail: "发布协作", icon: IconFileText }] }]}
        empty="暂无最近工作。" noMatch="没有匹配的工作。" onSelect={setScope} />
      <IconButton label="发送" className="aoa-send" icon={IconMessages} />
      <IconButton disabled label="不可用的上一项" icon={IconMessages} />
      <Action data-control-case="controls" type="button" onClick={() => setScope("mine")}>重置筛选</Action>
      <Button data-control-case="controls" variant="primary">接受邀请</Button>
      <Button disabled>确认</Button>
      <TextLink data-control-case="controls" standalone href="#controls">查看输入与操作</TextLink>
      <SidebarRow data-control-case="controls" current label="当前会话" onClick={() => setScope("mine")} />
      <ListRow data-control-case="controls" title="汇总今天的发布结果" titleSuffix="小林设定" onOpen={() => setScope("all")} />
      <WorkRows data-control-case="controls" rows={work.slice(0, 1)} empty={null} onOpen={() => setScope("all")} />
    </div>
  );
}

function WorkflowUiSample() {
  const [prompt, setPrompt] = useState("每 15 分钟检查 Sentry 告警并整理摘要");
  const [refine, setRefine] = useState("");
  const [stopOpen, setStopOpen] = useState(false);
  return (
    <div className="wf-shell">
      <WorkflowHeader data-control-case="workflow"
        title="Sentry 告警巡检"
        badge="v2"
        summary="运行中 · 每 15 分钟检查一次"
        actions={<Button variant="primary">确认并启用</Button>}
      />
      <WorkflowComposer data-control-case="workflow"
        label="描述工作流"
        placeholder="用大白话说清目标"
        value={prompt}
        meta="已接入外部工具：Cloudflare Docs · Sentry"
        actions={<Button variant="primary">生成预览</Button>}
        startersTitle="场景模板"
        starters={[{ id: "s1", title: "定时巡检", tag: "只读", prompt: "每 30 分钟检查文档变更" }]}
        onChange={setPrompt}
        onSubmit={() => {}}
        onPickStarter={setPrompt}
      />
      <WorkflowDecisionBox data-control-case="workflow"
        statusLabel="外部工具定义有变化"
        statusLevel="unsure"
        title="已自动暂停，未执行外部写入"
        consequence="核对具体变化后再决定是否恢复。"
        diffLines={[
          { kind: "del", text: "原权限：只读" },
          { kind: "add", text: "当前变化：高风险写入" },
        ]}
        actions={<Button variant="primary">确认以上变化并恢复</Button>}
      />
      <WorkflowMandate data-control-case="workflow"
        sections={[
          { id: "t", label: "什么时候启动", body: <span className="wf-mandate-primary">每 15 分钟检查</span> },
          { id: "m", label: "触发后做什么", body: <p className="wf-mandate-prose">提炼 3 条关键变化汇报给我。</p> },
        ]}
      />
      <WorkflowSpine data-control-case="workflow"
        metaLeft={<span>每 15 分钟检查</span>}
        stages={[
          { step: "01", title: "触发方式", tag: "定时检查", description: "检查 Sentry 新增告警", checkState: "ok", checkReceipt: "只读权限正常" },
          { step: "02", title: "写入保护", tag: "需审批", description: "外部写入前先问你", checkState: "gate", checkReceipt: "已开启审批保护" },
        ]}
        specJson='{"name":"Sentry 告警巡检"}'
      />
      <WorkflowRefiner data-control-case="workflow"
        value={refine}
        placeholder="用一句话微调规则"
        hints={["改为每 30 分钟检查"]}
        onChange={setRefine}
        onPreview={() => {}}
      />
      <WorkflowRecordList data-control-case="workflow"
        skippedCount={4}
        records={[{ id: "r1", summary: "处理 2 条增量变更", statusLabel: "已完成", time: "10:15" }]}
        emptyText="尚无运行记录"
        onSelect={() => {}}
      />
      <Button variant="danger" onClick={() => setStopOpen(true)}>
        永久停止示例
      </Button>
      <HoldConfirmDialog data-control-case="workflow"
        open={stopOpen}
        onOpenChange={setStopOpen}
        title="永久停止工作流？"
        description="按住按钮确认停止。"
        onConfirm={() => {}}
      />
    </div>
  );
}

const examples: { id: string; label: string; render: () => ReactNode }[] = [
  { id: "controls", label: "输入与操作", render: () => <ControlsSample /> },
  { id: "workflow", label: "工作流组件", render: () => <WorkflowUiSample /> },
  { id: "button", label: "按钮", render: () => <ButtonsExample /> },
  {
    id: "badge",
    label: "计数与提醒",
    render: () => (
      <div className="gallery-actions">
        全部工作 <Badge count={4} label="4 件工作" /> 待确认{" "}
        <Badge count={1} needsAttention label="1 件待确认" /> 发布协作{" "}
        <Badge label="有一件事等你确认" />
      </div>
    ),
  },
  { id: "sidebar", label: "侧栏", render: () => <SidebarExample /> },
  { id: "toolbar", label: "顶栏", render: () => <ToolbarExample /> },
  {
    id: "page-header",
    label: "页头",
    render: () => <PageHeader title="全部工作" description="查看交给安溥的工作和结果。" />,
  },
  { id: "message", label: "消息与回执", render: () => <MessageExample /> },
  { id: "composer", label: "消息输入框", render: () => <ComposerExample /> },
  { id: "steps", label: "执行步骤", render: () => <StepsExample /> },
  { id: "work-rows", label: "工作列表", render: () => <WorkExample /> },
  { id: "filters", label: "筛选", render: () => <WorkExample filter /> },
  {
    id: "tabs",
    label: "标签页",
    render: () => (
      <Tabs
        label="会话范围"
        defaultValue="rooms"
        items={[
          { value: "rooms", label: "群聊", content: "发布协作" },
          { value: "dm", label: "私聊", content: "我的飞书私聊" },
        ]}
      />
    ),
  },
  { id: "panel", label: "设置面板", render: () => <SettingsSample /> },
  { id: "detail-panel", label: "详情栏", render: () => <DetailPanelExample /> },
  { id: "trace-page", label: "链路页", render: () => <><TraceExample /><TraceEmptyExample /></> },
  { id: "dialog", label: "确认弹窗", render: () => <DialogExample /> },
  { id: "feedback", label: "横幅、菜单与提示", render: () => <FeedbackExample /> },
  {
    id: "empty",
    label: "空状态",
    render: () => (
      <EmptyState
        title="还没有巡检记录"
        reason="首次巡检完成后，结果会出现在这里。可在设置里查看下次运行时间。"
      />
    ),
  },
];
export function MoonGallery() {
  return (
    <main className="moon-gallery">
      <header className="gallery-header">
        <div>
          <h1>月光组件</h1>
          <p>在浅色与深色下试用工作台控件。</p>
        </div>
        <a href="?legacy">现有工作台样例</a>
      </header>
      <nav className="gallery-index" aria-label="组件目录">
        {examples.map((item) => (
          <a key={item.id} href={"#" + item.id}>
            {item.label}
          </a>
        ))}
      </nav>
      {examples.map((item) => (
        <section key={item.id} id={item.id} className="gallery-section">
          <h2>{item.label}</h2>
          <div className="gallery-pair">
            {(["light", "dark"] as const).map((theme) => (
              <Surface key={theme} theme={theme}>
                <div className="gallery-sample">
                  <p className="gallery-theme">{theme === "light" ? "浅色" : "深色"}</p>
                  {item.render()}
                </div>
              </Surface>
            ))}
          </div>
        </section>
      ))}
    </main>
  );
}
