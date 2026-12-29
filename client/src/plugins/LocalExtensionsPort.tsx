/** 只传递展示数据和单个插槽的选择操作，不向组件注入 IPC 或注册表。 */
import { useSyncExternalStore } from "react";
import { h } from "vue";
import { LocalExtensions, type SlotChoice } from "../../../frontend/src/plugins/localExtensions";
import { installGroup } from "../../../frontend/src/core/plugins";
import { NaiveHost } from "../components/ui/NaiveHost";
import { WorkbenchTheme } from "../../../frontend/src/theme";
import { readLocalInventory } from "./external";
import {
  getActivePlugin, listPlugins, listSlotPlugins, replaceSlot, registryVersion, subscribeRegistry,
  storedChoice,
} from "./registry";

const catalog = installGroup("workbench.settings.cards", { "local-extensions": LocalExtensions });
if (import.meta.hot) import.meta.hot.dispose(catalog.dispose);

export function LocalExtensionsPort() {
  useSyncExternalStore(subscribeRegistry, registryVersion);
  useSyncExternalStore(catalog.subscribe, catalog.version);
  const Panel = catalog.get("local-extensions");
  if (!Panel) return null;
  const choices: SlotChoice[] = [];
  for (const base of listPlugins()) {
    if (!base.builtin || !base.replaceable) continue;
    const { slot } = base;
    const modules = listSlotPlugins(slot).map(({ id, name, description }) => ({
      id, name: id === "builtin.empty-state" ? "引导首页" : name,
      description: id === "builtin.empty-state" ? "提供首次使用引导，设置完成后可从首页查找命令。" : description,
    }));
    const stored = storedChoice(slot);
    const pending = stored && !modules.some(m => m.id === stored) ? stored.slice(0, 120) : undefined;
    if (!pending && modules.length < 2) continue;
    choices.push({
      label: slot === "empty-state" ? "新任务首页" : base.name, slot, active: getActivePlugin(slot)?.id ?? base.id,
      modules, pending, choose: id => replaceSlot(slot, id),
    });
  }
  return <NaiveHost node={h(WorkbenchTheme, null, {
    default: () => h(Panel, { choices, inspect: readLocalInventory }),
  })} />;
}
