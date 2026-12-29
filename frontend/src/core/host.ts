/** plan-20261216：只有低频的工作台状态进入壳，消息和输入草稿不经过全局渲染。 */
import { shallowRef, type ComponentPublicInstance } from "vue";
import type { solveLayout } from "./layout";

export interface SettingsCatalog {
  active: string;
  name: string; placeholder: string; noMatches: string;
  back(): void; backLabel: string; backGlyph: string; searchGlyph: string;
  groups: { id: string; name: string; rows: {
    id: string; label: string; keywords: string; glyph: string; open(): void;
  }[] }[];
}
export interface Frame {
  pageKey:string;
  settings: SettingsCatalog | null;
  layout: ReturnType<typeof solveLayout>;
  hidden: boolean; shown: boolean; full: boolean; available: boolean; home: boolean;
  drawer: boolean; dismiss(): void;
  hasModel: boolean; hasProject: boolean; hasHistory: boolean;
  configureModel(): void; selectProject(): void;
  greeting: string;
}
export type Target = "left" | "right" | "leftGrip" | "rightGrip" | "header" | "main"
  | "overlay" | "windows" | "mini" | "usage" | "badge" | "texture" | "workspace" | "composer";
type Binding = (value: Element | ComponentPublicInstance | null) => void;
type Mounted = Partial<Record<Target, HTMLDivElement>>;

export function makeBridge() {
  const frame = shallowRef<Frame>();
  const watches = new Set<() => void>();
  const bindings = new Map<Target, Binding>();
  let mounted: Mounted = {};
  let queued = false;
  function ref(key: Target): Binding {
    if (!bindings.has(key)) bindings.set(key, element => {
      const next = element instanceof HTMLDivElement ? element : undefined;
      if (mounted[key] === next) return;
      mounted = { ...mounted, [key]: next };
      if (queued) return;
      queued = true;
      // Vue 本轮更新结束后一次性发布所有区域，避免逐个区域重绘工作台。
      queueMicrotask(() => { queued = false; watches.forEach(fn => fn()); });
    });
    return bindings.get(key)!;
  }
  return {
    frame, ref,
    publish(value: Frame) { frame.value = value; },
    snapshot: () => mounted,
    subscribe(fn: () => void) { watches.add(fn); return () => { watches.delete(fn); }; },
  };
}
export type Bridge = ReturnType<typeof makeBridge>;
