// Keep commands and fenced output in the evidence panel. An excerpt always comes from the report.
export function resultLead(text: string) {
  // A heading introduces a report. Start at the prose beneath it when one is present.
  const paragraph = text
    .trim()
    .replace(/^(?:#{1,6}[^\S\n]+[^\n]*\n\s*)+/, "")
    .split(/\n\s*\n/, 1)[0];
  if (/^(?:`{3}|~{3})/.test(paragraph)) return "";
  if (paragraph.length <= 220) return paragraph;
  // Prefer complete sentences so an excerpt of a long paragraph ends at a natural pause.
  const sentences = new Intl.Segmenter("zh", { granularity: "sentence" }).segment(paragraph);
  let lead = "";
  for (const { segment } of sentences) {
    if (lead.length + segment.length > 220) break;
    lead += segment;
  }
  return lead.trimEnd() || Array.from(paragraph).slice(0, 219).join("") + "…";
}
