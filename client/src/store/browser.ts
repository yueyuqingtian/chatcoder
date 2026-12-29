/** 旧壳订阅同一实例；纯 Vue 直接读取无框架状态。 */
import { useStore, type UseBoundStore } from "zustand";
import { browserState } from "./browser.vanilla";
export * from "./browser.vanilla";

function useBound<T>(select?: (value: ReturnType<typeof browserState.getState>) => T) {
  return useStore(browserState, select ?? ((value) => value as unknown as T));
}
export const useBrowserStore = Object.assign(useBound, browserState) as UseBoundStore<typeof browserState>;
