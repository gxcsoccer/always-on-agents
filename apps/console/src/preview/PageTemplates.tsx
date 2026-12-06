import { Chat, type Message } from "../Chat";
import { useState } from "react";
import {
  Button,
  DetailPanel,
  ListPage,
  ListRow,
  RecordRow,
  AccountabilityLine,
  StatusWord,
  FormPage,
  ConversationPage,
  PanelValue,
  Surface,
} from "../ui";

// Example values belong to the component gallery and never enter a workspace response.
function ListExample({ openDetail }: { openDetail: boolean }) {
  const [selected, select] = useState<"scan" | "release" | null>(openDetail ? "scan" : null);
  const scan = selected === "scan";
  return (
    <div style={{ display: "flex", height: "100%" }}>
      <ListPage headline="有 1 个定时任务等你确认" summary="这个仓库的读取需要你确认。">
        <ListRow
          title="检查未关闭的 Issue 和 PR"
          note="定时 · 每天 11:00"
          status="待确认，未检查"
          attention="wait"
          time="11:00"
          selected={scan}
          onOpen={() => select("scan")}
        />
        <ListRow
          title="汇总发布结果"
          note="事件 · 发布协作"
          time="09:20"
          selected={selected === "release"}
          onOpen={() => select("release")}
        />
      </ListPage>
      {selected && (
        <DetailPanel
          onClose={() => select(null)}
          headline={scan ? <StatusWord level="wait">待确认，未检查</StatusWord> : "运行中"}
          summary={scan ? "正在等待你确认仓库的读取方式。" : "正在汇总发布结果。"}
          accountability={
            <AccountabilityLine
              setter="你设定"
              read={scan ? "本次未读仓库" : undefined}
              write="没有写入"
            />
          }
          footer={<Button onClick={() => select(null)}>关闭详情</Button>}
        >
          <RecordRow time={scan ? "11:00" : "09:20"}>
            {scan ? "等待原会话确认" : "开始整理发布记录"}
          </RecordRow>
        </DetailPanel>
      )}
    </div>
  );
}

function FormExample() {
  const [name, setName] = useState("发布巡检");
  const [draft, edit] = useState(name);
  return (
    <FormPage headline="你可以修改这个工作区的名称" summary="保存后可以在这里核对新名称。">
      <form
        className="aoa-panel"
        onSubmit={(e) => {
          e.preventDefault();
          setName(draft.trim());
        }}
      >
        <header className="template-object-head">
          <strong>工作区</strong>
        </header>
        <PanelValue label="当前名称" value={name} />
        <PanelValue
          label="新名称"
          value={<input aria-label="新名称" value={draft} onChange={(e) => edit(e.target.value)} />}
        />
        <div className="aoa-panel__row">
          <Button type="submit" disabled={!draft.trim() || name === draft.trim()}>
            保存名称
          </Button>
        </div>
      </form>
    </FormPage>
  );
}
function ConversationExample() {
  const [startedAt] = useState(() => Date.now() - 7000);
  const run = {
    scope: "web",
    turn_id: "example",
    started_at: startedAt,
    ended_at: startedAt + 7000,
    outcome: "delivered",
    reason_code: "channel_accepted",
  } as const;
  const [messages, setMessages] = useState<Message[]>([
    {
      id: "example-request",
      author: "person",
      text: "下一次巡检几点开始？",
      at: startedAt,
      seq: 1,
      run,
    },
    {
      id: "example-reply",
      author: "agent",
      text: "明早八点半开始。",
      at: startedAt + 7000,
      seq: 2,
      run,
    },
  ]);
  const [inspect, open] = useState(false);
  return (
    <>
      <ConversationPage>
        <Chat
          name="安溥"
          avatar=""
          messages={messages}
          active
          pending={[]}
          works={[]}
          openWork={() => {}}
          openRun={() => open(true)}
          send={async (text, id) => {
            setMessages((history) => [
              ...history,
              { id, author: "person", text, at: Date.now(), seq: history.length + 1 },
            ]);
          }}
        />
      </ConversationPage>
      {inspect && (
        <DetailPanel
          headline="回复已送达"
          summary="网页会话收到这条回复。"
          onClose={() => open(false)}
        >
          <RecordRow time="7 秒">发送回复</RecordRow>
        </DetailPanel>
      )}
    </>
  );
}
export function PageTemplates() {
  const params = new URLSearchParams(location.search);
  const sample = params.get("templates") || "list";
  const dark = params.get("theme") === "dark";
  const url = (page: string, night: boolean) =>
    "?" + new URLSearchParams({ templates: page, theme: night ? "dark" : "light" });
  return (
    <Surface theme={dark ? "dark" : "light"}>
      <div
        style={{
          height: "100dvh",
          display: "flex",
          flexDirection: "column",
          background: "var(--aoa-panel)",
          color: "var(--aoa-ink)",
        }}
      >
        <nav aria-label="模板预览" className="template-detail-bar">
          <div>
            {[
              ["list", "列表"],
              ["detail", "详情"],
              ["form", "设置"],
              ["conversation", "对话"],
            ].map(([id, label]) => (
              <a
                key={id}
                className="aoa-link"
                href={url(id, dark)}
                aria-current={sample === id ? "page" : undefined}
                style={{ marginInlineEnd: "var(--aoa-space-3)" }}
              >
                {label}
              </a>
            ))}
          </div>
          <a className="aoa-link" href={url(sample, !dark)}>
            {dark ? "浅色" : "深色"}
          </a>
        </nav>
        <div style={{ display: "flex", minHeight: 0, flex: 1 }}>
          {sample === "form" ? (
            <FormExample />
          ) : sample === "conversation" ? (
            <ConversationExample />
          ) : (
            <div style={{ width: "100%" }}>
              <ListExample openDetail={sample === "detail"} />
            </div>
          )}
        </div>
      </div>
    </Surface>
  );
}
