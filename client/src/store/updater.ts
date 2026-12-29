/** 原壳的 Hook 仅订阅同一状态实例。纯 Vue 入口直接依赖无框架模块，不经此文件。 */
import { useStore, type UseBoundStore } from "zustand";
import { updaterState } from "./updater.vanilla";
export * from "./updater.vanilla";

function useBound<T>(select?: (value: ReturnType<typeof updaterState.getState>) => T) {
  return useStore(updaterState, select ?? ((value) => value as unknown as T));
}
export const useUpdaterStore = Object.assign(useBound, updaterState) as UseBoundStore<typeof updaterState>;

