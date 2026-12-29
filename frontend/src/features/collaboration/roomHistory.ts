/** A read-only projection of the existing collaboration outline/detail wire. */
export type HistoryOwner = Readonly<{ room: number; project: number }>;
export type OutlineRound = Readonly<{ id: number; started: number; prompt: string }>;
export type HistoryRound = Readonly<{
  id: number; prompt: string;
  replies: readonly Readonly<{agent: string; display_name?:string; text: string; error: string}>[];
}>;

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}
export function roomHistoryId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}
function hasOwner(row: Record<string, unknown>, owner: HistoryOwner) {
  // The deployed contracts scope through the route and SQL and omit these columns.
  // An explicit conflicting owner in an extended response is never accepted.
  return (!("room_id" in row) || row.room_id === owner.room) &&
    (!("project_id" in row) || row.project_id === owner.project);
}
function outlinePrompt(text: string) {
  let result = "", count = 0;
  for (const ch of text) {
    // SQLite substr stops at a NUL; both implementations count Unicode characters.
    if (count++ >= 500 || ch === "\u0000") break;
    result += ch;
  }
  return result;
}
export function readRoomOutline(value: unknown, owner: HistoryOwner): readonly OutlineRound[] | undefined {
  if (!Array.isArray(value) || !roomHistoryId(owner.room) || !roomHistoryId(owner.project)) return;
  const outline: OutlineRound[] = [];
  let previous = 0;
  for (const item of value) {
    const row = object(item);
    if (!row || !hasOwner(row, owner) || !roomHistoryId(row.id) || row.id >= Number.MAX_SAFE_INTEGER ||
        row.id <= previous || typeof row.started !== "number" || !Number.isSafeInteger(row.started) ||
        row.started < 0 || typeof row.prompt !== "string") return;
    outline.push({ id: row.id, started: row.started, prompt: outlinePrompt(row.prompt) });
    previous = row.id;
  }
  return outline;
}
export function roomHistoryQuery(id: unknown) {
  if (!roomHistoryId(id) || id >= Number.MAX_SAFE_INTEGER) return;
  // Both Rust and Python use after >= id and before < id+1. Supplying before
  // also avoids the Python shortcut for a current runtime round.
  return "?limit=1&after=" + id + "&before=" + (id + 1);
}
export function readRoomRound(value: unknown, owner: HistoryOwner, target: OutlineRound): HistoryRound | "running" | undefined {
  const page = object(value);
  if (!page || !hasOwner(page, owner) || page.more !== false || !Array.isArray(page.rounds) ||
      page.rounds.length !== 1 || !roomHistoryQuery(target.id)) return;
  const row = object(page.rounds[0]);
  if (!row || !hasOwner(row, owner) || row.id !== target.id || row.started !== target.started ||
      typeof row.prompt !== "string" || outlinePrompt(row.prompt) !== target.prompt ||
      typeof row.running !== "boolean" || !Array.isArray(row.jobs)) return;
  if (row.running) return "running";
  const replies: HistoryRound["replies"][number][] = [];
  for (const raw of row.jobs) {
    const job = object(raw);
    if (!job) return;
    const text = typeof job.text === "string" ? job.text : "";
    const error = typeof job.error === "string" ? job.error : "";
    if (text || error) replies.push({agent: typeof job.agent === "string" ? job.agent : "", text, error});
  }
  return {id:target.id, prompt:row.prompt, replies};
}
