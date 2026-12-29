/** 旧壳订阅同一实例；纯 Vue 直接读取无框架状态。 */
import { useStore, type UseBoundStore } from "zustand";
import { browserLibraryState } from "./browserLibrary.vanilla";
export * from "./browserLibrary.vanilla";

function useBound<T>(select?: (value: ReturnType<typeof browserLibraryState.getState>) => T) {
  return useStore(browserLibraryState, select ?? ((value) => value as unknown as T));
}
export const useBrowserLibrary = Object.assign(useBound, browserLibraryState) as UseBoundStore<typeof browserLibraryState>;
