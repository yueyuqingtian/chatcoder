/** 业务/多语言目录来自侧栏；Vue 只得到当前动作、显示数据及受限调用。 */
import { useSyncExternalStore, type ReactNode } from "react";
import { h } from "vue";
import { WorkbenchTheme } from "../../../frontend/src/theme";
import { MainNavigation } from "../../../frontend/src/plugins/mainNavigation";
import { installGroup } from "../../../frontend/src/core/plugins";
import { NaiveHost } from "../components/ui/NaiveHost";
import { GLYPHS } from "../components/icons";
import type { NavKey } from "../components/Sidebar";
import { useI18n } from "../store/i18n";

const glyphs = { chat: GLYPHS.compose, search: GLYPHS.search, scheduled: GLYPHS.schedule, skills: GLYPHS.appstoreAdd };
const group = installGroup("workbench.navigation", { primary: MainNavigation });
if (import.meta.hot) import.meta.hot.dispose(group.dispose);

type Props = {
  active: NavKey | null; enabled?: boolean; children: ReactNode;
  items: readonly { key: keyof typeof glyphs; label: string; shortcut?: string }[];
  onChange(value: NavKey): void; search(): void;
};
export function MainNavigationPort({ active, items, onChange, search, enabled, children }: Props) {
  useSyncExternalStore(group.subscribe, group.version);
  const { language } = useI18n();
  const Navigation = group.get("primary");
  if (!enabled || !Navigation) return <>{children}</>;
  return <NaiveHost className="wb-pass" node={h(WorkbenchTheme,null,{default:()=>h(Navigation, {
    en: language==="en",
    label: language === "en" ? "Workspace" : "工作区导航",
    items: items.map(({ key, label, shortcut }) => ({
      key, label, glyph: glyphs[key], shortcut, selected: key !== "chat" && key === active,
      run: () => key === "search" ? search() : onChange(key),
    })),
  })})} />;
}
