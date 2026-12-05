import { MoonGallery } from "./MoonGallery";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { Tabs } from "radix-ui";
import { WorkbenchIcon, workbenchIcons, type WorkbenchIconName } from "../components/WorkbenchIcon";
import "../../../../brand/spec/moon.css";
import "../style.css";
import "../components/components.css";
import "./preview.css";
import { OverflowTitle } from "../components/OverflowTitle";
import { Composer } from "../components/Composer";
import { SidebarToggle } from "../components/SidebarToggle";
import { IconButton } from "../components/IconButton";
import { SectionTabs } from "../components/SectionTabs";
import { TraceView } from "../components/TraceView";
import { WorkStatus } from "../components/WorkStatus";

import { WorkspaceSidebar } from "../components/WorkspaceSidebar";
import { useSidebarMenuFocus } from "../components/useSidebarMenuFocus";
import { WorkspaceToolbar } from "../components/WorkspaceToolbar";
import type { Viewer } from "../workspace";

const longWorkTitle = "检查公开仓库最新提交对命令行参数解析和回归测试覆盖率的影响";

const demoViewer: Viewer = {
  email: "preview@example.invalid",
  agents: [
    { id: "acme", name: "Acme", role: "owner" },
    { id: "studio", name: "Studio", role: "member" },
  ],
};

const sampleUpdatedAt = Date.now();
const sidebarWorks = [
  {
    id: "review",
    title: "确认发布范围",
    state: "待确认",
    needsMe: true,
    updatedAt: sampleUpdatedAt,
  },
  {
    id: "test",
    title: "运行回归测试",
    state: "进行中",
    needsMe: false,
    updatedAt: sampleUpdatedAt,
  },
  {
    id: "report",
    title: longWorkTitle,
    state: "已完成",
    needsMe: false,
    updatedAt: sampleUpdatedAt,
  },
];

function ShellExample() {
  const [path, navigate] = useState("/a/acme");
  const [compact, collapse] = useState(false);
  const [signedIn, signIn] = useState(true);
  const [, , id, section, workId] = path.split("/");
  const agent = demoViewer.agents.find((a) => a.id === id);
  const area = !agent
    ? "account"
    : section === "settings"
      ? "settings"
      : section === "works"
        ? "works"
        : "chat";
  const title =
    sidebarWorks.find((work) => work.id === workId)?.title ??
    { chat: "对话", settings: "成员", works: "全部工作", account: "我的 agent" }[area];
  if (!signedIn)
    return (
      <button className="secondary" onClick={() => signIn(true)}>
        重新打开示例
      </button>
    );
  return (
    <div className={"preview-shell" + (compact ? " collapsed" : "")}>
      <aside id="preview-sidebar" data-compact={compact} aria-label="示例导航">
        <WorkspaceSidebar
          viewer={demoViewer}
          agent={agent}
          area={area}
          compact={compact}
          works={id === "acme" ? sidebarWorks : []}
          workId={workId}
          navigate={navigate}
          logout={() => signIn(false)}
        />
      </aside>
      <div>
        <WorkspaceToolbar
          title={title}
          context={agent?.name}
          navigation={
            <SidebarToggle
              controls="preview-sidebar"
              expanded={!compact}
              onToggle={() => collapse((value) => !value)}
            />
          }
        />
      </div>
    </div>
  );
}

const states = [
  "排队中",
  "正在启动",
  "等待启动回执",
  "进行中",
  "待确认",
  "已完成",
  "失败",
  "已取消",
  "失去联系",
];
const spans = [
  { id: "sample-receive", name: "brain.web.receive", start: 1000, duration: 0, state: "ok" },
  { id: "sample-start", name: "sandbox.start", start: 1030, duration: 210, state: "ok" },
  { id: "sample-report", name: "brain.work.report", start: 1250, duration: 40, state: "error" },
].map((span) => ({
  ...span,
  traceId: "sample-trace",
  start: Date.UTC(2026, 0, 1, 1) + span.start,
}));

function Examples() {
  useSidebarMenuFocus();
  const [selected, select] = useState(0);
  const [sent, setSent] = useState("");
  const state = states[selected];
  const work = { state, needsMe: state === "待确认" };
  return (
    <main className="component-preview">
      <h1>工作台组件</h1>
      <section>
        <h2>工作台导航与账号</h2>
        <ShellExample />
      </section>
      <section>
        <h2>工作状态与图标按钮</h2>
        <div className="preview-controls">
          <IconButton
            label="上一个状态"
            disabled={selected === 0}
            onClick={() => select(selected - 1)}
          >
            <WorkbenchIcon name="previous" />
          </IconButton>
          <WorkStatus work={work} />
          <WorkStatus work={work} variant="badge" />
          <IconButton
            label="下一个状态"
            disabled={selected === states.length - 1}
            onClick={() => select(selected + 1)}
          >
            <WorkbenchIcon name="next" />
          </IconButton>
        </div>
      </section>
      <section>
        <h2>功能图标</h2>
        {(["导航", "操作", "工作状态", "工作记录"] as const).map((group) => (
          <div key={group} className="preview-icon-group">
            <h3>{group}</h3>
            <ul className="preview-icons">
              {(Object.keys(workbenchIcons) as WorkbenchIconName[])
                .filter((name) => workbenchIcons[name].group === group)
                .map((name) => (
                  <li key={name}>
                    <WorkbenchIcon name={name} />
                    <span>{workbenchIcons[name].label}</span>
                  </li>
                ))}
            </ul>
          </div>
        ))}
      </section>
      <section>
        <h2>侧栏长标题</h2>
        <a
          className="preview-work"
          href="#trace-example"
          title={work.state + " · " + longWorkTitle}
        >
          <OverflowTitle text={longWorkTitle} />
          <WorkStatus work={work} />
        </a>
      </section>
      <section>
        <h2 id="trace-example">标签栏与执行链路</h2>
        <Tabs.Root defaultValue="trace">
          <SectionTabs
            label="链路样例"
            items={[
              { value: "trace", label: "有记录" },
              { value: "empty", label: "无记录" },
              { value: "unavailable", label: "改动", unavailable: "此步骤没有文件改动" },
            ]}
          />
          <Tabs.Content value="trace">
            <TraceView spans={spans} />
          </Tabs.Content>
          <Tabs.Content value="empty">
            <TraceView spans={[]} />
          </Tabs.Content>
        </Tabs.Root>
      </section>
      <section>
        <h2>消息输入框</h2>
        <Composer name="本地示例" send={async (text) => setSent(text)} />
        {sent && <p role="status">本地已接收：{sent}</p>}
      </section>
    </main>
  );
}
createRoot(document.getElementById("root")!).render(new URLSearchParams(location.search).has("legacy") || location.hash === "#trace-example" ? <Examples /> : <MoonGallery />);
