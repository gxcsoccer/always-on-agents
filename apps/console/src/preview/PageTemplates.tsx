import { useState } from "react";
import {
  Button,
  DetailPanel,
  ListPage,
  ListRow,
  RecordRow,
  AccountabilityLine,
  StatusWord,
} from "../ui";

// Example values belong to the component gallery and never enter a workspace response.
export function PageTemplates() {
  const [selected, select] = useState<"scan" | "release" | null>(null);
  const scan = selected === "scan";
  return (
    <div style={{ display: "flex", height: "100dvh" }}>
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
