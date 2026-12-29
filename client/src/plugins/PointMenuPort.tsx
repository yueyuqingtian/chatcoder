import { useSyncExternalStore, type MouseEvent } from "react";
import { h } from "vue";
import { installGroup } from "../../../frontend/src/core/plugins";
import { PointCommands, type PointCommand } from "../../../frontend/src/plugins/pointCommands";
import { NaiveHost } from "../components/ui/NaiveHost";

const menus = installGroup("workbench.context", { point: PointCommands });
if (import.meta.hot) import.meta.hot.dispose(menus.dispose);

/** 与现有面板共享 Popover、焦点栈和命令处理。不把原生回调、项目路径或存储对象传给显示插件。 */
export function PointMenuPort({ rows, pick }: {
  rows: readonly PointCommand[];
  pick: (index: number) => void;
}) {
  useSyncExternalStore(menus.subscribe, menus.version);
  const View = menus.get("point") ?? PointCommands;
  function choose(event: MouseEvent<HTMLDivElement>) {
    const button = event.target instanceof Element
      ? event.target.closest<HTMLButtonElement>("button[data-point-command]") : null;
    if (!button || button.disabled || !event.currentTarget.contains(button)) return;
    const index = Number(button.dataset.pointCommand);
    if (Number.isInteger(index) && index >= 0 && index < rows.length) pick(index);
  }
  return <NaiveHost className="wb-point-commands" data-point-menu="vue"
    node={h(View, { rows })} onClick={choose} />;
}
