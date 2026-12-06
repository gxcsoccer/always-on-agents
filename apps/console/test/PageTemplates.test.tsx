import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { AccountabilityLine, ListRow, StatusWord } from "../src/ui";

it("shows one attention mark for an actionable row and keeps routine and reply text unmarked", () => {
  const html = renderToStaticMarkup(
    <>
      <ListRow title="读取仓库" status="待确认" attention="wait" href="/read" />
      <ListRow title="检查发布" status="已完成" href="/release" />
      <StatusWord level="fail" reply>
        回执失败
      </StatusWord>
    </>,
  );
  const host = document.createElement("div");
  host.innerHTML = html;
  expect(host.querySelectorAll(".status-mark")).toHaveLength(1);
  expect(host.querySelector(".status-mark")?.getAttribute("data-attention")).toBe("wait");
  expect(host.querySelectorAll("a")).toHaveLength(2);
});

it("includes only recorded accountability facts and preserves explicit negative evidence", () => {
  expect(renderToStaticMarkup(<AccountabilityLine />)).toBe("");
  const host = document.createElement("div");
  host.innerHTML = renderToStaticMarkup(
    <AccountabilityLine setter="你设定" read="未读仓库" write="没有写入" />,
  );
  expect(host.textContent).toBe("你设定 · 未读仓库；没有写入");
  host.innerHTML = renderToStaticMarkup(<AccountabilityLine setter="你设定" />);
  expect(host.textContent).toBe("你设定");
});
