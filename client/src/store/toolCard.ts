/** 原壳的 Hook 仅订阅同一状态实例。纯 Vue 入口直接依赖无框架模块，不经此文件。 */
import { useStore, type UseBoundStore } from "zustand";
import { toolCardState, type SectionMap } from "./toolCard.vanilla";
export * from "./toolCard.vanilla";

function useBound<T>(select?: (value: ReturnType<typeof toolCardState.getState>) => T) {
  return useStore(toolCardState, select ?? ((value) => value as unknown as T));
}
export const useToolCardStore = Object.assign(useBound, toolCardState) as UseBoundStore<typeof toolCardState>;

/** 订阅某会话的栏目展开表。
 *
 * 旧写法订阅的是**函数引用本身**——它永远不变，toggleSection 改了 sectionsBySession 组件也不会重渲染，
 * 表现为「栏目折叠按钮点了没反应」。这里订阅真正的数据字段。 */
export function useSectionsOf(sessionId: number | null): SectionMap {
  const own = useToolCardStore((s) => (sessionId == null ? undefined : s.sectionsBySession[sessionId]));
  const defaults = useToolCardStore((s) => s.sectionDefaults);
  return own ?? defaults;
}

/** 订阅某会话是否想要展开卡片：会话里有手动记录取记录，否则取全局默认形态。 */
export function useWantExpanded(sessionId: number | null, allowDefaultExpansion = true): boolean {
  const own = useToolCardStore((s) => (sessionId == null ? undefined : s.expandedBySession[sessionId]));
  const defaultForm = useToolCardStore((s) => s.defaultForm);
  return own ?? (allowDefaultExpansion && defaultForm === "expanded");
}

