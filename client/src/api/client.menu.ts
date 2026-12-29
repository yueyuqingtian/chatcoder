/** 输入框/面板只取可公开显示的列。即便旧服务忽略 summary 参数，也不把全量对象放入菜单状态。 */
export interface MenuItemSummary {
  id: number;
  name: string;
  display_name: string | null;
  description: string | null;
  is_active: boolean;
  meta: { market_icon_url: string } | null;
}
type Basic = Omit<MenuItemSummary, "meta"> & { meta?: Record<string, unknown> | null };
export function menuProjection(items: Basic[]): MenuItemSummary[] {
  return items.map(({ id, name, display_name, description, is_active, meta }) => {
    const url = meta?.market_icon_url;
    return {
      id, name, display_name, description, is_active,
      meta: typeof url === "string" && url.startsWith("https://") ? { market_icon_url: url } : null,
    };
  });
}

/** 只复用可公开展示的短目录，不缓存权限配置或编辑详情。变更后按版本拒收旧响应。 */
let epoch = 0;
export function changedMenu(path: string) {
  if (!/^\/(?:plugins?|mcp-servers|skills|market(?:place)?|extensions)(?:[/?]|$)/.test(path)) return false;
  epoch++;
  return true;
}
export function displayCache<T>(fetcher: (signal?: AbortSignal) => Promise<T>, ttl = 6000) {
  let saved: { data: T; expires: number; version: number } | null = null;
  return async (signal?: AbortSignal) => {
    signal?.throwIfAborted();
    if (saved && saved.version === epoch && performance.now() < saved.expires) return saved.data;
    let version = epoch;
    let data = await fetcher(signal);
    signal?.throwIfAborted();
    // 若首读跨过设置写入边界，最多再取一次；不形成无限重试。
    if (version !== epoch) {
      version = epoch;
      data = await fetcher(signal);
      signal?.throwIfAborted();
    }
    if (version !== epoch) throw new DOMException("目录已变化", "AbortError");
    saved = { data, version, expires: performance.now() + ttl };
    return data;
  };
}
