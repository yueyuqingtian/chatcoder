/** 旧版扩展只提供清单。缺少新版本元数据接口时不回退到会读取脚本的旧 IPC。 */
export interface LocalEntry {
  id: string; name: string; description: string; slot: string;
}
const text = (value: unknown, n = 140) => typeof value === "string"
  ? value.replace(/[\u202a-\u202e\u2066-\u2069]/g, "").trim().slice(0, n)
  : "";

export async function readLocalInventory(): Promise<LocalEntry[] | null> {
  const bridge = (window as unknown as {
    chatcoderAPI?: { listUserPluginMetadata?(): Promise<unknown> };
  }).chatcoderAPI;
  if (!bridge?.listUserPluginMetadata) return null;
  const rows = await bridge.listUserPluginMetadata();
  if (!Array.isArray(rows)) throw new TypeError("无法解析插件清单");
  const entries: LocalEntry[] = [];
  for (const item of rows.slice(0, 256)) {
    if (!item || typeof item !== "object") continue;
    const id = text(item.id), slot = text(item.slot, 64);
    if (!id || !slot) continue;
    entries.push({ id, slot, name: text(item.name) || id, description: text(item.description, 320) });
  }
  return entries;
}
