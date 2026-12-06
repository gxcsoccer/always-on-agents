import { TextLink } from "./ui/controls";
import avatar from "../../../brand/avatars-blob/png/manbo.png";

export function MissingPage({ workspace }: { workspace?: string }) {
  return (
    <section className="single">
      <img src={avatar} alt="" />
      <h1>找不到这个页面</h1>
      <p>请检查链接，或回到工作台继续。</p>
      <TextLink href={workspace ? "/a/" + workspace : "/"}>回到工作台</TextLink>
    </section>
  );
}
