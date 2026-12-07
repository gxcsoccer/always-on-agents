// Older timers store the instruction for the next run, often prefixed with chat provenance.
const words = new Intl.Segmenter("zh", { granularity: "word" });
const graphemes = new Intl.Segmenter("zh", { granularity: "grapheme" });
const titleLimit = 44;

export function timerTitle(note: string, summary?: unknown): string {
  const source = typeof summary === "string" && summary.trim() ? summary.trim() : note.trim();
  const clean = source
    .replace(/(?:ou_|oc_|om_)[a-z0-9_-]+|\bm\d+\b/gi, " ")
    .replace(/(?:使用|调用|用)\s*`?[a-z][a-z0-9]*(?:_[a-z0-9]+)+`?/gi, " ")
    .replace(/`?\b(?:(?:github|gitlab|feishu|memory)_[a-z][a-z_]*|set_timer|list_timers|cancel_timer|send_message)\b`?/gi, " ")
    .replace(/[（(]\s*[）)]/gu, " ")
    .replace(/^用户\s*(?:要求|请求|希望)\s*/u, "")
    .replace(/[^\S\r\n]+/gu, " ")
    .replace(/[^\S\r\n]+([：:，,、。！？；])/gu, "$1")
    .trim();
  const first = clean.split(/[。！？；\r\n]|[.!?;](?:\s|$)/u, 1)[0].trim();
  if (!first) return "定时任务";
  let title = "";
  for (const { segment } of words.segment(first)) {
    if (Array.from(title + segment).length > titleLimit) break;
    title += segment;
  }
  // A single uninterrupted identifier or word may itself exceed the limit.
  if (!title) title = Array.from(graphemes.segment(first), part => part.segment).slice(0, titleLimit).join("");
  return title === source ? title : title.trimEnd().replace(/[，、,：:。.]+$/u, "") + "…";
}
