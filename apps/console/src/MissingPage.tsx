import type { ReactNode } from "react";
import { WorkspaceToolbar } from "./components/WorkspaceToolbar";
import { ListPage, TextLink } from "./ui";

export const missingTitle = "找不到这个页面";
export const missingSummary = "请检查链接，或回到工作台继续。";

export function MissingReturn({ workspace, work }: { workspace?: string; work?: boolean }) {
  const base = workspace ? "/a/" + encodeURIComponent(workspace) : "/";
  return (
    <TextLink className="missing-return" href={work ? base + "/works" : base}>
      {work ? "返回全部工作" : "回到工作台"} <span aria-hidden="true">→</span>
    </TextLink>
  );
}

export function MissingPage({ workspace, work = false, navigation }: {
  workspace?: string;
  work?: boolean;
  navigation?: ReactNode;
}) {
  return (
    <>
      {navigation !== undefined && <WorkspaceToolbar navigation={navigation} title="工作台" locationOnly />}
      <ListPage
        headline={work ? "找不到这件工作" : missingTitle}
        summary={work ? "你可以回到列表查看当前可见的工作。" : missingSummary}
      >
        <MissingReturn workspace={workspace} work={work} />
      </ListPage>
    </>
  );
}
