/** 接口适配：历史数组，或新版按名字索引的检查对象。不显示无归属的清理按钮。 */
export type Snapshot = {
  workspace: string; file_count: number; size_mb: number; orphan_count: number; retention_days?: number;
};
export type Checks = { checks: unknown; checkpoints?: unknown; checkpoint_inventory?: unknown; pending_migration?:unknown };
export type Cleanup = {
  ok: boolean; results: { deleted?: number; kept?: number }[]; retention_days?: number;
};
export type MigrationItem = {
  id:number; kind:string; group:string; label:string; review?:string;
};
export interface DiagnosticsHost {
  analyze(): Promise<Checks>;
  clean(workspace?: string): Promise<Cleanup>;
  previewMigration?(item:MigrationItem):Promise<string[]>;
  confirmMigration?(item:MigrationItem):Promise<void>;
}
const count = (n: unknown) => typeof n === "number" && Number.isFinite(n) && n > 0 ? n : 0;
const finite = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0;
const whole = (n: unknown): n is number => finite(n) && Number.isSafeInteger(n);
const unavailableInventory = () => ({
  checkpointInventory: "unavailable" as const, snapshots: [] as Snapshot[], files: 0, megabytes: 0,
});

// A comparison key only: do not change the workspace bytes sent by existing cleanup.
function workspaceKey(path:string) {
  if (!path.trim() || path.includes("\0") || path.split(/[\\/]/).some(p=>p==="." || p==="..")) return;
  const drive = /^[a-z]:[\\/]/i.test(path);
  const unc = /^(?:\\\\|\/\/)[^\\/]+[\\/]+[^\\/]+/.test(path);
  if (!drive && !unc && !path.startsWith("/")) return;
  const windows = drive || unc;
  const parts = (windows ? path.replace(/\\/g,"/") : path).split("/").filter(Boolean);
  if (unc && (parts[0] === "?" || /[:?]/.test(parts[0]+parts[1]))) return;
  const joined = parts.join("/");
  return windows ? (unc?"unc:":"drive:")+joined.toLowerCase() : "posix:"+joined;
}

function checkpointInventory(result: Checks) {
  // V57's explicit 'unavailable' is not a successful empty list. Unrecognized
  // markers, missing catalogs and malformed rows cannot authorize cleanup either.
  if (!result || Object.hasOwn(result,"checkpoint_inventory") || !Array.isArray(result.checkpoints))
    return unavailableInventory();
  const snapshots:Snapshot[] = [], workspaces = new Set<string>();
  let files = 0, megabytes = 0;
  for (const row of result.checkpoints as unknown[]) {
    if (!row || typeof row !== "object" || Array.isArray(row)) return unavailableInventory();
    const item = row as Partial<Snapshot>;
    const {workspace,file_count,size_mb,orphan_count,retention_days} = item;
    if (typeof workspace !== "string") return unavailableInventory();
    const key = workspaceKey(workspace);
    if (!key || workspaces.has(key) || !whole(file_count) || !finite(size_mb) || !whole(orphan_count) ||
        orphan_count > file_count || (retention_days !== undefined && !whole(retention_days)))
      return unavailableInventory();
    workspaces.add(key);
    snapshots.push({workspace,file_count,size_mb,orphan_count,retention_days});
    files += file_count;
    megabytes += size_mb;
  }
  if (!whole(files) || !finite(megabytes)) return unavailableInventory();
  return {checkpointInventory:"available" as const,snapshots,files,megabytes};
}

export function diagnostics(result: Checks) {
  const raw = result?.checks;
  const entries: [string, unknown][] = Array.isArray(raw)
    ? raw.map((v, i) => [typeof v?.name === "string" ? v.name : "检查项 " + (i + 1), v])
    : raw && typeof raw === "object" ? Object.entries(raw) : [];
  let realCheck = false;
  const rows = entries.map(([name, value]) => {
    const row = value as { ok?: unknown; detail?: unknown; status?:unknown } | undefined;
    // plan-fix19-24：WSL 等可选组件未安装时按跳过/可选显示，不计入异常。
    const notInstalled = row?.status === "not_installed";
    const skipped = row?.status === "not_applicable" || notInstalled;
    if (!skipped && typeof row?.ok === "boolean") realCheck = true;
    return { name, ok: !skipped && row?.ok === true, detail: typeof row?.detail === "string" ? row.detail : "",
      ...(skipped ? { skipped:true, ...(notInstalled ? { skipLabel: "未安装" } : {}) } : {}) };
  });
  const labels = new Map([["schedule","定时任务"],["hook","Hook"],["goal","持续目标"],["workflow","工作流"],["mcp","MCP"]]);
  const pending:MigrationItem[] = Array.isArray(result?.pending_migration) ? result.pending_migration.flatMap(item => {
    if (!item || !labels.has(item.kind) || !whole(item.id) || item.id < 1 || typeof item.label !== "string") return [];
    const review=typeof item.review==="string"&&/^[a-f0-9]{64}$/.test(item.review)?item.review:undefined;
    return [{id:item.id as number,kind:String(item.kind),group:labels.get(item.kind)!,label:item.label.slice(0,160),...(review?{review}:{})}];
  }) : [];
  return {rows,passed:rows.filter(r=>r.ok).length,pending,
    ...(realCheck ? checkpointInventory(result) : unavailableInventory())};
}

export function withoutCheckpointInventory(report: ReturnType<typeof diagnostics>) {
  return {...report,...unavailableInventory()};
}

export function cleanupMessage(report: Cleanup, fallbackDays?: number) {
  if (!report.ok || !Array.isArray(report.results)) throw new Error("未确认清理结果，请重新检查。");
  const sum = (key: "deleted" | "kept") => report.results.reduce((n, row) => n + count(row?.[key]), 0);
  const deleted = sum("deleted"), kept = sum("kept");
  if (deleted) return "已清理 " + deleted + " 个 checkpoint 文件。";
  const days = report.retention_days ?? fallbackDays;
  if (kept) return "暂无可清理项，" + kept + " 个文件仍在" + (days ? " " + days + " 天" : "") + "保留期内。";
  return "没有需要清理的 checkpoint 文件。";
}
