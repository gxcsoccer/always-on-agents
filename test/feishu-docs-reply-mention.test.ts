import { beforeEach, describe, expect, it } from "vitest";
import { call, model, modelCalls, say } from "./helpers";
import { feishu, quotable, inGroup, someone, link, readCall, authorised, setupFeishuDocs } from "./feishu-docs-world";
import { useGroupDocuments } from "./feishu-docs-group";

beforeEach(setupFeishuDocs);

describe("reading a document for the one who asked, where several people talk", () => {
  const { chat } = useGroupDocuments();

  it("answers a bare mention written as a reply to their own question about an answer of the agent's, from that answer; and reads again when more is wanted", async () => {
    const nia = someone();
    feishu.docs.set("DocGroupNia0000000001", { readers: [nia.openId], text: "Nia's plan has three steps." });
    await authorised(nia, "DocGroupNia0000000001");
    const id = chat();
    const here = inGroup(id, nia);
    model.replies([readCall("DocGroupNia0000000001")], [call("send_message", { text: "三步：甲乙丙。" })], [say("")]);
    await here.says(`总结一下 ${link("DocGroupNia0000000001")}`);
    const answer = `om_sent_${feishu.sent.filter((each) => each.type === "text" && each.content.text === "三步：甲乙丙。").at(-1)!.uuid}`;
    feishu.reads.length = 0;
    // She replies to that answer without mentioning the bot (so it never arrives), then replies to her own reply with nothing but the mention.
    quotable.set("om_what_nia", { chat_id: id, open_id: nia.openId, text: "说了啥？", parent: answer });
    model.replies([call("send_message", { text: "说的是三步：甲乙丙。" })], [say("")]);
    await here.says("", "om_what_nia");
    const shown = JSON.stringify(modelCalls.at(-1)!.input);
    expect(shown).toContain("说了啥？");
    expect(shown).toContain("三步：甲乙丙。");
    expect(feishu.reads).toEqual([]);
    expect(here.heard().at(-1)).toBe("说的是三步：甲乙丙。");
    // More than the answer said: the document that answer was written from is read again, for her.
    quotable.set("om_more_nia", { chat_id: id, open_id: nia.openId, text: "第二步具体怎么做？", parent: answer });
    model.replies([readCall("DocGroupNia0000000001")], [call("send_message", { text: "第二步是乙。" })], [say("")]);
    await here.says("", "om_more_nia");
    expect(feishu.reads.map((each) => each.path)).toEqual(["/open-apis/docx/v1/documents/DocGroupNia0000000001/raw_content"]);
    // And the same through her own first message, the one with the link, where her unseen reply was written to that.
    feishu.reads.length = 0;
    quotable.set("om_own_nia", { chat_id: id, open_id: nia.openId, text: "这篇再看看", parent: here.ids[0] });
    model.replies([readCall("DocGroupNia0000000001")], [call("send_message", { text: "看了。" })], [say("")]);
    await here.says("", "om_own_nia");
    expect(feishu.reads).toHaveLength(1);
    // Not through someone else's message up there: nothing of it is known, and nothing is read on its strength.
    feishu.reads.length = 0;
    quotable.set("om_else_nia", { chat_id: id, open_id: nia.openId, text: "这个呢", parent: "om_someone_elses" });
    model.replies([readCall("DocGroupNia0000000002")], [call("send_message", { text: "需要链接" })], [say("")]);
    await here.says("", "om_else_nia");
    expect(feishu.reads).toEqual([]);
  });
});
