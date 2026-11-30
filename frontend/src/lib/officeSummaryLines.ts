// The office summary is seeded (seedOffices.ts) as newline-separated
// bullets, rendered as-is under the "What does this office do?" heading on
// the election page and the office page. Blank lines are dropped; nothing
// else is parsed — no hook, no label.
export function officeSummaryLines(summary: string): string[] {
  return summary
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
}
