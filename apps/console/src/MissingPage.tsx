import { TextLink } from "./ui/controls";
import avatar from "../../../brand/avatars-blob/png/manbo.png";

export function MissingPage({ workspace, work = false }: { workspace?: string; work?: boolean }) {
  const base = workspace ? "/a/" + encodeURIComponent(workspace) : "/";
  return (
    <section className="single">
      <img src={avatar} alt="" />
      <h1>{work ? "找不到这件工作" : "找不到这个页面"}</h1>
      <p>{work ? "你可以回到列表查看当前可见的工作。" : "请检查链接，或回到工作台继续。"}</p>
      <TextLink standalone href={work ? base + "/works" : base}>{work ? "返回全部工作" : "回到工作台"}</TextLink>
    </section>
  );
}
