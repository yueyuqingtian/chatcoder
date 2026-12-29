import type { CatalogRow } from "./inventory";

// 设置只据已安装摘要说明登记状态。不能从“宿主已加载”或 is_active 推断会话连通。
type Phase = "unknown" | "missing" | "conflict" | "active" | "inactive";
type Target = { phase: Phase; id?: number; title: string; note: string };
export type DeskConnector = Omit<Target, "id"> & { action: string; disabled: boolean; run(): void };

export function reservedConnector(items: readonly CatalogRow[], unreadable: boolean): Target {
  if (unreadable) return {
    phase: "unknown", title: "暂时无法核对工具连接器", note: "插件加载状态不受影响。",
  };
  const name = "dsh-plugins";
  const matches = items.filter(row => row.name?.trim().toLowerCase() === name);
  if (!matches.length) return {
    phase: "missing", title: "还没找到工具连接器", note: "桌面服务登记后，再核对一次。",
  };
  const row = matches[0]!;
  if (matches.length !== 1 || row.name !== name || row.source !== "plugin" || row.transport !== "stdio" ||
      !Number.isSafeInteger(row.id) || row.id <= 0 || typeof row.is_active !== "boolean" ||
      items.some(other => other !== row && other.id === row.id)) {
    return {
      phase: "conflict", title: "无法确认工具连接器",
      note: "请在「连接器」中核对 dsh-plugins 的来源及同名记录。",
    };
  }
  return row.is_active ? {
    phase: "active", id: row.id, title: "工具连接器已启用", note: "会话可用的插件工具以实际工具列表为准。",
  } : {
    phase: "inactive", id: row.id, title: "工具连接器已停用", note: "插件可以单独加载。要在对话中使用插件工具，还需启用连接器。",
  };
}
