/** 原壳的 Hook 仅订阅同一状态实例。纯 Vue 入口直接依赖无框架模块，不经此文件。 */
import { useStore, type UseBoundStore } from "zustand";
import { petsState } from "./pets.vanilla";
export * from "./pets.vanilla";

function useBound<T>(select?: (value: ReturnType<typeof petsState.getState>) => T) {
  return useStore(petsState, select ?? ((value) => value as unknown as T));
}
export const usePetsStore = Object.assign(useBound, petsState) as UseBoundStore<typeof petsState>;

