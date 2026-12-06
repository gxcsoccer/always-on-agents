import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { RunDetails } from "../src/RunDetails";

it("keeps unrecorded durations out of the panel and opens the scoped trace in place", async () => {
  const host = document.createElement("main");
  document.body.append(host);
  const root = createRoot(host);
  const start = 1796505600000;
  const steps = [
    {title:"receive", duration_ms:0, detail_hidden:true, summary:"hidden", evidence:[]},
    {title:"在云端运行哨兵测试", duration_ms:2400, detail_hidden:false, summary:null, evidence:[]},
  ].map((s,i) => ({...s,stage:"executor", state:"done",started_at:start,ended_at:start+1000,trace_id:"trace",span_id:"s"+i}));
  const run = {turn_id:"turn",scope:"web"};
  const panel = {...run,outcome:"waiting_confirmation",reason_code:"question_shown",wait:{on:{label:"小林"}},requested_by:{label:"你",ref:"self"},
    origin:{kind:"chat"}, started_at:start,ended_at:null,steps,not_reached:[],deliveries:[],can:{stop:false},root_trace_id:"trace"};
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);
  vi.stubGlobal("matchMedia",()=>({matches:true,addEventListener:vi.fn(),removeEventListener:vi.fn()}));
  vi.stubGlobal("fetch",async()=>Response.json(panel));
  try {
    await act(async()=>root.render(<RunDetails agent="acme" target={run} works={[]} close={vi.fn()} openMerged={vi.fn()}
      openRepository={vi.fn()} onExpired={vi.fn()} onRead={vi.fn()} now={start+7000} />));
    expect(host.querySelector("h2")?.textContent).toBe("等小林确认");
    expect(host.querySelector("h2 .status-mark")).toBeNull();
    const rows = host.querySelector(".detail-records")!.textContent;
    expect(rows).toContain("你发起请求");
    expect(rows).toContain("在云端运行哨兵测试2 秒");
    expect(rows).not.toMatch(/0 秒|hidden|receive/);
    const address = location.href;
    await act(async () => host.querySelector<HTMLButtonElement>('.detail-bottom button')!.click());
    expect(host.querySelector(".detail-technical")?.textContent).toContain("Trace ID · trace");
    expect(location.href).toBe(address);
  } finally {
    await act(async()=>root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
