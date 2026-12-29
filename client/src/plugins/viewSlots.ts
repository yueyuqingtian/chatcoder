/** plan-20261216：把仅负责呈现的 Vue 片段也收进插件目录。
 * 只传已审核的组件或绘制函数。数据请求、发送和文件写入仍在原宿主。
 */
import { useSyncExternalStore } from "react";
import { installGroup } from "../../../frontend/src/core/plugins";

export function createViews<T extends object>(name: string, defaults: T) {
  const group = installGroup(name, defaults);
  function useView<K extends keyof T & string>(key: K): T[K] {
    const read = () => group.get(key) ?? defaults[key];
    // 以具体组件引用而非目录版本作为快照。切换错误卡不重绘其他每条通知。
    return useSyncExternalStore(group.subscribe, read, read);
  }
  return { useView, dispose: group.dispose };
}
