/** A palette-only projection of an already loaded task. Never looks up a numeric ID. */
export function commandSessionLabel(
  row: Readonly<{ id: number; title?: string | null }>,
  normalizedQuery: string,
  en: boolean,
): string | undefined {
  if (typeof row.title === "string" && row.title.trim()) {
    return row.title.toLowerCase().includes(normalizedQuery) ? row.title : undefined;
  }
  const untitled = en ? "Untitled" : "未命名";
  const label = Number.isSafeInteger(row.id) && row.id > 0
    ? `${en ? "Session" : "会话"} #${row.id}`
    : untitled;
  // Keep the new UI's existing untitled search in addition to the legacy #ID.
  if (label.toLowerCase().includes(normalizedQuery) || untitled.toLowerCase().includes(normalizedQuery)) return label;
}
