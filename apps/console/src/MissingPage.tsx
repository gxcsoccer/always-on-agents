import type { ReactNode } from "react";
import { WorkspaceToolbar } from "./components/WorkspaceToolbar";
import { ListPage, TextLink } from "./ui";

export const missingTitle = "找不到这个页面";
export const missingSummary = "请检查链接，或回到工作台继续。";
export const missingPlacesSummary = "请检查链接，或查看全部会话继续。";

export function MissingReturn({ workspace, work, places }: { workspace?: string; work?: boolean; places?: boolean }) {
  const base = workspace ? "/a/" + encodeURIComponent(workspace) : "/";
  const href = work ? base + "/works" : places && workspace ? base + "?places=1" : base;
  const label = work ? "返回全部工作" : places && workspace ? "查看全部会话" : "回到工作台";
  return (
    <TextLink className="missing-return" href={href}>
      {label} <span aria-hidden="true">→</span>
    </TextLink>
  );
}

export function MissingPage({ workspace, work = false, places = false, navigation }: {
  workspace?: string;
  work?: boolean;
  places?: boolean;
  navigation?: ReactNode;
}) {
  return (
    <>
      {navigation !== undefined && <WorkspaceToolbar navigation={navigation} title="工作台" locationOnly />}
      <ListPage
        headline={work ? "找不到这件工作" : missingTitle}
        summary={
          work
            ? "你可以回到列表查看当前可见的工作。"
            : places && workspace
              ? missingPlacesSummary
              : missingSummary
        }
      >
        <MissingReturn workspace={workspace} work={work} places={places} />
      </ListPage>
    </>
  );
}
