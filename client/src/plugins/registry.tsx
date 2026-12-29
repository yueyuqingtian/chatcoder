/** 工作台兼容插槽：只接收编译期审核的组件，磁盘清单只读展示。 */
import { useCallback, useSyncExternalStore, type ComponentType } from "react";
import { desktop } from "../../../frontend/src/core/slots";
import { createChoices } from "../../../frontend/src/core/choicePlugins";

export type SlotId =
  | "sidebar"
  | "settings-sidebar"
  | "titlebar"
  | "message-flow"
  | "composer"
  | "empty-state"
  | "right-panel"
  | "thinking-block"
  | "tool-tree"
  | "subagent-card"
  /** plan-282-1421：内容卡片也纳入可替换体系（"考虑是否可替换为通用组件"） */
  | "plan-card"
  | "compact-card";

export interface PluginDescriptor {
  id: string;
  name: string;
  slot: SlotId;
  description: string;
  builtin: boolean;
  replaceable: boolean;
  /** v20: 插件默认 props 元数据（宿主可注入数据契约，如 message-flow 的 source/threadId），供设置页展示能力 */
  props?: Record<string, unknown>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  component: ComponentType<any>;
}

const STORAGE_KEY = "chatcoder.plugin-overrides";

const choices = createChoices<PluginDescriptor>(desktop);
if (import.meta.hot) import.meta.hot.dispose(choices.dispose);

function loadOverrides(): Record<string, unknown> | null {
  try {
    const value = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}");
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch { return null; }
}

export function storedChoice(slot: SlotId): string | undefined {
  const id = loadOverrides()?.[slot];
  return typeof id === "string" ? id : undefined;
}

/** 按插槽合并，保留未迁移插件、未来版本键和其他窗口的新偏好。不覆盖解析失败的存档。 */
function saveChoice(slot: SlotId): boolean {
  const obj = loadOverrides();
  if (!obj) return false;
  const active = choices.read(slot);
  if (active && !active.builtin) obj[slot] = active.id;
  else delete obj[slot];
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(obj));
    return true;
  } catch { return false; }
}

export const subscribeRegistry = choices.subscribe;
export const registryVersion = choices.version;
export const registerPlugin = choices.register;
export const listPlugins = choices.all;
export const listSlotPlugins = choices.choices;
export const getActivePlugin = choices.read;

export function replaceSlot(slot: SlotId, pluginId: string): boolean {
  return desktop.slots.batch(() => choices.select(slot, pluginId) && saveChoice(slot));
}

export function resetSlot(slot: SlotId): void {
  const builtin = choices.choices(slot).find(entry=>entry.builtin);
  if (builtin) replaceSlot(slot, builtin.id);
}

/** 临时卸载回退到内置；保留用户存储的首选项供将来恢复。 */
export const unregisterExternal = choices.remove;

export function applyStoredOverrides(): void {
  const overrides = loadOverrides();
  desktop.slots.batch(() => {
    for (const [slot,id] of Object.entries(overrides ?? {}))
      if (typeof id === "string") choices.select(slot as SlotId,id);
  });
}

export function useActivePlugin(slot: SlotId) {
  const listen = useCallback((fn: () => void) => choices.observe(slot,fn), [slot]);
  return useSyncExternalStore(listen, () => choices.read(slot));
}

/** 渲染某 slot 当前生效组件（内置默认 or 用户替换） */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function PluginSlot<P = any>({ slot, ...props }: P & { slot: SlotId }) {
  const active = useActivePlugin(slot);
  if (!active) return null;
  const C = active.component;
  return <C {...(props as object)} />;
}
