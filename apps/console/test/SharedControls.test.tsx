import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { Action, Button, IconButton, Input, Segment, TextLink } from "../src/ui";
import { IconMessages } from "../src/ui/icons";

it("keeps native disabled, selection and accessible naming on shared controls", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const action = vi.fn();
  function Example() {
    const [value, setValue] = useState("mine");
    return <>
      <Button variant="primary" disabled onClick={action}>确认</Button>
      <IconButton label="对话" icon={IconMessages} shortcut="⌘K" />
      <Input aria-label="搜索" defaultValue="记录" disabled />
      <Segment label="范围" value={value} onChange={setValue}
        options={[{value:"mine",label:"与我有关"},{value:"all",label:"全部"}]}/>
      <Action onClick={action}>查看记录</Action>
      <TextLink href="#docs">正文链接</TextLink><TextLink href="#help" standalone>帮助</TextLink>
    </>;
  }
  try {
    await act(async () => root.render(<Example />));
    host.querySelector("button:disabled")!.dispatchEvent(new MouseEvent("click", {bubbles:true}));
    expect(action).not.toHaveBeenCalled();
    const icon = host.querySelector('[aria-label="对话"]')!;
    expect(icon.getAttribute("aria-description")).toBe("⌘K");
    expect(icon.hasAttribute("title")).toBe(false);
    expect(icon.querySelector("svg")?.getAttribute("width")).toBe("16");
    expect(host.querySelector("input")?.disabled).toBe(true);
    const options = host.querySelectorAll<HTMLButtonElement>('[role="radio"]');
    await act(async () => options[1].click());
    expect(Array.from(options, el => el.getAttribute("aria-checked"))).toEqual(["false","true"]);
    expect(host.querySelector('[href="#docs"]')?.classList.contains("aoa-link--standalone")).toBe(false);
    expect(host.querySelector('[href="#help"]')?.classList.contains("aoa-link--standalone")).toBe(true);
    await act(async () => host.querySelector<HTMLButtonElement>(".aoa-action")!.click());
    expect(action).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it.each([
  [{}, false],
  [{"aria-current":"page"} as const,true],
  [{"aria-current":"false"} as const,false],
  [{"aria-selected":true} as const,true],
  [{"aria-pressed":true} as const,true],
  [{"aria-pressed":"mixed"} as const,false],
])("represents the selection contract on a native action",async (attributes,selected) => {
  const host=document.createElement("div"); document.body.append(host);
  const root=createRoot(host);
  try {
    await act(async()=>root.render(<Action {...attributes}>查看</Action>));
    const button=host.querySelector("button")!;
    expect(button.hasAttribute("data-selected")).toBe(selected);
    button.focus(); expect(document.activeElement).toBe(button);
    const activate=vi.fn();
    await act(async()=>root.render(<Action {...attributes} disabled onClick={activate}>查看</Action>));
    button.click(); expect(activate).not.toHaveBeenCalled();
  } finally {await act(async()=>root.unmount());host.remove();}
});
