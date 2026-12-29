/** 低频顶层模块：获取独立的组件引用，绝不直接调用有 hooks 的组件函数。 */
import { useMemo, useSyncExternalStore } from "react";
import { installGroup } from "../../../frontend/src/core/plugins";

export function createSurfaces<T extends object>(name: string, defaults: T) {
  const group = installGroup(name, defaults);
  const keys = Object.keys(defaults) as (keyof T & string)[];
  function useSurfaces() {
    const version = useSyncExternalStore(group.subscribe, group.version);
    return useMemo(() => {
      const current = { ...defaults };
      for (const key of keys) current[key] = group.get(key) ?? defaults[key];
      return current;
    }, [version]);
  }
  return { useSurfaces, dispose: group.dispose };
}
